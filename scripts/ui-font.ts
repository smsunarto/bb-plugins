#!/usr/bin/env bun
/**
 * Makes test screenshots draw bb's UI font the way live does, and refuses to
 * pass a page that fell back to another font.
 *
 *   bun scripts/ui-font.ts install                       # this host can draw SF Pro
 *   bun scripts/ui-font.ts apply [--name <instance>]     # install, then give the test instance live's UI font
 *   bun scripts/ui-font.ts check --session <id> [--font "SF Pro" | "Inter (Default)"]
 *
 * The font is bb Monokai's `uiFont` setting. "Live's font" is live bb's value
 * of that setting, or "SF Pro" when live has none to read.
 *
 * `install` on Linux downloads Apple's SF Pro (developer.apple.com/fonts),
 * unpacks it once into ~/.cache/bb-plugins/sf-pro, and copies every SF Pro
 * Text and Display face this host lacks into ~/.local/share/fonts (or
 * `--fonts-dir`), then runs fc-cache. It never overwrites a font file. On
 * macOS SF Pro is the system font, so it only confirms that.
 *
 * `apply` targets the instance scripts/test-instance.ts made (default
 * BB_THREAD_ID). It installs bb Monokai from the instance's source copy if the
 * instance lacks it, enables it, sets live's theme if that is bb Monokai, and
 * sets `uiFont` to live's. Run it after every `up` and `sync`: a sync can
 * disable hand-installed plugins again.
 *
 * `check` reads which font Chrome actually drew for the page's UI text in an
 * agent-browser session (DevTools `CSS.getPlatformFontsForNode`), not what the
 * CSS asks for: `document.fonts.check` answers true for fonts that do not
 * exist. It exits 1, naming the font that drew the text instead, when the
 * page's UI font stack is not the expected one or when under 95% of the UI
 * glyphs came from the expected font. `--font` defaults to SF Pro, not to
 * live's value: `bb` reads whichever server BB_SERVER_URL names, which may be
 * the server under test.
 * phone-shot.ts runs the same check before every capture.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { UI_FONT_STACKS, type UiFont } from "../plugins/monokai/shared/ui-font.ts";
import { connect, pageTarget, run, type Cdp } from "./cdp.ts";

/** The font tests draw when live's setting cannot be read. */
export const TEST_UI_FONT: UiFont = "SF Pro";

/** Platform font names Chrome reports for each UI font. macOS reports its system font by a dot name. */
const RENDERED: Record<UiFont, RegExp> = {
  "SF Pro": /^(SF Pro|\.SF|System Font|\.AppleSystemUIFont)/i,
  "Inter (Default)": /^Inter\b/i,
};

/** Share of probed UI glyphs that must come from the expected font. */
const MIN_SHARE = 0.95;

const SF_PRO_DMG = "https://devimages-cdn.apple.com/design/resources/download/SF-Pro.dmg";
const WEIGHTS = [
  "Ultralight",
  "Thin",
  "Light",
  "Regular",
  "Medium",
  "Semibold",
  "Bold",
  "Heavy",
  "Black",
] as const;

export type Face = { file: string; family: string; style: string };

/** Every SF Pro Text and Display face, as Apple's package names the files and fontconfig names the faces. */
export const SF_PRO_FACES: Face[] = (["Text", "Display"] as const).flatMap((optical) =>
  WEIGHTS.flatMap((weight) =>
    [false, true].map((italic) => ({
      file: `SF-Pro-${optical}-${weight}${italic ? "Italic" : ""}.otf`,
      family: `SF Pro ${optical}`,
      style: italic ? `${weight} Italic` : weight,
    })),
  ),
);

/** Faces `fc-list --format '%{family}|%{style}\n'` does not list. Lines may hold comma-separated names. */
export function missingFaces(fcList: string, faces: Face[] = SF_PRO_FACES): Face[] {
  const have = new Set<string>();
  for (const line of fcList.split("\n")) {
    const [families = "", styles = ""] = line.split("|");
    for (const family of families.split(","))
      for (const style of styles.split(",")) have.add(`${family.trim()}|${style.trim()}`);
  }
  return faces.filter((face) => !have.has(`${face.family}|${face.style}`));
}

