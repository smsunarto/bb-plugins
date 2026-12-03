import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UI_FONT_STACKS } from "../plugins/monokai/shared/ui-font.ts";
import {
  SF_PRO_FACES,
  SF_PRO_PIN,
  cacheIsValid,
  copyFaces,
  instanceProblems,
  judge,
  missingFaces,
  parseArgs,
  toolsFor,
  verifyDigest,
  type Probe,
} from "./ui-font.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const scratch = () => mkdtempSync(join(tmpdir(), "ui-font-test-"));

const sfPro = UI_FONT_STACKS["SF Pro"];
const probe = (overrides: Partial<Probe>): Probe => ({
  font: "SF Pro",
  stack: sfPro,
  nodes: 3,
  exempt: 0,
  faces: [],
  ...overrides,
});
const face = (family: string, glyphs: number, postScriptName = family, weight = "400") => ({
  family,
  postScriptName,
  custom: false,
  glyphs,
  weight,
});

describe("ui-font install", () => {
  test("names every SF Pro Text and Display face the way fontconfig lists them", () => {
    expect(SF_PRO_FACES).toHaveLength(36);
    expect(SF_PRO_FACES).toContainEqual({
      file: "SF-Pro-Text-Medium.otf",
      family: "SF Pro Text",
      style: "Medium",
    });
    expect(SF_PRO_FACES).toContainEqual({
      file: "SF-Pro-Display-BoldItalic.otf",
      family: "SF Pro Display",
      style: "Bold Italic",
    });
  });

  test("reports only the faces fc-list lacks", () => {
    const listed = SF_PRO_FACES.filter((f) => f.style !== "Medium")
      .map((f) => `${f.family}|${f.style}`)
      .join("\n");
    expect(missingFaces(listed).map((f) => f.file)).toEqual([
      "SF-Pro-Text-Medium.otf",
      "SF-Pro-Display-Medium.otf",
    ]);
    expect(missingFaces("")).toHaveLength(36);
  });

  test("reads fc-list lines that hold several names", () => {
    const one = [SF_PRO_FACES[0]!];
    expect(
      missingFaces(`SF Pro Text,SF Pro Text Ultralight|Regular,${one[0]!.style}`, one),
    ).toEqual([]);
  });
});

