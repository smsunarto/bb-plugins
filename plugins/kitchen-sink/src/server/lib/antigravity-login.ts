import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  experimental_hostToolchain as toolchain,
  experimental_spawnHostProcess as spawn,
} from "@get-bb/plugin-sdk/process";

const URL_TIMEOUT_MS = 20_000;
const FINISH_TIMEOUT_MS = 60_000;
/** Sign-in pages stay usable this long before the waiting `agy login` is stopped. */
const SESSION_TTL_MS = 10 * 60_000;
const SIGN_IN_URL = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"']+/;

/**
 * agy's environment: what it needs to find the keyring and its install, minus
 * `AGY_ADC_AUTH` (sign-in is for the Google AI plan) and `SSH_*` (agy then
 * skips the system keyring). Auto-update stays off for this short run.
 */
function agyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = new Set([
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "PATH",
    "LANG",
    "TZ",
    "TMPDIR",
    "DBUS_SESSION_BUS_ADDRESS",
  ]);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === "AGY_ADC_AUTH") continue;
    if (
      keep.has(key) ||
      /^(LC_|XDG_|AGY_|GEMINI_|GOOGLE_|MISE_|ASDF_|HTTPS?_PROXY|NO_PROXY)/i.test(key)
    ) {
      out[key] = value;
    }
  }
  return { ...out, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

type Child = ReturnType<typeof spawn>;
type Session = {
  child: Child;
  output: () => string;
  exited: Promise<number | null>;
  timer: ReturnType<typeof setTimeout>;
};

export type LoginRunner = {
  /** Start `agy login --no-browser`; resolves with its Google sign-in URL. */
  start(): Promise<{ loginId: string; url: string }>;
  /** Send the authorization code (or callback URL) and wait for agy to save the sign-in. */
  finish(loginId: string, code: string): Promise<void>;
  cancel(loginId: string): void;
  disposeAll(): void;
};

/** The last line agy printed, as a safe error message. */
function lastLine(text: string): string {
  const lines = text
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !SIGN_IN_URL.test(part));
  const message = (lines.at(-1) ?? "").replace(/^Error:\s*/i, "");
  return (message || "Antigravity sign-in failed").slice(0, 300);
}

export function createLoginRunner(options: { env?: NodeJS.ProcessEnv } = {}): LoginRunner {
  const sessions = new Map<string, Session>();

  function end(loginId: string): void {
    const session = sessions.get(loginId);
    if (!session) return;
    sessions.delete(loginId);
    clearTimeout(session.timer);
    session.child.kill("SIGTERM");
  }

  return {
    async start() {
      const binary = toolchain.resolve("agy");
      if (binary === null) throw new Error("agy is not installed on the bb server's machine");
      for (const loginId of sessions.keys()) end(loginId);

      const child = spawn(binary, ["login", "--no-browser"], {
        env: agyEnv(options.env ?? process.env),
        cwd: tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      const append = (chunk: string) => {
        output = (output + chunk).slice(-16_384);
      };
      child.stdout?.setEncoding("utf8").on("data", append);
      child.stderr?.setEncoding("utf8").on("data", append);
      const exited = new Promise<number | null>((resolve) => {
        child.on("close", (code) => resolve(code));
        child.on("error", () => resolve(null));
      });

      const url = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error("agy login printed no sign-in link"));
        }, URL_TIMEOUT_MS);
        const check = () => {
          const match = SIGN_IN_URL.exec(output);
          if (match) {
            clearTimeout(timer);
            resolve(match[0]);
          }
        };
        child.stdout?.on("data", check);
        child.stderr?.on("data", check);
        child.on("close", () => {
          clearTimeout(timer);
          reject(new Error(lastLine(output)));
        });
      });

      const loginId = randomUUID();
      sessions.set(loginId, {
        child,
        output: () => output,
        exited,
        timer: setTimeout(() => end(loginId), SESSION_TTL_MS),
      });
      return { loginId, url };
    },

    async finish(loginId, code) {
      const session = sessions.get(loginId);
      if (!session) throw new Error("This sign-in expired; start again");
      sessions.delete(loginId);
      clearTimeout(session.timer);
      session.child.stdin?.end(`${code.trim()}\n`);
      const timer = setTimeout(() => session.child.kill("SIGTERM"), FINISH_TIMEOUT_MS);
      const exitCode = await session.exited;
      clearTimeout(timer);
      if (exitCode !== 0) {
        const output = session.output();
        throw new Error(
          /invalid_grant/.test(output)
            ? "Google didn't accept that code. Sign in again for a new one"
            : lastLine(output),
        );
      }
    },

    cancel: end,

    disposeAll() {
      for (const loginId of sessions.keys()) end(loginId);
    },
  };
}
