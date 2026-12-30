import { expect, test } from "vite-plus/test";
import {
  handWrittenLanded,
  landedCommit,
  parsePrLink,
  prLookup,
  prUrl,
  sameCommit,
} from "./watch.ts";

const PR = "https://github.com/Acme/API/pull/12";

test("a short reference never equates two different commits", () => {
  const ref = { owner: "Acme", repo: "api", sha: "1234567" };
  const row = (suffix: string) => ({
    ref: { ...ref, owner: "acme", sha: ref.sha + suffix },
    branch: "main",
    headline: null,
    landed: true,
    url: "",
  });
  const a = row("a");
  const b = row("b");
  expect(sameCommit(a.ref, ref)).toBe(false);
  expect(sameCommit(a.ref, b.ref)).toBe(false);
  expect(sameCommit(a.ref, { ...a.ref, owner: "Acme" })).toBe(true);
  expect(landedCommit([a], ref)).toBe(a);
  expect(landedCommit([a, b], ref)).toBeUndefined();
  expect(landedCommit([b, a], a.ref)).toBe(a);
});

test("an indented Landed example stays code when a tab completes the indentation", () => {
  const line = '::source-control-landed{prs="acme/api#42"}';
  for (const prefix of ["    ", "\t", " \t", "  \t", "   \t"]) {
    expect(handWrittenLanded(prefix + line)).toBeNull();
  }
  expect(handWrittenLanded("   " + line)?.prs[0]?.number).toBe(42);
});

test.each(["`", "~"])("only a full matching fence ends a Landed example (%s)", (symbol) => {
  const fence = symbol.repeat(4);
  const line = '::source-control-landed{prs="acme/api#42"}';
  for (const inner of [
    symbol.repeat(3),
    fence + "info",
    fence + " extra",
    symbol === "~" ? "````" : "~~~~",
  ]) {
    expect(handWrittenLanded([fence + "md", inner, line, fence].join("\n"))).toBeNull();
  }
  expect(
    handWrittenLanded([fence + "md", "  " + fence + symbol + "\t", line].join("\r\n"))?.prs[0]
      ?.number,
  ).toBe(42);
});

test("only a link to a pull request itself is one Review can show", () => {
  expect(parsePrLink(PR)).toEqual({ owner: "Acme", repo: "API", number: 12 });
  expect(parsePrLink(`${PR}/`)).toEqual({ owner: "Acme", repo: "API", number: 12 });
  expect(parsePrLink("https://www.github.com/acme/api/pull/3")).toMatchObject({ number: 3 });
  for (const other of [
    `${PR}/files`,
    `${PR}/commits/abc1234`,
    `${PR}#issuecomment-1`,
    `${PR}?w=1`,
    "https://github.com/acme/api/issues/12",
    "https://gitlab.com/acme/api/pull/12",
    "http://github.com/acme/api/pull/12",
    "acme/api#12",
    "https://github.com/acme/api/pull/0",
  ])
    expect(parsePrLink(other)).toBeNull();
});

test("a pull request's page and lookup key, whatever its case", () => {
  const ref = { owner: "Acme", repo: "API", number: 12 };
  expect(prUrl(ref)).toBe(PR);
  expect(parsePrLink(prUrl(ref))).toEqual(ref);
  expect(prLookup(ref)).toBe("pr:acme/api#12");
});
