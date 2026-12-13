#!/usr/bin/env node
// @ts-check
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const TEST_BASE_URL_ENV = "CAPTAIN_DIRECT_SHIP_TEST_BASE_URL";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const REF_RE = /^[A-Za-z0-9._/-]+$/u;
const SHA_RE = /^[0-9a-f]{40}$/u;
const AMBIGUOUS_LINE_RE =
  /^(?:warning: refname '.+' is ambiguous\.?|(?:error|fatal): .*matches more than one\b)/imu;
const NON_FF_RE = /non-fast-forward|fetch first/iu;
const CONTROL_OR_BIDI_RE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

const VERIFIED_FILE = "verified.json";
const WORKDIR_MARKER = ".captain-direct-ship-workdir";
const WORKDIR_MARKER_KIND = "captain-direct-ship";
// Defense-in-depth checks on bare clones. `verify` (for `already-landed`), `push`, and `confirm`
// create brand-new ephemeral bare clones outside `<workdir>` so checks cannot tamper with them;
// these checks and the GIT_GRAFT_FILE / GIT_SHALLOW_FILE env pins remain as cheap defense in depth.
const FORBIDDEN_BARE_PATHS = ["info/grafts", "shallow", "objects/info/alternates"];
const NONEXISTENT_GRAFT_FILE = "/dev/null/direct-ship-no-grafts";
const NONEXISTENT_SHALLOW_FILE = "/dev/null/direct-ship-no-shallow";
const BARE_FLAGS = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null"];
const CHECKS_FLAGS = [...BARE_FLAGS, "-c", "core.fsmonitor=false"];
const STRIPPED_GIT_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_COMMON_DIR",
]);

/**
 * @typedef {{
 *   repo?: string | undefined;
 *   dir?: string | undefined;
 *   target?: string | undefined;
 *   branch?: string | undefined;
 *   sha?: string | undefined;
 *   ssh?: boolean | undefined;
 * }} CliOptions
 */
/** @typedef {{ status: number; stdout: string; stderr: string }} GitResult */
/** @typedef {{ repo: string; ssh: boolean; verified: boolean }} WorkdirMarker */
/** @typedef {{ repo: string; ssh: boolean; sha: string; target: string; target_sha: string }} VerifiedState */
/**
 * @typedef {
 *   | { ok: true; landed: boolean; targetSha: string }
 *   | { ok: false; error: string }
 * } LandedCheckResult
 */

/** Paths registered by the running subcommand to remove if `fail()` stops before completion. */
/** @type {string | null} */
let rollbackWorkdir = null;
/** @type {Set<string>} */
const rollbackPaths = new Set();
/** Fresh mkdtemp dir created by `verify`, `push`, or `confirm`, removed on every script exit except `landing-uncertain`. */
/** @type {string | null} */
let ephemeralDirToClean = null;

