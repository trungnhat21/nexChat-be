import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import { WebSocketGateway, WebSocketServer, type OnGatewayConnection, type OnGatewayDisconnect } from "@nestjs/websockets";
import type { Server, Socket } from "socket.io";
import { AuthService } from "../auth/auth.service.js";
import type { JwtPayload } from "../auth/auth.types.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { verifyAccessToken } from "../utils/token.js";
import { isOriginAllowed } from "../utils/cors.js";
import { LiveKitService } from "../livekit/livekit.service.js";
import { PostStorageService } from "../posts/post-storage.service.js";

const HEARTBEAT_TTL_MS = 75_000;
const TYPING_TTL_MS = 5_000;
const CALL_EVENT_DEDUPE_TTL_MS = 10 * 60_000;
type CallEventAction = "accepted" | "declined" | "cancelled" | "ended";

@WebSocketGateway({
    cors: {
        origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
            if (isOriginAllowed(origin)) {
                callback(null, true);
            } else {
                callback(new Error(`WebSocket origin ${origin} not allowed by CORS`));
            }
        },
        credentials: true,
    },
})
@Injectable()
export class NotificationsGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleDestroy {
    @WebSocketServer() private server!: Server;
    private readonly sessions = new Map<string, Map<string, number>>();
    private readonly typing = new Map<string, Map<string, Map<string, number>>>();
    private readonly typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly emittedCallEvents = new Map<string, number>();

    constructor(private readonly auth: AuthService, private readonly prisma: PrismaService, private readonly livekit: LiveKitService, private readonly storage?: PostStorageService) {
    }

    onModuleDestroy() {
        for (const timer of this.typingTimers.values()) clearTimeout(timer);
        this.typingTimers.clear();
    }

    async handleConnection(client: Socket) {
        const token: unknown = client.handshake.auth?.token;
        if (typeof token !== "string" || !token) return client.disconnect(true);
        try {
            const payload = verifyAccessToken(token) as JwtPayload;
            if (payload.type !== "access" || !payload.sessionId || !/^\d{1,20}$/.test(payload.userId)) return client.disconnect(true);
            const userId = BigInt(payload.userId);
            if (userId <= 0n || !(await this.auth.getSessionCurrentUser(payload.sessionId, userId))) return client.disconnect(true);
            const key = userId.toString();
            client.data.userId = key;
            client.data.sessionId = payload.sessionId;
            await client.join(this.userRoom(key));
            const sessions = this.sessions.get(key) ?? new Map<string, number>();
            const wasOnline = this.hasActiveSessions(key);
            sessions.set(client.id, Date.now());
            this.sessions.set(key, sessions);
            client.conn.on("heartbeat", () => void this.heartbeat(client));
            client.on("presence:watch", () => void this.sendPresenceSnapshot(client));
            client.on("conversation:open", (data: unknown) => void this.openConversation(client, data));
            client.on("conversation:close", () => this.closeConversation(client));
            client.on("typing:start", (data: unknown) => void this.handleTyping(client, data, true).catch(() => undefined));
            client.on("typing:stop", (data: unknown) => void this.handleTyping(client, data, false).catch(() => undefined));
            client.on("message:delivered", (data: unknown) => void this.markDelivered(client, data).catch(() => undefined));
            client.on("message:read", (data: unknown, acknowledge?: (result: unknown) => void) => {
                void this.markRead(client, data, acknowledge).catch(() => acknowledge?.({ success: false, readIds: [] }));
            });
            client.on("livestream:join", (data: unknown, acknowledge?: (result: unknown) => void) => {
                void this.joinLivestream(client, data).then(result => acknowledge?.(result)).catch(() => acknowledge?.({ success: false }));
            });
            client.on("livestream:leave", (data: unknown) => void this.leaveLivestream(client, data).catch(() => undefined));
            client.on("livestream:chat:send", (data: unknown, acknowledge?: (result: unknown) => void) => {
                void this.sendLivestreamChat(client, data).then(result => acknowledge?.(result)).catch(() => acknowledge?.({ success: false }));
            });
            if (!wasOnline) await this.emitPresence(key, true);
            // The client can emit `presence:watch` as soon as Socket.IO fires
            // `connect`, before this asynchronous authentication handler has
            // registered that listener. Send the initial snapshot from the
            // authenticated server path so the first presence state cannot be lost.
            await this.sendPresenceSnapshot(client);
        } catch {
            client.disconnect(true);
        }
    }

