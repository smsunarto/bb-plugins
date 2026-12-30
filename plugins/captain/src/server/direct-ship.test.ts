import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";
import { afterAll, describe, expect, test } from "vite-plus/test";
import {
  buildRepoUrl,
  escapeControlChars,
  TEST_BASE_URL_ENV,
} from "../../skills/captain-ship/scripts/direct-ship.mjs";

const SCRIPT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../skills/captain-ship/scripts/direct-ship.mjs",
);
const REPO = "smsunarto/demo-repo";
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
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

type Env = NodeJS.ProcessEnv;
type RunResult = { status: number; stdout: string; stderr: string };
type RunOpts = { cwd?: string; env?: Env; allowFailure?: boolean; scriptPath?: string };
type CmdOpts = RunOpts & { repo?: string; target?: string; branch?: string; extra?: Strs };
type Strs = string | readonly string[];
type Outcome = {
  status?: number | "fail";
  out?: Strs;
  notOut?: Strs;
  err?: Strs;
  notErr?: Strs;
  gone?: Strs;
  kept?: Strs;
  msg?: string;
};

const mkTemp = (p: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), p)));
  roots.push(dir);
  return dir;
};
const writeExec = (p: string, body: string) => (
  fs.writeFileSync(p, body),
  fs.chmodSync(p, 0o755),
  p
);
const list = (v?: Strs) => (v === undefined ? [] : [v].flat());

/** Clean environment for git and script subprocesses: strip inherited GIT_* hook vars and isolate global config. */
function cleanEnv(globalConfig: string, baseUrl: string, storageDir: string): Env {
  const kept = Object.entries(process.env).filter(
    ([k]) => !k.startsWith("GIT_") && k !== TEST_BASE_URL_ENV && k !== "BB_THREAD_STORAGE",
  );
  return Object.assign(Object.fromEntries(kept), {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    [TEST_BASE_URL_ENV]: baseUrl,
    BB_THREAD_STORAGE: storageDir,
  });
}

