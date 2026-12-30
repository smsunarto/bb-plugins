#!/usr/bin/env bun
/**
 * Render a page in WebKit at a phone's size and pixel ratio, print a measured
 * value, and save a screenshot. Headless Chrome computes a 0.5px border as 1px;
 * WebKit computes one device pixel, so sub-pixel borders, widths, and insets
 * differ between the two. This runs the page in WebKitGTK, which uses WebKit's
 * style and layout engine.
 *
 *   bun scripts/webkit-shot.ts <url> --out /tmp/wk.png
 *   bun scripts/webkit-shot.ts <url> --out /tmp/wk.png --device iphone-17-pro \
 *     --wait-for 'document.querySelector("[data-sidebar=inset]")' \
 *     --eval 'getComputedStyle(document.querySelector("header")).borderBottomWidth'
 *
 * `--wait-for` is an expression polled until truthy (15 s limit), `--eval` an
 * expression whose awaited value prints as JSON before the screenshot; use it to
 * click or scroll the page into the state to capture. The page loads with bb's
 * Dark appearance unless `--light` is passed.
 *
 * Limits: Linux only (needs `gjs`, `Xvfb`, and WebKitGTK's WebKit2 4.1
 * typelib); on macOS open the page in Safari. It is not iOS Safari: compositing
 * is off, so `backdrop-filter` and layer bugs do not show; one still image
 * cannot show flicker or motion; there are no safe-area insets and no touch
 * input, and `pointer: coarse` does not match. A defect it shows is real in
 * WebKit; a clean result is not proof for a phone.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEVICES } from "./phone-shot";

export type Args = {
  url: string;
  out: string;
  device: string;
  waitFor: string;
  evaluate: string;
  light: boolean;
  settleMs: number;
};

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

export function usage(): string {
  return [
    "usage: bun scripts/webkit-shot.ts <url> --out <png> [--device <name>]",
    "         [--wait-for <expression>] [--eval <expression>] [--settle <ms>] [--light]",
    `devices: ${Object.keys(DEVICES).join(", ")}`,
  ].join("\n");
}

const VALUE_FLAGS: Record<string, (args: Args, value: string) => void> = {
  "--out": (args, value) => void (args.out = value),
  "--device": (args, value) => void (args.device = value),
  "--wait-for": (args, value) => void (args.waitFor = value),
  "--eval": (args, value) => void (args.evaluate = value),
  "--settle": (args, value) => void (args.settleMs = Number(value)),
};

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    url: "",
    out: "",
    device: "iphone-17-pro",
    waitFor: 'document.readyState === "complete"',
    evaluate: "devicePixelRatio",
    light: false,
    settleMs: 1500,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const setValue = VALUE_FLAGS[flag];
    if (setValue) setValue(args, argv[++i] ?? "");
    else if (flag === "--light") args.light = true;
    else if (!flag.startsWith("--") && !args.url) args.url = flag;
    else throw new Error(`unknown argument ${flag}\n${usage()}`);
  }
  if (!args.url || !args.out) throw new Error(usage());
  if (!DEVICES[args.device]) throw new Error(`unknown device ${args.device}\n${usage()}`);
  const settleValid = Number.isFinite(args.settleMs) && args.settleMs >= 0;
  if (!settleValid) throw new Error("--settle takes milliseconds");
  return args;
}

/** An X display number no server is using. Auto-picked displays can replace a shared socket. */
export function freeDisplay(taken: (display: number) => boolean, from = 140, to = 240): number {
  for (let display = from; display < to; display++) if (!taken(display)) return display;
  throw new Error(`no free X display between :${from} and :${to}`);
}

