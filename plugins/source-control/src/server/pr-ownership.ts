import { Effect } from "effect";
import { changeKeySchema, type ChangeKey } from "../core/ids.ts";
import { changeKeyForBranch, findBranch } from "../core/change.ts";
import { branchOf } from "./own-work.ts";
import { parseChangeKey } from "../core/review.ts";
import { MAX_GROUP } from "../core/directive.ts";

import { parsePrReference, prKey, type PrRef } from "../core/watch.ts";
import type { Store } from "./store.ts";

const id = (ref: PrRef) => prKey(ref).toLowerCase();

export type Delivery = { ref: PrRef; takeOver?: boolean };

/** A managed thread owns its active branch. In a shared checkout, branchOf
 * requires evidence of work. Previous shared branches stay scoped to that checkout. */
function ownHeads(store: Store, threadId: string) {
  const heads = new Map<ChangeKey, string>();
  const where = store.placement(threadId);
  if (where?.state !== "checkout") return heads;
  const { hostId, path } = where.placement;
  const workspace = store.local(hostId, path).read?.value;
  if (!workspace?.github) return heads;
  const names = new Set([branchOf(store, threadId)]);
  for (const own of store.threadWork(threadId)?.own ?? [])
    if (own.hostId === hostId && own.path === path) names.add(own.branch);
  for (const name of names) {
    const branch = findBranch(workspace, name);
    if (!branch?.head) continue;
    const key = changeKeyForBranch(hostId, workspace, branch);
    if (key.startsWith("gh:")) heads.set(key, branch.head);
  }
  return heads;
}

/** Keep PR identities across branch switches. Looking up or reviewing a PR never claims it. */
export function createPrOwnership(store: Store, refresh: (threadId: string) => Promise<void>) {
  function known(threadId: string) {
    const work = store.threadWork(threadId);
    const refs = new Set(work?.deliveries);
    for (const publication of work?.did.publications ?? []) {
      if (!publication.startsWith("gh:")) refs.add(publication);
    }
    return refs;
  }

  function check(threadId: string, targets: readonly Delivery[]) {
    const refs = known(threadId);
    for (const { ref, takeOver } of targets) {
      if (takeOver || refs.has(id(ref))) continue;
      throw new Error(
        `${prKey(ref)}: no write by this thread. Omit review-only PRs. For work you took over or published outside the log, use source_control_share_change with takeOver on that target.`,
      );
    }
  }

  function remember(threadId: string, refs: readonly PrRef[]) {
    if (!refs.length) return;
    const before = store.threadWork(threadId)?.deliveries ?? [];
    const named = new Set(refs.map(id));
    // A later single-PR update must not reorder a stack already shared bottom first.
    const deliveries =
      named.size === 1
        ? [...new Set([...before, ...named])]
        : [...before.filter((key) => !named.has(key)), ...named];
    store.updateThreadWork(threadId, { deliveries: deliveries.slice(-1000) });
  }

  return {
    refresh,
    check,
    remember,
    list: (threadId: string) => [...known(threadId)].flatMap((key) => parsePrReference(key) ?? []),
    branch: (key: ChangeKey): Delivery[] => {
      const pr = store.forge(key).read?.value;
      const ref = pr && parsePrReference(pr.url);
      return ref ? [{ ref }] : [];
    },
  };
}
export type PrOwnership = ReturnType<typeof createPrOwnership>;

export const resolvePushes = Effect.fnUntraced(function* (
  store: Store,
  threadId: string,
  read: (key: ChangeKey) => Effect.Effect<unknown>,
) {
  // Bind pushes and Create PR requests to PR numbers only on matching the published head.
  const before = store.threadWork(threadId);
  const updates = new Map<ChangeKey, string>();
  for (const value of [...(before?.did.publications ?? []), ...(before?.publishing ?? [])]) {
    if (!value.startsWith("gh:")) continue;
    const at = value.lastIndexOf(":");
    const key = changeKeySchema.safeParse(value.slice(0, at));
    const sha = value.slice(at + 1);
    if (key.success && parseChangeKey(key.data)?.kind === "gh" && /^[0-9a-f]{4,64}$/i.test(sha))
      updates.set(key.data, sha);
  }
  const own = ownHeads(store, threadId);
  for (const [key, head] of own) if (!updates.has(key)) updates.set(key, head);
  const matched = new Map<string, string>();
  yield* Effect.forEach(
    [...updates].slice(-MAX_GROUP),
    Effect.fnUntraced(function* ([key, sha]) {
      const known = store.forge(key).read?.value;
      const matches = (head: string) => head.startsWith(sha) || head === own.get(key);
      if (!known || !matches(known.headRefOid)) yield* read(key);
      const pr = store.forge(key).read?.value;
      if (!pr || !matches(pr.headRefOid)) return;
      const ref = parsePrReference(pr.url);
      const source = parseChangeKey(key);
      if (
        ref &&
        source?.kind === "gh" &&
        ref.owner.toLowerCase() === source.repo.owner &&
        ref.repo.toLowerCase() === source.repo.name &&
        ref.number === pr.number
      )
        matched.set(key + ":" + sha, prKey(ref).toLowerCase());
    }),
    { concurrency: 3, discard: true },
  );
  const work = store.threadWork(threadId);
  if (work && matched.size) {
    const publications = [
      ...new Set([
        ...work.did.publications.map((value) => matched.get(value) ?? value),
        ...matched.values(),
      ]),
    ].slice(-1000);
    const publishing = work.publishing?.filter((value) => !matched.has(value));
    store.updateThreadWork(threadId, { did: { ...work.did, publications }, publishing });
  }
});
