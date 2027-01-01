import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import {
  buildParentContextHandoff,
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

/** What `/side` sends: the question alone, so the picks are the parent's. */
function asked(text: string) {
  return { input: [{ type: "text", text, mentions: [] }] };
}

test("ensureSideChatsTable is idempotent on repeated calls", () => {
  const { bb } = setup();
  const db = bb.storage.database();
  ensureSideChatsTable(db);
  ensureSideChatsTable(db);
  expect(listSideChatRows(db, "thr_parent")).toEqual([]);
});

function setupParent(environmentId: string | null = "env_1") {
  const { harness } = setup();
  harness.sdk.stub("threads.get", () =>
    makeThreadResponse({
      id: "thr_parent",
      projectId: "proj_1",
      environmentId,
      providerId: "acp-agent",
      title: "Refactor auth middleware",
    }),
  );
  harness.sdk.stub("threads.defaultExecutionOptions", () => ({
    model: "parent-model",
    permissionMode: "full",
    reasoningLevel: "high",
    serviceTier: "fast",
    source: "client/thread/start",
  }));
  harness.sdk.stub("projects.get", () => ({ id: "proj_1", kind: "standard", name: "side-demo" }));
  harness.sdk.stub("providers.list", () => [
    { id: "acp-agent", capabilities: { permissionModes: ["accept-edits", "full"] } },
  ]);
  harness.sdk.stub("threads.timeline", () => ({
    rows: [{ kind: "conversation", role: "user", text: "Refactor the token verifier." }],
  }));
  harness.sdk.stub("threads.spawn", () =>
    makeThreadResponse({ id: "thr_side_1", visibility: "hidden", status: "active" }),
  );
  return harness;
}

function spawnedInput(harness: ReturnType<typeof setupParent>) {
  const [args] = harness.inspection.sdk.callsTo("threads.spawn")[0] ?? [];
  return (args as { input: Array<Record<string, unknown>> }).input;
}

const composerRequest = {
  providerId: "codex",
  model: "picked-model",
  reasoningLevel: "low",
  permissionMode: "full",
  serviceTier: "default",
  sessionOptions: { thinking: true },
  executionInputSources: { providerId: "explicit", model: "explicit" },
  input: [{ type: "text", text: "Why?", mentions: [] }],
};

test("sideChatDefaults reads the parent's place and picks, with its permissions capped", async () => {
  const harness = setupParent();
  expect(
    await harness.behavior.callRpc("sideChatDefaults", { parentThreadId: "thr_parent" }),
  ).toEqual({
    projectId: "proj_1",
    projectName: "side-demo",
    environmentId: "env_1",
    providerId: "acp-agent",
    model: "parent-model",
    reasoningLevel: "high",
    serviceTier: "fast",
    permissionMode: "accept-edits",
  });
});

test("a quoted passage goes above the question and its mentions still point at their text", async () => {
  const harness = setupParent();
  const text = "See @README.md";
  const resource = { kind: "path", source: "workspace", path: "README.md", entryKind: "file" };
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    quotedText: "First line\nSecond line",
    request: {
      ...composerRequest,
      input: [
        {
          type: "text",
          text,
          mentions: [{ start: 4, end: text.length, resource: { ...resource, label: "README.md" } }],
        },
      ],
    },
  });
  const question = spawnedInput(harness)[1] as {
    text: string;
    mentions: { start: number; end: number }[];
  };
  expect(question.text).toBe(`> First line\n> Second line\n\n${text}`);
  const [mention] = question.mentions;
  expect(question.text.slice(mention!.start, mention!.end)).toBe("@README.md");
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
    request: asked("First question"),
  });
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    request: asked("Second question"),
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
    request: asked("Initial question"),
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
    request: asked("What is the token TTL?"),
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
    request: asked("Quick check"),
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
    request: asked("Question A"),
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
    request: asked("Question B"),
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
