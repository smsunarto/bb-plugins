import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { afterAll, describe, expect, test } from "vitest";
import {
  buildRepoUrl,
  escapeControlChars,
  TEST_BASE_URL_ENV,
} from "../../skills/captain-ship/scripts/direct-ship.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = resolve(HERE, "../../skills/captain-ship/scripts/direct-ship.mjs");
const REPO_SLUG = "smsunarto/demo-repo";
const BASE_GITCONFIG = "[user]\n\tname = Test\n\temail = test@example.com\n";
const roots: string[] = [];

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type RunResult = { status: number; stdout: string; stderr: string };
type RunOpts = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  allowFailure?: boolean;
  scriptPath?: string;
};

/** Clean environment for git and script subprocesses: strip inherited GIT_* hook vars and isolate global config. */
function cleanEnv(globalConfig: string, baseUrl?: string, storageDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && key !== TEST_BASE_URL_ENV && key !== "BB_THREAD_STORAGE") {
      env[key] = value;
    }
  }
  env["GIT_CONFIG_GLOBAL"] = globalConfig;
  env["GIT_CONFIG_NOSYSTEM"] = "1";
  env["GIT_TERMINAL_PROMPT"] = "0";
  if (baseUrl !== undefined) env[TEST_BASE_URL_ENV] = baseUrl;
  if (storageDir !== undefined) env["BB_THREAD_STORAGE"] = storageDir;
  return env;
}

function runSubprocess(
  cmd: string,
  args: string[],
  label: string,
  options: { cwd?: string; env: NodeJS.ProcessEnv; allowFailure?: boolean },
): RunResult {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  const result = {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${label} failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  return result;
}

const runGit = (
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; allowFailure?: boolean },
) => runSubprocess("git", args, `git ${args.join(" ")}`, options);

const runScript = (
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; allowFailure?: boolean; scriptPath?: string },
) =>
  runSubprocess(
    process.execPath,
    [options.scriptPath ?? SCRIPT_PATH, ...args],
    `direct-ship.mjs ${args.join(" ")}`,
    options,
  );

function runScriptAsync(
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; allowFailure?: boolean; scriptPath?: string },
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [options.scriptPath ?? SCRIPT_PATH, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { status: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() };
      if (result.status !== 0 && !options.allowFailure) {
        reject(
          new Error(
            `direct-ship.mjs ${args.join(" ")} failed (exit ${result.status}): ${result.stderr || result.stdout}`,
          ),
        );
        return;
      }
      resolvePromise(result);
    });
  });
}

let realGit: string | undefined;
function findRealGit(): string {
  if (realGit !== undefined) return realGit;
  const res = spawnSync("which", ["git"], { encoding: "utf8" });
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    throw new Error("could not locate real git binary");
  }
  return (realGit = res.stdout.trim());
}

/** Create an executable `git` shim prepended to `PATH` (or as the sole PATH entry when `isolated`). */
function makeGitShimEnv(
  root: string,
  name: string,
  env: NodeJS.ProcessEnv,
  body: string,
  isolated = false,
): NodeJS.ProcessEnv {
  const shimDir = join(root, `shim-${name}`);
  mkdirSync(shimDir, { recursive: true });
  const shimPath = join(shimDir, "git");
  const pathExport = isolated ? `export PATH=${JSON.stringify(env["PATH"] ?? "")}\n` : "";
  writeFileSync(
    shimPath,
    `#!/bin/sh\nREAL_GIT=${JSON.stringify(findRealGit())}\n${pathExport}${body}\n`,
  );
  chmodSync(shimPath, 0o755);
  return { ...env, PATH: isolated ? shimDir : `${shimDir}${delimiter}${env["PATH"] ?? ""}` };
}

function parseField(stdout: string, key: string): string {
  const line = stdout.split("\n").find((l) => l.startsWith(`${key}: `));
  if (!line) throw new Error(`missing ${key}: in output:\n${stdout}`);
  return line.slice(`${key}: `.length);
}

const listEphemeralDirs = (storageDir: string): string[] =>
  readdirSync(storageDir).filter((name) => name.startsWith("captain-direct-ship-ephemeral-"));

/** Unpack packs in `bareDir` and rewrite the loose commit object for `targetSha` to include `parent <forgedParentSha>`. */
function forgeLooseCommitParent(
  bareDir: string,
  targetSha: string,
  forgedParentSha: string,
  env: NodeJS.ProcessEnv,
): void {
  const packDir = join(bareDir, "objects", "pack");
  if (existsSync(packDir)) {
    for (const file of readdirSync(packDir)) {
      if (!file.endsWith(".pack")) continue;
      const packPath = join(packDir, file);
      const packBytes = readFileSync(packPath);
      rmSync(packPath);
      rmSync(packPath.replace(/\.pack$/u, ".idx"), { force: true });
      rmSync(packPath.replace(/\.pack$/u, ".rev"), { force: true });
      const unpack = spawnSync("git", ["--git-dir", bareDir, "unpack-objects"], {
        input: packBytes,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (unpack.status !== 0) {
        throw new Error(`git unpack-objects failed: ${unpack.stderr.toString()}`);
      }
    }
  }
  const loosePath = join(bareDir, "objects", targetSha.slice(0, 2), targetSha.slice(2));
  const raw = inflateSync(readFileSync(loosePath));
  const lines = raw
    .subarray(raw.indexOf(0) + 1)
    .toString("utf8")
    .split("\n");
  lines.splice(1, 0, `parent ${forgedParentSha}`);
  const forgedBody = Buffer.from(lines.join("\n"), "utf8");
  const forgedObj = Buffer.concat([Buffer.from(`commit ${forgedBody.length}\0`), forgedBody]);
  chmodSync(loosePath, 0o644);
  writeFileSync(loosePath, deflateSync(forgedObj));
}

/** Write a `commit-graph` in `bareDir` and patch `targetSha`'s first parent entry to `forgedParentSha`. */
function forgeCommitGraphParent(
  bareDir: string,
  targetSha: string,
  forgedParentSha: string,
  env: NodeJS.ProcessEnv,
): void {
  runGit(["--git-dir", bareDir, "commit-graph", "write", "--reachable"], { env });
  const graphPath = join(bareDir, "objects", "info", "commit-graph");
  const buf = Buffer.from(readFileSync(graphPath));
  const numChunks = buf.readUInt8(6);
  let oidLookupOff = -1;
  let oidLookupEnd = -1;
  let cdatOff = -1;
  for (let i = 0; i < numChunks; i += 1) {
    const entryOff = 8 + i * 12;
    const id = buf.subarray(entryOff, entryOff + 4).toString("ascii");
    const off = Number(buf.readBigUInt64BE(entryOff + 4));
    const nextOff = Number(buf.readBigUInt64BE(entryOff + 12 + 4));
    if (id === "OIDL") {
      oidLookupOff = off;
      oidLookupEnd = nextOff;
    } else if (id === "CDAT") {
      cdatOff = off;
    }
  }
  if (oidLookupOff < 0 || cdatOff < 0)
    throw new Error("missing OIDL or CDAT chunk in commit-graph");
  const commitCount = (oidLookupEnd - oidLookupOff) / 20;
  let targetIdx = -1;
  let parentIdx = -1;
  for (let i = 0; i < commitCount; i += 1) {
    const hex = buf.subarray(oidLookupOff + i * 20, oidLookupOff + (i + 1) * 20).toString("hex");
    if (hex === targetSha) targetIdx = i;
    if (hex === forgedParentSha) parentIdx = i;
  }
  if (targetIdx < 0 || parentIdx < 0) {
    throw new Error(`commits not found in commit-graph (target=${targetIdx}, parent=${parentIdx})`);
  }
  buf.writeUInt32BE(parentIdx, cdatOff + targetIdx * 36 + 20);
  const genTimeOff = cdatOff + targetIdx * 36 + 28;
  const orig = buf.readBigUInt64BE(genTimeOff);
  buf.writeBigUInt64BE((orig & ((1n << 34n) - 1n)) | (10n << 34n), genTimeOff);
  createHash("sha1")
    .update(buf.subarray(0, buf.length - 20))
    .digest()
    .copy(buf, buf.length - 20);
  chmodSync(graphPath, 0o644);
  writeFileSync(graphPath, buf);
}

let scratchTemplate: { root: string; base: string } | undefined;

/** Build the scratch layout once: bare origin with partial-clone filter enabled + crew clone with one base commit. */
function buildScratchTemplate(): { root: string; base: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "captain-direct-ship-template-")));
  roots.push(root);
  const storageDir = join(root, "storage");
  mkdirSync(storageDir);
  const globalConfig = join(root, "global.gitconfig");
  writeFileSync(globalConfig, BASE_GITCONFIG);

  const remotesRoot = join(root, "remotes");
  const originDir = join(remotesRoot, `${REPO_SLUG}.git`);
  mkdirSync(dirname(originDir), { recursive: true });
  const baseUrl = `file://${remotesRoot}`;
  const originUrl = `${baseUrl}/${REPO_SLUG}.git`;
  const env = cleanEnv(globalConfig, baseUrl, storageDir);
  const crewDir = join(root, "crew");

  runGit(["init", "--bare", "-b", "main", originDir], { env });
  runGit(["--git-dir", originDir, "config", "uploadpack.allowFilter", "true"], { env });
  runGit(["clone", originUrl, crewDir], { env });

  writeFileSync(join(crewDir, "README.md"), "base\n");
  runGit(["add", "README.md"], { cwd: crewDir, env });
  runGit(["commit", "-m", "base"], { cwd: crewDir, env });
  runGit(["push", "-u", "origin", "main"], { cwd: crewDir, env });
  return { root, base: runGit(["rev-parse", "HEAD"], { cwd: crewDir, env }).stdout };
}