    async handleDisconnect(client: Socket) {
        const userId = this.socketUserId(client);
        if (!userId) return;
        const wasOnline = this.hasActiveSessions(userId);
        const sessions = this.sessions.get(userId);
        sessions?.delete(client.id);
        if (sessions?.size === 0) this.sessions.delete(userId);
        await this.removeSocketTyping(client, userId);
        const liveStreams = Array.isArray(client.data.liveStreamIds) ? [...client.data.liveStreamIds] as string[] : [];
        for (const streamId of liveStreams) await this.leaveLivestream(client, { livestreamId: streamId });
        if (wasOnline && !this.hasActiveSessions(userId)) await this.emitPresence(userId, false);
    }

    isOnline(userId: bigint | string): boolean {
        return this.hasActiveSessions(userId.toString());
    }

    isConversationOpen(userId: bigint | string, conversationId: bigint | string): boolean {
        const sessions = this.sessions.get(userId.toString());
        if (!sessions || !this.server) return false;
        for (const [socketId, lastSeen] of sessions) {
            if (lastSeen <= Date.now() - HEARTBEAT_TTL_MS) continue;
            const socket = this.server.sockets.sockets.get(socketId);
            if (socket?.data.userId === userId.toString() && socket.data.openConversationId === conversationId.toString()) return true;
        }
        return false;
    }

    notifyUser(userId: bigint | string) {
        this.server?.to(this.userRoom(userId)).emit("notification:new");
    }

    notifyMessage(userId: bigint | string, payload: unknown) {
        this.server?.to(this.userRoom(userId)).emit("message:new", payload);
    }

    notifyMessageStatus(userId: bigint | string, payload: unknown) {
        this.server?.to(this.userRoom(userId)).emit("message:status", payload);
    }

    notifyLivestreamStarted(hostId: bigint | string, payload: unknown) {
        this.server?.to(this.userRoom(hostId)).emit("livestream:started", payload);
        // Broadcast only a content-free invalidation hint; clients must fetch the authorized list.
        this.server?.emit("livestream:discovery:changed");
    }

    notifyLivestreamEnded(hostId: bigint | string, payload: unknown) {
        this.server?.to(this.userRoom(hostId)).emit("livestream:ended", payload);
        this.server?.emit("livestream:discovery:changed");
    }

    notifyLivestreamRoom(livestreamId: bigint | string, event: string, payload: unknown) {
        this.server?.to(this.livestreamRoom(livestreamId)).emit(event, payload);
    }

    async notifyCallStarted(callId: bigint, actorId: bigint): Promise<void> {
        if (!this.server) return;
        try {
            const call = await this.persistedCall(callId);
            if (!call || call.status !== "ringing" || call.initiated_by !== actorId) return;
            const caller = call.call_participants.find(item => item.role === "caller");
            const callee = call.call_participants.find(item => item.role === "callee");
            if (!caller || !callee || caller.user_id !== actorId || caller.user_id !== call.initiated_by || caller.user_id === callee.user_id) return;
            const payload = this.callPayload(call, "ringing", "outgoing");
            this.emitCallOnce(call.id, "call:outgoing", caller.user_id, payload);
            this.emitCallOnce(call.id, "call:incoming", callee.user_id, payload);
        } catch { /* Call state is persisted independently; Socket.IO is best-effort. */ }
    }

