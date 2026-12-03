#!/usr/bin/env bun
/**
 * Makes test screenshots draw bb's UI font the way live does, SF Pro, and
 * refuses to pass a page that drew its UI text in another font.
 *
 *   bun scripts/ui-font.ts install [--fonts-dir <dir>]   # this host can draw SF Pro
 *   bun scripts/ui-font.ts apply [--name <instance>]     # install, then give a test instance SF Pro
 *   bun scripts/ui-font.ts check --session <id> [--font "SF Pro" | "Inter (Default)"]
 *   bun scripts/ui-font.ts pin --dmg <SF-Pro.dmg>        # after reviewing a new Apple release
 *
 * The font is bb Monokai's `uiFont` setting. Every command expects TEST_UI_FONT
 * (SF Pro, live's value); `--font` exists only to test Inter on purpose.
 *
 * `install` reads fontconfig first and does nothing more when every SF Pro
 * Text and Display face is present. Otherwise, on Linux, it downloads Apple's
 * SF-Pro.dmg (developer.apple.com/fonts), refuses it unless its SHA-256 and
 * every face's SHA-256 match ui-font.sf-pro.json, keeps the faces in
 * ~/.cache/bb-plugins/sf-pro/<sha256>, and copies the missing ones into
 * ~/.local/share/fonts (or `--fonts-dir`) without replacing any file. Each run
 * unpacks in its own staging directory and publishes to the cache by rename,
 * so concurrent installs do not clobber each other. On macOS SF Pro is the
 * system font, so it only confirms that.
 *
 * `apply` targets an instance made by scripts/test-instance.ts (default
 * BB_THREAD_ID; that script is not on main yet, see BBP-289). Before writing
 * anything it checks that the instance's `bb` wrapper reaches the instance's
 * own loopback port and data dir, and that bb Monokai loads from the
 * instance's source copy. It then installs or enables bb Monokai, selects the
 * bb Monokai theme, and sets `uiFont` to SF Pro. Run it after every `up` and
 * `sync`: a sync disables plugins it did not install itself.
 *
 * `check` reads which fonts Chrome drew (DevTools `CSS.getPlatformFontsForNode`)
 * for every element with text that is visible in the viewport, whatever its
 * CSS font-family, except code and monospace text, which has its own
 * typography. `document.fonts.check` is no use: it answers true for fonts that
 * do not exist. It exits 1, naming the fonts that drew instead, when the
 * page's UI font stack is not the expected one or when any counted glyph came
 * from another text font (emoji, symbol, math, and CJK fallbacks excepted).
 * phone-shot.ts runs the same
 * check before every capture.
 *
 * Known limit: bb core's mobile E2E harness (apps/mobile/e2e) runs core's
 * own backend with its default Inter, which this script does not configure.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

import { UI_FONT_STACKS, type UiFont } from "../plugins/monokai/shared/ui-font.ts";
import { connect, pageTarget, run, type Cdp } from "./cdp.ts";

/** The UI font tests draw: live's bb Monokai `uiFont`. */
export const TEST_UI_FONT: UiFont = "SF Pro";
/** The theme that applies `uiFont`; doctor.ts expects the same id. */
export const MONOKAI_THEME = "plugin:monokai:bb-monokai";

/** Platform font names Chrome reports for each UI font. macOS reports its system font by a dot name. */
const RENDERED: Record<UiFont, RegExp> = {
  "SF Pro": /^(SF Pro|\.SF|System Font|\.AppleSystemUIFont)/i,
  "Inter (Default)": /^Inter\b/i,
};

/** Fallback fonts for glyphs SF Pro and Inter do not have, which may draw beside them. */
const GLYPH_FALLBACK = /emoji|symbol|math|cjk/i;

/** Text with its own typography, which the UI font does not apply to. */
const EXEMPT_SELECTOR = "code, pre, kbd, samp, .xterm, .monaco-editor, .cm-editor";

// ---------------------------------------------------------------- host fonts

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

type Pin = { url: string; sha256: string; faces: Record<string, string> };
const PIN_PATH = join(import.meta.dir, "ui-font.sf-pro.json");
/** The reviewed Apple download: its SHA-256 and the SHA-256 of every face it holds. */
export const SF_PRO_PIN = JSON.parse(readFileSync(PIN_PATH, "utf8")) as Pin;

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

/** Tools installing these missing faces needs, beyond fc-list. None when nothing is missing. */
export function toolsFor(missing: Face[]): string[] {
  return missing.length ? ["fc-cache", "curl", "7z", "cpio"] : [];
}

