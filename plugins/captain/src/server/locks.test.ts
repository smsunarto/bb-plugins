import { Effect } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { pending, run, settle } from "../../test/run.ts";
import { call, toItsEnd } from "./effects.ts";
import { keyedLock } from "./locks.ts";

const step = (log: string[], name: string, until?: Promise<unknown>) =>
  Effect.gen(function* () {
    log.push(`${name} starts`);
    if (until) yield* call(() => until);
    log.push(`${name} ends`);
  });

describe("one key", () => {
  test("a write run to its end holds the key through every call it makes", async () => {
    const lock = keyedLock();
    const log: string[] = [];
    const [first, second] = [pending(), pending()];
    const stop = new AbortController();
    const a = run(
      lock("k", () =>
        toItsEnd(
          Effect.andThen(step(log, "send", first.promise), step(log, "record", second.promise)),
        ),
      ),
      stop.signal,
    );
    await settle();
    stop.abort(new Error("gave up"));
    await expect(a).rejects.toThrow("gave up");
    const b = run(lock("k", () => step(log, "b")));
    first.resolve();
    await settle();
    expect(log).toEqual(["send starts", "send ends", "record starts"]);
    second.resolve();
    await b;
    expect(log.slice(3)).toEqual(["record ends", "b starts", "b ends"]);
  });
});