    async notifyCallTransition(callId: bigint, actorId: bigint, action: CallEventAction): Promise<void> {
        if (!this.server) return;
        try {
            const call = await this.persistedCall(callId);
            if (!call) return;
            const expectedStatus = action;
            if (call.status !== expectedStatus) return;
            const caller = call.call_participants.find(item => item.role === "caller");
            const callee = call.call_participants.find(item => item.role === "callee");
            if (!caller || !callee || caller.user_id !== call.initiated_by || caller.user_id === callee.user_id) return;
            const authorizedActor = action === "accepted" || action === "declined"
                ? callee.user_id === actorId
                : action === "cancelled"
                    ? caller.user_id === actorId
                    : caller.user_id === actorId || callee.user_id === actorId;
            if (!authorizedActor) return;
            const eventName = `call:${action}`;
            const payload = this.callPayload(call, action, action);
            for (const participant of [caller, callee]) this.emitCallOnce(call.id, eventName, participant.user_id, payload);
            if (action === "declined" || action === "cancelled" || action === "ended") await this.notifyCallActivity(call, [caller, callee]);
        } catch { /* Call state is persisted independently; Socket.IO is best-effort. */ }
    }

    async notifyCallTimedOut(callId: bigint): Promise<void> {
        if (!this.server) return;
        try {
            const call = await this.persistedCall(callId);
            if (!call || call.status !== "ended" || call.end_reason !== "timeout") return;
            const caller = call.call_participants.find(item => item.role === "caller");
            const callee = call.call_participants.find(item => item.role === "callee");
            if (!caller || !callee || caller.user_id !== call.initiated_by || caller.user_id === callee.user_id) return;
            const payload = this.callPayload(call, "ended", "ended");
            for (const participant of [caller, callee]) this.emitCallOnce(call.id, "call:ended", participant.user_id, payload);
            await this.notifyCallActivity(call, [caller, callee]);
        } catch { /* The persisted timeout remains authoritative if Socket.IO is unavailable. */ }
    }

    private async notifyCallActivity(call: NonNullable<Awaited<ReturnType<NotificationsGateway["persistedCall"]>>>, participants: { user_id: bigint; role: string }[]) {
        const stored = await this.prisma.messages.findFirst({
            where: { conversation_id: call.conversation_id, sender_id: call.initiated_by, client_message_id: `call-${call.id}-activity`, message_type: "system" },
            select: { id: true, content: true, created_at: true, client_message_id: true },
        });
        if (!stored) return;
        const payload = {
            id: stored.id.toString(),
            conversationId: call.conversation_id.toString(),
            clientMessageId: stored.client_message_id,
            content: stored.content ?? "",
            createdAt: stored.created_at.toISOString(),
            isMine: false,
            isRead: false,
            status: null,
            sender: null,
            messageType: "system",
        };
        for (const participant of participants) this.emitCallOnce(call.id, "message:new", participant.user_id, payload);
    }

    private async persistedCall(callId: bigint) {
        return this.prisma.call_sessions.findUnique({
            where: { id: callId },
            select: {
                id: true,
                conversation_id: true,
                initiated_by: true,
                call_type: true,
                status: true,
                created_at: true,
                accepted_at: true,
                ended_at: true,
                end_reason: true,
                call_participants: { select: { user_id: true, role: true } },
            },
        });
    }

    private callPayload(
        call: NonNullable<Awaited<ReturnType<NotificationsGateway["persistedCall"]>>>,
        status: string,
        eventKey: string,
    ) {
        return {
            eventId: `${call.id}:${eventKey}`,
            callId: call.id.toString(),
            conversationId: call.conversation_id.toString(),
            callerId: call.call_participants.find(item => item.role === "caller")!.user_id.toString(),
            calleeId: call.call_participants.find(item => item.role === "callee")!.user_id.toString(),
            callType: call.call_type,
            status,
            createdAt: call.created_at.toISOString(),
            acceptedAt: call.accepted_at?.toISOString() ?? null,
            endedAt: call.ended_at?.toISOString() ?? null,
            endReason: call.end_reason,
        };
    }

    private emitCallOnce(callId: bigint, eventName: string, userId: bigint, payload: unknown) {
        const now = Date.now();
        for (const [key, sentAt] of this.emittedCallEvents) {
            if (sentAt <= now - CALL_EVENT_DEDUPE_TTL_MS) this.emittedCallEvents.delete(key);
        }
        const key = `${callId}:${eventName}:${userId}`;
        if (this.emittedCallEvents.has(key)) return;
        this.emittedCallEvents.set(key, now);
        this.server?.to(this.userRoom(userId)).emit(eventName, payload);
    }

