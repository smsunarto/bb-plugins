import { describe, expect, test } from "bun:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { deliveredSkills } from "./shadow.ts";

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
  test("bb 0.51: skips skills an agent reads natively, by `providers`", async () => {
    const result = await deliveredSkills(
      bbListing([
        skill("kitchen-sink:demo", "plugin", { providers: [], provider: null }),
        skill("bb-guide", "bb-builtin", { providers: [], provider: null }),
        skill("mine", "bb-user", { providers: [], provider: null }),
        // A shared native skill: several readers, and `provider` is null.
        skill("shared", "bb-user", { providers: ["claude-code", "codex"], provider: null }),
        skill("claude-only", "plugin", { providers: ["claude-code"], provider: "claude-code" }),
      ]),
    );
    expect([...result.owners]).toEqual([
      ["demo", "plugin kitchen-sink"],
      ["bb-guide", "bb's built-in skills"],
    ]);
    expect([...result.user]).toEqual(["mine"]);
  });

  test("older bb: falls back to `provider` when `providers` is absent", async () => {
    const result = await deliveredSkills(
      bbListing([
        skill("mine", "bb-user", { provider: null }),
        skill("codex-only", "bb-user", { provider: "codex" }),
      ]),
    );
    expect([...result.user]).toEqual(["mine"]);
  });
});
