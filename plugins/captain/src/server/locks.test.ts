import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { loadedRuntime, pending, run, settle } from "../../test/run.ts";
import { call, toItsEnd, within } from "./effects.ts";
import { keyedLock, withCaptainLock, type Lines } from "./locks.ts";

const step = (log: string[], name: string, until?: Promise<unknown>) =>
  Effect.gen(function* () {
    log.push(`${name} starts`);
    if (until) yield* call(() => until);
    log.push(`${name} ends`);
  });

describe("one key", () => {
  test("runs one caller at a time in the order they came, and tells the later ones they waited", async () => {
    const lock = keyedLock();
    const log: string[] = [];
    const first = pending();
    const waited: boolean[] = [];
    const work = (name: string, until?: Promise<unknown>) =>
      run(
        lock("k", (late) => {
          waited.push(late);
          return step(log, name, until);
        }),
      );
    const all = [work("a", first.promise), work("b"), work("c")];
    await settle();
    expect(log).toEqual(["a starts"]);
    first.resolve();
    await Promise.all(all);
    expect(log).toEqual(["a starts", "a ends", "b starts", "b ends", "c starts", "c ends"]);
    expect(waited).toEqual([false, true, true]);
    await work("d");
    expect(waited.at(-1)).toBe(false);
  });

  test("a failure frees the key and reaches its caller", async () => {
    const lines: Lines = new Map();
    const lock = keyedLock(lines);
    const refused = new Error("refused");
    await expect(run(lock("k", () => Effect.fail(refused)))).rejects.toBe(refused);
    expect(lines.size).toBe(0);
    await expect(run(lock("k", () => Effect.succeed("next")))).resolves.toBe("next");
  });

  test("a caller that gives up while waiting never starts and lets nobody overtake the holder", async () => {
    const lines: Lines = new Map();
    const lock = keyedLock(lines);
    const log: string[] = [];
    const holder = pending();
    const a = run(lock("k", () => step(log, "a", holder.promise)));
    const stop = new AbortController();
    const b = run(
      lock("k", () => step(log, "b")),
      stop.signal,
    );
    stop.abort(new Error("gave up"));
    await expect(b).rejects.toThrow("gave up");
    const c = run(lock("k", () => step(log, "c")));
    await settle();
    expect(log).toEqual(["a starts"]);
    holder.resolve();
    await Promise.all([a, c]);
    await settle();
    expect(log).toEqual(["a starts", "a ends", "c starts", "c ends"]);
    expect(lines.size).toBe(0);
  });

  test("a holder that is interrupted stops, and keeps the key until its write has settled", async () => {
    const lines: Lines = new Map();
    const lock = keyedLock(lines);
    const log: string[] = [];
    const write = pending();
    const stop = new AbortController();
    const a = run(
      lock("k", () => step(log, "a", write.promise)),
      stop.signal,
    );
    await settle();
    stop.abort(new Error("gave up"));
    await expect(a).rejects.toThrow("gave up");
    const b = run(lock("k", () => step(log, "b")));
    await settle();
    expect(log).toEqual(["a starts"]);
    write.resolve();
    await b;
    expect(log).toEqual(["a starts", "b starts", "b ends"]);
    expect(lines.size).toBe(0);
  });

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

  test("a key held inside another holds the outer one as long", async () => {
    const [outer, inner] = [keyedLock(), keyedLock()];
    const log: string[] = [];
    const write = pending();
    const stop = new AbortController();
    const a = run(
      outer("k", () => inner("j", () => step(log, "a", write.promise))),
      stop.signal,
    );
    await settle();
    stop.abort(new Error("gave up"));
    await expect(a).rejects.toThrow("gave up");
    const b = run(outer("k", () => step(log, "b")));
    await settle();
    expect(log).toEqual(["a starts"]);
    write.resolve();
    await b;
  });

  test("giving up at the very moment of the turn still frees the key", async () => {
    const lines: Lines = new Map();
    const lock = keyedLock(lines);
    const holder = pending();
    const a = run(lock("k", () => call(() => holder.promise)));
    const stop = new AbortController();
    const b = run(
      lock("k", () => Effect.void),
      stop.signal,
    );
    await settle();
    holder.resolve();

    await a;
    stop.abort(new Error("gave up"));
    await b.catch(() => undefined);
    await expect(run(lock("k", () => Effect.succeed("next")))).resolves.toBe("next");
    await settle();
    expect(lines.size).toBe(0);
  });

  test("other keys do not wait", async () => {
    const lock = keyedLock();
    const held = pending();
    const slow = run(lock("one", () => call(() => held.promise)));
    await expect(run(lock("two", () => Effect.succeed("free")))).resolves.toBe("free");
    held.resolve();
    await slow;
  });
});

