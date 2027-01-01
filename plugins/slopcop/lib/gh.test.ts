import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { experimental_execHostFileCallback as execFile } from "@get-bb/plugin-sdk/process";
import { Effect, Result } from "effect";
import { createGhClient } from "./gh";
vi.mock("@get-bb/plugin-sdk/process", () => ({ experimental_execHostFileCallback: vi.fn() }));
let output = "";
beforeEach(() => {
  output = "";
  vi.mocked(execFile).mockImplementation(((
    file: string,
    args: string[],
    _options: unknown,
    done: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    expect(file).toBe("gh");
    expect(args).toContain("--paginate");
    expect(args).toContain("--jq");
    expect(args).not.toContain("--slurp");
    done(null, output, "");
  }) as never);
});

/** What one `gh` call does: print a login, or fail with this output. */
type Reply = { stdout: string } | { stderr: string; timedOut?: boolean };

/** Signs in with `api user` answering `asUser` and `slopcop-login` answering `asBot`. */
async function signIn(asUser: Reply, asBot: Reply): Promise<string | null | "unavailable"> {
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    args: string[],
    _options: unknown,
    done: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    const reply = args[0] === "slopcop-login" ? asBot : asUser;
    if ("stdout" in reply) return done(null, reply.stdout, "");
    const error = Object.assign(new Error(`Command failed: gh ${args.join(" ")}\n`), {
      code: reply.timedOut ? null : 1,
      killed: reply.timedOut === true,
    });
    done(error, "", reply.stderr);
  }) as never);
  const outcome = await Effect.runPromise(Effect.result(createGhClient("gh").authenticatedLogin()));
  return Result.isSuccess(outcome) ? outcome.success : "unavailable";
}

// Verbatim from gh 2.45 and the slopcop-gh wrapper.

describe("signing in", () => {
  it("reports GitHub out of reach when the bot wrapper cannot mint a token", async () => {
    const offline = { stderr: "slopcop-gh: fetch failed" };
    expect(await signIn(offline, offline)).toBe("unavailable");
  });

  it("takes the bot wrapper's login when GitHub has no user for an installation token", async () => {
    expect(
      await signIn(
        { stderr: "gh: Resource not accessible by integration (HTTP 403)" },
        { stdout: "slopcop[bot]\n" },
      ),
    ).toBe("slopcop[bot]");
  });
});
