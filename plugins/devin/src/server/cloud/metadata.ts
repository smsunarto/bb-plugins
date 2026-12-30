import { z } from "zod";

export const sessionId = z.string().regex(/^devin-[a-zA-Z0-9_-]+$/);
export const orgId = z.string().regex(/^org-[a-zA-Z0-9_-]+$/);
const timestamp = z
  .string()
  .transform((value) => Date.parse(value))
  .pipe(z.number().int().nonnegative());
const identifier = z.string().min(1).max(512);
const scope = z.object({
  "cognition.ai/orgId": orgId,
  "cognition.ai/creatorUserId": identifier.nullish(),
  "cognition.ai/sessionAssignees": z.array(z.object({ userId: identifier })).nullish(),
  "cognition.ai/automationId": identifier.nullish(),
  "cognition.ai/isAutomation": z.boolean().optional(),
  "cognition.ai/createdAt": timestamp,
  "cognition.ai/isArchived": z.boolean(),
  "cognition.ai/archivedAt": timestamp.nullish(),
  "cognition.ai/statusEnum": z.string(),
  "cognition.ai/sessionLifecycle": z.string().nullish(),
  "cognition.ai/sessionStatus": z.string().nullish(),
  "cognition.ai/latestTurnEndEventId": identifier.nullish(),
  "cognition.ai/directChildrenCount": z.number().int().nonnegative().optional(),
  "cognition.ai/sessionRepos": z.array(z.object({ name: identifier })).nullish(),
  "cognition.ai/readonly": z.boolean().optional(),
  "cognition.ai/readOnly": z.boolean().optional(),
  "cognition.ai/ownerOnlyWrite": z.boolean().optional(),
  "cognition.ai/writeCappedByPolicy": z.boolean().optional(),
  "cognition.ai/inputDisabledReason": z.unknown().nullish(),
});
export const metadata = z
  .object({
    sessionId,
    title: z.string().nullish(),
    updatedAt: timestamp,
    _meta: scope,
  })
  .transform(({ sessionId: id, title, updatedAt, _meta: m }) => ({
    fromRest: false,
    id,
    title: title?.trim().slice(0, 240) || "Devin Cloud session",
    updatedAt,
    org: m["cognition.ai/orgId"],
    creator: m["cognition.ai/creatorUserId"] ?? null,
    assignees: m["cognition.ai/sessionAssignees"]?.map((row) => row.userId) ?? null,
    automation: m["cognition.ai/automationId"] ?? null,
    isAutomation: m["cognition.ai/isAutomation"] ?? false,
    createdAt: m["cognition.ai/createdAt"],
    archived: m["cognition.ai/isArchived"],
    archivedAt: m["cognition.ai/archivedAt"] ?? null,
    state: m["cognition.ai/statusEnum"],
    lifecycle: m["cognition.ai/sessionLifecycle"] ?? m["cognition.ai/sessionStatus"] ?? null,
    lastTurn: m["cognition.ai/latestTurnEndEventId"] ?? null,
    childCount: m["cognition.ai/directChildrenCount"] ?? null,
    repos: m["cognition.ai/sessionRepos"]?.map((r) => r.name) ?? [],
    locked:
      m["cognition.ai/readonly"] === true ||
      m["cognition.ai/readOnly"] === true ||
      m["cognition.ai/writeCappedByPolicy"] === true ||
      m["cognition.ai/inputDisabledReason"] != null,
    ownerOnly: m["cognition.ai/ownerOnlyWrite"] === true,
  }));
export type Session = z.infer<typeof metadata>;
export type Principal = { org: string; user: string };
export function inclusion(job: Session, who: Principal, owned: ReadonlySet<string> | null) {
  if (job.org !== who.org) return "other";
  if (job.creator === who.user) return "creator";
  if (job.assignees?.includes(who.user)) return "assigned";
  if (job.automation && owned?.has(job.automation)) return "automation";
  if (
    job.assignees === null ||
    (job.automation !== null && owned === null) ||
    (job.isAutomation && !job.automation)
  )
    return "unknown";
  return "other";
}
export function allowReply(job: Session, who: Principal) {
  return (
    job.org === who.org &&
    !job.locked &&
    (!job.ownerOnly || job.creator === who.user) &&
    !["exit", "terminated", "expired", "deleted"].includes(job.lifecycle ?? "")
  );
}
export function running(job: Pick<Session, "state" | "lifecycle">) {
  return (
    ["working", "running", "initializing", "starting", "new", "claimed", "resuming"].includes(
      job.state,
    ) || ["new", "claimed", "resuming"].includes(job.lifecycle ?? "")
  );
}
export function needsInput(job: Pick<Session, "state">) {
  return ["blocked", "waiting_for_user", "waiting_for_approval", "requires_action"].includes(
    job.state,
  );
}
export const listPage = z.object({
  sessions: z.array(z.unknown()),
  nextCursor: z.string().min(1).nullish(),
});
export function repoForGitRemote(remote: string | null | undefined): string | null {
  if (!remote?.trim()) return null;
  const invalid = () =>
    new Error("This project’s Git remote can’t be matched to a Devin repository.");
  const raw = remote.trim();
  let url: URL;
  try {
    url = new URL(raw.replace(/^(?:git@)?([a-z0-9.-]+):([^/].*)$/i, "ssh://$1/$2"));
  } catch {
    throw invalid();
  }
  if (!["ssh:", "git:", "https:", "http:"].includes(url.protocol) || !url.hostname) throw invalid();
  const name = url.pathname
    .replace(/^\//, "")
    .replace(/\/$/, "")
    .replace(/\.git$/i, "");
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(name) || name.split("/").some((p) => p === ".." || p === "."))
    throw invalid();
  return name;
}
