import { tmpdir } from "node:os";
import {
  experimental_hostToolchain as toolchain,
  experimental_spawnHostProcess as spawn,
} from "@get-bb/plugin-sdk/process";

const KEEP =
  /^(HOME|USER|LOGNAME|SHELL|PATH|LANG|TZ|TMPDIR|DBUS_SESSION_BUS_ADDRESS|(LC_|XDG_|AGY_|GEMINI_|GOOGLE_|MISE_|ASDF_|HTTPS?_PROXY|NO_PROXY).*)$/i;
/** These sign agy in as something other than the keyring's Google account, or are secrets it doesn't need. */
const OTHER_SIGN_IN = /ADC_AUTH|API_KEY|CREDENTIALS|VERTEX|TOKEN|SECRET|PASSWORD|PRIVATE_KEY/i;

/**
 * agy's environment: what it needs to find the keyring and its install. `SSH_*`
 * stays out, since agy then skips the system keyring. Auto-update stays off for
 * these short runs.
 */
export function agyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(([key]) => KEEP.test(key) && !OTHER_SIGN_IN.test(key));
  return { ...Object.fromEntries(kept), AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

export type AgyProcess = {
  /** The exit code once all output has arrived; null when agy didn't start or was stopped. */
  done: Promise<number | null>;
  /** Type `text` and close agy's input. */
  answer(text: string): void;
  /** Kill agy and whatever it started. Safe to repeat, and after it exited. */
  stop(): void;
};

export const agyBinary = () => toolchain.resolve("agy");

/**
 * One short `agy` run on this machine's keyring sign-in. agy leads its own
 * process group, which ends with it, so a wrapper's child can't outlive it.
 */
export function runAgy(
  binary: string,
  args: string[],
  options: {
    onOutput(stream: "stdout" | "stderr", chunk: string): void;
    /** Whether agy asks for something. */
    interactive?: boolean;
  },
): AgyProcess {
  const child = spawn(binary, args, {
    env: agyEnv(process.env),
    cwd: tmpdir(),
    stdio: [options.interactive ? "pipe" : "ignore", "pipe", "pipe"],
    detached: true,
  });
  let killed = false;
  const kill = () => {
    process.off("exit", kill);
    if (killed || child.pid === undefined) return;
    killed = true;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Every process in the group has exited.
    }
  };
  process.once("exit", kill);
  child.on("exit", kill);
  child.stdout
    ?.setEncoding("utf8")
    .on("data", (chunk: string) => options.onOutput("stdout", chunk));
  child.stderr
    ?.setEncoding("utf8")
    .on("data", (chunk: string) => options.onOutput("stderr", chunk));
  // An agy that exits early breaks the pipe; its exit code tells.
  child.stdin?.on("error", () => undefined);
  return {
    done: new Promise((resolve) => {
      child.on("close", resolve);
      child.on("error", () => {
        kill();
        resolve(null);
      });
    }),
    answer: (text) => child.stdin?.end(text),
    stop() {
      kill();
      // A process that left the group may still hold these open.
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
  };
}
