import { describe, expect, test } from "vite-plus/test";
import { redact } from "../src/server/activities.ts";
import {
  type BlockStore,
  BURST,
  REFRESH_CALLS,
  REFRESH_WINDOW_MS,
  RateGate,
  RATE_PER_HOUR,
} from "../src/server/rate-gate.ts";

describe("thread events to activities", () => {
  test("secret-shaped text and known secrets are redacted", () => {
    const text = [
      "Authorization: Bearer abcdefghijklmnop",
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstu",
      'config {"client_secret": "hush-hush-hush"}',
      "git clone https://user:pa55word@github.com/x/y",
      "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "lin_oauth_0123456789abcdef0123",
      "known: my-own-secret-value",
    ].join("\n");
    const out = redact(text, ["my-own-secret-value"]);
    for (const leaked of [
      "abcdefghijklmnop",
      "sk-proj-abcdefghijklmnopqrstu",
      "hush-hush-hush",
      "pa55word",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "lin_oauth_0123456789abcdef0123",
      "my-own-secret-value",
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("OPENAI_API_KEY=[redacted]");
    expect(out).toContain("Authorization: Bearer [redacted]");
  });

  test("authorization schemes redact credentials, never prose", () => {
    for (const [text, leaked] of [
      ["Proxy-Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
      ['headers: { auth: "Bearer abcdefghijkl" }', "abcdefghijkl"],
      ["curl -H 'X-Auth-Token: token abcdefghijklmnop'", "abcdefghijklmnop"],
      ["the header was Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
      ["send bearer eyJhbGciOiJIUzI1NiJ9.e30.sig0123", "eyJhbGciOiJIUzI1NiJ9.e30.sig0123"],
    ] as const) {
      expect(redact(text)).not.toContain(leaked);
    }
    for (const prose of [
      "Add basic pagination",
      "basic authentication flow",
      "bearer of bad news",
      "Note: basic pagination for the token refresher",
      "A token refreshed meanwhile keeps working.",
    ]) {
      expect(redact(prose)).toBe(prose);
    }
  });
});

describe("rate gate", () => {
  const memory = (): BlockStore & { saved: Map<string, number> } => {
    const saved = new Map<string, number>();
    return {
      saved,
      load: (org) => saved.get(org) ?? null,
      save: (org, until) => saved.set(org, until),
    };
  };

  const tokenMs = 3_600_000 / RATE_PER_HOUR;

  test("every call spends a token: at most the refill plus the burst an hour, per workspace", () => {
    const gate = new RateGate(memory());
    let sent = 0;
    for (let now = 0; now < 3_600_000; now += 100) if (gate.take("org", now) === 0) sent += 1;
    expect(sent).toBeLessThanOrEqual(RATE_PER_HOUR + BURST);
    expect(sent).toBeGreaterThan(RATE_PER_HOUR - 10);
    // Another workspace has its own bucket.
    expect(gate.take("other", 3_600_000)).toBe(0);
  });

  test("endless refreshes take at most a tenth of the refill from steady reads", () => {
    const gate = new RateGate(memory());
    while (gate.take("org", 0) === 0);
    const minutes = 30;
    let reads = 0;
    for (let now = 0; now < minutes * 60_000; now += tokenMs) {
      // The refresh always asks first.
      const refresh = gate.admitData("org", now, false, "issues", "refresh");
      const read = gate.admitData("org", now, false, "comments");
      for (const settle of [refresh, read])
        if (typeof settle === "function") settle(new Headers({ "x-complexity": "50" }));
      if (typeof read === "function") reads++;
    }
    const refill = (RATE_PER_HOUR / 60) * minutes;
    expect(reads).toBeGreaterThan(0.89 * refill);
    const passed = (REFRESH_CALLS * minutes * 60_000) / REFRESH_WINDOW_MS;
    expect(gate.spending("org", minutes * 60_000)).toMatch(new RegExp(`issues/refresh=${passed}$`));
  });
});
