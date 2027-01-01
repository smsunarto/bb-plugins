import { describe, expect, test } from "vite-plus/test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UI_FONT_STACKS } from "../plugins/monokai/shared/ui-font.ts";

import { LAYOUT } from "./test-instance.ts";
import {
  SF_PRO_FACES,
  SF_PRO_PIN,
  applyToInstance,
  cacheIsValid,
  copyFaces,
  instanceProblems,
  launcherProblems,
  judge,
  missingFaces,
  parseArgs,
  verifyDigest,
  type Probe,
} from "./ui-font.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const scratch = () => mkdtempSync(join(tmpdir(), "ui-font-test-"));

const sfPro = UI_FONT_STACKS["SF Pro"];
const probe = (overrides: Partial<Probe>): Probe => ({
  font: "SF Pro",
  stack: sfPro,
  probe: { "SF Pro Text": 20 },
  ...overrides,
});

describe("ui-font install", () => {
  test("reads fc-list lines that hold several names", () => {
    const one = [SF_PRO_FACES[0]!];
    expect(
      missingFaces(`SF Pro Text,SF Pro Text Ultralight|Regular,${one[0]!.style}`, one),
    ).toEqual([]);
  });
});

describe("ui-font check", () => {
  test("fails a page whose UI font stack is not SF Pro's: uiFont Inter or Monokai not applied", () => {
    const verdict = judge(probe({ stack: UI_FONT_STACKS["Inter (Default)"] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines[0]).toContain("not SF Pro's");
  });

  test("fails when the probe falls back, so SF Pro is missing on the host", () => {
    const verdict = judge(probe({ probe: { "Liberation Sans": 20 } }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toContain("SF Pro is not installed");
    expect(judge(probe({ probe: {} })).ok).toBe(false);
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
  const monokai = { id: "monokai", enabled: true, rootDir: "/x/instances/n/src/plugins/monokai" };
  const good = {
    dir,
    state: {
      name: "n",
      serverPort: 4000,
      live: { serverUrl: "https://live.example", dataDir: "/live" },
    },
    wrapper: "export BB_SERVER_URL=http://127.0.0.1:4000 BB_HOST_DAEMON_PORT=4001\n",
    dataDir: "/x/instances/n/data",
    plugins: [monokai],
    realpath: (path: string): string | null => path,
  };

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

  test("refuses a source root that is itself a symlink out of the instance", () => {
    const linked = (path: string) =>
      path.startsWith("/x/instances/n/src")
        ? path.replace("/x/instances/n/src", "/home/me/git/bb-plugins")
        : path;
    expect(instanceProblems({ ...good, realpath: linked }).join()).toContain(
      "source copy /x/instances/n/src is physically /home/me/git/bb-plugins",
    );
  });

  test("refuses when Monokai is not installed and its source copy is missing", () => {
    const missing = (path: string) => (path.endsWith("/plugins/monokai") ? null : path);
    expect(instanceProblems({ ...good, plugins: [], realpath: missing }).join()).toContain(
      "no source copy",
    );
  });

  test("refuses an instance an older launcher made, or one whose systemd unit is not running", () => {
    expect(launcherProblems({ layout: LAYOUT }, "bb-test-n-1.service", true)).toEqual([]);
    expect(launcherProblems({ layout: LAYOUT - 1 }, "bb-test-n-1.service", true).join()).toContain(
      `layout ${LAYOUT - 1}`,
    );
    expect(launcherProblems({}, "bb-test-n-1.service", true).join()).toContain("older layout");
    expect(launcherProblems({ layout: LAYOUT }, "bb-test-n-1.service", false).join()).toContain(
      "bb-test-n-1.service is not running",
    );
  });

  test("checks the instance before installing any host font", () => {
    const root = scratch();
    const instance = join(root, "n");
    mkdirSync(instance);
    writeFileSync(
      join(instance, "state.json"),
      JSON.stringify({
        name: "n",
        serverPort: 4000,
        live: { serverUrl: "https://l", dataDir: "/l" },
      }),
    );
    const wrapper = join(instance, "bb");
    writeFileSync(
      wrapper,
      [
        "#!/usr/bin/env bash",
        "export BB_SERVER_URL=http://127.0.0.1:4000",
        'case "$*" in',
        '  "plugin list --json") echo \'{"plugins":[]}\' ;;',
        '  "settings show --json") echo \'{"dataDir":"/somewhere/else"}\' ;;',
        '  *) echo "unexpected write: $*" >&2; exit 9 ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(wrapper, 0o755);
    let installs = 0;
    const previous = process.env.BB_TEST_INSTANCE_ROOT;
    process.env.BB_TEST_INSTANCE_ROOT = root;
    try {
      expect(() => applyToInstance("n", () => `installed ${++installs}`)).toThrow("refusing");
    } finally {
      if (previous === undefined) delete process.env.BB_TEST_INSTANCE_ROOT;
      else process.env.BB_TEST_INSTANCE_ROOT = previous;
    }
    expect(installs).toBe(0);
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
});