function finish(label: string, code: number | null, out: string, err: string, allow?: boolean) {
  const res: RunResult = { status: code ?? 1, stdout: out.trim(), stderr: err.trim() };
  if (res.status !== 0 && !allow)
    throw new Error(`${label} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  return res;
}

function exec(cmd: string, args: string[], opts: RunOpts & { env: Env }, label = cmd): RunResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error) throw r.error;
  return finish(
    `${label} ${args.join(" ")}`,
    r.status,
    r.stdout ?? "",
    r.stderr ?? "",
    opts.allowFailure,
  );
}
const REAL_GIT = exec("which", ["git"], { env: process.env }).stdout;

function parseField(stdout: string, key: string): string {
  const line = stdout.split("\n").find((l) => l.startsWith(`${key}: `));
  if (!line) throw new Error(`missing ${key}: in output:\n${stdout}`);
  return line.slice(key.length + 2);
}

function expectRun(res: RunResult, s: Outcome) {
  if (s.status === "fail") expect(res.status, s.msg).not.toBe(0);
  else if (s.status !== undefined) expect(res.status, s.msg).toBe(s.status);
  for (const [actual, exp] of [
    [res.stdout, s.out],
    [res.stderr, s.err],
  ] as const) {
    for (const x of list(exp)) {
      if (x === "") expect(actual, s.msg).toBe("");
      else expect(actual, s.msg).toContain(x);
    }
  }
  for (const x of list(s.notOut)) expect(res.stdout, s.msg).not.toContain(x);
  for (const x of list(s.notErr)) expect(res.stderr, s.msg).not.toContain(x);
  for (const p of list(s.gone)) expect(fs.existsSync(p), p).toBe(false);
  for (const p of list(s.kept)) expect(fs.existsSync(p), p).toBe(true);
}
const expectFail = (r: RunResult, err?: Strs, x?: Outcome) =>
  expectRun(r, { status: "fail", err, ...x });
const expectErr = (r: RunResult, err?: Strs, x?: Outcome) => expectRun(r, { status: 1, err, ...x });
const expectExit = (r: RunResult, status: number, out: Strs, x?: Outcome) =>
  expectRun(r, { status, out, err: "", ...x });
const exitOut = (status: number, out: Strs): Outcome => ({ status, out, err: "" });
const errOut = (err: Strs, x?: Outcome): Outcome => ({ status: 1, err, ...x });

/** Unpack packs in `bareDir` and rewrite the loose commit object for `target` to include `parent <parent>`. */
function forgeLoose(bareDir: string, target: string, parent: string, env: Env) {
  const packDir = join(bareDir, "objects", "pack");
  if (fs.existsSync(packDir)) {
    for (const f of fs.readdirSync(packDir).filter((n) => n.endsWith(".pack"))) {
      const p = join(packDir, f);
      const bytes = fs.readFileSync(p);
      for (const ext of ["", ".idx", ".rev"])
        fs.rmSync(ext ? p.replace(/\.pack$/u, ext) : p, { force: true });
      const r = spawnSync("git", ["--git-dir", bareDir, "unpack-objects"], { input: bytes, env });
      if (r.status !== 0) throw new Error(`git unpack-objects failed: ${r.stderr.toString()}`);
    }
  }
  const loose = join(bareDir, "objects", target.slice(0, 2), target.slice(2));
  const raw = inflateSync(fs.readFileSync(loose));
  const lines = raw
    .subarray(raw.indexOf(0) + 1)
    .toString("utf8")
    .split("\n");
  lines.splice(1, 0, `parent ${parent}`);
  const body = Buffer.from(lines.join("\n"), "utf8");
  fs.chmodSync(loose, 0o644);
  fs.writeFileSync(
    loose,
    deflateSync(Buffer.concat([Buffer.from(`commit ${body.length}\0`), body])),
  );
}

/** Write a `commit-graph` in `bareDir` and patch `target`'s first parent entry to `parent`. */
function forgeGraph(bareDir: string, target: string, parent: string, env: Env) {
  exec("git", ["--git-dir", bareDir, "commit-graph", "write", "--reachable"], { env });
  const p = join(bareDir, "objects", "info", "commit-graph");
  const buf = Buffer.from(fs.readFileSync(p));
  let [oidOff, oidEnd, cdatOff, tIdx, pIdx] = [-1, -1, -1, -1, -1];
  const u64 = (o: number) => Number(buf.readBigUInt64BE(o));
  for (let i = 0; i < buf.readUInt8(6); i += 1) {
    const off = 8 + i * 12;
    const id = buf.subarray(off, off + 4).toString("ascii");
    if (id === "OIDL") [oidOff, oidEnd] = [u64(off + 4), u64(off + 16)];
    else if (id === "CDAT") cdatOff = u64(off + 4);
  }
  if (oidOff < 0 || cdatOff < 0) throw new Error("missing OIDL or CDAT chunk in commit-graph");
  for (let i = 0; i < (oidEnd - oidOff) / 20; i += 1) {
    const hex = buf.subarray(oidOff + i * 20, oidOff + (i + 1) * 20).toString("hex");
    if (hex === target) tIdx = i;
    if (hex === parent) pIdx = i;
  }
  if (tIdx < 0 || pIdx < 0)
    throw new Error(`commits not found in commit-graph (target=${tIdx}, parent=${pIdx})`);
  buf.writeUInt32BE(pIdx, cdatOff + tIdx * 36 + 20);
  const gt = cdatOff + tIdx * 36 + 28;
  buf.writeBigUInt64BE((buf.readBigUInt64BE(gt) & ((1n << 34n) - 1n)) | (10n << 34n), gt);
  createHash("sha1")
    .update(buf.subarray(0, buf.length - 20))
    .digest()
    .copy(buf, buf.length - 20);
  fs.chmodSync(p, 0o644);
  fs.writeFileSync(p, buf);
}

let scratchTemplate: { root: string; base: string } | undefined;

/** Build the scratch layout once: bare origin with partial-clone filter enabled + crew clone with one base commit. */
function buildScratchTemplate() {
  const root = mkTemp("captain-direct-ship-template-");
  const at = (n: string) => join(root, n);
  const [originDir, originUrl] = [at(`remotes/${REPO}.git`), `file://${at("remotes")}/${REPO}.git`];
  const env = cleanEnv(at("global.gitconfig"), `file://${at("remotes")}`, at("storage"));
  fs.mkdirSync(at("storage"));
  fs.writeFileSync(at("global.gitconfig"), BASE_GITCONFIG);
  fs.mkdirSync(dirname(originDir), { recursive: true });
  exec("git", ["init", "--bare", "-b", "main", originDir], { env });
  exec("git", ["--git-dir", originDir, "config", "uploadpack.allowFilter", "true"], { env });
  exec("git", ["clone", originUrl, at("crew")], { env });
  fs.writeFileSync(at("crew/README.md"), "base\n");
  for (const cmd of ["add README.md", "commit -m base", "push -u origin main"])
    exec("git", cmd.split(" "), { cwd: at("crew"), env });
  return { root, base: exec("git", ["rev-parse", "HEAD"], { cwd: at("crew"), env }).stdout };
}

type Runner = {
  root: string;
  env: Env;
  git: (args: string[], o?: RunOpts) => RunResult;
  script: (args: string[], o?: RunOpts) => RunResult;
};

function makeWorkdir(fx: Runner, nameOrPath: string, init?: "clone" | string) {
  const dir = nameOrPath.startsWith("/") ? nameOrPath : join(fx.root, nameOrPath);
  const [bare, checks, verified] = [
    join(dir, "bare.git"),
    join(dir, "checks"),
    join(dir, "verified.json"),
  ];
  const mk = (allow?: boolean) => {
    const go = (sub: string, args: string[], o?: CmdOpts) => {
      const argv = [sub, "--repo", o?.repo ?? REPO, "--dir", dir];
      if (sub !== "clone") argv.push("--target", o?.target ?? "main");
      argv.push(...args, ...list(o?.extra));
      return fx.script(argv, { ...o, allowFailure: o?.allowFailure ?? allow });
    };
    return {
      clone: (o?: CmdOpts) => go("clone", [], o),
      verify: (sha: string, o?: CmdOpts) =>
        go("verify", ["--branch", o?.branch ?? "crew", "--sha", sha], o),
      push: (sha: string, o?: CmdOpts) => go("push", ["--sha", sha], o),
      confirm: (sha: string, o?: CmdOpts) => go("confirm", ["--sha", sha], o),
      cleanup: (o?: RunOpts) =>
        fx.script(["cleanup", "--dir", dir], { ...o, allowFailure: o?.allowFailure ?? allow }),
    };
  };
  const act = mk();
  if (init) act.clone();
  if (init && init !== "clone") act.verify(init);
  return {
    dir,
    bare,
    checks,
    verified,
    ...act,
    try: mk(true),
    cloneAndVerify: (sha: string, o?: CmdOpts) => (act.clone(o), act.verify(sha, o)),
    cleanGone: (o?: RunOpts) => expectRun(act.cleanup(o), { gone: dir }),
    bareGit: (args: string[], o?: RunOpts) => fx.git(["--git-dir", bare, ...args], o),
    writeVerified: (sha: string, target_sha: string) =>
      fs.writeFileSync(
        verified,
        `${JSON.stringify({ repo: REPO, ssh: false, sha, target: "main", target_sha }, null, 2)}\n`,
      ),
    forgeLoose: (t: string, p: string) => forgeLoose(bare, t, p, fx.env),
    forgeGraph: (t: string, p: string) => forgeGraph(bare, t, p, fx.env),
    isAncestor: (sha: string, extra: string[] = []) =>
      fx.git([...extra, "--git-dir", bare, "merge-base", "--is-ancestor", sha, "refs/heads/main"], {
        allowFailure: true,
      }).status,
  };
}
type Workdir = ReturnType<typeof makeWorkdir>;

/** Create an executable `git` shim prepended to `PATH` (or as the sole PATH entry when `isolated`). */
function makeGitShim(
  root: string,
  env: Env,
  name: string,
  handlers: Record<string, string>,
  isolated = false,
): Env {
  const dir = join(root, `shim-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  if (isolated) fs.cpSync(join(root, "bb"), join(dir, "bb"));
  const checks = Object.entries(handlers)
    .map(([c, a]) => `  if [ "$arg" = ${JSON.stringify(c)} ]; then ${a}; fi`)
    .join("\n");
  const pathExp = isolated ? `export PATH=${JSON.stringify(env["PATH"] ?? "")}\n` : "";
  writeExec(
    join(dir, "git"),
    `#!/bin/sh\nREAL_GIT=${JSON.stringify(REAL_GIT)}\n${pathExp}for arg in "$@"; do\n${checks}\ndone\nexec "$REAL_GIT" "$@"\n`,
  );
  return { ...env, PATH: isolated ? dir : `${dir}${delimiter}${env["PATH"] ?? ""}` };
}

/** Copy the scratch template into a fresh root with ergonomic git + direct-ship helpers. */
function makeFixture() {
  scratchTemplate ??= buildScratchTemplate();
  const root = mkTemp("captain-direct-ship-");
  fs.cpSync(scratchTemplate.root, root, { recursive: true });
  const at = (n: string) => join(root, n);
  const [storageDir, globalConfig, crewDir] = [at("storage"), at("global.gitconfig"), at("crew")];
  const [originDir, originUrl] = [at(`remotes/${REPO}.git`), `file://${at("remotes")}/${REPO}.git`];
  const env = cleanEnv(globalConfig, `file://${at("remotes")}`, storageDir);
  const writeBb = (enabled: boolean) =>
    writeExec(at("bb"), `#!/bin/sh\necho '${JSON.stringify({ enabled })}'`);
  writeBb(false);
  env.PATH = root + delimiter + env.PATH;
  const cfg = at("crew/.git/config");
  fs.writeFileSync(cfg, fs.readFileSync(cfg, "utf8").replaceAll(scratchTemplate.root, root));

  const git = (args: string[], o: RunOpts = {}) =>
    exec("git", args, { cwd: o.cwd ?? crewDir, env: o.env ?? env, allowFailure: o.allowFailure });
  const script = (args: string[], o: RunOpts = {}) =>
    exec(
      process.execPath,
      [o.scriptPath ?? SCRIPT_PATH, ...args],
      { ...o, env: o.env ?? env },
      "direct-ship.mjs",
    );
  const branch = (name: string, start?: string) =>
    git(["checkout", "-b", name, ...(start ? [start] : [])]);
  const pushBranch = (name = "crew") => git(["push", "-u", "origin", name]);
  const commit = (file: string, content: string, message: string) => {
    fs.writeFileSync(join(crewDir, file), content);
    git(["add", file]);
    git(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]).stdout;
  };
  const shim = (name: string, handlers: Record<string, string>, isolated = false) =>
    makeGitShim(root, env, name, handlers, isolated);
  const wd = (name: string, init?: "clone" | string) =>
    makeWorkdir({ root, env, git, script }, name, init);

  return {
    root,
    storageDir,
    crewDir,
    originDir,
    originUrl,
    env,
    base: scratchTemplate.base,
    writeBb,
    git,
    script,
    branch,
    pushBranch,
    commit,
    shim,
    wd,
    cloned: (name: string) => wd(name, "clone"),
    verified: (name: string, sha: string) => wd(name, sha),
    makeCrew: (file = "feat.txt", content = "ok\n", message = "task: feat", push = true) => {
      branch("crew");
      const sha = commit(file, content, message);
      if (push) pushBranch("crew");
      return sha;
    },
    pushRef: (ref: string, force = false) =>
      git(["push", ...(force ? ["--force"] : []), "origin", ref]),
    originHead: () =>
      git(["--git-dir", originDir, "rev-parse", "refs/heads/main"], { cwd: root }).stdout,
    setMain: (sha: string) =>
      git(["--git-dir", originDir, "update-ref", "refs/heads/main", sha], { cwd: root }),
    writeGlobalConfig: (extra = "") => fs.writeFileSync(globalConfig, `${BASE_GITCONFIG}${extra}`),
    rejectHook: (msg: string) =>
      writeExec(
        join(originDir, "hooks", "pre-receive"),
        `#!/bin/sh\necho ${JSON.stringify(msg)} >&2\nexit 1\n`,
      ),
    failShim: (name: string, cmd: string, msg: string, code = 128) =>
      shim(name, { [cmd]: `echo ${JSON.stringify(msg)} >&2; exit ${code}` }),
    expectNoEphemeral: () =>
      expect(
        fs.readdirSync(storageDir).filter((n) => n.startsWith("captain-direct-ship-ephemeral-")),
      ).toEqual([]),
    expectNoMain: (gitDir: string) =>
      expect(
        git(["--git-dir", gitDir, "rev-parse", "--verify", "refs/heads/main"], {
          allowFailure: true,
        }).status,
      ).not.toBe(0),
  };
}

