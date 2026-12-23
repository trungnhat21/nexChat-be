import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { EgressStatus, type WebhookEvent } from "livekit-server-sdk";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service.js";
import { LiveKitService } from "../livekit/livekit.service.js";
import { NotificationsGateway } from "../notifications/notifications.gateway.js";
import { NotificationsService } from "../notifications/notifications.service.js";
import { PostStorageService } from "../posts/post-storage.service.js";
import { RecordingStorageService } from "../recordings/recording-storage.service.js";
import type { CreateLivestreamInput } from "./livestreams.validation.js";

const streamInclude = { host: { select: { id: true, user_name: true, first_name: true, last_name: true, avatar: true } } } as const;

@Injectable()
export class LivestreamsService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(LivestreamsService.name);
    private stopRetryTimer?: NodeJS.Timeout;
    private archiveTableUnavailable = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly livekit: LiveKitService,
        private readonly notifications: NotificationsGateway,
        private readonly notificationService: NotificationsService,
        private readonly storage: PostStorageService,
        private readonly recordingStorage: RecordingStorageService,
    ) {}

    async onModuleInit() {
        await this.retryArchiveStops();
        if (!this.archiveTableUnavailable) this.scheduleArchiveStopRetry();
    }

    onModuleDestroy() {
        if (this.stopRetryTimer) clearTimeout(this.stopRetryTimer);
    }

    private scheduleArchiveStopRetry() {
        this.stopRetryTimer = setTimeout(() => {
            void this.retryArchiveStops().finally(() => {
                if (!this.archiveTableUnavailable) this.scheduleArchiveStopRetry();
            });
        }, 60_000);
        this.stopRetryTimer.unref?.();
    }

    private async retryArchiveStops() {
        try {
            const pending = await this.prisma.livestream_recordings.findMany({ where: { status: "stop_failed" }, select: { livestream_id: true }, take: 50 });
            for (const item of pending) await this.stopArchive(item.livestream_id);
        } catch (error) {
            if (this.isMissingArchiveTable(error)) {
                this.archiveTableUnavailable = true;
                this.logger.warn("Livestream recording table is missing; apply prisma/patches/20261223_livestream_recordings.sql to enable archives.");
            } else {
                this.logger.warn(`Livestream recording stop retry failed (${error instanceof Error ? error.name : "unknown"}).`);
            }
        }
    }

    private async avatarUrl(value: string | null): Promise<string | null> {
        if (!value) return null;
        if (!value.startsWith("profiles/")) return value;
        try { return await this.storage.url(value, null, 3600); } catch { return null; }
    }

    private async canView(userId: bigint, stream: { host_id: bigint; visibility: string }): Promise<boolean> {
        if (stream.host_id === userId) return true;
        if (stream.visibility === "private") return false;
        const low = userId < stream.host_id ? userId : stream.host_id;
        const high = userId < stream.host_id ? stream.host_id : userId;
        const [blocked, accepted] = await Promise.all([
            this.prisma.friendships.findFirst({ where: { user_low_id: low, user_high_id: high, status: "blocked" }, select: { id: true } }),
            stream.visibility === "friends"
                ? this.prisma.friendships.findFirst({ where: { user_low_id: low, user_high_id: high, status: "accepted" }, select: { id: true } })
                : Promise.resolve(null),
        ]);
        if (blocked) return false;
        return stream.visibility === "public" || Boolean(accepted);
    }

    private async assertCanView(userId: bigint, stream: { host_id: bigint; visibility: string }) {
        if (!(await this.canView(userId, stream))) throw new NotFoundException("Livestream not found.");
    }

    private async view(stream: {
        id: bigint; room_name: string; host_id: bigint; title: string; description: string | null; visibility: string;
        status: string; started_at: Date | null; ended_at: Date | null; created_at: Date;
        host: { id: bigint; user_name: string | null; first_name: string | null; last_name: string | null; avatar: string | null };
    }) {
        let viewerCount = 0;
        if (stream.status === "live") {
            try {
                const participants = await this.livekit.listRoomParticipants(stream.room_name);
                viewerCount = participants.filter(participant => participant.identity !== `host-${stream.host_id}`).length;
            } catch { /* LiveKit's participant list is best-effort for discovery cards. */ }
        }
        return {
            id: stream.id.toString(),
            roomName: stream.room_name,
            title: stream.title,
            description: stream.description ?? "",
            visibility: stream.visibility,
            status: stream.status,
            startedAt: stream.started_at?.toISOString() ?? null,
            endedAt: stream.ended_at?.toISOString() ?? null,
            createdAt: stream.created_at.toISOString(),
            viewerCount,
            host: {
                id: stream.host.id.toString(),
                name: [stream.host.last_name, stream.host.first_name].filter(Boolean).join(" ") || stream.host.user_name || "Người dùng NexChat",
                userName: stream.host.user_name,
                avatar: await this.avatarUrl(stream.host.avatar),
            },
        };
    }

    async create(hostId: bigint, input: CreateLivestreamInput) {
        this.livekit.assertConfigured();
        const roomName = `nexchat-live-${randomUUID()}`;
        const stream = await this.prisma.$transaction(async tx => {
            // Serialize livestream creation per host so parallel requests cannot both pass the active check.
            await tx.$queryRaw`SELECT id FROM users WHERE id = ${hostId} FOR UPDATE`;
            const host = await tx.users.findFirst({ where: { id: hostId, status: "active", deleted: "NO" }, select: { id: true } });
            if (!host) throw new ForbiddenException("This account cannot start a livestream.");
            const active = await tx.livestreams.findFirst({ where: { host_id: hostId, status: { in: ["starting", "live"] } }, select: { id: true } });
            if (active) throw new ConflictException("You already have a livestream in progress.");
            return tx.livestreams.create({
                data: { host_id: hostId, room_name: roomName, title: input.title, description: input.description || null, visibility: input.visibility, status: "starting" },
                include: streamInclude,
            });
        });
        try {
            await this.livekit.createLivestreamRoom(roomName);
            const token = await this.livekit.issueLivestreamToken(roomName, hostId.toString(), [stream.host.last_name, stream.host.first_name].filter(Boolean).join(" ") || stream.host.user_name || "Host", "host");
            return { success: true, livestream: await this.view(stream), ...token };
        } catch {
            await this.prisma.livestreams.updateMany({ where: { id: stream.id, status: "starting" }, data: { status: "failed", ended_at: new Date(), updated_at: new Date() } });
            try { await this.livekit.deleteLivestreamRoom(roomName); } catch { /* A room may not have been created; expire it through LiveKit's empty-room timeout. */ }
            throw new ServiceUnavailableException("Could not prepare the livestream room.");
        }
    }

    async start(hostId: bigint, id: bigint) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, include: streamInclude });
        if (!stream) throw new NotFoundException("Livestream not found.");
        if (stream.host_id !== hostId) throw new ForbiddenException("Only the host can start this livestream.");
        if (stream.status === "live") return { success: true, livestream: await this.view(stream) };
        if (stream.status !== "starting") throw new ConflictException("This livestream cannot be started.");
        const now = new Date();
        const changed = await this.prisma.livestreams.updateMany({ where: { id, host_id: hostId, status: "starting" }, data: { status: "live", started_at: now, updated_at: now } });
        if (!changed.count) {
            const current = await this.prisma.livestreams.findUnique({ where: { id }, include: streamInclude });
            if (!current || current.host_id !== hostId) throw new NotFoundException("Livestream not found.");
            if (current.status === "live") return { success: true, livestream: await this.view(current) };
            throw new ConflictException("This livestream has already ended.");
        }
        const updated = await this.prisma.livestreams.findUniqueOrThrow({ where: { id }, include: streamInclude });
        const archive = await this.startArchive(updated);
        const livestream = await this.view(updated);
        this.notifications.notifyLivestreamStarted(stream.host_id, livestream);
        this.notifications.notifyLivestreamRoom(id, "livestream:started", livestream);
        return { success: true, livestream, archiveStatus: archive.status };
    }

    async listActive(userId: bigint) {
        const candidates = await this.prisma.livestreams.findMany({
            where: { status: "live" }, orderBy: { started_at: "desc" }, take: 50, include: streamInclude,
        });
        const eligible = await Promise.all(candidates.map(async stream => await this.canView(userId, stream) ? stream : null));
        return { success: true, livestreams: await Promise.all(eligible.filter((stream): stream is NonNullable<typeof stream> => stream !== null).map(stream => this.view(stream))) };
    }

    async details(userId: bigint, id: bigint) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, include: streamInclude });
        if (!stream) throw new NotFoundException("Livestream not found.");
        await this.assertCanView(userId, stream);
        return { success: true, livestream: await this.view(stream) };
    }

    async join(userId: bigint, id: bigint) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, include: streamInclude });
        if (!stream) throw new NotFoundException("Livestream not found.");
        await this.assertCanView(userId, stream);
        if (stream.host_id !== userId && stream.status !== "live") throw new ConflictException("This livestream is not live.");
        if (stream.status !== "live" && stream.status !== "starting") throw new ConflictException("This livestream has ended.");
        const token = await this.livekit.issueLivestreamToken(stream.room_name, userId.toString(), [stream.host.last_name, stream.host.first_name].filter(Boolean).join(" ") || stream.host.user_name || "Người dùng NexChat", stream.host_id === userId ? "host" : "viewer");
        return { success: true, livestream: await this.view(stream), ...token };
    }

    async end(hostId: bigint, id: bigint) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, include: streamInclude });
        if (!stream) throw new NotFoundException("Livestream not found.");
        if (stream.host_id !== hostId) throw new ForbiddenException("Only the host can end this livestream.");
        if (stream.status === "ended") return { success: true, livestream: await this.view(stream) };
        if (stream.status === "failed") throw new ConflictException("This livestream failed before it started.");
        const now = new Date();
        const changed = await this.prisma.livestreams.updateMany({ where: { id, host_id: hostId, status: { in: ["starting", "live"] } }, data: { status: "ended", ended_at: now, updated_at: now } });
        if (!changed.count) {
            const current = await this.prisma.livestreams.findUnique({ where: { id }, include: streamInclude });
            if (current?.status === "ended") return { success: true, livestream: await this.view(current) };
            throw new ConflictException("This livestream has already ended.");
        }
        const ended = await this.prisma.livestreams.findUniqueOrThrow({ where: { id }, include: streamInclude });
        await this.stopArchive(id);
        try { await this.livekit.deleteLivestreamRoom(stream.room_name); } catch { /* the room may already have been removed */ }
        const livestream = await this.view(ended);
        this.notifications.notifyLivestreamEnded(stream.host_id, livestream);
        this.notifications.notifyLivestreamRoom(id, "livestream:ended", livestream);
        return { success: true, livestream };
    }

    async chatHistory(userId: bigint, id: bigint) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, select: { id: true, host_id: true, visibility: true } });
        if (!stream) throw new NotFoundException("Livestream not found.");
        await this.assertCanView(userId, stream);
        const rows = await this.prisma.livestream_chat_messages.findMany({
            where: { livestream_id: id }, orderBy: [{ created_at: "desc" }, { id: "desc" }], take: 50,
            include: { sender: { select: { id: true, user_name: true, first_name: true, last_name: true, avatar: true } } },
        });
        return { success: true, messages: await Promise.all(rows.reverse().map(async row => ({
            id: row.id.toString(), content: row.content, createdAt: row.created_at.toISOString(),
            sender: { id: row.sender.id.toString(), name: [row.sender.last_name, row.sender.first_name].filter(Boolean).join(" ") || row.sender.user_name || "Người dùng NexChat", avatar: await this.avatarUrl(row.sender.avatar) },
        }))) };
    }

    async sendChat(userId: bigint, id: bigint, content: string) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, select: { id: true, host_id: true, visibility: true, status: true } });
        if (!stream) throw new NotFoundException("Livestream not found.");
        await this.assertCanView(userId, stream);
        if (stream.status !== "live") throw new ConflictException("Chat is closed because this livestream has ended.");
        const message = await this.prisma.livestream_chat_messages.create({
            data: { livestream_id: id, sender_id: userId, content },
            include: { sender: { select: { id: true, user_name: true, first_name: true, last_name: true, avatar: true } } },
        });
        const payload = {
            livestreamId: id.toString(), id: message.id.toString(), content: message.content, createdAt: message.created_at.toISOString(),
            sender: { id: userId.toString(), name: [message.sender.last_name, message.sender.first_name].filter(Boolean).join(" ") || message.sender.user_name || "Người dùng NexChat", avatar: await this.avatarUrl(message.sender.avatar) },
        };
        this.notifications.notifyLivestreamRoom(id, "livestream:chat:new", payload);
        return { success: true, message: payload };
    }

    async refreshViewerCount(id: bigint) {
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, select: { id: true, host_id: true, room_name: true, status: true } });
        if (!stream || stream.status !== "live") return;
        try {
            const participants = await this.livekit.listRoomParticipants(stream.room_name);
            const viewerCount = participants.filter(participant => participant.identity !== `host-${stream.host_id}`).length;
            this.notifications.notifyLivestreamRoom(id, "livestream:viewer-count", { livestreamId: id.toString(), viewerCount });
        } catch { /* LiveKit webhooks and the next participant event will refresh the count. */ }
    }

    async processWebhook(event: WebhookEvent) {
        if (event.event.startsWith("egress_")) return this.processEgressWebhook(event);
        if ((event.event === "room_finished" || event.event === "participant_left") && event.room?.name) {
            const stream = await this.prisma.livestreams.findUnique({ where: { room_name: event.room.name }, select: { id: true, host_id: true, status: true } });
            if (!stream || stream.status === "ended" || stream.status === "failed") return { success: true, ignored: true };
            const hostLeft = event.event === "participant_left" && event.participant?.identity === `host-${stream.host_id}`;
            if (event.event === "room_finished" || hostLeft) {
                const ended = await this.prisma.livestreams.updateMany({ where: { id: stream.id, status: { in: ["starting", "live"] } }, data: { status: "ended", ended_at: new Date(), updated_at: new Date() } });
                if (ended.count) {
                    await this.stopArchive(stream.id);
                    const payload = { livestreamId: stream.id.toString(), status: "ended" };
                    this.notifications.notifyLivestreamEnded(stream.host_id, payload);
                    this.notifications.notifyLivestreamRoom(stream.id, "livestream:ended", payload);
                    if (hostLeft) {
                        try { await this.livekit.deleteLivestreamRoom(event.room.name); } catch { /* LiveKit may already be closing the room. */ }
                    }
                }
                return { success: true, ended: Boolean(ended.count) };
            }
        }
        if ((event.event === "participant_joined" || event.event === "participant_left") && event.room?.name) {
            const stream = await this.prisma.livestreams.findUnique({ where: { room_name: event.room.name }, select: { id: true, status: true } });
            if (stream?.status === "live") {
                await this.refreshViewerCount(stream.id);
                this.notifications.notifyLivestreamRoom(stream.id, event.event === "participant_joined" ? "livestream:viewer-joined" : "livestream:viewer-left", { livestreamId: stream.id.toString() });
            }
        }
        return { success: true, ignored: true };
    }

    private async startArchive(stream: { id: bigint; room_name: string }) {
        const objectKey = `recordings/${stream.id}/${randomUUID()}.mp4`;
        let archiveId: bigint | null = null;
        let egressId: string | null = null;
        try {
            const archive = await this.prisma.livestream_recordings.create({ data: { livestream_id: stream.id, object_key: objectKey } });
            archiveId = archive.id;
            const result = await this.livekit.startRecording(stream.room_name, objectKey, false);
            if (!result.egressId) throw new Error("Egress did not return an ID.");
            egressId = result.egressId;
            const startedAt = result.startedAt ? this.unixNanosToDate(result.startedAt) : new Date();
            const createdPosts = await this.prisma.$transaction(async tx => {
                await tx.livestream_recordings.update({ where: { id: archive.id }, data: { egress_id: egressId, started_at: startedAt, status: "active", updated_at: new Date() } });
                return this.applyPendingArchiveWebhooks(tx, egressId!);
            });
            for (const post of createdPosts) this.notifyArchivePost(post);
            return await this.prisma.livestream_recordings.findUniqueOrThrow({ where: { id: archive.id }, select: { status: true } });
        } catch (error) {
            if (this.isMissingArchiveTable(error)) {
                this.archiveTableUnavailable = true;
                this.logger.warn("Livestream archive was not started because its database table is missing; apply prisma/patches/20261223_livestream_recordings.sql.");
                return { status: "failed" as const };
            }
            if (egressId) {
                try { await this.livekit.stopRecording(egressId); } catch { /* Keep failed metadata for manual reconciliation. */ }
            }
            if (archiveId) {
                try {
                    await this.prisma.livestream_recordings.updateMany({ where: { id: archiveId, status: { not: "completed" } }, data: { status: "failed", last_error: error instanceof Error ? error.message.slice(0, 500) : "Egress start failed.", updated_at: new Date() } });
                } catch { /* Preserve the live session even if archive metadata cannot be updated. */ }
            }
            this.logger.warn(`Livestream archive could not start for stream ${stream.id}.`);
            return { status: "failed" as const };
        }
    }

    private async stopArchive(livestreamId: bigint) {
        let archiveId: bigint | null = null;
        try {
            const archive = await this.prisma.livestream_recordings.findUnique({ where: { livestream_id: livestreamId } });
            if (!archive || ["completed", "failed"].includes(archive.status)) return;
            archiveId = archive.id;
            if (!archive.egress_id) {
                await this.prisma.livestream_recordings.update({ where: { id: archive.id }, data: { status: "failed", last_error: "Livestream ended before Egress returned an ID.", updated_at: new Date() } });
                return;
            }
            await this.prisma.livestream_recordings.update({ where: { id: archive.id }, data: { status: "stopping", updated_at: new Date() } });
            await this.livekit.stopRecording(archive.egress_id);
        } catch (error) {
            if (this.isMissingArchiveTable(error)) {
                this.archiveTableUnavailable = true;
                this.logger.warn("Livestream archive metadata is unavailable; the live session can still end, but no replay can be saved until its SQL patch is applied.");
                return;
            }
            if (archiveId) {
                try {
                    await this.prisma.livestream_recordings.updateMany({ where: { id: archiveId, status: "stopping" }, data: { status: "stop_failed", last_error: error instanceof Error ? error.message.slice(0, 500) : "Egress stop failed.", updated_at: new Date() } });
                } catch (updateError) {
                    if (this.isMissingArchiveTable(updateError)) this.archiveTableUnavailable = true;
                }
            }
            this.logger.warn(`Livestream archive stop failed (${error instanceof Error ? error.name : "unknown"}).`);
        }
    }

    private async processEgressWebhook(event: WebhookEvent) {
        const info = event.egressInfo;
        if (!info?.egressId) return { success: true, ignored: true };
        const webhook = await this.prisma.livekit_webhook_events.findUnique({ where: { webhook_id: event.id } });
        if (!webhook || webhook.processed_at) return { success: true, pending: !webhook };
        let archive;
        try {
            archive = await this.prisma.livestream_recordings.findUnique({ where: { egress_id: info.egressId } });
        } catch (error) {
            if (this.isMissingArchiveTable(error)) {
                this.archiveTableUnavailable = true;
                this.logger.warn("Livestream Egress webhook ignored because livestream_recordings is missing.");
                return { success: true, ignored: true };
            }
            throw error;
        }
        if (!archive) return { success: true, pending: true };

        const result = await this.prisma.$transaction(async tx => {
            const currentEvent = await tx.livekit_webhook_events.findUnique({ where: { id: webhook.id } });
            const current = await tx.livestream_recordings.findUnique({ where: { id: archive.id } });
            if (!current || !currentEvent || currentEvent.processed_at) return { processed: false, createdPost: null };
            const applied = await this.applyArchiveWebhook(tx, current, currentEvent);
            return { processed: true, createdPost: applied.createdPost };
        });
        if (result.createdPost) this.notifyArchivePost(result.createdPost);
        return { success: true, processed: result.processed };
    }

    private async applyPendingArchiveWebhooks(tx: Prisma.TransactionClient, egressId: string) {
        const createdPosts: Array<{ userId: bigint; postId: bigint; privacy: "public" | "friends" | "private" }> = [];
        const events = await tx.livekit_webhook_events.findMany({ where: { egress_id: egressId, processed_at: null }, orderBy: [{ event_created_at: "asc" }, { id: "asc" }] });
        for (const event of events) {
            const archive = await tx.livestream_recordings.findUnique({ where: { egress_id: egressId } });
            if (!archive) return createdPosts;
            const applied = await this.applyArchiveWebhook(tx, archive, event);
            if (applied.createdPost) createdPosts.push(applied.createdPost);
        }
        return createdPosts;
    }

    private notifyArchivePost(post: { userId: bigint; postId: bigint; privacy: "public" | "friends" | "private" }) {
        void this.notificationService.notifyPostPublished(post.userId, post.postId, post.privacy)
            .catch(error => this.logger.warn(`Livestream archive post notification failed (${error instanceof Error ? error.name : "unknown"}).`));
    }

    private async applyArchiveWebhook(tx: Prisma.TransactionClient, archive: Prisma.livestream_recordingsGetPayload<object>, event: {
        id: bigint; event_type: string; egress_status: number | null; event_created_at: Date; egress_started_at: Date | null; egress_ended_at: Date | null;
        file_size: bigint | null; duration_ms: bigint | null; error_message: string | null;
    }) {
        if (archive.last_egress_event_at && event.event_created_at < archive.last_egress_event_at) {
            await tx.livekit_webhook_events.update({ where: { id: event.id }, data: { processed_at: new Date() } });
            return { createdPost: null };
        }
        const now = new Date();
        let status = archive.status;
        let completedAt = archive.completed_at;
        let lastError = archive.last_error;
        if (event.event_type === "egress_started" || event.event_type === "egress_updated") {
            if (event.egress_status === EgressStatus.EGRESS_ACTIVE && archive.status === "starting") status = "active";
        } else if (event.event_type === "egress_ended") {
            if (event.egress_status === EgressStatus.EGRESS_COMPLETE) {
                status = "completed";
                completedAt = event.egress_ended_at ?? event.event_created_at;
                lastError = null;
            } else if ([EgressStatus.EGRESS_FAILED, EgressStatus.EGRESS_ABORTED, EgressStatus.EGRESS_LIMIT_REACHED].includes(event.egress_status as EgressStatus)) {
                status = "failed";
                lastError = event.error_message || `Egress ended with status ${event.egress_status}.`;
            }
        }

        let updated = await tx.livestream_recordings.update({ where: { id: archive.id }, data: {
            status, completed_at: completedAt, file_size: event.file_size ?? archive.file_size,
            duration_ms: event.duration_ms ?? archive.duration_ms, started_at: archive.started_at ?? event.egress_started_at,
            last_egress_event_at: event.event_created_at, last_error: lastError, updated_at: now,
        } });
        let createdPost: { userId: bigint; postId: bigint; privacy: "public" | "friends" | "private" } | null = null;
        if (status === "completed" && !updated.post_id) {
            const stream = await tx.livestreams.findUnique({ where: { id: updated.livestream_id }, select: { host_id: true, title: true, description: true, visibility: true } });
            if (stream) {
                const post = await tx.posts.create({ data: {
                    user_id: stream.host_id,
                    content: [`Buá»•i phÃ¡t trá»±c tiáº¿p: ${stream.title}`, stream.description].filter(Boolean).join("\n\n"),
                    privacy: stream.visibility as "public" | "friends" | "private",
                    post_type: "video",
                    approval_status: "PUBLISHED",
                } });
                await tx.attachments.create({ data: {
                    owner_type: "post", owner_id: post.id, file_url: updated.object_key, file_type: "video/mp4",
                    file_name: `${stream.title.slice(0, 230)}.mp4`, file_size: updated.file_size ?? 0n,
                    duration_ms: updated.duration_ms === null ? null : Math.min(2_147_483_647, Number(updated.duration_ms)),
                } });
                updated = await tx.livestream_recordings.update({ where: { id: updated.id }, data: { post_id: post.id } });
                createdPost = { userId: stream.host_id, postId: post.id, privacy: stream.visibility as "public" | "friends" | "private" };
            }
        }
        await tx.livekit_webhook_events.update({ where: { id: event.id }, data: { processed_at: now } });
        return { createdPost };
    }

    private unixNanosToDate(value: bigint) {
        return new Date(Number(value / 1_000_000n));
    }

    private isMissingArchiveTable(error: unknown) {
        if (!error || typeof error !== "object") return false;
        const value = error as { code?: unknown; meta?: { modelName?: unknown } };
        return value.code === "P2021" && value.meta?.modelName === "livestream_recordings";
    }
}