function requireTools(tools: string[]): void {
  const absent = tools.filter((tool) => spawnSync("which", [tool]).status !== 0);
  if (absent.length) {
    throw new Error(
      `installing SF Pro needs ${absent.join(", ")} on PATH (Arch: pacman -S 7zip cpio fontconfig curl; Debian/Ubuntu: apt install 7zip cpio fontconfig curl)`,
    );
  }
}

function fcList(): string {
  requireTools(["fc-list"]);
  return run(["fc-list", "--format", "%{family}|%{style}\n"]);
}

const fileSha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Throws unless the file's SHA-256 is `expected`, saying how to review and update the pin. */
export function verifyDigest(path: string, expected: string): void {
  const actual = fileSha256(path);
  if (actual === expected) return;
  throw new Error(
    [
      `${path} has SHA-256 ${actual}, not the pinned ${expected}.`,
      `Apple may have released a new SF Pro, or the download was altered. Nothing was installed.`,
      `To accept a new release: download ${SF_PRO_PIN.url} yourself, review it, then run`,
      `bun scripts/ui-font.ts pin --dmg <path> and commit the updated ${PIN_PATH}.`,
    ].join("\n"),
  );
}

/** True when the directory holds every pinned face with its pinned SHA-256. */
export function cacheIsValid(dir: string, faces: Record<string, string>): boolean {
  return Object.entries(faces).every(
    ([file, sha]) => existsSync(join(dir, file)) && fileSha256(join(dir, file)) === sha,
  );
}

/**
 * Copies each named face missing from `target`. Each copy lands under a
 * temporary name and is linked into place, which fails rather than replaces
 * when another installer got there first. Returns the files it added.
 */