/** @param {string} path */
function pathExistsIncludingSymlink(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read and validate `.captain-direct-ship-workdir` inside a non-symlink directory.
 * @param {string} dir
 * @returns {WorkdirMarker | null}
 */
function readWorkdirMarker(dir) {
  try {
    const markerPath = join(dir, WORKDIR_MARKER);
    if (!lstatSync(dir).isDirectory() || !lstatSync(markerPath).isFile()) return null;
    const raw = /** @type {Record<string, unknown>} */ (
      JSON.parse(readFileSync(markerPath, "utf8"))
    );
    if (
      typeof raw !== "object" ||
      raw === null ||
      raw.kind !== WORKDIR_MARKER_KIND ||
      !isValidRepo(raw.repo) ||
      typeof raw.ssh !== "boolean" ||
      ("verified" in raw && typeof raw.verified !== "boolean")
    ) {
      return null;
    }
    return { repo: raw.repo, ssh: raw.ssh, verified: raw.verified === true };
  } catch {
    return null;
  }
}

/**
 * Write `.captain-direct-ship-workdir` payload to `dir`.
 * @param {string} dir
 * @param {{ repo: string; ssh: boolean; verified?: boolean }} data
 * @param {{ exclusive?: boolean }} [options]
 */
function writeWorkdirMarker(dir, data, { exclusive = false } = {}) {
  const payload = `${JSON.stringify({ kind: WORKDIR_MARKER_KIND, version: 1, ...data })}\n`;
  writeFileSync(join(dir, WORKDIR_MARKER), payload, exclusive ? { flag: "wx" } : undefined);
}

/**
 * Remove `dir` and its marker if no other entries remain; returns sorted remaining entries.
 * @param {string} dir
 * @returns {string[]}
 */
function removeEmptyWorkdir(dir) {
  const remaining = readdirSync(dir)
    .filter((entry) => entry !== WORKDIR_MARKER)
    .sort();
  if (remaining.length === 0) {
    rmSync(join(dir, WORKDIR_MARKER), { force: true });
    rmdirSync(dir);
  }
  return remaining;
}

/**
 * Register paths inside a verified script-owned workdir for rollback on failure.
 * Never registers paths for a directory lacking a valid `WORKDIR_MARKER`.
 * @param {string} dir
 * @param {...string} paths
 */
function registerRollback(dir, ...paths) {
  if (readWorkdirMarker(dir) === null) {
    fail(`stop: ${dir} was not created by direct-ship.mjs; refusing to modify it`);
  }
  rollbackWorkdir = dir;
  for (const path of paths) rollbackPaths.add(path);
}

function clearRollback() {
  rollbackPaths.clear();
  rollbackWorkdir = null;
}

function cleanupEphemeralDir() {
  if (ephemeralDirToClean !== null) {
    rmSync(ephemeralDirToClean, { recursive: true, force: true });
    ephemeralDirToClean = null;
  }
}

function runRollback() {
  for (const path of rollbackPaths) rmSync(path, { recursive: true, force: true });
  rollbackPaths.clear();
  if (rollbackWorkdir !== null && existsSync(rollbackWorkdir)) {
    try {
      removeEmptyWorkdir(rollbackWorkdir);
    } catch {
      // Best-effort removal of an empty temp directory created by this script.
    }
  }
  rollbackWorkdir = null;
}

/**
 * @param {string} message
 * @param {number} [code]
 * @returns {never}
 */
function fail(message, code = 1) {
  cleanupEphemeralDir();
  runRollback();
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

/**
 * Emit a structured `status:` block on stdout, optionally roll back, and exit.
 * @param {string} body
 * @param {number} code
 * @param {{ rollback?: boolean; keepEphemeral?: boolean }} [options]
 * @returns {never}
 */
function exitStatus(body, code, { rollback = true, keepEphemeral = false } = {}) {
  if (!keepEphemeral) cleanupEphemeralDir();
  if (rollback) runRollback();
  else clearRollback();
  process.stdout.write(`${body}\n`);
  process.exit(code);
}

/** @param {unknown} error */
const errMsg = (error) => (error instanceof Error ? error.message : String(error));

/**
 * @template T
 * @param {{ ok: true } & T | { ok: false; error: string }} res
 * @returns {{ ok: true } & T}
 */
function unwrap(res) {
  if (!res.ok) fail(res.error);
  return res;
}

/**
 * @param {string} reason
 * @param {string} dir
 * @returns {never}
 */
const exitLandingUncertain = (reason, dir) =>
  exitStatus(`status: landing-uncertain\nreason: ${reason}\nephemeral_dir: ${dir}`, 4, {
    rollback: false,
    keepEphemeral: true,
  });

/** @param {string} targetSha @returns {never} */
const exitAlreadyLanded = (targetSha) =>
  exitStatus(`status: already-landed\ntarget_sha: ${targetSha}`, 0, { rollback: false });

/** @param {CliOptions} opts */
function parseRepoOpts(opts) {
  const repo = assertRepo(opts.repo);
  const ssh = Boolean(opts.ssh);
  const baseUrl = process.env[TEST_BASE_URL_ENV]?.trim() || undefined;
  return { repo, ssh, url: buildRepoUrl(repo, { ssh, baseUrl }) };
}

/** @param {CliOptions} opts */
function parseTargetShaOpts(opts) {
  const { repo, ssh, url } = parseRepoOpts(opts);
  const target = assertRef(opts.target, "--target");
  const sha = assertSha(opts.sha);
  return { repo, ssh, url, target, targetRef: `refs/heads/${target}`, sha };
}

/**
 * @param {unknown} repo
 * @returns {repo is string}
 */
function isValidRepo(repo) {
  if (typeof repo !== "string" || !REPO_RE.test(repo)) return false;
  const slash = repo.indexOf("/");
  const owner = repo.slice(0, slash);
  const name = repo.slice(slash + 1);
  return (
    owner !== "." &&
    !owner.includes("..") &&
    name !== "." &&
    !name.includes("..") &&
    !/\.git$/iu.test(name)
  );
}

/** @param {unknown} repo @returns {string} */
function assertRepo(repo) {
  if (!isValidRepo(repo)) {
    fail(`invalid --repo ${JSON.stringify(repo)}: expected <owner>/<repo> (no '..', no '.git')`);
  }
  return repo;
}

/**
 * Build the clone/push URL strictly from `--repo`, never from any checkout's git config.
 * @param {string} repo
 * @param {{ ssh?: boolean | undefined; baseUrl?: string | undefined }} [options]
 * @returns {string}
 */
export function buildRepoUrl(repo, { ssh = false, baseUrl } = {}) {
  const validRepo = assertRepo(repo);
  if (baseUrl !== undefined) return `${baseUrl.replace(/\/+$/u, "")}/${validRepo}.git`;
  return ssh ? `git@github.com:${validRepo}.git` : `https://github.com/${validRepo}.git`;
}

/**
 * Escape C0/C1 control characters (< 0x20, 0x7f, 0x80-0x9f) and Unicode bidi overrides/isolates
 * (U+202A-U+202E, U+2066-U+2069) so commit subjects cannot disguise terminal output.
 * @param {string} text
 * @returns {string}
 */
export function escapeControlChars(text) {
  return text.replace(CONTROL_OR_BIDI_RE, (ch) => {
    const code = ch.charCodeAt(0);
    if (code === 0x09) return "\\t";
    if (code === 0x0a) return "\\n";
    if (code === 0x0d) return "\\r";
    return code >= 0x2000
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : `\\x${code.toString(16).padStart(2, "0")}`;
  });
}

/**
 * @param {unknown} name
 * @param {string} flag
 * @returns {string}
 */
function assertRef(name, flag) {
  if (typeof name !== "string" || !REF_RE.test(name) || name.startsWith("-")) {
    fail(`invalid ${flag} ${JSON.stringify(name)}: invalid git branch ref name`);
  }
  if (unwrap(trySpawnGitSync(["check-ref-format", `refs/heads/${name}`])).result.status !== 0) {
    fail(`invalid ${flag} ${JSON.stringify(name)}: rejected by git check-ref-format`);
  }
  return name;
}

/** @param {unknown} sha @returns {string} */
function assertSha(sha) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) {
    fail(`invalid --sha ${JSON.stringify(sha)}: expected lowercase 40-hex commit SHA`);
  }
  return sha;
}

