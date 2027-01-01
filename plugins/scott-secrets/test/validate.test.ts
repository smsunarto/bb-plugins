import { expect, test } from "vite-plus/test";
import { sudoPasswordError } from "../src/shared/validate.ts";

test("sudo password must be present and single-line", () => {
  expect(sudoPasswordError("")).toBe("Enter the sudo password.");
  expect(sudoPasswordError("a\nb")).toBe("Enter the sudo password on one line.");
  expect(sudoPasswordError("ok")).toBeNull();
});