const LIST_FORMAT = "%{family}|%{style}\n";

function fcList(): string {
  return run(["fc-list", "--format", LIST_FORMAT]);
}

function requireTools(tools: string[]): void {
  const missing = tools.filter((tool) => spawnSync("which", [tool]).status !== 0);
  if (missing.length) {
    throw new Error(
      `installing SF Pro needs ${missing.join(", ")} on PATH (Arch: pacman -S 7zip cpio fontconfig curl; Debian/Ubuntu: apt install 7zip cpio fontconfig curl)`,
    );
  }
}

/** Apple's SF Pro Text and Display files, unpacked once into the cache. */
function unpackedSfPro(): string {
  const root = join(
    process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
    "bb-plugins",
    "sf-pro",
  );
  const fonts = join(root, "fonts");
  if (SF_PRO_FACES.every((face) => existsSync(join(fonts, face.file)))) return fonts;
  const staging = join(root, "staging");
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  console.error(`ui-font: downloading SF Pro (~220 MB) from ${SF_PRO_DMG}`);
  run([
    "curl",
    "--location",
    "--fail",
    "--silent",
    "--show-error",
    "-o",
    join(staging, "SF-Pro.dmg"),
    SF_PRO_DMG,
  ]);
  // SF-Pro.dmg holds SFProFonts.pkg, a xar archive whose SFProFontsPackage.pkg/Payload is a gzipped cpio of Library/Fonts.
  run(["7z", "x", "-y", `-o${staging}`, join(staging, "SF-Pro.dmg"), "SFProFonts.pkg"]);
  run(["7z", "x", "-y", `-o${join(staging, "pkg")}`, join(staging, "SFProFonts.pkg")]);
  const payload = join(staging, "pkg", "SFProFontsPackage.pkg", "Payload");
  const tree = join(staging, "payload");
  mkdirSync(tree);
  const unpack = spawnSync("sh", ["-c", '7z x -so "$1" | cpio -idm --quiet', "sh", payload], {
    cwd: tree,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (unpack.status !== 0) throw new Error(`unpacking ${payload} failed:\n${unpack.stderr}`);
  const unpacked = join(tree, "Library", "Fonts");
  const absent = SF_PRO_FACES.filter((face) => !existsSync(join(unpacked, face.file)));
  if (absent.length) {
    throw new Error(
      `Apple's SF-Pro.dmg no longer holds ${absent.map((face) => face.file).join(", ")}; found ${readdirSync(unpacked).join(", ")}`,
    );
  }
  rmSync(fonts, { recursive: true, force: true });
  mkdirSync(fonts, { recursive: true });
  for (const face of SF_PRO_FACES) renameSync(join(unpacked, face.file), join(fonts, face.file));
  rmSync(staging, { recursive: true, force: true });
  return fonts;
}

/** Why this host cannot draw SF Pro, or null when it can. Reads only. */
export function hostFontProblem(): string | null {
  if (process.platform === "darwin") {
    return existsSync("/System/Library/Fonts/SFNS.ttf")
      ? null
      : "macOS system font /System/Library/Fonts/SFNS.ttf is missing";
  }
  if (process.platform !== "linux") return `no SF Pro install route for ${process.platform}`;
  if (spawnSync("which", ["fc-list"]).status !== 0) return "fc-list is not on PATH";
  const missing = missingFaces(fcList());
  return missing.length
    ? `fontconfig lacks ${missing.length} SF Pro face(s), e.g. ${missing[0]!.family} ${missing[0]!.style}`
    : null;
}

/** Makes this host able to draw SF Pro. Returns what it did. Throws when it cannot. */
export function installSfPro(fontsDir?: string): string {
  if (process.platform === "darwin") {
    const problem = hostFontProblem();
    if (problem) throw new Error(problem);
    return "macOS: SF Pro is the system font";
  }
  if (process.platform !== "linux")
    throw new Error(`no SF Pro install route for ${process.platform}`);
  requireTools(["fc-list", "fc-cache", "curl", "7z", "cpio"]);
  const before = missingFaces(fcList());
  if (!before.length) return "SF Pro Text and Display: every face installed";
  const source = unpackedSfPro();
  const target =
    fontsDir ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "fonts");
  mkdirSync(target, { recursive: true });
  const copied: string[] = [];
  for (const face of before) {
    const destination = join(target, face.file);
    if (existsSync(destination)) continue;
    copyFileSync(join(source, face.file), destination);
    copied.push(face.file);
  }
  run(["fc-cache", "-f", target]);
  const after = missingFaces(fcList());
  if (after.length) {
    throw new Error(
      `fontconfig still lacks ${after.map((face) => `${face.family} ${face.style}`).join(", ")} after copying into ${target}; is ${target} in fontconfig's font path?`,
    );
  }
  return `installed ${copied.length} SF Pro face(s) into ${target}`;
}

function liveJson<T>(args: string[]): T | null {
  const result = spawnSync("bb", args, { encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

/** Live bb's Monokai UI font, or TEST_UI_FONT when live has no value to read. */
export function liveUiFont(): UiFont {
  const value = liveJson<{ values?: { uiFont?: string } }>([
    "plugin",
    "config",
    "monokai",
    "--json",
  ])?.values?.uiFont;
  return value && value in UI_FONT_STACKS ? (value as UiFont) : TEST_UI_FONT;
}

// ---------------------------------------------------------------- in-browser check

export type RenderedFace = {
  family: string;
  postScriptName: string;
  custom: boolean;
  glyphs: number;
  weight: string;
};
export type Probe = { font: UiFont; stack: string; nodes: number; faces: RenderedFace[] };

const norm = (stack: string) => stack.replace(/["'\s]/g, "").toLowerCase();

/** Pass or fail, with one line per finding. Pure, so tests can feed it probes. */
export function judge(probe: Probe): { ok: boolean; lines: string[] } {
  const want = UI_FONT_STACKS[probe.font];
  const lines: string[] = [];
  if (norm(probe.stack) !== norm(want)) {
    return {
      ok: false,
      lines: [
        `UI font stack is ${probe.stack || "(unset)"}, not ${probe.font}'s ${want}`,
        `fix: set bb Monokai as the theme and its uiFont to "${probe.font}" (<bb cli> plugin config monokai set uiFont "${probe.font}"); on a test-instance.ts instance, bun scripts/ui-font.ts apply sets live's`,
      ],
    };
  }
  if (!probe.nodes) return { ok: false, lines: ["no visible UI text on the page to probe"] };
  const total = probe.faces.reduce((sum, face) => sum + face.glyphs, 0);
  const byFamily = new Map<string, number>();
  for (const face of probe.faces)
    byFamily.set(face.family, (byFamily.get(face.family) ?? 0) + face.glyphs);
  const matched = [...byFamily].filter(([family]) => RENDERED[probe.font].test(family));
  const share = total ? matched.reduce((sum, [, glyphs]) => sum + glyphs, 0) / total : 0;
  const breakdown = [...byFamily]
    .sort((a, b) => b[1] - a[1])
    .map(([family, glyphs]) => `${family} ${glyphs}`)
    .join(", ");
  lines.push(
    `${probe.nodes} UI text node(s), ${total} glyph(s): ${breakdown || "none"}; ${(share * 100).toFixed(1)}% ${probe.font}`,
  );
  const faces = [...new Set(probe.faces.map((face) => `${face.weight}:${face.postScriptName}`))];
  lines.push(`faces by CSS weight: ${faces.join(", ")}`);
  if (share < MIN_SHARE) {
    const fallback = [...byFamily].filter(([family]) => !RENDERED[probe.font].test(family));
    lines.push(
      `UI text drew in ${fallback.map(([family]) => family).join(", ")} instead of ${probe.font}`,
      process.platform === "linux"
        ? "fix: bun scripts/ui-font.ts install, then reload the page"
        : "fix: install the font on the host that runs the browser, then reload the page",
    );
    return { ok: false, lines };
  }
  return { ok: true, lines };
}

/**
 * Probes the UI text of the page on `cdp`. Waits up to `timeoutMs` for the
 * page's `--font-sans` to become the font's stack: Monokai sets it after its
 * settings load. Leaves the page as it found it.
 */
export async function probeUiFont(cdp: Cdp, font: UiFont, timeoutMs = 5000): Promise<Probe> {
  const key = "__bbUiFontProbe";
  const select = `(async (stack, timeoutMs) => {
    const norm = (value) => value.replace(/["'\\s]/g, "").toLowerCase();
    const sansOf = () => getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
    const deadline = Date.now() + timeoutMs;
    while (norm(sansOf()) !== norm(stack) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const sans = sansOf() || getComputedStyle(document.body).fontFamily;
    // Compare against the browser's own serialization: macOS Chrome computes BlinkMacSystemFont as "system-ui".
    const reference = document.createElement("span");
    reference.style.fontFamily = sans;
    document.body.append(reference);
    const uiFamily = getComputedStyle(reference).fontFamily;
    reference.remove();
    const elements = [];
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && elements.length < 60; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!element || seen.has(element) || !/[A-Za-z]/.test(node.data)) continue;
      seen.add(element);
      const style = getComputedStyle(element);
      if (style.fontFamily !== uiFamily || style.visibility !== "visible") continue;
      if (!element.getClientRects().length) continue;
      elements.push(element);
    }
    window[${JSON.stringify(key)}] = elements;
    return { sans, weights: elements.map((element) => getComputedStyle(element).fontWeight) };
  })(${JSON.stringify(UI_FONT_STACKS[font])}, ${timeoutMs})`;
  const selected = await cdp.send("Runtime.evaluate", {
    expression: select,
    awaitPromise: true,
    returnByValue: true,
  });
  if (selected.exceptionDetails) {
    throw new Error(
      `font probe failed: ${selected.exceptionDetails.exception?.description ?? selected.exceptionDetails.text}`,
    );
  }
  const { sans, weights } = selected.result.value as { sans: string; weights: string[] };
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  try {
    await cdp.send("DOM.getDocument", { depth: 0 });
    const list = await cdp.send("Runtime.evaluate", {
      expression: `window[${JSON.stringify(key)}]`,
    });
    const { result: properties } = await cdp.send("Runtime.getProperties", {
      objectId: list.result.objectId,
      ownProperties: true,
    });
    const faces: RenderedFace[] = [];
    for (const property of properties as Array<{ name: string; value?: { objectId?: string } }>) {
      const index = Number(property.name);
      if (!Number.isInteger(index) || !property.value?.objectId) continue;
      const { nodeId } = await cdp.send("DOM.requestNode", { objectId: property.value.objectId });
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
      for (const used of fonts as Array<{
        familyName: string;
        postScriptName?: string;
        isCustomFont: boolean;
        glyphCount: number;
      }>) {
        faces.push({
          family: used.familyName,
          postScriptName: used.postScriptName ?? used.familyName,
          custom: used.isCustomFont,
          glyphs: used.glyphCount,
          weight: weights[index] ?? "",
        });
      }
    }
    return { font, stack: sans, nodes: weights.length, faces };
  } finally {
    await cdp.send("Runtime.evaluate", { expression: `delete window[${JSON.stringify(key)}]` });
    await cdp.send("CSS.disable");
    await cdp.send("DOM.disable");
  }
}

// ---------------------------------------------------------------- test instance

function instance(name: string) {
  const root = process.env.BB_TEST_INSTANCE_ROOT ?? join(homedir(), ".bb-test", "instances");
  const dir = join(root, name);
  return { dir, wrapper: join(dir, "bb"), monokaiSource: join(dir, "src", "plugins", "monokai") };
}

function testBb(wrapper: string, args: string[]): string {
  return run([wrapper, ...args]);
}

/** Gives the test instance live's UI font. Returns what it changed. */
export function applyToInstance(name: string): string[] {
  const { wrapper, monokaiSource } = instance(name);
  if (!existsSync(wrapper)) {
    throw new Error(`no test instance ${name}; run bun scripts/test-instance.ts up first`);
  }
  const done: string[] = [];
  const plugins = JSON.parse(testBb(wrapper, ["plugin", "list", "--json"])) as {
    plugins: Array<{ id: string; enabled: boolean }>;
  };
  const monokai = plugins.plugins.find((plugin) => plugin.id === "monokai");
  if (!monokai) {
    if (!existsSync(monokaiSource)) {
      throw new Error(
        `test instance ${name} has no bb Monokai and no source copy at ${monokaiSource}`,
      );
    }
    testBb(wrapper, ["plugin", "install", "--yes", monokaiSource]);
    done.push(`installed bb Monokai from ${monokaiSource}`);
  } else if (!monokai.enabled) {
    testBb(wrapper, ["plugin", "enable", "monokai"]);
    done.push("enabled bb Monokai");
  }
  const liveTheme = liveJson<{ appearance?: { themeId?: string } }>(["settings", "show", "--json"])
    ?.appearance?.themeId;
  const testTheme = (
    JSON.parse(testBb(wrapper, ["settings", "show", "--json"])) as {
      appearance?: { themeId?: string };
    }
  ).appearance?.themeId;
  if (liveTheme?.startsWith("plugin:monokai:") && testTheme !== liveTheme) {
    testBb(wrapper, ["theme", "set", liveTheme]);
    done.push(`theme ${liveTheme}`);
  }
  const font = liveUiFont();
  // A just-installed or just-enabled plugin has no settings until its factory has run.
  let config: { values?: { uiFont?: string } } | null = null;
  for (let attempt = 0; !config; attempt++) {
    try {
      config = JSON.parse(testBb(wrapper, ["plugin", "config", "monokai", "--json"]));
    } catch (error) {
      if (attempt >= 30) throw error;
      Bun.sleepSync(1000);
    }
  }
  const current = config!.values?.uiFont;
  if (current !== font) {
    testBb(wrapper, ["plugin", "config", "monokai", "set", "uiFont", font]);
    done.push(`uiFont ${current ?? "unset"} → ${font}`);
  }
  return done;
}

// ---------------------------------------------------------------- CLI

function usage(): string {
  return [
    "Usage:",
    "  bun scripts/ui-font.ts install [--fonts-dir <dir>]",
    "  bun scripts/ui-font.ts apply [--name <instance>]",
    '  bun scripts/ui-font.ts check --session <agent-browser session> [--font "SF Pro" | "Inter (Default)"]',
  ].join("\n");
}

export function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  if (command !== "install" && command !== "apply" && command !== "check") throw new Error(usage());
  const args: {
    command: typeof command;
    name?: string;
    session?: string;
    font?: UiFont;
    fontsDir?: string;
  } = {
    command,
  };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const value = rest[++i];
    if (value === undefined) throw new Error(`${flag} needs a value\n\n${usage()}`);
    if (flag === "--name") args.name = value;
    else if (flag === "--session") args.session = value;
    else if (flag === "--fonts-dir") args.fontsDir = value;
    else if (flag === "--font") {
      if (!(value in UI_FONT_STACKS)) {
        throw new Error(`--font must be one of ${Object.keys(UI_FONT_STACKS).join(", ")}`);
      }
      args.font = value as UiFont;
    } else throw new Error(`Unknown argument: ${flag}\n\n${usage()}`);
  }
  if (command === "check" && !args.session) throw new Error(`check needs --session\n\n${usage()}`);
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "install") {
    console.log(installSfPro(args.fontsDir));
    return 0;
  }
  if (args.command === "apply") {
    const name = args.name ?? process.env.BB_THREAD_ID;
    if (!name) throw new Error("pass --name <instance> when BB_THREAD_ID is not set");
    console.log(installSfPro());
    const done = applyToInstance(name);
    console.log(
      done.length ? done.join("\n") : `test instance ${name} already uses ${liveUiFont()}`,
    );
    return 0;
  }
  const font = args.font ?? TEST_UI_FONT;
  const cdp = await connect(await pageTarget(args.session!));
  try {
    const verdict = judge(await probeUiFont(cdp, font));
    console.log(`${verdict.ok ? "ok  " : "FAIL"}  UI font ${font}`);
    for (const line of verdict.lines) console.log(`      ${line}`);
    return verdict.ok ? 0 : 1;
  } finally {
    cdp.close();
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: Error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