/** @param {unknown} dir @returns {string} */
function assertDir(dir) {
  if (typeof dir !== "string" || dir.trim() === "") fail("missing required --dir <workdir>");
  return resolve(dir);
}

/**
 * Strip only repo-pointing git env vars and pin GIT_GRAFT_FILE / GIT_SHALLOW_FILE to nonexistent
 * paths as defense in depth; preserve GIT_CONFIG_COUNT/KEY_n/VALUE_n for machine git credentials.
 * @returns {NodeJS.ProcessEnv}
 */
function cleanEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!STRIPPED_GIT_ENV.has(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_GRAFT_FILE = NONEXISTENT_GRAFT_FILE;
  env.GIT_SHALLOW_FILE = NONEXISTENT_SHALLOW_FILE;
  return env;
}

/**
 * @param {string[]} args
 * @param {{ trimStdout?: boolean }} [options]
 * @returns {{ ok: true; result: GitResult } | { ok: false; error: string }}
 */
function trySpawnGitSync(args, { trimStdout = true } = {}) {
  const res = spawnSync("git", args, {
    env: cleanEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) return { ok: false, error: `failed to execute git: ${res.error.message}` };
  const rawStdout = res.stdout ?? "";
  return {
    ok: true,
    result: {
      status: res.status ?? 1,
      stdout: trimStdout ? rawStdout.trim() : rawStdout,
      stderr: (res.stderr ?? "").trim(),
    },
  };
}

/**
 * Run git while checking stderr even on exit 0 so git ambiguity lines stop the ship.
 * @param {readonly string[]} flags
 * @param {readonly string[]} args
 * @param {{ allowExit1?: boolean; trimStdout?: boolean }} [options]
 * @returns {{ ok: true; result: GitResult } | { ok: false; error: string }}
 */
function tryRunGitChecked(flags, args, { allowExit1 = false, trimStdout = true } = {}) {
  const spawned = trySpawnGitSync([...flags, ...args], { trimStdout });
  if (!spawned.ok) return spawned;
  const { result } = spawned;
  if (AMBIGUOUS_LINE_RE.test(result.stderr)) {
    return {
      ok: false,
      error: `stop: git reported ambiguous ref on ${args.join(" ")}: ${result.stderr}`,
    };
  }
  if (result.status === 0 || (allowExit1 && result.status === 1)) return { ok: true, result };
  return {
    ok: false,
    error: `git ${args.join(" ")} failed (exit ${result.status}): ${result.stderr || result.stdout}`,
  };
}

/**
 * @param {readonly string[]} flags
 * @param {readonly string[]} args
 * @param {{ allowExit1?: boolean; trimStdout?: boolean }} [options]
 * @returns {GitResult}
 */
const runGitChecked = (flags, args, options) =>
  unwrap(tryRunGitChecked(flags, args, options)).result;

/**
 * Resolve `rev` inside `bareDir`, returning `null` if absent and an error if git emits an
 * ambiguity warning or fails to spawn.
 * @param {string} bareDir
 * @param {string} rev
 * @returns {{ ok: true; sha: string | null } | { ok: false; error: string }}
 */
function tryRevParse(bareDir, rev) {
  const spawned = trySpawnGitSync([
    ...BARE_FLAGS,
    "-C",
    bareDir,
    "rev-parse",
    "--verify",
    "--quiet",
    rev,
  ]);
  if (!spawned.ok) return spawned;
  const res = spawned.result;
  if (AMBIGUOUS_LINE_RE.test(res.stderr)) {
    return { ok: false, error: `stop: git warned about ambiguous ref on ${rev}: ${res.stderr}` };
  }
  return { ok: true, sha: res.status === 0 ? res.stdout : null };
}

/** @param {string} bareDir @returns {string | null} */
function findForbiddenBareState(bareDir) {
  for (const rel of FORBIDDEN_BARE_PATHS) {
    if (pathExistsIncludingSymlink(join(bareDir, rel))) {
      return `stop: unexpected repo state in ${bareDir}: ${rel} exists`;
    }
  }
  return null;
}

/**
 * Require both fetch and push `get-url --all` to print exactly one line equal to `expectedUrl`.
 * @param {string} repoDir
 * @param {string} expectedUrl
 * @param {readonly string[]} flags
 * @returns {{ ok: true } | { ok: false; error: string }}
 */
function tryVerifyOriginUrls(repoDir, expectedUrl, flags) {
  for (const args of [
    ["-C", repoDir, "remote", "get-url", "--all", "origin"],
    ["-C", repoDir, "remote", "get-url", "--push", "--all", "origin"],
  ]) {
    const res = tryRunGitChecked(flags, args);
    if (!res.ok) return res;
    const lines = res.result.stdout === "" ? [] : res.result.stdout.split("\n");
    if (lines.length !== 1 || lines[0] !== expectedUrl) {
      return {
        ok: false,
        error: `stop: ${args.slice(2).join(" ")} in ${repoDir} returned ${JSON.stringify(lines)}, expected [${JSON.stringify(expectedUrl)}]`,
      };
    }
  }
  return { ok: true };
}

/**
 * Parse `git ls-remote origin <ref>` stdout by exact second field and require 0 or 1 match.
 * @param {string} stdout
 * @param {string} ref
 * @returns {{ ok: true; sha: string | null } | { ok: false; error: string }}
 */
function parseExactLsRemote(stdout, ref) {
  const matched = (stdout === "" ? [] : stdout.split("\n"))
    .map((line) => line.split(/\s+/u))
    .filter((parts) => parts[1] === ref)
    .map((parts) => parts[0] ?? "");
  if (matched.length > 1) {
    return { ok: false, error: `stop: ls-remote matched multiple entries for exact ref ${ref}` };
  }
  return { ok: true, sha: matched[0] ?? null };
}

/**
 * Check `targetRef` in `bareDir` against exact `ls-remote` and whether `<sha>` is an ancestor of
 * it, optionally fetching `targetRef` first. Returns without exiting so post-push/confirm callers
 * can emit `status: landing-uncertain` without rolling back.
 * @param {string} bareDir
 * @param {string} targetRef
 * @param {string} sha
 * @param {{ fetchFirst: boolean }} options
 * @returns {LandedCheckResult}
 */
function tryCheckTargetAndLanded(bareDir, targetRef, sha, { fetchFirst }) {
  const bareProblem = findForbiddenBareState(bareDir);
  if (bareProblem !== null) return { ok: false, error: bareProblem };
  if (fetchFirst) {
    const fetchRes = tryRunGitChecked(BARE_FLAGS, [
      "-C",
      bareDir,
      "fetch",
      "-q",
      "origin",
      `+${targetRef}:${targetRef}`,
    ]);
    if (!fetchRes.ok) return fetchRes;
    const postFetchProblem = findForbiddenBareState(bareDir);
    if (postFetchProblem !== null) return { ok: false, error: postFetchProblem };
  }
  const localRes = tryRunGitChecked(BARE_FLAGS, [
    "-C",
    bareDir,
    "rev-parse",
    "--verify",
    targetRef,
  ]);
  if (!localRes.ok) return localRes;
  const localTarget = localRes.result.stdout;

  const lsRes = tryRunGitChecked(BARE_FLAGS, ["-C", bareDir, "ls-remote", "origin", targetRef]);
  if (!lsRes.ok) return lsRes;
  const remoteParsed = parseExactLsRemote(lsRes.result.stdout, targetRef);
  if (!remoteParsed.ok) return remoteParsed;
  if (remoteParsed.sha === null || remoteParsed.sha !== localTarget) {
    return {
      ok: false,
      error: `target ${targetRef} mismatch after fetch (bare=${localTarget}, ls-remote=${remoteParsed.sha ?? "missing"})`,
    };
  }
  const hasCommit = tryRevParse(bareDir, `${sha}^{commit}`);
  if (!hasCommit.ok) return hasCommit;
  if (hasCommit.sha === null) return { ok: true, landed: false, targetSha: localTarget };

  const landed = tryRunGitChecked(
    BARE_FLAGS,
    ["-C", bareDir, "merge-base", "--is-ancestor", sha, targetRef],
    {
      allowExit1: true,
    },
  );
  if (!landed.ok) return landed;
  return { ok: true, landed: landed.result.status === 0, targetSha: localTarget };
}

/** @returns {string} */
function defaultTempParent() {
  const storage = process.env.BB_THREAD_STORAGE;
  return typeof storage === "string" && storage.trim() !== "" && existsSync(storage)
    ? storage
    : tmpdir();
}

/**
 * Clone a bare blobless repo into `bareDir`, verify clean state and exact origin URLs.
 * @param {string} url
 * @param {string} bareDir
 * @returns {{ ok: true } | { ok: false; error: string }}
 */
function tryCloneVerifiedBare(url, bareDir) {
  const cloneRes = tryRunGitChecked(BARE_FLAGS, [
    "clone",
    "-q",
    "--bare",
    "--filter=blob:none",
    url,
    bareDir,
  ]);
  if (!cloneRes.ok) return cloneRes;
  const bareProblem = findForbiddenBareState(bareDir);
  if (bareProblem !== null) return { ok: false, error: bareProblem };
  return tryVerifyOriginUrls(bareDir, url, BARE_FLAGS);
}

/**
 * Create a brand-new workdir (via mkdtemp when `--dir` is omitted, or exclusive mkdir when provided)
 * and stamp it with `WORKDIR_MARKER` recording `{ repo, ssh }`.
 * @param {string | undefined} requestedDir
 * @param {string} repo
 * @param {boolean} ssh
 * @returns {string}
 */
function createScriptWorkdir(requestedDir, repo, ssh) {
  /** @type {string} */
  let dir;
  if (requestedDir === undefined) {
    dir = realpathSync(mkdtempSync(join(defaultTempParent(), "captain-direct-ship-")));
  } else {
    dir = assertDir(requestedDir);
    if (pathExistsIncludingSymlink(dir)) {
      fail(`stop: ${dir} already exists; pass a new non-existent --dir or omit --dir`);
    }
    try {
      mkdirSync(dir);
    } catch (error) {
      fail(`stop: could not create ${dir}: ${errMsg(error)}`);
    }
  }
  try {
    writeWorkdirMarker(dir, { repo, ssh, verified: false }, { exclusive: true });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    fail(`stop: could not write workdir marker in ${dir}: ${errMsg(error)}`);
  }
  registerRollback(dir);
  return dir;
}

/**
 * Create a brand-new bare blobless clone in a fresh mkdtemp directory outside `<workdir>`,
 * never touching `<workdir>/bare.git` or `<workdir>/checks`. Run `fn` and always clean up
 * unless `keepOnUncertain` is triggered via `exitLandingUncertain`.
 * @template T
 * @param {string} repo
 * @param {string} url
 * @param {boolean} ssh
 * @param {{ uncertainOnCloneError?: boolean }} options
 * @param {(fresh: { dir: string; bareDir: string }) => T} fn
 * @returns {T}
 */
function withEphemeralBareClone(repo, url, ssh, { uncertainOnCloneError = false }, fn) {
  const dir = realpathSync(
    mkdtempSync(join(defaultTempParent(), "captain-direct-ship-ephemeral-")),
  );
  ephemeralDirToClean = dir;
  try {
    writeWorkdirMarker(dir, { repo, ssh }, { exclusive: true });
    const bareDir = join(dir, "bare.git");
    const cloned = tryCloneVerifiedBare(url, bareDir);
    if (!cloned.ok) {
      if (uncertainOnCloneError) exitLandingUncertain(cloned.error, dir);
      fail(cloned.error);
    }
    return fn({ dir, bareDir });
  } finally {
    cleanupEphemeralDir();
  }
}

/** @param {CliOptions} opts */
function cmdClone(opts) {
  const { repo, ssh, url } = parseRepoOpts(opts);
  const dir = createScriptWorkdir(opts.dir, repo, ssh);
  const bareDir = join(dir, "bare.git");
  registerRollback(dir, bareDir);
  unwrap(tryCloneVerifiedBare(url, bareDir));
  clearRollback();
  process.stdout.write(`status: cloned\ndir: ${dir}\nurl: ${url}\nbare: ${bareDir}\n`);
}

/**
 * Record `verified: true` in `.captain-direct-ship-workdir` so a second `verify` on this workdir
 * is refused even if `checks/` and `verified.json` are later removed.
 * @param {string} dir
 * @param {WorkdirMarker} marker
 */
function markWorkdirVerified(dir, marker) {
  try {
    if (!lstatSync(join(dir, WORKDIR_MARKER)).isFile()) {
      fail(`stop: workdir marker missing or invalid in ${dir}; run cleanup, then clone`);
    }
    writeWorkdirMarker(dir, { repo: marker.repo, ssh: marker.ssh, verified: true });
  } catch (error) {
    fail(`stop: could not update workdir marker in ${dir}: ${errMsg(error)}`);
  }
}

/**
 * Validate workdir ownership, prior verify state, bare clone, and `--repo`/`--ssh` match BEFORE
 * registering rollback so precondition/argument mistakes never delete the workdir.
 * @param {string} dir
 * @param {string} repo
 * @param {boolean} ssh
 * @param {string} bareDir
 * @param {string} checksDir
 * @param {string} verifiedPath
 * @returns {WorkdirMarker}
 */
function assertVerifyPreconditions(dir, repo, ssh, bareDir, checksDir, verifiedPath) {
  const marker = readWorkdirMarker(dir);
  if (marker === null) fail(`stop: ${dir} was not created by direct-ship.mjs; refusing verify`);
  if (
    marker.verified ||
    pathExistsIncludingSymlink(checksDir) ||
    pathExistsIncludingSymlink(verifiedPath)
  ) {
    fail(`stop: verify already ran in ${dir}; run cleanup, then clone and verify again`);
  }
  if (!existsSync(bareDir)) fail(`stop: missing bare clone at ${bareDir}; run cleanup, then clone`);
  if (marker.repo !== repo || marker.ssh !== ssh) {
    fail(
      `stop: verify (${repo}, ssh=${ssh}) does not match cloned workdir (${marker.repo}, ssh=${marker.ssh})`,
    );
  }
  return marker;
}

/** @param {CliOptions} opts */
function cmdVerify(opts) {
  const dir = assertDir(opts.dir);
  const { repo, ssh, url, target, targetRef, sha } = parseTargetShaOpts(opts);
  const branch = assertRef(opts.branch, "--branch");
  const bareDir = join(dir, "bare.git");
  const checksDir = join(dir, "checks");
  const verifiedPath = join(dir, VERIFIED_FILE);
  const marker = assertVerifyPreconditions(dir, repo, ssh, bareDir, checksDir, verifiedPath);

  const crewRef = `refs/heads/${branch}`;
  const localTarget = unwrap(tryRevParse(bareDir, targetRef)).sha;
  if (localTarget === null) fail(`stop: target branch ${targetRef} does not exist in ${bareDir}`);

  registerRollback(dir, checksDir, verifiedPath, bareDir);
  const bareProblem = findForbiddenBareState(bareDir);
  if (bareProblem !== null) fail(bareProblem);
  unwrap(tryVerifyOriginUrls(bareDir, url, BARE_FLAGS));

  // Check 1: target ref in bare clone matches exact ls-remote.
  /** @param {string} ref */
  const exactRemote = (ref) =>
    unwrap(
      parseExactLsRemote(
        runGitChecked(BARE_FLAGS, ["-C", bareDir, "ls-remote", "origin", ref]).stdout,
        ref,
      ),
    ).sha;
  const remoteTarget = exactRemote(targetRef);
  if (remoteTarget === null || remoteTarget !== localTarget) {
    fail(
      `stop: target ${targetRef} mismatch (bare=${localTarget}, ls-remote=${remoteTarget ?? "missing"})`,
    );
  }

  // Check 2: already landed. Checked in a fresh ephemeral clone (never `<workdir>/bare.git`).
  const landedCheck = withEphemeralBareClone(repo, url, ssh, {}, ({ bareDir: freshBare }) => {
    const check = unwrap(tryCheckTargetAndLanded(freshBare, targetRef, sha, { fetchFirst: false }));
    if (check.targetSha !== localTarget) {
      exitStatus(`status: stale-clone\nref: ${targetRef}\nremote_sha: ${check.targetSha}`, 6);
    }
    return check;
  });
  if (landedCheck.landed) {
    markWorkdirVerified(dir, marker);
    exitAlreadyLanded(landedCheck.targetSha);
  }

  // Check 3: crew branch exists on origin and in bare clone at exact `<sha>`.
  const remoteCrew = exactRemote(crewRef);
  if (remoteCrew === null) exitStatus(`status: crew-branch-missing\nref: ${crewRef}`, 2);
  const localCrew = unwrap(tryRevParse(bareDir, crewRef)).sha;
  if (localCrew === null)
    exitStatus(`status: stale-clone\nref: ${crewRef}\nremote_sha: ${remoteCrew}`, 6);
  if (localCrew !== sha || remoteCrew !== sha) {
    // If bare and origin agree on the crew tip, the clone is fresh and --sha was mistyped:
    // preserve the workdir so the caller can fix --sha or run cleanup.
    if (localCrew === remoteCrew) clearRollback();
    fail(`stop: ${crewRef} is not at ${sha} (bare=${localCrew}, ls-remote=${remoteCrew})`);
  }

  // Check 4: fast-forward.
  const ff = runGitChecked(
    BARE_FLAGS,
    ["-C", bareDir, "merge-base", "--is-ancestor", targetRef, sha],
    {
      allowExit1: true,
    },
  );
  if (ff.status === 1) exitStatus(`status: not-fast-forward\ntarget_sha: ${localTarget}`, 3);

  // Check 5: commit list with control and bidi characters escaped.
  const rawLog = runGitChecked(
    BARE_FLAGS,
    ["-C", bareDir, "log", "-z", "--format=%h %s", `${targetRef}..${sha}`],
    {
      trimStdout: false,
    },
  ).stdout;
  const commits =
    rawLog === "" ? "" : rawLog.replace(/\0$/u, "").split("\0").map(escapeControlChars).join("\n");

  // Mark the workdir verified before creating `checks/` so a second verify is refused even if
  // `checks/` and `verified.json` are later removed.
  markWorkdirVerified(dir, marker);

  // Build fresh checks clone with hooks and fsmonitor disabled (own `.git` dir, never worktree).
  runGitChecked(CHECKS_FLAGS, ["clone", "-q", "--no-checkout", url, checksDir]);
  unwrap(tryVerifyOriginUrls(checksDir, url, CHECKS_FLAGS));
  runGitChecked(CHECKS_FLAGS, ["-C", checksDir, "checkout", "-q", "--detach", `${sha}^{commit}`]);
  writeFileSync(
    verifiedPath,
    `${JSON.stringify({ repo, ssh, sha, target, target_sha: localTarget }, null, 2)}\n`,
  );

  clearRollback();
  process.stdout.write(
    `status: ready\ntarget_sha: ${localTarget}\nchecks: ${checksDir}\ncommits:\n${commits}\n`,
  );
}

/** @param {string} dir @returns {VerifiedState} */
function readVerifiedState(dir) {
  const verifiedPath = join(dir, VERIFIED_FILE);
  if (!existsSync(verifiedPath)) {
    fail(`stop: missing ${VERIFIED_FILE} in ${dir}; run cleanup, then clone and verify again`);
  }
  /** @type {Record<string, unknown>} */
  let raw;
  try {
    raw = JSON.parse(readFileSync(verifiedPath, "utf8"));
  } catch (error) {
    fail(
      `stop: unreadable ${VERIFIED_FILE} (${errMsg(error)}); run cleanup, then clone and verify again`,
    );
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    !isValidRepo(raw.repo) ||
    typeof raw.ssh !== "boolean" ||
    typeof raw.sha !== "string" ||
    typeof raw.target !== "string" ||
    typeof raw.target_sha !== "string" ||
    !SHA_RE.test(raw.sha) ||
    !SHA_RE.test(raw.target_sha)
  ) {
    fail(`stop: invalid ${VERIFIED_FILE} in ${dir}; run cleanup, then clone and verify again`);
  }
  return {
    repo: raw.repo,
    ssh: raw.ssh,
    sha: raw.sha,
    target: raw.target,
    target_sha: raw.target_sha,
  };
}

/**
 * Classify a target move after proving `<sha>` has not landed on `targetRef`.
 * Emits `status: target-moved` (exit 5) if target is still an ancestor of `<sha>`,
 * otherwise `status: not-fast-forward` (exit 3).
 * @param {string} bareDir
 * @param {string} targetRef
 * @param {string} sha
 * @param {string} currentTargetSha
 * @param {string} verifiedTargetSha
 * @returns {never}
 */
function exitTargetMovedOrNotFf(bareDir, targetRef, sha, currentTargetSha, verifiedTargetSha) {
  const hasCommit = unwrap(tryRevParse(bareDir, `${sha}^{commit}`)).sha;
  const stillFf =
    hasCommit !== null &&
    runGitChecked(BARE_FLAGS, ["-C", bareDir, "merge-base", "--is-ancestor", targetRef, sha], {
      allowExit1: true,
    }).status === 0;
  exitStatus(
    `status: ${stillFf ? "target-moved" : "not-fast-forward"}\ntarget_sha: ${currentTargetSha}\nverified_target_sha: ${verifiedTargetSha}`,
    stillFf ? 5 : 3,
  );
}

/**
 * Validate workdir marker and `verified.json` before registering rollback or cloning, so
 * argument mistakes (`--repo`/`--ssh`/`--sha`/`--target`) or foreign directories stay untouched.
 * `verified.json` is an agent guardrail only: a mismatch stops, a match proves nothing about origin.
 * @param {string} dir
 * @param {string} repo
 * @param {boolean} ssh
 * @param {string} target
 * @param {string} sha
 * @returns {VerifiedState}
 */
function assertPushMatchesVerified(dir, repo, ssh, target, sha) {
  const marker = readWorkdirMarker(dir);
  if (marker === null) fail(`stop: ${dir} was not created by direct-ship.mjs; refusing push`);
  const bareDir = join(dir, "bare.git");
  if (!existsSync(bareDir)) {
    fail(`stop: missing bare clone at ${bareDir}; run cleanup, then clone and verify again`);
  }
  const verified = readVerifiedState(dir);
  if (
    marker.repo !== repo ||
    marker.ssh !== ssh ||
    verified.repo !== repo ||
    verified.ssh !== ssh ||
    verified.sha !== sha ||
    verified.target !== target
  ) {
    fail(
      `stop: push (${repo}, ssh=${ssh}, ${target} @ ${sha}) does not match verified (${verified.repo}, ssh=${verified.ssh}, ${verified.target} @ ${verified.sha})`,
    );
  }
  return verified;
}

/** @param {CliOptions} opts */
function cmdPush(opts) {
  const dir = assertDir(opts.dir);
  const { repo, ssh, url, target, targetRef, sha } = parseTargetShaOpts(opts);
  const verified = assertPushMatchesVerified(dir, repo, ssh, target, sha);
  registerRollback(dir, join(dir, "checks"), join(dir, VERIFIED_FILE), join(dir, "bare.git"));

  // Create a brand-new bare clone outside `<workdir>`. Never read `<workdir>/bare.git` or
  // `<workdir>/checks` after checks ran.
  withEphemeralBareClone(repo, url, ssh, {}, ({ dir: freshDir, bareDir: freshBareDir }) => {
    const prePush = unwrap(
      tryCheckTargetAndLanded(freshBareDir, targetRef, sha, { fetchFirst: false }),
    );
    if (prePush.targetSha !== verified.target_sha) {
      if (prePush.landed) exitAlreadyLanded(prePush.targetSha);
      exitTargetMovedOrNotFf(freshBareDir, targetRef, sha, prePush.targetSha, verified.target_sha);
    }

    const status = spawnSync("bb", ["captain", "maintenance", "status", "--json"], {
      encoding: "utf8",
      timeout: 10000,
    });
    if (status.status !== 0) fail("stop: cannot confirm Captain maintenance status");
    if (JSON.parse(status.stdout)?.enabled !== false)
      fail("stop: Captain maintenance is on or unknown");

    const pushSpawn = trySpawnGitSync([
      ...BARE_FLAGS,
      "-C",
      freshBareDir,
      "push",
      "origin",
      `${sha}^{commit}:${targetRef}`,
    ]);
    if (!pushSpawn.ok) exitLandingUncertain(pushSpawn.error, freshDir);
    const res = pushSpawn.result;
    if (res.status !== 0) {
      const check = tryCheckTargetAndLanded(freshBareDir, targetRef, sha, { fetchFirst: true });
      if (!check.ok) exitLandingUncertain(check.error, freshDir);
      if (check.landed) exitAlreadyLanded(check.targetSha);
      if (AMBIGUOUS_LINE_RE.test(res.stderr))
        fail(`stop: push failed with ambiguous ref: ${res.stderr}`);
      if (NON_FF_RE.test(res.stderr)) {
        exitTargetMovedOrNotFf(freshBareDir, targetRef, sha, check.targetSha, verified.target_sha);
      }
      exitStatus(`status: refused\n${res.stderr || res.stdout}`, 1);
    }
    if (AMBIGUOUS_LINE_RE.test(res.stderr)) {
      exitLandingUncertain(`push exited 0 with ambiguous ref warning: ${res.stderr}`, freshDir);
    }
    clearRollback();
    process.stdout.write(`status: pushed\nsha: ${sha}\ntarget: ${target}\n`);
  });
}

/** @param {CliOptions} opts */
function cmdConfirm(opts) {
  const { repo, ssh, url, targetRef, sha } = parseTargetShaOpts(opts);
  // Confirm never reads `<workdir>/bare.git` and never rolls back `<workdir>`: a push may already
  // have landed on origin. Every decision uses a brand-new bare clone outside `<workdir>`.
  withEphemeralBareClone(
    repo,
    url,
    ssh,
    { uncertainOnCloneError: true },
    ({ dir: freshDir, bareDir }) => {
      const check = tryCheckTargetAndLanded(bareDir, targetRef, sha, { fetchFirst: false });
      if (!check.ok) exitLandingUncertain(check.error, freshDir);
      if (!check.landed)
        fail(`stop: ${sha} is not an ancestor of ${targetRef} (${check.targetSha})`);
      process.stdout.write(`status: confirmed\ntarget_sha: ${check.targetSha}\n`);
    },
  );
}

/** @param {CliOptions} opts */
function cmdCleanup(opts) {
  const dir = assertDir(opts.dir);
  if (!pathExistsIncludingSymlink(dir)) {
    process.stdout.write(`status: cleaned\ndir: ${dir}\n`);
    return;
  }
  if (readWorkdirMarker(dir) === null)
    fail(`stop: ${dir} was not created by direct-ship.mjs; refusing cleanup`);
  for (const name of ["bare.git", "checks", VERIFIED_FILE]) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
  const remaining = removeEmptyWorkdir(dir);
  if (remaining.length > 0) {
    // Keep WORKDIR_MARKER so cleanup can be rerun after the extra entries are removed.
    process.stdout.write(
      `status: partially-cleaned\ndir: ${dir}\nremaining:\n${remaining.join("\n")}\n`,
    );
    return;
  }
  process.stdout.write(`status: cleaned\ndir: ${dir}\n`);
}

const COMMANDS = {
  clone: cmdClone,
  verify: cmdVerify,
  push: cmdPush,
  confirm: cmdConfirm,
  cleanup: cmdCleanup,
};

/** @param {string[]} argv */
function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(
      "Usage: direct-ship.mjs <clone|verify|push|confirm|cleanup> [options]\n" +
        "  clone   --repo <owner>/<repo> [--dir <new-workdir>] [--ssh]\n" +
        "  verify  --repo <owner>/<repo> --dir <workdir> --target <branch> --branch <crew> --sha <40-hex> [--ssh]\n" +
        "  push    --repo <owner>/<repo> --dir <workdir> --target <branch> --sha <40-hex> [--ssh]\n" +
        "  confirm --repo <owner>/<repo> [--dir <workdir>] --target <branch> --sha <40-hex> [--ssh]\n" +
        "  cleanup --dir <workdir>\n",
    );
    return;
  }
  /** @type {CliOptions} */
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        repo: { type: "string" },
        dir: { type: "string" },
        target: { type: "string" },
        branch: { type: "string" },
        sha: { type: "string" },
        ssh: { type: "boolean", default: false },
      },
      strict: true,
    }));
  } catch (error) {
    fail(`invalid arguments: ${errMsg(error)}`);
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    fail(
      `unknown command ${JSON.stringify(command)}; expected clone, verify, push, confirm, or cleanup`,
    );
  }
  COMMANDS[/** @type {keyof typeof COMMANDS} */ (command)](values);
}

/** @returns {boolean} */
function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) main(process.argv.slice(2));
