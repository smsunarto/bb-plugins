import { expect, test } from "vite-plus/test";
import { parseGroup } from "./directive.ts";
import { changeKeySchema } from "./ids.ts";

const a = changeKeySchema.parse("gh:acme/api:scott:scott/one");

test("a group's untrusted attributes must name 2 to 25 distinct valid Changes", () => {
  const encode = (list: unknown) => encodeURIComponent(JSON.stringify(list));
  expect(parseGroup({ changes: encode([[a, null]]) })).toBeNull();
  expect(
    parseGroup({
      changes: encode([
        [a, null],
        [a, "abc1234"],
      ]),
    }),
  ).toBeNull();
  expect(
    parseGroup({
      changes: encode([
        [a, null],
        [42, null],
      ]),
    }),
  ).toBeNull();
  expect(parseGroup({ changes: encode(Array.from({ length: 26 }, () => [a, null])) })).toBeNull();
  expect(parseGroup({ changes: "%7Bnot json" })).toBeNull();
});