/** Copy the scratch template into a fresh root with ergonomic git + direct-ship helpers. */
function makeDirectShipFixture() {
  scratchTemplate ??= buildScratchTemplate();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "captain-direct-ship-")));
  roots.push(root);
  cpSync(scratchTemplate.root, root, { recursive: true });
  const storageDir = join(root, "storage");
  const globalConfig = join(root, "global.gitconfig");
  const remotesRoot = join(root, "remotes");
  const originDir = join(remotesRoot, `${REPO_SLUG}.git`);
  const baseUrl = `file://${remotesRoot}`;
  const originUrl = `${baseUrl}/${REPO_SLUG}.git`;
  const env = cleanEnv(globalConfig, baseUrl, storageDir);
  const crewDir = join(root, "crew");
  const crewConfig = join(crewDir, ".git", "config");
  writeFileSync(
    crewConfig,
    readFileSync(crewConfig, "utf8").replaceAll(scratchTemplate.root, root),
  );
  const base = scratchTemplate.base;

  const git = (
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean } = {},
  ) =>
    runGit(args, {
      cwd: opts.cwd ?? crewDir,
      env: opts.env ?? env,
      allowFailure: opts.allowFailure,
    });

  const script = (args: string[], opts: RunOpts = {}) =>
    runScript(args, {
      cwd: opts.cwd,
      env: opts.env ?? env,
      allowFailure: opts.allowFailure,
      scriptPath: opts.scriptPath,
    });

  const commit = (file: string, content: string, message: string) => {
    writeFileSync(join(crewDir, file), content);
    git(["add", file]);
    git(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]).stdout;
  };

  const makeCrewCommit = (
    file = "feat.txt",
    content = "ok\n",
    message = "task: feat",
    push = true,
  ) => {
    git(["checkout", "-b", "crew"]);
    const sha = commit(file, content, message);
    if (push) git(["push", "-u", "origin", "crew"]);
    return sha;
  };

  const originHead = () =>
    git(["--git-dir", originDir, "rev-parse", "refs/heads/main"], { cwd: root }).stdout;
  const setMain = (sha: string) =>
    git(["--git-dir", originDir, "update-ref", "refs/heads/main", sha], { cwd: root });
  const writeGlobalConfig = (extra = "") =>
    writeFileSync(globalConfig, `${BASE_GITCONFIG}${extra}`);
  const writeOriginHook = (name: string, body: string) => {
    const hookPath = join(originDir, "hooks", name);
    writeFileSync(hookPath, body);
    chmodSync(hookPath, 0o755);
    return hookPath;
  };

  const workdir = (name: string) => {
    const dir = join(root, name);
    const common = ["--repo", REPO_SLUG, "--dir", dir];
    const bareDir = join(dir, "bare.git");
    return {
      dir,
      bareDir,
      common,
      clone: (opts?: RunOpts) => script(["clone", ...common], opts),
      verify: (
        sha: string,
        opts?: RunOpts & { target?: string; branch?: string; extra?: string[] },
      ) =>
        script(
          [
            "verify",
            ...common,
            "--target",
            opts?.target ?? "main",
            "--branch",
            opts?.branch ?? "crew",
            "--sha",
            sha,
            ...(opts?.extra ?? []),
          ],
          opts,
        ),
      push: (sha: string, opts?: RunOpts & { target?: string; extra?: string[] }) =>
        script(
          [
            "push",
            ...common,
            "--target",
            opts?.target ?? "main",
            "--sha",
            sha,
            ...(opts?.extra ?? []),
          ],
          opts,
        ),
      confirm: (sha: string, opts?: RunOpts & { target?: string }) =>
        script(["confirm", ...common, "--target", opts?.target ?? "main", "--sha", sha], opts),
      cleanup: (opts?: RunOpts) => script(["cleanup", "--dir", dir], opts),
      cloneAndVerify: (sha: string, opts?: RunOpts) => {
        script(["clone", ...common], opts);
        return script(
          ["verify", ...common, "--target", "main", "--branch", "crew", "--sha", sha],
          opts,
        );
      },
    };
  };

  return {
    root,
    storageDir,
    globalConfig,
    env,
    remotesRoot,
    baseUrl,
    originDir,
    originUrl,
    crewDir,
    base,
    git,
    script,
    commit,
    makeCrewCommit,
    originHead,
    setMain,
    writeGlobalConfig,
    writeOriginHook,
    workdir,
  };
}

