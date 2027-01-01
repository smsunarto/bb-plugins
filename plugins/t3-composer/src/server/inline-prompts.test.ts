import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vite-plus/test";
import plugin from "./server";
import { INLINE_PROMPT_PROVIDER_ID } from "../contract/inline-prompts";
import { parseInlinePrompt } from "./inline-prompts";

const ABSTRACT = `---
name: abstract
description: "Shorthand for abstract thinking."
disable-model-invocation: true
inline: true
---

# Abstract

Exercise abstract thinking.
`;

const SKILL = `---
name: dev
description: Engineering workflow.
---

Read the principles.
`;

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "t3-inline-prompts-"));
  const skills = path.join(dataDir, "skills");
  await mkdir(path.join(skills, "dev"), { recursive: true });
  await writeFile(path.join(skills, "dev", "SKILL.md"), SKILL);
  // bb links each user-tier skill to its published tree.
  const tree = path.join(dataDir, "trees", "abstract");
  await mkdir(tree, { recursive: true });
  await writeFile(path.join(tree, "SKILL.md"), ABSTRACT);
  await symlink(tree, path.join(skills, "abstract"));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "t3-composer", dataDir });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const provider = harness.registrations.mentionProviders.find(
    (record) => record.id === INLINE_PROMPT_PROVIDER_ID,
  );
  if (!provider) throw new Error("inline prompt provider is not registered");
  return { harness, provider };
}

describe("inline prompts", () => {
  it("lists only skills marked inline", async () => {
    const { harness } = await host();
    expect(await harness.behavior.callRpc("inlinePrompts", null)).toEqual({ names: ["abstract"] });
  });

  it("refuses skills that are not inline and names outside the skills directory", async () => {
    const { provider } = await host();
    await expect(provider.resolve("dev")).rejects.toThrow(/no longer an inline prompt/u);
    await expect(provider.resolve("../trees/abstract")).rejects.toThrow(
      /no longer an inline prompt/u,
    );
  });
});

describe("parseInlinePrompt", () => {
  it("skips an inline skill with an empty body", () => {
    expect(parseInlinePrompt("---\ninline: true\n---\n\n")).toBeNull();
  });
});
