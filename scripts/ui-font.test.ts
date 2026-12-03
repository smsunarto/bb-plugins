import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UI_FONT_STACKS } from "../plugins/monokai/shared/ui-font.ts";
import { chromium } from "playwright";
import {
  SF_PRO_FACES,
  SF_PRO_PIN,
  applyToInstance,
  cacheIsValid,
  copyFaces,
  instanceProblems,
  probeUiFont,
  publishFaces,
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
  elements: [{ name: "button", text: "Save", drawn: { "SF Pro Text": 4 } }],
  probe: { "SF Pro Text": 20 },
  ...overrides,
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
  test("passes when the stack, the known UI elements, and the probe all draw SF Pro", () => {
    const verdict = judge(probe({}));
    expect(verdict.ok).toBe(true);
    expect(verdict.lines.join("\n")).toContain("button");
  });

  test("accepts the name macOS reports for its system font", () => {
    expect(judge(probe({ probe: { ".SF NS": 20 } })).ok).toBe(true);
  });

  test("fails a page whose UI font stack is not SF Pro's", () => {
    const verdict = judge(probe({ stack: UI_FONT_STACKS["Inter (Default)"] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines[0]).toContain("not SF Pro's");
  });

  test("fails when the probe falls back, so SF Pro is missing on the host", () => {
    const verdict = judge(probe({ probe: { "Liberation Sans": 20 } }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toContain("SF Pro is not installed");
  });

  test("fails and names a known UI element that drew in another font", () => {
    const verdict = judge(
      probe({ elements: [{ name: "page header", text: "Settings", drawn: { Inter: 8 } }] }),
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toContain("page header");
  });

  test("fails when no known UI element is drawn on the page", () => {
    expect(judge(probe({ elements: [] })).ok).toBe(false);
    const undrawn = probe({ elements: [{ name: "button", text: "More", drawn: {} }] });
    expect(judge(undrawn).ok).toBe(false);
    expect(judge(undrawn).lines.join("\n")).toMatch(/not drawn on this page: .*button/);
  });

  test("checks for Inter when asked to", () => {
    const inter = probe({
      font: "Inter (Default)",
      stack: UI_FONT_STACKS["Inter (Default)"],
      elements: [{ name: "button", text: "Save", drawn: { Inter: 4 } }],
      probe: { Inter: 20 },
    });
    expect(judge(inter).ok).toBe(true);
  });

  test("reads the known elements' own text and its probe in Chromium, then removes the probe", async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`<style>
          :root { --font-sans: ${sfPro}; }
          body { font-family: var(--font-sans); }
        </style>
        <div data-testid="app-page-header-content-row"><span>Settings</span></div>
        <button style="font-family: serif">Save <code>bun test</code></button>
        <h2>Threads</h2>`);
      const session = await page.context().newCDPSession(page);
      const result = await probeUiFont(
        { send: (method, params) => session.send(method as never, params as never) },
        "SF Pro",
        0,
      );
      expect(result.elements.map((e) => [e.name, e.text])).toEqual([
        ["page header", "Settings"],
        ["button", "Save"],
        ["settings label", "Threads"],
      ]);
      // The button's own text node: "Save " is 5 glyphs, not the code child's.
      expect(Object.values(result.elements[1]!.drawn).reduce((a, b) => a + b, 0)).toBe(5);
      expect(Object.keys(result.elements[1]!.drawn)).not.toEqual(
        Object.keys(result.elements[0]!.drawn),
      );
      expect(Object.keys(result.probe).length).toBeGreaterThan(0);
      expect(await page.evaluate(() => document.querySelector("[data-ui-font-probe]"))).toBeNull();
    } finally {
      await browser.close();
    }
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
    realpath: (path: string) => path,
  };

  test("accepts the instance test-instance.ts made", () => {
    expect(instanceProblems(good)).toEqual([]);
    expect(instanceProblems({ ...good, plugins: [] })).toEqual([]);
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
    const outside = { ...monokai, rootDir: "/home/me/git/bb-plugins/plugins/monokai" };
    expect(instanceProblems({ ...good, plugins: [outside] }).join()).toContain("source copy");
  });

  test("refuses a source copy that is a symlink to a shared checkout", () => {
    const shared = (path: string) =>
      path.startsWith("/x/instances/n/src/plugins/monokai")
        ? path.replace("/x/instances/n/src", "/home/me/git/bb-plugins")
        : path;
    expect(instanceProblems({ ...good, realpath: shared }).join()).toContain("physically");
    expect(instanceProblems({ ...good, plugins: [], realpath: shared }).join()).toContain(
      "physically",
    );
  });

  test("refuses when the plugin inventory cannot be read", () => {
    expect(instanceProblems({ ...good, plugins: null }).join()).toContain("plugin list");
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

  test("needs download and unpack tools only when faces are missing", () => {
    expect(toolsFor([])).toEqual([]);
    expect(toolsFor(SF_PRO_FACES.slice(0, 1))).toEqual(["fc-cache", "curl", "7z", "cpio"]);
  });

  test("leaves a valid cache another installer published, and replaces an invalid one", () => {
    const faces = { "A.otf": sha256("a") };
    const published = join(scratch(), "cache");
    mkdirSync(published);
    writeFileSync(join(published, "A.otf"), "a");
    const winner = statSync(join(published, "A.otf")).ino;
    const late = scratch();
    writeFileSync(join(late, "A.otf"), "a");
    expect(publishFaces(late, published, faces)).toBe("kept");
    expect(statSync(join(published, "A.otf")).ino).toBe(winner);

    writeFileSync(join(published, "A.otf"), "damaged");
    const repair = scratch();
    writeFileSync(join(repair, "A.otf"), "a");
    expect(publishFaces(repair, published, faces)).toBe("replaced");
    expect(readFileSync(join(published, "A.otf"), "utf8")).toBe("a");
  });
});
