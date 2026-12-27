import { describe, expect, it } from "vitest";

import { defineBot } from "../../src/bot/builder.js";
import {
  BotCallbackAnswerBodySchema,
  BotClearButtonsBodySchema,
  BotDeleteBodySchema,
  BotEditBodySchema,
  BotFlowAskBodySchema,
  BotRefreshKeyboardBodySchema,
  BotReplyBodySchema,
  BotReplyFileJsonBodySchema,
  RemoteBotManifestSchema,
  RemoteInvocationHeartbeatSchema,
  RemoteInvocationResultSchema,
  serializeBotManifest,
  UserStatePutBodySchema,
} from "../../src/bot/remote-protocol.js";

describe("serializeBotManifest & RemoteBotManifestSchema", () => {
  it("serializes a full BotExtension into a schema-valid manifest", () => {
    const ext = defineBot()
      .registration({
        mode: "open",
        beforeRegister: async () => {
          await Promise.resolve();
          return { action: "allow" };
        },
        beforeFinalizeRegister: async () => {
          await Promise.resolve();
          return { action: "allow" };
        },
      })
      .keyboard({
        hideBuiltins: ["mute"],
        builtinLabels: { status: "My Status" },
        inputFieldPlaceholder: "Ask anything...",
        unregisteredKeyboard: [[{ text: "Register" }]],
        layout: (_ctx, builtins) => [[{ text: builtins.status.label }]],
      })
      .menuButton({
        id: "profile",
        label: "Profile",
        visibility: "subscriber",
        placement: "top",
        row: 0,
        order: 1,
        concurrency: "ignore",
        handler: async () => {
          await Promise.resolve();
        },
      })
      .menuButton({
        id: "vip",
        label: "VIP",
        visibility: () => true,
        handler: async () => {
          await Promise.resolve();
        },
      })
      .command(
        "ping",
        { description: "Ping bot", access: "any", showInMenu: true },
        async () => {
          await Promise.resolve();
        }
      )
      .action(
        "approve",
        { access: "admin", concurrency: "parallel" },
        async () => {
          await Promise.resolve();
        }
      )
      .stage("afterRegister", "Welcome!")
      .stage("help", {
        mode: "after",
        message: () => "Dynamic help",
        handler: async () => {
          await Promise.resolve();
        },
      })
      .stage("leave", {
        mode: "replace",
        message: { text: "Goodbye!" },
      })
      .copy({
        startCommandDescription: "Begin",
        buttons: { cancel: "Stop" },
        toasts: { cancelled: "Stopped" },
        messages: { unmutedHtml: "Unmuted" },
      })
      .onMessage(async () => {
        await Promise.resolve();
      })
      .toExtension();

    const manifest = serializeBotManifest(ext);
    const parsed = RemoteBotManifestSchema.parse(manifest);

    expect(parsed.registration).toEqual({
      mode: "open",
      hasBeforeRegister: true,
      hasBeforeFinalizeRegister: true,
    });
    expect(parsed.keyboard?.hasDynamicLayout).toBe(true);
    expect(parsed.keyboard?.hideBuiltins).toEqual(["mute"]);
    expect(parsed.keyboard?.builtinLabels).toEqual({ status: "My Status" });
    expect(parsed.menuButtons).toEqual([
      {
        id: "profile",
        label: "Profile",
        visibility: "subscriber",
        placement: "top",
        row: 0,
        order: 1,
        concurrency: "ignore",
      },
      {
        id: "vip",
        label: "VIP",
        visibility: "dynamic",
        placement: undefined,
        row: undefined,
        order: undefined,
        concurrency: undefined,
      },
    ]);
    expect(parsed.commands).toEqual([
      {
        name: "ping",
        description: "Ping bot",
        access: "any",
        showInMenu: true,
        concurrency: undefined,
      },
    ]);
    expect(parsed.actions).toEqual([
      {
        id: "approve",
        access: "admin",
        concurrency: "parallel",
      },
    ]);
    expect(parsed.stages?.afterRegister).toEqual({
      explicitMode: false,
      staticMessage: "Welcome!",
      hasMessageFn: false,
      hasHandler: false,
    });
    expect(parsed.stages?.help).toEqual({
      mode: "after",
      explicitMode: true,
      staticMessage: undefined,
      hasMessageFn: true,
      hasHandler: true,
    });
    expect(parsed.stages?.leave).toEqual({
      mode: "replace",
      explicitMode: true,
      staticMessage: { text: "Goodbye!" },
      hasMessageFn: false,
      hasHandler: false,
    });
    expect(parsed.copy?.buttons?.cancel).toBe("Stop");
    expect(parsed.hasOnMessage).toBe(true);
  });

  it("serializes a minimal empty extension cleanly", () => {
    const manifest = serializeBotManifest({});
    const parsed = RemoteBotManifestSchema.parse(manifest);
    expect(parsed.hasOnMessage).toBe(false);
    expect(parsed.commands).toBeUndefined();
    expect(parsed.stages).toBeUndefined();
  });
});

describe("Remote RPC body schemas", () => {
  it("validates invocation result and heartbeat payloads", () => {
    expect(
      RemoteInvocationResultSchema.parse({
        sessionId: "sess-1",
        ok: true,
        result: { action: "allow" },
        callbackAnswered: true,
      })
    ).toMatchObject({ ok: true, callbackAnswered: true });

    expect(
      RemoteInvocationResultSchema.parse({
        sessionId: "sess-1",
        ok: false,
        error: "boom",
      })
    ).toMatchObject({ ok: false, error: "boom" });

    expect(
      RemoteInvocationHeartbeatSchema.parse({ sessionId: "sess-1" })
    ).toEqual({ sessionId: "sess-1" });
  });

  it("validates bot action and user state RPC payloads", () => {
    expect(BotReplyBodySchema.parse({ chatId: 123, payload: "hello" })).toEqual(
      { chatId: 123, payload: "hello" }
    );

    expect(
      BotReplyFileJsonBodySchema.parse({
        chatId: 123,
        filePath: "/tmp/a.txt",
        kind: "document",
      })
    ).toMatchObject({ chatId: 123, kind: "document" });

    expect(
      BotEditBodySchema.parse({
        chatId: 123,
        telegramMessageId: 42,
        payload: { text: "updated" },
      })
    ).toMatchObject({ telegramMessageId: 42 });

    expect(
      BotDeleteBodySchema.parse({ chatId: 123, telegramMessageId: 42 })
    ).toEqual({ chatId: 123, telegramMessageId: 42 });

    expect(
      BotClearButtonsBodySchema.parse({ chatId: 123, telegramMessageId: 42 })
    ).toEqual({ chatId: 123, telegramMessageId: 42 });

    expect(
      BotRefreshKeyboardBodySchema.parse({ chatId: 123, text: "Updated" })
    ).toMatchObject({ chatId: 123, text: "Updated" });

    expect(
      BotCallbackAnswerBodySchema.parse({ text: "Saved", showAlert: true })
    ).toEqual({ text: "Saved", showAlert: true });

    expect(
      BotFlowAskBodySchema.parse({
        chatId: 123,
        question: "Your name?",
        timeoutMs: 5000,
      })
    ).toMatchObject({ chatId: 123, question: "Your name?" });

    expect(UserStatePutBodySchema.parse({ value: { step: 2 } })).toEqual({
      value: { step: 2 },
    });
  });
});
