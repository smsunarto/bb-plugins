import { describe, expect, test } from "vite-plus/test";
import { parseArgs } from "./phone-shot";

describe("phone-shot", () => {
  test("parses start, shot, and stop", () => {
    expect(parseArgs(["start", "iphone-17-pro", "--session", "s", "--no-insets"])).toMatchObject({
      command: "start",
      device: "iphone-17-pro",
      session: "s",
      insets: false,
      minutes: 30,
    });
    expect(parseArgs(["start", "--session", "s"]).device).toBe("iphone-17-pro-max");
    expect(parseArgs(["shot", "--session", "s", "--out", "/tmp/x"]).out).toBe("/tmp/x");
    expect(parseArgs(["stop", "--session", "s"]).command).toBe("stop");
    expect(parseArgs(["shot", "--session", "s", "--out", "/tmp/x"]).font).toBeUndefined();
    expect(parseArgs(["shot", "--session", "s", "--out", "/tmp/x", "--font", "any"]).font).toBe(
      "any",
    );
    expect(() =>
      parseArgs(["shot", "--session", "s", "--out", "/tmp/x", "--font", "Arial"]),
    ).toThrow("--font must be any or one of");
  });

  test("rejects missing or unknown input", () => {
    expect(() => parseArgs(["shot", "--session", "s"])).toThrow("--out");
    expect(() => parseArgs(["start", "pixel", "--session", "s"])).toThrow("Unknown device");
    expect(() => parseArgs(["start"])).toThrow("--session");
    expect(() => parseArgs(["frame"])).toThrow("Usage");
  });
});
