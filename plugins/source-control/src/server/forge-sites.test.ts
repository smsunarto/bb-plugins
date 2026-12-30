import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import type { Placement } from "../core/change.ts";
import type { Exec } from "../forge/github.ts";
import {
  createForgeSites,
  NEGATIVE_PROBE_TTL_MS,
  RATE_LIMIT_COOLDOWN_MS,
  type HostForge,
} from "./forge-sites.ts";

const REPO = { owner: "smsunarto", name: "bb-plugins" };
const PLACEMENT: Placement = {
  hostId: "host-a",
  hostName: "studio-mac",
  path: "/Users/scott/bb-plugins",
  environmentId: "env-a",
};

const EMPTY_PR_RESPONSE = JSON.stringify({
  data: { repository: { pullRequests: { nodes: [] } } },
});

function authStatus(accounts: readonly string[]) {
  return {
    code: 0,
    stdout: accounts
      .map(
        (login, index) =>
          `github.com\n  ✓ Logged in to github.com account ${login} (keyring)\n  - Active account: ${index === 0}`,
      )
      .join("\n"),
    stderr: "",
  };
}

const NO_HOST_FORGE: HostForge = {
  accounts: async () => ({ ok: true, value: { accounts: [] } }),
  pullRequest: async () => ({ ok: false, error: { code: "failed", message: "unused" } }),
  setDraft: async () => ({ ok: false, error: { code: "failed", message: "unused" } }),
  close: async () => ({ ok: false, error: { code: "failed", message: "unused" } }),
  merge: async () => ({ ok: false, error: { code: "failed", message: "unused" } }),
  review: async () => ({ ok: false, error: { code: "failed", message: "unused" } }),
  submitReview: async () => ({ ok: false, error: { code: "failed", message: "unused" } }),
};

test("seen repo access survives transient rate-limit and timeout failures, fails over on rate-limit/unauth, and evicts on not-found", async () => {
  const accounts = ["acct-a", "acct-b"];
  const triedLogins: string[] = [];
  let mode: "ok-b" | "rate-limit-b" | "timeout-b" | "not-found-b" | "ok-a" = "ok-b";
  let clock = 1_000;

  const serverExec: Exec = async (args, options) => {
    if (args[0] === "auth" && args[1] === "status") return authStatus(accounts);
    if (args[0] === "auth" && args[1] === "token") {
      const login = args[args.indexOf("--user") + 1]!;
      return { code: 0, stdout: `tok-${login}\n`, stderr: "" };
    }
    const token = options?.env?.GH_TOKEN ?? "";
    const login = token.replace(/^tok-/, "") || accounts[0]!;
    triedLogins.push(login);
    if (login === "acct-a") {
      if (mode === "ok-a") return { code: 0, stdout: EMPTY_PR_RESPONSE, stderr: "" };
      return { code: 1, stdout: "", stderr: "Could not resolve to a Repository" };
    }
    if (mode === "rate-limit-b")
      return { code: 1, stdout: "", stderr: "API rate limit exceeded for user" };
    if (mode === "timeout-b") return { code: 1, stdout: "", stderr: "i/o timeout" };
    if (mode === "not-found-b")
      return { code: 1, stdout: "", stderr: "Could not resolve to a Repository" };
    return { code: 0, stdout: EMPTY_PR_RESPONSE, stderr: "" };
  };

  const sites = createForgeSites({
    serverExec,
    host: NO_HOST_FORGE,
    connected: () => Effect.succeed(true),
    now: () => clock,
  });
  const read = () =>
    Effect.runPromise(
      sites
        .pullRequestVia({ repo: REPO, headOwner: "smsunarto", branch: "feat/x" }, [PLACEMENT])
        .pipe(Effect.result),
    );

  // First read: acct-a cannot see repo, acct-b succeeds and is remembered in `seen`.
  expect((await read())._tag).toBe("Success");
  expect(triedLogins).toEqual(["acct-a", "acct-b"]);
  triedLogins.length = 0;

  // Rate limit on acct-b tries remaining account acct-a before returning rate-limited,
  // records cooldown for acct-b, and does NOT evict `seen`.
  mode = "rate-limit-b";
  const rl = await read();
  expect(rl._tag).toBe("Failure");
  if (rl._tag === "Failure") expect(rl.failure.problem.kind).toBe("rate-limited");
  expect(triedLogins).toEqual(["acct-b", "acct-a"]);
  triedLogins.length = 0;

  // During shared cooldown, acct-b is skipped without calling gh again.
  const duringCooldown = await read();
  expect(duringCooldown._tag).toBe("Failure");
  expect(triedLogins).toEqual(["acct-a"]);
  triedLogins.length = 0;

  // After cooldown expires, timeout on acct-b still goes straight to acct-b without evicting `seen`.
  clock += RATE_LIMIT_COOLDOWN_MS + 1;
  mode = "timeout-b";
  expect((await read())._tag).toBe("Failure");
  expect(triedLogins).toEqual(["acct-b"]);
  triedLogins.length = 0;

  // Recovery still goes straight to acct-b without trying acct-a.
  mode = "ok-b";
  expect((await read())._tag).toBe("Success");
  expect(triedLogins).toEqual(["acct-b"]);
  triedLogins.length = 0;

  // Permanent not-found on acct-b DOES evict `seen` and falls back to acct-a.
  mode = "not-found-b";
  expect((await read())._tag).toBe("Failure");
  expect(triedLogins).toEqual(["acct-b", "acct-a"]);
  triedLogins.length = 0;

  mode = "ok-a";
  expect((await read())._tag).toBe("Success");
  expect(triedLogins).toEqual(["acct-a"]);
});

