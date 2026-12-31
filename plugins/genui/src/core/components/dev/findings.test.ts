import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
  fixAllMessage,
  fixThisMessage,
  groupByArea,
  groupByFile,
  groupBySeverity,
  hasLifecycle,
  isResolved,
  needsFix,
  readFindings,
  sortFindings,
  statusCounts,
  statusSentence,
  verdictHeadline,
  type FindingsReport,
} from "./findings";
import type { Value } from "../../language/types";

const fixture = (name: string) =>
  readFileSync(new URL(`../../../../gallery/data/${name}`, import.meta.url), "utf8");
const json = (name: string) => JSON.parse(fixture(name)) as Value;

function report(value: Value): FindingsReport {
  const result = readFindings(value);
  if (!result.ok) throw new Error(result.error);
  return result.report;
}

describe("readFindings", () => {
  it("reads hand-written items: severity words, locations in the file field, patches vs code fixes, the risk scale", () => {
    const { scale, findings, ignored } = report([
      {
        severity: "High",
        title: "SQL built from input",
        file: "api/users.ts:41:7",
        fix: "--- a/api/users.ts\n+++ b/api/users.ts\n@@ -41 +41 @@\n-a\n+b",
      },
      {
        severity: "nit",
        message: "Name it plural",
        path: "api/list.ts",
        line: 3,
        fix: "const users = []",
      },
      { title: "" },
      "Bare string finding",
    ]);
    expect(scale).toBe("risk");
    expect(ignored).toBe(1);
    expect(
      findings.map((item) => [
        item.severity,
        item.title,
        item.file,
        item.line,
        item.column,
        item.fix?.kind ?? null,
      ]),
    ).toEqual([
      ["high", "SQL built from input", "api/users.ts", 41, 7, "patch"],
      ["medium", "Name it plural", "api/list.ts", 3, null, "code"],
      ["medium", "Bare string finding", null, null, null, null],
    ]);
    expect(report([{ severity: "warning", title: "w" }]).scale).toBe("lint");
  });

  it("answers empty reports and refuses shapes it can't read", () => {
    expect(report([]).findings).toEqual([]);
    expect(readFindings("just some text").ok).toBe(false);
    expect(readFindings(42).ok).toBe(false);
    expect(readFindings([{ nope: 1 }]).ok).toBe(false);
    // A linter's own report is not a list of findings.
    expect(readFindings({ runs: [] }).ok).toBe(false);
    expect(readFindings("src/a.ts(1,2): error TS2322: Type 'string' is not assignable.").ok).toBe(
      false,
    );
  });
});

describe("grouping and messages", () => {
  const items = report([
    { severity: "low", title: "c", file: "b.ts", line: 9 },
    { severity: "critical", title: "a", file: "b.ts", line: 30 },
    { severity: "medium", title: "b", file: "a.ts", line: 2 },
    { severity: "medium", title: "d", file: "a.ts", line: 1 },
    { severity: "info", title: "e" },
  ]).findings;

  it("groups by file, the most severe file first, each file most severe first then by line", () => {
    expect(
      groupByFile(items).map((group) => [
        group.file,
        group.findings.map((item) => item.title).join(""),
      ]),
    ).toEqual([
      ["b.ts", "ac"],
      ["a.ts", "db"],
      [null, "e"],
    ]);
  });

  it("groups by severity", () => {
    expect(groupBySeverity(items).map((group) => [group.severity, group.findings.length])).toEqual([
      ["critical", 1],
      ["medium", 2],
      ["low", 1],
      ["info", 1],
    ]);
  });

  it("writes Fix this and Fix all", () => {
    const { scale, findings } = report([
      {
        severity: "error",
        title: "Expected '===' and instead saw '=='",
        file: "src/map.ts",
        line: 72,
        rule: "eqeqeq",
      },
      { severity: "warning", title: "Unused `count`", file: "src/map.ts", line: 9 },
      { severity: "warning", title: "Unused `total`", file: "src/map.ts", line: 12 },
    ]);
    expect(fixThisMessage(findings[0]!)).toBe(
      "Fix Expected '===' and instead saw '==' (eqeqeq) at src/map.ts:72",
    );
    const all = fixAllMessage(findings, scale);
    expect(all.split("\n")[0]).toBe("Fix all 3 findings (1 error, 2 warnings):");
    expect(all.split("\n")).toHaveLength(4);
    const many = Array.from({ length: 45 }, (_, index) => items[index % items.length]!);
    expect(fixAllMessage(many, "risk").split("\n").at(-1)).toBe("… and 5 more");
  });
});