    notifyFriendshipAccepted(userA: bigint | string, userB: bigint | string) {
        const idA = userA.toString();
        const idB = userB.toString();
        this.server?.to(this.userRoom(idA)).emit("presence:update", { userId: idB, isOnline: this.hasActiveSessions(idB) });
        this.server?.to(this.userRoom(idB)).emit("presence:update", { userId: idA, isOnline: this.hasActiveSessions(idA) });
    }

    private socketUserId(client: Socket): string | null {
        return typeof client.data.userId === "string" ? client.data.userId : null;
    }

    private hasActiveSessions(userId: string): boolean {
        const sessions = this.sessions.get(userId);
        if (!sessions) return false;
        const cutoff = Date.now() - HEARTBEAT_TTL_MS;
        for (const [socketId, lastSeen] of sessions) {
            if (lastSeen > cutoff) return true;
            sessions.delete(socketId);
        }
        if (sessions.size === 0) this.sessions.delete(userId);
        return false;
    }

    private async heartbeat(client: Socket) {
        const userId = this.socketUserId(client);
        const sessionId = client.data.sessionId;
        if (!userId || typeof sessionId !== "string") return client.disconnect(true);
        try {
            if (!(await this.auth.getSessionCurrentUser(sessionId, BigInt(userId)))) return client.disconnect(true);
            const sessions = this.sessions.get(userId);
            if (!sessions?.has(client.id)) return client.disconnect(true);
            sessions.set(client.id, Date.now());
        } catch {
            client.disconnect(true);
        }
    }

    private async acceptedFriendIds(userId: bigint) {
        const rows = await this.prisma.friendships.findMany({
            where: { status: "accepted", OR: [{ requester_id: userId }, { addressee_id: userId }] },
            select: { requester_id: true, addressee_id: true },
        });
        return rows.map(row => row.requester_id === userId ? row.addressee_id.toString() : row.requester_id.toString());
    }

    private async sendPresenceSnapshot(client: Socket) {
        const userId = this.socketUserId(client);
        if (!userId) return;
        try {
            const friendIds = await this.acceptedFriendIds(BigInt(userId));
            client.emit("presence:snapshot", Object.fromEntries(friendIds.map(id => [id, this.hasActiveSessions(id)])));
        } catch { /* Presence is best-effort and does not interrupt messaging. */ }
    }

    private async emitPresence(userId: string, isOnline: boolean) {
        if (!this.server) return;
        try {
            const friendIds = await this.acceptedFriendIds(BigInt(userId));
            for (const friendId of friendIds) {
                this.server.to(this.userRoom(friendId)).emit("presence:update", { userId, isOnline });
            }
        } catch { /* Presence is best-effort and does not interrupt messaging. */ }
    }

    private async authorizedPeer(userId: bigint, conversationId: bigint): Promise<bigint | null> {
        const conversation = await this.prisma.conversations.findFirst({
            where: { id: conversationId, type: "direct", conversation_members: { some: { user_id: userId, left_at: null } } },
            select: { conversation_members: { where: { left_at: null }, select: { user_id: true } } },
        });
        const members = conversation?.conversation_members ?? [];
        if (members.length !== 2 || !members.some(member => member.user_id === userId)) return null;
        const peer = members.find(member => member.user_id !== userId)?.user_id;
        if (!peer) return null;
        const friendship = await this.prisma.friendships.findFirst({
            where: { status: "accepted", OR: [{ requester_id: userId, addressee_id: peer }, { requester_id: peer, addressee_id: userId }] },
            select: { id: true },
        });
        return friendship ? peer : null;
    }

