import { describe, expect, it } from "vite-plus/test";
import {
  acceptanceVerdict,
  checkLabel,
  checkSummary,
  ownerContradiction,
  readAcceptance,
  readEvidence,
  verdictLine,
  type AcceptanceReport,
} from "./acceptance";
import type { Value } from "../../language/types";

function report(value: Value, columns?: Value): AcceptanceReport {
  const result = readAcceptance(value, columns);
  if (!result.ok) throw new Error(result.error);
  return result.report;
}

describe("readAcceptance: one status per criterion", () => {
  it("reads every alias into the five statuses plus skipped, keeping telling spellings", () => {
    const read = report([
      { name: "a", status: "pass" },
      { name: "b", status: "OK" },
      { name: "c", status: "met" },
      { name: "d", status: "verified", by: "reviewer" },
      { name: "e", status: "FAIL" },
      { name: "f", status: "not met" },
      { name: "g", status: "Blocked" },
      { name: "h", status: "not exercised" },
      { name: "i", status: "pending" },
      { name: "j", status: "unknown" },
      { name: "k", status: "n/a" },
      { name: "l", status: "claimed" },
      { name: "m", status: "owner-reported" },
      { name: "n", status: "unverified", by: "builder" },
      { name: "o", status: "skipped" },
      { name: "p", status: "no match" },
      { name: "q", status: "zero tests" },
      { name: "r", status: "done" },
      { name: "s", status: "half-baked" },
      { name: "t", status: true },
      { name: "u", status: "✅" },
    ]);
    expect(read.columns).toEqual([]);
    expect(
      read.criteria.map((criterion) => [
        criterion.name,
        criterion.own.status,
        checkLabel(criterion.own),
      ]),
    ).toEqual([
      ["a", "passed", "Passed"],
      ["b", "passed", "Passed"],
      ["c", "passed", "Passed"],
      ["d", "passed", "Verified by reviewer"],
      ["e", "failed", "Failed"],
      ["f", "failed", "Failed (not met)"],
      ["g", "blocked", "Blocked"],
      ["h", "untested", "Not tested (not exercised)"],
      ["i", "untested", "Not tested (pending)"],
      ["j", "untested", "Not tested (unknown)"],
      ["k", "untested", "Not applicable"],
      ["l", "claimed", "Claimed, not independently checked"],
      ["m", "claimed", "Claimed by owner, not independently checked"],
      ["n", "claimed", "Claimed by builder (unverified), not independently checked"],
      ["o", "skipped", "Skipped"],
      ["p", "skipped", "Skipped (no match)"],
      ["q", "skipped", "Skipped (zero tests)"],
      ["r", "claimed", "Claimed (done), not independently checked"],
      ["s", "untested", "Not tested: “half-baked” is not a known status"],
      ["t", "passed", "Passed"],
      ["u", "passed", "Passed"],
    ]);
  });

  it("keeps unicode names and the criterion's own fields", () => {
    const [criterion] = report([
      {
        criterion: "Résumé ✓ 日本語",
        detail: "d",
        status: "passed",
        by: "QA",
        method: "manual",
        run: "a1b2c3d",
        at: "2026-10-09T14:32:00Z",
        note: "ok",
      },
    ]).criteria;
    expect(criterion).toMatchObject({
      name: "Résumé ✓ 日本語",
      detail: "d",
      own: { by: "QA", method: "manual", run: "a1b2c3d", at: "2026-10-09T14:32:00Z", note: "ok" },
    });
    expect(checkSummary(criterion!.name, null, criterion!.own)).toBe(
      "Résumé ✓ 日本語: Verified by QA — ok",
    );
  });

  it("refuses what is no acceptance data", () => {
    expect(readAcceptance(42)).toMatchObject({ ok: false });
    expect(readAcceptance("done")).toMatchObject({ ok: false });
    expect(readAcceptance({ foo: { bar: 1 } })).toMatchObject({ ok: false });
    expect(readAcceptance({ name: "x", status: "pass" })).toMatchObject({ ok: false });
  });
});

