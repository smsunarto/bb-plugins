import { readFileSync, readdirSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import * as captain from "../../captain/src/server/tasks-v2-contract.ts";
import * as tasks from "../src/server/issues/contract.ts";

const methods = Object.keys(tasks.contract) as tasks.Method[];
const directory = new URL("./issues/", import.meta.url);
type Fixture = {
  method: tasks.Method;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
};
const fixtures = readdirSync(directory)
  .filter((name) => name.endsWith(".json"))
  .flatMap((name) => JSON.parse(readFileSync(new URL(name, directory), "utf8")) as Fixture[]);

test("tasks-v2.0-rc1 matches Captain byte for byte and covers every wire method", () => {
  expect(readFileSync(new URL("../src/server/issues/contract.ts", import.meta.url), "utf8")).toBe(
    readFileSync(new URL("../../captain/src/server/tasks-v2-contract.ts", import.meta.url), "utf8"),
  );
  expect(methods).toHaveLength(18);
  expect(methods).toEqual(Object.keys(captain.contract));
  expect(methods.map(tasks.wireName)).toEqual(methods.map(captain.wireName));
  expect(tasks.capabilities).toEqual(captain.capabilities);
  expect(tasks.failure.shape.error.shape.code.options).toEqual(
    captain.failure.shape.error.shape.code.options,
  );
  expect(new Set(fixtures.filter((f) => f.output.ok).map((f) => f.method))).toEqual(
    new Set(methods),
  );
});
test.each(fixtures)("rc1 $method fixture %#", ({ method, input, output }) => {
  for (const schema of [tasks.contract[method], captain.contract[method]]) {
    expect(schema.input.parse(input)).toEqual(input);
    expect(schema.input.safeParse(null).success).toBe(false);
    expect(schema.output.parse(output)).toEqual(output);
    expect(schema.input.safeParse({ ...input, installationId: "unexpected" }).success).toBe(false);
    expect(schema.output.safeParse({ ...output, ok: "true" }).success).toBe(false);
    // rc1 closes requests but explicitly permits additive response fields.
    expect(schema.output.parse({ ...output, extra: true })).toEqual(output);
  }
});
