import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { instructionFiles } from "@bb-plugins/instructions";
import { describe, expect, test } from "vitest";
import { bodyHash, DEFAULT_ROUTINES, refreshTargets, staleDefault } from "./default-routines.ts";

const files = instructionFiles(import.meta.url);
const pluginRoot = files.root;

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: pluginRoot, encoding: "utf8", stdio: "pipe" });
  } catch {
    return null;
  }
}

/** A checkout without full history (shallow CI clone, packed plugin) cannot prove what shipped. */
const fullHistory = git(["rev-parse", "--is-shallow-repository"])?.trim() === "false";

describe("shipped default bodies", () => {
  test.each(DEFAULT_ROUTINES.map((spec) => [spec.key, spec] as const))(
    "%s: the body on disk is the last recorded one",
    (_key, spec) => {
      const hash = bodyHash(files.read(spec.instructionFile));
      expect(
        spec.shipped.at(-1)?.sha256,
        `instructions/${spec.instructionFile}.md changed: append { version: "<task key>", sha256: "${hash}" } to its \`shipped\` list in default-routines.ts, keeping the earlier entries`,
      ).toBe(hash);
    },
  );

  test.skipIf(!fullHistory).each(DEFAULT_ROUTINES.map((spec) => [spec.key, spec] as const))(
    "%s: every body in git history is recorded",
    (_key, spec) => {
      const path = `instructions/${spec.instructionFile}.md`;
      const commits = (git(["log", "--format=%H", "--", path]) ?? "").split("\n").filter(Boolean);
      expect(commits.length).toBeGreaterThan(0);
      const recorded = new Set(spec.shipped.map((entry) => entry.sha256));
      const missing = commits.filter(
        (commit) => !recorded.has(bodyHash(git(["show", `${commit}:./${path}`]) ?? "")),
      );
      expect(missing, `bodies of ${path} at these commits are not in \`shipped\``).toEqual([]);
    },
  );
});

const fixture = (id: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../test/fixtures/routines/${id}.md`, import.meta.url)),
    "utf8",
  );

describe("staleDefault", () => {
  const targets = refreshTargets(files);
  const spec = (key: string) => DEFAULT_ROUTINES.find((entry) => entry.key === key);

  test("every default's file on disk is refreshable", () => {
    expect(targets.map((target) => target.spec.key)).toEqual(
      DEFAULT_ROUTINES.map((entry) => entry.key),
    );
  });

  // The Captain Captain's routines on 2026-11-30, copied from its store.
  test("the Captain Captain's r14 and r34 are earlier defaults; edited r18 and r30 are not", () => {
    expect(staleDefault(fixture("r14"), targets)).toEqual({
      spec: spec("backlog-grooming"),
      from: "BBP-128 hardening",
      body: files.read("routines/backlog-grooming"),
    });
    expect(staleDefault(fixture("r34"), targets)).toEqual({
      spec: spec("stuck-crew-cleanup"),
      from: "BBP-138",
      body: files.read("routines/stuck-crew-cleanup"),
    });
    expect(staleDefault(fixture("r18"), targets)).toBeNull();
    expect(staleDefault(fixture("r30"), targets)).toBeNull();
  });

  test("a current default, a one-byte edit and a custom routine are left alone", () => {
    const old = fixture("r14");
    expect(staleDefault(files.read("routines/backlog-grooming"), targets)).toBeNull();
    expect(staleDefault(old.replace("background", "backgrounds"), targets)).toBeNull();
    expect(staleDefault(`${old.trim()}.`, targets)).toBeNull();
    expect(staleDefault("Nudge stalled crew.", targets)).toBeNull();
    expect(staleDefault(`${old.trim()}\n`, targets)).not.toBeNull();
  });

  test("a default whose file was edited in place is not a target", () => {
    const edited = {
      read: (name: string) =>
        name === "routines/drive-sweep" ? "My own sweep." : files.read(name),
    };
    expect(refreshTargets(edited).map((target) => target.spec.key)).not.toContain("drive-sweep");
  });
});
