import test from "node:test";
import assert from "node:assert/strict";
import { BadRequestException, NotFoundException, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AuthGuard } from "../dist/auth/auth.guard.js";
import { AuthService } from "../dist/auth/auth.service.js";
import { createAccessToken } from "../dist/utils/token.js";
import { LivestreamsController } from "../dist/livestreams/livestreams.controller.js";
import { NotificationsGateway } from "../dist/notifications/notifications.gateway.js";
import { LivestreamsService } from "../dist/livestreams/livestreams.service.js";
import { parseCreateLivestream, parseLivestreamChatContent, parseLivestreamId } from "../dist/livestreams/livestreams.validation.js";
import { LiveKitService } from "../dist/livekit/livekit.service.js";

const stream = (overrides = {}) => ({
    id: 9n, room_name: "nexchat-live-test", host_id: 1n, title: "Demo", description: "Description", visibility: "public", status: "live",
    started_at: new Date("2026-11-30T12:00:00Z"), ended_at: null, created_at: new Date("2026-11-30T12:00:00Z"),
    host: { id: 1n, user_name: "host", first_name: "Live", last_name: "Host", avatar: null }, ...overrides,
});

test("livestream validators reject malformed IDs, content, and visibility", () => {
    assert.equal(parseLivestreamId("9"), 9n);
    assert.deepEqual(parseCreateLivestream({ title: "  Demo ", description: " hi ", visibility: "friends" }), { title: "Demo", description: "hi", visibility: "friends" });
    assert.equal(parseLivestreamChatContent(" hello "), "hello");
    for (const id of ["0", "-1", "x", "18446744073709551616"]) assert.throws(() => parseLivestreamId(id), BadRequestException);
    for (const input of [{ title: " ", visibility: "public" }, { title: "ok", visibility: "all" }, null]) assert.throws(() => parseCreateLivestream(input), BadRequestException);
    for (const text of [" ", "x".repeat(501), 12]) assert.throws(() => parseLivestreamChatContent(text), BadRequestException);
});

test("livestream API requires the authenticated session and ignores a caller-supplied user ID", async () => {
    const observed = [];
    const service = { listActive: async (...args) => { observed.push(args); return { success: true, livestreams: [] }; } };
    class TestModule {}
    Module({ controllers: [LivestreamsController], providers: [AuthGuard,
        { provide: AuthService, useValue: { getSessionCurrentUser: async (sessionId, userId) => sessionId === "live-test" && userId === 4n ? { id: "4" } : null } },
        { provide: LivestreamsService, useValue: service },
    ] })(TestModule);
    const app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    try {
        assert.equal((await fetch(`${base}/api/livestreams`)).status, 401);
        const response = await fetch(`${base}/api/livestreams?userId=999`, { headers: { Authorization: `Bearer ${createAccessToken(4n, "live-test")}` } });
        assert.equal(response.status, 200);
        assert.deepEqual(observed, [[4n]]);
    } finally { await app.close(); }
});

test("LiveKit livestream tokens restrict publication to the host", async () => {
    const previous = { url: process.env.LIVEKIT_URL, key: process.env.LIVEKIT_API_KEY, secret: process.env.LIVEKIT_API_SECRET };
    process.env.LIVEKIT_URL = "wss://livekit.example.test";
    process.env.LIVEKIT_API_KEY = "test-key";
    process.env.LIVEKIT_API_SECRET = "test-secret-with-enough-entropy";
    try {
        const livekit = new LiveKitService();
        const host = await livekit.issueLivestreamToken("room-private", "1", "Host", "host");
        const viewer = await livekit.issueLivestreamToken("room-private", "2", "Viewer", "viewer");
        const hostClaims = JSON.parse(Buffer.from(host.token.split(".")[1], "base64url").toString("utf8"));
        const viewerClaims = JSON.parse(Buffer.from(viewer.token.split(".")[1], "base64url").toString("utf8"));
        assert.equal(hostClaims.video.room, "room-private");
        assert.equal(hostClaims.video.canPublish, true);
        assert.equal(hostClaims.video.canSubscribe, true);
        assert.equal(viewerClaims.video.room, "room-private");
        assert.equal(viewerClaims.video.canPublish, false);
        assert.equal(viewerClaims.video.canPublishData, false);
        assert.equal(viewerClaims.video.canSubscribe, true);
    } finally {
        for (const [key, value] of [["LIVEKIT_URL", previous.url], ["LIVEKIT_API_KEY", previous.key], ["LIVEKIT_API_SECRET", previous.secret]]) value === undefined ? delete process.env[key] : process.env[key] = value;
    }
});

