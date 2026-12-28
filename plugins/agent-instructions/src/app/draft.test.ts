import { expect, test } from "bun:test";
import type { Rule, RulesState } from "../shared/rules.ts";
import { NOT_SAVED_READ_ONLY, readOnlyRefusal as readOnlyRefusalOf } from "../shared/block.ts";
import { createRulesDraft } from "./draft.ts";

function rule(id: string): Rule {
  return {
    id,
    name: id,
    enabled: true,
    instructions: `${id}.`,
    when: { hosts: [], providers: [], models: [], projects: [] },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const names = (draft: ReturnType<typeof createRulesDraft>) =>
  draft.snapshot().draft.map((candidate) => candidate.id);

const settle = () => new Promise((done) => setTimeout(done, 5));

/** Resolves once `done` holds, checked now and after each draft update; no time budget to miss under load. */
function until(draft: ReturnType<typeof createRulesDraft>, done: () => boolean) {
  return new Promise<void>((resolve) => {
    if (done()) return resolve();
    const off = draft.subscribe(() => {
      if (!done()) return;
      off();
      resolve();
    });
  });
}

test("a newer revision fetched during a save is shown once the save lands", async () => {
  const reply = deferred<RulesState & { saved: boolean }>();
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {} });
  draft.connect(() => reply.promise);
  draft.receive({ revision: 1, rules: [rule("a")] });
  const mine = [rule("mine")];
  draft.edit(mine);
  await settle();

  draft.receive({ revision: 3, rules: [rule("mine"), rule("cli")] });
  expect(names(draft)).toEqual(["mine"]);
  reply.resolve({ revision: 2, rules: mine, saved: true });
  await settle();

  expect(names(draft)).toEqual(["mine", "cli"]);
  expect(draft.snapshot().base.revision).toBe(3);
});

test("an edit is scheduled, then sending, then idle once its save lands", async () => {
  const reply = deferred<RulesState & { saved: boolean }>();
  const draft = createRulesDraft({ delayMs: 10, onStored: () => {} });
  draft.connect(() => reply.promise);
  const server = { revision: 1, rules: [rule("a")] };
  expect(draft.snapshotFor(server)).toMatchObject({ base: server, save: "idle" });
  const mine = [rule("mine")];
  draft.edit(mine);
  expect(draft.snapshot().save).toBe("scheduled");
  await new Promise((done) => setTimeout(done, 20));
  expect(draft.snapshot().save).toBe("sending");
  draft.edit([rule("mine"), rule("more")]);
  expect(draft.snapshot().save).toBe("sending");
  reply.resolve({ revision: 2, rules: mine, saved: true });
  await settle();
  // The edit made during the save is waiting for its own pause.
  expect(draft.snapshot()).toMatchObject({ base: { revision: 2 }, save: "scheduled" });
  draft.resetForTest();
  expect(draft.snapshot().save).toBe("idle");
});

test("discarding my edits shows the newest stored rules", async () => {
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {} });
  draft.connect(async () => ({ revision: 2, rules: [rule("cli")], saved: false }));
  draft.receive({ revision: 1, rules: [rule("a")] });
  draft.edit([rule("mine")]);
  await settle();
  expect(draft.snapshot().conflict?.revision).toBe(2);

  draft.receive({ revision: 3, rules: [rule("cli"), rule("later")] });
  draft.takeTheirs();
  expect(names(draft)).toEqual(["cli", "later"]);
});

test("an edit made while a failing save is in flight still saves", async () => {
  const failure = deferred<RulesState & { saved: boolean }>();
  const sent: string[][] = [];
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {} });
  draft.connect(({ rules, revision }) => {
    sent.push(rules.map((candidate) => candidate.id));
    return sent.length === 1
      ? failure.promise
      : Promise.resolve({ revision: revision + 1, rules, saved: true });
  });
  draft.receive({ revision: 1, rules: [rule("a")] });
  draft.edit([rule("bad")]);
  await until(draft, () => draft.snapshot().save === "sending");
  draft.edit([rule("fixed")]);
  failure.reject(new Error("rpc input validation failed"));
  await until(draft, () => sent.length === 2 && draft.snapshot().save === "idle");

  expect(sent).toEqual([["bad"], ["fixed"]]);
  expect(draft.snapshot()).toMatchObject({ error: null, base: { revision: 2 } });
});