export function copyFaces(source: string, target: string, files: string[]): string[] {
  const added: string[] = [];
  for (const file of files) {
    const destination = join(target, file);
    const temporary = `${destination}.${process.pid}.partial`;
    copyFileSync(join(source, file), temporary);
    try {
      linkSync(temporary, destination);
      added.push(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(temporary);
    }
  }
  return added;
}

/** Unpacks SF-Pro.dmg into `into`: the dmg holds SFProFonts.pkg, whose Payload is a gzipped cpio of Library/Fonts. */
function unpackDmg(dmg: string, into: string): string {
  run(["7z", "x", "-y", `-o${into}`, dmg, "SFProFonts.pkg"]);
  run(["7z", "x", "-y", `-o${join(into, "pkg")}`, join(into, "SFProFonts.pkg")]);
  const payload = join(into, "pkg", "SFProFontsPackage.pkg", "Payload");
  const tree = join(into, "payload");
  mkdirSync(tree);
  const unpack = spawnSync("sh", ["-c", '7z x -so "$1" | cpio -idm --quiet', "sh", payload], {
    cwd: tree,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (unpack.status !== 0) throw new Error(`unpacking ${payload} failed:\n${unpack.stderr}`);
  const fonts = join(tree, "Library", "Fonts");
  const absent = SF_PRO_FACES.filter((face) => !existsSync(join(fonts, face.file)));
  if (absent.length) {
    throw new Error(
      `${dmg} lacks ${absent.map((face) => face.file).join(", ")}; it holds ${readdirSync(fonts).join(", ")}`,
    );
  }
  return fonts;
}

function cacheRoot(): string {
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "bb-plugins", "sf-pro");
}

/** The pinned faces, verified, in the cache; downloads and publishes them first when needed. */
function verifiedSfPro(): string {
  const root = cacheRoot();
  const published = join(root, SF_PRO_PIN.sha256);
  if (cacheIsValid(published, SF_PRO_PIN.faces)) return published;
  mkdirSync(root, { recursive: true });
  const staging = mkdtempSync(join(root, "staging-"));
  try {
    const dmg = join(staging, "SF-Pro.dmg");
    console.error(`ui-font: downloading SF Pro (~220 MB) from ${SF_PRO_PIN.url}`);
    run(["curl", "--location", "--fail", "--silent", "--show-error", "-o", dmg, SF_PRO_PIN.url]);
    verifyDigest(dmg, SF_PRO_PIN.sha256);
    const unpacked = unpackDmg(dmg, staging);
    const faces = join(staging, "faces");
    mkdirSync(faces);
    for (const [file, sha] of Object.entries(SF_PRO_PIN.faces)) {
      verifyDigest(join(unpacked, file), sha);
      renameSync(join(unpacked, file), join(faces, file));
    }
    // A damaged cache is moved aside, not deleted in place, so a reader never sees it half gone.
    if (existsSync(published)) renameSync(published, `${published}.invalid-${process.pid}`);
    try {
      renameSync(faces, published);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      // Another installer published first; use its copy once it checks out.
    }
    if (!cacheIsValid(published, SF_PRO_PIN.faces)) {
      throw new Error(`${published} does not match ${PIN_PATH} after publishing`);
    }
    return published;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    for (const entry of readdirSync(root)) {
      if (entry.startsWith(`${SF_PRO_PIN.sha256}.invalid-${process.pid}`)) {
        rmSync(join(root, entry), { recursive: true, force: true });
      }
    }
  }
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
  if (process.platform !== "linux") {
    throw new Error(`no SF Pro install route for ${process.platform}`);
  }
  const missing = missingFaces(fcList());
  if (!missing.length) return "SF Pro Text and Display: every face installed";
  requireTools(toolsFor(missing));
  const source = verifiedSfPro();
  const target =
    fontsDir ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "fonts");
  mkdirSync(target, { recursive: true });
  const added = copyFaces(
    source,
    target,
    missing.map((face) => face.file),
  );
  run(["fc-cache", "-f", target]);
  const still = missingFaces(fcList());
  if (still.length) {
    throw new Error(
      `fontconfig still lacks ${still.map((face) => `${face.family} ${face.style}`).join(", ")} after copying into ${target}; is ${target} in fontconfig's font path?`,
    );
  }
  return `installed ${added.length} SF Pro face(s) into ${target}`;
}

/** Rewrites ui-font.sf-pro.json from a downloaded SF-Pro.dmg you have reviewed. */
function pinFrom(dmg: string): string {
  requireTools(["7z", "cpio"]);
  const staging = mkdtempSync(join(cacheRoot(), "pin-"));
  try {
    const unpacked = unpackDmg(resolve(dmg), staging);
    const faces = Object.fromEntries(
      SF_PRO_FACES.map((face) => [face.file, fileSha256(join(unpacked, face.file))]),
    );
    const pin: Pin = { url: SF_PRO_PIN.url, sha256: fileSha256(dmg), faces };
    writeFileSync(PIN_PATH, `${JSON.stringify(pin, null, 2)}\n`);
    return `pinned ${pin.sha256} and ${SF_PRO_FACES.length} faces in ${PIN_PATH}`;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- in-browser check

export type RenderedFace = {
  family: string;
  postScriptName: string;
  custom: boolean;
  glyphs: number;
  weight: string;
};
/** `nodes` elements counted; `exempt` visible elements skipped as code or monospace. */
export type Probe = {
  font: UiFont;
  stack: string;
  nodes: number;
  exempt: number;
  faces: RenderedFace[];
};

const norm = (stack: string) => stack.replace(/["'\s]/g, "").toLowerCase();

/** Pass or fail, with one line per finding. Pure, so tests can feed it probes. */
export function judge(probe: Probe): { ok: boolean; lines: string[] } {
  const want = UI_FONT_STACKS[probe.font];
  if (norm(probe.stack) !== norm(want)) {
    return {
      ok: false,
      lines: [
        `UI font stack is ${probe.stack || "(unset)"}, not ${probe.font}'s ${want}`,
        `fix: select the bb Monokai theme and set its uiFont to "${probe.font}" (<bb cli> plugin config monokai set uiFont "${probe.font}"); on a test-instance.ts instance, bun scripts/ui-font.ts apply does both`,
      ],
    };
  }
  if (!probe.nodes) return { ok: false, lines: ["no visible UI text in the viewport to probe"] };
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
  const lines = [
    `${probe.nodes} visible text element(s), ${total} glyph(s): ${breakdown || "none"}; ${(share * 100).toFixed(1)}% ${probe.font}; ${probe.exempt} code/mono element(s) exempt`,
    `faces by CSS weight: ${[...new Set(probe.faces.map((face) => `${face.weight}:${face.postScriptName}`))].join(", ")}`,
  ];
  const fallback = [...byFamily].filter(
    ([family]) => !RENDERED[probe.font].test(family) && !GLYPH_FALLBACK.test(family),
  );
  if (!matched.length || fallback.length) {
    lines.push(
      `visible text drew in ${fallback.map(([family]) => family).join(", ") || "no text font"} instead of ${probe.font}`,
      process.platform === "linux"
        ? "fix: bun scripts/ui-font.ts install, then reload the page; for text styled with another family, find it and fix its CSS"
        : "fix: install the font on the host that runs the browser, then reload the page",
    );
    return { ok: false, lines };
  }
  return { ok: true, lines };
}

/**
 * Probes the text visible in the viewport of the page on `cdp`. Waits up to
 * `timeoutMs` for the page's `--font-sans` to become the font's stack: Monokai
 * sets it after its settings load. Leaves the page as it found it.
 */
export async function probeUiFont(
  cdp: Pick<Cdp, "send">,
  font: UiFont,
  timeoutMs = 5000,
): Promise<Probe> {
  const key = "__bbUiFontProbe";
  const select = `(async (stack, timeoutMs, exemptSelector) => {
    const norm = (value) => value.replace(/["'\\s]/g, "").toLowerCase();
    const sansOf = () => getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
    const deadline = Date.now() + timeoutMs;
    while (norm(sansOf()) !== norm(stack) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const inViewport = (node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0 &&
        rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight);
    };
    const elements = [];
    const exempt = new Set();
    const seen = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && elements.length < 400; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!element || seen.has(element) || !/[A-Za-z]/.test(node.data)) continue;
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      if (!inViewport(node)) continue;
      seen.add(element);
      if (element.closest(exemptSelector) || /monospace/i.test(getComputedStyle(element).fontFamily)) {
        exempt.add(element);
        continue;
      }
      elements.push(element);
    }
    window[${JSON.stringify(key)}] = elements;
    return {
      sans: sansOf() || getComputedStyle(document.body).fontFamily,
      exempt: exempt.size,
      weights: elements.map((element) => getComputedStyle(element).fontWeight),
    };
  })(${JSON.stringify(UI_FONT_STACKS[font])}, ${timeoutMs}, ${JSON.stringify(EXEMPT_SELECTOR)})`;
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
  const { sans, exempt, weights } = selected.result.value as {
    sans: string;
    exempt: number;
    weights: string[];
  };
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
    return { font, stack: sans, nodes: weights.length, exempt, faces };
  } finally {
    await cdp.send("Runtime.evaluate", { expression: `delete window[${JSON.stringify(key)}]` });
    await cdp.send("CSS.disable");
    await cdp.send("DOM.disable");
  }
}

// ---------------------------------------------------------------- test instance

/** The parts of test-instance.ts's state.json that apply relies on. */
type InstanceState = {
  name: string;
  serverPort: number;
  live: { serverUrl: string; dataDir: string };
};

/**
 * Why writes through this wrapper could reach something other than the
 * instance at `dir`. Empty when the wrapper targets the instance's own
 * loopback port, the server it reaches serves `dir/data`, and bb Monokai, if
 * installed, loads from `dir/src`. Pure, so tests can feed it.
 */
export function instanceProblems(input: {
  dir: string;
  state: InstanceState;
  wrapper: string;
  dataDir: string | null;
  monokaiRootDir: string | null;
}): string[] {
  const { dir, state, wrapper, dataDir, monokaiRootDir } = input;
  const problems: string[] = [];
  const url = wrapper.match(/BB_SERVER_URL=(\S+)/)?.[1];
  if (!url) problems.push("the wrapper sets no BB_SERVER_URL");
  else {
    const parsed = new URL(url);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      problems.push(`the wrapper targets ${url}, not a loopback test server`);
    } else if (Number(parsed.port) !== state.serverPort) {
      problems.push(
        `the wrapper targets port ${parsed.port}, not the instance's port ${state.serverPort}`,
      );
    }
  }
  const ownData = resolve(dir, "data");
  if (!dataDir || resolve(dataDir) !== ownData) {
    problems.push(`the server serves data dir ${dataDir ?? "(unreadable)"}, not ${ownData}`);
  }
  if (resolve(dataDir ?? "") === resolve(state.live.dataDir)) {
    problems.push("the server's data dir is live's");
  }
  const ownSource = resolve(dir, "src") + sep;
  if (monokaiRootDir && !resolve(monokaiRootDir).startsWith(ownSource)) {
    problems.push(
      `bb Monokai loads from ${monokaiRootDir}, outside the instance's source copy ${ownSource}`,
    );
  }
  return problems;
}

type Plugin = { id: string; enabled: boolean; rootDir: string };
type Settings = { dataDir?: string; appearance?: { themeId?: string } };

/** The instance's bb CLI and current state, after checking that writes through it reach only that instance. */
function verifiedInstance(name: string) {
  const root = process.env.BB_TEST_INSTANCE_ROOT ?? join(homedir(), ".bb-test", "instances");
  const dir = join(root, name);
  const wrapper = join(dir, "bb");
  const statePath = join(dir, "state.json");
  if (!existsSync(wrapper) || !existsSync(statePath)) {
    throw new Error(
      `no test instance ${name} under ${root}; run bun scripts/test-instance.ts up first`,
    );
  }
  const testBb = (args: string[]) => run([wrapper, ...args]);
  const readJson = <T>(args: string[]): T | null => {
    try {
      return JSON.parse(testBb(args)) as T;
    } catch {
      return null;
    }
  };
  const plugins = readJson<{ plugins: Plugin[] }>(["plugin", "list", "--json"])?.plugins ?? [];
  const monokai = plugins.find((plugin) => plugin.id === "monokai");
  const settings = readJson<Settings>(["settings", "show", "--json"]);
  const problems = instanceProblems({
    dir,
    state: JSON.parse(readFileSync(statePath, "utf8")) as InstanceState,
    wrapper: readFileSync(wrapper, "utf8"),
    dataDir: settings?.dataDir ?? null,
    monokaiRootDir: monokai?.rootDir ?? null,
  });
  if (problems.length) {
    throw new Error(
      `refusing to change test instance ${name}:\n- ${problems.join("\n- ")}\nfix: bun scripts/test-instance.ts up`,
    );
  }
  return { dir, testBb, readJson, monokai, themeId: settings?.appearance?.themeId };
}

/** Gives the test instance SF Pro. Verifies the instance before any write. Returns what it changed. */
export function applyToInstance(name: string): string[] {
  const { dir, testBb, readJson, monokai, themeId } = verifiedInstance(name);
  const done: string[] = [];
  if (!monokai) {
    const source = join(dir, "src", "plugins", "monokai");
    if (!existsSync(source))
      throw new Error(`test instance ${name} has no source copy at ${source}`);
    testBb(["plugin", "install", "--yes", source]);
    done.push(`installed bb Monokai from ${source}`);
  } else if (!monokai.enabled) {
    testBb(["plugin", "enable", "monokai"]);
    done.push("enabled bb Monokai");
  }
  if (themeId !== MONOKAI_THEME) {
    testBb(["theme", "set", MONOKAI_THEME]);
    done.push(`theme ${MONOKAI_THEME}`);
  }
  // A just-installed or just-enabled plugin has no settings until its factory has run.
  let config = readJson<{ values?: { uiFont?: string } }>([
    "plugin",
    "config",
    "monokai",
    "--json",
  ]);
  for (let attempt = 0; !config && attempt < 30; attempt++) {
    Bun.sleepSync(1000);
    config = readJson(["plugin", "config", "monokai", "--json"]);
  }
  if (!config) throw new Error("bb Monokai settings did not load in 30s");
  const current = config.values?.uiFont;
  if (current !== TEST_UI_FONT) {
    testBb(["plugin", "config", "monokai", "set", "uiFont", TEST_UI_FONT]);
    done.push(`uiFont ${current ?? "unset"} → ${TEST_UI_FONT}`);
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
    "  bun scripts/ui-font.ts pin --dmg <reviewed SF-Pro.dmg>",
  ].join("\n");
}

const COMMANDS = ["install", "apply", "check", "pin"] as const;
type Command = (typeof COMMANDS)[number];

export function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command as Command)) throw new Error(usage());
  const args: {
    command: Command;
    name?: string;
    session?: string;
    font?: UiFont;
    fontsDir?: string;
    dmg?: string;
  } = { command: command as Command };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    const value = rest[++i];
    if (value === undefined) throw new Error(`${flag} needs a value\n\n${usage()}`);
    if (flag === "--name") args.name = value;
    else if (flag === "--session") args.session = value;
    else if (flag === "--fonts-dir") args.fontsDir = value;
    else if (flag === "--dmg") args.dmg = value;
    else if (flag === "--font") {
      if (!(value in UI_FONT_STACKS)) {
        throw new Error(`--font must be one of ${Object.keys(UI_FONT_STACKS).join(", ")}`);
      }
      args.font = value as UiFont;
    } else throw new Error(`Unknown argument: ${flag}\n\n${usage()}`);
  }
  if (command === "check" && !args.session) throw new Error(`check needs --session\n\n${usage()}`);
  if (command === "pin" && !args.dmg) throw new Error(`pin needs --dmg\n\n${usage()}`);
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === "install") {
    console.log(installSfPro(args.fontsDir));
    return 0;
  }
  if (args.command === "pin") {
    mkdirSync(cacheRoot(), { recursive: true });
    console.log(pinFrom(args.dmg!));
    return 0;
  }
  if (args.command === "apply") {
    const name = args.name ?? process.env.BB_THREAD_ID;
    if (!name) throw new Error("pass --name <instance> when BB_THREAD_ID is not set");
    console.log(installSfPro());
    const done = applyToInstance(name);
    console.log(
      done.length ? done.join("\n") : `test instance ${name} already uses ${TEST_UI_FONT}`,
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
