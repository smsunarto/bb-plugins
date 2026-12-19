import { expect, onTestFinished, test } from "bun:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { SIDE_CHATS_CHANNEL } from "../../shared/side-chats.ts";
import {
  buildParentContextHandoff,
  capSideChatPermissionMode,
  deriveSideChatTitle,
  ensureSideChatsTable,
  listSideChatRows,
} from "../lib/side-chats.ts";
import { registerSideChats } from "./side-chats.ts";

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "kitchen-sink" });
  onTestFinished(() => harness.lifecycle.dispose());
  registerSideChats(bb);
  return { bb, harness };
}

test("ensureSideChatsTable is idempotent on repeated calls", () => {
  const { bb } = setup();
  const db = bb.storage.database();
  ensureSideChatsTable(db);
  ensureSideChatsTable(db);
  expect(listSideChatRows(db, "thr_parent")).toEqual([]);
});

test("permission mode caps full access to auto and falls back to accept-edits for ACP providers", () => {
  expect(capSideChatPermissionMode("full")).toBe("auto");
  expect(capSideChatPermissionMode("auto")).toBe("auto");
  expect(capSideChatPermissionMode("accept-edits")).toBe("accept-edits");
  expect(capSideChatPermissionMode(undefined)).toBe("auto");
  // ACP providers only support accept-edits and full (never auto)
  expect(capSideChatPermissionMode("full", ["accept-edits", "full"])).toBe("accept-edits");
  expect(capSideChatPermissionMode(undefined, ["accept-edits", "full"])).toBe("accept-edits");
  expect(capSideChatPermissionMode("full", ["full"])).toBe("full");
});

test("deriveSideChatTitle picks first non-empty line and bounds length", () => {
  expect(deriveSideChatTitle("\n  Why did the build fail?\nMore details")).toBe(
    "Why did the build fail?",
  );
  const long = "a".repeat(120);
  const derived = deriveSideChatTitle(long);
  expect(derived.length).toBeLessThanOrEqual(72);
  expect(derived.endsWith("…")).toBe(true);
});

test("sideChatCreate spawns a hidden child thread inheriting parent context and capped permissions", async () => {
  const { harness } = setup();
  const parent = makeThreadResponse({
    id: "thr_parent",
    projectId: "proj_1",
    environmentId: "env_1",
    providerId: "codex",
    title: "Refactor auth middleware",
  });
  harness.sdk.stub("threads.get", ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_parent") return parent;
    throw Object.assign(new Error("Not found"), { status: 404, code: "thread_not_found" });
  });
  harness.sdk.stub("threads.defaultExecutionOptions", () => ({
    model: "gpt-5.4",
    permissionMode: "full",
    reasoningLevel: "high",
    serviceTier: "default",
    source: "client/thread/start",
  }));
  harness.sdk.stub("threads.timeline", () => ({
    rows: [
      { kind: "conversation", role: "user", text: "Let's refactor the token verifier." },
      { kind: "conversation", role: "assistant", text: "I updated verifyToken in src/auth.ts." },
    ],
  }));
  harness.sdk.stub("threads.spawn", () =>
    makeThreadResponse({
      id: "thr_side_1",
      parentThreadId: "thr_parent",
      visibility: "hidden",
      status: "active",
    }),
  );

  const created = (await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "What expiry window does verifyToken use?",
    quotedText: "I updated verifyToken in src/auth.ts.",
  })) as {
    sideChat: { id: string; parentThreadId: string; title: string; quotedText: string | null };
  };

  expect(created.sideChat.id).toBe("thr_side_1");
  expect(created.sideChat.parentThreadId).toBe("thr_parent");
  expect(created.sideChat.title).toBe("What expiry window does verifyToken use?");
  expect(created.sideChat.quotedText).toBe("I updated verifyToken in src/auth.ts.");

  const spawnCalls = harness.inspection.sdk.callsTo("threads.spawn");
  expect(spawnCalls).toHaveLength(1);
  const spawnArgs = spawnCalls[0]?.[0] as {
    projectId: string;
    environment: { type: string; environmentId?: string };
    parentThreadId: string;
    lifecycleOwnerThreadId: string;
    parentNotifications: string;
    visibility: string;
    providerId: string;
    model: string;
    permissionMode: string;
    input: Array<{ type: string; text: string; visibility?: string }>;
  };
  expect(spawnArgs.projectId).toBe("proj_1");
  expect(spawnArgs.environment).toEqual({ type: "reuse", environmentId: "env_1" });
  expect(spawnArgs.parentThreadId).toBe("thr_parent");
  expect(spawnArgs.lifecycleOwnerThreadId).toBe("thr_parent");
  expect(spawnArgs.parentNotifications).toBe("off");
  expect(spawnArgs.visibility).toBe("hidden");
  expect(spawnArgs.providerId).toBe("codex");
  expect(spawnArgs.model).toBe("gpt-5.4");
  expect(spawnArgs.permissionMode).toBe("auto");
  expect(spawnArgs.input).toHaveLength(2);
  expect(spawnArgs.input[0]?.visibility).toBe("agent-only");
  expect(spawnArgs.input[0]?.text).toContain("Refactor auth middleware");
  expect(spawnArgs.input[0]?.text).toContain("I updated verifyToken in src/auth.ts.");
  expect(spawnArgs.input[1]?.visibility).toBeUndefined();
  expect(spawnArgs.input[1]?.text).toContain("> I updated verifyToken in src/auth.ts.");
  expect(spawnArgs.input[1]?.text).toContain("What expiry window does verifyToken use?");

  expect(
    harness.realtimeSignals.some(
      (entry) =>
        entry.channel === SIDE_CHATS_CHANNEL &&
        (entry.payload as { parentThreadId?: string; reason?: string }).parentThreadId ===
          "thr_parent" &&
        (entry.payload as { reason?: string }).reason === "created",
    ),
  ).toBe(true);
});