    private async handleTyping(client: Socket, data: unknown, isTyping: boolean) {
        const userId = this.socketUserId(client);
        const conversationId = this.parseConversationId(data);
        if (!userId || !conversationId) return;
        const peer = await this.authorizedPeer(BigInt(userId), conversationId);
        if (!peer) return;
        const key = conversationId.toString();
        const timerKey = `${key}:${userId}:${client.id}`;
        let users = this.typing.get(key);
        if (!users) { users = new Map(); this.typing.set(key, users); }
        let sockets = users.get(userId);
        if (isTyping) {
            const wasTyping = Boolean(sockets?.size);
            if (!sockets) { sockets = new Map(); users.set(userId, sockets); }
            sockets.set(client.id, Date.now() + TYPING_TTL_MS);
            const previousTimer = this.typingTimers.get(timerKey);
            if (previousTimer) clearTimeout(previousTimer);
            const timer = setTimeout(() => {
                this.typingTimers.delete(timerKey);
                void this.handleTyping(client, { conversationId: key }, false).catch(() => undefined);
            }, TYPING_TTL_MS);
            timer.unref?.();
            this.typingTimers.set(timerKey, timer);
            if (!wasTyping) this.server.to(this.userRoom(peer)).emit("typing:update", { conversationId: key, userId, isTyping: true });
            return;
        }
        const timer = this.typingTimers.get(timerKey);
        if (timer) clearTimeout(timer);
        this.typingTimers.delete(timerKey);
        sockets?.delete(client.id);
        if (sockets?.size === 0) {
            users.delete(userId);
            await this.emitTyping(key, userId, false, peer.toString());
        }
        if (users.size === 0) this.typing.delete(key);
    }

    private closeConversation(client: Socket) {
        client.data.openConversationGeneration = Number(client.data.openConversationGeneration ?? 0) + 1;
        client.data.openConversationId = null;
        client.data.openConversationPromise = null;
    }

    private async openConversation(client: Socket, data: unknown) {
        const userId = this.socketUserId(client);
        const conversationId = this.parseConversationId(data);
        if (!userId || !conversationId) return this.closeConversation(client);
        const generation = Number(client.data.openConversationGeneration ?? 0) + 1;
        client.data.openConversationGeneration = generation;
        client.data.openConversationId = null;
        const result = this.authorizedPeer(BigInt(userId), conversationId).then(peer => {
            if (Number(client.data.openConversationGeneration) === generation && peer) client.data.openConversationId = conversationId.toString();
        }).catch(() => undefined);
        client.data.openConversationPromise = result;
        await result;
    }

    private async markRead(client: Socket, data: unknown, acknowledge?: (result: unknown) => void) {
        const fail = () => acknowledge?.({ success: false, readIds: [] });
        const userIdText = this.socketUserId(client);
        const conversationId = this.parseConversationId(data);
        if (!userIdText || !conversationId || !data || typeof data !== "object" || Array.isArray(data)) return fail();
        const messageIdsValue = (data as Record<string, unknown>).messageIds;
        if (!Array.isArray(messageIdsValue) || messageIdsValue.length > 50 || messageIdsValue.some(id => typeof id !== "string" || !/^[1-9]\d{0,19}$/.test(id))) return fail();
        const messageIds = [...new Set(messageIdsValue as string[])].map(id => BigInt(id));
        if (messageIds.some(id => id > 18446744073709551615n)) return fail();
        await client.data.openConversationPromise;
        if (client.data.openConversationId !== conversationId.toString()) return fail();
        const userId = BigInt(userIdText);
        const peer = await this.authorizedPeer(userId, conversationId);
        if (!peer) return fail();
        const visibleMessages = await this.prisma.messages.findMany({
            where: { id: { in: messageIds }, conversation_id: conversationId, sender_id: peer, deleted_at: null },
            select: { id: true },
        });
        if (visibleMessages.length) {
            await this.prisma.message_reads.createMany({
                data: visibleMessages.map(message => ({ message_id: message.id, user_id: userId })),
                skipDuplicates: true,
            });
        }
        const readIds = visibleMessages.map(message => message.id.toString());
        if (readIds.length) {
            const event = { conversationId: conversationId.toString(), messageIds: readIds, status: "read", readAt: new Date().toISOString() };
            this.notifyMessageStatus(peer, event);
            this.notifyMessageStatus(userId, event);
        }
        acknowledge?.({ success: true, readIds });
    }