describe("readAcceptance: a matrix of conditions", () => {
  const matrix: Value = [
    {
      name: "Upgrade keeps data",
      cells: { iPhone: "pass", Mac: { status: "fail", note: "Store wiped", by: "validator" } },
    },
    {
      name: "Cold start < 2 s",
      cells: {
        iPhone: { status: "blocked", needs: "Unlock the iPhone" },
        Mac: "verified",
        Simulator: "n/a",
      },
    },
    {
      name: "Export works",
      status: "passed",
      cells: { iPhone: "pass", Mac: "claimed", Simulator: "pass" },
    },
    { name: "Crash-free", cells: { Mac: "pass" } },
  ];

  it("takes columns from the cells in first-seen order and reads each row as its worst condition", () => {
    const read = report(matrix);
    expect(read.columns).toEqual(["iPhone", "Mac", "Simulator"]);
    expect(read.criteria.map((criterion) => criterion.own.status)).toEqual([
      "failed",
      "blocked",
      "claimed",
      "untested",
    ]);
    // A missing cell is no result, not a pass.
    expect(checkLabel(read.criteria[3]!.cells![0]!)).toBe("No result recorded");
    // A status written on the row that its cells contradict.
    expect(read.criteria[2]!.stated).toBe("passed");
    expect(read.criteria[0]!.stated).toBeNull();
  });

  it("reads flat rows (a CSV through Load) with status-valued keys as columns", () => {
    const read = report([
      { criterion: "Hero fits", Desktop: "pass", Tablet: "pass", Phone: "fail", note: "CTA wraps" },
      { criterion: "Form submits", Desktop: "pass", Tablet: "", Phone: "pending" },
    ]);
    expect(read.columns).toEqual(["Desktop", "Tablet", "Phone"]);
    expect(read.criteria.map((criterion) => criterion.own.status)).toEqual(["failed", "untested"]);
    expect(read.criteria[0]!.own.note).toBe("CTA wraps");
    expect(read.criteria[1]!.cells![1]!.recorded).toBe(false);
  });

  it("reads all-n/a rows as not applicable", () => {
    const read = report([
      { name: "Mac only", cells: { iPhone: "n/a", Mac: "n/a" } },
      { name: "A", cells: { iPhone: "pass", Mac: "pass" } },
    ]);
    expect(read.criteria[0]!.own.notApplicable).toBe(true);
    expect(verdictLine(acceptanceVerdict(read))).toBe("Done: 1 criterion proven");
  });
});

describe("readAcceptance: reports through Load", () => {
  it("reads a gate's {matrix: {row: {column: status}}} and a {name: status} map", () => {
    const gate = report({
      subject: "Snake",
      matrix: { Desktop: { Chrome: "pass", Safari: "fail" }, Touch: { Chrome: "blocked" } },
    });
    expect([
      gate.title,
      gate.columns,
      gate.criteria.map((criterion) => criterion.own.status),
    ]).toEqual(["Snake", ["Chrome", "Safari"], ["failed", "blocked"]]);
    const map = report({ Builds: "pass", Tests: { status: "fail", note: "2 failing" } });
    expect(map.criteria.map((criterion) => [criterion.name, criterion.own.status])).toEqual([
      ["Builds", "passed"],
      ["Tests", "failed"],
    ]);
  });

  it("reads an owner's result: its contract is claimed by the owner, blockers block, complete:true is contradicted", () => {
    const owner = report({
      owner: "builder",
      complete: true,
      contract: [
        "Arena-only view",
        { criterion: "Reduced motion", status: "passed", evidence: "src/shell.ts:40" },
      ],
      blockers: ["Rook billing is blocked"],
      limitations: ["Chrome mobile emulation only"],
    });
    expect(owner.criteria.map((criterion) => [criterion.name, checkLabel(criterion.own)])).toEqual([
      ["Arena-only view", "Claimed by builder, not independently checked"],
      ["Reduced motion", "Passed"],
      ["Rook billing is blocked", "Blocked"],
    ]);
    expect(owner.limitations).toEqual(["Chrome mobile emulation only"]);
    expect(ownerContradiction(owner, acceptanceVerdict(owner))).toBe(
      "Owner reports complete, but 2 required criteria are not proven",
    );
  });
});

describe("readEvidence", () => {
  it("tells files, lines, links, images and text apart", () => {
    expect(
      readEvidence([
        "src/app.ts:42",
        "src/app.test.ts:10-14",
        "core/x.ts#L5-L9",
        "C:\\repo\\a.ts:3:7",
        "$BB_THREAD_STORAGE/finish-verification.json",
        "/tmp/shot.png",
        "https://example.com/run/12",
        "https://example.com/a.png?x=1",
        "http://localhost:3000/b.png",
        "506/506 tests passed",
        "506/506",
        "v1.2.3",
        { path: "a.ts", line: 3, endLine: 2, label: "entry" },
        { url: "https://ci.example.com/42", label: "CI" },
        { image: "shots/phone.png" },
        { text: "PASS 12 tests", label: "vitest" },
        null,
      ]),
    ).toEqual([
      { kind: "file", path: "src/app.ts", line: 42, endLine: null, label: null },
      { kind: "file", path: "src/app.test.ts", line: 10, endLine: 14, label: null },
      { kind: "file", path: "core/x.ts", line: 5, endLine: 9, label: null },
      { kind: "file", path: "C:\\repo\\a.ts", line: 3, endLine: null, label: null },
      {
        kind: "file",
        path: "$BB_THREAD_STORAGE/finish-verification.json",
        line: null,
        endLine: null,
        label: null,
      },
      { kind: "image", src: "/tmp/shot.png", label: null },
      { kind: "url", url: "https://example.com/run/12", label: null },
      { kind: "image", src: "https://example.com/a.png?x=1", label: null },
      { kind: "url", url: "http://localhost:3000/b.png", label: null },
      { kind: "text", text: "506/506 tests passed", label: null },
      { kind: "text", text: "506/506", label: null },
      { kind: "text", text: "v1.2.3", label: null },
      { kind: "file", path: "a.ts", line: 3, endLine: null, label: "entry" },
      { kind: "url", url: "https://ci.example.com/42", label: "CI" },
      { kind: "image", src: "shots/phone.png", label: null },
      { kind: "text", text: "PASS 12 tests", label: "vitest" },
    ]);
  });
});
