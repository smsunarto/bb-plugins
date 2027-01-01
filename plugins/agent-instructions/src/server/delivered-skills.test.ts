import { describe, expect, test } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { deliveredSkills } from "./delivered-skills.ts";

/** A bb whose one project lists `skills` exactly as its skills route sends them. */
function bbListing(skills: readonly Record<string, unknown>[]): BbPluginApi {
  return {
    sdk: {
      projects: { list: async () => [{ id: "prj_personal", kind: "personal" }] },
      skills: { list: async () => ({ skills }) },
    },
  } as unknown as BbPluginApi;
}

const skill = (name: string, scope: string, reader: Record<string, unknown>) => ({
  name,
  scope,
  pluginId: scope === "plugin" ? "kitchen-sink" : null,
  ...reader,
});

describe("deliveredSkills", () => {
  test("skips skills an agent reads natively, by `providers`", async () => {
    const result = await deliveredSkills(
      bbListing([
        skill("kitchen-sink:demo", "plugin", { providers: [] }),
        skill("bb-guide", "bb-builtin", { providers: [] }),
        skill("mine", "bb-user", { providers: [] }),
        // A shared native skill: several readers.
        skill("shared", "bb-user", { providers: ["claude-code", "codex"] }),
        skill("claude-only", "plugin", { providers: ["claude-code"] }),
      ]),
    );
    expect([...result.owners]).toEqual([
      ["demo", "plugin kitchen-sink"],
      ["bb-guide", "bb's built-in skills"],
    ]);
    expect([...result.user]).toEqual(["mine"]);
  });
});