describe("ui-font check", () => {
  test("passes when the UI text drew in SF Pro", () => {
    const verdict = judge(
      probe({ faces: [face("SF Pro Text", 980, "SFProText-Regular"), face("SF Pro Text", 20)] }),
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.lines[0]).toContain("100.0% SF Pro");
  });

  test("accepts the name macOS reports for its system font", () => {
    expect(judge(probe({ faces: [face(".SF NS", 500)] })).ok).toBe(true);
  });

  test("fails a page whose stack is still Inter, before measuring anything", () => {
    const verdict = judge(probe({ stack: UI_FONT_STACKS["Inter (Default)"] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines[0]).toContain("not SF Pro's");
  });

  test("fails and names the fallback when SF Pro is missing on the host", () => {
    const verdict = judge(probe({ faces: [face("Liberation Sans", 1500)] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toContain("drew in Liberation Sans instead of SF Pro");
  });

  test("fails on any glyph another text font drew, allowing emoji and symbol fallbacks", () => {
    expect(judge(probe({ faces: [face("SF Pro Text", 999), face("Inter", 1)] })).ok).toBe(false);
    expect(
      judge(probe({ faces: [face("SF Pro Text", 99), face("Noto Sans Symbols 2", 1)] })).ok,
    ).toBe(true);
    expect(judge(probe({ faces: [face("SF Pro Text", 99), face("Noto Color Emoji", 1)] })).ok).toBe(
      true,
    );
  });

  test("fails a page with no UI text rather than passing it", () => {
    expect(judge(probe({ nodes: 0 })).ok).toBe(false);
  });

  test("checks for Inter when asked to", () => {
    const inter = probe({ font: "Inter (Default)", stack: UI_FONT_STACKS["Inter (Default)"] });
    expect(judge({ ...inter, faces: [face("Inter", 400)] }).ok).toBe(true);
    expect(judge({ ...inter, faces: [face("SF Pro Text", 400)] }).ok).toBe(false);
  });

  test("parses the commands", () => {
    expect(parseArgs(["check", "--session", "s", "--font", "Inter (Default)"])).toMatchObject({
      command: "check",
      session: "s",
      font: "Inter (Default)",
    });
    expect(parseArgs(["apply", "--name", "review"]).name).toBe("review");
    expect(() => parseArgs(["check"])).toThrow("check needs --session");
    expect(() => parseArgs(["check", "--session", "s", "--font", "Helvetica"])).toThrow(
      "--font must be one of",
    );
  });
});

describe("ui-font apply safety", () => {
  const dir = "/x/instances/n";
  const good = {
    dir,
    state: {
      name: "n",
      serverPort: 4000,
      live: { serverUrl: "https://live.example", dataDir: "/live" },
    },
    wrapper: "export BB_SERVER_URL=http://127.0.0.1:4000 BB_HOST_DAEMON_PORT=4001\n",
    dataDir: "/x/instances/n/data",
    monokaiRootDir: "/x/instances/n/src/plugins/monokai",
  };

  test("accepts the instance test-instance.ts made", () => {
    expect(instanceProblems(good)).toEqual([]);
    expect(instanceProblems({ ...good, monokaiRootDir: null })).toEqual([]);
  });

  test("refuses a wrapper that reaches another server or data dir", () => {
    expect(instanceProblems({ ...good, dataDir: "/elsewhere/data" }).join()).toContain("data dir");
    expect(instanceProblems({ ...good, dataDir: "/live" }).join()).toContain("data dir");
    expect(
      instanceProblems({ ...good, wrapper: "export BB_SERVER_URL=http://127.0.0.1:5000" }).join(),
    ).toContain("port 4000");
    expect(
      instanceProblems({ ...good, wrapper: "export BB_SERVER_URL=https://live.example" }).join(),
    ).toContain("loopback");
    expect(instanceProblems({ ...good, wrapper: "#!/bin/sh\nexec bb" }).join()).toContain(
      "BB_SERVER_URL",
    );
  });

  test("refuses a Monokai loaded from outside the instance's source copy", () => {
    expect(
      instanceProblems({
        ...good,
        monokaiRootDir: "/home/me/git/bb-plugins/plugins/monokai",
      }).join(),
    ).toContain("source copy");
  });
});

describe("ui-font download integrity", () => {
  test("pins Apple's package and every face it installs", () => {
    expect(SF_PRO_PIN.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(SF_PRO_PIN.faces).sort()).toEqual(SF_PRO_FACES.map((f) => f.file).sort());
  });

  test("rejects a download that is not the pinned package and says how to update the pin", () => {
    const file = join(scratch(), "SF-Pro.dmg");
    writeFileSync(file, "not apple");
    expect(() => verifyDigest(file, sha256("not apple"))).not.toThrow();
    expect(() => verifyDigest(file, "0".repeat(64))).toThrow(/bun scripts\/ui-font\.ts pin/);
  });

  test("trusts a cache only when every face matches its pinned hash", () => {
    const dir = scratch();
    const faces = { "A.otf": sha256("a"), "B.otf": sha256("b") };
    writeFileSync(join(dir, "A.otf"), "a");
    expect(cacheIsValid(dir, faces)).toBe(false);
    writeFileSync(join(dir, "B.otf"), "tampered");
    expect(cacheIsValid(dir, faces)).toBe(false);
    writeFileSync(join(dir, "B.otf"), "b");
    expect(cacheIsValid(dir, faces)).toBe(true);
  });

  test("copies missing faces without replacing a file already there", () => {
    const source = scratch();
    const target = join(scratch(), "fonts");
    mkdirSync(target);
    writeFileSync(join(source, "A.otf"), "a");
    writeFileSync(join(source, "B.otf"), "b");
    writeFileSync(join(target, "B.otf"), "someone else's");
    expect(copyFaces(source, target, ["A.otf", "B.otf"])).toEqual(["A.otf"]);
    expect(readFileSync(join(target, "A.otf"), "utf8")).toBe("a");
    expect(readFileSync(join(target, "B.otf"), "utf8")).toBe("someone else's");
  });

  test("needs download and unpack tools only when faces are missing", () => {
    expect(toolsFor([])).toEqual([]);
    expect(toolsFor(SF_PRO_FACES.slice(0, 1))).toEqual(["fc-cache", "curl", "7z", "cpio"]);
  });
});
