import { resolve } from "node:path";

import {
  PluginCliError,
  cliCommand,
  defineCli,
  type PluginCliContext,
  type PluginCliRegistration,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";

import { BrowserCommandError, BrowserUnavailableError } from "./browser.ts";
import {
  WAIT_DEFAULT_MS,
  WAIT_MAX_MS,
  type AfterOptions,
  type Caller,
  type DeviceAction,
  type KeyName,
  type SauceCore,
  type Step,
  type Until,
} from "./core.ts";
import { DEVICE_KEYS, ORIENTATIONS, SauceError, type Orientation } from "./live.ts";

const HOLD_MAX_MS = 30_000;
const DRAG_MAX_MS = 5_000;
const BATCH_MAX_STEPS = 40;
const TYPE_MAX_CHARS = 500;
const FRAME_MAX = 1_000_000;

const json = { type: "boolean", description: "Print the result as JSON" } as const;
const frame = {
  type: "integer",
  min: 1,
  max: FRAME_MAX,
  description:
    "Frame id of the look the coordinates were read from; refuses with stale_frame when a newer look exists",
} as const;
const hold = {
  type: "duration",
  defaultUnit: "ms",
  min: 0,
  max: HOLD_MAX_MS,
  description: "Keep the finger down this long before lifting (max 30s)",
} as const;
const wait = {
  type: "string",
  description:
    "Afterwards, wait until the screen holds still (stable), differs from before (changed), or a new device-log line matches (log:<regex>)",
} as const;
const timeout = {
  type: "duration",
  defaultUnit: "ms",
  min: 0,
  max: WAIT_MAX_MS,
  description: "Longest wait (default 10s, max 60s); a timeout is reported, not an error",
} as const;
const look = {
  type: "boolean",
  description: "Capture the screen afterwards (after the wait, when both are given)",
} as const;
const fast = {
  type: "boolean",
  description:
    "Make that look a fast one: the page's picture of the device, smaller and several times quicker than a full look",
} as const;

const KEY_NAMES = [...Object.keys(DEVICE_KEYS), "back"] as KeyName[];

const DEVICE_ACTIONS: Record<string, DeviceAction> = {
  home: "home",
  rotate: "rotate",
  "restart-app": "restart_app",
};

function usage(message: string, hint?: string): PluginCliError {
  return new PluginCliError(message, { code: "invalid_value", ...(hint ? { hint } : {}) });
}

/** A screen coordinate: a fraction of the latest look, 0 at the left or top edge, 1 at the right or bottom. */
export function fraction(text: string, name: string): number {
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw usage(
      `${name} must be a fraction from 0 to 1, got "${text}"`,
      "Coordinates are fractions of the latest look: 0.5 0.5 is the centre of the screen.",
    );
  }
  return value;
}

/** A duration inside a batch step: `300`, `300ms`, or `2s`. A bare number is milliseconds. */
export function milliseconds(text: string, name: string, max: number): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(text);
  const value = match ? Number(match[1]) * (match[2] === "s" ? 1000 : 1) : Number.NaN;
  if (!Number.isFinite(value) || value > max) {
    throw usage(`${name} must be a duration up to ${max} ms such as 500ms or 2s, got "${text}"`);
  }
  return Math.round(value);
}

/** Whether `pattern` compiles as a case-insensitive regular expression. */
function compiles(pattern: string): boolean {
  try {
    return Boolean(new RegExp(pattern, "i"));
  } catch {
    return false;
  }
}

/** `stable`, `changed`, or `log:<regex>` (case-insensitive, matched against new device-log lines). */
function until(text: string | undefined): Until {
  if (text === "stable" || text === "changed") return text;
  if (text?.startsWith("log:") && text.length > 4) {
    const pattern = text.slice(4);
    if (!compiles(pattern))
      throw usage(`wait log: needs a valid regular expression, got "${pattern}"`);
    return { log: pattern };
  }
  throw usage(
    `wait takes stable, changed, or log:<regex>, got "${text ?? ""}"`,
    'For example: bb sauce wait "log:Exception|FATAL" --timeout 30s',
  );
}

