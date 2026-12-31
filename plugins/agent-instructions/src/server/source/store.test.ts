import { afterEach, expect, test, vi } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Layer } from "effect";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Rule } from "../../core/rules.ts";
import { PluginApi } from "../plugin-api.ts";
import { openService } from "../test/service.ts";
import { within } from "../test/within.ts";
import { SourceFolder } from "./folder.ts";
import { SourceStore, type SourceChangeEvent } from "./store.ts";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const rule = (id: string): Rule => ({
  id,
  name: id,
  instructions: `Rule ${id}`,
  enabled: true,
  when: { projects: [], providers: [], hosts: [], models: [] },
});

/** A source folder, and a way to open the store on it as each plugin load does. */
async function sourceFolder() {
  const dataDir = await mkdtemp(join(tmpdir(), "store-"));
  cleanup.push(() => rm(dataDir, { recursive: true, force: true }));
  const { bb, harness } = createFakePluginHost({ pluginId: "agent-instructions", dataDir });
  cleanup.push(() => harness.lifecycle.dispose());
  const at = (path: string) => join(dataDir, "plugins/agent-instructions/source", path);
  return {
    at,
    write: async (path: string, content: string) => {
      await mkdir(dirname(at(path)), { recursive: true });
      await writeFile(at(path), content);
    },
    open: async () => {
      const store = await openService(
        SourceStore,
        SourceStore.layer.pipe(Layer.provideMerge(Layer.succeed(PluginApi, bb))),
      );
      await store.load();
      return store;
    },
  };
}

test("removing the last rule offline advances the revision exactly once across reopens", async () => {
  const folder = await sourceFolder();
  const one = await folder.open();
  const initial = await one.saveRules([rule("a")], one.source.rulesState().revision);
  await one.dispose();
  await rm(folder.at("rules/a.md"));

  const two = await folder.open();
  expect(two.source.rulesState().revision).toBe(initial.revision + 1);
  expect((await two.saveRules([rule("a")], initial.revision)).saved).toBe(false);
  await two.dispose();

  const three = await folder.open();
  expect(three.source.rulesState()).toMatchObject({ rules: [], revision: initial.revision + 1 });
});

test("refresh walks the folder only when something in it may have changed", async () => {
  const folder = await sourceFolder();
  const store = await folder.open();
  const reload = vi.spyOn(SourceFolder.prototype, "reload");
  await store.refresh();
  await store.refresh();
  expect(reload).not.toHaveBeenCalled();

  for (let edit = 0; edit < 20; edit++) {
    await folder.write("instructions/doc.md", `Edit ${edit}.\n`);
    await store.refresh();
    expect(store.source.docs()[0]?.body.trim()).toBe(`Edit ${edit}.`);
  }
});

test("a read that fails is made again by the next refresh", async () => {
  const folder = await sourceFolder();
  const store = await folder.open();
  await folder.write("instructions/doc.md", "Text.\n");
  vi.spyOn(SourceFolder.prototype, "reload").mockRejectedValueOnce(new Error("disk hiccup"));
  await expect(store.reload()).rejects.toThrow("disk hiccup");
  await store.refresh();
  expect(store.source.docs().map((doc) => doc.body.trim())).toEqual(["Text."]);
});

test("an edit on disk reaches listeners through the watch, until unwatch", async () => {
  const folder = await sourceFolder();
  const store = await folder.open();
  const events: SourceChangeEvent[] = [];
  await store.onChange((event) => events.push(event));
  await folder.write("instructions/doc.md", "One.\n");
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({ reason: "disk", catalogChanged: true, rulesChanged: false });

  await folder.write("instructions/doc.md", "Two.\n");
  await store.unwatch();
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(events).toHaveLength(1);
});

test("edits run one at a time, and one whose caller left still ends before the next", async () => {
  const folder = await sourceFolder();
  const store = await folder.open();
  const revision = store.source.rulesState().revision;
  const [first, second] = await Promise.all([
    store.saveRules([rule("a")], revision),
    store.saveRules([rule("b")], revision),
  ]);
  expect([first.saved, second.saved]).toEqual([true, false]);
  expect(store.source.rulesState().rules.map(({ id }) => id)).toEqual(["a"]);

  const release = Promise.withResolvers<void>();
  const write = SourceFolder.prototype.writeRules;
  vi.spyOn(SourceFolder.prototype, "writeRules").mockImplementationOnce(async function (
    this: SourceFolder,
    rules,
  ) {
    await release.promise;
    return write.call(this, rules);
  });
  const adding = store.addRule(rule("c")).catch(() => "interrupted");
  const closing = store.dispose().then(() => "closed");
  expect(await within(closing, 100)).toBe("pending");
  release.resolve();
  expect(await within(closing)).toBe("closed");
  await adding;
  expect((await folder.open()).source.rulesState().rules.map(({ id }) => id)).toEqual(["a", "c"]);
});
