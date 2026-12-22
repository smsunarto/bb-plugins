/**
 * Where an agent works on a Change, plus CommonMark and shell quoting helpers
 * shared across agent-spawning workflows (guides, ask, batches, publish, fix checks).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { githubRepo, type ChangeKey } from "../core/ids.ts";
import { noThreadIn, parsePathChangeKey } from "../core/checkout-work.ts";
import { parseChangeKey, type ReviewRevision } from "../core/review.ts";
import type { Placement } from "../core/change.ts";
import { CHECKOUT_GONE } from "./review-change.ts";
import type { Store } from "./store.ts";
import { worktreeSource, type WorktreeHost } from "./worktree-host.ts";

type SpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
type Project = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["list"]>>[number];

function longestBacktickRun(text: string): number {
  return Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
}

/** CommonMark inline code that shows `text` as is, whatever backticks it holds. */
export function inlineCode(text: string): string {
  const fence = "`".repeat(longestBacktickRun(text) + 1);
  const pad = /^[` ]|[` ]$/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** A fence longer than any backtick run inside, so the content cannot close it. */
export function fenced(code: string, language = "sh"): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(code) + 1));
  return `${fence}${language}\n${code}\n${fence}`;
}

export function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function projectFor(
  bb: BbPluginApi,
  owner: string,
  name: string,
): Promise<Project | null> {
  const projects = await bb.sdk.projects.list();
  return (
    projects.find((project) => {
      const repo = githubRepo(project.gitRemoteUrl);
      return repo?.owner === owner.toLowerCase() && repo.name === name.toLowerCase();
    }) ?? null
  );
}

/**
 * Where an agent works on the Change: in the checkout that has it (reused,
 * since its commits may be nowhere else), else in a new worktree of the
 * project whose remote is the pull request's repository.
 */
export async function changeHome(
  bb: BbPluginApi,
  store: Store,
  key: ChangeKey,
  revision: ReviewRevision,
  worktreeHost: WorktreeHost,
): Promise<
  { projectId: string; environment: SpawnArgs["environment"]; placement: Placement | null } | string
> {
  const { source } = revision;
  if (source.kind === "host") {
    const placement = store
      .checkouts()
      .find((each) => each.hostId === source.hostId && each.path === source.path);
    if (!placement) return parsePathChangeKey(key) ? noThreadIn(source.path) : CHECKOUT_GONE;
    const environment = await bb.sdk.environments.get({ environmentId: placement.environmentId });
    return {
      projectId: environment.projectId,
      environment: { type: "reuse", environmentId: placement.environmentId },
      placement,
    };
  }
  const parsed = parseChangeKey(key);
  if (parsed?.kind !== "gh") return "This Change has no checkout or pull request.";
  const project = await projectFor(bb, parsed.repo.owner, parsed.repo.name);
  if (!project) return `Add ${parsed.repo.owner}/${parsed.repo.name} as a bb project first.`;
  const sourceRow = await worktreeSource(bb, project, worktreeHost);
  return {
    projectId: project.id,
    // A new worktree, so the agent never moves anyone's checkout.
    environment: {
      type: "host",
      ...(sourceRow ? { hostId: sourceRow.hostId } : {}),
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    },
    placement: null,
  };
}
