import { describe, expect, it } from "vite-plus/test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createPluginsSource } from "../../../test/server";
import type { PluginEntry } from "./plugins";

function entry(id: string, overrides: Partial<PluginEntry> = {}): PluginEntry {
  return {
    id,
    name: id,
    version: "0.1.0",
    sourceDisplay: `path · ~/plugins/${id}`,
    sourceNotice: null,
    status: "running",
    statusDetail: null,
    ...overrides,
  };
}

/** An SDK whose plugin list the test settles; `lists` counts the reads. */
function sdk(list: () => Promise<readonly PluginEntry[]>) {
  const world = { lists: 0 };
  const fake = {
    plugins: {
      list: async () => {
        world.lists += 1;
        return { plugins: await list() };
      },
    },
  } as unknown as BbPluginApi["sdk"];
  return { world, source: createPluginsSource(fake) };
}

describe("Plugins source", () => {
  it("answers only the ids asked for, in order, with the fields the component shows", async () => {
    const { source } = sdk(async () => [
      entry("genui", { name: "Generative UI", version: "0.3.2", icon: "Sparkles" }),
      entry("secret-other", { statusDetail: "not asked for" }),
      entry("broken", {
        name: null,
        version: undefined,
        status: "error",
        statusDetail: "server.js threw",
      }),
    ]);
    const answer = await source.plugins(["broken", "nope", "genui"]);
    expect(answer).toMatchObject({
      ok: true,
      plugins: [
        {
          found: true,
          id: "broken",
          name: "broken",
          version: null,
          icon: null,
          status: "error",
          statusDetail: "server.js threw",
        },
        { found: false, id: "nope" },
        {
          found: true,
          id: "genui",
          name: "Generative UI",
          version: "0.3.2",
          icon: "Sparkles",
          source: "path · ~/plugins/genui",
        },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain("secret-other");
  });
});
