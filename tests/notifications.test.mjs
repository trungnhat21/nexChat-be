import test from "node:test";
import assert from "node:assert/strict";
import { NotificationsController } from "../dist/notifications/notifications.controller.js";

test("notification API converts stored profile avatar keys into signed image URLs", async () => {
    const storedAvatar = "profiles/12/7f961c3a-482e-4f48-a6d9-baa4c8d067aa.jpg";
    const notifications = {
        getNotifications: async () => [{
            id: 8n, type: "new_post", reference_id: 10n, is_read: false, created_at: new Date("2026-11-30T12:00:00Z"),
            users_notifications_actor_idTousers: { id: 12n, user_name: "trung", first_name: "Trung", last_name: "Nguyen", avatar: storedAvatar },
        }],
        getUnreadCount: async () => 1,
    };
    const storage = { url: async (key, type) => {
        assert.equal(key, storedAvatar);
        assert.equal(type, null);
        return "https://media.example.test/signed-avatar";
    } };
    const controller = new NotificationsController(notifications, storage);
    const response = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
    await controller.getNotifications({ userId: 20n }, response);
    assert.equal(response.code, 200);
    assert.equal(response.data.notifications[0].actor.avatar, "https://media.example.test/signed-avatar");
});

test("notification API falls back to initials instead of returning an unusable private storage key", async () => {
    const notifications = {
        getNotifications: async () => [{
            id: 8n, type: "new_post", reference_id: 10n, is_read: false, created_at: new Date(),
            users_notifications_actor_idTousers: { id: 12n, user_name: "trung", first_name: "Trung", last_name: "Nguyen", avatar: "profiles/invalid-key" },
        }],
        getUnreadCount: async () => 1,
    };
    const controller = new NotificationsController(notifications, { url: async () => { throw new Error("storage unavailable"); } });
    const response = { status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
    await controller.getNotifications({ userId: 20n }, response);
    assert.equal(response.code, 200);
    assert.equal(response.data.notifications[0].actor.avatar, null);
});
