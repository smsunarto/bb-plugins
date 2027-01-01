import { describe, expect, it } from "vite-plus/test";
import { makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { draftDispatchDecision } from "./draft-dispatch";

const pluginId = "t3-composer";
const decide = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) =>
  draftDispatchDecision({ pluginId, context: makeMessageDispatchHookContext(overrides) });

describe("Save draft dispatch", () => {
  it("keeps a saved draft held when the queue is rechecked", () => {
    expect(
      decide({ queuedMessages: [{ waitingOn: { kind: "plugin", pluginId, reason: "Draft" } }] }),
    ).toEqual({ action: "wait", reason: "Draft" });
  });

  it.each([null, "draft", ["draft"], { kind: "other" }])(
    "ignores unrelated submission metadata %j",
    (data) => {
      expect(decide({ experimental_submission: { pluginId, data } })).toEqual({
        action: "proceed",
      });
    },
  );
});
