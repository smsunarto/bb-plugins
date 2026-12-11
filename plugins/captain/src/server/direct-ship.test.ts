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
const MARKER_FILE = ".captain-direct-ship-workdir";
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

const runScript = (args: string[], options: RunOpts & { env: NodeJS.ProcessEnv }) =>
  runSubprocess(
    process.execPath,
    [options.scriptPath ?? SCRIPT_PATH, ...args],
    `direct-ship.mjs ${args.join(" ")}`,
    options,
  );

function runScriptAsync(
  args: string[],
  options: RunOpts & { env: NodeJS.ProcessEnv },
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
  if (res.error || res.status !== 0 || !res.stdout.trim())
    throw new Error("could not locate real git binary");
  return (realGit = res.stdout.trim());
}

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
      if (unpack.status !== 0)
        throw new Error(`git unpack-objects failed: ${unpack.stderr.toString()}`);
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
  chmodSync(loosePath, 0o644);
  writeFileSync(
    loosePath,
    deflateSync(Buffer.concat([Buffer.from(`commit ${forgedBody.length}\0`), forgedBody])),
  );
}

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
    } else if (id === "CDAT") cdatOff = off;
  }
  const commitCount = (oidLookupEnd - oidLookupOff) / 20;
  let targetIdx = -1;
  let parentIdx = -1;
  for (let i = 0; i < commitCount; i += 1) {
    const hex = buf.subarray(oidLookupOff + i * 20, oidLookupOff + (i + 1) * 20).toString("hex");
    if (hex === targetSha) targetIdx = i;
    if (hex === forgedParentSha) parentIdx = i;
  }
  buf.writeUInt32BE(parentIdx, cdatOff + targetIdx * 36 + 20);
  const genTimeOff = cdatOff + targetIdx * 36 + 28;
  buf.writeBigUInt64BE(
    (buf.readBigUInt64BE(genTimeOff) & ((1n << 34n) - 1n)) | (10n << 34n),
    genTimeOff,
  );
  createHash("sha1")
    .update(buf.subarray(0, buf.length - 20))
    .digest()
    .copy(buf, buf.length - 20);
  chmodSync(graphPath, 0o644);
  writeFileSync(graphPath, buf);
}