test("create locks the host row before checking for active streams and persists before issuing host access", async () => {
    let locked = false;
    let inserted;
    let roomCreated = false;
    const tx = {
        $queryRaw: async () => { locked = true; },
        users: { findFirst: async () => ({ id: 1n }) },
        livestreams: {
            findFirst: async () => { assert.equal(locked, true); return null; },
            create: async ({ data }) => { inserted = data; return stream({ ...data, status: "starting" }); },
        },
    };
    const prisma = { $transaction: async callback => callback(tx) };
    const livekit = {
        assertConfigured() {},
        createLivestreamRoom: async () => { roomCreated = true; },
        issueLivestreamToken: async (_room, userId, _name, role) => ({ token: "host-token", identity: `${role}-${userId}`, expiresIn: 3600, url: "wss://live.example.test" }),
    };
    const service = new LivestreamsService(prisma, livekit, {}, {});
    const result = await service.create(1n, { title: "Demo", description: "Description", visibility: "public" });
    assert.equal(inserted.host_id, 1n);
    assert.equal(inserted.status, "starting");
    assert.equal(roomCreated, true);
    assert.equal(result.token, "host-token");
    assert.equal(result.livestream.title, "Demo");
});

test("join enforces private visibility before issuing a LiveKit viewer token", async () => {
    let issued = false;
    const prisma = { livestreams: { findUnique: async () => stream({ visibility: "private" }) } };
    const service = new LivestreamsService(prisma, { issueLivestreamToken: async () => { issued = true; } }, {}, {});
    await assert.rejects(service.join(2n, 9n), NotFoundException);
    assert.equal(issued, false);
});

test("authorized public viewer receives credentials and viewer count excludes the host", async () => {
    const prisma = {
        livestreams: { findUnique: async () => stream() },
        friendships: { findFirst: async () => null },
    };
    const livekit = {
        issueLivestreamToken: async (_room, userId, _name, role) => ({ token: "viewer-token", identity: `${role}-${userId}`, expiresIn: 3600, url: "wss://live.example.test" }),
        listRoomParticipants: async () => [{ identity: "host-1" }, { identity: "viewer-2" }, { identity: "viewer-3" }],
    };
    const service = new LivestreamsService(prisma, livekit, {}, {});
    const result = await service.join(2n, 9n);
    assert.equal(result.token, "viewer-token");
    assert.equal(result.identity, "viewer-2");
    assert.equal(result.livestream.viewerCount, 2);
});

test("ending a stream is idempotent when a webhook has already ended it", async () => {
    const ended = stream({ status: "ended", ended_at: new Date("2026-11-30T12:05:00Z") });
    const prisma = { livestreams: {
        findUnique: async () => ended,
        updateMany: async () => ({ count: 0 }),
    } };
    const notifications = { notifyLivestreamEnded: assert.fail, notifyLivestreamRoom: assert.fail };
    const service = new LivestreamsService(prisma, { listRoomParticipants: async () => [] }, notifications, {});
    const result = await service.end(1n, 9n);
    assert.equal(result.livestream.status, "ended");
});

test("host participant departure ends the persisted stream and closes its room", async () => {
    let ended = false;
    let roomClosed = false;
    const prisma = { livestreams: {
        findUnique: async () => stream(),
        updateMany: async () => { ended = true; return { count: 1 }; },
    } };
    const livekit = { deleteLivestreamRoom: async () => { roomClosed = true; } };
    const notifications = { notifyLivestreamEnded() {}, notifyLivestreamRoom() {} };
    const service = new LivestreamsService(prisma, livekit, notifications, {});
    const result = await service.processWebhook({ event: "participant_left", room: { name: "nexchat-live-test" }, participant: { identity: "host-1" } });
    assert.equal(result.ended, true);
    assert.equal(ended, true);
    assert.equal(roomClosed, true);
});

test("Socket.IO livestream chat persists as a livestream message and trusts the authenticated socket identity", async () => {
    const saved = [];
    const events = [];
    const client = {
        data: { userId: "2" },
        rooms: new Set(["livestream:9"]),
        emit() {},
        join: async room => client.rooms.add(room),
        leave: async room => client.rooms.delete(room),
    };
    const prisma = {
        livestreams: { findUnique: async () => ({ id: 9n, host_id: 1n, room_name: "nexchat-live-test", visibility: "public", status: "live" }) },
        friendships: { findFirst: async () => null },
        livestream_chat_messages: { create: async ({ data }) => {
            saved.push(data);
            return { id: 45n, content: data.content, created_at: new Date("2026-11-30T12:01:00Z"), sender: { id: 2n, user_name: "viewer", first_name: "View", last_name: "Er", avatar: null } };
        } },
    };
    const gateway = new NotificationsGateway({}, prisma, { listRoomParticipants: async () => [{ identity: "host-1" }, { identity: "viewer-2" }] });
    gateway.server = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };
    const result = await gateway.sendLivestreamChat(client, { livestreamId: "9", content: "hello", userId: "1" });
    assert.equal(result.success, true);
    assert.deepEqual(saved, [{ livestream_id: 9n, sender_id: 2n, content: "hello" }]);
    assert.equal(events[0].event, "livestream:chat:new");
    assert.equal(events[0].payload.sender.id, "2");
});

test("Socket.IO rejects livestream chat from a socket outside the authorized livestream room", async () => {
    const gateway = new NotificationsGateway({}, {}, {});
    const result = await gateway.sendLivestreamChat({ data: { userId: "2" }, rooms: new Set() }, { livestreamId: "9", content: "not in room" });
    assert.deepEqual(result, { success: false });
});