test("reset cancels a scheduled save and accepts a fresh fixture", async () => {
  let calls = 0;
  const draft = createRulesDraft({ delayMs: 10, onStored: () => {} });
  draft.connect(async ({ rules, revision }) => {
    calls++;
    return { rules, revision: revision + 1, saved: true };
  });
  draft.receive({ revision: 9, rules: [rule("old")] });
  draft.edit([rule("unsaved")]);
  draft.resetForTest();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(calls).toBe(0);
  expect(names(draft)).toEqual([]);
  draft.receive({ revision: 1, rules: [rule("fresh")] });
  expect(names(draft)).toEqual(["fresh"]);
});

test.each(["success", "conflict", "failure"] as const)(
  "reset ignores an old in-flight %s without interrupting the new save",
  async (outcome) => {
    const old = deferred<RulesState & { saved: boolean }>();
    const fresh = deferred<RulesState & { saved: boolean }>();
    const stored: string[][] = [];
    const draft = createRulesDraft({
      delayMs: 0,
      onStored: (state) => stored.push(state.rules.map((item) => item.id)),
    });
    draft.connect(() => old.promise);
    draft.receive({ revision: 9, rules: [rule("old")] });
    draft.edit([rule("old-edit")]);
    await settle();

    draft.resetForTest();
    draft.connect(() => fresh.promise);
    draft.receive({ revision: 1, rules: [rule("fresh")] });
    draft.edit([rule("fresh-edit")]);
    await settle();

    if (outcome === "failure") old.reject(new Error("old host disconnected"));
    else old.resolve({ revision: 10, rules: [rule("old-edit")], saved: outcome === "success" });
    await settle();
    expect(names(draft)).toEqual(["fresh-edit"]);
    expect(draft.snapshot()).toMatchObject({ base: { revision: 1 }, conflict: null, error: null });
    expect(stored).toEqual([]);

    fresh.resolve({ revision: 2, rules: [rule("fresh-edit")], saved: true });
    await settle();
    expect(draft.snapshot().base.revision).toBe(2);
    expect(stored).toEqual([["fresh-edit"]]);
  },
);

/** What the store throws while edits are refused, as the client receives it. */
const GUARD_BLOCK_REASON =
  "Leftover backup folder(s) sit beside source/ in /data/plugins/agent-instructions (.source-backup-aaaaaa).";
const readOnlyRefusal = () =>
  Object.assign(new Error(GUARD_BLOCK_REASON), readOnlyRefusalOf(GUARD_BLOCK_REASON));

test("a block that clears without a new revision lets a failed save keep its edit", async () => {
  const failures: boolean[] = [];
  const draft = createRulesDraft({
    delayMs: 0,
    onStored: () => {},
    onFailed: (refused) => failures.push(refused),
  });
  draft.connect(() => Promise.reject(new Error("network down")));
  draft.receive({ revision: 5, rules: [rule("a")], blocked: "Backups.", readOnly: true });
  expect(draft.snapshot().block.readOnly).toBe(true);
  // The plugin reloads with the block resolved; the revision stays at 5.
  draft.receive({ revision: 5, rules: [rule("a")] });
  expect(draft.snapshot().block).toEqual({});
  draft.edit([rule("mine")]);
  await until(draft, () => draft.snapshot().error !== null);

  expect(names(draft)).toEqual(["mine"]);
  expect(draft.snapshot().refused).toBe(false);
  expect(failures).toEqual([false]);
});

test("a store that turns read-only before the autosave drops the edit without sending it", async () => {
  const sent: Rule[][] = [];
  const draft = createRulesDraft({ delayMs: 20, onStored: () => {} });
  draft.connect(async ({ rules }) => {
    sent.push(rules);
    throw readOnlyRefusal();
  });
  draft.receive({ revision: 5, rules: [rule("a")] });
  draft.edit([rule("mine")]);
  expect(draft.snapshot().save).toBe("scheduled");
  // A refetch carries the block at the same revision before the pause ends.
  draft.receive({ revision: 5, rules: [rule("a")], blocked: "Backups.", readOnly: true });
  await new Promise((done) => setTimeout(done, 40));

  expect(sent).toEqual([]);
  expect(names(draft)).toEqual(["a"]);
  expect(draft.snapshot()).toMatchObject({
    refused: true,
    save: "idle",
    block: { readOnly: true },
  });
});

