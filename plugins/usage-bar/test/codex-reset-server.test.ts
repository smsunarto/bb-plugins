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
  test("happens once for all windows, and at most every 5 minutes", async () => {
    const { site, ask } = await start();
    const answers = await Promise.all(Array.from({ length: 8 }, () => ask()));
    expect(site.requests).toHaveLength(1);
    expect(answers.every(({ reading }) => reading?.chance24h === 43)).toBe(true);
    site.now += 5 * MINUTE - 1;
    expect(await ask({ wait: true })).toMatchObject({ pending: false, ageMs: 5 * MINUTE - 1 });
    expect(site.requests).toHaveLength(1);
    site.now += 1;
    await Promise.all(Array.from({ length: 8 }, () => ask({ wait: true })));
    expect(site.requests).toHaveLength(2);
  });

  test("happens once however many windows ask while it runs", async () => {
    const { site, ask } = await start();
    await ask();
    site.now += 6 * MINUTE;
    let release = () => {};
    site.reply = () => new Promise((resolve) => (release = () => resolve(Response.json(feed))));
    const answers = [await ask(), ...(await Promise.all([ask(), ask(), ask(), ask()]))];
    expect(answers.map(({ pending }) => pending)).toEqual([true, true, true, true, true]);
    // Past the point where another read would be due, had this one not been running.
    site.now += 6 * MINUTE;
    expect(await ask()).toMatchObject({ pending: true });
    const last = ask({ wait: true });
    release();
    expect(await last).toMatchObject({ pending: false, ageMs: 0 });
    expect(site.requests).toHaveLength(2);
    site.now += 5 * MINUTE;
    site.reply = ok;
    await ask();
    expect(await ask({ wait: true })).toMatchObject({ pending: false, ageMs: 0 });
    expect(site.requests).toHaveLength(3);
  });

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

  test("does not happen until a window asks", async () => {
    const { site } = await start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(site.requests).toHaveLength(0);
  });

  test("answers with the kept reading at once while a slow site is read", async () => {
    const { site, ask } = await start();
    await ask();
    site.now += 6 * MINUTE;
    let release = () => {};
    site.reply = () => new Promise((resolve) => (release = () => resolve(Response.json(feed))));
    expect(await ask()).toMatchObject({ pending: true, ageMs: 6 * MINUTE });
    const next = ask({ wait: true });
    release();
    expect(await next).toMatchObject({ pending: false, ageMs: 0 });
    expect(site.requests).toHaveLength(2);
  });

  test("a restart keeps the reading and the 5 minutes", async () => {
    const first = await start();
    await first.ask();
    const second = await start({ stored: first.stored });
    second.site.now += MINUTE;
    expect(await second.ask()).toMatchObject({ ageMs: MINUTE, reading: { chance24h: 43 } });
    expect(second.site.requests).toHaveLength(0);
  });

  test("sends the site no more than a generic name", async () => {
    const { site, ask } = await start();
    await ask();
    expect(site.requests).toEqual([
      {
        url: "https://codex-reset.com/api/forecast",
        headers: { Accept: "application/json", "User-Agent": "bb-usage-bar" },
        credentials: "omit",
        redirect: "error",
        signal: expect.any(AbortSignal),
      },
    ]);
  });
});

describe("a failed read", () => {
  test("keeps the last answer, with its age", async () => {
    const { site, ask } = await start();
    await ask();
    site.now += 90 * MINUTE;
    site.reply = down;
    expect(await ask({ wait: true })).toMatchObject({
      failed: true,
      ageMs: 90 * MINUTE,
      reading: { chance24h: 43 },
    });
  });

  test("with no earlier answer says so", async () => {
    const { site, ask } = await start();
    site.reply = down;
    expect(await ask()).toEqual({
      enabled: true,
      reading: null,
      ageMs: null,
      failed: true,
      pending: false,
    });
  });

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

  test("that timed out is not repeated at once by Retry, or by each Retry in turn", async () => {
    const { site, ask } = await start();
    const timeOut: Reply = () => {
      site.now += 10_000;
      return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    };
    site.reply = timeOut;
    await ask();
    const retry = () => ask({ wait: true, retry: true });
    await Promise.all([retry(), retry()]);
    expect(site.requests).toHaveLength(1);
    site.now += 10_000;
    await Promise.all([retry(), retry()]);
    expect(site.requests).toHaveLength(2);
  });

  test("stops reading an answer that is too long, or not the answer", async () => {
    const { site, ask } = await start();
    let sent = 0;
    let isCancelled = false;
    const endless = (status: number) =>
      new Response(
        new ReadableStream({
          pull(controller) {
            sent += 16_384;
            controller.enqueue(new Uint8Array(16_384).fill(32));
          },
          cancel: () => void (isCancelled = true),
        }),
        { status },
      );
    for (const status of [200, 503]) {
      [sent, isCancelled] = [0, false];
      site.reply = () => endless(status);
      expect(await ask({ wait: true })).toMatchObject({ reading: null, failed: true });
      expect<boolean>(isCancelled).toBe(true);
      expect(sent).toBeLessThanOrEqual(8 * 16_384);
      site.now += 5 * MINUTE;
    }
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

  test.each<[string, Reply]>([
    ["is not JSON", () => new Response("<html>")],
    ["lacks the parts the chip needs", () => Response.json({ ...feed, reset_outlook: null })],
    ["has a date that is not one", () => Response.json({ ...feed, last_reset_at: "soon" })],
    ["never comes", () => Promise.reject(new TypeError("fetch failed"))],
  ])("is what an answer that %s counts as", async (_, reply) => {
    const { site, ask } = await start();
    site.reply = reply;
    expect(await ask()).toMatchObject({ reading: null, failed: true });
  });
});

test("the saved answer reads as the promise, the front page's chances and the last reset", () => {
  expect(parseForecast(feed)).toEqual({
    promise: {
      summary: "We will reset again tomorrow",
      url: "https://x.com/thsottiaux/status/2137714741552595054",
      saidAt: Date.parse("2026-12-29T00:58:05Z"),
      targetAt: Date.parse("2026-12-30T07:59:59.999Z"),
      isDeadline: true,
    },
    lastResetAt: Date.parse("2026-12-28T23:32:02Z"),
    chance24h: 43,
    chance48h: 67,
    updatedAt: Date.parse("2026-12-29T10:30:49.073Z"),
  });
  expect(parseForecast({ ...feed, official_signal: null }).promise).toBeNull();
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
  test("is on by default, and off keeps the site unread", async () => {
    expect(await (await start()).ask()).toMatchObject({ enabled: true });
    const { site, ask } = await start({ settings: { codexResetChip: false } });
    expect(await ask({ wait: true, retry: true })).toEqual({ enabled: false } as never);
    expect(site.requests).toHaveLength(0);
  });

  test("tells open windows when it changes", async () => {
    const { harness } = await start();
    const signals = () => harness.realtimeSignals.map(({ channel }) => channel);
    expect(signals()).toEqual([]);
    await harness.setSettings({ codexResetChip: false });
    expect(signals()).toEqual(["codex-reset-setting"]);
  });
});