test("sideChatList reconciles live statuses and prunes externally deleted side chats", async () => {
  const { harness } = setup();
  const parent = makeThreadResponse({ id: "thr_parent", projectId: "proj_1" });
  let spawnCount = 0;
  harness.sdk.stub("threads.get", () => parent);
  harness.sdk.stub("threads.defaultExecutionOptions", () => null);
  harness.sdk.stub("threads.timeline", () => ({ rows: [] }));
  harness.sdk.stub("threads.spawn", () => {
    spawnCount += 1;
    return makeThreadResponse({
      id: `thr_side_${spawnCount}`,
      visibility: "hidden",
      status: "pending",
    });
  });

  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "First question",
  });
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "Second question",
  });

  // Simulate side_1 deleted externally and side_2 now idle.
  harness.sdk.stub("threads.list", () => [
    makeThreadResponse({ id: "thr_side_2", status: "idle", visibility: "hidden" }),
  ]);

  const listed = (await harness.behavior.callRpc("sideChatList", {
    parentThreadId: "thr_parent",
  })) as { sideChats: Array<{ id: string; status: string }> };

  expect(listed.sideChats).toHaveLength(1);
  expect(listed.sideChats[0]?.id).toBe("thr_side_2");
  expect(listed.sideChats[0]?.status).toBe("idle");
});

test("sideChatSend sends follow-up turn and refuses untracked side chats", async () => {
  const { harness } = setup();
  const parent = makeThreadResponse({ id: "thr_parent", projectId: "proj_1" });
  harness.sdk.stub("threads.get", () => parent);
  harness.sdk.stub("threads.defaultExecutionOptions", () => null);
  harness.sdk.stub("threads.timeline", () => ({ rows: [] }));
  harness.sdk.stub("threads.spawn", () =>
    makeThreadResponse({ id: "thr_side_1", visibility: "hidden", status: "idle" }),
  );
  harness.sdk.stub("threads.send", () => ({ delivery: "sent" }));

  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "Initial question",
  });

  const sent = (await harness.behavior.callRpc("sideChatSend", {
    sideChatThreadId: "thr_side_1",
    message: "Follow-up detail?",
  })) as { sideChatThreadId: string; delivery: string };

  expect(sent).toEqual({ sideChatThreadId: "thr_side_1", delivery: "sent" });
  expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
  expect(harness.inspection.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
    threadId: "thr_side_1",
    mode: "queue-if-active",
    input: [{ type: "text", text: "Follow-up detail?", mentions: [] }],
  });

  await expect(
    harness.behavior.callRpc("sideChatSend", {
      sideChatThreadId: "thr_unknown",
      message: "Hello?",
    }),
  ).rejects.toThrow(/not found/i);
});

test("sideChatPromoteSummary formats latest assistant output and refuses empty answers", async () => {
  const { harness } = setup();
  const parent = makeThreadResponse({ id: "thr_parent", projectId: "proj_1" });
  harness.sdk.stub("threads.get", () => parent);
  harness.sdk.stub("threads.defaultExecutionOptions", () => null);
  harness.sdk.stub("threads.timeline", () => ({ rows: [] }));
  harness.sdk.stub("threads.spawn", () =>
    makeThreadResponse({ id: "thr_side_1", visibility: "hidden", status: "idle" }),
  );

  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "What is the token TTL?",
  });

  harness.sdk.stub("threads.output", () => ({ output: null }));
  await expect(
    harness.behavior.callRpc("sideChatPromoteSummary", {
      parentThreadId: "thr_parent",
      sideChatThreadId: "thr_side_1",
    }),
  ).rejects.toThrow(/answer/i);

  harness.sdk.stub("threads.output", () => ({
    output: "Access tokens expire after 15 minutes (`ACCESS_TOKEN_TTL_SECONDS = 900`).",
  }));

  const promoted = (await harness.behavior.callRpc("sideChatPromoteSummary", {
    parentThreadId: "thr_parent",
    sideChatThreadId: "thr_side_1",
  })) as { sideChatThreadId: string; title: string; snippet: string };

  expect(promoted.sideChatThreadId).toBe("thr_side_1");
  expect(promoted.title).toBe("What is the token TTL?");
  expect(promoted.snippet).toContain('From side chat ("What is the token TTL?"):');
  expect(promoted.snippet).toContain("ACCESS_TOKEN_TTL_SECONDS = 900");
});

