import { describe, expect, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { createForecast, parseForecast, safeLink } from "../src/server/lib/codex-reset.ts";
import { usageBarPlugin } from "../src/server/server.ts";
import type { ResetAnswer } from "../src/shared/codex-reset-contract.ts";
import feed from "./fixtures/codex-reset-forecast.json";

const MINUTE = 60_000;
type Reply = () => Response | Promise<Response>;
const ok: Reply = () => Response.json(feed);
const down: Reply = () => new Response("down", { status: 503 });
type On = Extract<ResetAnswer, { enabled: true }>;

/** The plugin on a fixed clock, with a stand-in for the site. No test reaches the real one. */
async function start({ stored = new Map<string, unknown>(), settings = {} } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "usage-bar", settings });
  bb.storage.kv.get = async (key) => structuredClone(stored.get(key)) as never;
  bb.storage.kv.set = async (key, value) => void stored.set(key, structuredClone(value));
  const site = {
    now: Date.parse("2026-12-29T10:31:00Z"),
    reply: ok,
    requests: [] as (RequestInit & { url: string })[],
  };
  await usageBarPlugin({
    readAntigravity: async () => null,
    forecast: {
      now: () => site.now,
      fetch: (async (url: string, init: RequestInit) => {
        site.requests.push({ ...init, url });
        return site.reply();
      }) as typeof fetch,
    },
  })(bb);
  const ask = async (input: Partial<{ wait: boolean; retry: boolean }> = {}) =>
    (await harness.callRpc("codexReset", { wait: false, retry: false, ...input })) as On;
  return { site, harness, ask, stored };
}

describe("reading the site", () => {
  test("leaves no second read waiting behind the one that runs", async () => {
    let now = Date.parse("2026-12-29T10:31:00Z");
    let release = () => {};
    let started = 0;
    let reply = ok;
    const forecast = createForecast({
      kv: { get: async () => undefined, set: async () => {} },
      now: () => now,
      fetch: (async () => reply()) as unknown as typeof fetch,
    });
    const ask = () =>
      Effect.runPromise(
        forecast.ask({ wait: false, retry: false }, (read) => {
          started++;
          Effect.runFork(read);
        }),
      );
    await ask();
    now += 5 * MINUTE;
    reply = () => new Promise((resolve) => (release = () => resolve(Response.json(feed))));
    await Promise.all([ask(), ask(), ask(), ask(), ask()]);
    expect(started).toBe(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    now += 5 * MINUTE;
    await ask();
    expect(started).toBe(2);
    release();
  });
});

describe("a failed read", () => {
  test("waits 5 minutes too, unless the person presses Retry", async () => {
    const { site, ask } = await start();
    site.reply = down;
    await ask();
    await ask();
    await ask({ wait: true, retry: true });
    expect(site.requests).toHaveLength(1);
    site.now += 10_000;
    site.reply = ok;
    const retried = await Promise.all([
      ask({ wait: true, retry: true }),
      ask({ wait: true, retry: true }),
    ]);
    expect(site.requests).toHaveLength(2);
    expect(retried.map(({ failed }) => failed)).toEqual([false, false]);
    // With nothing to retry, the button's request is an ordinary one.
    site.now += MINUTE;
    await ask({ wait: true, retry: true });
    expect(site.requests).toHaveLength(2);
  });

  test("leaves one clean line in the log", async () => {
    const { site, ask, harness } = await start();
    const secret = "\u001b[31msecret\nline";
    const replies: [Reply, string][] = [
      [down, "HTTP 503"],
      [() => new Response(secret), "the answer is not JSON"],
      [() => Response.json({ [secret]: secret }), "the answer lacks what the chip needs"],
      [() => new Response(" ".repeat(70_000)), "the answer is too long"],
      [
        () => Promise.reject(new DOMException(secret, "TimeoutError")),
        "no answer within 10 seconds",
      ],
      [() => Promise.reject(new TypeError(secret)), "the site could not be reached"],
    ];
    for (const [reply] of replies) {
      site.reply = reply;
      await ask({ wait: true });
      site.now += 5 * MINUTE;
    }
    expect(
      harness.logEntries.filter(({ level }) => level === "warn").map(({ message }) => message),
    ).toEqual(replies.map(([, reason]) => `usage-bar: could not read codex-reset.com: ${reason}`));
  });
});

test("the promise is one plain line, cut between whole characters", () => {
  const summary = (text: string) =>
    parseForecast({ ...feed, official_signal: { ...feed.official_signal, summary: text } }).promise!
      .summary;
  expect(summary(" We\u202e will\u0000\n\u2028 reset\u2069\u200f ")).toBe("We will reset");
  const family = "👨‍👩‍👧‍👦";
  expect(summary(`${family} إعادة`)).toBe(`${family} إعادة`);
  // 11 units each, so the 400th falls inside the 37th.
  expect(summary(family.repeat(50))).toBe(family.repeat(36));
  expect(summary(`a${"\u0301".repeat(9_000)}`)).toBe("");
});

test.each<[string | null, boolean]>([
  ["https://x.com/a/status/1", true],
  [`https://x.com/${"a".repeat(2_034)}`, true],
  [`https://x.com/${"a".repeat(2_035)}`, false],
  [`https://x.com/${"é".repeat(400)}`, false],
  ["https://twitter.com/a/status/1", true],
  ["https://codex-reset.com/timeline", true],
  ["http://x.com/a", false],
  ["https://x.com.evil.example/a", false],
  ["https://evil.example/x.com", false],
  ["https://x.com@evil.example/", false],
  ["https://user:pass@x.com/", false],
  ["https://x.com:8443/", false],
  ["javascript:alert(1)//x.com", false],
  ["not a link", false],
  [null, false],
])("%s may open: %p", (link, allowed) => {
  expect(safeLink(link) !== null).toBe(allowed);
});

describe("the setting", () => {
  test("tells open windows when it changes", async () => {
    const { harness } = await start();
    const signals = () => harness.realtimeSignals.map(({ channel }) => channel);
    expect(signals()).toEqual([]);
    await harness.setSettings({ codexResetChip: false });
    expect(signals()).toEqual(["codex-reset-setting"]);
  });
});