describe("reviews and their lifecycle", () => {
  const coil = report(json("findings-review.json"));

  it("reads the review schema: issue as title, area as rule, P0–P3 as severities, evidence, prose fixes, statuses", () => {
    expect([coil.scale, coil.findings.length]).toEqual(["priority", 5]);
    expect(coil.review).toEqual({
      subject: "Coil",
      verdict: { kind: "fix-required", text: "fix-required" },
      evidence: expect.arrayContaining([
        "Reduced motion emulated in DevTools; keyboard and touch input exercised",
      ]),
      artifacts: [
        "review/coil/desktop-1440x900.png",
        "review/coil/portrait-390x844-reduced-motion.png",
        "review/coil/paused-trace.json",
      ],
    });
    const particles = coil.findings.find((item) => item.id === "S2")!;
    expect(particles).toMatchObject({
      severity: "high",
      title: "Particles keep moving after reduced motion is turned on mid-game",
      rule: "motion",
      fix: {
        kind: "proposal",
        text: "Clear live particles when the reduced-motion preference changes, not only when they spawn.",
      },
      status: "fixed",
      owner: "Coil owner",
      round: "2",
    });
    expect(particles.evidence).toContain("prefers-reduced-motion");
    expect(coil.findings.map((item) => item.status)).toEqual([
      "deferred",
      "fixed",
      "confirmed",
      "open",
      "rejected",
    ]);
    expect(coil.findings.find((item) => item.id === "S3")!.by).toBe("reviewer");
  });

  it("maps status words, keeps unknown words open, and leaves findings without a status null", () => {
    const { findings } = report([
      { severity: "p0", title: "a", status: "Won't fix" },
      { severity: "P1", title: "b", status: "resolved" },
      { severity: "P2", title: "c", status: "verified" },
      { severity: "P3", title: "d", status: "out of scope", owner: "kit" },
      { severity: "p4", title: "e", status: "false_positive" },
      { severity: "P2", title: "f", status: "triaged" },
      { severity: "P2", title: "g" },
    ]);
    expect(findings.map((item) => [item.severity, item.status])).toEqual([
      ["critical", "wontfix"],
      ["high", "fixed"],
      ["medium", "confirmed"],
      ["low", "deferred"],
      ["info", "rejected"],
      ["medium", "open"],
      ["medium", null],
    ]);
    // A plain list's `fix` stays code; only review items (issue/area) read it as a proposal.
    expect(report([{ severity: "low", title: "x", fix: "a()" }]).findings[0]!.fix).toEqual({
      kind: "code",
      code: "a()",
    });
  });

  it("counts statuses, naming a shared owner of deferred findings, and only with a lifecycle", () => {
    expect(statusCounts(coil.findings).map((entry) => entry.text)).toEqual([
      "1 open",
      "1 deferred to shared shell",
      "1 fixed, awaiting confirmation",
      "1 confirmed",
      "1 rejected",
    ]);
    expect(hasLifecycle(coil.findings)).toBe(true);
    const unowned = report([{ severity: "low", title: "Later", status: "deferred" }]);
    expect(statusCounts(unowned.findings).map((entry) => entry.text)).toEqual(["1 deferred"]);
    expect(statusCounts(report([{ severity: "error", title: "x" }]).findings)).toEqual([]);
  });

  it("heads with the verdict and what is still open, toned by what is open rather than by the verdict's word", () => {
    expect(verdictHeadline(coil)).toEqual({
      text: "Fix required: 1 P1, 1 P2 open · 1 awaiting confirmation",
      tone: "bad",
    });
    const ship = report({
      game: "Snake",
      verdict: "ship",
      findings: [1, 2, 3, 4, 5].map((n) => ({ severity: "P2", issue: `i${n}`, area: "ui" })),
    });
    expect(verdictHeadline(ship)).toEqual({ text: "Ship: 5 P2 open", tone: "warn" });
    const shipWithP1 = report({ verdict: "ship", findings: [{ severity: "P1", issue: "x" }] });
    expect(verdictHeadline(shipWithP1)?.tone).toBe("bad");
    const settled = report({
      verdict: "Fix_Required",
      findings: [{ severity: "P1", issue: "x", status: "confirmed" }],
    });
    expect(verdictHeadline(settled)).toEqual({ text: "Fix required: nothing open", tone: "good" });
    expect(verdictHeadline(report({ verdict: "needs a second look", findings: [] }))?.text).toBe(
      "Needs a second look: nothing open",
    );
    expect(report({ verdict: "ship" }).review?.verdict?.kind).toBe("ship");
    expect(verdictHeadline(report([{ severity: "error", title: "x" }]))).toBeNull();
  });

  it("says where a finding stands, and who checked", () => {
    const by = (id: string) => coil.findings.find((item) => item.id === id)!;
    expect(statusSentence(by("S1"))).toBe("Deferred to shared shell · round 2");
    expect(statusSentence(by("S2"))).toBe(
      "Fixed by Coil owner; not yet confirmed by the reviewer · round 2",
    );
    expect(statusSentence(by("S3"))).toBe("Fix confirmed by reviewer · round 2");
    expect(statusSentence(by("S5"))).toBe("Rejected by Coil owner · round 2");
  });

  it("sorts what needs a fix first and settled findings last, and groups by area", () => {
    expect(sortFindings(coil.findings).map((item) => item.id)).toEqual([
      "S1",
      "S4",
      "S2",
      "S3",
      "S5",
    ]);
    expect(groupByArea(coil.findings).map((group) => [group.area, group.findings.length])).toEqual([
      ["motion", 1],
      ["shared shell", 1],
      ["input", 1],
      ["layout", 1],
      ["rendering", 1],
    ]);
  });

  it("acts only on findings that still need a fix, naming deferrals and the review", () => {
    const fixable = coil.findings.filter(needsFix);
    expect(fixable.map((item) => item.id)).toEqual(["S1", "S4"]);
    expect(coil.findings.filter((item) => !isResolved(item)).map((item) => item.id)).toEqual([
      "S1",
      "S2",
      "S4",
    ]);
    expect(fixAllMessage(fixable, coil.scale, (item) => item.file, "Coil")).toBe(
      [
        "Fix all 2 open findings from the Coil review (1 P1, 1 P2):",
        "- P1: Pause drawer secondary text fails contrast in the dark theme (shared shell) — deferred to shared shell",
        "- P2: Touch steering target is smaller than 44 px in landscape (input)",
      ].join("\n"),
    );
    expect(fixThisMessage(fixable[1]!)).toBe(
      "Fix Touch steering target is smaller than 44 px in landscape (input)",
    );
  });
});
