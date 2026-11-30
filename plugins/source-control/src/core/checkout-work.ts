/**
 * Work an agent names by where it is: `::source-control{path branch}`, for a
 * checkout or branch other than the one bb placed its thread on. The path is
 * read on the thread's own host, so the card needs no list of checkouts and
 * asks no other host.
 */
import { z } from "zod";
import { threadChangeSchema } from "./change.ts";
import { changeKeyOf, type ChangeKey } from "./ids.ts";
import { parseChangeKey } from "./review.ts";

export type CheckoutTarget = {
  threadId: string;
  /** Null for the thread's own checkout. */
  path: string | null;
  /** Null for the branch the checkout has checked out. */
  branch: string | null;
};

/** An absolute POSIX path: the checkout hosts are macOS and Linux. */
const PATH = /^\/[^\0\r\n]{0,1023}$/;
/** A branch name git accepts, without spaces or the characters refs forbid. */
const BRANCH = /^(?![-/.])[^\s~^:?*[\\\0]{1,255}$/;

export const checkoutWorkKeySchema = z.string().min(1).max(1600);

export const checkoutWorkTag = (key: string) => `checkout-work:${key}`;

/** Which threads work in the checkout: told whenever one arrives there or leaves. */
export const checkoutThreadsTag = (hostId: string, path: string) =>
  `checkout-threads:${JSON.stringify([hostId, path])}`;

/** Which threads work on the Change's branch: told whenever one arrives at its checkout or leaves. */
export const changeThreadsTag = (key: string) => `change-threads:${key}`;

export const checkoutWorkKey = ({ threadId, path, branch }: CheckoutTarget): string =>
  JSON.stringify([threadId, path, branch]);

export function parseCheckoutWorkKey(key: string): CheckoutTarget | null {
  let value: unknown;
  try {
    value = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [threadId, path, branch] = value as unknown[];
  if (typeof threadId !== "string" || threadId === "") return null;
  if (path !== null && (typeof path !== "string" || !PATH.test(path))) return null;
  if (branch !== null && (typeof branch !== "string" || !BRANCH.test(branch))) return null;
  if (path === null && branch === null) return null;
  return { threadId, path, branch };
}

/**
 * The checkout and branch a hand-written directive names, from its untrusted
 * attributes: null when it names neither, a problem when one is unreadable.
 */
export function checkoutAttributes(
  attributes: Readonly<Record<string, string>>,
): { path: string | null; branch: string | null } | { problem: string } | null {
  const { path, branch } = attributes;
  if (path === undefined && branch === undefined) return null;
  const trimmed = path === undefined ? null : path.trim().replace(/(?!^)\/+$/, "");
  if (trimmed !== null && !PATH.test(trimmed))
    return { problem: "bb can't show this checkout: its path is not an absolute path." };
  if (branch !== undefined && !BRANCH.test(branch.trim()))
    return { problem: "bb can't show this branch: its name is not one git allows." };
  return { path: trimmed, branch: branch === undefined ? null : branch.trim() };
}

/** The directive that shows a checkout's work, as the ship prompt hands it back to the agent. */
export function checkoutDirective({ path, branch }: Omit<CheckoutTarget, "threadId">): string {
  const attributes = [path ? `path="${path}"` : "", branch ? `branch="${branch}"` : ""];
  const body = attributes.filter(Boolean).join(" ");
  return body ? `::source-control{${body}}` : "::source-control";
}

/**
 * What the card draws: the named branch as a thread's row is shaped, and
 * whether its Change can be opened for review (a checkout bb lists has it, or
 * it has a pull request). Work that is neither shows as a branch to ship.
 */
export const checkoutWorkSchema = z
  .object({ row: threadChangeSchema, reviewable: z.boolean() })
  .strict();
export type CheckoutWork = z.infer<typeof checkoutWorkSchema>;

/**
 * The ChangeKey a card's Open review uses for a branch no listed checkout or
 * pull request has: `local:<hostId>:<path>:<branch>`, naming the checkout
 * where the branch is checked out (a git read lists only that branch). The
 * server resolves it from the key alone, so it keeps working with no card on
 * screen. Comments and findings on it stay with this key once the branch
 * has a pull request, which is a `gh:` Change of its own.
 */
export function pathChangeKey(target: { hostId: string; path: string; branch: string }): ChangeKey {
  return changeKeyOf(
    { hostId: target.hostId, commonDir: target.path, branch: target.branch },
    null,
  );
}

/** Why a branch named by its checkout's path cannot start an agent: no thread works there. */
export const noThreadIn = (path: string) =>
  `No thread works in ${path}, so bb can't start an agent there. Open a thread in that checkout.`;

/** Why a branch named by its checkout's path starts nothing of its own once a thread works there. */
export const reviewedByThreadIn = (path: string) =>
  `A thread works in ${path} now, so this branch has one review, the thread's. Its guide and Review with bb run there.`;

/** A listed checkout's key names its git directory, which no card names as a checkout. */
const GIT_DIR = /\/\.git(?:\/|$)/;

/**
 * A `local:` key's host, path and branch, when the path and branch read as
 * the card's would. A listed checkout's key, which names its git directory,
 * is not one.
 */
export function parsePathChangeKey(
  key: ChangeKey,
): { hostId: string; path: string; branch: string } | null {
  const parsed = parseChangeKey(key);
  if (parsed?.kind !== "local") return null;
  if (!PATH.test(parsed.commonDir) || GIT_DIR.test(parsed.commonDir)) return null;
  if (!BRANCH.test(parsed.branch)) return null;
  return { hostId: parsed.hostId, path: parsed.commonDir, branch: parsed.branch };
}