test("a save refused as read-only reverts the edit before any block is known", async () => {
  const failures: boolean[] = [];
  const draft = createRulesDraft({
    delayMs: 0,
    onStored: () => {},
    onFailed: (refused) => failures.push(refused),
  });
  draft.connect(() => Promise.reject(readOnlyRefusal()));
  draft.receive({ revision: 5, rules: [rule("a")] });
  draft.edit([rule("mine")]);
  await until(draft, () => draft.snapshot().refused);

  expect(names(draft)).toEqual(["a"]);
  expect(draft.snapshot().block.readOnly).toBe(true);
  expect(failures).toEqual([true]);
});

test("a save that fails after the store turned read-only reverts, whatever the failure", async () => {
  const reply = deferred<RulesState & { saved: boolean }>();
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {} });
  draft.connect(() => reply.promise);
  draft.receive({ revision: 5, rules: [rule("a")] });
  draft.edit([rule("mine")]);
  await until(draft, () => draft.snapshot().save === "sending");
  // The block arrives while the save is in flight; the edit waits for the save's outcome.
  draft.receive({ revision: 5, rules: [rule("a")], blocked: "Backups.", readOnly: true });
  expect(names(draft)).toEqual(["mine"]);
  reply.reject(new Error("connection reset"));
  await until(draft, () => draft.snapshot().save === "idle");

  expect(names(draft)).toEqual(["a"]);
  expect(draft.snapshot().refused).toBe(true);
});

test("a refusal notice clears once the block does", async () => {
  let clock = 100;
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {}, now: () => clock });
  draft.connect(() => Promise.reject(readOnlyRefusal()));
  draft.receive({ revision: 5, rules: [rule("a")] }, 50);
  draft.edit([rule("mine")]);
  await until(draft, () => draft.snapshot().refused);
  // The plugin reloads with the block resolved, at the same revision.
  clock = 200;
  draft.receive({ revision: 5, rules: [rule("a")] }, 150);

  expect(draft.snapshot()).toMatchObject({ refused: false, error: null, block: {} });
});

// BBP-208 round-4 L4, the reviewer's repro: after a refusal, a state without the block that was
// received before it (a failed refetch hands back the cached one) must not re-enable editing.
test("a block-free state received before a refusal keeps the editors read-only", async () => {
  let clock = 100;
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {}, now: () => clock });
  draft.connect(() => Promise.reject(readOnlyRefusal()));
  draft.receive({ revision: 5, rules: [rule("a")] }, 50);
  draft.edit([rule("mine")]);
  await until(draft, () => draft.snapshot().refused);
  clock = 200;

  // The cached state from before the refusal, with and without its arrival time.
  draft.receive({ revision: 5, rules: [rule("a")] }, 50);
  draft.receive({ revision: 5, rules: [rule("a")] });
  expect(draft.snapshot()).toMatchObject({
    refused: true,
    error: NOT_SAVED_READ_ONLY,
    block: { readOnly: true },
  });
  expect(names(draft)).toEqual(["a"]);

  // A state that carries a block always counts, however old.
  draft.receive({ revision: 5, rules: [rule("a")], blocked: "Backups.", readOnly: true }, 50);
  expect(draft.snapshot().block).toEqual({ blocked: "Backups.", readOnly: true });

  // A fetch received since the refusal that reports no block lifts it.
  draft.receive({ revision: 5, rules: [rule("a")] }, 150);
  expect(draft.snapshot()).toMatchObject({ refused: false, error: null, block: {} });
});

test("a forbidden refusal without the read-only code keeps the edit and its message", async () => {
  const draft = createRulesDraft({ delayMs: 0, onStored: () => {} });
  draft.connect(() =>
    Promise.reject(Object.assign(new Error("Not allowed here."), { code: "forbidden" })),
  );
  draft.receive({ revision: 5, rules: [rule("a")] });
  draft.edit([rule("mine")]);
  await until(draft, () => draft.snapshot().error !== null);
  expect(draft.snapshot()).toMatchObject({ refused: false, error: "Not allowed here.", block: {} });
  expect(names(draft)).toEqual(["mine"]);
});
