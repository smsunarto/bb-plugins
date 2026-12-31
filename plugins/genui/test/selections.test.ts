import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { compile, evaluate, initialState } from "../src/core/language";
import { isModelState, modelSelection } from "../src/core/reply/modelState";
import { selectionsTag } from "../src/contract/tags";
import { parseAppMessage } from "../src/app/app-block/appBridge";
import { Selections } from "../src/server/selections";
import plugin from "../src/server/server";

async function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "genui" });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  return harness;
}

it("advertises a compact index and offers the five tools only to human readers", async () => {
  const harness = await setup();
  const user = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: "thread", parentThreadId: null } }),
  );
  const worker = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: "worker", parentThreadId: "thread" } }),
  );
  const names = user.tools.map((tool) => tool.name).sort();
  expect(names).toEqual(["check_ui", "preview_ui", "render_ui", "ui_examples", "ui_state"]);
  expect(worker.tools).toEqual([]);
  expect(user.instructions).toContain("ui_state");
  expect(user.instructions).not.toContain("Gantt");
  expect(harness.registrations.agentTools.map((tool) => tool.name).sort()).toEqual(names);
  const reference = await harness.behavior.callAgentTool("ui_examples", {
    components: ["syntax", "recipes", "code-work"],
  });
  expect(JSON.stringify(reference)).toContain("Chart(type");
  expect(JSON.stringify(reference)).toContain("Acceptance(");
  const app = await harness.behavior.callAgentTool("ui_examples", { components: ["app"] });
  expect(JSON.stringify(app)).toContain("genui.setModelState");
  expect(JSON.stringify(app)).toContain("<!-- genui: chart -->");
});

it("narrows the visible state to explicitly shared controls outside forms", () => {
  const { program, diagnostics } = compile(`
$range = 30
$note = "private"
$region = "west"
$detail = false
$inForm = "later"
$shared = ["a"]
Card("Filters", [
  Slider($range, 1, 90, model: true),
  Input($note),
  Choice($region, ["west", "east"], model: true, visible: $detail),
  Toggle($detail, "Detail"),
  Checklist($shared, ["a","b"], model: true),
  Form([Choice($inForm, ["now","later"], model: true)])
])
`);
  if (!program) throw new Error(JSON.stringify(diagnostics));
  const state = initialState(program);
  expect(modelSelection(evaluate(program, state).roots)).toEqual({ range: 30, shared: ["a"] });
  expect(modelSelection(evaluate(program, { ...state, detail: true }).roots)).toEqual({
    range: 30,
    shared: ["a"],
    region: "west",
  });
  expect(compile('$x = ""\nInput($x, model: true)').program).toBeNull();
});

it("checks both the frame and RPC boundaries, allowing only small scalar selections", async () => {
  const harness = await setup();
  const valid = { days: 7, regions: ["West", "South"], free: true };
  const message = { source: "genui-app", type: "selection", values: valid };
  expect(parseAppMessage(message)).toEqual({ type: "selection", values: valid });
  expect(parseAppMessage({ ...message, threadId: "other" })).toBeNull();
  for (const values of [
    null,
    [],
    { constructor: 7 },
    { count: Infinity },
    { empty: undefined },
    { a: { nested: true } },
    { list: Array(33).fill(1) },
    { text: "x".repeat(257) },
    { chars: Array(12).fill("x".repeat(200)) },
  ]) {
    expect(isModelState(values)).toBe(false);
    expect(parseAppMessage({ ...message, values })).toBeNull();
  }
  await expect(
    harness.behavior.callRpc("share_selection", { ...first, values: { obj: {} } }),
  ).rejects.toThrow();
});

const first = {
  threadId: "one",
  block: "b1",
  client: "browser",
  revision: 1,
  values: { region: "north" },
};

it("replaces and clears snapshots, rejects stale writes, and keeps different threads separate", async () => {
  const harness = await setup();
  const read = (threadId = "one") => harness.behavior.callAgentTool("ui_state", {}, { threadId });
  const update = (props = {}) =>
    harness.behavior.callRpc("share_selection", { ...first, ...props });
  expect(await update()).toBe(true);
  expect(await read()).toContain("north");
  expect(await read("two")).not.toContain("north");
  expect(await update({ revision: 3, values: { range: 30 } })).toBe(true);
  expect(await update({ revision: 2 })).toBe(false);
  expect(await read()).not.toContain("north");
  expect(await read()).toContain("range");
  expect(await update({ revision: 4, values: {} })).toBe(true);
  expect(await update({ revision: 3 })).toBe(false);
  expect(await read()).not.toContain("range");
  await update({ block: "other" });
  await harness.behavior.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: "one" }),
  });
  expect(await read()).not.toContain("north");
  await update();
  await harness.behavior.setSettings({ shareSelections: false });
  expect(await update({ revision: 9 })).toBe(false);
  expect(await read()).not.toContain("north");
  await harness.behavior.setSettings({ shareSelections: true });
  expect(await read()).not.toContain("north");
  expect(harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
});

it("has the open windows read what is shared again once it changed", async () => {
  const harness = await setup();
  const told = () => harness.inspection.experimental_rpcInvalidations.splice(0);
  await harness.behavior.callRpc("share_selection", first);
  expect(told()).toEqual([[selectionsTag("one")]]);
  // An update that came too late changed nothing.
  await harness.behavior.callRpc("share_selection", first);
  expect(told()).toEqual([]);
  await harness.behavior.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: "one" }),
  });
  expect(told()).toEqual([[selectionsTag("one")]]);
});

it("remembers both clients' revisions across replacements and clears", async () => {
  const harness = await setup();
  const update = (client: string, revision: number, values = {}) =>
    harness.behavior.callRpc("share_selection", { ...first, client, revision, values });
  expect(await update("a", 3, { region: "west" })).toBe(true);
  expect(await update("b", 1, { region: "east" })).toBe(true);
  expect(await update("a", 2, { region: "late" })).toBe(false);
  expect(await update("a", 4)).toBe(true);
  expect(await update("b", 2)).toBe(true);
  expect(await update("a", 3, { region: "west" })).toBe(false);
  expect(await harness.behavior.callRpc("read_selections", { threadId: first.threadId })).toEqual(
    [],
  );
  expect(await update("a", 5, { region: "north" })).toBe(true);
});

it("bounds recent context and expires it even when the thread stays open", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1);
  onTestFinished(() => now.mockRestore());
  const store = new Selections();
  for (let i = 0; i < 5; i++) store.update({ ...first, block: String(i) });
  expect(store.read("one").map((s) => s.block)).toEqual(["4", "3", "2", "1"]);
  now.mockReturnValue(86_400_002);
  expect(store.read("one")).toEqual([]);
});
