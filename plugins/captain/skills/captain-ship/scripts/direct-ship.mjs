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

const WORKDIR_MARKER = ".captain-direct-ship-workdir";
const WORKDIR_MARKER_KIND = "captain-direct-ship";
const FORBIDDEN_BARE_PATHS = ["info/grafts", "shallow", "objects/info/alternates"];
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
 * @typedef {{ status: number; stdout: string; stderr: string }} GitResult
 * @typedef {{
 *   repo: string;
 *   ssh: boolean;
 *   target?: string;
 *   sha?: string;
 *   target_sha?: string;
 * }} WorkdirMarker
 * @typedef {{ ok: true; landed: boolean; targetSha: string } | { ok: false; error: string }} LandedCheckResult
 */

class StopError extends Error {
  /** @param {string} message @param {number} [code] */
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

class StatusExit extends Error {
  /** @param {string} body @param {number} code @param {{ keepWorkdir?: boolean; keepEphemeral?: boolean }} [opts] */
  constructor(body, code, { keepWorkdir = false, keepEphemeral = false } = {}) {
    super(body);
    this.body = body;
    this.code = code;
    this.keepWorkdir = keepWorkdir;
    this.keepEphemeral = keepEphemeral;
  }
}

/** @param {unknown} error */
const errMsg = (error) => (error instanceof Error ? error.message : String(error));

/** @param {string} path */
function pathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** @param {unknown} repo @returns {repo is string} */
function isValidRepo(repo) {
  if (typeof repo !== "string" || !REPO_RE.test(repo)) return false;
  const slash = repo.indexOf("/");
  const owner = repo.slice(0, slash);
  const name = repo.slice(slash + 1);
  if (owner === "." || owner.includes("..") || name === "." || name.includes("..")) return false;
  return !/\.git$/iu.test(name);
}

/** @param {unknown} repo @returns {string} */
function assertRepo(repo) {
  if (!isValidRepo(repo)) {
    throw new StopError(
      `invalid --repo ${JSON.stringify(repo)}: expected <owner>/<repo> (no '..', no '.git')`,
    );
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
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09) out += "\\t";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += text.charAt(i);
    }
  }
  return out;
}

/** @param {CliOptions} opts */
function parseRepoOpts(opts) {
  const repo = assertRepo(opts.repo);
  const ssh = Boolean(opts.ssh);
  const envBase = process.env[TEST_BASE_URL_ENV];
  const baseUrl = typeof envBase === "string" && envBase.trim() !== "" ? envBase : undefined;
  return { repo, ssh, url: buildRepoUrl(repo, { ssh, baseUrl }) };
}

/** @param {unknown} name @param {string} flag */
function assertRef(name, flag) {
  if (typeof name !== "string" || !REF_RE.test(name) || name.startsWith("-")) {
    throw new StopError(`invalid ${flag} ${JSON.stringify(name)}: invalid git branch ref name`);
  }
  const check = unwrap(trySpawnGit(["check-ref-format", `refs/heads/${name}`])).result;
  if (check.status !== 0) {
    throw new StopError(
      `invalid ${flag} ${JSON.stringify(name)}: rejected by git check-ref-format`,
    );
  }
  return name;
}

/** @param {unknown} sha */
function assertSha(sha) {
  if (typeof sha !== "string" || !SHA_RE.test(sha)) {
    throw new StopError(
      `invalid --sha ${JSON.stringify(sha)}: expected lowercase 40-hex commit SHA`,
    );
  }
  return sha;
}

/** @param {unknown} dir */
function assertDir(dir) {
  if (typeof dir !== "string" || dir.trim() === "")
    throw new StopError("missing required --dir <workdir>");
  return resolve(dir);
}

/** @template T @param {{ ok: true } & T | { ok: false; error: string }} res @returns {{ ok: true } & T} */
function unwrap(res) {
  if (!res.ok) throw new StopError(res.error);
  return res;
}

/** Strip repo-pointing git env vars and pin graft/shallow files; preserve GIT_CONFIG_COUNT credentials. */
function cleanEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!STRIPPED_GIT_ENV.has(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_GRAFT_FILE = "/dev/null/direct-ship-no-grafts";
  env.GIT_SHALLOW_FILE = "/dev/null/direct-ship-no-shallow";
  return env;
}

