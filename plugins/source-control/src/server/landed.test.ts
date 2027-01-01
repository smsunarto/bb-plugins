import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { handWrittenLanded, type Landed } from "../core/watch.ts";
import { createPrOwnership } from "./pr-ownership.ts";
import { createLanded } from "./landed.ts";
import { createPrWatcher } from "./pr-watch.ts";
import { openStore } from "./store.ts";

const PR = { owner: "acme", repo: "api", number: 42 };
const LINE = '::source-control-landed{prs="acme/api#42"}';

const landedAs = (state: "merged" | "open"): Landed => ({
  prs: [
    {
      ref: PR,
      url: "https://github.com/acme/api/pull/42",
      title: "Route gh",
      state,
    },
  ],
  commits: [],
});

/** A thread whose last turn closed with `reply`, and GitHub answering `state` for its pull request. */
function setup(
  reply: string | null,
  state: "merged" | "open" = "merged",
  extra?: "open" | "closed",
) {
  const titles: string[] = [];
  const reads: (string | null)[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      threads: {
        get: (async () => ({ id: "thr_a", title: titles.at(-1) ?? "Route gh" })) as never,
        update: (async ({ title }: { title: string }) => {
          titles.push(title);
        }) as never,
      },
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  const watcher = createPrWatcher({
    bb,
    store,
    now: () => 2_000,
    read: async () => ({ ok: false, reason: "away", message: "away" }),
  });
  const ownership = createPrOwnership(store, async () => {});
  ownership.remember("thr_a", [PR]);
  if (extra) ownership.remember("thr_a", [{ ...PR, number: 43 }]);
  const landed = createLanded({
    ownership,
    bb,
    store,
    watcher,
    now: () => 2_000,
    read: async (login, listed) => {
      reads.push(login);
      const value = landedAs(state);
      if (extra && listed.prs[0]?.number === 43)
        value.prs = [{ ...value.prs[0]!, ref: listed.prs[0], state: extra }];
      return { ok: true, login: "scott", value };
    },
  });
  return {
    landed,
    reply,
    titles,
    reads,
    store,
  };
}

test("a landed directive written by hand launches the title once GitHub says it merged", async () => {
  const world = setup(`Merged.\n\n${LINE}\n`);
  await world.landed.replied("thr_a", world.reply);
  expect(world.titles).toEqual(["🚀 Route gh"]);
  // Read as the thread's host can, since the reply names no account.
  expect(world.reads).toEqual([null]);
  // The same reply at the next idle reads GitHub no more.
  await world.landed.replied("thr_a", world.reply);
  expect(world.reads).toHaveLength(1);
});

test("a reply's claim alone launches nothing: GitHub must report the work landed", async () => {
  const world = setup(LINE, "open");
  await world.landed.replied("thr_a", world.reply);
  expect(world.titles).toEqual([]);
  expect(world.store.landedThreads()).toEqual([]);
  // Not registered, so the next idle asks again.
  await world.landed.replied("thr_a", world.reply);
  expect(world.reads).toHaveLength(2);
});

test("a directive in a code fence, in a sentence, or from the tool registers nothing", async () => {
  for (const reply of [
    `Write it like this:\n\n\`\`\`markdown\n${LINE}\n\`\`\`\n`,
    `Put ${LINE} on its own line.`,
    `    ${LINE}`,
    '::source-control-landed{prs="acme/api#42" account="scott"}',
    "Nothing landed.",
    null,
  ]) {
    const world = setup(reply);
    await world.landed.replied("thr_a", world.reply);
    expect(world.reads, String(reply)).toEqual([]);
  }
});

test("the hand-written list is the reply's last own-line directive", () => {
  expect(
    handWrittenLanded(`${LINE}\n\n~~~\n::source-control-landed{prs="acme/api#1"}\n~~~`),
  ).toEqual({ account: null, prs: [PR], commits: [] });
  expect(
    handWrittenLanded(
      '::source-control-landed{prs="acme/api#42 acme/web#7" commits="acme/api@c0ffee1"}',
    ),
  ).toEqual({
    account: null,
    prs: [PR, { owner: "acme", repo: "web", number: 7 }],
    commits: [{ owner: "acme", repo: "api", sha: "c0ffee1" }],
  });
  expect(handWrittenLanded('::source-control-landed{prs="the docs PR"}')).toBeNull();
  expect(handWrittenLanded("::source-control-landed{}")).toBeNull();
});

test("the thread cannot land a partial stack or a reviewed PR, but can omit a closed replacement", async () => {
  for (const state of ["open", "closed"] as const) {
    const world = setup(LINE, "merged", state);
    await world.landed.replied("thr_a", '::source-control-landed{prs="acme/api#99"}');
    expect(world.reads).toEqual([]);
    await world.landed.replied("thr_a", LINE);
    expect(world.titles).toEqual(state === "open" ? [] : ["🚀 Route gh"]);
  }
});
