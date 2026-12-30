import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { agyBinary, runAgy, type AgyProcess } from "./antigravity-cli.ts";

const URL_TIMEOUT_MS = 20_000;
const FINISH_TIMEOUT_MS = 60_000;
/** Sign-in pages stay usable this long before the waiting `agy login` is stopped. */
const SESSION_TTL_MS = 10 * 60_000;
/** Output comes in pieces: the link is complete once something follows it. */
const SIGN_IN_URL = /(https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"']+)[\s"']/;

type Session = {
  agy: AgyProcess;
  output: () => string;
  finishing: boolean;
  timer: ReturnType<typeof setTimeout>;
};

/** Errors here never repeat what agy printed, which can hold a code or an address. */
export type LoginRunner = {
  /** Start `agy login --no-browser`; resolves with its Google sign-in URL. */
  start(): Promise<{ loginId: string; url: string }>;
  /** Send the authorization code (or callback URL) and wait for agy to save the sign-in. */
  finish(loginId: string, code: string): Promise<void>;
  /** Stop a sign-in that waits for its code, or every one. */
  cancel(loginId?: string): void;
  dispose(): void;
};

export function createLoginRunner(options: { binary?: () => string | null } = {}): LoginRunner {
  const sessions = new Map<string, Session>();
  let disposed = false;

  function end(loginId: string): void {
    const session = sessions.get(loginId);
    if (!session) return;
    sessions.delete(loginId);
    clearTimeout(session.timer);
    session.agy.stop();
  }
  function cancel(loginId?: string): void {
    for (const [id, { finishing }] of sessions) {
      if (!finishing && (loginId === undefined || id === loginId)) end(id);
    }
  }

  return {
    async start() {
      const binary = (options.binary ?? agyBinary)();
      if (binary === null) throw new Error("agy is not installed on the bb server's machine");
      if (disposed) throw new Error("Kitchen Sink is restarting; try again");
      cancel();

      const loginId = randomUUID();
      let output = "";
      try {
        const url = await new Promise<string>((resolve, reject) => {
          const agy = runAgy(binary, ["login", "--no-browser"], {
            interactive: true,
            onOutput(_stream, chunk) {
              output = (output + chunk).slice(-16_384);
              const link = SIGN_IN_URL.exec(stripVTControlCharacters(output))?.[1];
              if (link !== undefined) resolve(link);
            },
          });
          const timer = setTimeout(
            () => reject(new Error("agy login printed no sign-in link")),
            URL_TIMEOUT_MS,
          );
          sessions.set(loginId, { agy, output: () => output, finishing: false, timer });
          void agy.done.then((code) =>
            reject(new Error(code === null ? "agy login stopped" : `agy login failed (${code})`)),
          );
        });
        const session = sessions.get(loginId);
        if (!session) throw new Error("agy login stopped");
        clearTimeout(session.timer);
        session.timer = setTimeout(() => end(loginId), SESSION_TTL_MS);
        return { loginId, url };
      } catch (error) {
        end(loginId);
        throw error;
      }
    },

    async finish(loginId, code) {
      const session = sessions.get(loginId);
      if (!session || session.finishing) throw new Error("This sign-in expired; start again");
      session.finishing = true;
      clearTimeout(session.timer);
      session.timer = setTimeout(() => session.agy.stop(), FINISH_TIMEOUT_MS);
      session.agy.answer(`${code.trim()}\n`);
      const exitCode = await session.agy.done;
      end(loginId);
      if (exitCode === 0) return;
      throw new Error(
        session.output().includes("invalid_grant")
          ? "Google didn't accept that code. Sign in again for a new one"
          : "Antigravity didn't finish signing in. Try again with a new link",
      );
    },

    cancel,

    dispose() {
      disposed = true;
      for (const loginId of sessions.keys()) end(loginId);
    },
  };
}