test("failed or empty probes expire after NEGATIVE_PROBE_TTL_MS, coalesce concurrently, and retain prior accounts on transient failure", async () => {
  let clock = 1_000;
  let probeCount = 0;
  let serverState: "timeout" | "ok" | "transient-error" = "timeout";

  const serverExec: Exec = async (args) => {
    if (args[0] === "auth" && args[1] === "status") {
      probeCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (serverState === "timeout") return { code: 1, stdout: "", stderr: "", failure: "timeout" };
      if (serverState === "transient-error")
        return { code: 1, stdout: "", stderr: "", failure: "timeout" };
      return authStatus(["scott"]);
    }
    return { code: 0, stdout: EMPTY_PR_RESPONSE, stderr: "" };
  };

  const sites = createForgeSites({
    serverExec,
    host: NO_HOST_FORGE,
    connected: () => Effect.succeed(true),
    now: () => clock,
  });
  // Concurrent cold probes coalesce into a single `gh auth status` subprocess.
  const [a, b] = await Promise.all([
    Effect.runPromise(sites.knownAccounts([])),
    Effect.runPromise(sites.knownAccounts([])),
  ]);
  expect(a).toEqual([]);
  expect(b).toEqual([]);
  expect(probeCount).toBe(1);

  // After 15s (not 5 minutes!), failed probe expires and recovers.
  clock += NEGATIVE_PROBE_TTL_MS + 1;
  serverState = "ok";
  const recovered = await Effect.runPromise(sites.knownAccounts([]));
  expect(recovered.map((acct) => acct.login)).toEqual(["scott"]);
  expect(probeCount).toBe(2);

  // After 5m TTL expires, a transient probe failure retains last-known accounts briefly rather than poisoning to [].
  clock += 5 * 60_000 + 1;
  serverState = "transient-error";
  const retained = await Effect.runPromise(sites.knownAccounts([]));
  expect(retained.map((acct) => acct.login)).toEqual(["scott"]);
  expect(probeCount).toBe(3);
});

