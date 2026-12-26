import { describe, expect, it } from "vitest";

import { buildPushNotificationMessage } from "../src/modules/push/application/push-notification-builder.js";

describe("buildPushNotificationMessage", () => {
  it("builds a chat push with conversation routing data", () => {
    const message = buildPushNotificationMessage({
      id: "notification-id",
      type: "NEW_MESSAGE",
      actor: {
        username: "riya",
        displayName: "Riya",
      },
      payload: {
        conversationId: "conversation-id",
        messageId: "message-id",
      },
    });

    expect(message.title).toBe("Riya");
    expect(message.body).toBe("Riya sent you a message");
    expect(message.data).toEqual(
      expect.objectContaining({
        type: "NEW_MESSAGE",
        notificationId: "notification-id",
        conversationId: "conversation-id",
        actorUsername: "riya",
      }),
    );
  });

  it("builds an official broadcast push with message preview", () => {
    const message = buildPushNotificationMessage({
      id: "official-id",
      type: "NEW_MESSAGE",
      actor: {
        username: "milox",
        displayName: "Milox Official",
      },
      payload: {
        conversationId: "conversation-id",
        messageId: "message-id",
        previewText: "New feature launch today on Milox.",
      },
    });

    expect(message.title).toBe("Milox Official");
    expect(message.body).toBe("New feature launch today on Milox.");
    expect(message.data).toEqual(
      expect.objectContaining({
        type: "NEW_MESSAGE",
        conversationId: "conversation-id",
      }),
    );
  });

  it("builds a like push without conversation data", () => {
    const message = buildPushNotificationMessage({
      id: "like-id",
      type: "NEW_LIKE",
      actor: {
        username: "alex",
        displayName: null,
      },
      payload: { postId: "post-id" },
    });

    expect(message.title).toBe("Milox");
    expect(message.body).toBe("alex liked your post");
    expect(message.data.conversationId).toBeUndefined();
  });

  it("builds a strike push that names the strike type", () => {
    const message = buildPushNotificationMessage({
      id: "strike-id",
      type: "NEW_STRIKE",
      actor: {
        username: "alex",
        displayName: "Alex",
      },
      payload: { postId: "post-id", strikeKind: "FIRE" },
    });

    expect(message.title).toBe("Milox");
    expect(message.body).toBe("Alex sent you a 🔥 Fire Spark on your post");
  });
});
