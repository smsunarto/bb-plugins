import { describe, expect, it } from "vite-plus/test";
import { LIMITS } from "./builtins";
import {
  collectLoads,
  compile,
  dataKey,
  evaluate,
  formatDiagnostics,
  parseDataFile,
  type LoadedData,
  type Program,
} from "./index";
import type { Value } from "./types";

function program(source: string): Program {
  const result = compile(source);
  if (result.program === null) throw new Error(formatDiagnostics(result.diagnostics));
  return result.program;
}

function errors(source: string): string[] {
  const result = compile(source);
  expect(result.program).toBeNull();
  return result.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
}

function parsed(path: string, text: string): Value {
  const result = parseDataFile(path, text);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function failure(path: string, text: string): string {
  const result = parseDataFile(path, text);
  if (result.ok) throw new Error(`expected ${path} to fail, got ${JSON.stringify(result.value)}`);
  return result.error;
}

describe("Snippet validation", () => {
  it("rejects computed paths so hosts can fetch before evaluating", () => {
    const literalOnly = expect.stringContaining("`Snippet` takes its path as a literal string");
    expect(errors('name = "a.ts"\nSnippet(name)')).toEqual([literalOnly]);
    expect(errors('$file = "a.ts"\nSnippet($file)')).toEqual([literalOnly]);
    expect(errors("$n = 1\nSnippet(`part-${$n}.ts`)")).toEqual([literalOnly]);
    expect(errors('Snippet(path: "src/" + "a.ts")')).toEqual([literalOnly]);
    expect(errors('Snippet("")')).toEqual(["`Snippet` needs a file path"]);
  });
});

describe("parseDataFile", () => {
  it("parses JSON lines, skipping blank lines", () => {
    expect(parsed("events.jsonl", '{"a":1}\n\n{"a":2}\r\n')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parsed("events.ndjson", "1\n2")).toEqual([1, 2]);
    expect(failure("events.jsonl", '{"a":1}\n{oops}')).toBe("line 2 is not valid JSON");
  });

  it("parses CSV with RFC 4180 quoting and typed cells", () => {
    const csv = [
      "name,amount,active,note,zip",
      'Acme,1200,true,"says ""hi"", twice",02134',
      '"Multi\nline",-3.5e2,FALSE,,',
      "Plain, 7 ,false,text,0",
    ].join("\r\n");
    expect(parsed("sales.csv", csv)).toEqual([
      { name: "Acme", amount: 1200, active: true, note: 'says "hi", twice', zip: "02134" },
      { name: "Multi\nline", amount: -350, active: false, note: null, zip: null },
      { name: "Plain", amount: 7, active: false, note: "text", zip: 0 },
    ]);
  });

  it("reports malformed CSV quoting", () => {
    expect(failure("a.csv", 'a,b\n"open,2')).toBe("a quoted field starting on line 2 never closes");
    expect(failure("a.csv", 'a\n"x"y')).toBe("unexpected text after a closing quote on line 2");
    expect(failure("a.csv", "a,a\n1,2")).toBe('the header names column "a" twice');
  });

  it("parses TSV by tabs", () => {
    expect(parsed("a.tsv", "city\tpop\nRome\t2873000\n")).toEqual([{ city: "Rome", pop: 2873000 }]);
  });

  it("reads .xml as a JUnit report and refuses other XML", () => {
    expect(
      parsed(
        "reports/junit.XML",
        '<testsuites><testcase classname="a" name="t" time="0.5"/></testsuites>',
      ),
    ).toEqual([{ name: "t", status: "passed", suite: "a", ms: 500 }]);
    expect(failure("pom.xml", "<project/>")).toMatch(
      /^only JUnit test reports are read from \.xml files/,
    );
    expect(failure("bad.xml", "<testsuites>")).toBe("line 1: <testsuites> never closes");
  });

  it("caps lists in a file at the loaded-list limit, above the evaluator's", () => {
    const rows = Array.from({ length: LIMITS.loadedListLength + 1 }, (_, i) => i);
    expect(failure("a.json", JSON.stringify(rows))).toBe(
      `the file has ${LIMITS.loadedListLength + 1} rows; the limit is ${LIMITS.loadedListLength}`,
    );
    expect(failure("a.csv", ["n", ...rows].join("\n"))).toContain(
      `${LIMITS.loadedListLength + 1} rows`,
    );
    expect(failure("a.json", JSON.stringify({ deep: { rows } }))).toBe(
      `a list in the file has ${LIMITS.loadedListLength + 1} items; the limit is ${LIMITS.loadedListLength}`,
    );
    expect(parseDataFile("a.json", JSON.stringify(rows.slice(1))).ok).toBe(true);
  });

  it("rejects data posing as interpreter values", () => {
    for (const kind of ["node", "action", "binding"]) {
      const fake = { rows: [{ kind, type: "Button", props: {} }] };
      expect(failure("a.json", JSON.stringify(fake))).toBe(
        `\`kind: "${kind}"\` is reserved; loaded data cannot use it`,
      );
    }
    expect(failure("a.csv", "kind,type\nnode,Card")).toContain("reserved");
    expect(parsed("a.json", '{"kind": "invoice"}')).toEqual({ kind: "invoice" });
  });
});

describe("evaluate Snippet", () => {
  const FILE = "one\ntwo\nthree\nfour\nfive\n";

  /** The props of the spec's single Snippet, with `file` (raw text or a failure) loaded for every path it names. */
  function snippet(source: string, file?: string | LoadedData): Record<string, Value> {
    const compiled = program(source);
    const loaded: LoadedData | undefined =
      typeof file === "string" ? { ok: true, value: file } : file;
    const data = new Map(
      loaded === undefined
        ? []
        : collectLoads(compiled).map((request) => [dataKey(request), loaded] as const),
    );
    const { roots, diagnostics } = evaluate(compiled, {}, data);
    expect(diagnostics).toEqual([]);
    expect(roots[0].type).toBe("Snippet");
    return roots[0].props;
  }

  it("defaults to the whole file and drops the final newline", () => {
    expect(snippet('Snippet("a.py")', FILE)).toEqual({
      path: "a.py",
      shown: { status: "ready", code: "one\ntwo\nthree\nfour\nfive" },
      language: "python",
    });
    expect(snippet('Snippet("a.py", 4)', "a\r\nb\r\nc\r\nd\r\ne")).toMatchObject({
      shown: { code: "d\ne" },
    });
    expect(snippet('Snippet("a.py", to: 2)', FILE)).toMatchObject({ shown: { code: "one\ntwo" } });
  });

  it("reports file and range problems as `error`", () => {
    const missing: LoadedData = { ok: false, error: "file not found" };
    const failed = (error: string) => ({ shown: { status: "error", error } });
    expect(snippet('Snippet("a.ts")', missing)).toMatchObject(failed("file not found"));
    expect(snippet('Snippet("a.ts", 9)', FILE)).toMatchObject(
      failed("the file has 5 lines; `from` is 9"),
    );
    expect(snippet('Snippet("a.ts")', "")).toMatchObject(failed("the file is empty"));
    // Range mistakes show before the file arrives.
    expect(snippet('Snippet("a.ts", 5, 2)')).toMatchObject(failed("`from` (5) is after `to` (2)"));
    expect(snippet('Snippet("a.ts", 0)', FILE)).toMatchObject(
      failed("`from` must be a line number (1 or more), got 0"),
    );
    expect(snippet('Snippet("a.ts", 2, 3.5)', FILE)).toMatchObject(
      failed("`to` must be a line number (1 or more), got 3.5"),
    );
  });
});
