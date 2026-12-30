import { expect, onTestFinished, test } from "vite-plus/test";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

import plugin from "../src/server/server.ts";
import { WORKSPACE_CHANGED_CHANNEL } from "../src/shared/contract.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const skillsRoot = join(root, "skills");

test("each skill directory carries a SKILL.md whose frontmatter name matches the directory", async () => {
  const directories = (await readdir(skillsRoot)).sort();
  expect(directories.length).toBeGreaterThan(0);
  for (const directory of directories) {
    const path = join(skillsRoot, directory, "SKILL.md");
    expect((await stat(path)).isFile()).toBe(true);
    const skill = await readFile(path, "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill);
    expect(frontmatter, `${directory}/SKILL.md starts with frontmatter`).not.toBeNull();
    const fields = Object.fromEntries(
      (frontmatter?.[1] ?? "")
        .split("\n")
        .map((line) => line.split(/:\s(.*)/s))
        .map(([key, value]) => [key, value ?? ""]),
    );
    expect(fields.name).toBe(directory);
  }
});

test("publishes completion signals only when a thread becomes idle", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "kitchen-sink" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const thread = makeThreadResponse({ id: "thread-9" });

  await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  await harness.emitThreadEvent("thread.failed", { thread, error: "boom" });
  await harness.emitThreadEvent("thread.archived", { thread });
  await harness.emitThreadEvent("thread.deleted", { thread });
  await harness.emitThreadEvent("thread.active", { thread });

  expect(
    harness.realtimeSignals.filter((entry) => entry.channel === WORKSPACE_CHANGED_CHANNEL),
  ).toEqual([
    {
      channel: WORKSPACE_CHANGED_CHANNEL,
      payload: { threadId: "thread-9", parentThreadId: null, reason: "idle" },
    },
  ]);
});

test("subthread completion carries its parent ID so the browser can keep it silent", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "kitchen-sink" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const thread = makeThreadResponse({ id: "child", parentThreadId: "parent" });
  await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  expect(
    harness.realtimeSignals.filter((entry) => entry.channel === WORKSPACE_CHANGED_CHANNEL),
  ).toEqual([
    {
      channel: WORKSPACE_CHANGED_CHANNEL,
      payload: {
        threadId: "child",
        parentThreadId: "parent",
        reason: "idle",
      },
    },
  ]);
});

test("a thread that waits for its hidden advisor is not announced as done", async () => {
  let status: "active" | "idle" = "active";
  const { bb, harness } = createFakePluginHost({
    pluginId: "kitchen-sink",
    sdk: {
      threads: {
        list: (async () => [makeThreadResponse({ id: "advisor", status })]) as never,
      },
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const thread = makeThreadResponse({ id: "thread-9" });
  const signals = () =>
    harness.realtimeSignals.filter((entry) => entry.channel === WORKSPACE_CHANGED_CHANNEL);

  await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  expect(signals()).toHaveLength(0);
  expect(harness.sdk.callsTo("threads.list").at(-1)?.[0]).toMatchObject({
    parentThreadId: "thread-9",
    originPluginId: "scott-advisor",
    includeHidden: true,
  });

  status = "idle";
  await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  expect(signals()).toHaveLength(1);
});
