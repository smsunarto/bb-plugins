import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { cloudProjectInstructions } from "./cloud-context.ts";

test("names the repository bb has open, and says nothing without a remote", () => {
  const instructions = cloudProjectInstructions("https://github.com/smsunarto/bb-plugins");
  assert.ok(instructions);
  assert.ok(instructions.includes("https://github.com/smsunarto/bb-plugins"));
  assert.equal(instructions.includes("\n"), false);
  assert.equal(cloudProjectInstructions(null), undefined);
});

test("flattens whitespace so the block stays one line", () => {
  const instructions = cloudProjectInstructions(" https://example.com/x.git\n");
  assert.ok(instructions);
  assert.ok(instructions.includes("https://example.com/x.git"));
  assert.equal(instructions.includes("\n"), false);
  assert.equal(instructions, cloudProjectInstructions("https://example.com/x.git"));
});
