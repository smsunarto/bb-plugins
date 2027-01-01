/** What phone-layout.ts reads and reports. phone-layout.phone.test.ts has its checks of a page. */
import { describe, expect, test } from "vite-plus/test";
import { parsePhoneLayoutArgs, uniqueIssues, type PhoneLayoutIssue } from "./phone-layout";

describe("uniqueIssues", () => {
  test("keeps separate issues when the element and detail join to the same text", () => {
    const first: PhoneLayoutIssue = {
      kind: "clip",
      element: 'button "a"',
      detail: '"b" "c" is cut off',
    };
    const second = { ...first, element: 'button "a" "b"', detail: '"c" is cut off' };
    expect(uniqueIssues([first, second, { ...first }])).toEqual([first, second]);
  });
});

describe("parsePhoneLayoutArgs", () => {
  test("needs a session and a plugin", () => {
    expect(parsePhoneLayoutArgs(["--session", "s", "--plugin", "scott-tasks"])).toEqual({
      session: "s",
      plugin: "scott-tasks",
      json: false,
      allWraps: false,
    });
    expect(() => parsePhoneLayoutArgs(["--session", "s"])).toThrow("Usage");
  });
});