test("backgroundRead classifies failed probe + unseen repo as away (not gone) and timeout as away", async () => {
  const serverExec: Exec = async (args) => {
    if (args[0] === "auth" && args[1] === "status") return authStatus(["acct-a"]);
    return { code: 1, stdout: "", stderr: "Could not resolve to a Repository" };
  };
  const host: HostForge = {
    ...NO_HOST_FORGE,
    accounts: async () => ({ ok: false, error: { code: "failed", message: "gh timed out" } }),
  };
  const sites = createForgeSites({
    serverExec,
    host,
    connected: () => Effect.succeed(true),
    now: () => 1_000,
  });
  const outcome = await Effect.runPromise(
    sites.backgroundRead(
      null,
      REPO,
      { kind: "prHead", ref: { owner: "smsunarto", repo: "bb-plugins", number: 1 } },
      [PLACEMENT],
    ),
  );
  // Host failed probing, so unseen repo must be "away" rather than permanently ending a watch as "gone".
  expect(outcome).toMatchObject({ ok: false, reason: "away" });

  // Explicit login with a timed-out gh call is also classified as "away".
  const timeoutExec: Exec = async (args) => {
    if (args[0] === "auth" && args[1] === "status") return authStatus(["acct-a"]);
    return { code: 1, stdout: "", stderr: "", failure: "timeout" };
  };
  const timeoutSites = createForgeSites({
    serverExec: timeoutExec,
    host: NO_HOST_FORGE,
    connected: () => Effect.succeed(true),
    now: () => 1_000,
  });
  const timedOut = await Effect.runPromise(
    timeoutSites.backgroundRead(
      "acct-a",
      REPO,
      { kind: "prHead", ref: { owner: "smsunarto", repo: "bb-plugins", number: 1 } },
      [],
    ),
  );
  expect(timedOut).toMatchObject({ ok: false, reason: "away" });
});

test("firstThatSees fails over on unauthenticated to the next account", async () => {
  const serverExec: Exec = async (args, options) => {
    if (args[0] === "auth" && args[1] === "status") return authStatus(["acct-bad", "acct-good"]);
    if (args[0] === "auth" && args[1] === "token") {
      return { code: 0, stdout: "tok-good\n", stderr: "" };
    }
    if (!options?.env?.GH_TOKEN) {
      return { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
    }
    return { code: 0, stdout: EMPTY_PR_RESPONSE, stderr: "" };
  };
  const sites = createForgeSites({
    serverExec,
    host: NO_HOST_FORGE,
    connected: () => Effect.succeed(true),
    now: () => 1_000,
  });
  const res = await Effect.runPromise(
    sites
      .pullRequestVia({ repo: REPO, headOwner: "smsunarto", branch: "feat/x" }, [])
      .pipe(Effect.result),
  );
  expect(res._tag).toBe("Success");
  expect(sites.viewerOf(REPO)).toBe("acct-good");
});

test("backgroundRead formats no-site problems with describeProblem instead of raw kind", async () => {
  const serverExec: Exec = async () => ({
    code: 1,
    stdout: "",
    stderr: "You are not logged into any GitHub hosts.",
  });
  const sites = createForgeSites({
    serverExec,
    host: NO_HOST_FORGE,
    connected: () => Effect.succeed(true),
    now: () => 1_000,
  });
  const outcome = await Effect.runPromise(
    sites.backgroundRead(
      null,
      REPO,
      { kind: "prHead", ref: { owner: "octo", repo: "repo", number: 1 } },
      [PLACEMENT],
    ),
  );
  expect(outcome).toEqual({
    ok: false,
    reason: "away",
    message: `No signed-in GitHub CLI on the bb server or ${PLACEMENT.hostName}, so pull request state is unknown.`,
  });

  const serverOnly = await Effect.runPromise(
    sites.backgroundRead(
      null,
      REPO,
      { kind: "prHead", ref: { owner: "octo", repo: "repo", number: 1 } },
      [],
    ),
  );
  expect(serverOnly).toEqual({
    ok: false,
    reason: "away",
    message: "No signed-in GitHub CLI on the bb server, so pull request state is unknown.",
  });
});

test("a read given up on while the first sign-in check runs does not count as its answer", async () => {
  let answer: (status: ReturnType<typeof authStatus>) => void = () => {};
  const sites = createForgeSites({
    serverExec: () => new Promise((resolve) => (answer = resolve)),
    host: NO_HOST_FORGE,
    connected: () => Effect.succeed(true),
    now: () => 1_000,
  });
  const leaving = new AbortController();
  const read = Effect.runPromiseExit(
    sites.pullRequestVia({ repo: REPO, headOwner: "smsunarto", branch: "feat/x" }, []),
    { signal: leaving.signal },
  );
  leaving.abort();
  await read;
  expect(sites.accountsPending([])).toBe(true);
  answer(authStatus(["mira"]));
  await new Promise((resolve) => setTimeout(resolve));
  expect(sites.accountsPending([])).toBe(false);
  expect(sites.cachedAccounts([]).map((each) => each.login)).toEqual(["mira"]);
});
