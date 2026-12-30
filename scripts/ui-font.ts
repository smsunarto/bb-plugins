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
 * ~/.local/share/fonts (or `--fonts-dir`) without replacing any file. The
 * whole Linux install runs under one flock on the cache's install.lock, so
 * concurrent installs wait for each other. On macOS SF Pro is the system
 * font, so it only confirms that.
 *
 * `apply` targets the shared instance reserved through scripts/test-instance.ts.
 * Before it installs fonts or writes anything, it checks that
 * the instance has the launcher's current layout and its systemd unit is
 * running, that its `bb` wrapper reaches the instance's own loopback port and
 * data dir, that its plugin list is readable, and that the instance's source
 * copy and bb Monokai's source in it exist and physically live inside the
 * instance. It then installs host fonts, installs or enables bb Monokai,
 * selects the bb Monokai theme, and sets `uiFont` to SF Pro, which `sync`
 * normally mirrors from live. Run it after every `up` and `sync`.
 *
 * `check` catches a wrong setup, not every glyph on screen. It fails when
 * (a) the page's UI font stack (`--font-sans`) is not the expected one, which
 * catches uiFont Inter and bb Monokai not applied, or (b) a probe element it
 * inserts with the expected stack falls back, which means the font is not
 * installed. It reads the fonts Chrome drew (DevTools
 * `CSS.getPlatformFontsForNode`); `document.fonts.check` is no use, as it
 * answers true for fonts that do not exist. phone-shot.ts runs the same check
 * before every capture.
 *
 * Known limit: bb core's mobile E2E harness (apps/mobile/e2e) runs core's
 * own backend with its default Inter, which this script does not configure.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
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
import { LAYOUT, SHARED, assertReservation, dirs, unitName, unitActive } from "./test-instance.ts";

/** The UI font tests draw: live's bb Monokai `uiFont`. */
export const TEST_UI_FONT: UiFont = "SF Pro";
/** The theme that applies `uiFont`; doctor.ts expects the same id. */
export const MONOKAI_THEME = "plugin:monokai:bb-monokai";

/** Platform font names Chrome reports for each UI font. macOS reports its system font by a dot name. */
const RENDERED: Record<UiFont, RegExp> = {
  "SF Pro": /^(SF Pro|\.SF|System Font|\.AppleSystemUIFont)/i,
  "Inter (Default)": /^Inter\b/i,
};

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
const PIN_PATH = join(import.meta.dirname, "ui-font.sf-pro.json");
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

/**
 * Runs `fn` holding an exclusive flock on `dir`/install.lock, blocking until
 * another installer using the same cache releases it. The kernel releases the
 * lock if the process dies.
 */
export function withInstallLock<T>(dir: string, fn: () => T): T {
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  const libc = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  });
  mkdirSync(dir, { recursive: true });
  const fd = openSync(join(dir, "install.lock"), "a");
  try {
    const LOCK_EX = 2;
    if (libc.symbols.flock(fd, LOCK_EX) !== 0) throw new Error(`cannot lock ${dir}/install.lock`);
    return fn();
  } finally {
    closeSync(fd);
    libc.close();
  }
}

/**
 * Makes `published` hold the verified faces: leaves a valid cache as it is
 * ("kept"), otherwise replaces it with `staged` ("replaced"). Call it holding
 * the install lock.
 */
export function repairCache(
  staged: string,
  published: string,
  faces: Record<string, string>,
): "kept" | "replaced" {
  if (cacheIsValid(published, faces)) return "kept";
  rmSync(published, { recursive: true, force: true });
  renameSync(staged, published);
  return "replaced";
}

/** The pinned faces, verified, in the cache; downloads them first when needed. Call it holding the install lock. */
function verifiedSfPro(root: string): string {
  const published = join(root, SF_PRO_PIN.sha256);
  if (cacheIsValid(published, SF_PRO_PIN.faces)) return published;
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
    repairCache(faces, published, SF_PRO_PIN.faces);
    return published;
  } finally {
    rmSync(staging, { recursive: true, force: true });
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
  // Read-only fast path: a provisioned host never needs the cache to be writable.
  if (!missingFaces(fcList()).length) return "SF Pro Text and Display: every face installed";
  return withInstallLock(cacheRoot(), () => installMissing(fontsDir));
}