    private async removeSocketTyping(client: Socket, userId: string) {
        for (const [conversationId, users] of this.typing) {
            const sockets = users.get(userId);
            const timerKey = `${conversationId}:${userId}:${client.id}`;
            const timer = this.typingTimers.get(timerKey);
            if (timer) clearTimeout(timer);
            this.typingTimers.delete(timerKey);
            if (!sockets?.delete(client.id) || sockets.size > 0) continue;
            users.delete(userId);
            const parsedId = BigInt(conversationId);
            const members = await this.prisma.conversation_members.findMany({ where: { conversation_id: parsedId, left_at: null }, select: { user_id: true } });
            const peer = members.find(member => member.user_id.toString() !== userId)?.user_id.toString();
            await this.emitTyping(conversationId, userId, false, peer);
            if (users.size === 0) this.typing.delete(conversationId);
        }
    }

    private async emitTyping(conversationId: string, userId: string, isTyping: boolean, peerId?: string) {
        let target = peerId;
        if (!target) {
            const members = await this.prisma.conversation_members.findMany({ where: { conversation_id: BigInt(conversationId), left_at: null }, select: { user_id: true } });
            target = members.find(member => member.user_id.toString() !== userId)?.user_id.toString();
        }
        if (target) this.server?.to(this.userRoom(target)).emit("typing:update", { conversationId, userId, isTyping });
    }

