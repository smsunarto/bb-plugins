import { describe, expect, test } from "vitest";
import { answerLength, answerLine, answerProblem, characters } from "./ask-answer.ts";

describe("answerLine", () => {
  test("an option or a short line shows whole", () => {
    expect(answerLine("Red")).toEqual({ text: "Red", full: true });
    expect(answerLine("  indented")).toEqual({ text: "  indented", full: true });
  });

  test("an emoji at the 120th character ends the preview whole, never half a pair", () => {
    const answer = `${"a".repeat(119)}🙂${"b".repeat(100)}`;
    const { text, full } = answerLine(answer);
    expect(full).toBe(false);
    expect(text).toBe(`${"a".repeat(119)}🙂…`);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });

  test.each([
    ["LINE SEPARATOR", " "],
    ["PARAGRAPH SEPARATOR", " "],
    ["CR", "\r"],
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

  test("blank is only spaces and line breaks, LINE SEPARATOR included", () => {
    expect(answerProblem("  \r\n\t")).toEqual({ kind: "blank" });
  });
});

test("characters is singular for one", () => {
  expect(characters(1)).toBe("1 character");
  expect(characters(0)).toBe("0 characters");
  expect(characters(4_001)).toBe("4,001 characters");
});