/** The gjs program: load, wait, evaluate, snapshot. Arguments arrive as one JSON string. */
export const GJS_PROGRAM = String.raw`
imports.gi.versions.Gtk = "3.0";
imports.gi.versions.WebKit2 = "4.1";
const { Gtk, WebKit2, GLib } = imports.gi;
const job = JSON.parse(ARGV[0]);
Gtk.init(null);
Gtk.Settings.get_default().gtk_application_prefer_dark_theme = !job.light;

const content = new WebKit2.UserContentManager();
content.add_script(
  new WebKit2.UserScript(
    'try { localStorage.setItem("bb.theme", ' + JSON.stringify(job.light ? "light" : "dark") + "); } catch {}",
    WebKit2.UserContentInjectedFrames.TOP_FRAME,
    WebKit2.UserScriptInjectionTime.START,
    null,
    null,
  ),
);
// An ephemeral context keeps cookies, storage, caches and HSTS state in memory only.
const view = new WebKit2.WebView({
  web_context: WebKit2.WebContext.new_ephemeral(),
  user_content_manager: content,
});
view.get_settings().set_user_agent(job.userAgent);
view.set_size_request(job.width, job.height);
const win = new Gtk.OffscreenWindow();
win.add(view);
win.show_all();

function run(body, done) {
  view.call_async_javascript_function(body, -1, null, null, null, null, (_view, result) => {
    try {
      done(null, view.call_async_javascript_function_finish(result));
    } catch (error) {
      done(error, null);
    }
  });
}
function fail(message) {
  printerr(message);
  imports.system.exit(1);
}
function finish() {
  run("return JSON.stringify(await (async () => (" + job.evaluate + "))()) ?? 'undefined';", (error, value) => {
    if (error) fail("--eval failed: " + error.message);
    print(value.to_string());
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
      view.get_snapshot(WebKit2.SnapshotRegion.VISIBLE, WebKit2.SnapshotOptions.NONE, null, (_view, result) => {
        view.get_snapshot_finish(result).writeToPNG(job.out);
        Gtk.main_quit();
      });
      return false;
    });
  });
}
const deadline = GLib.get_monotonic_time() + job.timeoutMs * 1000;
function poll() {
  run("return Boolean(" + job.waitFor + ");", (error, value) => {
    if (!error && value.to_boolean()) {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, job.settleMs, () => (finish(), false));
    } else if (GLib.get_monotonic_time() > deadline) {
      fail("--wait-for never became truthy: " + job.waitFor + (error ? " (" + error.message + ")" : ""));
    } else {
      GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => (poll(), false));
    }
  });
}
let started = false;
view.connect("load-changed", (_view, event) => {
  if (event !== WebKit2.LoadEvent.FINISHED || started) return;
  started = true;
  poll();
});
view.connect("load-failed", (_view, _event, uri, error) => fail("load failed: " + uri + " " + error.message));
view.load_uri(job.url);
Gtk.main();
`;

/**
 * The environment gjs runs in. GTK, Mesa and gjs still write caches and data of
 * their own, so every XDG directory points into the capture's scratch directory,
 * which is removed afterwards.
 */
export function gjsEnv(
  base: NodeJS.ProcessEnv,
  scratch: string,
  display: number,
  dpr: number,
): NodeJS.ProcessEnv {
  return {
    ...base,
    XDG_CONFIG_HOME: join(scratch, "config"),
    XDG_DATA_HOME: join(scratch, "data"),
    XDG_CACHE_HOME: join(scratch, "cache"),
    XDG_STATE_HOME: join(scratch, "state"),
    DISPLAY: `:${display}`,
    GDK_BACKEND: "x11",
    GDK_SCALE: String(dpr),
    // Without a GPU in Xvfb, accelerated compositing only prints EGL warnings.
    WEBKIT_DISABLE_COMPOSITING_MODE: "1",
  };
}

function requireTools(): void {
  if (process.platform !== "linux") {
    throw new Error(
      "webkit-shot needs WebKitGTK and runs on Linux only; on macOS open the page in Safari",
    );
  }
  for (const tool of ["gjs", "Xvfb"]) {
    if (spawnSync("which", [tool]).status !== 0)
      throw new Error(`webkit-shot needs ${tool} on PATH`);
  }
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  requireTools();
  const device = DEVICES[args.device]!;
  const out = resolve(args.out);
  const scratch = mkdtempSync(join(tmpdir(), "webkit-shot-"));
  const program = join(scratch, "shot.js");
  writeFileSync(program, GJS_PROGRAM);
  const display = freeDisplay((n) => existsSync(`/tmp/.X11-unix/X${n}`));
  const xvfb = spawn("Xvfb", [`:${display}`, "-screen", "0", "1600x1200x24", "-nolisten", "tcp"], {
    stdio: "ignore",
    env: { ...process.env, XDG_CACHE_HOME: join(scratch, "cache") },
  });
  try {
    for (let i = 0; i < 50 && !existsSync(`/tmp/.X11-unix/X${display}`); i++) await sleep(100);
    const job = {
      url: args.url,
      out,
      width: device.viewport.width,
      height: device.viewport.height,
      waitFor: args.waitFor,
      evaluate: args.evaluate,
      light: args.light,
      settleMs: args.settleMs,
      timeoutMs: 15_000,
      userAgent: IPHONE_UA,
    };
    const run = spawnSync("gjs", [program, JSON.stringify(job)], {
      env: gjsEnv(process.env, scratch, display, device.viewport.dpr),
      encoding: "utf8",
      timeout: 60_000,
    });
    process.stdout.write(run.stdout ?? "");
    const errors = (run.stderr ?? "")
      .split("\n")
      .filter((line) => line && !/Gtk-WARNING|MESA|DRI3|libEGL/.test(line));
    if (run.status !== 0) {
      console.error(errors.join("\n") || `gjs exited ${run.status ?? run.signal}`);
      return 1;
    }
    console.log(
      `saved ${out} (${device.viewport.width}x${device.viewport.height} @${device.viewport.dpr}x)`,
    );
    return 0;
  } finally {
    xvfb.kill();
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: Error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