function keyName(text: string | undefined): KeyName {
  const key = KEY_NAMES.find((name) => name === text);
  if (!key) throw usage(`key takes one of ${KEY_NAMES.join(", ")}, got "${text ?? ""}"`);
  return key;
}

/** Text for the device's focused field. Control characters would press keys Sauce reads as its own. */
function typedText(text: string): string {
  if (text === "") throw usage("type needs text", 'For example: bb sauce type "hello"');
  if (text.length > TYPE_MAX_CHARS)
    throw usage(`type takes at most ${TYPE_MAX_CHARS} characters, got ${text.length}`);
  if ([...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
    throw usage(
      "type takes printable text only",
      "Send Enter, Tab, or Backspace with `bb sauce key`.",
    );
  return text;
}

function deviceAction(text: string | undefined): DeviceAction {
  const action = DEVICE_ACTIONS[text ?? ""];
  if (!action) throw usage(`device takes home, rotate, or restart-app, got "${text ?? ""}"`);
  return action;
}

/** A batch step's words after the verb: bare values and `--name value` options. */
type StepArgs = {
  text: string;
  verb: string | undefined;
  bare: string[];
  flags: Map<string, string | true>;
};

function stepArgs(text: string): StepArgs {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const [verb, ...rest] = tokens;
  const bare: string[] = [];
  const flags = new Map<string, string | true>();
  for (let at = 0; at < rest.length; at += 1) {
    const token = rest[at] as string;
    if (!token.startsWith("--")) {
      bare.push(token);
      continue;
    }
    const name = token.slice(2);
    if (name === "if-changed" || name === "fast") flags.set(name, true);
    else flags.set(name, rest[(at += 1)] ?? "");
  }
  return { text, verb, bare, flags };
}

function allowStepOptions(args: StepArgs, ...names: string[]) {
  for (const name of args.flags.keys())
    if (!names.includes(name)) throw usage(`step "${args.text}": unknown option --${name}`);
}

function takeStepValues(args: StepArgs, count: number) {
  if (args.bare.length !== count)
    throw usage(`step "${args.text}": ${args.verb} takes ${count} value${count === 1 ? "" : "s"}`);
}

function stepDuration(args: StepArgs, name: string, max: number) {
  const value = args.flags.get(name);
  return typeof value === "string" ? milliseconds(value, `--${name}`, max) : undefined;
}

function stepFrame(args: StepArgs) {
  const value = args.flags.get("frame");
  if (value === undefined) return {};
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1 || id > FRAME_MAX)
    throw usage(`step "${args.text}": --frame takes a look's frame id, got "${String(value)}"`);
  return { frame: id };
}

function tapStep(args: StepArgs): Step {
  allowStepOptions(args, "hold", "frame");
  takeStepValues(args, 2);
  const holdMs = stepDuration(args, "hold", HOLD_MAX_MS);
  return {
    do: "tap",
    x: fraction(args.bare[0] as string, "x"),
    y: fraction(args.bare[1] as string, "y"),
    ...(holdMs === undefined ? {} : { holdMs }),
    ...stepFrame(args),
  };
}

function dragStep(args: StepArgs): Step {
  allowStepOptions(args, "hold", "duration", "frame");
  takeStepValues(args, 4);
  const holdMs = stepDuration(args, "hold", HOLD_MAX_MS);
  const durationMs = stepDuration(args, "duration", DRAG_MAX_MS);
  return {
    do: "drag",
    x: fraction(args.bare[0] as string, "x"),
    y: fraction(args.bare[1] as string, "y"),
    toX: fraction(args.bare[2] as string, "to-x"),
    toY: fraction(args.bare[3] as string, "to-y"),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(holdMs === undefined ? {} : { holdMs }),
    ...stepFrame(args),
  };
}

function waitStep(args: StepArgs): Step {
  allowStepOptions(args, "timeout");
  takeStepValues(args, 1);
  const timeoutMs = stepDuration(args, "timeout", WAIT_MAX_MS);
  return {
    do: "wait",
    until: until(args.bare[0]),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function lookStep(args: StepArgs): Step {
  allowStepOptions(args, "label", "if-changed", "fast");
  takeStepValues(args, 0);
  const label = args.flags.get("label");
  return {
    do: "look",
    ...(typeof label === "string" && label ? { label } : {}),
    ...(args.flags.has("if-changed") ? { ifChanged: true } : {}),
    ...(args.flags.has("fast") ? { fast: true } : {}),
  };
}

/**
 * One batch step from its text, in the same words as the standalone commands:
 * `tap .9 .1 --hold 2s`, `drag .5 .8 .5 .2 --duration 300`, `wait stable --timeout 5s`,
 * `look --label lobby --if-changed`, `key enter`, `device rotate`. A `type` step is
 * the exception: everything after the word is the text, spaces and dashes included.
 */
export function parseStep(text: string): Step {
  const typed = /^\s*type\s(.*)$/s.exec(text);
  if (typed) return { do: "type", text: typedText(typed[1] as string) };
  const args = stepArgs(text);
  switch (args.verb) {
    case "tap":
      return tapStep(args);
    case "drag":
      return dragStep(args);
    case "type":
      throw usage(`step "${text}": type needs text`);
    case "key":
      allowStepOptions(args);
      takeStepValues(args, 1);
      return { do: "key", key: keyName(args.bare[0]) };
    case "wait":
      return waitStep(args);
    case "look":
      return lookStep(args);
    case "device":
      allowStepOptions(args);
      takeStepValues(args, 1);
      return { do: "device", action: deviceAction(args.bare[0]) };
    default:
      throw usage(
        `step "${text}": unknown step "${args.verb ?? ""}"`,
        "A step is one of: tap, drag, type, key, wait, look, device.",
      );
  }
}

/** `--fast` alone asks for a look too: it names the kind of look. */
function afterOptions(options: {
  wait?: string;
  timeout?: number;
  look: boolean;
  fast: boolean;
}): AfterOptions {
  return {
    ...(options.wait ? { wait: until(options.wait) } : {}),
    ...(options.timeout === undefined ? {} : { timeoutMs: options.timeout }),
    ...(options.fast ? { look: "fast" as const } : options.look ? { look: "full" as const } : {}),
  };
}

function gestureOptions(options: Parameters<typeof afterOptions>[0] & { frame?: number }) {
  return {
    ...afterOptions(options),
    ...(options.frame === undefined ? {} : { frame: options.frame }),
  };
}

/** One list entry on its own line; objects print as JSON. */
function renderItem(item: unknown, indent: string): string {
  return `${indent}  - ${item !== null && typeof item === "object" ? JSON.stringify(item) : String(item)}`;
}

/** The lines for one `key: value` entry, nested values indented. */
function renderEntry(key: string, entry: unknown, indent: string): string[] {
  if (Array.isArray(entry))
    return [
      `${indent}${key}:${entry.length === 0 ? " []" : ""}`,
      ...entry.map((item) => renderItem(item, indent)),
    ];
  if (entry !== null && typeof entry === "object")
    return [`${indent}${key}:`, render(entry, `${indent}  `)];
  return [`${indent}${key}: ${String(entry)}`];
}

/** Readable `key: value` lines; nested values indent, list entries stay on one line each. */
export function render(value: unknown, indent = ""): string {
  if (value === null || typeof value !== "object") return `${indent}${String(value)}`;
  const lines: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    lines.push(...renderEntry(key, entry, indent));
  }
  return lines.join("\n");
}

function print(value: unknown, asJson: boolean, exitCode = 0): PluginCliResult {
  return { exitCode, stdout: asJson ? JSON.stringify(value) : render(value) };
}

/** Turns the core's errors into the CLI's coded failures; anything else is a bug and stays thrown. */
async function answer(asJson: boolean, work: () => Promise<unknown>): Promise<PluginCliResult> {
  try {
    return print(await work(), asJson);
  } catch (error) {
    if (error instanceof SauceError) {
      throw new PluginCliError(error.message, {
        code: error.code,
        ...(error.hint ? { hint: error.hint } : {}),
      });
    }
    if (error instanceof BrowserCommandError) {
      throw new PluginCliError(error.message, {
        code: "browser_failed",
        hint: "The Sauce page did not respond as expected. Run `bb sauce status`, then `bb sauce look` before repeating a touch: it may have landed.",
      });
    }
    if (error instanceof BrowserUnavailableError) {
      throw new PluginCliError(error.message, {
        code: "browser_unavailable",
        hint: "The bb server machine cannot run the Sauce browser. Report it; do not try another browser.",
      });
    }
    throw error;
  }
}

/**
 * The device lease belongs to a thread, so a caller outside one cannot hold it.
 * `bb` sends the thread id from BB_THREAD_ID, which every thread's shell carries.
 */
function caller(cli: PluginCliContext): Caller {
  if (!cli.threadId) {
    throw new PluginCliError("bb sauce runs for a bb thread, and this shell names none.", {
      code: "no_thread",
      hint: "Run it from a thread's shell, or set BB_THREAD_ID=<thread id> for the thread that should hold the device.",
    });
  }
  return {
    threadId: cli.threadId,
    ...(cli.projectId ? { projectId: cli.projectId } : {}),
    ...(cli.signal ? { signal: cli.signal } : {}),
  };
}

/** `--orientation` on `defaults`: an orientation, or `none` to clear the default. */
const NO_ORIENTATION = "none";

function orientation(text: string | undefined): Orientation | undefined {
  return ORIENTATIONS.find((known) => known === text);
}

export function sauceCli(core: SauceCore): PluginCliRegistration {
  return defineCli({
    name: "sauce",
    summary: "Drive a Sauce Labs real device: start, look, tap, drag, type, wait, batch, end",
    description:
      "One device for the whole machine, leased to the calling thread. Read the sauce-live skill before `bb sauce start`.\n" +
      "Coordinates are fractions (0 to 1) of the latest `look`, from its top-left corner.",
    commands: {
      status: cliCommand({
        summary: "Check the Sauce browser, its sign-in, and who holds the device; run this first",
        options: {
          "sign-in": {
            type: "boolean",
            description: "Click Authenticate with Google once when Sauce is signed out",
          },
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () =>
            // Reading the state needs no lease, so a shell outside a thread may ask.
            core.status(
              { threadId: cli.threadId ?? "", ...(cli.signal ? { signal: cli.signal } : {}) },
              { sign_in: input.options["sign-in"] },
            ),
          ),
      }),
      apps: cliCommand({
        summary: "List builds in Sauce app storage, newest first",
        positionals: [
          { name: "query", description: "Text to find older builds; omitted, the newest ~10" },
        ],
        options: { json },
        run: (input, cli) =>
          answer(input.options.json, () =>
            core.apps(
              caller(cli),
              input.positionals.query ? { query: input.positionals.query } : {},
            ),
          ),
      }),
      upload: cliCommand({
        summary:
          "Upload an .apk, .aab, .ipa, or .zip build to Sauce app storage (minutes for a large file)",
        description:
          "The file is read on the bb server machine, where the Sauce browser runs. Needs the device free or held by this thread with no session open.\n" +
          "Prints the build's label once Sauce lists it; pass text from the label as --app to `devices` and `start`.",
        positionals: [
          {
            name: "path",
            description: "Build file; a relative path is resolved from the current directory",
            required: true,
          },
        ],
        options: { json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const path = resolve(cli.cwd ?? "/", input.positionals.path);
            if (!/\.(apk|aab|ipa|zip)$/i.test(path))
              throw usage(
                `upload takes an .apk, .aab, .ipa, or .zip file, got "${input.positionals.path}"`,
              );
            return core.upload(caller(cli), { path });
          }),
      }),
      devices: cliCommand({
        summary: "List real devices that can run a build, with status, OS, and screen size",
        positionals: [
          {
            name: "query",
            description: 'Model text such as "Galaxy S23", "iPhone 15", or "iPad"',
            required: true,
          },
        ],
        options: {
          app: {
            type: "string",
            description:
              "Text from the label of the build you will start; omitted, the newest build",
          },
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () =>
            core.devices(caller(cli), {
              query: input.positionals.query,
              ...(input.options.app ? { app: input.options.app } : {}),
            }),
          ),
      }),
      start: cliCommand({
        summary: "Start a live session on one device and lease it to this thread (10 s to 3 min)",
        positionals: [
          {
            name: "device",
            description: 'Exact device name from `bb sauce devices`, e.g. "Samsung Galaxy S23"',
            required: true,
          },
        ],
        options: {
          os: {
            type: "string",
            description: 'OS prefix from `bb sauce devices`, e.g. "Android 16" or "iOS 18"',
          },
          app: {
            type: "string",
            description: "Text from a build label in `bb sauce apps`; omitted, the newest build",
          },
          orientation: {
            type: "enum",
            values: ORIENTATIONS,
            description:
              "How to hold the device; omitted, the project's default from `bb sauce defaults`, else portrait",
          },
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const held = orientation(input.options.orientation);
            return core.start(caller(cli), {
              device: input.positionals.device,
              ...(input.options.os ? { os: input.options.os } : {}),
              ...(input.options.app ? { app: input.options.app } : {}),
              ...(held ? { orientation: held } : {}),
            });
          }),
      }),
      defaults: cliCommand({
        summary: "Show or set what `bb sauce start` applies for a project",
        description:
          "Without options, shows the project's defaults. A default applies to every later `bb sauce start` from that project's threads.\n" +
          "Needs no device and no thread; outside a thread's shell, name the project with --project.",
        options: {
          orientation: {
            type: "enum",
            values: [...ORIENTATIONS, NO_ORIENTATION],
            description:
              "How `start` holds the device for this project: landscape for a landscape app, or none to clear the default",
          },
          project: {
            type: "string",
            description: "Project id from `bb project list`; omitted, the calling thread's project",
          },
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const projectId = input.options.project ?? cli.projectId;
            if (!projectId) {
              throw new PluginCliError("This shell names no project.", {
                code: "no_project",
                hint: "Run it from a thread's shell, or pass --project <id> from `bb project list`.",
              });
            }
            const asked = input.options.orientation;
            return core.defaults({
              projectId,
              ...(asked === undefined
                ? {}
                : { change: { orientation: orientation(asked) ?? null } }),
            });
          }),
      }),
      look: cliCommand({
        summary: "Capture the device screen as an upright PNG and set the frame touches refer to",
        aliases: ["screenshot"],
        options: {
          label: { type: "string", description: "Short tag added to the file name" },
          "if-changed": {
            type: "boolean",
            description:
              "Save nothing and keep the current frame when the screen matches the last look",
          },
          fast: {
            type: "boolean",
            description:
              "Save the page's picture of the device instead of Sauce's screenshot: smaller and several times quicker. Needs one full look first, and another after the screen turns",
          },
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () =>
            core.look(caller(cli), {
              ...(input.options.label ? { label: input.options.label } : {}),
              ifChanged: input.options["if-changed"],
              fast: input.options.fast,
            }),
          ),
      }),
      tap: cliCommand({
        summary: "Tap, or press and hold with --hold, at a point of the latest look",
        positionals: [
          {
            name: "x",
            description: "Fraction of the look's width, 0 left to 1 right",
            required: true,
          },
          {
            name: "y",
            description: "Fraction of the look's height, 0 top to 1 bottom",
            required: true,
          },
        ],
        options: { hold, frame, wait, timeout, look, fast, json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            // Check the arguments before the thread rule, so a typo reads as a typo.
            const point = {
              x: fraction(input.positionals.x, "x"),
              y: fraction(input.positionals.y, "y"),
              ...(input.options.hold === undefined ? {} : { holdMs: input.options.hold }),
            };
            return core.tap(caller(cli), point, gestureOptions(input.options));
          }),
      }),
      drag: cliCommand({
        summary: "Drag or swipe one finger between two points of the latest look",
        aliases: ["swipe"],
        positionals: [
          { name: "x", description: "Start, fraction of the look's width", required: true },
          { name: "y", description: "Start, fraction of the look's height", required: true },
          { name: "to-x", description: "End, fraction of the look's width", required: true },
          { name: "to-y", description: "End, fraction of the look's height", required: true },
        ],
        options: {
          duration: {
            type: "duration",
            defaultUnit: "ms",
            min: 0,
            max: DRAG_MAX_MS,
            description: "Travel time (default 300ms, max 5s)",
          },
          hold: {
            ...hold,
            description:
              "Keep the finger down at the end this long (max 30s); a joystick moves for as long as it is held",
          },
          frame,
          wait,
          timeout,
          look,
          fast,
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const path = {
              x: fraction(input.positionals.x, "x"),
              y: fraction(input.positionals.y, "y"),
              toX: fraction(input.positionals["to-x"], "to-x"),
              toY: fraction(input.positionals["to-y"], "to-y"),
              ...(input.options.duration === undefined
                ? {}
                : { durationMs: input.options.duration }),
              ...(input.options.hold === undefined ? {} : { holdMs: input.options.hold }),
            };
            return core.drag(caller(cli), path, gestureOptions(input.options));
          }),
      }),
      type: cliCommand({
        summary: "Type text into the field that has focus on the device",
        description:
          "Tap the field first so the device shows its keyboard. Text goes through Sauce's keyboard box, on Android and iOS.\n" +
          'Example: bb sauce type "hello world" --look. Put text that starts with a dash after `--`, and every option before it.',
        positionals: [
          {
            name: "text",
            description: `Printable text, up to ${TYPE_MAX_CHARS} characters; several words are joined with spaces`,
            variadic: true,
          },
        ],
        passthrough: true,
        options: { wait, timeout, look, fast, json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const text = typedText([...input.positionals.text, ...input.passthrough].join(" "));
            return core.type(caller(cli), { text }, afterOptions(input.options));
          }),
      }),
      key: cliCommand({
        summary: "Press one key on the device: enter, backspace, tab, escape, or Android's back",
        positionals: [
          {
            name: "key",
            description: `${KEY_NAMES.join(", ")}. back is Android's BACK button (through adb, a few seconds)`,
            required: true,
          },
        ],
        options: { wait, timeout, look, fast, json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const key = keyName(input.positionals.key);
            return core.key(caller(cli), { key }, afterOptions(input.options));
          }),
      }),
      wait: cliCommand({
        summary:
          "Wait until the screen holds still, changes, or the device log prints a matching line",
        positionals: [
          {
            name: "condition",
            description:
              "stable: two matching samples in a row; changed: differs from when the wait began; log:<regex>: a new line in the Device Log panel matches (the panel shows the tested app at WARN and above)",
            required: true,
          },
        ],
        options: { timeout, json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const condition = until(input.positionals.condition);
            return core.wait(caller(cli), {
              until: condition,
              timeoutMs: input.options.timeout ?? WAIT_DEFAULT_MS,
            });
          }),
      }),
      batch: cliCommand({
        summary: "Run several steps in one command, stopping at the first failure",
        description:
          'Each argument is one quoted step: "tap <x> <y> [--hold 2s] [--frame 4]", "drag <x> <y> <to-x> <to-y> [--duration 300ms] [--hold 2s] [--frame 4]",\n' +
          '"type <text>" (all that follows is the text), "key enter|backspace|tab|escape|back", "wait stable|changed|log:<regex> [--timeout 10s]" (no spaces in the regex; use \\s),\n' +
          '"look [--label name] [--if-changed] [--fast]", "device home|rotate|restart-app".\n' +
          'Example: bb sauce batch "tap 0.93 0.07" "wait stable" "look"\n' +
          "Nothing prints until the last step ends; the result and each look are also saved to thread storage.",
        positionals: [
          {
            name: "steps",
            description: `Quoted steps, run in order (max ${BATCH_MAX_STEPS})`,
            required: true,
            variadic: true,
          },
        ],
        options: {
          frame: {
            ...frame,
            description:
              "Frame id the steps' coordinates were read from; checked until a look step sets a new frame",
          },
          json,
        },
        async run(input, cli) {
          const texts = input.positionals.steps;
          if (texts.length > BATCH_MAX_STEPS)
            throw usage(`batch takes at most ${BATCH_MAX_STEPS} steps, got ${texts.length}`);
          // Parse every step before the first one runs, so a typo sends nothing to the device.
          const steps = texts.map(parseStep);
          const who = caller(cli);
          try {
            const result = await core.batch(
              who,
              steps,
              input.options.frame === undefined ? {} : { frame: input.options.frame },
            );
            return print(result, input.options.json, result.ok ? 0 : 1);
          } catch (error) {
            return answer(input.options.json, () => Promise.reject(error));
          }
        },
      }),
      device: cliCommand({
        summary: "Press Home, rotate the device, or relaunch the app under test",
        positionals: [
          {
            name: "action",
            description:
              "home, rotate (toggles portrait/landscape, never landscape-left/right; look before touching or rotating again), or restart-app",
            required: true,
          },
        ],
        options: { json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const action = deviceAction(input.positionals.action);
            return core.device(caller(cli), { action });
          }),
      }),
      shell: cliCommand({
        summary: "Run an adb shell command on an Android device (up to 20 s)",
        description:
          "Sauce allows a fixed list of commands such as am, dumpsys, getprop, input, grep; logcat, cat, tail and wm are refused.\n" +
          "A page_changed error saying the command was not sent means no keys reached the device; run it again.\n" +
          "Everything after `--` goes to the device, so put --json before it.",
        positionals: [
          {
            name: "command",
            description:
              "The command after `adb shell`, as one quoted argument or after `--` (its own flags would otherwise be read as bb sauce options)",
            variadic: true,
          },
        ],
        passthrough: true,
        options: { json },
        run: (input, cli) =>
          answer(input.options.json, () => {
            const command = [...input.positionals.command, ...input.passthrough].join(" ").trim();
            if (!command)
              throw usage(
                "shell needs a command",
                "For example: bb sauce shell -- getprop ro.product.model",
              );
            return core.shell(caller(cli), { command });
          }),
      }),
      log: cliCommand({
        summary: "Save the device log (last 50,000 lines, all apps) to thread storage",
        options: {
          grep: {
            type: "string",
            description: "Case-insensitive regex; also prints the last 100 matching lines",
          },
          new: {
            type: "boolean",
            description:
              "Read only the Device Log panel's live tail and print the lines since this thread's last --new: quick, saves no file, and sees what the panel shows (the tested app at WARN and above, its latest 200 lines)",
          },
          json,
        },
        run: (input, cli) =>
          answer(input.options.json, () =>
            core.log(caller(cli), {
              ...(input.options.grep ? { grep: input.options.grep } : {}),
              fresh: input.options.new,
            }),
          ),
      }),
      end: cliCommand({
        summary: "End this thread's session and release the device for other threads",
        options: { json },
        run: (input, cli) => answer(input.options.json, () => core.end(caller(cli))),
      }),
    },
  });
}