describe("two plugin instances during a reload", () => {
  const key = "thr_captain";
  const lines = () => (globalThis as { captainWriteLocks?: Lines }).captainWriteLocks!;
  afterEach(() => expect(lines().size).toBe(0));

  test("the next instance waits for a write the previous one still has on its way", async () => {
    const [previous, next] = [await loadedRuntime(), await loadedRuntime()];
    const log: string[] = [];
    const write = pending();
    const old = previous.run(withCaptainLock(key, () => step(log, "previous", write.promise)));
    const late = next.entry(withCaptainLock(key, () => step(log, "next")));
    await settle();
    await previous.unload();
    await settle();
    expect(log).toEqual(["previous starts"]);
    write.resolve();
    await Promise.all([old, late]);
    expect(log).toEqual(["previous starts", "previous ends", "next starts", "next ends"]);
    await next.unload();
  });

  test("a write that unloading interrupts still holds the key until bb has answered it", async () => {
    const [previous, next] = [await loadedRuntime(), await loadedRuntime()];
    const log: string[] = [];
    const write = pending();
    previous.spawn(withCaptainLock(key, () => step(log, "previous", write.promise)));
    await settle();
    await previous.unload();
    const late = next.entry(withCaptainLock(key, () => step(log, "next")));
    await settle();
    expect(log).toEqual(["previous starts"]);
    write.resolve();
    await late;
    expect(log).toEqual(["previous starts", "next starts", "next ends"]);
    await next.unload();
  });

  test("a waiter of the previous instance never starts once it is unloaded, and keeps the line", async () => {
    const [previous, next] = [await loadedRuntime(), await loadedRuntime()];
    const log: string[] = [];
    const write = pending();
    const holder = next.entry(withCaptainLock(key, () => step(log, "next", write.promise)));
    previous.spawn(withCaptainLock(key, () => step(log, "previous")));
    await settle();
    await previous.unload();
    const later = next.entry(withCaptainLock(key, () => step(log, "later")));
    await settle();
    expect(log).toEqual(["next starts"]);
    write.resolve();
    await Promise.all([holder, later]);
    await settle();
    expect(log).toEqual(["next starts", "next ends", "later starts", "later ends"]);
    await next.unload();
  });

  test("shares its line with a version that locks with promises alone", async () => {
    const next = await loadedRuntime();
    const log: string[] = [];
    // What a version before Effect leaves in the map: a promise that settles when its write has.
    const old = pending();
    lines().set(key, old.promise);
    const late = next.entry(withCaptainLock(key, () => step(log, "next")));
    await settle();
    expect(log).toEqual([]);
    old.resolve();
    await late;
    expect(log).toEqual(["next starts", "next ends"]);
    await next.unload();
  });

  test("a write that never answers holds the key only as long as its deadline", async () => {
    const next = await loadedRuntime();
    const hung = next.entry(
      withCaptainLock(key, () => call(() => new Promise<never>(() => {})).pipe(within(5))),
    );
    const late = next.entry(withCaptainLock(key, () => Effect.succeed("free")));
    await expect(hung).rejects.toThrow("no answer in 0.005s");
    await expect(late).resolves.toBe("free");
    await next.unload();
  });
});
