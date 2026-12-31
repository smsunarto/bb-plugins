import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { threadDeltaSchema } from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_checkRecordedCellReplay as checkReplay,
  experimental_createDeltaAssembler as createAssembler,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { expect, test } from "vite-plus/test";
import {
  historyDeltas,
  replayJournal,
  replayMigration,
} from "../src/server/cloud/compat-replay.ts";
import type { Transcript } from "../src/server/cloud/types.ts";
import { TARGET_MIGRATIONS } from "../src/server/lib/targets.ts";

// Like the server, validate whole batches and reuse the assembler across pages.
// The recorded-cell checker runs BB's ThreadEvent schema and ThreadEventGrammar.
function assemble(...pages: (readonly Transcript[])[]) {
  const threadId = "thr_import";
  const providerId = "devin-cloud";
  const assembler = createAssembler({
    providerId,
    stableItemId: (thread, source) => thread + "/" + source,
  });
  const events = pages.flatMap((page) => {
    const raw = historyDeltas(page);
    const deltas = threadDeltaSchema.array().parse(raw);
    expect(deltas).toStrictEqual(raw); // No fields silently stripped, including on input.provider.
    const batch = assembler.assemble({ threadId, deltas });
    expect(assembler.getOpenTurnId(threadId)).toBeUndefined();
    const turnId = assembler.getLastTurnId(threadId);
    expect(turnId).toBeTruthy();
    for (const event of batch) expect(event).toMatchObject({ scope: { kind: "turn", turnId } });
    return batch;
  });
  const recordedEvents = pages.flatMap((_, index) => {
    const scope = { kind: "turn", turnId: String(index) } as const;
    const common = { threadId, providerThreadId: "session", scope };
    return [
      { ...common, type: "turn/started" },
      { ...common, type: "turn/completed", status: "completed" },
    ] as const;
  });
  const checks = checkReplay({
    provider: providerId,
    cell: "history",
    events,
    recordedEvents,
    stalls: [],
  });
  expect(checks.filter((check) => check.status !== "pass")).toEqual([]);
  return events;
}

test("one ordered turn per page with provider users, stable assistant and tool IDs, and no input acceptance", () => {
  const answer: Transcript = { role: "assistant", id: "agent:a", text: "Done.", createdAt: 3 };
  const user: Transcript = {
    role: "user",
    id: "user:u",
    author: " Ada\r\nLovelace ",
    text: "Run it",
    createdAt: 1,
  };
  const tool: Transcript = {
    role: "tool",
    id: "tool:t",
    name: "Check",
    result: "ok",
    status: "completed",
    createdAt: 2,
  };
  const first = Object.freeze([answer, user, tool, answer]);
  const events = assemble(first, [
    { role: "user", id: "user:next", text: "Again", createdAt: 4 },
    { role: "assistant", id: "agent:next", text: "Done.", createdAt: 4 },
  ]);
  expect(events).toMatchObject([
    { type: "turn/started" },
    {
      type: "item/completed",
      item: { type: "userMessage", content: [{ type: "text", text: "Ada Lovelace · Run it" }] },
    },
    {
      type: "item/started",
      item: { id: "thr_import/tool:t", type: "toolCall", tool: "Check", status: "pending" },
    },
    {
      type: "item/completed",
      item: {
        id: "thr_import/tool:t",
        type: "toolCall",
        tool: "Check",
        status: "completed",
        result: "ok",
      },
    },
    { type: "item/started", item: { id: "thr_import/agent:a", type: "agentMessage", text: "" } },
    {
      type: "item/completed",
      item: { id: "thr_import/agent:a", type: "agentMessage", text: "Done." },
    },
    { type: "turn/completed", status: "completed" },
    { type: "turn/started" },
    {
      type: "item/completed",
      item: { type: "userMessage", content: [{ type: "text", text: "Again" }] },
    },
    { type: "item/started", item: { id: "thr_import/agent:next", type: "agentMessage" } },
    {
      type: "item/completed",
      item: { id: "thr_import/agent:next", type: "agentMessage", text: "Done." },
    },
    { type: "turn/completed", status: "completed" },
  ]);
});

test("empty pages stay idle and malformed keys cannot drop their batch or collide", () => {
  const empty: Transcript[] = [
    { role: "user", id: "user:u", author: "Ada", text: "", createdAt: 0 },
    { role: "assistant", id: "agent:a", text: " \n", createdAt: 1 },
  ];
  expect(historyDeltas([])).toEqual([]);
  expect(historyDeltas(empty)).toEqual([]);
  const events = assemble([
    ...empty,
    { role: "user", id: "user:u", author: "  ", text: "[bb] original", createdAt: 2 },
    { role: "assistant", id: "", text: "Message", createdAt: 3 },
    {
      role: "tool",
      id: "tool:\u001fx",
      name: "Build",
      result: "error",
      status: "failed",
      createdAt: 4,
    },
    { role: "tool", id: "tool:x", name: " ", result: "", status: "interrupted", createdAt: 5 },
  ]);
  const items = events.flatMap((e) => (e.type === "item/completed" ? [e.item] : []));
  expect(items).toMatchObject([
    { type: "userMessage", content: [{ text: "\\[bb] original" }] },
    { type: "agentMessage", text: "Message" },
    { type: "toolCall", tool: "Build", result: "error", status: "failed" },
    {
      type: "toolCall",
      id: "thr_import/tool:x",
      tool: "Devin tool",
      result: "",
      status: "interrupted",
    },
  ]);
  expect(new Set(items.map((item) => item.id)).size).toBe(4);
});

