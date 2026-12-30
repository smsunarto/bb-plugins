import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GJS_PROGRAM, gjsEnv, main } from "./webkit-shot";

const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"] as const;
const hasTools =
  process.platform === "linux" &&
  ["gjs", "Xvfb"].every((tool) => spawnSync("which", [tool]).status === 0);

describe("webkit-shot keeps no browser state", () => {
  test("the WebView uses an ephemeral context", () => {
    expect(GJS_PROGRAM).toContain("WebKit2.WebContext.new_ephemeral()");
  });

  test("gjs writes its caches and data into the capture's scratch directory", () => {
    const env = gjsEnv({ HOME: "/home/u", XDG_DATA_HOME: "/home/u/.local/share" }, "/s", 140, 3);
    for (const key of XDG) expect(env[key]!.startsWith("/s/")).toBe(true);
    expect(env.DISPLAY).toBe(":140");
    expect(env.GDK_SCALE).toBe("3");
  });

  test.skipIf(!hasTools)(
    "a capture leaves nothing in the user's XDG directories",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "webkit-shot-test-"));
      const saved = Object.fromEntries(XDG.map((key) => [key, process.env[key]]));
      for (const key of XDG) {
        process.env[key] = join(root, key);
        mkdirSync(process.env[key]!);
      }
      const page = join(root, "page.html");
      writeFileSync(page, '<div id="x" style="border: 0.5px solid red">x</div>');
      try {
        const code = await main([
          `file://${page}`,
          "--out",
          join(root, "shot.png"),
          "--wait-for",
          'document.getElementById("x")',
        ]);
        expect(code).toBe(0);
        for (const key of XDG) expect(readdirSync(join(root, key))).toEqual([]);
      } finally {
        for (const key of XDG) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    },
    60_000,
  );
});