/** @param {readonly string[]} args @param {{ trimStdout?: boolean }} [opts] @returns {{ ok: true; result: GitResult } | { ok: false; error: string }} */
function trySpawnGit(args, { trimStdout = true } = {}) {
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
 * @param {readonly string[]} flags
 * @param {readonly string[]} args
 * @param {{ allowExit1?: boolean; trimStdout?: boolean }} [opts]
 * @returns {{ ok: true; result: GitResult } | { ok: false; error: string }}
 */
function tryGitChecked(flags, args, { allowExit1 = false, trimStdout = true } = {}) {
  const spawned = trySpawnGit([...flags, ...args], { trimStdout });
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

/** @param {readonly string[]} flags @param {readonly string[]} args @param {{ allowExit1?: boolean; trimStdout?: boolean }} [opts] */
const gitChecked = (flags, args, opts) => unwrap(tryGitChecked(flags, args, opts)).result;

/** @param {string} bareDir @param {string} rev @returns {{ ok: true; sha: string | null } | { ok: false; error: string }} */
function tryRevParse(bareDir, rev) {
  const spawned = trySpawnGit([
    ...BARE_FLAGS,
    "-C",
    bareDir,
    "rev-parse",
    "--verify",
    "--quiet",
    rev,
  ]);
  if (!spawned.ok) return spawned;
  if (AMBIGUOUS_LINE_RE.test(spawned.result.stderr)) {
    return {
      ok: false,
      error: `stop: git warned about ambiguous ref on ${rev}: ${spawned.result.stderr}`,
    };
  }
  return { ok: true, sha: spawned.result.status === 0 ? spawned.result.stdout : null };
}

/** @param {string} bareDir */
function findForbiddenBareState(bareDir) {
  for (const rel of FORBIDDEN_BARE_PATHS) {
    if (pathExists(join(bareDir, rel))) {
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
    const res = tryGitChecked(flags, args);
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

/** @param {string} bareDir @param {string} ref @returns {{ ok: true; sha: string | null } | { ok: false; error: string }} */
function tryExactLsRemote(bareDir, ref) {
  const res = tryGitChecked(BARE_FLAGS, ["-C", bareDir, "ls-remote", "origin", ref]);
  if (!res.ok) return res;
  const lines = res.result.stdout === "" ? [] : res.result.stdout.split("\n");
  const matched = lines
    .map((line) => line.split(/\s+/u))
    .filter((parts) => parts[1] === ref)
    .map((parts) => parts[0] ?? "");
  if (matched.length > 1) {
    return { ok: false, error: `stop: ls-remote matched multiple entries for exact ref ${ref}` };
  }
  return { ok: true, sha: matched[0] ?? null };
}

/** @param {string} bareDir @param {string} targetRef @param {string} sha @param {{ fetchFirst: boolean }} opts @returns {LandedCheckResult} */
function tryCheckTargetAndLanded(bareDir, targetRef, sha, { fetchFirst }) {
  const problem = findForbiddenBareState(bareDir);
  if (problem !== null) return { ok: false, error: problem };
  if (fetchFirst) {
    const fetched = tryGitChecked(BARE_FLAGS, [
      "-C",
      bareDir,
      "fetch",
      "-q",
      "origin",
      `+${targetRef}:${targetRef}`,
    ]);
    if (!fetched.ok) return fetched;
    const postProblem = findForbiddenBareState(bareDir);
    if (postProblem !== null) return { ok: false, error: postProblem };
  }
  const localRes = tryGitChecked(BARE_FLAGS, ["-C", bareDir, "rev-parse", "--verify", targetRef]);
  if (!localRes.ok) return localRes;
  const localTarget = localRes.result.stdout;

  const remoteRes = tryExactLsRemote(bareDir, targetRef);
  if (!remoteRes.ok) return remoteRes;
  if (remoteRes.sha === null || remoteRes.sha !== localTarget) {
    return {
      ok: false,
      error: `target ${targetRef} mismatch after fetch (bare=${localTarget}, ls-remote=${remoteRes.sha ?? "missing"})`,
    };
  }
  const hasCommit = tryRevParse(bareDir, `${sha}^{commit}`);
  if (!hasCommit.ok) return hasCommit;
  if (hasCommit.sha === null) return { ok: true, landed: false, targetSha: localTarget };

  const landed = tryGitChecked(
    BARE_FLAGS,
    ["-C", bareDir, "merge-base", "--is-ancestor", sha, targetRef],
    {
      allowExit1: true,
    },
  );
  if (!landed.ok) return landed;
  return { ok: true, landed: landed.result.status === 0, targetSha: localTarget };
}

function defaultTempParent() {
  const storage = process.env.BB_THREAD_STORAGE;
  return typeof storage === "string" && storage.trim() !== "" && existsSync(storage)
    ? storage
    : tmpdir();
}

/** @param {string} dir @returns {WorkdirMarker | null} */
function readWorkdirMarker(dir) {
  try {
    if (!lstatSync(dir).isDirectory()) return null;
    const markerPath = join(dir, WORKDIR_MARKER);
    if (!lstatSync(markerPath).isFile()) return null;
    const p = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(markerPath, "utf8")));
    if (
      typeof p !== "object" ||
      p === null ||
      p.kind !== WORKDIR_MARKER_KIND ||
      !isValidRepo(p.repo) ||
      typeof p.ssh !== "boolean"
    ) {
      return null;
    }
    const target = typeof p.target === "string" ? p.target : undefined;
    const sha = typeof p.sha === "string" && SHA_RE.test(p.sha) ? p.sha : undefined;
    const target_sha =
      typeof p.target_sha === "string" && SHA_RE.test(p.target_sha) ? p.target_sha : undefined;
    return {
      repo: p.repo,
      ssh: p.ssh,
      ...(target ? { target } : {}),
      ...(sha ? { sha } : {}),
      ...(target_sha ? { target_sha } : {}),
    };
  } catch {
    return null;
  }
}

/** @param {string} dir @param {WorkdirMarker} data @param {{ exclusive?: boolean }} [opts] */
function writeWorkdirMarker(dir, data, { exclusive = false } = {}) {
  writeFileSync(
    join(dir, WORKDIR_MARKER),
    `${JSON.stringify({ kind: WORKDIR_MARKER_KIND, version: 1, ...data })}\n`,
    exclusive ? { flag: "wx" } : undefined,
  );
}

/** Remove managed artifacts inside a verified script workdir, and the dir itself if empty. @param {string} dir */
function removeWorkdirContents(dir) {
  if (!existsSync(dir)) return;
  rmSync(join(dir, "bare.git"), { recursive: true, force: true });
  rmSync(join(dir, "checks"), { recursive: true, force: true });
  try {
    const remaining = readdirSync(dir).filter((entry) => entry !== WORKDIR_MARKER);
    if (remaining.length === 0) {
      rmSync(join(dir, WORKDIR_MARKER), { force: true });
      rmdirSync(dir);
    }
  } catch {
    // Best-effort cleanup of temp directory.
  }
}

/** Create a brand-new bare blobless clone in a fresh mkdtemp directory outside `<workdir>`. @param {string} repo @param {string} url @param {boolean} ssh */
function tryCreateEphemeralBareClone(repo, url, ssh) {
  const dir = realpathSync(
    mkdtempSync(join(defaultTempParent(), "captain-direct-ship-ephemeral-")),
  );
  writeWorkdirMarker(dir, { repo, ssh }, { exclusive: true });
  const bareDir = join(dir, "bare.git");
  const cloneRes = tryGitChecked(BARE_FLAGS, [
    "clone",
    "-q",
    "--bare",
    "--filter=blob:none",
    url,
    bareDir,
  ]);
  if (!cloneRes.ok) return { ok: /** @type {const} */ (false), dir, error: cloneRes.error };
  const problem = findForbiddenBareState(bareDir);
  if (problem !== null) return { ok: /** @type {const} */ (false), dir, error: problem };
  const urlRes = tryVerifyOriginUrls(bareDir, url, BARE_FLAGS);
  if (!urlRes.ok) return { ok: /** @type {const} */ (false), dir, error: urlRes.error };
  return { ok: /** @type {const} */ (true), dir, bareDir };
}

/** @param {string} bareDir @param {string} targetRef @param {string} sha @param {string} currentTargetSha @param {string} verifiedTargetSha @returns {never} */
function throwTargetMovedOrNotFf(bareDir, targetRef, sha, currentTargetSha, verifiedTargetSha) {
  const hasCommit = unwrap(tryRevParse(bareDir, `${sha}^{commit}`)).sha;
  if (hasCommit !== null) {
    const ff = gitChecked(
      BARE_FLAGS,
      ["-C", bareDir, "merge-base", "--is-ancestor", targetRef, sha],
      {
        allowExit1: true,
      },
    );
    if (ff.status === 0) {
      throw new StatusExit(
        `status: target-moved\ntarget_sha: ${currentTargetSha}\nverified_target_sha: ${verifiedTargetSha}`,
        5,
      );
    }
  }
  throw new StatusExit(
    `status: not-fast-forward\ntarget_sha: ${currentTargetSha}\nverified_target_sha: ${verifiedTargetSha}`,
    3,
  );
}

/** @param {string} reason @param {string} dir @returns {never} */
function throwLandingUncertain(reason, dir) {
  throw new StatusExit(`status: landing-uncertain\nreason: ${reason}\nephemeral_dir: ${dir}`, 4, {
    keepWorkdir: true,
    keepEphemeral: true,
  });
}

/** @param {CliOptions} opts */
function cmdPrepare(opts) {
  const { repo, ssh, url } = parseRepoOpts(opts);
  const target = assertRef(opts.target, "--target");
  const branch = assertRef(opts.branch, "--branch");
  const sha = assertSha(opts.sha);

  let dir;
  if (opts.dir === undefined) {
    dir = realpathSync(mkdtempSync(join(defaultTempParent(), "captain-direct-ship-")));
  } else {
    dir = assertDir(opts.dir);
    if (pathExists(dir)) {
      throw new StopError(
        `stop: ${dir} already exists; pass a new non-existent --dir or omit --dir`,
      );
    }
    try {
      mkdirSync(dir);
    } catch (error) {
      throw new StopError(`stop: could not create ${dir}: ${errMsg(error)}`);
    }
  }

  let keepWorkdir = false;
  try {
    writeWorkdirMarker(dir, { repo, ssh }, { exclusive: true });
    const bareDir = join(dir, "bare.git");
    const checksDir = join(dir, "checks");

    gitChecked(BARE_FLAGS, ["clone", "-q", "--bare", "--filter=blob:none", url, bareDir]);
    const problem = findForbiddenBareState(bareDir);
    if (problem !== null) throw new StopError(problem);
    unwrap(tryVerifyOriginUrls(bareDir, url, BARE_FLAGS));

    const targetRef = `refs/heads/${target}`;
    const crewRef = `refs/heads/${branch}`;
    const targetCheck = unwrap(
      tryCheckTargetAndLanded(bareDir, targetRef, sha, { fetchFirst: false }),
    );
    if (targetCheck.landed) {
      throw new StatusExit(`status: already-landed\ntarget_sha: ${targetCheck.targetSha}`, 0);
    }

    const remoteCrew = unwrap(tryExactLsRemote(bareDir, crewRef)).sha;
    if (remoteCrew === null)
      throw new StatusExit(`status: crew-branch-missing\nref: ${crewRef}`, 2);
    const localCrew = unwrap(tryRevParse(bareDir, crewRef)).sha;
    if (localCrew !== sha || remoteCrew !== sha) {
      throw new StopError(
        `stop: ${crewRef} is not at ${sha} (bare=${localCrew ?? "missing"}, ls-remote=${remoteCrew})`,
      );
    }

    const ff = gitChecked(
      BARE_FLAGS,
      ["-C", bareDir, "merge-base", "--is-ancestor", targetRef, sha],
      {
        allowExit1: true,
      },
    );
    if (ff.status === 1) {
      throw new StatusExit(`status: not-fast-forward\ntarget_sha: ${targetCheck.targetSha}`, 3);
    }

    const rawLog = gitChecked(
      BARE_FLAGS,
      ["-C", bareDir, "log", "-z", "--format=%h %s", `${targetRef}..${sha}`],
      { trimStdout: false },
    ).stdout;
    const entries = rawLog === "" ? [] : rawLog.split("\0");
    if (entries.at(-1) === "") entries.pop();
    const commits = entries.map(escapeControlChars).join("\n");

    gitChecked(CHECKS_FLAGS, ["clone", "-q", "--no-checkout", url, checksDir]);
    unwrap(tryVerifyOriginUrls(checksDir, url, CHECKS_FLAGS));
    gitChecked(CHECKS_FLAGS, ["-C", checksDir, "checkout", "-q", "--detach", `${sha}^{commit}`]);

    writeWorkdirMarker(dir, { repo, ssh, target, sha, target_sha: targetCheck.targetSha });
    keepWorkdir = true;
    process.stdout.write(
      `status: ready\ndir: ${dir}\ntarget_sha: ${targetCheck.targetSha}\nchecks: ${checksDir}\ncommits:\n${commits}\n`,
    );
  } finally {
    if (!keepWorkdir) removeWorkdirContents(dir);
  }
}

/** @param {string} dir @param {string} repo @param {boolean} ssh @param {string} target @param {string} sha */
function assertPreparedMarker(dir, repo, ssh, target, sha) {
  const marker = readWorkdirMarker(dir);
  if (marker === null) {
    throw new StopError(`stop: ${dir} was not created by direct-ship.mjs; refusing push`);
  }
  if (!marker.target || !marker.sha || !marker.target_sha) {
    throw new StopError(`stop: ${dir} has not been prepared; run cleanup, then prepare again`);
  }
  if (
    marker.repo !== repo ||
    marker.ssh !== ssh ||
    marker.target !== target ||
    marker.sha !== sha
  ) {
    throw new StopError(
      `stop: push (${repo}, ssh=${ssh}, ${target} @ ${sha}) does not match prepared (${marker.repo}, ssh=${marker.ssh}, ${marker.target} @ ${marker.sha})`,
    );
  }
  return marker.target_sha;
}

/** @param {string} bareDir @param {string} ephemeralDir @param {string} targetRef @param {string} sha @param {string} verifiedTargetSha @param {GitResult} res @returns {never} */
function handlePushFailure(bareDir, ephemeralDir, targetRef, sha, verifiedTargetSha, res) {
  const check = tryCheckTargetAndLanded(bareDir, targetRef, sha, { fetchFirst: true });
  if (!check.ok) throwLandingUncertain(check.error, ephemeralDir);
  if (check.landed) {
    throw new StatusExit(`status: already-landed\ntarget_sha: ${check.targetSha}`, 0, {
      keepWorkdir: true,
    });
  }
  if (AMBIGUOUS_LINE_RE.test(res.stderr)) {
    throw new StopError(`stop: push failed with ambiguous ref: ${res.stderr}`);
  }
  if (NON_FF_RE.test(res.stderr)) {
    throwTargetMovedOrNotFf(bareDir, targetRef, sha, check.targetSha, verifiedTargetSha);
  }
  throw new StatusExit(`status: refused\n${res.stderr || res.stdout}`, 1);
}

/** @param {CliOptions} opts */
function cmdPush(opts) {
  const dir = assertDir(opts.dir);
  const { repo, ssh, url } = parseRepoOpts(opts);
  const target = assertRef(opts.target, "--target");
  const sha = assertSha(opts.sha);
  const verifiedTargetSha = assertPreparedMarker(dir, repo, ssh, target, sha);

  let keepWorkdir = false;
  let keepEphemeral = false;
  /** @type {string | null} */
  let ephemeralDir = null;
  try {
    const fresh = tryCreateEphemeralBareClone(repo, url, ssh);
    ephemeralDir = fresh.dir;
    if (!fresh.ok) throw new StopError(fresh.error);

    const targetRef = `refs/heads/${target}`;
    const prePush = unwrap(
      tryCheckTargetAndLanded(fresh.bareDir, targetRef, sha, { fetchFirst: false }),
    );
    if (prePush.targetSha !== verifiedTargetSha) {
      if (prePush.landed) {
        throw new StatusExit(`status: already-landed\ntarget_sha: ${prePush.targetSha}`, 0, {
          keepWorkdir: true,
        });
      }
      throwTargetMovedOrNotFf(fresh.bareDir, targetRef, sha, prePush.targetSha, verifiedTargetSha);
    }

    const pushSpawn = trySpawnGit([
      ...BARE_FLAGS,
      "-C",
      fresh.bareDir,
      "push",
      "origin",
      `${sha}^{commit}:refs/heads/${target}`,
    ]);
    if (!pushSpawn.ok) throwLandingUncertain(pushSpawn.error, fresh.dir);
    const res = pushSpawn.result;
    if (res.status !== 0) {
      handlePushFailure(fresh.bareDir, fresh.dir, targetRef, sha, verifiedTargetSha, res);
    }
    if (AMBIGUOUS_LINE_RE.test(res.stderr)) {
      throwLandingUncertain(`push exited 0 with ambiguous ref warning: ${res.stderr}`, fresh.dir);
    }

    const confirmed = tryCheckTargetAndLanded(fresh.bareDir, targetRef, sha, { fetchFirst: true });
    if (!confirmed.ok) throwLandingUncertain(confirmed.error, fresh.dir);
    if (!confirmed.landed) {
      throwLandingUncertain(`${sha} is not an ancestor of ${targetRef} after push`, fresh.dir);
    }
    keepWorkdir = true;
    process.stdout.write(
      `status: pushed\nsha: ${sha}\ntarget: ${target}\ntarget_sha: ${confirmed.targetSha}\n`,
    );
  } catch (error) {
    if (error instanceof StatusExit) {
      keepWorkdir = error.keepWorkdir;
      keepEphemeral = error.keepEphemeral;
    }
    throw error;
  } finally {
    if (ephemeralDir !== null && !keepEphemeral)
      rmSync(ephemeralDir, { recursive: true, force: true });
    if (!keepWorkdir) removeWorkdirContents(dir);
  }
}

/** @param {CliOptions} opts */
function cmdConfirm(opts) {
  const { repo, ssh, url } = parseRepoOpts(opts);
  const target = assertRef(opts.target, "--target");
  const sha = assertSha(opts.sha);

  let keepEphemeral = false;
  /** @type {string | null} */
  let ephemeralDir = null;
  try {
    const fresh = tryCreateEphemeralBareClone(repo, url, ssh);
    ephemeralDir = fresh.dir;
    if (!fresh.ok) throwLandingUncertain(fresh.error, fresh.dir);
    const targetRef = `refs/heads/${target}`;
    const check = tryCheckTargetAndLanded(fresh.bareDir, targetRef, sha, { fetchFirst: false });
    if (!check.ok) throwLandingUncertain(check.error, fresh.dir);
    if (!check.landed) {
      throw new StopError(`stop: ${sha} is not an ancestor of ${targetRef} (${check.targetSha})`);
    }
    process.stdout.write(`status: confirmed\ntarget_sha: ${check.targetSha}\n`);
  } catch (error) {
    if (error instanceof StatusExit) keepEphemeral = error.keepEphemeral;
    throw error;
  } finally {
    if (ephemeralDir !== null && !keepEphemeral)
      rmSync(ephemeralDir, { recursive: true, force: true });
  }
}

/** @param {CliOptions} opts */
function cmdCleanup(opts) {
  const dir = assertDir(opts.dir);
  if (!pathExists(dir)) {
    process.stdout.write(`status: cleaned\ndir: ${dir}\n`);
    return;
  }
  if (readWorkdirMarker(dir) === null) {
    throw new StopError(`stop: ${dir} was not created by direct-ship.mjs; refusing cleanup`);
  }
  rmSync(join(dir, "bare.git"), { recursive: true, force: true });
  rmSync(join(dir, "checks"), { recursive: true, force: true });
  const remaining = readdirSync(dir)
    .filter((entry) => entry !== WORKDIR_MARKER)
    .sort();
  if (remaining.length > 0) {
    process.stdout.write(
      `status: partially-cleaned\ndir: ${dir}\nremaining:\n${remaining.join("\n")}\n`,
    );
    return;
  }
  rmSync(join(dir, WORKDIR_MARKER), { force: true });
  rmdirSync(dir);
  process.stdout.write(`status: cleaned\ndir: ${dir}\n`);
}

/** @param {string[]} argv */
function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(
      "Usage: direct-ship.mjs <prepare|push|confirm|cleanup> [options]\n" +
        "  prepare --repo <owner>/<repo> [--dir <new-workdir>] --target <branch> --branch <crew> --sha <40-hex> [--ssh]\n" +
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
    throw new StopError(`invalid arguments: ${errMsg(error)}`);
  }
  switch (command) {
    case "prepare":
      cmdPrepare(values);
      break;
    case "push":
      cmdPush(values);
      break;
    case "confirm":
      cmdConfirm(values);
      break;
    case "cleanup":
      cmdCleanup(values);
      break;
    default:
      throw new StopError(
        `unknown command ${JSON.stringify(command)}; expected prepare, push, confirm, or cleanup`,
      );
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof StatusExit) {
      process.stdout.write(`${error.body}\n`);
      process.exit(error.code);
    }
    process.stderr.write(`${errMsg(error)}\n`);
    process.exit(error instanceof StopError ? error.code : 1);
  }
}
