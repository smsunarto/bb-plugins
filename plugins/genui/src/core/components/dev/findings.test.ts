import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { groupByArea, readFindings, sortFindings, type FindingsReport } from "./findings";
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

describe("reviews and their lifecycle", () => {
  const coil = report(json("findings-review.json"));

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
});
