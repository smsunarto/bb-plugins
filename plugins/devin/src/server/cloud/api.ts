import { z } from "zod";
import { CloudError } from "./connection.ts";
import { orgId, sessionId, type Principal, type Session } from "./metadata.ts";

const epoch = z
  .number()
  .int()
  .nonnegative()
  .transform((t) => (t < 1e12 ? t * 1000 : t));
const self = z.object({
  principal_type: z.literal("pat_user"),
  user_id: z.string().min(1),
  devin_sessions_org_id: orgId.nullish(),
});
const automation = z.object({
  automation_id: z.string(),
  created_by: z.object({ id: z.string(), type: z.enum(["user", "service_user"]) }),
});
const remoteId = z
  .string()
  .transform((value) => (/^[a-f0-9]{32}$/.test(value) ? "devin-" + value : value))
  .pipe(sessionId);
const info = z.object({
  session_id: remoteId,
  org_id: orgId.nullish(),
  title: z.string().nullish(),
  is_archived: z.boolean(),
  status: z.string(),
  user_id: z.string().nullish(),
  automation_id: z.string().nullish(),
  status_detail: z.string().nullish(),
  parent_session_id: remoteId.nullish(),
  child_session_ids: z.array(remoteId).nullish(),
  updated_at: epoch,
  created_at: epoch,
  pull_requests: z.array(z.object({ pr_url: z.string() })).default([]),
});
export type Details = z.infer<typeof info>;

export function restSession(
  row: Details,
  who: Principal,
  owned: ReadonlySet<string> | null,
): Session | null {
  if (row.org_id !== who.org) return null;
  const automation = row.automation_id ?? null;
  if (row.user_id !== who.user && (!automation || !owned?.has(automation))) return null;
  const blocked = ["waiting_for_user", "waiting_for_approval", "blocked"].includes(
    row.status_detail ?? "",
  );
  const active = ["running", "new", "claimed", "resuming"].includes(row.status);
  return {
    fromRest: true,
    id: row.session_id,
    title: row.title?.trim().slice(0, 240) || "Devin Cloud session",
    org: row.org_id,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    creator: row.user_id ?? null,
    assignees: null,
    automation,
    isAutomation: automation !== null,
    state: blocked && active ? "blocked" : active ? "working" : "finished",
    lifecycle: row.status,
    archived: row.is_archived,
    lastTurn: null,
    childCount: row.child_session_ids?.length ?? null,
    archivedAt: null,
    repos: [],
    locked: false,
    ownerOnly: false,
  };
}
const message = z.object({
  event_id: z.string().min(1),
  source: z.enum(["user", "devin"]),
  message: z.string(),
  created_at: epoch,
  user_id: z.string().nullish(),
  username: z.string().nullish(),
});
export type Message = z.infer<typeof message>;
const page = z.object({
  items: z.array(z.unknown()),
  has_next_page: z.boolean(),
  end_cursor: z.string().min(1).nullish(),
});
const path = (who: Principal) => "organizations/" + orgId.parse(who.org) + "/";
const endpoint = (who: Principal, id: string) => path(who) + "sessions/" + sessionId.parse(id);
type Request = (url: string, options: RequestInit) => Promise<Response>;
export class Api {
  private readonly token: string;
  private readonly lifetime: AbortSignal;
  private readonly request: Request;
  constructor(token: string, lifetime: AbortSignal, request: Request = fetch) {
    if (!/^cog_[^\s]+$/.test(token))
      throw new CloudError("Configure a Devin personal access token in Settings → Devin.");
    this.token = token;
    this.lifetime = lifetime;
    this.request = request;
  }
  private async send(url: string, method: "GET" | "POST" = "GET", org?: string): Promise<unknown> {
    const response = await this.request("https://api.devin.ai/v3/" + url, {
      method,
      headers: {
        Authorization: "Bearer " + this.token,
        ...(org ? { "x-cog-org-id": orgId.parse(org) } : {}),
      },
      signal: AbortSignal.any([this.lifetime, AbortSignal.timeout(15000)]),
      redirect: "error",
    }).catch(() => {
      throw new CloudError("Devin Cloud didn’t respond. Check your connection.");
    });
    if (!response.ok) {
      void response.body?.cancel();
      throw new CloudError(
        response.status === 401
          ? "Reconnect your Devin account."
          : response.status === 403
            ? "Devin denied this operation. Check workspace permissions."
            : response.status === 429
              ? "Devin is rate limiting requests. Sync will retry."
              : "Devin returned HTTP " + response.status + ".",
        response.status,
      );
    }
    return response.json().catch(() => {
      throw new CloudError("Invalid response from Devin Cloud.");
    });
  }
  private async *pages<T>(
    resource: string,
    schema: z.ZodType<T>,
    options: Record<string, string> = {},
  ) {
    const seen = new Set<string>();
    let after: string | null = null;
    do {
      const query = new URLSearchParams({ ...options, first: "200", ...(after ? { after } : {}) });
      const data = page.parse(await this.send(resource + "?" + query.toString()));
      yield data.items.map((item) => schema.parse(item));
      if (!data.has_next_page) return;
      if (!data.end_cursor || seen.has(data.end_cursor))
        throw new CloudError("Devin returned an incomplete list.");
      after = data.end_cursor;
      seen.add(after);
    } while (after);
  }
  async identify(workspace: string): Promise<Principal> {
    const current = self.parse(await this.send("self", "GET", workspace.trim() || undefined));
    const org = workspace.trim() || current.devin_sessions_org_id;
    if (
      !org ||
      (workspace.trim() && current.devin_sessions_org_id && current.devin_sessions_org_id !== org)
    )
      throw new CloudError("Select a valid Devin workspace in Settings.");
    const who = { user: current.user_id, org: orgId.parse(org) };
    page.parse(await this.send(path(who) + "sessions?first=1"));
    return who;
  }
  async automations(who: Principal) {
    const ids = new Set<string>();
    for await (const rows of this.pages(path(who) + "automations", automation, {
      creator_id: who.user,
    })) {
      for (const row of rows)
        if (row.created_by.type === "user" && row.created_by.id === who.user)
          ids.add(row.automation_id);
    }
    return ids;
  }
  sessions(who: Principal, from?: number) {
    return this.pages(
      path(who) + "sessions",
      info,
      from === undefined ? {} : { updated_after: String(Math.floor(from / 1000)) },
    );
  }
  messages(who: Principal, id: string) {
    return this.pages(endpoint(who, id) + "/messages", message);
  }
  async detail(who: Principal, id: string): Promise<Details> {
    return this.validate(who, id, await this.send(endpoint(who, id)));
  }
  async setArchived(who: Principal, id: string, archive: boolean): Promise<Details> {
    const result = this.validate(
      who,
      id,
      await this.send(endpoint(who, id) + (archive ? "/archive" : "/unarchive"), "POST"),
    );
    if (result.is_archived !== archive)
      throw new CloudError("Devin didn’t confirm the archive state.");
    return result;
  }
  private validate(who: Principal, id: string, value: unknown) {
    const result = info.parse(value);
    if (result.session_id !== id || result.org_id !== who.org)
      throw new CloudError("Devin’s response belongs to another session or workspace.");
    return result;
  }
}
