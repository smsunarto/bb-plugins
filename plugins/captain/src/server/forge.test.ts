import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import type { z } from "zod";
import { createShipDataProvider, EMPTY_CHECKS, summarizeChecks } from "./forge.ts";

const REPO = "smsunarto/bb-plugins";

test("summarizes CI check runs and commit statuses and drops non-HTTPS URLs", () => {
  expect(summarizeChecks([], [])).toEqual(EMPTY_CHECKS);
  const run = (name: string, conclusion: string | null, html_url?: string) => ({
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    ...(html_url !== undefined && { html_url }),
  });
  const passed = summarizeChecks(
    [run("Lint", "success", "https://gh/1"), run("Test", "success", "http://insecure/2")],
    [{ context: "React Doctor", state: "success", target_url: "https://gh/3" }],
  );
  expect(passed).toMatchObject({ status: "passed", passed: 3, pending: 0, failed: 0, total: 3 });
  expect(passed.items[1]?.url).toBeNull();
  for (const [c, want] of [
    ["success", { status: "pending", passed: 1, pending: 1, failed: 0, total: 2 }],
    ["failure", { status: "failed", passed: 0, pending: 1, failed: 1, total: 2 }],
  ] as const)
    expect(summarizeChecks([run("Lint", c), run("Test", null)], [])).toMatchObject(want);
});

/** Runs `read` with a `gh` that logs its arguments and answers with `json`. */
async function withGh<T>(json: string, read: (calls: () => string[]) => Promise<T>): Promise<T> {
  const binDir = mkdtempSync(join(tmpdir(), "captain-gh-test-"));
  const log = join(binDir, "calls");
  const origPath = process.env["PATH"] ?? "";
  const gh = join(binDir, "gh");
  writeFileSync(log, "");
  writeFileSync(gh, `#!/bin/sh\necho "$*" >> '${log}'\nprintf '%s\\n' '${json}'\n`);
  chmodSync(gh, 0o755);
  try {
    process.env["PATH"] = `${binDir}${delimiter}${origPath}`;
    return await read(() => readFileSync(log, "utf8").split("\n").filter(Boolean));
  } finally {
    process.env["PATH"] = origPath;
    rmSync(binDir, { recursive: true, force: true });
  }
}

type RpcCall = { pluginId: string; method: string; input: unknown; outputSchema: z.ZodType };
/** The forge, and what it asked other plugins, each of which `answer` answers. */
function forgeWith(answer: (call: RpcCall) => unknown) {
  const calls: Pick<RpcCall, "pluginId" | "method" | "input">[] = [];
  const callRpc = async (call: RpcCall) => {
    const { pluginId, method, input } = call;
    calls.push({ pluginId, method, input });
    return call.outputSchema.parse(await answer(call));
  };
  const forge = createShipDataProvider({ sdk: { plugins: { callRpc } } } as never);
  return { forge, calls };
}
const noRpc = () => {
  throw new Error("no plugin call expected");
};
const soon = () => AbortSignal.timeout(5_000);

test("readRepoInfo validates gh JSON output and rejects missing or non-boolean isFork", async () => {
  const readWith = (extra = "") =>
    withGh(`{"nameWithOwner":"smsunarto/demo",${extra}"defaultBranchRef":{"name":"main"}}`, () =>
      forgeWith(noRpc).forge.readRepoInfo("smsunarto/demo", soon()),
    );
  for (const extra of ["", '"isFork":"false",']) await expect(readWith(extra)).rejects.toThrow();
  await expect(readWith('"isFork":false,')).resolves.toEqual({
    nameWithOwner: "smsunarto/demo",
    isFork: false,
    parent: null,
    defaultBranch: "main",
  });
});

describe("where a known pull request stands", () => {
  const HEAD = "c".repeat(40);
  const pr = { number: 7, headBranch: "scott/Fix", headOwner: "Contributor" };
  const policy = {
    state: "OPEN",
    isDraft: false,
    headRefOid: HEAD.toUpperCase(),
    baseRefName: "main",
    mergeStateStatus: "CLEAN",
    canMerge: true,
    methods: ["squash"],
  };
  const ghJson = JSON.stringify({
    number: 7,
    title: "From gh",
    url: `https://github.com/${REPO}/pull/7`,
    state: "OPEN",
    isDraft: true,
    baseRefName: "main",
    headRefOid: HEAD,
  });
  const readTip = (
    answer: (call: RpcCall) => unknown,
    known: Partial<typeof pr> = pr,
    json = ghJson,
  ) =>
    withGh(json, async (gh) => {
      const { forge, calls } = forgeWith(answer);
      const tip = await forge
        .readPullRequestTip(REPO, { number: 7, ...known }, soon())
        .catch((error: Error) => error.message);
      return { tip, calls, gh: gh() };
    });

  test.each([
    [{}, "open"],
    [{ isDraft: true }, "draft"],
    [{ state: "MERGED" }, "merged"],
    [{ state: "CLOSED", isDraft: true }, "closed"],
  ])("Source Control answers it: %j is %s", async (now, state) => {
    const { tip, calls, gh } = await readTip(() => ({ ok: true, policy: { ...policy, ...now } }));
    expect(tip).toEqual({ state, headSha: HEAD, baseBranch: "main" });
    expect(calls).toEqual([
      {
        pluginId: "source-control",
        method: "mergePolicy",
        input: { key: `gh:${REPO}:contributor:scott/Fix`, number: 7 },
      },
    ]);
    expect(gh).toEqual([]);
  });

  test.each([
    ["number", { number: 8, url: `https://github.com/${REPO}/pull/8` }],
    ["repository", { url: "https://github.com/smsunarto/other/pull/7" }],
    ["address, which is no pull request's", { url: "https://example.com/7" }],
  ])("gh's answer for another %s is none, at the same head and base", async (_, other) => {
    const json = JSON.stringify({ ...(JSON.parse(ghJson) as object), ...other });
    const { tip, gh } = await readTip(noRpc, {}, json);
    expect([tip, gh.length]).toEqual([null, 1]);
  });

  // A second answer from `gh` would hide that Source Control and GitHub disagree or are down.
  test("a failed read stays failed, without asking gh", async () => {
    const refused = await readTip(() => ({ ok: false, problem: { kind: "rate-limited" } }));
    expect(refused.tip).toContain("pull request #7: rate-limited");
    const broken = await readTip(() => {
      throw new Error("socket closed");
    });
    expect(broken.tip).toBe("socket closed");
    expect([...refused.gh, ...broken.gh]).toEqual([]);
  });
});
