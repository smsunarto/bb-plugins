import { describe, expect, test } from "vite-plus/test";
import { gjsEnv } from "./webkit-shot";

const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"] as const;

describe("webkit-shot keeps no browser state", () => {
  test("gjs writes its caches and data into the capture's scratch directory", () => {
    const env = gjsEnv({ HOME: "/home/u", XDG_DATA_HOME: "/home/u/.local/share" }, "/s", 140, 3);
    for (const key of XDG) expect(env[key]!.startsWith("/s/")).toBe(true);
    expect(env.DISPLAY).toBe(":140");
    expect(env.GDK_SCALE).toBe("3");
  });
});
