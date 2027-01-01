/**
 * Inbound redaction (inbound-redact.ts): best-effort and rule-based, for what
 * comes from Linear into bb. Every credential here is synthetic, built by
 * concatenation, and never a real secret.
 */
import { describe, expect, test } from "vite-plus/test";
import { redact } from "../src/server/activities.ts";
import { redactInbound } from "../src/server/inbound-redact.ts";

const basic = ["dGVz", "dDp0", "ZXN0"].join("");
const bearer = ["mF_9", ".B5f-4.1JqM"].join("");

describe("redactInbound", () => {
  test("an Authorization value is redacted whole, at any length, in each form", () => {
    for (const [text, leaked] of [
      // A header entry list, as JSON.stringify(Array.from(headers)) gives it.
      [
        JSON.stringify([
          ["authorization", `Basic ${basic}`],
          ["accept", "*/*"],
        ]),
        basic,
      ],
      [JSON.stringify([["Authorization", `Bearer ${bearer}`]]), bearer],
      // Short Basic and Bearer credentials in a header line.
      ["Authorization: Basic dGVz", "dGVz"],
      ["Authorization: Bearer abc123", "abc123"],
      ["Proxy-Authorization: Basic Zm9v", "Zm9v"],
      // A JSON pair, also escaped inside a string, and a JS object.
      [JSON.stringify({ headers: { Authorization: `Bearer ${bearer}` } }), bearer],
      [JSON.stringify(JSON.stringify({ authorization: `Basic ${basic}` })), basic],
      [`fetch(url, { headers: { authorization: 'Bearer ${bearer}' } })`, bearer],
      // A query or form.
      [`GET /api?authorization=${bearer}&page=2`, bearer],
    ] as const) {
      const out = redactInbound(text);
      expect(out, text).not.toContain(leaked);
      expect(out, text).toContain("[redacted]");
    }
    expect(redactInbound("Authorization: Bearer abc123\nnext line")).toBe(
      "Authorization: [redacted]\nnext line",
    );
    expect(redactInbound(`GET /api?authorization=${bearer}&page=2`)).toBe(
      "GET /api?authorization=[redacted]&page=2",
    );
  });

  test("finding 1: a Digest value with quoted parameters is redacted whole in each form", () => {
    const digest = 'Digest username="ada", realm="api", nonce="n0nce", response="6629fae49393a053"';
    const forms = [
      `Authorization: ${digest}\nnext line`,
      JSON.stringify({ headers: { Authorization: digest }, after: "kept" }),
      JSON.stringify([
        ["authorization", digest],
        ["accept", "*/*"],
      ]),
      JSON.stringify(JSON.stringify({ authorization: digest, after: "kept" })),
    ];
    for (const text of forms) {
      const out = redactInbound(text);
      expect(out, text).not.toContain("6629fae49393a053");
      expect(out, text).not.toContain("n0nce");
    }
    expect(redactInbound(forms[0]!)).toBe("Authorization: [redacted]\nnext line");
    expect(JSON.parse(redactInbound(forms[1]!))).toEqual({
      headers: { Authorization: "[redacted]" },
      after: "kept",
    });
    expect(JSON.parse(redactInbound(forms[2]!))).toEqual([
      ["authorization", "[redacted]"],
      ["accept", "*/*"],
    ]);
    expect(JSON.parse(JSON.parse(redactInbound(forms[3]!)))).toEqual({
      authorization: "[redacted]",
      after: "kept",
    });
  });

  test("finding 3: a configured secret is redacted at any length", () => {
    expect(redactInbound("the client secret is s3cr3t7 here", ["s3cr3t7"])).toBe(
      "the client secret is [redacted] here",
    );
  });

  test("prefixed tokens, JWTs and configured secrets are redacted", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");
    for (const token of [
      `ghp_${"a".repeat(36)}`,
      `gho_${"a".repeat(36)}`,
      `ghu_${"a".repeat(36)}`,
      `ghs_${"a".repeat(36)}`,
      `ghr_${"a".repeat(36)}`,
      `github_pat_${"a".repeat(40)}`,
      `xoxb-${"1".repeat(24)}`,
      `xoxp-${"1".repeat(24)}`,
      `sk-${"a".repeat(32)}`,
      `sk_live_${"a".repeat(24)}`,
      `rk_live_${"a".repeat(24)}`,
      `lin_api_${"a".repeat(32)}`,
      `lin_oauth_${"a".repeat(32)}`,
      `AKIA${"A".repeat(16)}`,
      jwt,
    ]) {
      expect(redactInbound(`use ${token} here`), token).toBe("use [redacted] here");
    }
    expect(redactInbound("known: my-own-secret-value", ["my-own-secret-value"])).toBe(
      "known: [redacted]",
    );
  });

  test("the outbound redactor is unchanged by it", () => {
    expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(redact("OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstu")).toBe(
      "OPENAI_API_KEY=[redacted]",
    );
  });
});
