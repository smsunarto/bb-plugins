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
const SELF_DELETE_GIT = '"$REAL_GIT" "$@"; rc=$?; rm -f "$0"; exit $rc';
const BAD_REPOS =
  "../demo smsunarto/.. smsunarto/a..b ./demo smsunarto/. smsunarto/demo.git smsunarto/demo.GIT smsunarto/.git".split(
    " ",
  );
const BAD_REFS = "a//b x.lock a/x.lock/b .hidden a/.hidden trailing. a..b /leading trailing/".split(
  " ",
);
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
type SubOpts = RunOpts & { env: NodeJS.ProcessEnv };
type CmdOpts = RunOpts & {
  repo?: string;
  target?: string;
  branch?: string;
  extra?: readonly string[];
};
type ExpectedOutcome = {
  status?: number | "fail";
  out?: string | readonly string[];
  notOut?: string | readonly string[];
  err?: string | readonly string[];
  notErr?: string | readonly string[];
  gone?: string | readonly string[];
  kept?: string | readonly string[];
  msg?: string;
};

/** Clean environment for git and script subprocesses: strip inherited GIT_* hook vars and isolate global config. */
function cleanEnv(globalConfig: string, baseUrl?: string, storageDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_") && k !== TEST_BASE_URL_ENV && k !== "BB_THREAD_STORAGE") env[k] = v;
  }
  return Object.assign(env, {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...(baseUrl === undefined ? {} : { [TEST_BASE_URL_ENV]: baseUrl }),
    ...(storageDir === undefined ? {} : { BB_THREAD_STORAGE: storageDir }),
  });
}