test("sideChatDelete deletes hidden thread and removes DB link idempotently", async () => {
  const { bb, harness } = setup();
  const parent = makeThreadResponse({ id: "thr_parent", projectId: "proj_1" });
  harness.sdk.stub("threads.get", () => parent);
  harness.sdk.stub("threads.defaultExecutionOptions", () => null);
  harness.sdk.stub("threads.timeline", () => ({ rows: [] }));
  harness.sdk.stub("threads.spawn", () =>
    makeThreadResponse({ id: "thr_side_1", visibility: "hidden", status: "idle" }),
  );
  harness.sdk.stub("threads.delete", () => ({ ok: true }));

  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "Quick check",
  });

  const first = await harness.behavior.callRpc("sideChatDelete", {
    sideChatThreadId: "thr_side_1",
  });
  expect(first).toEqual({ deleted: true, sideChatThreadId: "thr_side_1" });
  expect(harness.inspection.sdk.callsTo("threads.delete")).toHaveLength(1);
  expect(listSideChatRows(bb.storage.database(), "thr_parent")).toEqual([]);

  const second = await harness.behavior.callRpc("sideChatDelete", {
    sideChatThreadId: "thr_side_1",
  });
  expect(second).toEqual({ deleted: false, sideChatThreadId: "thr_side_1" });
});

test("lifecycle events update side-chat previews and clean up on parent archive and delete_finalize", async () => {
  const { bb, harness } = setup();
  const parent = makeThreadResponse({ id: "thr_parent", projectId: "proj_1" });
  let counter = 0;
  harness.sdk.stub("threads.get", () => parent);
  harness.sdk.stub("threads.defaultExecutionOptions", () => null);
  harness.sdk.stub("threads.timeline", () => ({ rows: [] }));
  harness.sdk.stub("threads.spawn", () => {
    counter += 1;
    return makeThreadResponse({
      id: `thr_side_${counter}`,
      visibility: "hidden",
      status: "active",
    });
  });
  harness.sdk.stub("threads.archive", () => ({ archivedThreadIds: [] }));
  harness.sdk.stub("threads.delete", () => ({ ok: true }));

  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "Question A",
  });

  // Side chat settles idle with answer preview.
  await harness.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: "thr_side_1", visibility: "hidden", status: "idle" }),
    lastAssistantText: "The answer is 42.",
  });
  const rowsAfterIdle = listSideChatRows(bb.storage.database(), "thr_parent");
  expect(rowsAfterIdle[0]?.status).toBe("idle");
  expect(rowsAfterIdle[0]?.last_message_preview).toBe("The answer is 42.");

  // Archiving the parent archives and removes its side chats.
  await harness.emitThreadEvent("thread.archived", { thread: parent });
  expect(harness.inspection.sdk.callsTo("threads.archive")).toHaveLength(1);
  expect(harness.inspection.sdk.callsTo("threads.archive")[0]?.[0]).toEqual({
    threadId: "thr_side_1",
  });
  expect(listSideChatRows(bb.storage.database(), "thr_parent")).toEqual([]);

  // Create another side chat and verify thread.delete_finalize cleans it up and returns proceed.
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    question: "Question B",
  });
  const finalize = harness.registrations.hooks["thread.delete_finalize"];
  expect(finalize).not.toBeNull();
  const decision = await finalize!({ threadId: "thr_parent", projectId: "proj_1" });
  expect(decision).toEqual({ action: "proceed" });
  expect(harness.inspection.sdk.callsTo("threads.delete")).toHaveLength(1);
  expect(harness.inspection.sdk.callsTo("threads.delete")[0]?.[0]).toEqual({
    threadId: "thr_side_2",
    childThreadsConfirmed: true,
  });
  expect(listSideChatRows(bb.storage.database(), "thr_parent")).toEqual([]);
});

test("buildParentContextHandoff bounds long parent transcripts cleanly", () => {
  const rows = Array.from({ length: 15 }, (_, index) => ({
    kind: "conversation" as const,
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `Message ${index}: ` + "x".repeat(1500),
  }));
  const handoff = buildParentContextHandoff({
    parentThread: { id: "thr_p", title: "Big thread", titleFallback: null },
    rows: rows as never,
    quotedText: "Specific snippet",
  });
  expect(handoff).toContain("Big thread");
  expect(handoff).toContain("Specific snippet");
  expect(handoff).toContain("Message 14:");
  expect(handoff).not.toContain("Message 0:");
});
