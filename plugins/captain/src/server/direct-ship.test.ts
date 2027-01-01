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
  escapeControlChars,
  TEST_BASE_URL_ENV,
} from "../../skills/captain-ship/scripts/direct-ship.mjs";

const SCRIPT_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../skills/captain-ship/scripts/direct-ship.mjs",
);
const REPO = "smsunarto/demo-repo";
const BASE_GITCONFIG = "[user]\n\tname = Test\n\temail = test@example.com\n";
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
});