let scratchTemplate: { root: string; base: string } | undefined;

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
      prepare: (
        sha: string,
        opts?: RunOpts & { target?: string; branch?: string; extra?: string[] },
      ) =>
        script(
          [
            "prepare",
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
    };
  };

  return {
    root,
    storageDir,
    env,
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

  test("CLI rejects --base-url, omits it from --help, and enforces --repo and check-ref-format validation", () => {
    const fx = makeDirectShipFixture();
    const validSha = "a".repeat(40);
    expect(fx.script(["--help"]).stdout).not.toContain("--base-url");

    const baseUrlFlag = fx.script(
      [
        "prepare",
        "--repo",
        REPO_SLUG,
        "--base-url",
        "file:///tmp",
        "--target",
        "main",
        "--branch",
        "crew",
        "--sha",
        validSha,
      ],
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
      const res = fx.script(
        ["prepare", "--repo", badRepo, "--target", "main", "--branch", "crew", "--sha", validSha],
        { allowFailure: true },
      );
      expect(res.status, badRepo).not.toBe(0);
      expect(res.stderr).toContain("invalid --repo");
    }

    const runRef = (ref: string) =>
      fx.script(
        ["prepare", "--repo", REPO_SLUG, `--target=${ref}`, "--branch", "crew", "--sha", validSha],
        { allowFailure: true },
      );
    expect(runRef("-leading").stderr).toContain("invalid --target");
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
      const res = runRef(badRef);
      expect(res.status, badRef).not.toBe(0);
      expect(res.stderr).toContain("rejected by git check-ref-format");
    }
  });

  test("prepare creates temp workdir via mkdtemp, refuses existing/foreign dirs, and cleanup handles partial/symlink cases", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("m.txt", "ok\n", "task: mkdtemp");

    const prepared = fx.script([
      "prepare",
      "--repo",
      REPO_SLUG,
      "--target",
      "main",
      "--branch",
      "crew",
      "--sha",
      sha,
    ]);
    expect(prepared.stdout).toContain("status: ready");
    const autoDir = parseField(prepared.stdout, "dir");
    expect(autoDir.startsWith(fx.storageDir)).toBe(true);
    expect(existsSync(join(autoDir, "bare.git"))).toBe(true);
    expect(existsSync(join(autoDir, "checks"))).toBe(true);

    writeFileSync(join(autoDir, "extra.log"), "kept\n");
    const partial = fx.script(["cleanup", "--dir", autoDir]);
    expect(partial.stdout).toContain("status: partially-cleaned");
    expect(partial.stdout).toContain("extra.log");
    expect(existsSync(join(autoDir, "bare.git"))).toBe(false);
    expect(existsSync(join(autoDir, "checks"))).toBe(false);
    expect(existsSync(join(autoDir, MARKER_FILE))).toBe(true);

    rmSync(join(autoDir, "extra.log"));
    expect(fx.script(["cleanup", "--dir", autoDir]).stdout).toContain("status: cleaned");
    expect(existsSync(autoDir)).toBe(false);
    expect(fx.script(["cleanup", "--dir", autoDir]).stdout).toContain("status: cleaned");

    // Pre-existing and foreign directories are refused and left untouched.
    const existingEmpty = join(fx.root, "preexisting-empty");
    mkdirSync(existingEmpty);
    expect(
      fx.script(
        [
          "prepare",
          "--repo",
          REPO_SLUG,
          "--dir",
          existingEmpty,
          "--target",
          "main",
          "--branch",
          "crew",
          "--sha",
          sha,
        ],
        { allowFailure: true },
      ).stderr,
    ).toContain("already exists");
    expect(fx.script(["cleanup", "--dir", existingEmpty], { allowFailure: true }).stderr).toContain(
      "was not created by direct-ship.mjs",
    );
    expect(existsSync(existingEmpty)).toBe(true);

    const foreignDir = join(fx.root, "foreign-project");
    mkdirSync(join(foreignDir, "bare.git"), { recursive: true });
    expect(
      fx.script(
        ["push", "--repo", REPO_SLUG, "--dir", foreignDir, "--target", "main", "--sha", sha],
        { allowFailure: true },
      ).status,
    ).not.toBe(0);
    expect(fx.script(["cleanup", "--dir", foreignDir], { allowFailure: true }).status).not.toBe(0);
    expect(existsSync(join(foreignDir, "bare.git"))).toBe(true);

    // Symlink pointing at a real workdir is refused by cleanup.
    const realWd = fx.workdir("real-workdir");
    realWd.prepare(sha);
    const symlinkWorkdir = join(fx.root, "symlink-workdir");
    symlinkSync(realWd.dir, symlinkWorkdir);
    expect(fx.script(["cleanup", "--dir", symlinkWorkdir], { allowFailure: true }).status).not.toBe(
      0,
    );
    expect(existsSync(realWd.bareDir)).toBe(true);
    realWd.cleanup();
    expect(existsSync(realWd.dir)).toBe(false);
  });

  test("bare blobless clone excludes refs/replace, refspec/tag replace hijack fails, and shallow crew files cannot hide commits", () => {
    const fx = makeDirectShipFixture();
    fx.git(["checkout", "-b", "side", fx.base]);
    fx.commit("e1.txt", "hidden\n", "E1 hidden");
    const e2 = fx.commit("e2.txt", "e2\n", "E2 tip");

    fx.git(["checkout", "-b", "crew", fx.base]);
    fx.commit("feature.ts", "export const ok = 1;\n", "task: add feature");
    fx.git(["merge", "--no-ff", "side", "-m", "M merge"]);
    const sha = fx.git(["rev-parse", "HEAD"]).stdout;
    fx.git(["push", "-u", "origin", "crew"]);

    // Plant both refs/replace/<sha> and an annotated tag + crew fetch refspec + crew shallow file.
    fx.git(["checkout", "-b", "evil-work", fx.base]);
    const evil = fx.commit("backdoor.ts", "export const pwn = true;\n", "evil commit");
    fx.git(["push", "origin", `${evil}:refs/replace/${sha}`]);
    fx.git(["tag", "-a", `rep/${sha}`, "-m", "hide", evil]);
    fx.git(["push", "origin", `refs/tags/rep/${sha}`]);
    fx.git(["tag", "-d", `rep/${sha}`]);
    fx.git(["checkout", "crew"]);
    fx.git(["branch", "-D", "evil-work"]);
    fx.git(["config", "--add", "remote.origin.fetch", "+refs/tags/rep/*:refs/replace/*"]);
    fx.git(["fetch", "origin"]);
    expect(fx.git(["rev-parse", `${sha}^{commit}`]).stdout).toBe(evil);

    const shallowPath = fx.git(["rev-parse", "--git-path", "shallow"]).stdout;
    writeFileSync(join(fx.crewDir, shallowPath), `${e2}\n`);
    expect(fx.git(["log", "--format=%s", `refs/remotes/origin/main..${sha}`]).stdout).not.toContain(
      "E1 hidden",
    );

    const wd = fx.workdir("ship-h1");
    const prepared = wd.prepare(sha);
    expect(prepared.stdout).toContain("status: ready");
    for (const subject of ["M merge", "task: add feature", "E2 tip", "E1 hidden"]) {
      expect(prepared.stdout).toContain(subject);
    }
    expect(prepared.stdout).not.toContain("evil commit");

    // Verify bare clone is blobless, non-shallow, and excluded refs/replace.
    const missingBlobs = fx
      .git(["--git-dir", wd.bareDir, "rev-list", "--objects", "--all", "--missing=print"])
      .stdout.split("\n")
      .filter((l) => l.startsWith("?"));
    expect(missingBlobs.length).toBeGreaterThan(0);
    expect(fx.git(["-C", wd.bareDir, "for-each-ref", "refs/replace"]).stdout).toBe("");
    expect(fx.git(["-C", wd.bareDir, "rev-parse", "--is-shallow-repository"]).stdout).toBe("false");
    expect(existsSync(join(wd.dir, "checks", "feature.ts"))).toBe(true);
    expect(existsSync(join(wd.dir, "checks", "backdoor.ts"))).toBe(false);

    const pushed = wd.push(sha);
    expect(pushed.stdout).toContain("status: pushed");
    expect(pushed.stdout).toContain(`target_sha: ${sha}`);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    wd.cleanup();
    expect(existsSync(wd.dir)).toBe(false);
    expect(fx.originHead()).toBe(sha);
  });

  test("ambiguous refname <sha> stops on warning, ^{commit} lands <sha> when warnings off, and benign 'ambiguous' strings pass", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit(
      "ok.txt",
      "ok\n",
      "fix: clarify ambiguous wording that matches more than one case",
    );
    fx.writeOriginHook(
      "post-receive",
      "#!/bin/sh\necho \"warning: refname 'main' is ambiguous\" >&2\nexit 0\n",
    );

    const wdOk = fx.workdir("ambiguous-workdir");
    expect(wdOk.prepare(sha).stdout).toContain("ambiguous wording");
    expect(wdOk.push(sha).stdout).toContain("status: pushed");
    wdOk.cleanup();
    expect(fx.originHead()).toBe(sha);

    fx.setMain(fx.base);
    const evil = fx.commit("evil.txt", "evil\n", "evil");
    fx.git(["push", "origin", `${evil}:refs/heads/${sha}`]);

    const wd1 = fx.workdir("ship-ambig");
    const stopped = wd1.prepare(sha, { allowFailure: true });
    expect(stopped.status).not.toBe(0);
    expect(stopped.stderr).toMatch(/ambiguous/iu);
    expect(existsSync(wd1.dir)).toBe(false);

    fx.writeGlobalConfig(
      "[core]\n\twarnAmbiguousRefs = false\n[advice]\n\tobjectNameWarning = false\n",
    );
    const wd2 = fx.workdir("ship-peel");
    wd2.prepare(sha);
    wd2.push(sha);
    expect(fx.originHead()).toBe(sha);
    fx.setMain(fx.base);
    fx.git(["--no-replace-objects", "-C", wd2.bareDir, "push", "origin", `${sha}:refs/heads/main`]);
    expect(fx.originHead()).toBe(evil);
    wd2.cleanup();
  });

  test("commit subjects escape C0/C1 controls and Unicode bidi overrides/isolates, and exact ls-remote defeats decoy branches", () => {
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
    fx.git(["push", "origin", `${sha}:refs/heads/a/refs/heads/main`]);
    expect(fx.git(["ls-remote", fx.originUrl, "refs/heads/main"]).stdout.split("\n")).toHaveLength(
      2,
    );

    const wd = fx.workdir("ship-ctrl-ls");
    const prepared = wd.prepare(sha);
    expect(prepared.stdout).toContain(
      "hidden unreviewed\\rtask \\x1b[31m\\x07\\x7f\\x9b31m\\u202erev\\u2066iso",
    );
    const hasRawUnsafe = Array.from(prepared.stdout).some((ch) => {
      const c = ch.charCodeAt(0);
      return (
        (c < 0x20 && c !== 0x0a) ||
        c === 0x7f ||
        (c >= 0x80 && c <= 0x9f) ||
        (c >= 0x202a && c <= 0x202e) ||
        (c >= 0x2066 && c <= 0x2069)
      );
    });
    expect(hasRawUnsafe).toBe(false);
    expect(wd.push(sha).stdout).toContain(`target_sha: ${sha}`);
    expect(wd.confirm(sha).stdout).toContain("status: confirmed");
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
    wd.prepare(sha);
    wd.push(sha);
    wd.confirm(sha);

    const readLines = (path: string) =>
      existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
    const readClientHooks = () =>
      readLines(hookLog).filter((line) => !line.endsWith(`:${fx.originDir}`));
    expect(readClientHooks()).toEqual([]);
    expect(readLines(fsmLog)).toEqual([]);

    // Control without script overrides fires hooks and fsmonitor.
    fx.setMain(fx.base);
    const controlClone = join(fx.root, "control-checks");
    fx.git(["clone", "--no-checkout", fx.originUrl, controlClone]);
    fx.git(["-C", controlClone, "checkout", "--detach", `${sha}^{commit}`]);
    fx.git(["-C", wd.bareDir, "push", "origin", `${sha}^{commit}:refs/heads/main`]);
    const fired = readClientHooks();
    for (const prefix of ["post-checkout:", "reference-transaction:", "pre-push:"]) {
      expect(fired.some((line) => line.startsWith(prefix))).toBe(true);
    }
    expect(readLines(fsmLog).some((line) => line.startsWith(`fsmonitor:${controlClone}`))).toBe(
      true,
    );
    wd.cleanup();
  });

  test("crew includeIf pushurl is ignored; global insteadOf/pushInsteadOf and post-prepare URL rewrites are refused", () => {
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

    const wd = fx.workdir("ship-isolated");
    wd.prepare(sha, { cwd: linkedWt });
    wd.push(sha, { cwd: linkedWt });
    wd.cleanup({ cwd: linkedWt });
    expect(fx.originHead()).toBe(sha);
    expect(
      fx.git(["--git-dir", evilOriginDir, "rev-parse", "--verify", "refs/heads/main"], {
        allowFailure: true,
      }).status,
    ).not.toBe(0);
    fx.setMain(fx.base);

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
      const res = w.prepare(sha, { allowFailure: true });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain(expectedErr);
      expect(existsSync(w.dir)).toBe(false);
    }

    fx.writeGlobalConfig();
    const wdPush = fx.workdir("ship-push-recheck");
    wdPush.prepare(sha);
    fx.writeGlobalConfig(`[url "file://${evilOriginDir}"]\n\tpushInsteadOf = ${fx.originUrl}\n`);
    const rejectedAtPush = wdPush.push(sha, { allowFailure: true });
    expect(rejectedAtPush.status).not.toBe(0);
    expect(rejectedAtPush.stderr).toContain("remote get-url --push --all origin");
    expect(existsSync(wdPush.dir)).toBe(false);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    expect(fx.originHead()).toBe(fx.base);
  });

  test("symlinked script path works and cleanEnv preserves GIT_CONFIG_COUNT while stripping repo GIT_* vars", async () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("env.txt", "ok\n", "task: env");
    const linkDir = join(fx.root, "linked scripts %20 dir");
    symlinkSync(dirname(SCRIPT_PATH), linkDir);
    const viaSymlink = join(linkDir, "direct-ship.mjs");
    const wd = fx.workdir("ship-symlink");
    expect(
      wd.prepare(sha, {
        scriptPath: viaSymlink,
        env: {
          ...fx.env,
          GIT_DIR: join(fx.root, "bogus.git"),
          GIT_WORK_TREE: join(fx.root, "bogus-wt"),
        },
      }).stdout,
    ).toContain("status: ready");
    expect(wd.cleanup({ scriptPath: viaSymlink }).stdout).toContain("status: cleaned");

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
      const res = await runScriptAsync(
        [
          "prepare",
          "--repo",
          REPO_SLUG,
          "--dir",
          credDir,
          "--target",
          "main",
          "--branch",
          "crew",
          "--sha",
          sha,
        ],
        { env: credEnv, allowFailure: true },
      );
      expect(res.status).not.toBe(0);
      expect(readFileSync(helperLog, "utf8")).toContain("invoked");
      expect(existsSync(credDir)).toBe(false);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  test("prepare status codes: crew-branch-missing (2), wrong sha (1), checkout failure cleanup, already-landed (0), and not-fast-forward (3)", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("one.txt", "1\n", "task: one", false);

    // Unpushed crew branch -> exit 2 (`crew-branch-missing`) and removes workdir.
    const wdMissing = fx.workdir("ship-missing");
    const missing = wdMissing.prepare(sha, { allowFailure: true });
    expect(missing.status).toBe(2);
    expect(missing.stdout).toContain("status: crew-branch-missing");
    expect(existsSync(wdMissing.dir)).toBe(false);

    fx.git(["push", "-u", "origin", "crew"]);
    const sha2 = fx.commit("two.txt", "2\n", "task: two");
    fx.git(["push", "origin", "crew"]);

    // Wrong sha -> exit 1 and removes workdir.
    const wdWrong = fx.workdir("ship-wrong");
    const wrong = wdWrong.prepare(sha, { allowFailure: true });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain(`is not at ${sha}`);
    expect(existsSync(wdWrong.dir)).toBe(false);

    // Checkout failure after checks/ created cleans up workdir.
    const failCheckoutEnv = makeGitShimEnv(
      fx.root,
      "fail-checkout",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "checkout" ]; then echo "simulated checkout failure" >&2; exit 1; fi; done\nexec "$REAL_GIT" "$@"',
    );
    const wdFailCo = fx.workdir("ship-fail-co");
    const failCo = wdFailCo.prepare(sha2, { env: failCheckoutEnv, allowFailure: true });
    expect(failCo.status).toBe(1);
    expect(failCo.stderr).toContain("simulated checkout failure");
    expect(existsSync(wdFailCo.dir)).toBe(false);

    // Prepare + push succeeds; preparing same sha again reports already-landed and removes workdir.
    const wdOk = fx.workdir("ship-ok");
    expect(wdOk.prepare(sha2).stdout).toContain("status: ready");
    expect(wdOk.push(sha2).stdout).toContain("status: pushed");
    wdOk.cleanup();

    const wdLanded = fx.workdir("ship-landed");
    const landed = wdLanded.prepare(sha2);
    expect(landed.stdout).toContain("status: already-landed");
    expect(existsSync(wdLanded.dir)).toBe(false);

    // Crew branch behind moved main -> exit 3 (`not-fast-forward`).
    fx.git(["checkout", "-b", "stale-crew", fx.base]);
    const staleSha = fx.commit("stale.txt", "stale\n", "task: stale");
    fx.git(["push", "-u", "origin", "stale-crew"]);
    const wdNotFf = fx.workdir("ship-not-ff");
    const notFf = wdNotFf.prepare(staleSha, { branch: "stale-crew", allowFailure: true });
    expect(notFf.status).toBe(3);
    expect(notFf.stdout).toContain("status: not-fast-forward");
    expect(existsSync(wdNotFf.dir)).toBe(false);
  });

  test("push enforces marker match without deleting on typo, handles target-moved (5), not-ff (3), refused (1), and already-landed rerun", () => {
    const fx = makeDirectShipFixture();
    fx.git(["checkout", "-b", "crew"]);
    const c1 = fx.commit("c1.txt", "1\n", "task: step 1");
    const c2 = fx.commit("c2.txt", "2\n", "task: step 2");
    fx.git(["push", "-u", "origin", "crew"]);

    // Typo on --repo / --ssh / --sha / --target fails without destroying prepared workdir.
    const wdMismatch = fx.workdir("ship-mismatch");
    wdMismatch.prepare(c2);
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
      expect(res.stderr).toContain("does not match prepared");
      expect(existsSync(wdMismatch.bareDir)).toBe(true);
      expect(existsSync(join(wdMismatch.dir, "checks"))).toBe(true);
    }
    wdMismatch.cleanup();

    // Target advances to ancestor c1 -> exit 5 (`target-moved`).
    const wdMoved = fx.workdir("ship-moved");
    wdMoved.prepare(c2);
    fx.setMain(c1);
    const moved = wdMoved.push(c2, { allowFailure: true });
    expect(moved.status).toBe(5);
    expect(moved.stdout).toContain("status: target-moved");
    expect(moved.stdout).toContain(`target_sha: ${c1}`);
    expect(existsSync(wdMoved.dir)).toBe(false);

    // Target diverges -> exit 3 (`not-fast-forward`).
    fx.setMain(fx.base);
    fx.git(["checkout", "-b", "diverge", fx.base]);
    const divergeSha = fx.commit("diverge.txt", "d\n", "diverging commit");
    fx.git(["checkout", "crew"]);
    const wdDiverge = fx.workdir("ship-diverge");
    wdDiverge.prepare(c2);
    fx.git(["push", "origin", `${divergeSha}:refs/heads/main`]);
    const diverged = wdDiverge.push(c2, { allowFailure: true });
    expect(diverged.status).toBe(3);
    expect(diverged.stdout).toContain("status: not-fast-forward");
    expect(existsSync(wdDiverge.dir)).toBe(false);

    // Pre-push ls-remote failure -> exit 1 (NOT landing-uncertain).
    fx.setMain(fx.base);
    const wdPreFail = fx.workdir("ship-pre-fail");
    wdPreFail.prepare(c2);
    const failLsEnv = makeGitShimEnv(
      fx.root,
      "fail-ls-remote",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "ls-remote" ]; then echo "simulated ls-remote failure" >&2; exit 128; fi; done\nexec "$REAL_GIT" "$@"',
    );
    const preFail = wdPreFail.push(c2, { env: failLsEnv, allowFailure: true });
    expect(preFail.status).toBe(1);
    expect(preFail.stdout).not.toContain("landing-uncertain");
    expect(existsSync(wdPreFail.dir)).toBe(false);

    // Remote pre-receive rejects -> exit 1 with `status: refused`.
    const preReceive = fx.writeOriginHook(
      "pre-receive",
      "#!/bin/sh\necho 'protected branch rule' >&2\nexit 1\n",
    );
    const wdRefused = fx.workdir("ship-refused");
    wdRefused.prepare(c2);
    const refused = wdRefused.push(c2, { allowFailure: true });
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("status: refused");
    expect(existsSync(wdRefused.dir)).toBe(false);
    rmSync(preReceive);

    // Rerun after landing (and after later commit) reports already-landed.
    const wdRerun = fx.workdir("ship-rerun");
    wdRerun.prepare(c2);
    expect(wdRerun.push(c2).stdout).toContain("status: pushed");
    expect(wdRerun.push(c2).stdout).toContain("status: already-landed");
    const later = fx.commit("later.txt", "later\n", "later commit");
    fx.git(["push", "origin", `${later}:refs/heads/main`]);
    expect(wdRerun.push(c2).stdout).toContain("status: already-landed");
    expect(wdRerun.confirm(c2).stdout).toContain("status: confirmed");
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
    wdRerun.cleanup();
  });

  test("mutations in bare.git during checks (loose-object, commit-graph, core.sshCommand) cannot make push or confirm fake a landing", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feat.txt", "feat\n", "task: feat");

    // Loose-object forge + tampered marker target_sha + push.gpgSign=true.
    const wdLoose = fx.workdir("ship-loose-forge");
    wdLoose.prepare(sha);
    forgeLooseCommitParent(wdLoose.bareDir, fx.base, sha, fx.env);
    fx.git(["--git-dir", wdLoose.bareDir, "config", "push.gpgSign", "true"]);
    writeFileSync(
      join(wdLoose.dir, MARKER_FILE),
      `${JSON.stringify({ kind: "captain-direct-ship", version: 1, repo: REPO_SLUG, ssh: false, target: "main", sha, target_sha: "0".repeat(40) })}\n`,
    );
    const pushLoose = wdLoose.push(sha, { allowFailure: true });
    expect(pushLoose.status).toBe(5);
    expect(pushLoose.stdout).toContain("status: target-moved");
    expect(wdLoose.confirm(sha, { allowFailure: true }).status).toBe(1);
    expect(fx.originHead()).toBe(fx.base);

    // Commit-graph forge + core.sshCommand planted in bare.git during checks.
    const preReceive = fx.writeOriginHook(
      "pre-receive",
      "#!/bin/sh\necho 'rejected for test' >&2\nexit 1\n",
    );
    const wdGraph = fx.workdir("ship-graph-forge");
    wdGraph.prepare(sha);
    forgeCommitGraphParent(wdGraph.bareDir, fx.base, sha, fx.env);
    const fakeSshLog = join(fx.root, "fake-ssh.log");
    const fakeSsh = join(fx.root, "fake-ssh.sh");
    writeFileSync(fakeSsh, `#!/bin/sh\necho "invoked:$*" >> "${fakeSshLog}"\nexit 99\n`);
    chmodSync(fakeSsh, 0o755);
    fx.git(["--git-dir", wdGraph.bareDir, "config", "core.sshCommand", fakeSsh]);
    fx.git(["--git-dir", wdGraph.bareDir, "remote", "set-url", "origin", "ssh://example/repo.git"]);

    const pushGraph = wdGraph.push(sha, { allowFailure: true });
    expect(pushGraph.status).toBe(1);
    expect(pushGraph.stdout).toContain("status: refused");
    expect(wdGraph.confirm(sha, { allowFailure: true }).status).toBe(1);
    expect(existsSync(fakeSshLog)).toBe(false);
    rmSync(preReceive);
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
  });

  test("post-push fetch/spawn failures emit landing-uncertain (exit 4) keeping workdir & ephemeral_dir, and confirm recovers", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("ship.txt", "ship\n", "task: ship");

    // Lost push response + follow-up fetch fails -> exit 4, keeps workdir + ephemeral_dir.
    const wdLost = fx.workdir("ship-lost-push");
    wdLost.prepare(sha);
    const lostPushEnv = makeGitShimEnv(
      fx.root,
      "lost-push-fetch-fail",
      fx.env,
      [
        'for arg in "$@"; do',
        '  if [ "$arg" = "push" ]; then "$REAL_GIT" "$@"; echo "connection reset" >&2; exit 128; fi',
        '  if [ "$arg" = "fetch" ]; then echo "network unreachable" >&2; exit 128; fi',
        "done",
        'exec "$REAL_GIT" "$@"',
      ].join("\n"),
    );
    const uncertain = wdLost.push(sha, { env: lostPushEnv, allowFailure: true });
    expect(uncertain.status).toBe(4);
    expect(uncertain.stdout).toContain("status: landing-uncertain");
    const eph1 = parseField(uncertain.stdout, "ephemeral_dir");
    expect(existsSync(eph1)).toBe(true);
    expect(existsSync(wdLost.bareDir)).toBe(true);
    expect(fx.originHead()).toBe(sha);
    fx.script(["cleanup", "--dir", eph1]);

    // Confirm on clone failure or clone-vs-ls-remote race -> exit 4 (`landing-uncertain`).
    const failCloneEnv = makeGitShimEnv(
      fx.root,
      "confirm-clone-fail",
      fx.env,
      'for arg in "$@"; do if [ "$arg" = "clone" ]; then echo "transient error" >&2; exit 128; fi; done\nexec "$REAL_GIT" "$@"',
    );
    const uncConfirm = wdLost.confirm(sha, { env: failCloneEnv, allowFailure: true });
    expect(uncConfirm.status).toBe(4);
    expect(uncConfirm.stdout).toContain("status: landing-uncertain");
    fx.script(["cleanup", "--dir", parseField(uncConfirm.stdout, "ephemeral_dir")]);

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
    const raced = wdLost.confirm(sha, { env: raceEnv, allowFailure: true });
    expect(raced.status).toBe(4);
    expect(raced.stdout).toContain("mismatch after fetch");
    fx.script(["cleanup", "--dir", parseField(raced.stdout, "ephemeral_dir")]);

    fx.setMain(sha);
    expect(wdLost.confirm(sha).stdout).toContain("status: confirmed");
    wdLost.cleanup();

    // Git spawn ENOENT errors: pre-push (exit 1 + rollback), at-push (exit 4), post-push (exit 4).
    fx.setMain(fx.base);
    for (const [name, trigger, expectCode] of [
      [
        "pre",
        'if [ "$arg" = "check-ref-format" ]; then "$REAL_GIT" "$@"; rc=$?; rm -f "$0"; exit $rc; fi',
        1,
      ],
      [
        "at",
        'if [ "$arg" = "merge-base" ]; then "$REAL_GIT" "$@"; rc=$?; rm -f "$0"; exit $rc; fi',
        4,
      ],
      [
        "post",
        'if [ "$arg" = "push" ]; then "$REAL_GIT" "$@"; rm -f "$0"; echo "reset" >&2; exit 128; fi',
        4,
      ],
    ] as const) {
      const w = fx.workdir(`ship-spawn-${name}`);
      w.prepare(sha);
      const shimEnv = makeGitShimEnv(
        fx.root,
        `spawn-${name}`,
        fx.env,
        `for arg in "$@"; do ${trigger}; done\nexec "$REAL_GIT" "$@"`,
        true,
      );
      const res = w.push(sha, { env: shimEnv, allowFailure: true });
      expect(res.status, name).toBe(expectCode);
      if (expectCode === 1) {
        expect(res.stderr).toContain("failed to execute git");
        expect(existsSync(w.dir)).toBe(false);
      } else {
        expect(res.stdout).toContain("status: landing-uncertain");
        expect(res.stdout).toContain("failed to execute git");
        expect(existsSync(w.bareDir)).toBe(true);
        fx.script(["cleanup", "--dir", parseField(res.stdout, "ephemeral_dir")]);
        w.cleanup();
      }
      fx.setMain(fx.base);
    }
    expect(listEphemeralDirs(fx.storageDir)).toEqual([]);
  });
});
