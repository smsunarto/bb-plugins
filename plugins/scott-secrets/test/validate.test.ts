import { expect, test } from "vite-plus/test";
import { secretValueErrors, sudoPasswordError } from "../src/shared/validate.ts";

test("each failing value gets its own message naming the variable", () => {
  const errors = secretValueErrors(["EMPTY", "BIG", "MULTI", "UNSAFE", "OK"], {
    BIG: "a".repeat(16 * 1024 + 1),
    MULTI: "one\ntwo",
    UNSAFE: `a'b"c #d`,
    OK: "fine",
  });
  expect(errors).toEqual({
    EMPTY: "Enter a value for EMPTY.",
    BIG: "BIG is over 16 KiB.",
    MULTI: "MULTI must be on one line.",
    UNSAFE: expect.stringContaining("UNSAFE mixes"),
  });
});

test("values that fit a dotenv line pass", () => {
  expect(secretValueErrors(["A", "B"], { A: "a".repeat(16 * 1024), B: `it's` })).toEqual({});
});

test("sudo password must be present and single-line", () => {
  expect(sudoPasswordError("")).toBe("Enter the sudo password.");
  expect(sudoPasswordError("a\nb")).toBe("Enter the sudo password on one line.");
  expect(sudoPasswordError("ok")).toBeNull();
});
