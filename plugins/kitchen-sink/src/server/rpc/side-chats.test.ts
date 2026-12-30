import { expect, onTestFinished, test } from "vite-plus/test";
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
    request: asked("What expiry window does verifyToken use?"),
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
  // `environment` alone says where a side chat runs.
  expect(spawnArgs).not.toHaveProperty("environmentId");
  expect(spawnArgs).not.toHaveProperty("projectName");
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

test("a /side question gets the parent's picks, with its permissions capped", async () => {
  const harness = setupParent();
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    request: asked("Why?"),
  });
  const [args] = harness.inspection.sdk.callsTo("threads.spawn")[0] ?? [];
  expect(args).toMatchObject({
    providerId: "acp-agent",
    model: "parent-model",
    reasoningLevel: "high",
    serviceTier: "fast",
    permissionMode: "accept-edits",
  });
  expect(args).not.toHaveProperty("environmentId");
});

test("a composer request reaches the new side chat as picked, in the parent's environment", async () => {
  const harness = setupParent();
  const image = { type: "localImage", path: "att/shot.png" };
  const file = { type: "localFile", path: "att/notes.md", name: "notes.md" };
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    request: {
      ...composerRequest,
      input: [{ type: "text", text: "Compare these", mentions: [] }, image, file],
      sendAt: 123,
    },
  });
  const args = harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0] as Record<string, unknown>;
  expect(args).toMatchObject({
    providerId: "codex",
    model: "picked-model",
    reasoningLevel: "low",
    // The user picked it, so it is not capped as an inherited mode is.
    permissionMode: "full",
    serviceTier: "default",
    sessionOptions: { thinking: true },
    executionInputSources: { providerId: "explicit", model: "explicit" },
    sendAt: 123,
    projectId: "proj_1",
    environment: { type: "reuse", environmentId: "env_1" },
    parentThreadId: "thr_parent",
    visibility: "hidden",
    parentNotifications: "off",
    title: "Compare these",
  });
  expect(args.input).toEqual([
    expect.objectContaining({ type: "text", visibility: "agent-only" }),
    { type: "text", text: "Compare these", mentions: [] },
    image,
    file,
  ]);
  expect((args.input as { text: string }[])[0]?.text).toContain("Refactor the token verifier.");
});

test("a composer request cannot move a side chat out of its parent's project or environment", async () => {
  const harness = setupParent(null);
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    request: {
      ...composerRequest,
      projectId: "proj_other",
      environment: { type: "reuse", environmentId: "env_other" },
      visibility: "visible",
    },
  });
  expect(harness.inspection.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({
    projectId: "proj_1",
    environment: { type: "project-default" },
    visibility: "hidden",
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

test("an agent command stays the first thing the agent reads", async () => {
  const harness = setupParent();
  const command = { kind: "command", source: "command", name: "review", trigger: "/" };
  await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    quotedText: "A passage",
    request: {
      ...composerRequest,
      input: [
        {
          type: "text",
          text: "/review src",
          mentions: [{ start: 0, end: 7, resource: { ...command, label: "/review" } }],
        },
      ],
    },
  });
  const input = spawnedInput(harness);
  expect(input[0]?.text).toBe("/review src");
  expect(input[1]?.visibility).toBe("agent-only");
  expect(input[1]?.text).toContain("> A passage");
});

test("a side chat of attachments alone is named after the first one", async () => {
  const harness = setupParent();
  const created = (await harness.behavior.callRpc("sideChatCreate", {
    parentThreadId: "thr_parent",
    request: {
      ...composerRequest,
      input: [{ type: "localFile", path: "att/9f/report.pdf", name: "report.pdf" }],
    },
  })) as { sideChat: { title: string } };
  expect(created.sideChat.title).toBe("report.pdf");
});

test.each([
  ["no parts", []],
  ["a blank question", [{ type: "text", text: "  ", mentions: [] }]],
  ["text that is not a string", [{ type: "text", text: 7, mentions: [] }]],
  ["a part bb has no such type of", [{ type: "video", path: "a.mp4" }]],
  ["a file without a path", [{ type: "localFile", name: "a.md" }]],
  ["an image without a path", [{ type: "localImage" }]],
  [
    "a mention that starts nowhere",
    [{ type: "text", text: "Why?", mentions: [{ start: -1, end: 2, resource: { kind: "path" } }] }],
  ],
  [
    "a mention of nothing",
    [{ type: "text", text: "Why?", mentions: [{ start: 0, end: 2, resource: null }] }],
  ],
])("a request with %s is refused before a thread is made", async (_name, input) => {
  const harness = setupParent();
  await expect(
    harness.behavior.callRpc("sideChatCreate", {
      parentThreadId: "thr_parent",
      quotedText: "A passage",
      request: { ...composerRequest, input },
    }),
  ).rejects.toThrow();
  expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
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
