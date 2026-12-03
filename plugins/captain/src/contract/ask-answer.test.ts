import { describe, expect, test } from "vitest";
import {
  ANSWER_TRIM_SQL,
  answerIs,
  answerLength,
  answerLine,
  answerProblem,
  characters,
  trimAnswer,
} from "./ask-answer.ts";

describe("answerLine", () => {
  test("an option or a short line shows whole", () => {
    expect(answerLine("Red")).toEqual({ text: "Red", full: true });
    expect(answerLine("  indented")).toEqual({ text: "indented", full: true });
  });

  test("a short answer with a trailing newline arrives whole, trimmed", () => {
    expect(answerLine("Redis\n")).toEqual({ text: "Redis", full: true });
    expect(answerLine("\r\n  Redis \u0085")).toEqual({ text: "Redis", full: true });
  });

  test("an emoji at the 120th character ends the preview whole, never half a pair", () => {
    const answer = `${"a".repeat(119)}🙂${"b".repeat(100)}`;
    const { text, full } = answerLine(answer);
    expect(full).toBe(false);
    expect(text).toBe(`${"a".repeat(119)}🙂…`);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });

  test.each([
    ["LINE SEPARATOR", "\u2028"],
    ["PARAGRAPH SEPARATOR", "\u2029"],
    ["CR", "\r"],
    ["vertical tab", "\v"],
    ["form feed", "\f"],
    ["NEXT LINE", "\u0085"],
  ])("a %s breaks the line, so the preview stops at it", (_name, separator) => {
    expect(answerLine(`first${separator}second`)).toEqual({ text: "first…", full: false });
  });

  test("the preview starts at the first words and drops its own closing punctuation", () => {
    expect(answerLine("\n\n  Go with the workspace.\nBecause…")).toEqual({
      text: "Go with the workspace…",
      full: false,
    });
  });
});

describe("the answer rule", () => {
  test("counts code points after CRLF becomes one line break", () => {
    expect(answerLength("🙂\r\n".replace(/\r\n/gu, "\n"))).toBe(2);
    expect(answerProblem(`${"a".repeat(3_999)}\r\n`)).toBeNull();
    expect(answerProblem(`${"a".repeat(3_999)}🙂`)).toBeNull();
    expect(answerProblem(`${"a".repeat(4_000)}🙂`)).toEqual({
      kind: "too-long",
      length: 4_001,
      over: 1,
    });
  });

  test("blank is only spaces and line breaks, every line break included", () => {
    expect(answerProblem(" \u2028\r\n\t\v\f\u0085\u2029")).toEqual({ kind: "blank" });
  });

  test("an answer matches an option once trimmed; the SQL trims the same set", () => {
    expect(answerIs("Ship ", "Ship")).toBe(true);
    expect(answerIs("\u0085Ship\r\n", "Ship")).toBe(true);
    expect(answerIs("Ship it", "Ship")).toBe(false);
    expect(answerIs("ship", "Ship")).toBe(false);
    expect(answerIs(null, "Ship")).toBe(false);
    expect(trimAnswer("\u0085\u3000 x \ufeff")).toBe("x");
    expect(ANSWER_TRIM_SQL).toMatch(/^char\(9, 10, 11, 12, 13, 32, 133, /u);
  });
});

test("characters is singular for one", () => {
  expect(characters(1)).toBe("1 character");
  expect(characters(0)).toBe("0 characters");
  expect(characters(4_001)).toBe("4,001 characters");
});
