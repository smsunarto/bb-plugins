import { expect, test } from "vite-plus/test";
import { modelFamilies } from "./rule-editor.ts";

const models = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

test("families are the words two models share, without makers and sizes", () => {
  expect(
    modelFamilies(
      models(
        "claude-opus-5-6",
        "claude-opus-5-5",
        "claude-fable-5-2",
        "gpt-5.6-sol",
        "gpt-5.5-sol",
        "claude-sonnet-5-6",
      ),
    ),
  ).toEqual(["opus", "sol"]);
  expect(modelFamilies(models("claude-opus-5-6", "claude-opus-5-6[1m]"))).toEqual(["opus"]);
});