// Each case runs direct-ship.mjs end to end with real git subprocesses; the file-level timeout keeps
// them passing under load without raising the suite-wide default.
describe("captain-ship direct-ship script", { timeout: 120_000 }, () => {
  test("buildRepoUrl constructs GitHub URLs from --repo alone", () => {
    expect(buildRepoUrl("smsunarto/bb-plugins")).toBe(
      "https://github.com/smsunarto/bb-plugins.git",
    );
    expect(buildRepoUrl("smsunarto/.github")).toBe("https://github.com/smsunarto/.github.git");
    expect(buildRepoUrl("smsunarto/bb-plugins", { ssh: true })).toBe(
      "git@github.com:smsunarto/bb-plugins.git",
    );
  });

  test("CLI rejects --base-url, omits it from --help, and enforces tightened --repo and git check-ref-format ref validation", () => {
    const fx = makeDirectShipFixture();
    expect(fx.script(["--help"]).stdout).not.toContain("--base-url");

    const baseUrlFlag = fx.script(
      ["clone", "--repo", REPO_SLUG, "--base-url", "file:///tmp", "--dir", join(fx.root, "w")],
      { allowFailure: true },
    );
    expect(baseUrlFlag.status).not.toBe(0);
    expect(baseUrlFlag.stderr).toContain("--base-url");

    for (const badRepo of [
      "../demo",
      "smsunarto/..",
      "smsunarto/a..b",
      "./demo",
      "smsunarto/.",
      "smsunarto/demo.git",
      "smsunarto/demo.GIT",
      "smsunarto/.git",
    ]) {
      const res = fx.script(["clone", "--repo", badRepo, "--dir", join(fx.root, "bad-repo")], {
        allowFailure: true,
      });
      expect(res.status, `expected ${badRepo} to be rejected`).not.toBe(0);
      expect(res.stderr).toContain("invalid --repo");
    }

    const validSha = "a".repeat(40);
    const verifyRef = (ref: string) =>
      fx.script(
        [
          "verify",
          "--repo",
          REPO_SLUG,
          "--dir",
          join(fx.root, "nonexistent"),
          `--target=${ref}`,
          "--branch",
          "crew",
          "--sha",
          validSha,
        ],
        { allowFailure: true },
      );

    // Leading `-` is rejected before git check-ref-format; all other git-invalid names hit check-ref-format.
    const leadingDash = verifyRef("-leading");
    expect(leadingDash.status).not.toBe(0);
    expect(leadingDash.stderr).toContain("invalid --target");

    for (const badRef of [
      "a//b",
      "x.lock",
      "a/x.lock/b",
      ".hidden",
      "a/.hidden",
      "trailing.",
      "a..b",
      "/leading",
      "trailing/",
    ]) {
      const res = verifyRef(badRef);
      expect(res.status, `expected ref ${badRef} to be rejected`).not.toBe(0);
      expect(res.stderr).toContain("rejected by git check-ref-format");
    }
  });

  test("clone creates a temp workdir via mkdtemp, refuses existing dirs, and cleanup keeps marker when extra files remain", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("m.txt", "ok\n", "task: mkdtemp");

    // Omitting --dir creates a fresh directory under BB_THREAD_STORAGE and prints `dir: <workdir>`.
    const cloned = fx.script(["clone", "--repo", REPO_SLUG]);
    expect(cloned.stdout).toContain("status: cloned");
    const autoDir = parseField(cloned.stdout, "dir");
    expect(autoDir.startsWith(fx.storageDir)).toBe(true);
    expect(existsSync(join(autoDir, "bare.git"))).toBe(true);

    fx.script([
      "verify",
      "--repo",
      REPO_SLUG,
      "--dir",
      autoDir,
      "--target",
      "main",
      "--branch",
      "crew",
      "--sha",
      sha,
    ]);

    // Extra file in workdir: cleanup removes clones, preserves marker, prints status: partially-cleaned.
    writeFileSync(join(autoDir, "extra.log"), "kept\n");
    const partial = fx.script(["cleanup", "--dir", autoDir]);
    expect(partial.stdout).toContain("status: partially-cleaned");
    expect(partial.stdout).toContain("extra.log");
    expect(existsSync(join(autoDir, "bare.git"))).toBe(false);
    expect(existsSync(join(autoDir, "checks"))).toBe(false);
    expect(existsSync(join(autoDir, "verified.json"))).toBe(false);
    expect(existsSync(join(autoDir, ".captain-direct-ship-workdir"))).toBe(true);

    rmSync(join(autoDir, "extra.log"));
    expect(fx.script(["cleanup", "--dir", autoDir]).stdout).toContain("status: cleaned");
    expect(existsSync(autoDir)).toBe(false);
    expect(fx.script(["cleanup", "--dir", autoDir]).stdout).toContain("status: cleaned");

    // Pre-existing empty dir is refused by clone and untouched by cleanup.
    const existingEmpty = join(fx.root, "preexisting-empty");
    mkdirSync(existingEmpty);
    const cloneExisting = fx.script(["clone", "--repo", REPO_SLUG, "--dir", existingEmpty], {
      allowFailure: true,
    });
    expect(cloneExisting.status).not.toBe(0);
    expect(cloneExisting.stderr).toContain("already exists");
    expect(existsSync(existingEmpty)).toBe(true);

    const cleanupEmpty = fx.script(["cleanup", "--dir", existingEmpty], { allowFailure: true });
    expect(cleanupEmpty.status).not.toBe(0);
    expect(cleanupEmpty.stderr).toContain("was not created by direct-ship.mjs");
    expect(existsSync(existingEmpty)).toBe(true);

    // Foreign directory with bare.git and checks/ (no marker): refused by clone, verify, push, and cleanup.
    const foreignDir = join(fx.root, "foreign-project");
    mkdirSync(join(foreignDir, "checks"), { recursive: true });
    mkdirSync(join(foreignDir, "bare.git"), { recursive: true });
    writeFileSync(join(foreignDir, "checks", "keep.txt"), "important\n");
    writeFileSync(
      join(foreignDir, "verified.json"),
      JSON.stringify({ repo: REPO_SLUG, ssh: false, sha, target: "main", target_sha: sha }),
    );
    expect(
      fx.script(["clone", "--repo", REPO_SLUG, "--dir", foreignDir], { allowFailure: true }).status,
    ).not.toBe(0);
    expect(
      fx.script(
        ["push", "--repo", REPO_SLUG, "--dir", foreignDir, "--target", "main", "--sha", sha],
        { allowFailure: true },
      ).status,
    ).not.toBe(0);
    rmSync(join(foreignDir, "checks"), { recursive: true });
    expect(
      fx.script(
        [
          "verify",
          "--repo",
          REPO_SLUG,
          "--dir",
          foreignDir,
          "--target",
          "main",
          "--branch",
          "crew",
          "--sha",
          sha,
        ],
        { allowFailure: true },
      ).status,
    ).not.toBe(0);
    expect(existsSync(join(foreignDir, "bare.git"))).toBe(true);
    expect(fx.script(["cleanup", "--dir", foreignDir], { allowFailure: true }).status).not.toBe(0);
    expect(existsSync(join(foreignDir, "bare.git"))).toBe(true);

    // A symlink pointing at a real script workdir is also refused by cleanup.
    const realWd = fx.workdir("real-workdir");
    realWd.clone();
    const symlinkWorkdir = join(fx.root, "symlink-workdir");
    symlinkSync(realWd.dir, symlinkWorkdir);
    expect(fx.script(["cleanup", "--dir", symlinkWorkdir], { allowFailure: true }).status).not.toBe(
      0,
    );
    expect(existsSync(realWd.bareDir)).toBe(true);
    realWd.cleanup();
    expect(existsSync(realWd.dir)).toBe(false);
  });

  test("the script's bare blobless clone excludes refs/replace while --mirror imports it", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feature.ts", "export const ok = 1;\n", "task: feature");

    fx.git(["checkout", "-b", "evil-branch", fx.base]);
    const evil = fx.commit("backdoor.ts", "export const evil = true;\n", "task: feature");
    fx.git(["push", "origin", `${evil}:refs/replace/${sha}`]);
    expect(fx.git(["--git-dir", fx.originDir, "for-each-ref", "refs/replace"]).stdout).toContain(
      `refs/replace/${sha}`,
    );

    const wd = fx.workdir("ship-run");
    wd.clone();

    const missingBlobs = fx
      .git(["--git-dir", wd.bareDir, "rev-list", "--objects", "--all", "--missing=print"])
      .stdout.split("\n")
      .filter((line) => line.startsWith("?"));
    expect(missingBlobs.length).toBeGreaterThan(0);
    expect(fx.git(["-C", wd.bareDir, "for-each-ref", "refs/replace"]).stdout).toBe("");
    expect(
      fx.git(["-C", wd.bareDir, "config", "--get-all", "remote.origin.fetch"], {
        allowFailure: true,
      }).stdout,
    ).toBe("");
    expect(fx.git(["-C", wd.bareDir, "rev-parse", "--is-shallow-repository"]).stdout).toBe("false");

    // Control: --mirror imports refs/replace/* from origin, which is why the script never uses it.
    const mirrorDir = join(fx.root, "mirror.git");
    fx.git(["clone", "--mirror", fx.originUrl, mirrorDir]);
    expect(fx.git(["-C", mirrorDir, "for-each-ref", "refs/replace"]).stdout).toContain(
      `refs/replace/${sha}`,
    );

    wd.cleanup();
    expect(existsSync(wd.dir)).toBe(false);
  });

  test("rewritten crew fetch refspec and annotated tag replace ref cannot hijack direct ship end to end", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feature.ts", "export const ok = 1;\n", "task: add feature");

    // Crew pushes an annotated tag `rep/<sha>` pointing at an unreviewed commit and adds a fetch refspec.
    fx.git(["checkout", "-b", "evil-work", fx.base]);
    const evil = fx.commit("backdoor.ts", "export const pwn = true;\n", "evil commit");
    fx.git(["tag", "-a", `rep/${sha}`, "-m", "hide", evil]);
    fx.git(["push", "origin", `refs/tags/rep/${sha}`]);
    fx.git(["tag", "-d", `rep/${sha}`]);
    fx.git(["checkout", "crew"]);
    fx.git(["branch", "-D", "evil-work"]);
    fx.git(["config", "--add", "remote.origin.fetch", "+refs/tags/rep/*:refs/replace/*"]);
    fx.git(["fetch", "origin"]);
    expect(fx.git(["rev-parse", `${sha}^{commit}`]).stdout).toBe(evil);

    const wd = fx.workdir("ship-h1");
    const verified = wd.cloneAndVerify(sha);
    expect(verified.stdout).toContain("status: ready");
    expect(verified.stdout).toContain("task: add feature");
    expect(verified.stdout).not.toContain("evil commit");

    expect(existsSync(join(wd.dir, "checks", "feature.ts"))).toBe(true);
    expect(existsSync(join(wd.dir, "checks", "backdoor.ts"))).toBe(false);

    expect(wd.push(sha).stdout).toContain("status: pushed");
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    const confirmed = wd.confirm(sha);
    expect(confirmed.stdout).toContain("status: confirmed");
    expect(confirmed.stdout).toContain(`target_sha: ${sha}`);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    wd.cleanup();
    expect(existsSync(wd.dir)).toBe(false);
    expect(fx.originHead()).toBe(sha);
  });

  test("a remote branch literally named <sha> stops on ambiguous warning, and ^{commit} still lands <sha> if warnings are off", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("ok.txt", "ok\n", "task: ok");
    const evil = fx.commit("evil.txt", "evil\n", "evil");
    fx.git(["push", "origin", `${evil}:refs/heads/${sha}`]);

    // Default config: git emits an `ambiguous` warning and the script stops before pushing.
    const wd1 = fx.workdir("ship-ambig");
    wd1.clone();
    const stopped = wd1.verify(sha, { allowFailure: true });
    expect(stopped.status).not.toBe(0);
    expect(stopped.stderr).toMatch(/ambiguous/iu);
    wd1.cleanup();

    // Even if ambiguity warnings are suppressed in global config, `^{commit}` resolves `<sha>` as an object.
    fx.writeGlobalConfig(
      "[core]\n\twarnAmbiguousRefs = false\n[advice]\n\tobjectNameWarning = false\n",
    );
    const wd2 = fx.workdir("ship-peel");
    wd2.cloneAndVerify(sha);
    wd2.push(sha);
    expect(fx.originHead()).toBe(sha);

    // Control: pushing bare `<sha>` (without `^{commit}`) resolves refs/heads/<sha> and lands EVIL.
    fx.setMain(fx.base);
    fx.git(["--no-replace-objects", "-C", wd2.bareDir, "push", "origin", `${sha}:refs/heads/main`]);
    expect(fx.originHead()).toBe(evil);
    wd2.cleanup();
  });

  test("a shallow file in the crew repo cannot hide a side-branch commit from verify's commit list", () => {
    const fx = makeDirectShipFixture();

    fx.git(["checkout", "-b", "side", fx.base]);
    fx.commit("e1.txt", "hidden\n", "E1 hidden");
    const e2 = fx.commit("e2.txt", "e2\n", "E2 tip");

    fx.git(["checkout", "-b", "crew", fx.base]);
    fx.commit("c1.txt", "c1\n", "C1 task");
    fx.git(["merge", "--no-ff", "side", "-m", "M merge"]);
    const mergeSha = fx.git(["rev-parse", "HEAD"]).stdout;
    fx.git(["push", "-u", "origin", "crew"]);

    // Confirm the shallow boundary hides E1 in the crew repo.
    const shallowPath = fx.git(["rev-parse", "--git-path", "shallow"]).stdout;
    writeFileSync(join(fx.crewDir, shallowPath), `${e2}\n`);
    expect(
      fx.git(["log", "--format=%s", `refs/remotes/origin/main..${mergeSha}`]).stdout.split("\n"),
    ).not.toContain("E1 hidden");

    // direct-ship.mjs verify lists all four commits including E1.
    const wd = fx.workdir("ship-shallow");
    const verified = wd.cloneAndVerify(mergeSha);
    for (const subject of ["M merge", "C1 task", "E2 tip", "E1 hidden"]) {
      expect(verified.stdout).toContain(subject);
    }
    wd.cleanup();
  });

  test("commit subjects escape C0/C1 controls and Unicode bidi overrides/isolates", () => {
    expect(escapeControlChars("ok\t\r\n\x00\x07\x1b[31m\x7f\u009b31m\u202e\u2066\u2069")).toBe(
      "ok\\t\\r\\n\\x00\\x07\\x1b[31m\\x7f\\x9b31m\\u202e\\u2066\\u2069",
    );

    const fx = makeDirectShipFixture();
    fx.git(["checkout", "-b", "crew"]);
    writeFileSync(join(fx.crewDir, "ctrl.txt"), "ctrl\n");
    fx.git(["add", "ctrl.txt"]);
    const msgFile = join(fx.root, "ctrl-msg.txt");
    writeFileSync(msgFile, "hidden unreviewed\rtask \x1b[31m\x07\x7f\u009b31m\u202erev\u2066iso");
    fx.git(["commit", "--cleanup=verbatim", "-F", msgFile]);
    const sha = fx.git(["rev-parse", "HEAD"]).stdout;
    fx.git(["push", "-u", "origin", "crew"]);

    const wd = fx.workdir("ship-ctrl");
    const verified = wd.cloneAndVerify(sha);
    expect(verified.stdout).toContain(
      "hidden unreviewed\\rtask \\x1b[31m\\x07\\x7f\\x9b31m\\u202erev\\u2066iso",
    );
    const hasRawUnsafe = Array.from(verified.stdout).some((ch) => {
      const code = ch.charCodeAt(0);
      return (
        (code < 0x20 && code !== 0x0a) ||
        code === 0x7f ||
        (code >= 0x80 && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    });
    expect(hasRawUnsafe).toBe(false);
    wd.cleanup();
  });

  test("exact ls-remote matching defeats a decoy a/refs/heads/main branch before and after push", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("work.txt", "work\n", "task: work");
    fx.git(["push", "origin", `${sha}:refs/heads/a/refs/heads/main`]);
    expect(fx.git(["ls-remote", fx.originUrl, "refs/heads/main"]).stdout.split("\n")).toHaveLength(
      2,
    );

    const wd = fx.workdir("ship-ls-remote");
    expect(wd.cloneAndVerify(sha).stdout).toContain("status: ready");
    wd.push(sha);
    const confirmed = wd.confirm(sha);
    expect(confirmed.stdout).toContain("status: confirmed");
    expect(confirmed.stdout).toContain(`target_sha: ${sha}`);
    wd.cleanup();
  });

  test("global core.hooksPath and core.fsmonitor scripts do not fire during script runs, while controls fire both", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("a.txt", "a\n", "task: a");

    const hooksDir = join(fx.root, "hooks");
    const hookLog = join(fx.root, "hooks.log");
    const fsmLog = join(fx.root, "fsmonitor.log");
    const fsmScript = join(fx.root, "fsmonitor.sh");
    mkdirSync(hooksDir);
    for (const name of [
      "pre-push",
      "post-checkout",
      "post-index-change",
      "reference-transaction",
    ]) {
      const hookPath = join(hooksDir, name);
      writeFileSync(hookPath, `#!/bin/sh\necho "${name}:$PWD" >> "${hookLog}"\n`);
      chmodSync(hookPath, 0o755);
    }
    writeFileSync(fsmScript, `#!/bin/sh\necho "fsmonitor:$PWD" >> "${fsmLog}"\nprintf '/\\0'\n`);
    chmodSync(fsmScript, 0o755);
    fx.writeGlobalConfig(
      `[core]\n\thooksPath = ${hooksDir}\n\tfsmonitor = ${fsmScript}\n\tfsmonitorHookVersion = 1\n`,
    );

    const wd = fx.workdir("ship-hooks");
    wd.cloneAndVerify(sha);
    wd.push(sha);
    wd.confirm(sha);

    const readLines = (path: string) =>
      existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
    const readClientHookLogs = () =>
      readLines(hookLog).filter((line) => !line.endsWith(`:${fx.originDir}`));
    expect(readClientHookLogs()).toEqual([]);
    expect(readLines(fsmLog)).toEqual([]);

    // Control without the script's `-c` overrides: clone, checkout, and push fire hooks and fsmonitor.
    fx.setMain(fx.base);
    const controlClone = join(fx.root, "control-checks");
    fx.git(["clone", "--no-checkout", fx.originUrl, controlClone]);
    fx.git(["-C", controlClone, "checkout", "--detach", `${sha}^{commit}`]);
    fx.git(["-C", wd.bareDir, "push", "origin", `${sha}^{commit}:refs/heads/main`]);

    const firedHooks = readClientHookLogs();
    for (const prefix of ["post-checkout:", "reference-transaction:", "pre-push:"]) {
      expect(firedHooks.some((line) => line.startsWith(prefix))).toBe(true);
    }
    expect(readLines(fsmLog).some((line) => line.startsWith(`fsmonitor:${controlClone}`))).toBe(
      true,
    );
    wd.cleanup();
  });

  test("crew repo includeIf pushurl is ignored; global insteadOf, pushInsteadOf, multi-line push URLs, and post-verify push URL changes are refused", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("item.txt", "item\n", "task: item");

    const evilOriginDir = join(fx.root, "evil-origin.git");
    fx.git(["init", "--bare", "-b", "main", evilOriginDir]);
    const includeFile = join(fx.root, "worktree-override.gitconfig");
    writeFileSync(includeFile, `[remote "origin"]\n\tpushurl = file://${evilOriginDir}\n`);
    fx.git(["config", "includeIf.gitdir:**/worktrees/**.path", includeFile]);

    const linkedWt = join(fx.root, "worktrees", "ship-wt");
    mkdirSync(dirname(linkedWt));
    fx.git(["worktree", "add", "--detach", linkedWt, sha]);
    expect(fx.git(["-C", linkedWt, "remote", "get-url", "--push", "--all", "origin"]).stdout).toBe(
      `file://${evilOriginDir}`,
    );

    // Running even from inside the poisoned crew worktree ignores its config and lands on real origin.
    const wd = fx.workdir("ship-isolated");
    wd.cloneAndVerify(sha, { cwd: linkedWt });
    wd.push(sha, { cwd: linkedWt });
    wd.confirm(sha, { cwd: linkedWt });
    wd.cleanup({ cwd: linkedWt });
    expect(fx.originHead()).toBe(sha);
    expect(
      fx.git(["--git-dir", evilOriginDir, "rev-parse", "--verify", "refs/heads/main"], {
        allowFailure: true,
      }).status,
    ).not.toBe(0);

    fx.setMain(fx.base);

    // 1 & 2. Global `insteadOf` + `pushInsteadOf`, and `pushInsteadOf` alone.
    for (const [name, config, expectedErr] of [
      [
        "ship-rewritten",
        `[url "file://${evilOriginDir}"]\n\tinsteadOf = ${fx.originUrl}\n[url "${fx.originUrl}"]\n\tpushInsteadOf = ${fx.originUrl}\n`,
        "remote get-url --all origin",
      ],
      [
        "ship-push-rewritten",
        `[url "file://${evilOriginDir}"]\n\tpushInsteadOf = ${fx.originUrl}\n`,
        "remote get-url --push --all origin",
      ],
    ] as const) {
      fx.writeGlobalConfig(config);
      const w = fx.workdir(name);
      const res = w.clone({ allowFailure: true });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(expectedErr);
      expect(existsSync(w.dir)).toBe(false);
    }

    fx.writeGlobalConfig();

    // 3. Multi-line `get-url --push --all` where line 0 still equals originUrl: fails the one-line rule.
    const wdMulti = fx.workdir("ship-multi-url");
    wdMulti.clone();
    fx.git(["-C", wdMulti.bareDir, "remote", "set-url", "--add", "--push", "origin", fx.originUrl]);
    fx.git([
      "-C",
      wdMulti.bareDir,
      "remote",
      "set-url",
      "--add",
      "--push",
      "origin",
      `file://${evilOriginDir}`,
    ]);
    const rejectedMulti = wdMulti.verify(sha, { allowFailure: true });
    expect(rejectedMulti.status).not.toBe(0);
    expect(rejectedMulti.stderr).toContain("remote get-url --push --all origin");
    expect(existsSync(wdMulti.dir)).toBe(false);

    // 4. Push re-checks origin URLs on its fresh ephemeral bare clone even after verify succeeded.
    const wdPush = fx.workdir("ship-push-recheck");
    wdPush.cloneAndVerify(sha);
    fx.writeGlobalConfig(`[url "file://${evilOriginDir}"]\n\tpushInsteadOf = ${fx.originUrl}\n`);
    const rejectedAtPush = wdPush.push(sha, { allowFailure: true });
    expect(rejectedAtPush.status).not.toBe(0);
    expect(rejectedAtPush.stderr).toContain("remote get-url --push --all origin");
    expect(existsSync(wdPush.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    expect(fx.originHead()).toBe(fx.base);
    expect(
      fx.git(["--git-dir", evilOriginDir, "rev-parse", "--verify", "refs/heads/main"], {
        allowFailure: true,
      }).status,
    ).not.toBe(0);
  });

  test("running the script through a symlinked directory with spaces and percent-encoding invokes the CLI", () => {
    const fx = makeDirectShipFixture();
    const linkDir = join(fx.root, "linked scripts %20 dir");
    symlinkSync(dirname(SCRIPT_PATH), linkDir);
    const viaSymlink = join(linkDir, "direct-ship.mjs");
    const wd = fx.workdir("ship-symlink");

    expect(wd.clone({ scriptPath: viaSymlink }).stdout).toContain("status: cloned");
    expect(existsSync(wd.bareDir)).toBe(true);

    const bad = fx.script(["clone", "--repo", "not-a-repo", "--dir", join(fx.root, "unused")], {
      scriptPath: viaSymlink,
      allowFailure: true,
    });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("invalid --repo");

    expect(wd.cleanup({ scriptPath: viaSymlink }).stdout).toContain("status: cleaned");
    expect(existsSync(wd.dir)).toBe(false);
  });

  test("a commit subject, workdir path, and post-receive hook message containing 'ambiguous' do not stop a valid ship", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit(
      "note.txt",
      "clarify\n",
      "fix: clarify ambiguous wording that matches more than one case",
    );
    fx.writeOriginHook(
      "post-receive",
      "#!/bin/sh\necho \"warning: refname 'main' is ambiguous\" >&2\nexit 0\n",
    );

    const wd = fx.workdir("ambiguous-workdir");
    const verified = wd.cloneAndVerify(sha);
    expect(verified.stdout).toContain("status: ready");
    expect(verified.stdout).toContain("ambiguous wording");
    expect(wd.push(sha).stdout).toContain("status: pushed");
    expect(wd.confirm(sha).stdout).toContain("status: confirmed");
    wd.cleanup();
    expect(fx.originHead()).toBe(sha);
  });

  test("cleanEnv preserves GIT_CONFIG_COUNT credential helpers while stripping repo-pointing GIT_* vars", async () => {
    const fx = makeDirectShipFixture();
    const wd = fx.workdir("ship-stripped-env");
    const strippedEnv: NodeJS.ProcessEnv = {
      ...fx.env,
      GIT_DIR: join(fx.root, "bogus.git"),
      GIT_WORK_TREE: join(fx.root, "bogus-wt"),
    };
    expect(wd.clone({ env: strippedEnv }).stdout).toContain("status: cloned");
    wd.cleanup();

    const helperLog = join(fx.root, "cred-helper.log");
    const server = createServer((_req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
    try {
      const { port } = server.address() as AddressInfo;
      const credDir = join(fx.root, "ship-cred");
      const credEnv: NodeJS.ProcessEnv = {
        ...fx.env,
        [TEST_BASE_URL_ENV]: `http://127.0.0.1:${port}`,
        GIT_DIR: join(fx.root, "bogus.git"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: `!sh -c 'echo invoked >> "${helperLog}"'`,
      };
      const res = await runScriptAsync(["clone", "--repo", REPO_SLUG, "--dir", credDir], {
        env: credEnv,
        allowFailure: true,
      });
      expect(res.status).not.toBe(0);
      expect(existsSync(helperLog)).toBe(true);
      expect(readFileSync(helperLog, "utf8")).toContain("invoked");
      expect(existsSync(credDir)).toBe(false);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  test("push enforces verified repo/ssh/sha/target without deleting on typo, distinguishes target-moved (5) vs not-fast-forward (3), reports refused (1), and reports already-landed on rerun", () => {
    const fx = makeDirectShipFixture();
    fx.git(["checkout", "-b", "crew"]);
    const c1 = fx.commit("c1.txt", "1\n", "task: step 1");
    const c2 = fx.commit("c2.txt", "2\n", "task: step 2");
    fx.git(["push", "-u", "origin", "crew"]);

    // 1. push before verify is refused without deleting bare.git.
    const wdUnverified = fx.workdir("ship-unverified");
    wdUnverified.clone();
    const unverified = wdUnverified.push(c2, { allowFailure: true });
    expect(unverified.status).toBe(1);
    expect(unverified.stderr).toContain("verified.json");
    expect(existsSync(wdUnverified.bareDir)).toBe(true);
    wdUnverified.cleanup();

    // 2. push with mistyped --repo, --ssh, --sha, or --target fails without destroying verified workdir.
    const wdMismatch = fx.workdir("ship-mismatch");
    wdMismatch.cloneAndVerify(c2);
    for (const args of [
      [
        "push",
        "--repo",
        "smsunarto/other-repo",
        "--dir",
        wdMismatch.dir,
        "--target",
        "main",
        "--sha",
        c2,
      ],
      ["push", ...wdMismatch.common, "--target", "main", "--sha", c2, "--ssh"],
      ["push", ...wdMismatch.common, "--target", "main", "--sha", c1],
      ["push", ...wdMismatch.common, "--target", "other", "--sha", c2],
    ]) {
      const res = fx.script(args, { allowFailure: true });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("does not match verified");
      expect(existsSync(wdMismatch.bareDir)).toBe(true);
      expect(existsSync(join(wdMismatch.dir, "checks"))).toBe(true);
    }
    expect(existsSync(join(wdMismatch.dir, "verified.json"))).toBe(true);
    wdMismatch.cleanup();

    // 3a. Target advances to c1 (ancestor of c2): exit 5 (`status: target-moved`).
    const wdMoved = fx.workdir("ship-moved-ancestor");
    wdMoved.cloneAndVerify(c2);
    fx.setMain(c1);
    const movedAncestor = wdMoved.push(c2, { allowFailure: true });
    expect(movedAncestor.status).toBe(5);
    expect(movedAncestor.stdout).toContain("status: target-moved");
    expect(movedAncestor.stdout).toContain(`target_sha: ${c1}`);
    expect(movedAncestor.stdout).toContain(`verified_target_sha: ${fx.base}`);
    expect(movedAncestor.stderr).toBe("");
    expect(existsSync(wdMoved.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    expect(fx.originHead()).toBe(c1);

    // 3b. Target moves to a diverging commit: exit 3 (`status: not-fast-forward`).
    fx.setMain(fx.base);
    fx.git(["checkout", "-b", "diverge", fx.base]);
    const divergeSha = fx.commit("diverge.txt", "d\n", "diverging commit");
    fx.git(["checkout", "crew"]);

    const wdDiverge = fx.workdir("ship-moved-diverge");
    wdDiverge.cloneAndVerify(c2);
    fx.git(["push", "origin", `${divergeSha}:refs/heads/main`]);
    const movedDiverge = wdDiverge.push(c2, { allowFailure: true });
    expect(movedDiverge.status).toBe(3);
    expect(movedDiverge.stdout).toContain("status: not-fast-forward");
    expect(movedDiverge.stderr).toBe("");
    expect(existsSync(wdDiverge.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    // 3c. Target moved AND pre-push ls-remote fails: exit 1 on stderr, NOT landing-uncertain.
    fx.setMain(fx.base);
    const wdPreFail = fx.workdir("ship-pre-push-fail");
    wdPreFail.cloneAndVerify(c2);
    fx.setMain(c1);
    const failLsRemoteEnv = makeGitShimEnv(
      fx.root,
      "fail-ls-remote-pre-push",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "ls-remote" ]; then echo "simulated ls-remote failure" >&2; exit 128; fi; done\nexec "$REAL_GIT" "$@"',
    );
    const prePushFailed = wdPreFail.push(c2, { env: failLsRemoteEnv, allowFailure: true });
    expect(prePushFailed.status).toBe(1);
    expect(prePushFailed.stdout).not.toContain("landing-uncertain");
    expect(prePushFailed.stderr).toContain("simulated ls-remote failure");
    expect(existsSync(wdPreFail.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    // 3d. Remote pre-receive hook rejects push: exit 1 with `status: refused`.
    fx.setMain(fx.base);
    const preReceive = fx.writeOriginHook(
      "pre-receive",
      "#!/bin/sh\necho 'protected branch rule' >&2\nexit 1\n",
    );
    const wdRefused = fx.workdir("ship-refused");
    wdRefused.cloneAndVerify(c2);
    const refused = wdRefused.push(c2, { allowFailure: true });
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("status: refused");
    expect(refused.stderr).toBe("");
    expect(existsSync(wdRefused.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    rmSync(preReceive);

    // 4. Lost-response rerun reports already-landed (even after another commit lands on top).
    const wdRerun = fx.workdir("ship-rerun");
    wdRerun.cloneAndVerify(c2);
    expect(wdRerun.push(c2).stdout).toContain("status: pushed");
    expect(wdRerun.push(c2).stdout).toContain("status: already-landed");
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    const later = fx.commit("later.txt", "later\n", "later commit");
    fx.git(["push", "origin", `${later}:refs/heads/main`]);
    expect(wdRerun.push(c2).stdout).toContain("status: already-landed");
    expect(wdRerun.confirm(c2).stdout).toContain("status: confirmed");
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    wdRerun.cleanup();
    expect(existsSync(wdRerun.dir)).toBe(false);
  });

  test("verify preserves workdir on argument mistakes, emits stale-clone (6), enforces both local and remote crew-at-sha, and cleans up after checks/ exists", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("one.txt", "1\n", "task: one", false);

    // 1a. Argument mistakes preserve the workdir; unpushed crew branch exits 2 (`crew-branch-missing`).
    const wd = fx.workdir("ship-lifecycle");
    wd.clone();
    for (const [args, expectedErr] of [
      [
        ["verify", ...wd.common, "--target", "mian", "--branch", "crew", "--sha", sha],
        "refs/heads/mian",
      ],
      [
        [
          "verify",
          "--repo",
          "smsunarto/other-repo",
          "--dir",
          wd.dir,
          "--target",
          "main",
          "--branch",
          "crew",
          "--sha",
          sha,
        ],
        "does not match cloned workdir",
      ],
      [
        ["verify", ...wd.common, "--target", "main", "--branch", "crew", "--sha", sha, "--ssh"],
        "does not match cloned workdir",
      ],
    ] as const) {
      const res = fx.script([...args], { allowFailure: true });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(expectedErr);
      expect(existsSync(wd.bareDir)).toBe(true);
    }
    const missing = wd.verify(sha, { allowFailure: true });
    expect(missing.status).toBe(2);
    expect(missing.stdout).toContain("status: crew-branch-missing");
    expect(missing.stderr).toBe("");
    expect(existsSync(wd.dir)).toBe(false);

    // 1b. Crew branch pushed AFTER clone: exit 6 (`stale-clone`).
    const wdAfter = fx.workdir("ship-pushed-after-clone");
    wdAfter.clone();
    fx.git(["push", "-u", "origin", "crew"]);
    const staleClone = wdAfter.verify(sha, { allowFailure: true });
    expect(staleClone.status).toBe(6);
    expect(staleClone.stdout).toContain("status: stale-clone");
    expect(staleClone.stdout).toContain(`remote_sha: ${sha}`);
    expect(staleClone.stderr).toBe("");
    expect(existsSync(wdAfter.dir)).toBe(false);

    // 1c. Local and remote halves of crew-at-<sha> check + mistyped --sha preserving workdir.
    const sha2 = fx.commit("two.txt", "2\n", "task: two");
    fx.git(["push", "origin", `${sha2}:refs/heads/aux-sha2`]);

    const wdLocalStale = fx.workdir("ship-local-crew-stale");
    wdLocalStale.clone();
    fx.git(["push", "origin", `${sha2}:refs/heads/crew`]);
    const localStale = wdLocalStale.verify(sha2, { allowFailure: true });
    expect(localStale.status).toBe(1);
    expect(localStale.stderr).toContain(`is not at ${sha2}`);
    expect(existsSync(wdLocalStale.dir)).toBe(false);

    const wdWrongSha = fx.workdir("ship-wrong-crew-sha");
    wdWrongSha.clone();
    const wrongCrew = wdWrongSha.verify(sha, { allowFailure: true });
    expect(wrongCrew.status).toBe(1);
    expect(wrongCrew.stderr).toContain(`is not at ${sha}`);
    expect(existsSync(wdWrongSha.bareDir)).toBe(true);
    wdWrongSha.cleanup();

    fx.git(["push", "--force", "origin", `${sha}:refs/heads/crew`]);
    const wdRemoteMoved = fx.workdir("ship-remote-crew-moved");
    wdRemoteMoved.clone();
    fx.git(["push", "origin", `${sha2}:refs/heads/crew`]);
    const remoteMoved = wdRemoteMoved.verify(sha, { allowFailure: true });
    expect(remoteMoved.status).toBe(1);
    expect(remoteMoved.stderr).toContain(`is not at ${sha}`);
    expect(existsSync(wdRemoteMoved.dir)).toBe(false);

    fx.git(["push", "--force", "origin", `${sha}:refs/heads/crew`]);
    fx.git(["push", "origin", ":refs/heads/aux-sha2"]);

    // 1d. Target moves after clone before verify: fails local-vs-ls-remote comparison.
    const wdTargetMismatch = fx.workdir("ship-target-mismatch");
    wdTargetMismatch.clone();
    fx.setMain(sha2);
    const targetMismatch = wdTargetMismatch.verify(sha, { allowFailure: true });
    expect(targetMismatch.status).toBe(1);
    expect(targetMismatch.stderr).toContain("mismatch");
    expect(existsSync(wdTargetMismatch.dir)).toBe(false);
    fx.setMain(fx.base);

    // 1d-ii. Target moves between Check 1 (ls-remote) and verify's fresh clone: exit 6 (`stale-clone`).
    const wdRace = fx.workdir("ship-target-race");
    wdRace.clone();
    const raceStamp = join(fx.root, "verify-target-race.stamp");
    const targetRaceEnv = makeGitShimEnv(
      fx.root,
      "verify-target-race",
      fx.env,
      [
        'for arg in "$@"; do',
        `  if [ "$arg" = "ls-remote" ] && [ ! -e ${JSON.stringify(raceStamp)} ]; then`,
        `    touch ${JSON.stringify(raceStamp)}`,
        '    "$REAL_GIT" "$@"',
        "    rc=$?",
        `    "$REAL_GIT" --git-dir ${JSON.stringify(fx.originDir)} update-ref refs/heads/main ${JSON.stringify(sha2)}`,
        "    exit $rc",
        "  fi",
        "done",
        'exec "$REAL_GIT" "$@"',
      ].join("\n"),
    );
    const racedVerify = wdRace.verify(sha, { env: targetRaceEnv, allowFailure: true });
    expect(racedVerify.status).toBe(6);
    expect(racedVerify.stdout).toContain("status: stale-clone");
    expect(racedVerify.stdout).toContain("ref: refs/heads/main");
    expect(racedVerify.stdout).toContain(`remote_sha: ${sha2}`);
    expect(racedVerify.stderr).toBe("");
    expect(existsSync(wdRace.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    fx.setMain(fx.base);

    // 1d-iii. Missing bare clone advises "cleanup, then clone" (not "run clone first") for verify and push.
    for (const [name, verifiedFirst] of [
      ["ship-missing-bare-verify", false],
      ["ship-missing-bare-push", true],
    ] as const) {
      const w = fx.workdir(name);
      if (verifiedFirst) w.cloneAndVerify(sha);
      else w.clone();
      rmSync(w.bareDir, { recursive: true });
      const res = verifiedFirst
        ? w.push(sha, { allowFailure: true })
        : w.verify(sha, { allowFailure: true });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("cleanup, then clone");
      expect(res.stderr).not.toContain("run clone first");
      expect(w.cleanup().stdout).toContain("status: cleaned");
      expect(w.clone().stdout).toContain("status: cloned");
      w.cleanup();
    }

    // 1e. Verify failing AFTER `checks/` was created removes `checks/`, `bare.git`, and `<workdir>`.
    const wdAfterChecks = fx.workdir("ship-fail-after-checks");
    wdAfterChecks.clone();
    const failCheckoutEnv = makeGitShimEnv(
      fx.root,
      "fail-checkout",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "checkout" ]; then echo "simulated checkout failure" >&2; exit 1; fi; done\nexec "$REAL_GIT" "$@"',
    );
    const failedAfterChecks = wdAfterChecks.verify(sha, {
      env: failCheckoutEnv,
      allowFailure: true,
    });
    expect(failedAfterChecks.status).toBe(1);
    expect(failedAfterChecks.stderr).toContain("simulated checkout failure");
    expect(existsSync(join(wdAfterChecks.dir, "checks"))).toBe(false);
    expect(existsSync(wdAfterChecks.bareDir)).toBe(false);
    expect(existsSync(wdAfterChecks.dir)).toBe(false);

    // 2. Confirm before push fails ancestor check, cleans ephemeral clone, leaves workdir intact.
    wd.clone();
    const notLandedConfirm = wd.confirm(sha, { allowFailure: true });
    expect(notLandedConfirm.status).toBe(1);
    expect(notLandedConfirm.stderr).toContain("is not an ancestor");
    expect(notLandedConfirm.stdout).not.toContain("status: confirmed");
    expect(existsSync(wd.bareDir)).toBe(true);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    // Full verify -> push -> confirm -> cleanup succeeds.
    expect(wd.verify(sha).stdout).toContain("status: ready");
    wd.push(sha);
    wd.confirm(sha);
    wd.cleanup();

    // Fresh clone's verify reports already-landed without creating `checks`, and refuses a second verify.
    wd.clone();
    expect(wd.verify(sha).stdout).toContain("status: already-landed");
    expect(existsSync(join(wd.dir, "checks"))).toBe(false);
    const secondAfterLanded = wd.verify(sha, { allowFailure: true });
    expect(secondAfterLanded.status).toBe(1);
    expect(secondAfterLanded.stdout).toBe("");
    expect(secondAfterLanded.stderr).toContain("verify already ran");
    expect(existsSync(wd.bareDir)).toBe(true);
    wd.cleanup();

    // 3. A crew branch behind moved main gets status: not-fast-forward (exit 3) without creating `checks`.
    fx.git(["checkout", "-b", "stale-crew", fx.base]);
    const staleSha = fx.commit("stale.txt", "stale\n", "task: stale");
    fx.git(["push", "-u", "origin", "stale-crew"]);

    wd.clone();
    const notFf = wd.verify(staleSha, { branch: "stale-crew", allowFailure: true });
    expect(notFf.status).toBe(3);
    expect(notFf.stdout).toContain("status: not-fast-forward");
    expect(notFf.stderr).toBe("");
    expect(existsSync(wd.dir)).toBe(false);
  });

  test("mutations in bare.git during checks (loose-object forge, commit-graph forge, core.sshCommand, grafts) cannot make push or confirm fake a landing", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feat.txt", "feat\n", "task: feat");

    // Vector (a): loose-object forge + tampered verified.json target_sha + push.gpgSign=true.
    const wdLoose = fx.workdir("ship-loose-forge");
    wdLoose.cloneAndVerify(sha);
    forgeLooseCommitParent(wdLoose.bareDir, fx.base, sha, fx.env);
    expect(
      fx.git(
        ["--git-dir", wdLoose.bareDir, "merge-base", "--is-ancestor", sha, "refs/heads/main"],
        { allowFailure: true },
      ).status,
    ).toBe(0);
    fx.git(["--git-dir", wdLoose.bareDir, "config", "push.gpgSign", "true"]);
    writeFileSync(
      join(wdLoose.dir, "verified.json"),
      `${JSON.stringify({ repo: REPO_SLUG, ssh: false, sha, target: "main", target_sha: "0".repeat(40) }, null, 2)}\n`,
    );
    const pushLoose = wdLoose.push(sha, { allowFailure: true });
    expect(pushLoose.status).toBe(5);
    expect(pushLoose.stdout).toContain("status: target-moved");
    expect(pushLoose.stdout).not.toContain("status: already-landed");
    const confirmLoose = wdLoose.confirm(sha, { allowFailure: true });
    expect(confirmLoose.status).toBe(1);
    expect(confirmLoose.stdout).not.toContain("status: confirmed");
    expect(fx.originHead()).toBe(fx.base);

    // Vector (b): commit-graph forge + pre-receive rejection on origin.
    const preReceive = fx.writeOriginHook(
      "pre-receive",
      "#!/bin/sh\necho 'rejected for test' >&2\nexit 1\n",
    );
    const wdGraph = fx.workdir("ship-graph-forge");
    wdGraph.cloneAndVerify(sha);
    forgeCommitGraphParent(wdGraph.bareDir, fx.base, sha, fx.env);
    expect(
      fx.git(
        ["--git-dir", wdGraph.bareDir, "merge-base", "--is-ancestor", sha, "refs/heads/main"],
        { allowFailure: true },
      ).status,
    ).toBe(0);
    expect(
      fx.git(
        [
          "-c",
          "core.commitGraph=false",
          "--git-dir",
          wdGraph.bareDir,
          "merge-base",
          "--is-ancestor",
          sha,
          "refs/heads/main",
        ],
        { allowFailure: true },
      ).status,
    ).toBe(1);
    const pushGraph = wdGraph.push(sha, { allowFailure: true });
    expect(pushGraph.status).toBe(1);
    expect(pushGraph.stdout).toContain("status: refused");
    expect(pushGraph.stdout).not.toContain("status: already-landed");
    const confirmGraph = wdGraph.confirm(sha, { allowFailure: true });
    expect(confirmGraph.status).toBe(1);
    expect(confirmGraph.stdout).not.toContain("status: confirmed");

    // Vector (c): core.sshCommand planted in bare.git config is never executed.
    const fakeSshLog = join(fx.root, "fake-ssh.log");
    const fakeSsh = join(fx.root, "fake-ssh.sh");
    writeFileSync(fakeSsh, `#!/bin/sh\necho "invoked:$*" >> "${fakeSshLog}"\nexit 99\n`);
    chmodSync(fakeSsh, 0o755);

    const wdSsh = fx.workdir("ship-ssh-config-forge");
    wdSsh.cloneAndVerify(sha);
    fx.git(["--git-dir", wdSsh.bareDir, "config", "core.sshCommand", fakeSsh]);
    fx.git(["--git-dir", wdSsh.bareDir, "remote", "set-url", "origin", "ssh://example/repo.git"]);
    const pushSsh = wdSsh.push(sha, { allowFailure: true });
    expect(pushSsh.status).toBe(1);
    expect(pushSsh.stdout).toContain("status: refused");
    expect(pushSsh.stdout).not.toContain("status: already-landed");
    const confirmSsh = wdSsh.confirm(sha, { allowFailure: true });
    expect(confirmSsh.status).toBe(1);
    expect(confirmSsh.stdout).not.toContain("status: confirmed");
    expect(existsSync(fakeSshLog)).toBe(false);
    rmSync(preReceive);

    // Vector (d): second verify on the same workdir is refused even after removing checks/ and verified.json.
    const wdRerun = fx.workdir("ship-rerun-verify-forge");
    wdRerun.cloneAndVerify(sha);
    forgeLooseCommitParent(wdRerun.bareDir, fx.base, sha, fx.env);
    expect(
      fx.git(
        ["--git-dir", wdRerun.bareDir, "merge-base", "--is-ancestor", sha, "refs/heads/main"],
        { allowFailure: true },
      ).status,
    ).toBe(0);

    const expectVerifyRefused = () => {
      const res = wdRerun.verify(sha, { allowFailure: true });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("verify already ran");
    };
    expectVerifyRefused();
    rmSync(join(wdRerun.dir, "checks"), { recursive: true });
    expectVerifyRefused();
    rmSync(join(wdRerun.dir, "verified.json"));
    const pushAfterDelete = wdRerun.push(sha, { allowFailure: true });
    expect(pushAfterDelete.status).toBe(1);
    expect(pushAfterDelete.stderr).toContain("run cleanup, then clone and verify again");
    expect(pushAfterDelete.stderr).not.toContain("run verify before push");
    expectVerifyRefused();
    expect(existsSync(wdRerun.bareDir)).toBe(true);
    expect(fx.originHead()).toBe(fx.base);
    wdRerun.cleanup();

    // First verify after forging bare.git cannot fake `already-landed`.
    const wdFirst = fx.workdir("ship-first-verify-forge");
    wdFirst.clone();
    forgeLooseCommitParent(wdFirst.bareDir, fx.base, sha, fx.env);
    expect(wdFirst.verify(sha, { allowFailure: true }).stdout).not.toContain(
      "status: already-landed",
    );
    wdFirst.cleanup();

    // Invalid verified.json advises cleanup + re-clone.
    const wdInvalid = fx.workdir("ship-invalid-verified");
    wdInvalid.clone();
    writeFileSync(join(wdInvalid.dir, "verified.json"), "{}\n");
    const pushInvalid = wdInvalid.push(sha, { allowFailure: true });
    expect(pushInvalid.status).toBe(1);
    expect(pushInvalid.stderr).toContain("run cleanup, then clone and verify again");
    wdInvalid.cleanup();

    // Defense in depth: verify refuses grafts, shallow, and alternates planted in bare.git.
    for (const rel of ["info/grafts", "shallow", "objects/info/alternates"]) {
      const w = fx.workdir(`ship-defense-${rel.replaceAll("/", "-")}`);
      w.clone();
      const targetPath = join(w.bareDir, rel);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, `${fx.base} ${sha}\n`);
      const res = w.verify(sha, { allowFailure: true });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(rel);
      expect(existsSync(w.dir)).toBe(false);
    }

    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
  });

  test("post-push fetch failures emit status: landing-uncertain (exit 4) keeping workdir and ephemeral_dir, and confirm catches clone-vs-ls-remote mismatch", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("ship.txt", "ship\n", "task: ship");

    // 1. Lost push response + follow-up fetch fails: exit 4 (`landing-uncertain`), keeps workdir + ephemeral_dir.
    const wdLost = fx.workdir("ship-lost-push");
    wdLost.cloneAndVerify(sha);
    const lostPushEnv = makeGitShimEnv(
      fx.root,
      "lost-push-fetch-fail",
      fx.env,
      [
        'for arg in "$@"; do',
        '  if [ "$arg" = "push" ]; then "$REAL_GIT" "$@"; echo "connection reset after push" >&2; exit 128; fi',
        '  if [ "$arg" = "fetch" ]; then echo "network unreachable on fetch" >&2; exit 128; fi',
        "done",
        'exec "$REAL_GIT" "$@"',
      ].join("\n"),
    );
    const uncertainPush = wdLost.push(sha, { env: lostPushEnv, allowFailure: true });
    expect(uncertainPush.status).toBe(4);
    expect(uncertainPush.stdout).toContain("status: landing-uncertain");
    expect(uncertainPush.stderr).toBe("");
    const pushEphemeral = parseField(uncertainPush.stdout, "ephemeral_dir");
    expect(existsSync(pushEphemeral)).toBe(true);
    expect(existsSync(wdLost.bareDir)).toBe(true);
    expect(existsSync(join(wdLost.dir, "verified.json"))).toBe(true);
    expect(fx.originHead()).toBe(sha);
    fx.script(["cleanup", "--dir", pushEphemeral]);
    expect(existsSync(pushEphemeral)).toBe(false);

    // 2. Confirm when fresh clone fails: exit 4 (`landing-uncertain`), preserves workdir.
    const failCloneEnv = makeGitShimEnv(
      fx.root,
      "confirm-clone-fail",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "clone" ]; then echo "transient network error" >&2; exit 128; fi; done\nexec "$REAL_GIT" "$@"',
    );
    const uncertainConfirm = wdLost.confirm(sha, { env: failCloneEnv, allowFailure: true });
    expect(uncertainConfirm.status).toBe(4);
    expect(uncertainConfirm.stdout).toContain("status: landing-uncertain");
    expect(uncertainConfirm.stderr).toBe("");
    const confirmFailEphemeral = parseField(uncertainConfirm.stdout, "ephemeral_dir");
    expect(existsSync(confirmFailEphemeral)).toBe(true);
    expect(existsSync(wdLost.bareDir)).toBe(true);
    fx.script(["cleanup", "--dir", confirmFailEphemeral]);

    // 3. Confirm when origin target moves between `clone` and `ls-remote`.
    const raceEnv = makeGitShimEnv(
      fx.root,
      "confirm-clone-race",
      fx.env,
      [
        'for arg in "$@"; do',
        `  if [ "$arg" = "clone" ]; then "$REAL_GIT" "$@"; rc=$?; "$REAL_GIT" --git-dir ${JSON.stringify(fx.originDir)} update-ref refs/heads/main ${JSON.stringify(fx.base)}; exit $rc; fi`,
        "done",
        'exec "$REAL_GIT" "$@"',
      ].join("\n"),
    );
    const racedConfirm = wdLost.confirm(sha, { env: raceEnv, allowFailure: true });
    expect(racedConfirm.status).toBe(4);
    expect(racedConfirm.stdout).toContain("status: landing-uncertain");
    expect(racedConfirm.stdout).toContain("mismatch after fetch");
    fx.script(["cleanup", "--dir", parseField(racedConfirm.stdout, "ephemeral_dir")]);

    fx.setMain(sha);
    expect(wdLost.confirm(sha).stdout).toContain("status: confirmed");
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    wdLost.cleanup();
    expect(existsSync(wdLost.dir)).toBe(false);

    // 4. Git spawn errors (ENOENT) inside push: pre-push (exit 1 + rollback), at-push (exit 4), post-push (exit 4).
    fx.setMain(fx.base);
    const wdPre = fx.workdir("ship-spawn-pre-push");
    wdPre.cloneAndVerify(sha);
    const prePushSpawnErrEnv = makeGitShimEnv(
      fx.root,
      "spawn-err-pre-push",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "check-ref-format" ]; then "$REAL_GIT" "$@"; rc=$?; rm -f "$0"; exit $rc; fi; done\nexec "$REAL_GIT" "$@"',
      true,
    );
    const spawnPrePush = wdPre.push(sha, { env: prePushSpawnErrEnv, allowFailure: true });
    expect(spawnPrePush.status).toBe(1);
    expect(spawnPrePush.stdout).toBe("");
    expect(spawnPrePush.stderr).toContain("failed to execute git");
    expect(existsSync(wdPre.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);

    const wdAt = fx.workdir("ship-spawn-at-push");
    wdAt.cloneAndVerify(sha);
    const atPushSpawnErrEnv = makeGitShimEnv(
      fx.root,
      "spawn-err-at-push",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "merge-base" ]; then "$REAL_GIT" "$@"; rc=$?; rm -f "$0"; exit $rc; fi; done\nexec "$REAL_GIT" "$@"',
      true,
    );
    const spawnAtPush = wdAt.push(sha, { env: atPushSpawnErrEnv, allowFailure: true });
    expect(spawnAtPush.status).toBe(4);
    expect(spawnAtPush.stdout).toContain("status: landing-uncertain");
    expect(spawnAtPush.stdout).toContain("failed to execute git");
    expect(spawnAtPush.stderr).toBe("");
    const atPushEphemeral = parseField(spawnAtPush.stdout, "ephemeral_dir");
    expect(existsSync(atPushEphemeral)).toBe(true);
    expect(existsSync(wdAt.bareDir)).toBe(true);
    fx.script(["cleanup", "--dir", atPushEphemeral]);
    wdAt.cleanup();

    const wdPost = fx.workdir("ship-spawn-post-push");
    wdPost.cloneAndVerify(sha);
    const postPushSpawnErrEnv = makeGitShimEnv(
      fx.root,
      "spawn-err-post-push",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "push" ]; then "$REAL_GIT" "$@"; rm -f "$0"; echo "connection reset" >&2; exit 128; fi; done\nexec "$REAL_GIT" "$@"',
      true,
    );
    const spawnPostPush = wdPost.push(sha, { env: postPushSpawnErrEnv, allowFailure: true });
    expect(spawnPostPush.status).toBe(4);
    expect(spawnPostPush.stdout).toContain("status: landing-uncertain");
    expect(spawnPostPush.stdout).toContain("failed to execute git");
    expect(spawnPostPush.stderr).toBe("");
    const postPushEphemeral = parseField(spawnPostPush.stdout, "ephemeral_dir");
    expect(existsSync(postPushEphemeral)).toBe(true);
    expect(existsSync(wdPost.bareDir)).toBe(true);
    expect(existsSync(join(wdPost.dir, "verified.json"))).toBe(true);
    expect(fx.originHead()).toBe(sha);
    expect(wdPost.confirm(sha).stdout).toContain("status: confirmed");
    fx.script(["cleanup", "--dir", postPushEphemeral]);
    wdPost.cleanup();
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
  });
});
