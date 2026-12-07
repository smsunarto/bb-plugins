import { experimental_execHostFile as run } from "@get-bb/plugin-sdk/process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import antigravityMark from "../../native/antigravity.svg" with { type: "text" };
import claudeMark from "../../native/claude.svg" with { type: "text" };
import codexMark from "../../native/codex.svg" with { type: "text" };
import swiftSource from "../../native/UsageBar.swift" with { type: "text" };

/**
 * bb ships the host entry to each machine as one bundled file, so the helper's
 * sources and the brand marks it loads at runtime are embedded here and written
 * next to the binary.
 */
const NATIVE_FILES = {
  "UsageBar.swift": swiftSource,
  "antigravity.svg": antigravityMark,
  "claude.svg": claudeMark,
  "codex.svg": codexMark,
};

/**
 * A compile that runs longer than this is killed and treated as a transient
 * failure, so a wedged `swiftc` cannot hold the worker forever.
 */
const SWIFTC_TIMEOUT_MS = 5 * 60_000;

/**
 * Earlier versions kept each build in a directory named by its revision. macOS
 * lists every binary path that ever showed a menu bar item in System Settings ›
 * Menu Bar, so those directories left one "UsageBar" row per build.
 */
const LEGACY_BUILD_DIR = /^[0-9a-f]{16}$/;

/**
 * Compile the AppKit helper once per source revision into one fixed path,
 * ~/Library/Caches/bb-usage-bar/helper/UsageBar. macOS keys System Settings ›
 * Menu Bar rows by binary path, so a rebuild keeps the one row and its setting.
 * A plugin reload reuses the binary when the `revision` file beside it matches,
 * and an edit to UsageBar.swift rebuilds it. Compiling on the Mac rather than in
 * `bb plugin build` keeps the plugin installable from a path or Git source with
 * only the Xcode command line tools, which `swiftc` needs either way. Missing
 * tools or a failed compile throw NeedsConfigurationError: retrying cannot fix
 * either.
 *
 * Each build stages its inputs and output in its own temporary directory, so two
 * workers building at once never write the same file. Files rename into place
 * with the binary after the brand marks and the revision last, so a matching
 * revision means a complete directory. A running helper keeps its own copy when
 * a rebuild renames a new binary over it.
 *
 * Returns the binary and its directory, which holds the brand marks.
 */
export async function buildHelper(
  signal: AbortSignal,
  options: { swiftcTimeoutMs?: number } = {},
): Promise<{ binary: string; dir: string }> {
  const revision = createHash("sha256")
    .update(JSON.stringify(NATIVE_FILES))
    .update(process.arch)
    .update(SWIFTC_ARGS.join("\0"))
    .digest("hex")
    .slice(0, 16);
  const cache = join(homedir(), "Library", "Caches", "bb-usage-bar");
  const dir = join(cache, "helper");
  const binary = join(dir, "UsageBar");
  const built = await readFile(join(dir, "revision"), "utf8").catch(() => null);
  if (built !== revision || !existsSync(binary)) {
    await compile({ cache, dir, revision, signal, timeout: options.swiftcTimeoutMs });
  }
  // On reuse too: a helper moved here from an older version's build left that one behind.
  for (const entry of await readdir(cache)) {
    if (LEGACY_BUILD_DIR.test(entry))
      await rm(join(cache, entry), { recursive: true, force: true });
  }
  return { binary, dir };
}

const SWIFTC_ARGS = ["-O", "-parse-as-library", "-swift-version", "5"] as const;

/** Compile `revision` in a staging directory, then rename its files into `dir`. */
async function compile({
  cache,
  dir,
  revision,
  signal,
  timeout = SWIFTC_TIMEOUT_MS,
}: {
  cache: string;
  dir: string;
  revision: string;
  signal: AbortSignal;
  timeout?: number;
}): Promise<void> {
  try {
    await run("xcode-select", ["-p"], { signal });
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw Object.assign(
      new Error(
        "Usage Bar needs the Xcode command line tools. Run xcode-select --install, then reload the plugin.",
      ),
      { name: "NeedsConfigurationError", cause },
    );
  }

  await mkdir(cache, { recursive: true });
  // Staged beside `dir` so each rename stays on one filesystem.
  const stage = await mkdtemp(join(cache, `.${revision}-build-`));
  try {
    for (const [name, text] of Object.entries({ ...NATIVE_FILES, revision }))
      await writeFile(join(stage, name), text);
    try {
      await run(
        "swiftc",
        [...SWIFTC_ARGS, "-o", join(stage, "UsageBar"), join(stage, "UsageBar.swift")],
        {
          signal,
          timeout,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
    } catch (error) {
      throw signal.aborted ? error : compileFailure(error);
    }
    await mkdir(dir, { recursive: true });
    // Every build of a revision writes identical files, so a concurrent build's
    // renames are harmless.
    for (const name of [...Object.keys(NATIVE_FILES), "UsageBar", "revision"])
      await rename(join(stage, name), join(dir, name));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/**
 * Only swiftc exiting with a status is a compile failure, which retrying cannot
 * fix. A killed or timed-out compiler or a spawn error may be transient, so it
 * stays a plain error and the host retries it.
 */
function compileFailure(error: unknown): Error {
  const failure = error as { code?: unknown; signal?: unknown; stderr?: string };
  const stderr = failure.stderr?.trim();
  if (typeof failure.code !== "number" || failure.signal) {
    return new Error(`usage-bar: swiftc failed${stderr ? `:\n${stderr}` : ""}`, { cause: error });
  }
  // The first lines usually name the problem. The full output stays on `cause`.
  const head = stderr ? `\n${stderr.split("\n").slice(0, 4).join("\n")}` : "";
  return Object.assign(
    new Error(
      `Usage Bar could not compile its menu bar helper. Update the Xcode command line tools (xcode-select --install), then reload the plugin.${head}`,
    ),
    { name: "NeedsConfigurationError", cause: error },
  );
}