// Each case runs direct-ship.mjs end to end with real git subprocesses; the file-level timeout keeps
// them passing under load without raising the suite-wide default.
describe("captain-ship direct-ship script", { timeout: 120_000 }, () => {
  test("buildRepoUrl constructs GitHub URLs and CLI enforces --base-url, --repo, and git check-ref-format validation", () => {
    expect(buildRepoUrl("smsunarto/bb-plugins")).toBe(
      "https://github.com/smsunarto/bb-plugins.git",
    );
    expect(buildRepoUrl("smsunarto/.github")).toBe("https://github.com/smsunarto/.github.git");
    expect(buildRepoUrl("smsunarto/bb-plugins", { ssh: true })).toBe(
      "git@github.com:smsunarto/bb-plugins.git",
    );

    const fx = makeFixture();
    expect(fx.script(["--help"]).stdout).not.toContain("--base-url");
    expectFail(fx.wd("w").try.clone({ extra: ["--base-url", "file:///tmp"] }), "--base-url");

    const badRepoWd = fx.wd("bad-repo");
    for (const repo of BAD_REPOS)
      expectFail(badRepoWd.try.clone({ repo }), "invalid --repo", {
        msg: `expected ${repo} to be rejected`,
      });

    const vBase = [
      ...`verify --repo ${REPO} --dir`.split(" "),
      join(fx.root, "nonexistent"),
      "--branch",
      "crew",
      "--sha",
      "a".repeat(40),
    ];
    const verifyRef = (ref: string) =>
      fx.script([...vBase, `--target=${ref}`], { allowFailure: true });
    // Leading `-` is rejected before git check-ref-format; all other git-invalid names hit check-ref-format.
    expectFail(verifyRef("-leading"), "invalid --target");
    for (const ref of BAD_REFS)
      expectFail(verifyRef(ref), "rejected by git check-ref-format", {
        msg: `expected ref ${ref} to be rejected`,
      });
  });

  test("clone creates a temp workdir via mkdtemp, refuses existing dirs, and cleanup keeps marker when extra files remain", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("m.txt", "ok\n", "task: mkdtemp");

    // Omitting --dir creates a fresh directory under BB_THREAD_STORAGE and prints `dir: <workdir>`.
    const cl = fx.script(["clone", "--repo", REPO]);
    expect(cl.stdout).toContain("status: cloned");
    const autoDir = parseField(cl.stdout, "dir");
    expect(autoDir.startsWith(fx.storageDir)).toBe(true);
    const auto = fx.wd(autoDir);
    expect(fs.existsSync(auto.bare)).toBe(true);
    auto.verify(sha);

    // Extra file in workdir: cleanup removes clones, preserves marker, prints status: partially-cleaned.
    fs.writeFileSync(join(autoDir, "extra.log"), "kept\n");
    expectRun(auto.cleanup(), {
      out: ["status: partially-cleaned", "extra.log"],
      gone: [auto.bare, auto.checks, auto.verified],
      kept: join(autoDir, ".captain-direct-ship-workdir"),
    });
    fs.rmSync(join(autoDir, "extra.log"));
    expectRun(auto.cleanup(), { out: "status: cleaned", gone: autoDir });
    expect(auto.cleanup().stdout).toContain("status: cleaned");

    // Pre-existing empty dir is refused by clone and untouched by cleanup.
    const existing = fx.wd("preexisting-empty");
    fs.mkdirSync(existing.dir);
    expectFail(existing.try.clone(), "already exists", { kept: existing.dir });
    expectFail(existing.try.cleanup(), "was not created by direct-ship.mjs", {
      kept: existing.dir,
    });

    // Foreign directory with bare.git and checks/ (no marker): refused by clone, verify, push, and cleanup.
    const foreign = fx.wd("foreign-project");
    for (const d of [foreign.checks, foreign.bare]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(join(foreign.checks, "keep.txt"), "important\n");
    foreign.writeVerified(sha, sha);
    expectFail(foreign.try.clone());
    expectFail(foreign.try.push(sha));
    fs.rmSync(foreign.checks, { recursive: true });
    expectFail(foreign.try.verify(sha), undefined, { kept: foreign.bare });
    expectFail(foreign.try.cleanup(), undefined, { kept: foreign.bare });

    // A symlink pointing at a real script workdir is also refused by cleanup.
    const real = fx.cloned("real-workdir");
    const sym = fx.wd("symlink-workdir");
    fs.symlinkSync(real.dir, sym.dir);
    expectFail(sym.try.cleanup(), undefined, { kept: real.bare });
    real.cleanGone();

    // Unstatable parent paths (ENOTDIR / EACCES) still treat the workdir as absent on cleanup.
    const notDir = join(fx.root, "not-a-dir");
    fs.writeFileSync(notDir, "x");
    expectRun(fx.wd(join(notDir, "work")).cleanup(), { out: "status: cleaned" });
    const priv = join(fx.root, "private-parent");
    fs.mkdirSync(priv);
    fs.chmodSync(priv, 0o000);
    try {
      expectRun(fx.wd(join(priv, "work")).cleanup(), { out: "status: cleaned" });
    } finally {
      fs.chmodSync(priv, 0o700);
    }
  });

  test("the script's bare blobless clone excludes refs/replace while --mirror imports it", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("feature.ts", "export const ok = 1;\n", "task: feature");
    fx.branch("evil-branch", fx.base);
    fx.pushRef(
      `${fx.commit("backdoor.ts", "export const evil = true;\n", "task: feature")}:refs/replace/${sha}`,
    );
    expect(fx.git(["--git-dir", fx.originDir, "for-each-ref", "refs/replace"]).stdout).toContain(
      `refs/replace/${sha}`,
    );

    const w = fx.cloned("ship-run");
    const missing = w
      .bareGit(["rev-list", "--objects", "--all", "--missing=print"])
      .stdout.split("\n");
    expect(missing.filter((l) => l.startsWith("?")).length).toBeGreaterThan(0);
    expect(w.bareGit(["for-each-ref", "refs/replace"]).stdout).toBe("");
    expect(
      w.bareGit(["config", "--get-all", "remote.origin.fetch"], { allowFailure: true }).stdout,
    ).toBe("");
    expect(w.bareGit(["rev-parse", "--is-shallow-repository"]).stdout).toBe("false");

    // Control: --mirror imports refs/replace/* from origin, which is why the script never uses it.
    const mirror = join(fx.root, "mirror.git");
    fx.git(["clone", "--mirror", fx.originUrl, mirror]);
    expect(fx.git(["-C", mirror, "for-each-ref", "refs/replace"]).stdout).toContain(
      `refs/replace/${sha}`,
    );
    w.cleanGone();
  });

  test("rewritten crew fetch refspec and annotated tag replace ref cannot hijack direct ship end to end", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("feature.ts", "export const ok = 1;\n", "task: add feature");

    // Crew pushes an annotated tag `rep/<sha>` pointing at an unreviewed commit and adds a fetch refspec.
    fx.branch("evil-work", fx.base);
    const evil = fx.commit("backdoor.ts", "export const pwn = true;\n", "evil commit");
    for (const cmd of [
      `tag -a rep/${sha} -m hide ${evil}`,
      `push origin refs/tags/rep/${sha}`,
      `tag -d rep/${sha}`,
      "checkout crew",
      "branch -D evil-work",
      "config --add remote.origin.fetch +refs/tags/rep/*:refs/replace/*",
      "fetch origin",
    ])
      fx.git(cmd.split(" "));
    expect(fx.git(["rev-parse", `${sha}^{commit}`]).stdout).toBe(evil);

    const w = fx.wd("ship-h1");
    expectRun(w.cloneAndVerify(sha), {
      out: ["status: ready", "task: add feature"],
      notOut: "evil commit",
      kept: join(w.checks, "feature.ts"),
      gone: join(w.checks, "backdoor.ts"),
    });
    expect(w.push(sha).stdout).toContain("status: pushed");
    fx.expectNoEphemeral();
    expectRun(w.confirm(sha), { out: ["status: confirmed", `target_sha: ${sha}`] });
    fx.expectNoEphemeral();
    w.cleanGone();
    expect(fx.originHead()).toBe(sha);
  });

  test("a remote branch literally named <sha> stops on ambiguous warning, and ^{commit} still lands <sha> if warnings are off", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("ok.txt", "ok\n", "task: ok");
    const evil = fx.commit("evil.txt", "evil\n", "evil");
    fx.pushRef(`${evil}:refs/heads/${sha}`);

    // Default config: git emits an `ambiguous` warning and the script stops before pushing.
    const w1 = fx.cloned("ship-ambig");
    const stopped = w1.try.verify(sha);
    expect(stopped.status).not.toBe(0);
    expect(stopped.stderr).toMatch(/ambiguous/iu);
    w1.cleanup();

    // Even if ambiguity warnings are suppressed in global config, `^{commit}` resolves `<sha>` as an object.
    fx.writeGlobalConfig(
      "[core]\n\twarnAmbiguousRefs = false\n[advice]\n\tobjectNameWarning = false\n",
    );
    const w2 = fx.verified("ship-peel", sha);
    w2.push(sha);
    expect(fx.originHead()).toBe(sha);

    // Control: pushing bare `<sha>` (without `^{commit}`) resolves refs/heads/<sha> and lands EVIL.
    fx.setMain(fx.base);
    fx.git(["--no-replace-objects", "-C", w2.bare, "push", "origin", `${sha}:refs/heads/main`]);
    expect(fx.originHead()).toBe(evil);
    w2.cleanup();
  });

  test("a shallow file in the crew repo cannot hide a side-branch commit from verify's commit list", () => {
    const fx = makeFixture();
    fx.branch("side", fx.base);
    fx.commit("e1.txt", "hidden\n", "E1 hidden");
    const e2 = fx.commit("e2.txt", "e2\n", "E2 tip");
    fx.branch("crew", fx.base);
    fx.commit("c1.txt", "c1\n", "C1 task");
    fx.git(["merge", "--no-ff", "side", "-m", "M merge"]);
    const mergeSha = fx.git(["rev-parse", "HEAD"]).stdout;
    fx.pushBranch();

    // Confirm the shallow boundary hides E1 in the crew repo.
    fs.writeFileSync(
      join(fx.crewDir, fx.git(["rev-parse", "--git-path", "shallow"]).stdout),
      `${e2}\n`,
    );
    expect(
      fx.git(["log", "--format=%s", `refs/remotes/origin/main..${mergeSha}`]).stdout.split("\n"),
    ).not.toContain("E1 hidden");

    // direct-ship.mjs verify lists all four commits including E1.
    const w = fx.wd("ship-shallow");
    expectRun(w.cloneAndVerify(mergeSha), { out: ["M merge", "C1 task", "E2 tip", "E1 hidden"] });
    w.cleanup();
  });

  test("commit subjects escape C0/C1 controls and Unicode bidi overrides/isolates", () => {
    expect(escapeControlChars("ok\t\r\n\x00\x07\x1b[31m\x7f\u009b31m\u202e\u2066\u2069")).toBe(
      "ok\\t\\r\\n\\x00\\x07\\x1b[31m\\x7f\\x9b31m\\u202e\\u2066\\u2069",
    );
    const fx = makeFixture();
    fx.branch("crew");
    fs.writeFileSync(join(fx.crewDir, "ctrl.txt"), "ctrl\n");
    fx.git(["add", "ctrl.txt"]);
    const msgFile = join(fx.root, "ctrl-msg.txt");
    fs.writeFileSync(
      msgFile,
      "hidden unreviewed\rtask \x1b[31m\x07\x7f\u009b31m\u202erev\u2066iso",
    );
    fx.git(["commit", "--cleanup=verbatim", "-F", msgFile]);
    const sha = fx.git(["rev-parse", "HEAD"]).stdout;
    fx.pushBranch();

    const w = fx.wd("ship-ctrl");
    const { stdout } = w.cloneAndVerify(sha);
    expect(stdout).toContain(
      "hidden unreviewed\\rtask \\x1b[31m\\x07\\x7f\\x9b31m\\u202erev\\u2066iso",
    );
    const isUnsafe = (c: number) =>
      (c < 0x20 && c !== 0x0a) ||
      (c >= 0x7f && c <= 0x9f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069);
    expect(Array.from(stdout, (ch) => ch.charCodeAt(0)).some(isUnsafe)).toBe(false);
    w.cleanup();
  });

  test("decoy ls-remote ref, benign 'ambiguous' messages, symlinked script dir, and maintenance mode", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew(
      "note.txt",
      "clarify\n",
      "fix: clarify ambiguous wording that matches more than one case",
    );
    fx.pushRef(`${sha}:refs/heads/a/refs/heads/main`);
    expect(fx.git(["ls-remote", fx.originUrl, "refs/heads/main"]).stdout.split("\n")).toHaveLength(
      2,
    );
    writeExec(
      join(fx.originDir, "hooks", "post-receive"),
      "#!/bin/sh\necho \"warning: refname 'main' is ambiguous\" >&2\nexit 0\n",
    );

    const wMaint = fx.verified("maintenance", sha);
    fx.writeBb(true);
    expectErr(wMaint.try.push(sha), "maintenance");
    fx.writeBb(false);
    wMaint.cleanup();

    const linkDir = join(fx.root, "linked scripts %20 dir");
    fs.symlinkSync(dirname(SCRIPT_PATH), linkDir);
    const scriptPath = join(linkDir, "direct-ship.mjs");
    const wLink = fx.wd("ship-symlink");
    expectRun(wLink.clone({ scriptPath }), { out: "status: cloned", kept: wLink.bare });
    expectFail(fx.wd("unused").try.clone({ repo: "not-a-repo", scriptPath }), "invalid --repo");
    expectRun(wLink.cleanup({ scriptPath }), { out: "status: cleaned", gone: wLink.dir });

    const w = fx.wd("ambiguous-workdir");
    expectRun(w.cloneAndVerify(sha), { out: ["status: ready", "ambiguous wording"] });
    expect(w.push(sha).stdout).toContain("status: pushed");
    expectRun(w.confirm(sha), { out: ["status: confirmed", `target_sha: ${sha}`] });
    w.cleanup();
    expect(fx.originHead()).toBe(sha);
  });

  test("global core.hooksPath and core.fsmonitor scripts do not fire during script runs, while controls fire both", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("a.txt", "a\n", "task: a");
    const [hooksDir, hookLog, fsmLog] = [
      join(fx.root, "hooks"),
      join(fx.root, "hooks.log"),
      join(fx.root, "fsmonitor.log"),
    ];
    fs.mkdirSync(hooksDir);
    for (const name of ["pre-push", "post-checkout", "post-index-change", "reference-transaction"])
      writeExec(join(hooksDir, name), `#!/bin/sh\necho "${name}:$PWD" >> "${hookLog}"\n`);
    const fsm = writeExec(
      join(fx.root, "fsmonitor.sh"),
      `#!/bin/sh\necho "fsmonitor:$PWD" >> "${fsmLog}"\nprintf '/\\0'\n`,
    );
    fx.writeGlobalConfig(
      `[core]\n\thooksPath = ${hooksDir}\n\tfsmonitor = ${fsm}\n\tfsmonitorHookVersion = 1\n`,
    );

    const w = fx.verified("ship-hooks", sha);
    w.push(sha);
    w.confirm(sha);
    const linesOf = (p: string) =>
      fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean) : [];
    const clientHooks = () => linesOf(hookLog).filter((l) => !l.endsWith(`:${fx.originDir}`));
    expect(clientHooks()).toEqual([]);
    expect(linesOf(fsmLog)).toEqual([]);

    // Control without the script's `-c` overrides: clone, checkout, and push fire hooks and fsmonitor.
    fx.setMain(fx.base);
    const control = join(fx.root, "control-checks");
    fx.git(["clone", "--no-checkout", fx.originUrl, control]);
    fx.git(["-C", control, "checkout", "--detach", `${sha}^{commit}`]);
    fx.git(["-C", w.bare, "push", "origin", `${sha}^{commit}:refs/heads/main`]);
    const fired = clientHooks();
    for (const prefix of ["post-checkout:", "reference-transaction:", "pre-push:"])
      expect(fired.some((l) => l.startsWith(prefix))).toBe(true);
    expect(linesOf(fsmLog).some((l) => l.startsWith(`fsmonitor:${control}`))).toBe(true);
    w.cleanup();
  });

  test("crew repo includeIf pushurl is ignored; global insteadOf, pushInsteadOf, multi-line push URLs, and post-verify push URL changes are refused", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("item.txt", "item\n", "task: item");
    const evilOrigin = join(fx.root, "evil-origin.git");
    fx.git(["init", "--bare", "-b", "main", evilOrigin]);
    const inc = join(fx.root, "worktree-override.gitconfig");
    fs.writeFileSync(inc, `[remote "origin"]\n\tpushurl = file://${evilOrigin}\n`);
    fx.git(["config", "includeIf.gitdir:**/worktrees/**.path", inc]);

    const linkedWt = join(fx.root, "worktrees", "ship-wt");
    fs.mkdirSync(dirname(linkedWt));
    fx.git(["worktree", "add", "--detach", linkedWt, sha]);
    expect(fx.git(["-C", linkedWt, "remote", "get-url", "--push", "--all", "origin"]).stdout).toBe(
      `file://${evilOrigin}`,
    );

    // Running even from inside the poisoned crew worktree ignores its config and lands on real origin.
    const w = fx.wd("ship-isolated");
    const inWt = { cwd: linkedWt };
    w.cloneAndVerify(sha, inWt);
    w.push(sha, inWt);
    w.confirm(sha, inWt);
    w.cleanup(inWt);
    expect(fx.originHead()).toBe(sha);
    fx.expectNoMain(evilOrigin);
    fx.setMain(fx.base);

    const pushInsteadOf = `[url "file://${evilOrigin}"]\n\tpushInsteadOf = ${fx.originUrl}\n`;
    // 1 & 2. Global `insteadOf` + `pushInsteadOf`, and `pushInsteadOf` alone.
    for (const [name, cfg, err] of [
      [
        "ship-rewritten",
        `[url "file://${evilOrigin}"]\n\tinsteadOf = ${fx.originUrl}\n[url "${fx.originUrl}"]\n\tpushInsteadOf = ${fx.originUrl}\n`,
        "remote get-url --all origin",
      ],
      ["ship-push-rewritten", pushInsteadOf, "remote get-url --push --all origin"],
    ] as const) {
      fx.writeGlobalConfig(cfg);
      const wt = fx.wd(name);
      expectFail(wt.try.clone(), err, { gone: wt.dir });
    }
    fx.writeGlobalConfig();

    // 3. Multi-line `get-url --push --all` where line 0 still equals originUrl: fails the one-line rule.
    const wMulti = fx.cloned("ship-multi-url");
    for (const u of [fx.originUrl, `file://${evilOrigin}`])
      wMulti.bareGit(["remote", "set-url", "--add", "--push", "origin", u]);
    expectFail(wMulti.try.verify(sha), "remote get-url --push --all origin", { gone: wMulti.dir });

    // 4. Push re-checks origin URLs on its fresh ephemeral bare clone even after verify succeeded.
    const wPush = fx.verified("ship-push-recheck", sha);
    fx.writeGlobalConfig(pushInsteadOf);
    expectFail(wPush.try.push(sha), "remote get-url --push --all origin", { gone: wPush.dir });
    fx.expectNoEphemeral();
    expect(fx.originHead()).toBe(fx.base);
    fx.expectNoMain(evilOrigin);
  });

  test("cleanEnv preserves GIT_CONFIG_COUNT credential helpers while stripping repo-pointing GIT_* vars", async () => {
    const fx = makeFixture();
    const w = fx.wd("ship-stripped-env");
    const bogus = join(fx.root, "bogus.git");
    const env = { ...fx.env, GIT_DIR: bogus, GIT_WORK_TREE: join(fx.root, "bogus-wt") };
    expect(w.clone({ env }).stdout).toContain("status: cloned");
    w.cleanup();

    const helperLog = join(fx.root, "cred-helper.log");
    const server = createServer(
      (_q, res) => void res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end(),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const credDir = join(fx.root, "ship-cred");
      const credEnv = {
        ...fx.env,
        [TEST_BASE_URL_ENV]: `http://127.0.0.1:${port}`,
        GIT_DIR: bogus,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: `!sh -c 'echo invoked >> "${helperLog}"'`,
      };
      const res = await new Promise<RunResult>((resolveRes, rejectRes) => {
        const argv = [SCRIPT_PATH, "clone", "--repo", REPO, "--dir", credDir];
        const child = spawn(process.execPath, argv, {
          env: credEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let [out, err] = ["", ""];
        child.stdout.setEncoding("utf8").on("data", (c: string) => void (out += c));
        child.stderr.setEncoding("utf8").on("data", (c: string) => void (err += c));
        child
          .on("error", rejectRes)
          .on("close", (code) => resolveRes(finish("clone", code, out, err, true)));
      });
      expectFail(res, undefined, { kept: helperLog, gone: credDir });
      expect(fs.readFileSync(helperLog, "utf8")).toContain("invoked");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  test("push enforces verified repo/ssh/sha/target without deleting on typo, distinguishes target-moved (5) vs not-fast-forward (3), reports refused (1), and reports already-landed on rerun", () => {
    const fx = makeFixture();
    fx.branch("crew");
    const [c1, c2] = [
      fx.commit("c1.txt", "1\n", "task: step 1"),
      fx.commit("c2.txt", "2\n", "task: step 2"),
    ];
    fx.pushBranch();

    // 1. push before verify is refused without deleting bare.git.
    const wUnv = fx.cloned("ship-unverified");
    expectErr(wUnv.try.push(c2), "verified.json", { kept: wUnv.bare });
    wUnv.cleanup();

    // 2. push with mistyped --repo, --ssh, --sha, or --target fails without destroying verified workdir.
    const wMis = fx.verified("ship-mismatch", c2);
    for (const [sha, opts] of [
      [c2, { repo: "smsunarto/other-repo" }],
      [c2, { extra: ["--ssh"] }],
      [c1, {}],
      [c2, { target: "other" }],
    ] as const)
      expectErr(wMis.try.push(sha, opts), "does not match verified", {
        kept: [wMis.bare, wMis.checks],
      });
    expect(fs.existsSync(wMis.verified)).toBe(true);
    wMis.cleanup();

    const blockedPush = (name: string, mutate: () => RunOpts | void, exp: Outcome) => {
      const w = fx.verified(name, c2);
      expectRun(w.try.push(c2, mutate() ?? undefined), { ...exp, gone: w.dir });
      fx.expectNoEphemeral();
    };
    // 3a. Target advances to c1 (ancestor of c2): exit 5 (`status: target-moved`).
    blockedPush(
      "ship-moved-ancestor",
      () => void fx.setMain(c1),
      exitOut(5, ["status: target-moved", `target_sha: ${c1}`, `verified_target_sha: ${fx.base}`]),
    );
    expect(fx.originHead()).toBe(c1);

    // 3b. Target moves to a diverging commit: exit 3 (`status: not-fast-forward`).
    fx.setMain(fx.base);
    fx.branch("diverge", fx.base);
    const diverge = fx.commit("diverge.txt", "d\n", "diverging commit");
    fx.git(["checkout", "crew"]);
    blockedPush(
      "ship-moved-diverge",
      () => void fx.pushRef(`${diverge}:refs/heads/main`),
      exitOut(3, "status: not-fast-forward"),
    );

    // 3c. Target moved AND pre-push ls-remote fails: exit 1 on stderr, NOT landing-uncertain.
    fx.setMain(fx.base);
    const lsErr = fx.failShim(
      "fail-ls-remote-pre-push",
      "ls-remote",
      "simulated ls-remote failure",
    );
    blockedPush(
      "ship-pre-push-fail",
      () => (fx.setMain(c1), { env: lsErr }),
      errOut("simulated ls-remote failure", { notOut: "landing-uncertain" }),
    );

    // 3d. Remote pre-receive hook rejects push: exit 1 with `status: refused`.
    fx.setMain(fx.base);
    const hook = fx.rejectHook("protected branch rule");
    blockedPush("ship-refused", () => {}, exitOut(1, "status: refused"));
    fs.rmSync(hook);

    // 4. Lost-response rerun reports already-landed (even after another commit lands on top).
    const wRerun = fx.verified("ship-rerun", c2);
    expect(wRerun.push(c2).stdout).toContain("status: pushed");
    expect(wRerun.push(c2).stdout).toContain("status: already-landed");
    fx.expectNoEphemeral();
    fx.pushRef(`${fx.commit("later.txt", "later\n", "later commit")}:refs/heads/main`);
    expect(wRerun.push(c2).stdout).toContain("status: already-landed");
    expect(wRerun.confirm(c2).stdout).toContain("status: confirmed");
    fx.expectNoEphemeral();
    wRerun.cleanGone();
  });

  test("verify preserves workdir on argument mistakes, emits stale-clone (6), enforces both local and remote crew-at-sha, and cleans up after checks/ exists", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("one.txt", "1\n", "task: one", false);

    // 1a. Argument mistakes preserve the workdir; unpushed crew branch exits 2 (`crew-branch-missing`).
    const w = fx.cloned("ship-lifecycle");
    for (const [opts, err] of [
      [{ target: "mian" }, "refs/heads/mian"],
      [{ repo: "smsunarto/other-repo" }, "does not match cloned workdir"],
      [{ extra: ["--ssh"] }, "does not match cloned workdir"],
    ] as const)
      expectErr(w.try.verify(sha, opts), err, { kept: w.bare });
    expectExit(w.try.verify(sha), 2, "status: crew-branch-missing", { gone: w.dir });

    const verifyRemoved = (
      name: string,
      vSha: string,
      after: () => RunOpts | void,
      exp: Outcome,
    ) => {
      const wt = fx.cloned(name);
      expectRun(wt.try.verify(vSha, after() ?? undefined), {
        ...exp,
        gone: [wt.dir, ...list(exp.gone)],
      });
    };

    // 1b. Crew branch pushed AFTER clone: exit 6 (`stale-clone`).
    verifyRemoved(
      "ship-pushed-after-clone",
      sha,
      () => void fx.pushBranch(),
      exitOut(6, ["status: stale-clone", `remote_sha: ${sha}`]),
    );

    // 1c. Local and remote halves of crew-at-<sha> check + mistyped --sha preserving workdir.
    const sha2 = fx.commit("two.txt", "2\n", "task: two");
    fx.pushRef(`${sha2}:refs/heads/aux-sha2`);
    verifyRemoved(
      "ship-local-crew-stale",
      sha2,
      () => void fx.pushRef(`${sha2}:refs/heads/crew`),
      errOut(`is not at ${sha2}`),
    );
    const wWrong = fx.cloned("ship-wrong-crew-sha");
    expectErr(wWrong.try.verify(sha), `is not at ${sha}`, { kept: wWrong.bare });
    wWrong.cleanup();
    fx.pushRef(`${sha}:refs/heads/crew`, true);
    verifyRemoved(
      "ship-remote-crew-moved",
      sha,
      () => void fx.pushRef(`${sha2}:refs/heads/crew`),
      errOut(`is not at ${sha}`),
    );
    fx.pushRef(`${sha}:refs/heads/crew`, true);
    fx.pushRef(":refs/heads/aux-sha2");

    // 1d. Target moves after clone before verify: fails local-vs-ls-remote comparison.
    verifyRemoved("ship-target-mismatch", sha, () => void fx.setMain(sha2), errOut("mismatch"));
    fx.setMain(fx.base);

    // 1d-ii. Target moves between Check 1 (ls-remote) and verify's fresh clone: exit 6 (`stale-clone`).
    const stamp = join(fx.root, "verify-target-race.stamp");
    const raceEnv = fx.shim("verify-target-race", {
      "ls-remote": `if [ ! -e ${JSON.stringify(stamp)} ]; then touch ${JSON.stringify(stamp)}; "$REAL_GIT" "$@"; rc=$?; "$REAL_GIT" --git-dir ${JSON.stringify(fx.originDir)} update-ref refs/heads/main ${JSON.stringify(sha2)}; exit $rc; fi`,
    });
    const raceOut = ["status: stale-clone", "ref: refs/heads/main", `remote_sha: ${sha2}`];
    verifyRemoved("ship-target-race", sha, () => ({ env: raceEnv }), exitOut(6, raceOut));
    fx.expectNoEphemeral();
    fx.setMain(fx.base);

    // 1d-iii. Missing bare clone advises "cleanup, then clone" (not "run clone first") for verify and push.
    for (const [name, verifiedFirst] of [
      ["ship-missing-bare-verify", false],
      ["ship-missing-bare-push", true],
    ] as const) {
      const wt = verifiedFirst ? fx.verified(name, sha) : fx.cloned(name);
      fs.rmSync(wt.bare, { recursive: true });
      expectErr(verifiedFirst ? wt.try.push(sha) : wt.try.verify(sha), "cleanup, then clone", {
        notErr: "run clone first",
      });
      expect(wt.cleanup().stdout).toContain("status: cleaned");
      expect(wt.clone().stdout).toContain("status: cloned");
      wt.cleanup();
    }

    // 1e. Verify failing AFTER `checks/` was created removes `checks/`, `bare.git`, and `<workdir>`.
    const failDir = join(fx.root, "ship-fail-after-checks");
    verifyRemoved(
      "ship-fail-after-checks",
      sha,
      () => ({ env: fx.failShim("fail-checkout", "checkout", "simulated checkout failure", 1) }),
      errOut("simulated checkout failure", {
        gone: [join(failDir, "checks"), join(failDir, "bare.git")],
      }),
    );

    // 2. Confirm before push fails ancestor check, cleans ephemeral clone, leaves workdir intact.
    w.clone();
    expectErr(w.try.confirm(sha), "is not an ancestor", {
      notOut: "status: confirmed",
      kept: w.bare,
    });
    fx.expectNoEphemeral();

    // Full verify -> push -> confirm -> cleanup succeeds.
    expect(w.verify(sha).stdout).toContain("status: ready");
    w.push(sha);
    w.confirm(sha);
    w.cleanup();

    // Fresh clone's verify reports already-landed without creating `checks`, and refuses a second verify.
    w.clone();
    expectRun(w.verify(sha), { out: "status: already-landed", gone: w.checks });
    expectErr(w.try.verify(sha), "verify already ran", { out: "", kept: w.bare });
    w.cleanup();

    // 3. A crew branch behind moved main gets status: not-fast-forward (exit 3) without creating `checks`.
    fx.branch("stale-crew", fx.base);
    const staleSha = fx.commit("stale.txt", "stale\n", "task: stale");
    fx.pushBranch("stale-crew");
    w.clone();
    expectExit(w.try.verify(staleSha, { branch: "stale-crew" }), 3, "status: not-fast-forward", {
      gone: w.dir,
    });
  });

  test("mutations in bare.git during checks (loose-object forge, commit-graph forge, core.sshCommand, grafts) cannot make push or confirm fake a landing", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("feat.txt", "feat\n", "task: feat");
    const expectBlocked = (w: Workdir, status: number, out: string) => {
      expectRun(w.try.push(sha), { status, out, notOut: "status: already-landed" });
      expectErr(w.try.confirm(sha), undefined, { notOut: "status: confirmed" });
    };

    // Vector (a): loose-object forge + tampered verified.json target_sha + push.gpgSign=true.
    const wLoose = fx.verified("ship-loose-forge", sha);
    wLoose.forgeLoose(fx.base, sha);
    expect(wLoose.isAncestor(sha)).toBe(0);
    wLoose.bareGit(["config", "push.gpgSign", "true"]);
    wLoose.writeVerified(sha, "0".repeat(40));
    expectBlocked(wLoose, 5, "status: target-moved");
    expect(fx.originHead()).toBe(fx.base);

    // Vector (b): commit-graph forge + pre-receive rejection on origin.
    const hook = fx.rejectHook("rejected for test");
    const wGraph = fx.verified("ship-graph-forge", sha);
    wGraph.forgeGraph(fx.base, sha);
    expect(wGraph.isAncestor(sha)).toBe(0);
    expect(wGraph.isAncestor(sha, ["-c", "core.commitGraph=false"])).toBe(1);
    expectBlocked(wGraph, 1, "status: refused");

    // Vector (c): core.sshCommand planted in bare.git config is never executed.
    const fakeSshLog = join(fx.root, "fake-ssh.log");
    const fakeSsh = writeExec(
      join(fx.root, "fake-ssh.sh"),
      `#!/bin/sh\necho "invoked:$*" >> "${fakeSshLog}"\nexit 99\n`,
    );
    const wSsh = fx.verified("ship-ssh-config-forge", sha);
    wSsh.bareGit(["config", "core.sshCommand", fakeSsh]);
    wSsh.bareGit(["remote", "set-url", "origin", "ssh://example/repo.git"]);
    expectBlocked(wSsh, 1, "status: refused");
    expect(fs.existsSync(fakeSshLog)).toBe(false);
    fs.rmSync(hook);

    // Vector (d): second verify on the same workdir is refused even after removing checks/ and verified.json.
    const wRerun = fx.verified("ship-rerun-verify-forge", sha);
    wRerun.forgeLoose(fx.base, sha);
    expect(wRerun.isAncestor(sha)).toBe(0);
    const verifyRefused = () =>
      expectErr(wRerun.try.verify(sha), "verify already ran", { out: "" });
    verifyRefused();
    fs.rmSync(wRerun.checks, { recursive: true });
    verifyRefused();
    fs.rmSync(wRerun.verified);
    expectErr(wRerun.try.push(sha), "run cleanup, then clone and verify again", {
      notErr: "run verify before push",
    });
    verifyRefused();
    expect(fs.existsSync(wRerun.bare)).toBe(true);
    expect(fx.originHead()).toBe(fx.base);
    wRerun.cleanup();

    // First verify after forging bare.git cannot fake `already-landed`.
    const wFirst = fx.cloned("ship-first-verify-forge");
    wFirst.forgeLoose(fx.base, sha);
    expect(wFirst.try.verify(sha).stdout).not.toContain("status: already-landed");
    wFirst.cleanup();

    // Invalid verified.json advises cleanup + re-clone.
    const wInvalid = fx.cloned("ship-invalid-verified");
    fs.writeFileSync(wInvalid.verified, "{}\n");
    expectErr(wInvalid.try.push(sha), "run cleanup, then clone and verify again");
    wInvalid.cleanup();

    // Defense in depth: verify refuses grafts, shallow, and alternates planted in bare.git.
    for (const rel of ["info/grafts", "shallow", "objects/info/alternates"]) {
      const wt = fx.cloned(`ship-defense-${rel.replaceAll("/", "-")}`);
      const target = join(wt.bare, rel);
      fs.mkdirSync(dirname(target), { recursive: true });
      fs.writeFileSync(target, `${fx.base} ${sha}\n`);
      expectFail(wt.try.verify(sha), rel, { gone: wt.dir });
    }
    fx.expectNoEphemeral();
  });

  test("post-push fetch failures emit status: landing-uncertain (exit 4) keeping workdir and ephemeral_dir, and confirm catches clone-vs-ls-remote mismatch", () => {
    const fx = makeFixture();
    const sha = fx.makeCrew("ship.txt", "ship\n", "task: ship");
    const expectUncertain = (
      w: Workdir,
      res: RunResult,
      o: { out?: string; stderr?: boolean; verified?: boolean; clean?: boolean } = {},
    ) => {
      const eph = parseField(res.stdout, "ephemeral_dir");
      expectRun(res, {
        status: 4,
        out: o.out ? ["status: landing-uncertain", o.out] : "status: landing-uncertain",
        ...(o.stderr !== false && { err: "" }),
        kept: [eph, w.bare, ...(o.verified ? [w.verified] : [])],
      });
      if (o.clean !== false) fx.wd(eph).cleanGone();
      return eph;
    };

    // 1. Lost push response + follow-up fetch fails: exit 4 (`landing-uncertain`), keeps workdir + ephemeral_dir.
    const w = fx.verified("ship-lost-push", sha);
    const lostEnv = fx.shim("lost-push-fetch-fail", {
      push: '"$REAL_GIT" "$@"; echo "connection reset after push" >&2; exit 128',
      fetch: 'echo "network unreachable on fetch" >&2; exit 128',
    });
    expectUncertain(w, w.try.push(sha, { env: lostEnv }), { verified: true });
    expect(fx.originHead()).toBe(sha);

    // 2. Confirm when fresh clone fails: exit 4 (`landing-uncertain`), preserves workdir.
    expectUncertain(
      w,
      w.try.confirm(sha, {
        env: fx.failShim("confirm-clone-fail", "clone", "transient network error"),
      }),
    );

    // 3. Confirm when origin target moves between `clone` and `ls-remote`.
    const raceEnv = fx.shim("confirm-clone-race", {
      clone: `"$REAL_GIT" "$@"; rc=$?; "$REAL_GIT" --git-dir ${JSON.stringify(fx.originDir)} update-ref refs/heads/main ${JSON.stringify(fx.base)}; exit $rc`,
    });
    expectUncertain(w, w.try.confirm(sha, { env: raceEnv }), {
      out: "mismatch after fetch",
      stderr: false,
    });
    fx.setMain(sha);
    expect(w.confirm(sha).stdout).toContain("status: confirmed");
    fx.expectNoEphemeral();
    w.cleanGone();

    // 4. Git spawn errors (ENOENT) inside push: pre-push (exit 1 + rollback), at-push (exit 4), post-push (exit 4).
    fx.setMain(fx.base);
    const pushSpawn = (name: string, handlers: Record<string, string>) => {
      const wt = fx.verified(`ship-${name}`, sha);
      return { wt, res: wt.try.push(sha, { env: fx.shim(name, handlers, true) }) };
    };
    const pre = pushSpawn("spawn-err-pre-push", { "check-ref-format": SELF_DELETE_GIT });
    expectErr(pre.res, "failed to execute git", { out: "", gone: pre.wt.dir });
    fx.expectNoEphemeral();

    const at = pushSpawn("spawn-err-at-push", { "merge-base": SELF_DELETE_GIT });
    expectUncertain(at.wt, at.res, { out: "failed to execute git" });
    at.wt.cleanup();

    const post = pushSpawn("spawn-err-post-push", {
      push: '"$REAL_GIT" "$@"; rm -f "$0"; echo "connection reset" >&2; exit 128',
    });
    const postEph = expectUncertain(post.wt, post.res, {
      out: "failed to execute git",
      verified: true,
      clean: false,
    });
    expect(fx.originHead()).toBe(sha);
    expect(post.wt.confirm(sha).stdout).toContain("status: confirmed");
    fx.wd(postEph).cleanup();
    post.wt.cleanup();
    fx.expectNoEphemeral();
  });
});