test("a remote author stays a single label, even if it contains Markdown or direction changes", () => {
  const events = assemble([
    { role: "user", id: "user:u", author: "  [Ada](x)\u202e\n> team", text: "Hello", createdAt: 1 },
  ]);
  expect(events[1]).toMatchObject({
    type: "item/completed",
    item: { type: "userMessage", content: [{ text: "\\[Ada\\](x) \\> team · Hello" }] },
  });
});

test("assistant markup stays inert in the completed reply, including nested and glued directives", () => {
  const prose =
    "**Build** Foo::Bar at https://example.com. Run `foo ::bar`. Note: ```inline``` here.";
  const text = [
    prose,
    "::source-control",
    '  ::source-control-landed{prs="a/b#1"}',
    '> > ::inline-vis{file="x.html"}',
    '- ::ui{id="one"} trailing text',
    "1) ::other[label]",
    "[^note]: ::other",
    '\u00a0::source-control-landed{prs="a/b#2"}',
    ":::note",
    "> ```",
    "::after-quote",
  ].join("\r\n");
  const events = assemble([{ role: "assistant", id: "agent:a", text, createdAt: 1 }]);
  const item = events.find((e) => e.type === "item/completed")?.item;
  if (item?.type !== "agentMessage") throw new Error("Missing reply");
  expect(item.text.startsWith(prose)).toBe(true);
  expect(item.text.slice(prose.length)).not.toContain("::");
  expect(item.text.replaceAll("\\:", ":")).toBe(text);
});

test("a fence inside frontmatter, HTML or a list cannot hide a later directive from the adapter", () => {
  const examples = ["---\n```\n---", "<!--\n```\n-->", "- Example\n  ```\n", "```example`\n```"];
  const events = assemble(
    examples.map((source, index) => ({
      id: "agent:" + index,
      role: "assistant",
      createdAt: index,
      text: source + '\n::ui{id="abcdef1234"}',
    })),
  );
  const replies = events.flatMap((e) =>
    e.type === "item/completed" && e.item.type === "agentMessage" ? [e.item.text] : [],
  );
  expect(replies).toHaveLength(examples.length);
  for (const reply of replies) expect(reply).toMatch(/\n\\:\\:ui\{id="abcdef1234"\}$/);
});

test("replayed code stays in fences with languages that no SDK renderer can claim", async () => {
  function register(language: string) {
    return loadPluginApp(async () =>
      definePluginApp((app) => {
        app.slots.experimental_codeFenceRenderer({
          id: "test",
          languages: [language],
          component: () => null,
        });
      }),
    );
  }
  const text = [
    "\ufeff```ui\nCard()\n```",
    "> ~~~~ App\n> source\n> ~~~~",
    "- ````inline-vis\n  html\n  ````",
    "1) >```custom\n   > code\n   > ```",
    "```css\n.a ::before { color: red; }\n```",
    "```cpp\n::std::cout << 1;\n```",
  ].join("\n");
  const events = assemble([{ role: "assistant", id: "agent:b", text, createdAt: 1 }]);
  const item = events.find((e) => e.type === "item/completed")?.item;
  if (item?.type !== "agentMessage") throw new Error("Missing reply");
  expect(item.text.replace(/([`~][ \t]*)\./g, "$1")).toBe(text);
  const languages = [...item.text.matchAll(/(?:`{3,}|~{3,})[ \t]*([^\s`~]+)/g)].map((match) =>
    match[1]!.toLowerCase(),
  );
  expect(languages).toEqual([".ui", ".app", ".inline-vis", ".custom", ".css", ".cpp"]);
  for (const language of languages) {
    await register(language.slice(1));
    await expect(register(language)).rejects.toThrow(/languages must match/);
  }
});

test("only confirmed IDs persist across fake-host reloads, independently per thread", async () => {
  let host = createFakePluginHost({ pluginId: "devin" });
  try {
    const db = host.bb.storage.database();
    const migration = TARGET_MIGRATIONS.indexOf(replayMigration);
    expect(migration).toBeGreaterThan(0);
    host.bb.storage.migrate(db, TARGET_MIGRATIONS.slice(0, migration));
    host.bb.storage.migrate(db, TARGET_MIGRATIONS);
    const journal = replayJournal(db);
    const a: Transcript = { role: "user", id: "user:'a", text: "hello", createdAt: 1 };
    const b: Transcript = { role: "assistant", id: "agent:b", text: "hello", createdAt: 2 };
    const page = [a, b, { ...a, text: "duplicate" }];
    expect(journal.unseen("first", page)).toEqual([a, b]);
    expect(journal.unseen("first", page)).toEqual([a, b]);
    expect(journal.unseen("first", [{ ...b, text: "" }])).toEqual([]);
    journal.remember("first", [a.id, a.id]);
    journal.remember("first", [a.id]);
    const interrupted = db.transaction(() => {
      journal.remember("first", [b.id]);
      throw new Error("Interrupted checkpoint");
    });
    expect(interrupted).toThrow("Interrupted checkpoint");
    expect(journal.unseen("first", page)).toEqual([b]);
    expect(journal.unseen("second", page)).toEqual([a, b]);
    journal.remember("second", [a.id, b.id]);
    host = await host.harness.lifecycle.reload((bb) => {
      bb.storage.migrate(bb.storage.database(), TARGET_MIGRATIONS);
    });
    const restored = replayJournal(host.bb.storage.database());
    expect(restored.unseen("first", page)).toEqual([b]);
    expect(restored.unseen("second", page)).toEqual([]);
    restored.forget("first");
    restored.forget("first");
    expect(restored.unseen("first", page)).toEqual([a, b]);
    expect(restored.unseen("second", page)).toEqual([]);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