/** The Linux install, run holding the install lock: recheck, download, repair, publish, copy. */
function installMissing(fontsDir?: string): string {
  const missing = missingFaces(fcList());
  if (!missing.length) return "SF Pro Text and Display: every face installed";
  requireTools(toolsFor(missing));
  const source = verifiedSfPro(cacheRoot());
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

/** Glyph counts by the platform font family that drew them. */
export type Drawn = Record<string, number>;
export type Probe = {
  font: UiFont;
  /** The page's `--font-sans`, its UI font stack. */
  stack: string;
  /** What an inserted element styled with the expected stack drew in. */
  probe: Drawn;
};

const norm = (stack: string) => stack.replace(/["'\s]/g, "").toLowerCase();
const show = (drawn: Drawn) =>
  Object.entries(drawn)
    .map(([family, glyphs]) => `${family} ${glyphs}`)
    .join(", ") || "nothing";

/** Pass or fail, failures first. Catches a wrong setup, not every glyph. Pure, so tests can feed it probes. */
export function judge(probe: Probe): { ok: boolean; lines: string[] } {
  const { font } = probe;
  const families = Object.keys(probe.probe);
  const failures: string[] = [];
  if (norm(probe.stack) !== norm(UI_FONT_STACKS[font])) {
    failures.push(
      `UI font stack is ${probe.stack || "(unset)"}, not ${font}'s ${UI_FONT_STACKS[font]}`,
      `fix: select the bb Monokai theme and set its uiFont to "${font}"; on a test-instance.ts instance, bun scripts/ui-font.ts apply does both`,
    );
  }
  if (!families.length || !families.every((family) => RENDERED[font].test(family))) {
    failures.push(
      `${font} is not installed or not resolvable: a probe styled with its stack drew in ${show(probe.probe)}`,
      `fix: ${process.platform === "linux" ? "bun scripts/ui-font.ts install" : "install the font where the browser runs"}, then reload the page`,
    );
  }
  return { ok: !failures.length, lines: [...failures, `probe drew in ${show(probe.probe)}`] };
}

/**
 * Probes the page on `cdp`: its UI font stack, and what an element it inserts
 * with the expected stack draws in. Waits up to `timeoutMs` for `--font-sans`
 * to become the font's stack: Monokai sets it after its settings load.
 */
export async function probeUiFont(
  cdp: Pick<Cdp, "send">,
  font: UiFont,
  timeoutMs = 5000,
): Promise<Probe> {
  // Each run measures and removes only its own probe, never one an interrupted run left.
  const id = crypto.randomUUID();
  const selector = `[data-ui-font-probe="${id}"]`;
  const select = `(async (stack, timeoutMs, id) => {
    const norm = (value) => value.replace(/["'\\s]/g, "").toLowerCase();
    const sansOf = () => getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim();
    const deadline = Date.now() + timeoutMs;
    while (norm(sansOf()) !== norm(stack) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    const probe = document.createElement("span");
    probe.setAttribute("data-ui-font-probe", id);
    probe.style.cssText = "position:fixed;left:-9999px;top:0;font-family:" + stack;
    probe.textContent = "Hamburgefonstiv 0123";
    document.body.append(probe);
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return sansOf();
  })(${JSON.stringify(UI_FONT_STACKS[font])}, ${timeoutMs}, ${JSON.stringify(id)})`;
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  try {
    const selected = await cdp.send("Runtime.evaluate", {
      expression: select,
      awaitPromise: true,
      returnByValue: true,
    });
    if (selected.exceptionDetails) {
      throw new Error(`font probe failed: ${selected.exceptionDetails.exception?.description}`);
    }
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    const used = fonts as Array<{ familyName: string; glyphCount: number }>;
    return {
      font,
      stack: selected.result.value as string,
      probe: Object.fromEntries(used.map((f) => [f.familyName, f.glyphCount])),
    };
  } finally {
    await cdp.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(selector)})?.remove()`,
    });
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
  layout?: number;
};

/**
 * Why the instance is not one the current launcher runs: made by an older
 * layout, which the launcher never touches, or its systemd unit is stopped.
 * Pure, so tests can feed it.
 */
export function launcherProblems(
  state: { layout?: number },
  unit: string,
  active: boolean,
): string[] {
  const problems: string[] = [];
  if (state.layout !== LAYOUT) {
    problems.push(
      `the instance was made by an older layout of test-instance.ts (layout ${state.layout ?? "none"}, current ${LAYOUT})`,
    );
  } else if (!active) {
    problems.push(`its systemd unit ${unit} is not running`);
  }
  return problems;
}
type Plugin = { id: string; enabled: boolean; rootDir: string };

/**
 * Why writes through this wrapper could reach something other than the
 * instance at `dir`. Empty when the wrapper targets the instance's own
 * loopback port, the server it reaches serves `dir/data`, the plugin list was
 * readable, and bb Monokai's source (installed, or the copy apply would
 * install) is physically inside `dir/src`. Pure, so tests can feed it.
 */
export function instanceProblems(input: {
  dir: string;
  state: InstanceState;
  wrapper: string;
  dataDir: string | null;
  plugins: Plugin[] | null;
  /** The physical path, or null when nothing exists there. */
  realpath: (path: string) => string | null;
}): string[] {
  const { dir, state, wrapper, dataDir, plugins, realpath } = input;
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
  if (
    !dataDir ||
    resolve(dataDir) !== ownData ||
    resolve(dataDir) === resolve(state.live.dataDir)
  ) {
    problems.push(`the server serves data dir ${dataDir ?? "(unreadable)"}, not ${ownData}`);
  }
  if (!plugins) {
    problems.push("the instance's plugin list could not be read");
    return problems;
  }
  return [...problems, ...sourceProblems(dir, plugins, realpath)];
}

/** Why bb Monokai's source (installed, or the copy apply would install) is not physically inside the instance at `dir`. */
function sourceProblems(
  dir: string,
  plugins: Plugin[],
  realpath: (path: string) => string | null,
): string[] {
  const src = resolve(dir, "src");
  const source =
    plugins.find((plugin) => plugin.id === "monokai")?.rootDir ?? join(src, "plugins", "monokai");
  if (!resolve(source).startsWith(src + sep)) {
    return [`bb Monokai loads from ${source}, outside the instance's source copy ${src}`];
  }
  // Both the source root and the plugin beneath it must physically live in the instance.
  const physicalDir = realpath(dir);
  const physicalSrc = realpath(src);
  if (!physicalDir || !physicalSrc || !physicalSrc.startsWith(physicalDir + sep)) {
    return [
      `the instance's source copy ${src} is physically ${physicalSrc ?? "missing"}, outside ${physicalDir ?? dir}`,
    ];
  }
  const physical = realpath(source);
  if (!physical) return [`no source copy of bb Monokai at ${source}`];
  if (!physical.startsWith(physicalSrc + sep)) {
    return [
      `bb Monokai's source ${source} is physically ${physical}, outside the instance's source copy`,
    ];
  }
  return [];
}

/** The instance's bb CLI and current state, after checking that writes through it reach only that instance. */
function verifiedInstance(name: string) {
  const root = process.env.BB_TEST_INSTANCE_ROOT ?? join(homedir(), ".bb-test", "instances");
  const { dir, state: statePath } = dirs(name, root);
  const wrapper = join(dir, "bb");
  if (!existsSync(wrapper) || !existsSync(statePath)) {
    throw new Error(
      `no test instance ${name} under ${root}; run bun scripts/test-instance.ts up first`,
    );
  }
  const state = JSON.parse(readFileSync(statePath, "utf8")) as InstanceState & {
    owner: string | null;
    checkout: string;
    expiresAt: string | null;
  };
  if (name === SHARED)
    assertReservation(state, process.env.BB_THREAD_ID ?? "", process.cwd(), "sync");
  const unit = unitName(name, root);
  const launcher = launcherProblems(state, unit, unitActive(unit));
  if (launcher.length) {
    throw new Error(
      `refusing to change test instance ${name}:\n- ${launcher.join("\n- ")}\nfix: bun scripts/test-instance.ts up`,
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
  const plugins = readJson<{ plugins: Plugin[] }>(["plugin", "list", "--json"])?.plugins ?? null;
  const settings = readJson<{ dataDir?: string; appearance?: { themeId?: string } }>([
    "settings",
    "show",
    "--json",
  ]);
  const problems = instanceProblems({
    dir,
    state,
    wrapper: readFileSync(wrapper, "utf8"),
    dataDir: settings?.dataDir ?? null,
    plugins,
    realpath: (path) => (existsSync(path) ? realpathSync(path) : null),
  });
  if (problems.length) {
    throw new Error(
      `refusing to change test instance ${name}:\n- ${problems.join("\n- ")}\nfix: bun scripts/test-instance.ts up`,
    );
  }
  return {
    dir,
    testBb,
    readJson,
    monokai: plugins!.find((plugin) => plugin.id === "monokai"),
    themeId: settings?.appearance?.themeId,
  };
}

/**
 * Gives the test instance SF Pro. Checks the instance first, then runs
 * `install` for the host's fonts, then writes. Returns what it did.
 */
export function applyToInstance(name: string, install: () => string = installSfPro): string[] {
  const { dir, testBb, readJson, monokai, themeId } = verifiedInstance(name);
  const done = [install()];
  if (!monokai) {
    const source = join(dir, "src", "plugins", "monokai");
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
    const name = args.name ?? SHARED;
    if (name !== SHARED) throw new Error("use the shared BB test instance");
    const done = applyToInstance(name);
    if (done.length === 1) done.push(`test instance ${name} already uses ${TEST_UI_FONT}`);
    console.log(done.join("\n"));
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
