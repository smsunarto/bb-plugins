/**
 * Shows which review-finding tests fail on an earlier commit: the tests named
 * "finding N" in this checkout run against that commit's plugin source.
 *
 *   bun scripts/review-proof.ts <commit> [--out <file.json>]
 *
 * It extracts the commit's plugins/linear-agent (git archive, read-only) under
 * the repository's node_modules/.cache, so packages resolve as they do here,
 * copies this checkout's test/ over it, runs `vitest -t finding` there and
 * here, and prints one line per test: passed or failed at each. The scratch
 * copy is removed afterwards.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(plugin, "../..");
const args = process.argv.slice(2);
const commit = args[0];
const outIndex = args.indexOf("--out");
const out = outIndex >= 0 ? args[outIndex + 1] : undefined;
if (!commit || commit.startsWith("-")) {
  console.error("usage: bun scripts/review-proof.ts <commit> [--out <file.json>]");
  process.exit(2);
}

const run = (command: string, argv: string[], cwd: string, input?: Buffer) => {
  const result = spawnSync(command, argv, { cwd, input, maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
};

type Outcome = "passed" | "failed" | "skipped" | "missing";

/** Runs the finding tests in `dir` and returns each one's outcome (and first failure line) by name. */
function findings(dir: string, report: string): Map<string, { outcome: Outcome; why: string }> {
  run("bunx", ["vitest", "run", "-t", "finding", "--reporter=json", `--outputFile=${report}`], dir);
  const parsed = JSON.parse(readFileSync(report, "utf8")) as {
    testResults: Array<{
      assertionResults: Array<{ title: string; status: string; failureMessages?: string[] }>;
    }>;
  };
  const outcomes = new Map<string, { outcome: Outcome; why: string }>();
  for (const file of parsed.testResults) {
    for (const test of file.assertionResults) {
      if (!test.title.startsWith("finding")) continue;
      const outcome: Outcome =
        test.status === "passed" ? "passed" : test.status === "failed" ? "failed" : "skipped";
      const why = (test.failureMessages?.[0] ?? "").split("\n")[0]!.slice(0, 300);
      outcomes.set(test.title, { outcome, why });
    }
  }
  return outcomes;
}

const scratch = join(repo, "node_modules", ".cache", "review-proof", commit);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
try {
  const archive = run("git", ["archive", commit, "plugins/linear-agent", "scripts"], repo);
  if (archive.status !== 0) throw new Error(`git archive ${commit}: ${archive.stderr}`);
  const untar = run("tar", ["-x", "-C", scratch], scratch, archive.stdout);
  if (untar.status !== 0) throw new Error(`tar: ${untar.stderr}`);
  const old = join(scratch, "plugins", "linear-agent");
  rmSync(join(old, "test"), { recursive: true, force: true });
  cpSync(join(plugin, "test"), join(old, "test"), { recursive: true });
  symlinkSync(join(plugin, "node_modules"), join(old, "node_modules"));

  const before = findings(old, join(scratch, "before.json"));
  const after = findings(plugin, join(scratch, "after.json"));
  const names = [...new Set([...after.keys(), ...before.keys()])].sort(
    (a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]) || a.localeCompare(b),
  );
  const rows = names.map((name) => ({
    test: name,
    [commit]: before.get(name)?.outcome ?? "missing",
    why: before.get(name)?.why ?? "",
    head: after.get(name)?.outcome ?? "missing",
  }));
  for (const row of rows) {
    console.log(`${String(row[commit]).padEnd(7)} → ${String(row.head).padEnd(7)}  ${row.test}`);
  }
  if (out) writeFileSync(out, `${JSON.stringify(rows, null, 2)}\n`);
  const proven = rows.every((row) => row[commit] !== "passed" && row.head === "passed");
  console.log(
    proven ? "\nEvery finding test fails before and passes now." : "\nNot every finding is proven.",
  );
  process.exitCode = proven ? 0 : 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