function finishRun(
  label: string,
  status: number | null,
  stdout: string,
  stderr: string,
  allow?: boolean,
): RunResult {
  const result = { status: status ?? 1, stdout: stdout.trim(), stderr: stderr.trim() };
  if (result.status !== 0 && !allow) {
    throw new Error(`${label} failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  return result;
}

function runSubprocess(cmd: string, args: string[], label: string, options: SubOpts): RunResult {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) throw res.error;
  return finishRun(label, res.status, res.stdout ?? "", res.stderr ?? "", options.allowFailure);
}

const runGit = (args: string[], options: SubOpts) =>
  runSubprocess("git", args, `git ${args.join(" ")}`, options);

const runScript = (args: string[], options: SubOpts) =>
  runSubprocess(
    process.execPath,
    [options.scriptPath ?? SCRIPT_PATH, ...args],
    `direct-ship.mjs ${args.join(" ")}`,
    options,
  );

function runScriptAsync(args: string[], options: SubOpts): Promise<RunResult> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [options.scriptPath ?? SCRIPT_PATH, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => void (out += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => void (err += c));
    child.on("error", rej).on("close", (code) => {
      try {
        res(finishRun(`direct-ship.mjs ${args.join(" ")}`, code, out, err, options.allowFailure));
      } catch (error) {
        rej(error);
      }
    });
  });
}

function writeExec(path: string, body: string): string {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

let realGit: string | undefined;
function findRealGit(): string {
  if (realGit !== undefined) return realGit;
  const res = spawnSync("which", ["git"], { encoding: "utf8" });
  if (res.error || res.status !== 0 || !res.stdout.trim())
    throw new Error("could not locate real git binary");
  return (realGit = res.stdout.trim());
}

/** Create an executable `git` shim prepended to `PATH` (or as the sole PATH entry when `isolated`). */
function makeGitShimEnv(
  root: string,
  name: string,
  env: NodeJS.ProcessEnv,
  handlers: Record<string, string>,
  isolated = false,
): NodeJS.ProcessEnv {
  const shimDir = join(root, `shim-${name}`);
  mkdirSync(shimDir, { recursive: true });
  if (isolated) cpSync(join(root, "bb"), join(shimDir, "bb"));
  const checks = Object.entries(handlers)
    .map(([cmd, action]) => `  if [ "$arg" = ${JSON.stringify(cmd)} ]; then ${action}; fi`)
    .join("\n");
  const pathExport = isolated ? `export PATH=${JSON.stringify(env["PATH"] ?? "")}\n` : "";
  writeExec(
    join(shimDir, "git"),
    `#!/bin/sh\nREAL_GIT=${JSON.stringify(findRealGit())}\n${pathExport}for arg in "$@"; do\n${checks}\ndone\nexec "$REAL_GIT" "$@"\n`,
  );
  return { ...env, PATH: isolated ? shimDir : `${shimDir}${delimiter}${env["PATH"] ?? ""}` };
}

function parseField(stdout: string, key: string): string {
  const line = stdout.split("\n").find((l) => l.startsWith(`${key}: `));
  if (!line) throw new Error(`missing ${key}: in output:\n${stdout}`);
  return line.slice(`${key}: `.length);
}

const listEphemeralDirs = (storageDir: string): string[] =>
  readdirSync(storageDir).filter((name) => name.startsWith("captain-direct-ship-ephemeral-"));

function expectStream(
  actual: string,
  expected: string | readonly string[] | undefined,
  msg?: string,
) {
  for (const s of [expected ?? []].flat()) {
    if (s === "") expect(actual, msg).toBe("");
    else expect(actual, msg).toContain(s);
  }
}

function expectRun(res: RunResult, spec: ExpectedOutcome) {
  if (spec.status === "fail") expect(res.status, spec.msg).not.toBe(0);
  else if (spec.status !== undefined) expect(res.status, spec.msg).toBe(spec.status);
  expectStream(res.stdout, spec.out, spec.msg);
  for (const s of [spec.notOut ?? []].flat()) expect(res.stdout, spec.msg).not.toContain(s);
  expectStream(res.stderr, spec.err, spec.msg);
  for (const s of [spec.notErr ?? []].flat()) expect(res.stderr, spec.msg).not.toContain(s);
  for (const p of [spec.gone ?? []].flat()) expect(existsSync(p), p).toBe(false);
  for (const p of [spec.kept ?? []].flat()) expect(existsSync(p), p).toBe(true);
}

/** Unpack packs in `bareDir` and rewrite the loose commit object for `targetSha` to include `parent <forgedParentSha>`. */
function forgeLooseCommitParent(
  bareDir: string,
  targetSha: string,
  forgedParentSha: string,
  env: NodeJS.ProcessEnv,
): void {
  const packDir = join(bareDir, "objects", "pack");
  if (existsSync(packDir)) {
    for (const file of readdirSync(packDir).filter((f) => f.endsWith(".pack"))) {
      const packPath = join(packDir, file);
      const packBytes = readFileSync(packPath);
      for (const ext of ["", ".idx", ".rev"])
        rmSync(ext ? packPath.replace(/\.pack$/u, ext) : packPath, { force: true });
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
  let oidLookupOff = -1;
  let oidLookupEnd = -1;
  let cdatOff = -1;
  for (let i = 0; i < buf.readUInt8(6); i += 1) {
    const entryOff = 8 + i * 12;
    const id = buf.subarray(entryOff, entryOff + 4).toString("ascii");
    const off = Number(buf.readBigUInt64BE(entryOff + 4));
    if (id === "OIDL")
      [oidLookupOff, oidLookupEnd] = [off, Number(buf.readBigUInt64BE(entryOff + 16))];
    else if (id === "CDAT") cdatOff = off;
  }
  if (oidLookupOff < 0 || cdatOff < 0)
    throw new Error("missing OIDL or CDAT chunk in commit-graph");
  let targetIdx = -1;
  let parentIdx = -1;
  for (let i = 0; i < (oidLookupEnd - oidLookupOff) / 20; i += 1) {
    const hex = buf.subarray(oidLookupOff + i * 20, oidLookupOff + (i + 1) * 20).toString("hex");
    if (hex === targetSha) targetIdx = i;
    if (hex === forgedParentSha) parentIdx = i;
  }
  if (targetIdx < 0 || parentIdx < 0) {
    throw new Error(`commits not found in commit-graph (target=${targetIdx}, parent=${parentIdx})`);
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

function fixtureLayout(root: string) {
  const storageDir = join(root, "storage");
  const globalConfig = join(root, "global.gitconfig");
  const remotesRoot = join(root, "remotes");
  const baseUrl = `file://${remotesRoot}`;
  return {
    root,
    storageDir,
    globalConfig,
    originDir: join(remotesRoot, `${REPO_SLUG}.git`),
    originUrl: `${baseUrl}/${REPO_SLUG}.git`,
    env: cleanEnv(globalConfig, baseUrl, storageDir),
    crewDir: join(root, "crew"),
  };
}

let scratchTemplate: { root: string; base: string } | undefined;

/** Build the scratch layout once: bare origin with partial-clone filter enabled + crew clone with one base commit. */
function buildScratchTemplate(): { root: string; base: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "captain-direct-ship-template-")));
  roots.push(root);
  const { storageDir, globalConfig, originDir, originUrl, env, crewDir } = fixtureLayout(root);
  mkdirSync(storageDir);
  writeFileSync(globalConfig, BASE_GITCONFIG);
  mkdirSync(dirname(originDir), { recursive: true });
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
  const layout = fixtureLayout(root);
  const { storageDir, globalConfig, originDir, env, crewDir } = layout;
  writeExec(
    join(root, "bb"),
    `#!/bin/sh
echo '{"enabled":false}'`,
  );
  env.PATH = root + delimiter + env.PATH;
  const crewConfig = join(crewDir, ".git", "config");
  writeFileSync(
    crewConfig,
    readFileSync(crewConfig, "utf8").replaceAll(scratchTemplate.root, root),
  );

  const git = (args: string[], opts: RunOpts = {}) =>
    runGit(args, {
      cwd: opts.cwd ?? crewDir,
      env: opts.env ?? env,
      allowFailure: opts.allowFailure,
    });
  const script = (args: string[], opts: RunOpts = {}) =>
    runScript(args, { ...opts, env: opts.env ?? env });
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

  const workdir = (nameOrPath: string) => {
    const dir = nameOrPath.startsWith("/") ? nameOrPath : join(root, nameOrPath);
    const bareDir = join(dir, "bare.git");
    const makeActions = (allowFailure?: boolean) => {
      const invoke = (sub: string, args: string[], opts?: CmdOpts) =>
        script(
          [
            sub,
            "--repo",
            opts?.repo ?? REPO_SLUG,
            "--dir",
            dir,
            ...(sub === "clone" ? [] : ["--target", opts?.target ?? "main"]),
            ...args,
            ...(opts?.extra ?? []),
          ],
          { ...opts, allowFailure: opts?.allowFailure ?? allowFailure },
        );
      return {
        clone: (opts?: CmdOpts) => invoke("clone", [], opts),
        verify: (sha: string, opts?: CmdOpts) =>
          invoke("verify", ["--branch", opts?.branch ?? "crew", "--sha", sha], opts),
        push: (sha: string, opts?: CmdOpts) => invoke("push", ["--sha", sha], opts),
        confirm: (sha: string, opts?: CmdOpts) => invoke("confirm", ["--sha", sha], opts),
        cleanup: (opts?: RunOpts) =>
          script(["cleanup", "--dir", dir], {
            ...opts,
            allowFailure: opts?.allowFailure ?? allowFailure,
          }),
      };
    };
    const actions = makeActions();
    return {
      dir,
      bareDir,
      ...actions,
      try: makeActions(true),
      cloneAndVerify: (sha: string, opts?: CmdOpts) => (
        actions.clone(opts),
        actions.verify(sha, opts)
      ),
      bareGit: (args: string[], opts?: RunOpts) => git(["--git-dir", bareDir, ...args], opts),
      forgeLoose: (targetSha: string, parentSha: string) =>
        forgeLooseCommitParent(bareDir, targetSha, parentSha, env),
      forgeGraph: (targetSha: string, parentSha: string) =>
        forgeCommitGraphParent(bareDir, targetSha, parentSha, env),
      isAncestor: (sha: string, extra: string[] = []) =>
        git(
          [...extra, "--git-dir", bareDir, "merge-base", "--is-ancestor", sha, "refs/heads/main"],
          { allowFailure: true },
        ).status,
    };
  };

  const shim = (name: string, handlers: Record<string, string>, isolated = false) =>
    makeGitShimEnv(root, name, env, handlers, isolated);
  const failShim = (name: string, cmd: string, message: string, code = 128) =>
    shim(name, { [cmd]: `echo ${JSON.stringify(message)} >&2; exit ${code}` });

  return {
    ...layout,
    base: scratchTemplate.base,
    git,
    script,
    commit,
    makeCrewCommit,
    pushRef: (refspec: string, force = false) =>
      git(["push", ...(force ? ["--force"] : []), "origin", refspec]),
    originHead: () =>
      git(["--git-dir", originDir, "rev-parse", "refs/heads/main"], { cwd: root }).stdout,
    setMain: (sha: string) =>
      git(["--git-dir", originDir, "update-ref", "refs/heads/main", sha], { cwd: root }),
    writeGlobalConfig: (extra = "") => writeFileSync(globalConfig, `${BASE_GITCONFIG}${extra}`),
    writeOriginHook: (name: string, body: string) =>
      writeExec(join(originDir, "hooks", name), body),
    shim,
    failShim,
    expectNoEphemeral: () => expect(listEphemeralDirs(storageDir)).toEqual([]),
    expectNoMain: (gitDir: string) =>
      expect(
        git(["--git-dir", gitDir, "rev-parse", "--verify", "refs/heads/main"], {
          allowFailure: true,
        }).status,
      ).not.toBe(0),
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
    expectRun(fx.workdir("w").try.clone({ extra: ["--base-url", "file:///tmp"] }), {
      status: "fail",
      err: "--base-url",
    });

    const badRepoWd = fx.workdir("bad-repo");
    for (const badRepo of BAD_REPOS) {
      expectRun(badRepoWd.try.clone({ repo: badRepo }), {
        status: "fail",
        err: "invalid --repo",
        msg: `expected ${badRepo} to be rejected`,
      });
    }

    const nonexistent = join(fx.root, "nonexistent");
    const validSha = "a".repeat(40);
    const verifyRef = (ref: string) =>
      fx.script(
        [
          "verify",
          "--repo",
          REPO_SLUG,
          "--dir",
          nonexistent,
          `--target=${ref}`,
          "--branch",
          "crew",
          "--sha",
          validSha,
        ],
        { allowFailure: true },
      );

    // Leading `-` is rejected before git check-ref-format; all other git-invalid names hit check-ref-format.
    expectRun(verifyRef("-leading"), { status: "fail", err: "invalid --target" });
    for (const badRef of BAD_REFS) {
      expectRun(verifyRef(badRef), {
        status: "fail",
        err: "rejected by git check-ref-format",
        msg: `expected ref ${badRef} to be rejected`,
      });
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
    const autoWd = fx.workdir(autoDir);
    expect(existsSync(autoWd.bareDir)).toBe(true);
    autoWd.verify(sha);

    // Extra file in workdir: cleanup removes clones, preserves marker, prints status: partially-cleaned.
    writeFileSync(join(autoDir, "extra.log"), "kept\n");
    expectRun(autoWd.cleanup(), {
      out: ["status: partially-cleaned", "extra.log"],
      gone: [autoWd.bareDir, join(autoDir, "checks"), join(autoDir, "verified.json")],
      kept: join(autoDir, ".captain-direct-ship-workdir"),
    });

    rmSync(join(autoDir, "extra.log"));
    expectRun(autoWd.cleanup(), { out: "status: cleaned", gone: autoDir });
    expect(autoWd.cleanup().stdout).toContain("status: cleaned");

    // Pre-existing empty dir is refused by clone and untouched by cleanup.
    const existingWd = fx.workdir("preexisting-empty");
    mkdirSync(existingWd.dir);
    expectRun(existingWd.try.clone(), {
      status: "fail",
      err: "already exists",
      kept: existingWd.dir,
    });
    expectRun(existingWd.try.cleanup(), {
      status: "fail",
      err: "was not created by direct-ship.mjs",
      kept: existingWd.dir,
    });

    // Foreign directory with bare.git and checks/ (no marker): refused by clone, verify, push, and cleanup.
    const foreignWd = fx.workdir("foreign-project");
    mkdirSync(join(foreignWd.dir, "checks"), { recursive: true });
    mkdirSync(foreignWd.bareDir, { recursive: true });
    writeFileSync(join(foreignWd.dir, "checks", "keep.txt"), "important\n");
    writeFileSync(
      join(foreignWd.dir, "verified.json"),
      JSON.stringify({ repo: REPO_SLUG, ssh: false, sha, target: "main", target_sha: sha }),
    );
    expect(foreignWd.try.clone().status).not.toBe(0);
    expect(foreignWd.try.push(sha).status).not.toBe(0);
    rmSync(join(foreignWd.dir, "checks"), { recursive: true });
    expectRun(foreignWd.try.verify(sha), { status: "fail", kept: foreignWd.bareDir });
    expectRun(foreignWd.try.cleanup(), { status: "fail", kept: foreignWd.bareDir });

    // A symlink pointing at a real script workdir is also refused by cleanup.
    const realWd = fx.workdir("real-workdir");
    realWd.clone();
    const symlinkWd = fx.workdir("symlink-workdir");
    symlinkSync(realWd.dir, symlinkWd.dir);
    expectRun(symlinkWd.try.cleanup(), { status: "fail", kept: realWd.bareDir });
    expectRun(realWd.cleanup(), { gone: realWd.dir });
  });

  test("the script's bare blobless clone excludes refs/replace while --mirror imports it", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feature.ts", "export const ok = 1;\n", "task: feature");

    fx.git(["checkout", "-b", "evil-branch", fx.base]);
    const evil = fx.commit("backdoor.ts", "export const evil = true;\n", "task: feature");
    fx.pushRef(`${evil}:refs/replace/${sha}`);
    expect(fx.git(["--git-dir", fx.originDir, "for-each-ref", "refs/replace"]).stdout).toContain(
      `refs/replace/${sha}`,
    );

    const wd = fx.workdir("ship-run");
    wd.clone();
    const missingBlobs = wd
      .bareGit(["rev-list", "--objects", "--all", "--missing=print"])
      .stdout.split("\n")
      .filter((line) => line.startsWith("?"));
    expect(missingBlobs.length).toBeGreaterThan(0);
    expect(wd.bareGit(["for-each-ref", "refs/replace"]).stdout).toBe("");
    expect(
      wd.bareGit(["config", "--get-all", "remote.origin.fetch"], { allowFailure: true }).stdout,
    ).toBe("");
    expect(wd.bareGit(["rev-parse", "--is-shallow-repository"]).stdout).toBe("false");

    // Control: --mirror imports refs/replace/* from origin, which is why the script never uses it.
    const mirrorDir = join(fx.root, "mirror.git");
    fx.git(["clone", "--mirror", fx.originUrl, mirrorDir]);
    expect(fx.git(["-C", mirrorDir, "for-each-ref", "refs/replace"]).stdout).toContain(
      `refs/replace/${sha}`,
    );
    expectRun(wd.cleanup(), { gone: wd.dir });
  });

  test("rewritten crew fetch refspec and annotated tag replace ref cannot hijack direct ship end to end", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feature.ts", "export const ok = 1;\n", "task: add feature");

    // Crew pushes an annotated tag `rep/<sha>` pointing at an unreviewed commit and adds a fetch refspec.
    fx.git(["checkout", "-b", "evil-work", fx.base]);
    const evil = fx.commit("backdoor.ts", "export const pwn = true;\n", "evil commit");
    fx.git(["tag", "-a", `rep/${sha}`, "-m", "hide", evil]);
    fx.pushRef(`refs/tags/rep/${sha}`);
    fx.git(["tag", "-d", `rep/${sha}`]);
    fx.git(["checkout", "crew"]);
    fx.git(["branch", "-D", "evil-work"]);
    fx.git(["config", "--add", "remote.origin.fetch", "+refs/tags/rep/*:refs/replace/*"]);
    fx.git(["fetch", "origin"]);
    expect(fx.git(["rev-parse", `${sha}^{commit}`]).stdout).toBe(evil);

    const wd = fx.workdir("ship-h1");
    expectRun(wd.cloneAndVerify(sha), {
      out: ["status: ready", "task: add feature"],
      notOut: "evil commit",
      kept: join(wd.dir, "checks", "feature.ts"),
      gone: join(wd.dir, "checks", "backdoor.ts"),
    });
    expect(wd.push(sha).stdout).toContain("status: pushed");
    fx.expectNoEphemeral();
    expectRun(wd.confirm(sha), { out: ["status: confirmed", `target_sha: ${sha}`] });
    fx.expectNoEphemeral();
    expectRun(wd.cleanup(), { gone: wd.dir });
    expect(fx.originHead()).toBe(sha);
  });

  test("a remote branch literally named <sha> stops on ambiguous warning, and ^{commit} still lands <sha> if warnings are off", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("ok.txt", "ok\n", "task: ok");
    const evil = fx.commit("evil.txt", "evil\n", "evil");
    fx.pushRef(`${evil}:refs/heads/${sha}`);

    // Default config: git emits an `ambiguous` warning and the script stops before pushing.
    const wd1 = fx.workdir("ship-ambig");
    wd1.clone();
    const stopped = wd1.try.verify(sha);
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
    expectRun(wd.cloneAndVerify(mergeSha), { out: ["M merge", "C1 task", "E2 tip", "E1 hidden"] });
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
    fx.pushRef(`${sha}:refs/heads/a/refs/heads/main`);
    expect(fx.git(["ls-remote", fx.originUrl, "refs/heads/main"]).stdout.split("\n")).toHaveLength(
      2,
    );

    const wd = fx.workdir("ship-ls-remote");
    expect(wd.cloneAndVerify(sha).stdout).toContain("status: ready");
    wd.push(sha);
    expectRun(wd.confirm(sha), { out: ["status: confirmed", `target_sha: ${sha}`] });
    wd.cleanup();
  });

  test("global core.hooksPath and core.fsmonitor scripts do not fire during script runs, while controls fire both", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("a.txt", "a\n", "task: a");

    const hooksDir = join(fx.root, "hooks");
    const hookLog = join(fx.root, "hooks.log");
    const fsmLog = join(fx.root, "fsmonitor.log");
    mkdirSync(hooksDir);
    for (const name of [
      "pre-push",
      "post-checkout",
      "post-index-change",
      "reference-transaction",
    ]) {
      writeExec(join(hooksDir, name), `#!/bin/sh\necho "${name}:$PWD" >> "${hookLog}"\n`);
    }
    const fsmScript = writeExec(
      join(fx.root, "fsmonitor.sh"),
      `#!/bin/sh\necho "fsmonitor:$PWD" >> "${fsmLog}"\nprintf '/\\0'\n`,
    );
    fx.writeGlobalConfig(
      `[core]\n\thooksPath = ${hooksDir}\n\tfsmonitor = ${fsmScript}\n\tfsmonitorHookVersion = 1\n`,
    );

    const wd = fx.workdir("ship-hooks");
    wd.cloneAndVerify(sha);
    wd.push(sha);
    wd.confirm(sha);

    const readLines = (path: string) =>
      existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
    const clientHooks = () =>
      readLines(hookLog).filter((line) => !line.endsWith(`:${fx.originDir}`));
    expect(clientHooks()).toEqual([]);
    expect(readLines(fsmLog)).toEqual([]);

    // Control without the script's `-c` overrides: clone, checkout, and push fire hooks and fsmonitor.
    fx.setMain(fx.base);
    const controlClone = join(fx.root, "control-checks");
    fx.git(["clone", "--no-checkout", fx.originUrl, controlClone]);
    fx.git(["-C", controlClone, "checkout", "--detach", `${sha}^{commit}`]);
    fx.git(["-C", wd.bareDir, "push", "origin", `${sha}^{commit}:refs/heads/main`]);

    const fired = clientHooks();
    for (const prefix of ["post-checkout:", "reference-transaction:", "pre-push:"]) {
      expect(fired.some((line) => line.startsWith(prefix))).toBe(true);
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
    const inWt = { cwd: linkedWt };
    wd.cloneAndVerify(sha, inWt);
    wd.push(sha, inWt);
    wd.confirm(sha, inWt);
    wd.cleanup(inWt);
    expect(fx.originHead()).toBe(sha);
    fx.expectNoMain(evilOriginDir);
    fx.setMain(fx.base);

    const pushInsteadOf = `[url "file://${evilOriginDir}"]\n\tpushInsteadOf = ${fx.originUrl}\n`;
    // 1 & 2. Global `insteadOf` + `pushInsteadOf`, and `pushInsteadOf` alone.
    for (const [name, config, err] of [
      [
        "ship-rewritten",
        `[url "file://${evilOriginDir}"]\n\tinsteadOf = ${fx.originUrl}\n[url "${fx.originUrl}"]\n\tpushInsteadOf = ${fx.originUrl}\n`,
        "remote get-url --all origin",
      ],
      ["ship-push-rewritten", pushInsteadOf, "remote get-url --push --all origin"],
    ] as const) {
      fx.writeGlobalConfig(config);
      const w = fx.workdir(name);
      expectRun(w.try.clone(), { status: "fail", err, gone: w.dir });
    }
    fx.writeGlobalConfig();

    // 3. Multi-line `get-url --push --all` where line 0 still equals originUrl: fails the one-line rule.
    const wdMulti = fx.workdir("ship-multi-url");
    wdMulti.clone();
    wdMulti.bareGit(["remote", "set-url", "--add", "--push", "origin", fx.originUrl]);
    wdMulti.bareGit(["remote", "set-url", "--add", "--push", "origin", `file://${evilOriginDir}`]);
    expectRun(wdMulti.try.verify(sha), {
      status: "fail",
      err: "remote get-url --push --all origin",
      gone: wdMulti.dir,
    });

    // 4. Push re-checks origin URLs on its fresh ephemeral bare clone even after verify succeeded.
    const wdPush = fx.workdir("ship-push-recheck");
    wdPush.cloneAndVerify(sha);
    fx.writeGlobalConfig(pushInsteadOf);
    expectRun(wdPush.try.push(sha), {
      status: "fail",
      err: "remote get-url --push --all origin",
      gone: wdPush.dir,
    });
    fx.expectNoEphemeral();
    expect(fx.originHead()).toBe(fx.base);
    fx.expectNoMain(evilOriginDir);
  });

  test("running the script through a symlinked directory with spaces and percent-encoding invokes the CLI", () => {
    const fx = makeDirectShipFixture();
    const linkDir = join(fx.root, "linked scripts %20 dir");
    symlinkSync(dirname(SCRIPT_PATH), linkDir);
    const scriptPath = join(linkDir, "direct-ship.mjs");
    const wd = fx.workdir("ship-symlink");

    expectRun(wd.clone({ scriptPath }), { out: "status: cloned", kept: wd.bareDir });
    expectRun(fx.workdir("unused").try.clone({ repo: "not-a-repo", scriptPath }), {
      status: "fail",
      err: "invalid --repo",
    });
    expectRun(wd.cleanup({ scriptPath }), { out: "status: cleaned", gone: wd.dir });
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
    expectRun(wd.cloneAndVerify(sha), { out: ["status: ready", "ambiguous wording"] });
    expect(wd.push(sha).stdout).toContain("status: pushed");
    expect(wd.confirm(sha).stdout).toContain("status: confirmed");
    wd.cleanup();
    expect(fx.originHead()).toBe(sha);
  });

  test("cleanEnv preserves GIT_CONFIG_COUNT credential helpers while stripping repo-pointing GIT_* vars", async () => {
    const fx = makeDirectShipFixture();
    const wd = fx.workdir("ship-stripped-env");
    const bogusGitDir = join(fx.root, "bogus.git");
    expect(
      wd.clone({
        env: { ...fx.env, GIT_DIR: bogusGitDir, GIT_WORK_TREE: join(fx.root, "bogus-wt") },
      }).stdout,
    ).toContain("status: cloned");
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
      const res = await runScriptAsync(["clone", "--repo", REPO_SLUG, "--dir", credDir], {
        env: {
          ...fx.env,
          [TEST_BASE_URL_ENV]: `http://127.0.0.1:${port}`,
          GIT_DIR: bogusGitDir,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: `!sh -c 'echo invoked >> "${helperLog}"'`,
        },
        allowFailure: true,
      });
      expectRun(res, { status: "fail", kept: helperLog, gone: credDir });
      expect(readFileSync(helperLog, "utf8")).toContain("invoked");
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
    expectRun(wdUnverified.try.push(c2), {
      status: 1,
      err: "verified.json",
      kept: wdUnverified.bareDir,
    });
    wdUnverified.cleanup();

    // 2. push with mistyped --repo, --ssh, --sha, or --target fails without destroying verified workdir.
    const wdMismatch = fx.workdir("ship-mismatch");
    wdMismatch.cloneAndVerify(c2);
    for (const [sha, opts] of [
      [c2, { repo: "smsunarto/other-repo" }],
      [c2, { extra: ["--ssh"] }],
      [c1, {}],
      [c2, { target: "other" }],
    ] as const) {
      expectRun(wdMismatch.try.push(sha, opts), {
        status: 1,
        err: "does not match verified",
        kept: [wdMismatch.bareDir, join(wdMismatch.dir, "checks")],
      });
    }
    expect(existsSync(join(wdMismatch.dir, "verified.json"))).toBe(true);
    wdMismatch.cleanup();

    const blockedPush = (name: string, mutate: () => RunOpts | void, expected: ExpectedOutcome) => {
      const wd = fx.workdir(name);
      wd.cloneAndVerify(c2);
      expectRun(wd.try.push(c2, mutate() ?? undefined), { ...expected, gone: wd.dir });
      fx.expectNoEphemeral();
    };

    // 3a. Target advances to c1 (ancestor of c2): exit 5 (`status: target-moved`).
    blockedPush("ship-moved-ancestor", () => void fx.setMain(c1), {
      status: 5,
      out: ["status: target-moved", `target_sha: ${c1}`, `verified_target_sha: ${fx.base}`],
      err: "",
    });
    expect(fx.originHead()).toBe(c1);

    // 3b. Target moves to a diverging commit: exit 3 (`status: not-fast-forward`).
    fx.setMain(fx.base);
    fx.git(["checkout", "-b", "diverge", fx.base]);
    const divergeSha = fx.commit("diverge.txt", "d\n", "diverging commit");
    fx.git(["checkout", "crew"]);
    blockedPush("ship-moved-diverge", () => void fx.pushRef(`${divergeSha}:refs/heads/main`), {
      status: 3,
      out: "status: not-fast-forward",
      err: "",
    });

    // 3c. Target moved AND pre-push ls-remote fails: exit 1 on stderr, NOT landing-uncertain.
    fx.setMain(fx.base);
    blockedPush(
      "ship-pre-push-fail",
      () => (
        fx.setMain(c1),
        { env: fx.failShim("fail-ls-remote-pre-push", "ls-remote", "simulated ls-remote failure") }
      ),
      { status: 1, notOut: "landing-uncertain", err: "simulated ls-remote failure" },
    );

    // 3d. Remote pre-receive hook rejects push: exit 1 with `status: refused`.
    fx.setMain(fx.base);
    const preReceive = fx.writeOriginHook(
      "pre-receive",
      "#!/bin/sh\necho 'protected branch rule' >&2\nexit 1\n",
    );
    blockedPush("ship-refused", () => {}, { status: 1, out: "status: refused", err: "" });
    rmSync(preReceive);

    // 4. Lost-response rerun reports already-landed (even after another commit lands on top).
    const wdRerun = fx.workdir("ship-rerun");
    wdRerun.cloneAndVerify(c2);
    expect(wdRerun.push(c2).stdout).toContain("status: pushed");
    expect(wdRerun.push(c2).stdout).toContain("status: already-landed");
    fx.expectNoEphemeral();

    const later = fx.commit("later.txt", "later\n", "later commit");
    fx.pushRef(`${later}:refs/heads/main`);
    expect(wdRerun.push(c2).stdout).toContain("status: already-landed");
    expect(wdRerun.confirm(c2).stdout).toContain("status: confirmed");
    fx.expectNoEphemeral();
    expectRun(wdRerun.cleanup(), { gone: wdRerun.dir });
  });

  test("verify preserves workdir on argument mistakes, emits stale-clone (6), enforces both local and remote crew-at-sha, and cleans up after checks/ exists", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("one.txt", "1\n", "task: one", false);

    // 1a. Argument mistakes preserve the workdir; unpushed crew branch exits 2 (`crew-branch-missing`).
    const wd = fx.workdir("ship-lifecycle");
    wd.clone();
    for (const [opts, err] of [
      [{ target: "mian" }, "refs/heads/mian"],
      [{ repo: "smsunarto/other-repo" }, "does not match cloned workdir"],
      [{ extra: ["--ssh"] }, "does not match cloned workdir"],
    ] as const) {
      expectRun(wd.try.verify(sha, opts), { status: 1, err, kept: wd.bareDir });
    }
    expectRun(wd.try.verify(sha), {
      status: 2,
      out: "status: crew-branch-missing",
      err: "",
      gone: wd.dir,
    });

    const verifyRemoved = (
      name: string,
      verifySha: string,
      afterClone: () => RunOpts | void,
      expected: ExpectedOutcome,
    ) => {
      const w = fx.workdir(name);
      w.clone();
      expectRun(w.try.verify(verifySha, afterClone() ?? undefined), {
        ...expected,
        gone: [w.dir, ...(expected.gone ? [expected.gone].flat() : [])],
      });
    };

    // 1b. Crew branch pushed AFTER clone: exit 6 (`stale-clone`).
    verifyRemoved(
      "ship-pushed-after-clone",
      sha,
      () => void fx.git(["push", "-u", "origin", "crew"]),
      {
        status: 6,
        out: ["status: stale-clone", `remote_sha: ${sha}`],
        err: "",
      },
    );

    // 1c. Local and remote halves of crew-at-<sha> check + mistyped --sha preserving workdir.
    const sha2 = fx.commit("two.txt", "2\n", "task: two");
    fx.pushRef(`${sha2}:refs/heads/aux-sha2`);
    verifyRemoved("ship-local-crew-stale", sha2, () => void fx.pushRef(`${sha2}:refs/heads/crew`), {
      status: 1,
      err: `is not at ${sha2}`,
    });

    const wdWrongSha = fx.workdir("ship-wrong-crew-sha");
    wdWrongSha.clone();
    expectRun(wdWrongSha.try.verify(sha), {
      status: 1,
      err: `is not at ${sha}`,
      kept: wdWrongSha.bareDir,
    });
    wdWrongSha.cleanup();

    fx.pushRef(`${sha}:refs/heads/crew`, true);
    verifyRemoved("ship-remote-crew-moved", sha, () => void fx.pushRef(`${sha2}:refs/heads/crew`), {
      status: 1,
      err: `is not at ${sha}`,
    });
    fx.pushRef(`${sha}:refs/heads/crew`, true);
    fx.pushRef(":refs/heads/aux-sha2");

    // 1d. Target moves after clone before verify: fails local-vs-ls-remote comparison.
    verifyRemoved("ship-target-mismatch", sha, () => void fx.setMain(sha2), {
      status: 1,
      err: "mismatch",
    });
    fx.setMain(fx.base);

    // 1d-ii. Target moves between Check 1 (ls-remote) and verify's fresh clone: exit 6 (`stale-clone`).
    const raceStamp = join(fx.root, "verify-target-race.stamp");
    verifyRemoved(
      "ship-target-race",
      sha,
      () => ({
        env: fx.shim("verify-target-race", {
          "ls-remote": `if [ ! -e ${JSON.stringify(raceStamp)} ]; then touch ${JSON.stringify(raceStamp)}; "$REAL_GIT" "$@"; rc=$?; "$REAL_GIT" --git-dir ${JSON.stringify(fx.originDir)} update-ref refs/heads/main ${JSON.stringify(sha2)}; exit $rc; fi`,
        }),
      }),
      {
        status: 6,
        out: ["status: stale-clone", "ref: refs/heads/main", `remote_sha: ${sha2}`],
        err: "",
      },
    );
    fx.expectNoEphemeral();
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
      expectRun(verifiedFirst ? w.try.push(sha) : w.try.verify(sha), {
        status: 1,
        err: "cleanup, then clone",
        notErr: "run clone first",
      });
      expect(w.cleanup().stdout).toContain("status: cleaned");
      expect(w.clone().stdout).toContain("status: cloned");
      w.cleanup();
    }

    // 1e. Verify failing AFTER `checks/` was created removes `checks/`, `bare.git`, and `<workdir>`.
    const failChecksDir = join(fx.root, "ship-fail-after-checks");
    verifyRemoved(
      "ship-fail-after-checks",
      sha,
      () => ({ env: fx.failShim("fail-checkout", "checkout", "simulated checkout failure", 1) }),
      {
        status: 1,
        err: "simulated checkout failure",
        gone: [join(failChecksDir, "checks"), join(failChecksDir, "bare.git")],
      },
    );

    // 2. Confirm before push fails ancestor check, cleans ephemeral clone, leaves workdir intact.
    wd.clone();
    expectRun(wd.try.confirm(sha), {
      status: 1,
      err: "is not an ancestor",
      notOut: "status: confirmed",
      kept: wd.bareDir,
    });
    fx.expectNoEphemeral();

    // Full verify -> push -> confirm -> cleanup succeeds.
    expect(wd.verify(sha).stdout).toContain("status: ready");
    wd.push(sha);
    wd.confirm(sha);
    wd.cleanup();

    // Fresh clone's verify reports already-landed without creating `checks`, and refuses a second verify.
    wd.clone();
    expectRun(wd.verify(sha), { out: "status: already-landed", gone: join(wd.dir, "checks") });
    expectRun(wd.try.verify(sha), {
      status: 1,
      out: "",
      err: "verify already ran",
      kept: wd.bareDir,
    });
    wd.cleanup();

    // 3. A crew branch behind moved main gets status: not-fast-forward (exit 3) without creating `checks`.
    fx.git(["checkout", "-b", "stale-crew", fx.base]);
    const staleSha = fx.commit("stale.txt", "stale\n", "task: stale");
    fx.git(["push", "-u", "origin", "stale-crew"]);
    wd.clone();
    expectRun(wd.try.verify(staleSha, { branch: "stale-crew" }), {
      status: 3,
      out: "status: not-fast-forward",
      err: "",
      gone: wd.dir,
    });
  });

  test("maintenance refuses a verified direct push", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feat.txt", "feat", "task: feature");
    const wd = fx.workdir("maintenance");
    wd.clone();
    wd.verify(sha);
    writeExec(
      join(fx.root, "bb"),
      `#!/bin/sh
echo '{"enabled":true}'`,
    );
    expectRun(wd.try.push(sha), { status: 1, err: "maintenance" });
  });
  test("mutations in bare.git during checks (loose-object forge, commit-graph forge, core.sshCommand, grafts) cannot make push or confirm fake a landing", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("feat.txt", "feat\n", "task: feat");
    const expectForgeBlocked = (wd: ReturnType<typeof fx.workdir>, status: number, out: string) => {
      expectRun(wd.try.push(sha), { status, out, notOut: "status: already-landed" });
      expectRun(wd.try.confirm(sha), { status: 1, notOut: "status: confirmed" });
    };

    // Vector (a): loose-object forge + tampered verified.json target_sha + push.gpgSign=true.
    const wdLoose = fx.workdir("ship-loose-forge");
    wdLoose.cloneAndVerify(sha);
    wdLoose.forgeLoose(fx.base, sha);
    expect(wdLoose.isAncestor(sha)).toBe(0);
    wdLoose.bareGit(["config", "push.gpgSign", "true"]);
    writeFileSync(
      join(wdLoose.dir, "verified.json"),
      `${JSON.stringify({ repo: REPO_SLUG, ssh: false, sha, target: "main", target_sha: "0".repeat(40) }, null, 2)}\n`,
    );
    expectForgeBlocked(wdLoose, 5, "status: target-moved");
    expect(fx.originHead()).toBe(fx.base);

    // Vector (b): commit-graph forge + pre-receive rejection on origin.
    const preReceive = fx.writeOriginHook(
      "pre-receive",
      "#!/bin/sh\necho 'rejected for test' >&2\nexit 1\n",
    );
    const wdGraph = fx.workdir("ship-graph-forge");
    wdGraph.cloneAndVerify(sha);
    wdGraph.forgeGraph(fx.base, sha);
    expect(wdGraph.isAncestor(sha)).toBe(0);
    expect(wdGraph.isAncestor(sha, ["-c", "core.commitGraph=false"])).toBe(1);
    expectForgeBlocked(wdGraph, 1, "status: refused");

    // Vector (c): core.sshCommand planted in bare.git config is never executed.
    const fakeSshLog = join(fx.root, "fake-ssh.log");
    const fakeSsh = writeExec(
      join(fx.root, "fake-ssh.sh"),
      `#!/bin/sh\necho "invoked:$*" >> "${fakeSshLog}"\nexit 99\n`,
    );
    const wdSsh = fx.workdir("ship-ssh-config-forge");
    wdSsh.cloneAndVerify(sha);
    wdSsh.bareGit(["config", "core.sshCommand", fakeSsh]);
    wdSsh.bareGit(["remote", "set-url", "origin", "ssh://example/repo.git"]);
    expectForgeBlocked(wdSsh, 1, "status: refused");
    expect(existsSync(fakeSshLog)).toBe(false);
    rmSync(preReceive);

    // Vector (d): second verify on the same workdir is refused even after removing checks/ and verified.json.
    const wdRerun = fx.workdir("ship-rerun-verify-forge");
    wdRerun.cloneAndVerify(sha);
    wdRerun.forgeLoose(fx.base, sha);
    expect(wdRerun.isAncestor(sha)).toBe(0);
    const expectVerifyRefused = () =>
      expectRun(wdRerun.try.verify(sha), { status: 1, out: "", err: "verify already ran" });
    expectVerifyRefused();
    rmSync(join(wdRerun.dir, "checks"), { recursive: true });
    expectVerifyRefused();
    rmSync(join(wdRerun.dir, "verified.json"));
    expectRun(wdRerun.try.push(sha), {
      status: 1,
      err: "run cleanup, then clone and verify again",
      notErr: "run verify before push",
    });
    expectVerifyRefused();
    expect(existsSync(wdRerun.bareDir)).toBe(true);
    expect(fx.originHead()).toBe(fx.base);
    wdRerun.cleanup();

    // First verify after forging bare.git cannot fake `already-landed`.
    const wdFirst = fx.workdir("ship-first-verify-forge");
    wdFirst.clone();
    wdFirst.forgeLoose(fx.base, sha);
    expect(wdFirst.try.verify(sha).stdout).not.toContain("status: already-landed");
    wdFirst.cleanup();

    // Invalid verified.json advises cleanup + re-clone.
    const wdInvalid = fx.workdir("ship-invalid-verified");
    wdInvalid.clone();
    writeFileSync(join(wdInvalid.dir, "verified.json"), "{}\n");
    expectRun(wdInvalid.try.push(sha), {
      status: 1,
      err: "run cleanup, then clone and verify again",
    });
    wdInvalid.cleanup();

    // Defense in depth: verify refuses grafts, shallow, and alternates planted in bare.git.
    for (const rel of ["info/grafts", "shallow", "objects/info/alternates"]) {
      const w = fx.workdir(`ship-defense-${rel.replaceAll("/", "-")}`);
      w.clone();
      const targetPath = join(w.bareDir, rel);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, `${fx.base} ${sha}\n`);
      expectRun(w.try.verify(sha), { status: "fail", err: rel, gone: w.dir });
    }
    fx.expectNoEphemeral();
  });

  test("post-push fetch failures emit status: landing-uncertain (exit 4) keeping workdir and ephemeral_dir, and confirm catches clone-vs-ls-remote mismatch", () => {
    const fx = makeDirectShipFixture();
    const sha = fx.makeCrewCommit("ship.txt", "ship\n", "task: ship");
    const expectUncertain = (
      wd: ReturnType<typeof fx.workdir>,
      res: RunResult,
      opts: {
        extraOut?: string;
        checkStderrEmpty?: boolean;
        checkVerified?: boolean;
        clean?: boolean;
      } = {},
    ) => {
      const ephemeral = parseField(res.stdout, "ephemeral_dir");
      expectRun(res, {
        status: 4,
        out: opts.extraOut
          ? ["status: landing-uncertain", opts.extraOut]
          : "status: landing-uncertain",
        ...(opts.checkStderrEmpty === false ? {} : { err: "" }),
        kept: [
          ephemeral,
          wd.bareDir,
          ...(opts.checkVerified ? [join(wd.dir, "verified.json")] : []),
        ],
      });
      if (opts.clean !== false) expectRun(fx.workdir(ephemeral).cleanup(), { gone: ephemeral });
      return ephemeral;
    };

    // 1. Lost push response + follow-up fetch fails: exit 4 (`landing-uncertain`), keeps workdir + ephemeral_dir.
    const wdLost = fx.workdir("ship-lost-push");
    wdLost.cloneAndVerify(sha);
    const lostPushEnv = fx.shim("lost-push-fetch-fail", {
      push: '"$REAL_GIT" "$@"; echo "connection reset after push" >&2; exit 128',
      fetch: 'echo "network unreachable on fetch" >&2; exit 128',
    });
    expectUncertain(wdLost, wdLost.try.push(sha, { env: lostPushEnv }), { checkVerified: true });
    expect(fx.originHead()).toBe(sha);

    // 2. Confirm when fresh clone fails: exit 4 (`landing-uncertain`), preserves workdir.
    expectUncertain(
      wdLost,
      wdLost.try.confirm(sha, {
        env: fx.failShim("confirm-clone-fail", "clone", "transient network error"),
      }),
    );

    // 3. Confirm when origin target moves between `clone` and `ls-remote`.
    const raceEnv = fx.shim("confirm-clone-race", {
      clone: `"$REAL_GIT" "$@"; rc=$?; "$REAL_GIT" --git-dir ${JSON.stringify(fx.originDir)} update-ref refs/heads/main ${JSON.stringify(fx.base)}; exit $rc`,
    });
    expectUncertain(wdLost, wdLost.try.confirm(sha, { env: raceEnv }), {
      extraOut: "mismatch after fetch",
      checkStderrEmpty: false,
    });

    fx.setMain(sha);
    expect(wdLost.confirm(sha).stdout).toContain("status: confirmed");
    fx.expectNoEphemeral();
    expectRun(wdLost.cleanup(), { gone: wdLost.dir });

    // 4. Git spawn errors (ENOENT) inside push: pre-push (exit 1 + rollback), at-push (exit 4), post-push (exit 4).
    fx.setMain(fx.base);
    const pushWithSpawnShim = (name: string, handlers: Record<string, string>) => {
      const wd = fx.workdir(`ship-${name}`);
      wd.cloneAndVerify(sha);
      return { wd, res: wd.try.push(sha, { env: fx.shim(name, handlers, true) }) };
    };

    const pre = pushWithSpawnShim("spawn-err-pre-push", { "check-ref-format": SELF_DELETE_GIT });
    expectRun(pre.res, { status: 1, out: "", err: "failed to execute git", gone: pre.wd.dir });
    fx.expectNoEphemeral();

    const at = pushWithSpawnShim("spawn-err-at-push", { "merge-base": SELF_DELETE_GIT });
    expectUncertain(at.wd, at.res, { extraOut: "failed to execute git" });
    at.wd.cleanup();

    const post = pushWithSpawnShim("spawn-err-post-push", {
      push: '"$REAL_GIT" "$@"; rm -f "$0"; echo "connection reset" >&2; exit 128',
    });
    const postEph = expectUncertain(post.wd, post.res, {
      extraOut: "failed to execute git",
      checkVerified: true,
      clean: false,
    });
    expect(fx.originHead()).toBe(sha);
    expect(post.wd.confirm(sha).stdout).toContain("status: confirmed");
    fx.workdir(postEph).cleanup();
    post.wd.cleanup();
    fx.expectNoEphemeral();
  });
});
