import { expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expectEnded, fakeBinary } from "./antigravity-cli.fixture.ts";
import { parseUsage, turnStop, readAgyUsage } from "./antigravity-usage.ts";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const HOUR = 60 * 60_000;
type Bucket = Record<string, unknown>;

const weekly = { window: "weekly", remaining_fraction: 0.46, reset_time: "2027-01-02T22:43:49Z" };
const fiveHour = { window: "5h", remaining_fraction: 1 };
/** `agy usage --json` as agy 1.6.5 prints it. */
const usage = (gemini: Bucket[], other: Bucket[] = [weekly, fiveHour]) => ({
  conversation_id: "",
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        { name: "Gemini Models", buckets: gemini },
        { name: "Claude and GPT models", buckets: other },
      ],
    },
  },
});
/** When the Gemini group's spent limits are back; null with quota left, undefined when unknown. */
const gemini = (...buckets: Bucket[]) => {
  const reading = parseUsage(usage(buckets), NOW);
  if (reading.status !== "ok") throw new Error(reading.status);
  return reading.spentUntil.gemini;
};

test("missing numbers and other answers are unknown, never spent", () => {
  // One known limit with quota left doesn't speak for the other; a spent one does.
  expect(gemini({ window: "5h", remaining_fraction: 0.76 }, { window: "weekly" })).toBeUndefined();
  expect(gemini({ window: "5h", remaining_fraction: 0.76 })).toBeUndefined();
  expect(gemini({ window: "5h", remaining_fraction: 0 }, { window: "weekly" })).toBe(
    NOW + 5 * HOUR,
  );
  expect(gemini({ window: "5h", disabled: true }, weekly)).toBeNull();
  expect(gemini({ window: "5h" })).toBeUndefined();
  for (const body of [null, "text", { status: "ERROR" }, { status: "SUCCESS", command: null }]) {
    expect(parseUsage(body, NOW)).toEqual({ status: "unknown" });
  }
  expect(parseUsage(usage([], []), NOW)).toEqual({ status: "unknown" });
});

test("agy's notice is read with its countdown, only as a turn's last line", () => {
  const notice = (rest: string) => `⚠ Individual quota reached.${rest}`;
  const upgrade = " Please upgrade your subscription to increase your limits.";
  const read = (text: string | null, failed = false) => turnStop(text, NOW, failed);
  expect(read(`\n${notice(`${upgrade} Resets in 2m11s.`)}\n`)).toEqual({
    signedOut: false,
    backAt: NOW + 131_000,
  });
  expect(read(`Some work.\n${notice(`${upgrade} Resets in 3d4h5m6s.`)}`)).toEqual({
    signedOut: false,
    backAt: NOW + (((3 * 24 + 4) * 60 + 5) * 60 + 6) * 1000,
  });
  expect(read(notice(""))).toEqual({ signedOut: false, backAt: null });
  // A countdown agy wouldn't write is no countdown.
  expect(read(notice(` Resets in ${"9".repeat(310)}d.`))).toEqual({
    signedOut: false,
    backAt: null,
  });
  expect(read(`It said "${notice("")}"`)).toBeNull();
  expect(read(`${notice("")}\nThen it went on.`)).toBeNull();
  expect(read(null)).toBeNull();
  expect(read("Provider error\nRESOURCE_EXHAUSTED (code 429)", true)).toEqual({
    signedOut: false,
    backAt: null,
  });
  expect(read("Provider error\nRESOURCE_EXHAUSTED (code 429)")).toBeNull();
  expect(read("Command failed", true)).toBeNull();
  // A refused sign-in, only when the turn failed on it.
  for (const words of ["Authentication required. Please sign in.", "error: please sign in again"]) {
    expect(read(words, true)).toEqual({ signedOut: true, backAt: null });
    expect(read(words)).toBeNull();
  }
});

async function fakeAgy(script: string) {
  const { dir, binary } = await fakeBinary(script);
  return {
    dir,
    read: (options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
      readAgyUsage({ binary, ...options }),
  };
}

test("agy is asked for usage as the keyring's account, and its answer or refusal is read", async () => {
  const { dir, read } = await fakeAgy(
    `echo "$*" > $DIR/seen\necho '${JSON.stringify(usage([weekly, fiveHour]))}'`,
  );
  expect(await read()).toMatchObject({ status: "ok", spentUntil: { gemini: null } });
  expect(await readFile(join(dir, "seen"), "utf8")).toBe("usage --json\n");

  const broken = await fakeAgy(`echo "dial tcp: no route to host" >&2; exit 1`);
  expect(await broken.read()).toEqual({ status: "unknown" });
  expect(await readAgyUsage({ binary: () => null })).toEqual({ status: "unknown" });
  expect(await readAgyUsage({ binary: () => join(dir, "missing") })).toEqual({ status: "unknown" });
});

test("a refused sign-in is reported as soon as agy says so, though it goes on waiting", async () => {
  const { dir, read } = await fakeAgy(
    `sleep 60 & echo $! > $DIR/child; echo "Please sign in with agy login" >&2; wait`,
  );
  expect(await read()).toEqual({ status: "signed-out" });
  await expectEnded(dir);
});