    private parseConversationId(data: unknown): bigint | null {
        if (!data || typeof data !== "object" || Array.isArray(data)) return null;
        const value = (data as Record<string, unknown>).conversationId;
        if (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value)) return null;
        const id = BigInt(value);
        return id <= 18446744073709551615n ? id : null;
    }

    private async markDelivered(client: Socket, data: unknown) {
        const userIdText = this.socketUserId(client);
        const conversationId = this.parseConversationId(data);
        if (!userIdText || !conversationId || !data || typeof data !== "object") return;
        const messageIdValue = (data as Record<string, unknown>).messageId;
        if (typeof messageIdValue !== "string" || !/^[1-9]\d{0,19}$/.test(messageIdValue)) return;
        const messageId = BigInt(messageIdValue);
        if (messageId > 18446744073709551615n) return;
        const userId = BigInt(userIdText);
        const peer = await this.authorizedPeer(userId, conversationId);
        if (!peer) return;
        const message = await this.prisma.messages.findFirst({
            where: { id: messageId, conversation_id: conversationId, sender_id: peer, deleted_at: null },
            select: { id: true, delivered_at: true },
        });
        if (!message || message.delivered_at) return;
        const deliveredAt = new Date();
        const updated = await this.prisma.messages.updateMany({
            where: { id: messageId, conversation_id: conversationId, sender_id: peer, delivered_at: null },
            data: { delivered_at: deliveredAt },
        });
        if (updated.count) this.notifyMessageStatus(peer, { conversationId: conversationId.toString(), messageId: messageId.toString(), status: "delivered", deliveredAt: deliveredAt.toISOString() });
    }

    private parseLivestreamId(data: unknown): bigint | null {
        if (!data || typeof data !== "object" || Array.isArray(data)) return null;
        const value = (data as Record<string, unknown>).livestreamId;
        if (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value)) return null;
        const id = BigInt(value);
        return id <= 18446744073709551615n ? id : null;
    }

    private async canJoinLivestream(userId: bigint, hostId: bigint, visibility: string): Promise<boolean> {
        if (userId === hostId) return true;
        if (visibility === "private") return false;
        const low = userId < hostId ? userId : hostId;
        const high = userId < hostId ? hostId : userId;
        const [blocked, accepted] = await Promise.all([
            this.prisma.friendships.findFirst({ where: { user_low_id: low, user_high_id: high, status: "blocked" }, select: { id: true } }),
            visibility === "friends"
                ? this.prisma.friendships.findFirst({ where: { user_low_id: low, user_high_id: high, status: "accepted" }, select: { id: true } })
                : Promise.resolve(null),
        ]);
        return !blocked && (visibility === "public" || Boolean(accepted));
    }

    private async joinLivestream(client: Socket, data: unknown) {
        const userText = this.socketUserId(client);
        const id = this.parseLivestreamId(data);
        if (!userText || !id) return { success: false };
        const userId = BigInt(userText);
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, select: { id: true, room_name: true, host_id: true, visibility: true, status: true } });
        if (!stream || stream.status !== "live" || !(await this.canJoinLivestream(userId, stream.host_id, stream.visibility))) return { success: false };
        const room = this.livestreamRoom(id);
        await client.join(room);
        const joined = Array.isArray(client.data.liveStreamIds) ? client.data.liveStreamIds as string[] : [];
        if (!joined.includes(id.toString())) joined.push(id.toString());
        client.data.liveStreamIds = joined;
        client.emit("livestream:status", { livestreamId: id.toString(), status: "live" });
        await this.emitLivestreamViewerCount(stream.id, stream.host_id, stream.room_name, "livestream:viewer-joined");
        return { success: true };
    }

    private async leaveLivestream(client: Socket, data: unknown) {
        const userText = this.socketUserId(client);
        const id = this.parseLivestreamId(data);
        if (!userText || !id) return;
        const joined = Array.isArray(client.data.liveStreamIds) ? client.data.liveStreamIds as string[] : [];
        if (!joined.includes(id.toString())) return;
        joined.splice(joined.indexOf(id.toString()), 1);
        client.data.liveStreamIds = joined;
        await client.leave(this.livestreamRoom(id));
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, select: { id: true, host_id: true, room_name: true, status: true } });
        if (stream?.status === "live") await this.emitLivestreamViewerCount(stream.id, stream.host_id, stream.room_name, "livestream:viewer-left");
    }

    private async emitLivestreamViewerCount(id: bigint, hostId: bigint, roomName: string, eventName: "livestream:viewer-joined" | "livestream:viewer-left") {
        try {
            const participants = await this.livekit.listRoomParticipants(roomName);
            const viewerCount = participants.filter(participant => participant.identity !== `host-${hostId}`).length;
            const payload = { livestreamId: id.toString(), viewerCount };
            this.server?.to(this.livestreamRoom(id)).emit(eventName, payload);
            this.server?.to(this.livestreamRoom(id)).emit("livestream:viewer-count", payload);
        } catch { /* LiveKit webhook events can refresh the count after a transient API failure. */ }
    }

    private async sendLivestreamChat(client: Socket, data: unknown) {
        const userText = this.socketUserId(client);
        const id = this.parseLivestreamId(data);
        if (!userText || !id || !data || typeof data !== "object" || Array.isArray(data)) return { success: false };
        const contentValue = (data as Record<string, unknown>).content;
        if (typeof contentValue !== "string") return { success: false };
        const content = contentValue.trim();
        if (!content || content.length > 500 || !client.rooms.has(this.livestreamRoom(id))) return { success: false };
        const userId = BigInt(userText);
        const stream = await this.prisma.livestreams.findUnique({ where: { id }, select: { id: true, host_id: true, visibility: true, status: true } });
        if (!stream || stream.status !== "live" || !(await this.canJoinLivestream(userId, stream.host_id, stream.visibility))) return { success: false };
        const message = await this.prisma.livestream_chat_messages.create({
            data: { livestream_id: id, sender_id: userId, content },
            include: { sender: { select: { id: true, user_name: true, first_name: true, last_name: true, avatar: true } } },
        });
        const payload = {
            livestreamId: id.toString(), id: message.id.toString(), content: message.content, createdAt: message.created_at.toISOString(),
            sender: {
                id: message.sender.id.toString(),
                name: [message.sender.last_name, message.sender.first_name].filter(Boolean).join(" ") || message.sender.user_name || "Người dùng NexChat",
                avatar: await this.livestreamAvatar(message.sender.avatar),
            },
        };
        this.server?.to(this.livestreamRoom(id)).emit("livestream:chat:new", payload);
        return { success: true, message: payload };
    }

    private userRoom(userId: bigint | string) {
        return `user:${userId.toString()}`;
    }

    private livestreamRoom(id: bigint | string) {
        return `livestream:${id.toString()}`;
    }

    private async livestreamAvatar(value: string | null): Promise<string | null> {
        if (!value) return null;
        if (!value.startsWith("profiles/")) return value;
        try { return this.storage ? await this.storage.url(value, null, 300) : null; } catch { return null; }
    }
}
