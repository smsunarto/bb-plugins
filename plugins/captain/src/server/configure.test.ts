import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { budget } from "./configure.ts";

import {
  captainSession,
  seedCrewRole,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";

const MAX = 32_768;
const MARKER = "[… truncated; read the file in the Drive]";
const CAPTAIN_LEAD = 'You are the "Plugins" Captain';
const CREW_LEAD = 'You are crew for the "Plugins" Captain';
type ConfigOverrides = Parameters<CaptainHost["resolveConfig"]>[0];

async function setup() {
  const { host, captainId, resolveConfig } = await captainSession();
  const drive = (path: string, text: string) => writeDrive(host, captainId, path, text);
  const captain = () =>
    resolveConfig({ thread: { id: captainId }, pluginMetadata: { captain: { name: "Plugins" } } });
  const crew = (id = "thr_crew", projectId = "proj_plugins", extra?: Partial<ConfigOverrides>) =>
    resolveConfig({
      thread: { id, parentThreadId: captainId },
      project: { id: projectId },
      ...extra,
    });
  const putReview = (threadId: string) =>
    seedCrewRole(host.server.store, captainId, { threadId, role: "review", rung: null });
  return { host, captainId, resolveConfig, drive, captain, crew, putReview };
}

describe("configure", () => {
  test("a Captain gets the Captain rules, its CAPTAIN.md, its Drive skills, and the Captain skills", async () => {
    const { host, captainId, drive, captain } = await setup();
    drive("CAPTAIN.md", "Always answer in British English.");
    drive("skills/release/SKILL.md", "# Release");

    const resolved = await captain();
    expect(resolved.skills.sort()).toEqual([
      "captain-access",
      "captain-brief",
      "captain-review-loop",
      "captain-routines",
      "captain-ship",
    ]);
    expect(resolved.instructions).toContain(CAPTAIN_LEAD);
    expect(resolved.instructions).toContain(join(host.storageRoot, captainId));
    expect(resolved.instructions).toContain("Always answer in British English.");
    expect(resolved.instructions).toContain("- skills/release/SKILL.md");
    expect(resolved.instructions).toContain("bb captain routine list");
    expect(resolved.instructions).not.toContain("You are crew");
  });

  test("a Captain's direct edit to CAPTAIN.md reaches its next session", async () => {
    const { drive, captain } = await setup();
    drive("CAPTAIN.md", "Rule one.");
    expect((await captain()).instructions).toContain("Rule one.");
    drive("CAPTAIN.md", "Rule two.");
    const next = (await captain()).instructions;
    expect(next).toContain("Rule two.");
    expect(next).not.toContain("Rule one.");
  });

  test("crew with one pending role gets the crew rules, that role's contract and CREW.md", async () => {
    const { host, captainId, drive, crew } = await setup();
    drive("CREW.md", "Run bun test before every report.");
    host.server.registry.setPending(captainId, "BBPLUGINS-1", "implement");
    const resolved = await crew();
    expect(resolved.instructions).toContain(CREW_LEAD);
    expect(resolved.instructions).toContain("# Role: Implement");
    expect(resolved.instructions).toContain("Run bun test before every report.");
    expect(resolved.instructions).not.toContain("You are the");
    expect(resolved.skills).toEqual([]);
  });

  test("crew gets no role contract while pending roles disagree", async () => {
    const { host, captainId, crew } = await setup();
    host.server.registry.setPending(captainId, "BBPLUGINS-1", "implement");
    host.server.registry.setPending(captainId, "BBPLUGINS-2", "review");
    const resolved = await crew();
    expect(resolved.instructions).toContain(CREW_LEAD);
    expect(resolved.instructions).not.toContain("# Role:");
    expect(resolved.skills).toEqual([]);
  });

  test("a Review thread gets the review contract and the lenses skill", async () => {
    const { crew, putReview } = await setup();
    putReview("thr_review");
    const resolved = await crew("thr_review");
    expect(resolved.skills).toEqual(["captain-review-lenses"]);
    expect(resolved.instructions).toContain("# Role: Review");
  });

  test("a Ship (or legacy merge) thread's metadata role wins over any other role record", async () => {
    const { drive, crew, putReview } = await setup();
    drive("CREW.md", "Never force-push.");
    putReview("thr_merge");
    const resolved = await crew("thr_merge", "proj_plugins", { pluginMetadata: { role: "merge" } });
    expect(resolved.instructions).toContain(CREW_LEAD);
    expect(resolved.instructions).toContain("Never force-push.");
    expect(resolved.instructions).not.toContain("# Role: Review");
    expect(resolved.skills).toEqual([]);
  });

  test("a thread that is neither a Captain nor crew gets nothing", async () => {
    const { host, resolveConfig } = await setup();
    host.addThread({ id: "thr_parent" });
    for (const thread of [
      { id: "thr_plain", parentThreadId: null },
      { id: "thr_child", parentThreadId: "thr_parent" },
    ]) {
      expect(await resolveConfig({ thread, pluginMetadata: { role: "implement" } })).toMatchObject({
        instructions: null,
        skills: [],
      });
    }
  });

  test("metadata that is not a Captain name is ignored", async () => {
    const { resolveConfig } = await setup();
    for (const captain of ["Plugins", { name: "" }, { name: 7 }, ["Plugins"]]) {
      expect(
        (await resolveConfig({ thread: { id: "thr_x" }, pluginMetadata: { captain } }))
          .instructions,
      ).toBeNull();
    }
  });

  test("repos/<KEY>.md reaches only crew in that repo", async () => {
    const { drive, crew } = await setup();
    const rule = "Lint with bun scripts/lint.ts.";
    drive("repos/BBPLUGINS.md", rule);
    expect((await crew("thr_a", "proj_plugins")).instructions).toContain(rule);
    expect((await crew("thr_b", "proj_other")).instructions).not.toContain(rule);
  });

  test("a Captain whose Drive files are missing still gets its rules", async () => {
    const { host, captainId, captain, crew } = await setup();
    rmSync(join(host.storageRoot, captainId), { recursive: true, force: true });
    const resolved = await captain();
    expect(resolved.instructions).toContain(CAPTAIN_LEAD);
    expect(resolved.instructions).not.toContain("## CAPTAIN.md");
    expect((await crew()).instructions).toContain(CREW_LEAD);
  });

  test("an oversized CREW.md is cut at the budget, never the role contract", async () => {
    const { host, captainId, drive, crew } = await setup();
    host.server.registry.setPending(captainId, "BBPLUGINS-1", "review");
    drive("CREW.md", `Start of crew rules.\n${"x".repeat(60_000)}`);
    drive("repos/BBPLUGINS.md", "Repo rule that no longer fits.");
    const text = (await crew()).instructions ?? "";
    expect(text.length).toBeLessThanOrEqual(MAX);
    expect(text.length).toBeGreaterThan(MAX - 100);
    expect(text).toContain("# Role: Review");
    expect(text).toContain("Report `Final: 0 findings` when the change is clean");
    expect(text).toContain("Start of crew rules.");
    expect(text.endsWith(MARKER)).toBe(true);
    expect(text).not.toContain("Repo rule that no longer fits.");
  });
});

describe("budget", () => {
  const sec = (heading: string, body: string | null) => ({ heading, body });

  test("keeps every fixed part, then fits sections in order and marks the cut", () => {
    const out = budget(
      ["RULES", "CONTRACT"],
      [sec("A.md", "a".repeat(30)), sec("B.md", "b".repeat(30))],
      "[cut]",
      60,
    );
    expect(out).toHaveLength(60);
    expect(out.startsWith("RULES\n\nCONTRACT\n\n## A.md\n\naaa")).toBe(true);
    expect(out.endsWith("\n\n[cut]")).toBe(true);
    expect(out).not.toContain("B.md");
  });

  test("returns everything unmarked when it fits", () => {
    expect(budget(["RULES"], [sec("A.md", "a")], "[cut]", 60)).toBe("RULES\n\n## A.md\n\na");
  });

  test("skips missing and empty sections without a marker", () => {
    expect(budget(["RULES"], [sec("A.md", null), sec("B.md", "  ")], "[cut]")).toBe("RULES");
  });
});

test("spawn metadata wins across mixed pending roles and durable role changes win on rebuild", async () => {
  const { host, captainId, crew, putReview } = await setup();
  const { store, registry } = host.server;
  registry.setPending(captainId, "BBPLUGINS-1", "implement");
  registry.setPending(captainId, "BBPLUGINS-2", "review");
  const resolve = (role: string) =>
    crew("thr_" + role, "proj_plugins", {
      pluginMetadata: { crew: { captainId, taskId: "id", taskKey: "BBPLUGINS-1", role } },
    });
  const [impl, review, unknown] = await Promise.all(
    ["implement", "review", "retired"].map(resolve),
  );
  for (const [config, label] of [
    [impl, "Implement"],
    [review, "Review"],
    [unknown, null],
  ] as const) {
    const body = config!.instructions!;
    expect(body.match(/bb captain report <key>\x60/gu)).toHaveLength(1);
    expect(body.match(/^# Role: .+$/gmu) ?? []).toEqual(label ? ["# Role: " + label] : []);
  }
  expect(review!.skills).toEqual(["captain-review-lenses"]);
  const original = store.servedOf(["thr_implement"])[0]!;
  expect(original.text).toContain("# Role: Implement");
  putReview("thr_implement");
  expect((await resolve("implement")).instructions).toContain("# Role: Review");
  expect(store.servedOf(["thr_implement"])).toEqual([original]);
});
