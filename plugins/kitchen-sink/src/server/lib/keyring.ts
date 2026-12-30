import { tmpdir } from "node:os";
import {
  experimental_hostToolchain as toolchain,
  experimental_spawnHostProcess as spawn,
} from "@get-bb/plugin-sdk/process";

/**
 * The OS secret store, addressed by `service` and `account` attributes. Values
 * never leave as arguments. There is deliberately no delete: on Dev PC's
 * plaintext gnome-keyring, deleting one item emptied or removed its neighbours
 * (2026-12-18).
 */
export type Keyring = {
  read(service: string, account: string): Promise<string | null>;
  write(service: string, account: string, label: string, value: string): Promise<void>;
};

export class KeyringError extends Error {
  override name = "KeyringError";
}

/** A locked keyring can wait on an unlock prompt indefinitely. */
const TIMEOUT_MS = 5_000;
const WRITE_ATTEMPTS = 6;

/** go-keyring (which agy uses) stores the account under `username`. */
function attributes(service: string, account: string): string[] {
  return ["service", service, "username", account];
}

function secretTool(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env,
      cwd: tmpdir(),
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new KeyringError("The keyring did not answer; is it locked?"));
    }, TIMEOUT_MS);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < 1_048_576) stdout += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(new KeyringError("secret-tool failed to start"));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
    // A child that exits early breaks the pipe; its exit code tells.
    child.stdin?.on("error", () => undefined);
    if (stdin !== undefined) child.stdin?.end(stdin);
  });
}

/**
 * The Secret Service keyring through `secret-tool`, or null where it cannot be
 * reached without a prompt: off Linux, without a session bus, or without the tool.
 */
export function secretServiceKeyring(env: NodeJS.ProcessEnv = process.env): Keyring | null {
  if (process.platform !== "linux" || !env["DBUS_SESSION_BUS_ADDRESS"]?.trim()) return null;
  const binary = toolchain.resolve("secret-tool");
  if (binary === null) return null;
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "USER", "LOGNAME", "PATH", "LANG", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (env[key] !== undefined) childEnv[key] = env[key];
  }
  for (const [key, value] of Object.entries(env)) if (key.startsWith("XDG_")) childEnv[key] = value;

  return {
    async read(service, account) {
      const { code, stdout } = await secretTool(
        binary,
        ["lookup", ...attributes(service, account)],
        childEnv,
      );
      // secret-tool exits 1 when nothing matches.
      return code === 0 && stdout.length > 0 ? stdout : null;
    },
    /**
     * About one `secret-tool store` in ten saves an empty secret on gnome-keyring
     * (seen 2026-12-18), so every write is read back and retried.
     */
    async write(service, account, label, value) {
      for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
        const { code } = await secretTool(
          binary,
          ["store", "--label", label, ...attributes(service, account)],
          childEnv,
          value,
        );
        if (code !== 0) continue;
        const { stdout } = await secretTool(
          binary,
          ["lookup", ...attributes(service, account)],
          childEnv,
        );
        if (stdout === value) return;
      }
      throw new KeyringError("The keyring didn't keep the saved sign-in");
    },
  };
}
