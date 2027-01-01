import { setTimeout as sleep } from "node:timers/promises";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { Effect, Schema } from "effect";
import { z } from "zod";
import { Linear } from "./linear.ts";
import type { Fetch } from "./linear-http.ts";
import { dataAdmission, type Reserve } from "./rate-gate.ts";
import type { Store } from "./store.ts";
import {
  DATA_VERSION,
  MAX_UPLOAD_BYTES,
  ref,
  linearId,
  state,
  statePage,
  comment,
  dataContract,
  failure,
  type DataInput,
  type DataResult,
} from "./data-contract.ts";

import type { DataCall } from "./issues/data.ts";
import { parseProjectMap, PLUGIN_ID, type Settings } from "./settings.ts";
import { stateMap } from "./state-map.ts";
type DataContext = Pick<
  ExperimentalPluginRpcHandlerContext,
  "experimental_signal" | "experimental_caller"
> & {
  observe?: (endpoint: string, headers: Headers) => void;
};
type Failure = z.infer<typeof failure>;
function fail(code: Failure["code"], retryAfterMs: number | null = null): never {
  throw {
    ok: false,
    code,
    retryable: code === "offline" || code === "rate_limited",
    retryAfterMs,
  } satisfies Failure;
}
const stateFields = "id name type color position";
function checkOwner(
  row: z.infer<typeof owner> | undefined,
  id: string,
  teamId: string | undefined,
) {
  if (row?.id !== id) fail("missing_grant");
  if (row.team.id !== teamId) fail("wrong_team");
}
const issueFields = `id team{id} identifier number title description priority state{${stateFields}} parent{id} delegate{id} labelIds dueDate sortOrder subIssueSortOrder startedAt completedAt canceledAt archivedAt trashed createdAt updatedAt url`;
const commentFields =
  "id issueId body createdAt updatedAt parentId user{id name} externalUser{id name} botActor{id name type}";
const attachmentFields = "id issue{id team{id}} title url metadata createdAt updatedAt";
const info = "pageInfo{hasNextPage endCursor}";
const owner = ref.extend({ team: ref });
const grant = z.object({
  organization: ref,
  team: ref.optional(),
  issue: owner.optional(),
  parent: owner.optional(),
  attachment: z.object({ issue: owner, url: z.string() }).optional(),
});
// MIMEType silently drops malformed parameters. Validate the entire value we
// send to Linear using RFC 9110 tokens and nonempty quoted strings.
const token = /[!#$%&'*+.^_`|~0-9A-Za-z-]+/.source;
const quoted = /"(?:[\t !\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t -~\x80-\xff])+"/.source;
const uploadContentType = new RegExp(
  String.raw`^[ \t]*${token}/${token}(?:[ \t]*;[ \t]*${token}=(?:${token}|${quoted}))*[ \t]*$`,
);
const upload = z.object({
  assetUrl: z.url(),
  uploadUrl: z.url(),
  headers: z.array(z.object({ key: z.string(), value: z.string() })),
});
const envelope = z.object({
  result: z.object({ success: z.boolean(), value: z.unknown().optional() }),
});
function asset(url: string) {
  const u = new URL(url);
  if (u.origin !== "https://uploads.linear.app" || u.username || u.password) fail("invalid");
  return u;
}

type DataSettings = () => Pick<Settings, "projectMap" | "stateMap">;
function discovery(store: Store, settings: DataSettings) {
  return {
    dataVersion: (_: unknown, ctx: DataContext): DataResult<"dataVersion"> =>
      ctx.experimental_caller.kind === "plugin"
        ? { ok: true, value: DATA_VERSION }
        : { ok: false, code: "missing_grant", retryable: false, retryAfterMs: null },
    dataWorkspaces: (_: unknown, ctx: DataContext): DataResult<"dataWorkspaces"> => {
      if (ctx.experimental_caller.kind !== "plugin")
        return { ok: false, code: "missing_grant", retryable: false, retryAfterMs: null };
      const map = parseProjectMap(settings().projectMap);
      if (!map.ok) return { ok: false, code: "invalid", retryable: false, retryAfterMs: null };
      return {
        ok: true,
        value: {
          capabilities: ["delegate-id"],
          organizations: store.installations().map((i) => ({
            id: i.organizationId,
            name: i.organizationName,
            urlKey: i.organizationUrlKey,
            appUserId: i.appUserId,
            scopes: i.scope.split(/[,\s]+/).filter(Boolean),
          })),
          projectMap: map.entries,
        },
      };
    },
  };
}

export function registerDataRpc(
  bb: BbPluginApi,
  runtime: PluginRuntime<Linear>,
  store: Store,
  fetch: Fetch,
  subscribe: (org: string, plugin: string) => { feedEpoch: string },
  settings: DataSettings,
) {
  const warnings = new Map<string, number>();
  // Linear orders by creation time only. Keep just the unfinished timestamp
  // group until the next page establishes its boundary. Tokens cannot cross
  // plugin, installation or issue boundaries, and retries keep their cursor.
  type Resume = {
    scope: string;
    before: string;
    tail: z.output<typeof comment>[];
    expires: number;
  };
  const cursors = new Map<string, Resume>();
  function remember(resume: Resume) {
    const token = crypto.randomUUID();
    for (const [id, row] of cursors)
      if (row.expires <= Date.now() || cursors.size >= 64) cursors.delete(id);
    cursors.set(token, resume);
    return token;
  }
  function method<K extends Exclude<keyof typeof dataContract, "dataVersion" | "dataWorkspaces">>(
    name: K,
    fn: (input: DataInput<K>, api: ReturnType<typeof client>, caller: string) => Promise<unknown>,
  ) {
    return async (input: DataInput<K>, ctx: DataContext): Promise<DataResult<K>> => {
      const write = /Create|Update|Upsert|Delete|Upload/.test(name);
      const api = client(
        input,
        ctx.experimental_signal,
        dataAdmission(name, input as { background?: boolean; reserve?: Reserve }),
        ctx.observe,
      );
      try {
        if (ctx.experimental_caller.kind !== "plugin") fail("missing_grant");
        const installation = store.installation(input.organizationId);
        if (!installation) fail("uninstalled");
        const scopes = installation.scope.split(/[,\s]+/);
        if (!scopes.includes("read") || (write && !scopes.includes("write"))) fail("missing_grant");
        const value = await fn(input, api, ctx.experimental_caller.pluginId);
        const output = dataContract[name].output.safeParse({ ok: true, value });
        if (!output.success) fail(write ? "unknown_outcome" : "rejected");
        return output.data as DataResult<K>;
      } catch (error) {
        const parsed = api.mayHaveWritten ? undefined : failure.safeParse(error);
        return (
          parsed?.success
            ? parsed.data
            : {
                ok: false,
                code: api.mayHaveWritten ? "unknown_outcome" : "rejected",
                retryable: false,
                retryAfterMs: null,
              }
        ) as DataResult<K>;
      }
    };
  }
  function client(
    input: { organizationId: string; teamId?: string; teamIds?: string[] },
    signal: AbortSignal,
    admission: ReturnType<typeof dataAdmission>,
    observe?: DataContext["observe"],
  ) {
    const background = admission.stream;
    const { organizationId: org, teamId } = input;
    // Once submitted, even a permission error can come from a partial result.
    // Only a local refusal or explicit negative acknowledgement clears this.
    let mayHaveWritten = false;
    function watch(endpoint: string) {
      return observe ? { observeHeaders: (headers: Headers) => observe(endpoint, headers) } : {};
    }
    // Share the local wait allowance across checks, pages and the write.
    let waitBudget = background ? 0 : observe ? 15000 : 3000;
    async function waitForAdmission(local: boolean | undefined, delay: number | null) {
      if (!local || mayHaveWritten || !delay || delay < 0 || delay > waitBudget) return false;
      waitBudget -= delay;
      await sleep(delay, undefined, { signal }).catch(() => fail("offline"));
      return true;
    }
    function warnRateLimit(endpoint: string, local: boolean, retryAfterMs: number | null) {
      const key = JSON.stringify([org, endpoint, background, local]);
      const now = Date.now();
      for (const [id, expires] of warnings) {
        if (expires > now) break;
        warnings.delete(id);
      }
      if (!warnings.has(key) && warnings.size < 1024) {
        warnings.set(key, now + 30000);
        bb.log.warn(
          `Linear rate limited organizationId=${org} endpoint=${endpoint} background=${background} local=${local} retryAfterMs=${retryAfterMs}`,
        );
      }
    }
    async function request(
      endpoint: string,
      query: string,
      variables: Record<string, unknown>,
      mutation = false,
    ): Promise<unknown> {
      if (signal.aborted) fail("offline");
      mayHaveWritten = mutation;
      const r = await runtime.run(
        Linear.use((l) =>
          l.request(org, { query, variables }, Schema.Unknown, {
            ...admission,
            data: endpoint,
            noAuthRetry: mutation,
            ...watch(endpoint),
          }),
        ).pipe(Effect.result),
        signal,
      );
      if (r._tag === "Success") return r.success;
      const e = r.failure;
      switch (e._tag) {
        case "LinearRateLimited": {
          if (e.local) mayHaveWritten = false;
          if (await waitForAdmission(e.local, e.retryAfterMs))
            return request(endpoint, query, variables, mutation);
          warnRateLimit(endpoint, e.local === true, e.retryAfterMs);
          fail("rate_limited", e.retryAfterMs);
        }
        case "TokenUnavailable":
          mayHaveWritten = false;
          fail(
            e.reason === "not-installed"
              ? "uninstalled"
              : e.reason === "refresh-failing"
                ? "offline"
                : "missing_grant",
          );
        case "LinearUnauthorized":
          fail("missing_grant");
        case "LinearNetworkError":
          fail("offline");
        case "LinearGraphqlError":
          if (
            e.status === 403 ||
            e.codes?.some((code) =>
              ["FORBIDDEN", "PERMISSION_DENIED", "AUTHORIZATION_ERROR"].includes(code),
            ) ||
            e.messages.some((m) =>
              /permission|access denied|not authorized|entity not found/i.test(m),
            )
          )
            fail("missing_grant");
          if (e.status >= 500) fail("offline");
          fail("rejected");
      }
    }
    async function read(
      endpoint: string,
      selection: string,
      defs = "",
      variables: Record<string, unknown> = {},
    ) {
      const teams = [...new Set(input.teamIds)];
      const checks = teams.map((_, i) => `t${i}:team(id:$t${i}){id}`).join(" ");
      const args = [...teams.map((_, i) => `$t${i}:String!`), teamId ? "$teamId:String!" : "", defs]
        .filter(Boolean)
        .join(",");
      const data = await request(
        endpoint,
        `query DataRead${args ? "(" + args + ")" : ""}{organization{id} ${checks} ${teamId ? "team(id:$teamId){id}" : ""} ${selection}}`,
        { ...Object.fromEntries(teams.map((id, i) => ["t" + i, id])), teamId, ...variables },
      );
      const g = grant.safeParse(data);
      if (!g.success || g.data.organization.id !== org || g.data.team?.id !== teamId)
        fail("missing_grant");
      if (teams.length) {
        const result = z.looseObject({}).parse(data);
        if (teams.some((id, i) => ref.safeParse(result["t" + i]).data?.id !== id))
          fail("missing_grant");
      }
      return data;
    }
    async function check(issueId?: string, parentId?: string | null) {
      const data = grant.parse(
        await read(
          issueId || parentId ? "issue" : teamId ? "team" : "organization",
          [
            issueId ? "issue(id:$issueId){id team{id}}" : "",
            parentId ? "parent:issue(id:$parentId){id team{id}}" : "",
          ].join(" "),
          [issueId ? "$issueId:String!" : "", parentId ? "$parentId:String!" : ""]
            .filter(Boolean)
            .join(","),
          { issueId, parentId },
        ),
      );
      if (issueId) checkOwner(data.issue, issueId, teamId);
      if (parentId) checkOwner(data.parent, parentId, teamId);
      return true;
    }
    async function mutate(
      field: string,
      defs: string,
      variables: Record<string, unknown>,
      selection: string,
    ) {
      const data = envelope.parse(
        await request(
          field.slice(0, field.indexOf("(")),
          `mutation DataWrite(${defs}){result:${field}{success ${selection ? "value:" + selection : ""}}}`,
          variables,
          true,
        ),
      );
      if (!data.result.success) {
        mayHaveWritten = false;
        fail("rejected");
      }
      return selection ? data.result.value : true;
    }
    async function page(
      field: string,
      fields: string,
      p: { after?: string | undefined; first: number },
      filter?: [string, unknown],
      issueId?: string,
    ) {
      const data = await read(
        issueId ? "issue" : field,
        `${issueId ? "issue(id:$issueId){id team{id}" : ""} result:${field}(first:$first,after:$after${filter ? ",filter:$filter" : ""}){nodes{${fields}} ${info}}${issueId ? "}" : ""}`,
        `$first:Int!,$after:String${filter ? ", $filter:" + filter[0] : ""}${issueId ? ", $issueId:String!" : ""}`,
        { first: p.first, after: p.after, filter: filter?.[1], issueId },
      );
      const result = z.object({ result: z.unknown() });
      if (!issueId) return result.parse(data).result;
      const row = z.object({ issue: owner.extend(result.shape) }).parse(data).issue;
      checkOwner(row, issueId, teamId);
      return row.result;
    }
    async function transfer(url: URL, init: RequestInit) {
      try {
        const response = await fetch(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        });
        if (response.status === 429) fail("rate_limited");
        if (response.status >= 500) fail(init.body ? "unknown_outcome" : "offline");
        if (response.status === 401 || response.status === 403) fail("missing_grant");
        if (!response.ok || response.redirected) fail("rejected");
        if (!init.body) return Buffer.from(await response.arrayBuffer()).toString("base64");
        return true;
      } catch (e) {
        if (failure.safeParse(e).success) throw e;
        fail(init.body ? "unknown_outcome" : "offline");
      }
    }
    return {
      async entity(field: string, fields: string, id: string) {
        const data = await read(field, `result:${field}(id:$id){${fields}}`, "$id:String!", { id });
        const row = z
          .object({ result: ref.extend({ issue: owner, issueId: linearId.optional() }).loose() })
          .safeParse(data);
        if (!row.success || row.data.result.id !== id) fail("missing_grant");
        return row.data.result;
      },
      read,
      check,
      page,
      mutate,
      transfer,
      get mayHaveWritten() {
        return mayHaveWritten;
      },
      async download(url: URL) {
        const result = await runtime.run(
          Linear.use((l) => l.accessToken(org)).pipe(Effect.result),
          signal,
        );
        if (result._tag === "Failure")
          fail(
            result.failure.reason === "refresh-failing"
              ? "offline"
              : result.failure.reason === "not-installed"
                ? "uninstalled"
                : "missing_grant",
          );
        return transfer(url, { headers: { authorization: "Bearer " + result.success } });
      },
    };
  }
  async function issueWrite(
    p: DataInput<"dataIssueCreate"> | DataInput<"dataIssueUpdate">,
    a: ReturnType<typeof client>,
  ) {
    const create = !("issueId" in p);
    await a.check(create ? undefined : p.issueId, p.fields.parentId);
    const self =
      p.fields.delegateId &&
      p.fields.delegateId === store.installation(p.organizationId)?.appUserId;
    // Preallocate even for an anonymous create so a fast webhook cannot win the race.
    const id = create ? (p.id ?? (self ? crypto.randomUUID() : undefined)) : p.issueId;
    const own = self && id ? store.beginDelegation(p.organizationId, id) : undefined;
    try {
      const row = create
        ? await a.mutate(
            "issueCreate(input:$input)",
            "$input:IssueCreateInput!",
            {
              input: {
                ...p.fields,
                id,
                teamId: p.teamId,
                preserveSortOrderOnCreate: p.fields.sortOrder === undefined ? undefined : true,
              },
            },
            `issue{${issueFields}}`,
          )
        : await a.mutate(
            "issueUpdate(id:$id,input:$input)",
            "$id:String!,$input:IssueUpdateInput!",
            { id, input: p.fields },
            `issue{${issueFields}}`,
          );
      const i = owner.extend({ updatedAt: z.string() }).parse(row);
      if (i.team.id !== p.teamId || (id && i.id !== id)) fail("unknown_outcome");
      own?.confirmed(Date.parse(i.updatedAt));
      return row;
    } catch (error) {
      if (a.mayHaveWritten) own?.unanswered();
      else own?.refused();
      throw error;
    }
  }
  function methods() {
    return {
      ...discovery(store, settings),
      dataStateMap: method("dataStateMap", async (p, a) => {
        const states: z.infer<typeof state>[] = [];
        const seen = new Set<string>();
        let after: string | undefined;
        for (;;) {
          const page = statePage.parse(
            await a.page("workflowStates", stateFields, { first: 100, after }, [
              "WorkflowStateFilter",
              { team: { id: { eq: p.teamId } } },
            ]),
          );
          states.push(...page.nodes);
          const info = page.pageInfo;
          if (!info.hasNextPage) break;
          if (!info.endCursor || seen.has(info.endCursor) || !page.nodes.length) fail("rejected");
          seen.add(info.endCursor);
          after = info.endCursor;
        }
        return stateMap(p.teamId, states, settings().stateMap) ?? fail("invalid_state_map");
      }),
      dataComment: method("dataComment", async (p, a) => {
        const row = await a.entity("comment", commentFields + " issue{id team{id}}", p.id);
        if (row.issueId !== row.issue.id) fail("missing_grant");
        return row;
      }),
      dataAttachment: method("dataAttachment", (p, a) =>
        a.entity("attachment", attachmentFields, p.id),
      ),
      dataTeams: method("dataTeams", (p, a) => a.page("teams", "id key name color", p)),
      dataStates: method("dataStates", (p, a) =>
        a.page("workflowStates", stateFields, p, [
          "WorkflowStateFilter",
          { team: { id: { eq: p.teamId } } },
        ]),
      ),
      dataIssue: method("dataIssue", async (p, a) => {
        const row = z.object({ result: owner.loose() }).parse(
          await a.read("issue", `result:issue(id:$id){${issueFields}}`, "$id:String!", {
            id: p.id,
          }),
        ).result;
        if (row.team.id !== p.teamId) fail("wrong_team");
        return row;
      }),
      dataIssues: method("dataIssues", async (p, a) => {
        const rows = await a.page("issues", issueFields, p, [
          "IssueFilter",
          {
            team: { id: { eq: p.teamId } },
            state: p.stateIds ? { id: { in: p.stateIds } } : undefined,
            priority: p.priority === undefined ? undefined : { eq: p.priority },
            labels: p.labelIds ? { some: { id: { in: p.labelIds } } } : undefined,
            parent:
              p.parentId === null
                ? { null: true }
                : p.parentId
                  ? { id: { eq: p.parentId } }
                  : undefined,
            id: p.ids ? { in: p.ids } : undefined,
            updatedAt: p.since ? { gte: p.since } : undefined,
          },
        ]);
        if (
          z
            .object({ nodes: z.array(owner) })
            .parse(rows)
            .nodes.some((i) => i.team.id !== p.teamId)
        )
          fail("wrong_team");
        return rows;
      }),
      dataIssueCreate: method("dataIssueCreate", issueWrite),
      dataIssueUpdate: method("dataIssueUpdate", issueWrite),
      dataComments: method("dataComments", async (p, a, caller) => {
        const scope = JSON.stringify([
          caller,
          p.organizationId,
          p.teamId,
          p.issueId,
          store.installation(p.organizationId)?.installedAt,
        ]);
        const resume = p.continuation ? cursors.get(p.continuation) : undefined;
        if (p.continuation && (!resume || resume.scope !== scope || resume.expires <= Date.now()))
          fail("expired_cursor");
        const data = await a.read(
          "comments",
          `issue(id:$issueId){id team{id}} result:comments(last:100,before:$before,orderBy:createdAt,filter:$filter){nodes{${commentFields}} pageInfo{hasPreviousPage endCursor}}`,
          "$issueId:String!,$before:String,$filter:CommentFilter!",
          {
            issueId: p.issueId,
            before: resume?.before,
            filter: { issue: { id: { eq: p.issueId } } },
          },
        );
        const { issue, result } = z
          .object({
            issue: owner,
            result: z.object({
              nodes: z.array(comment),
              pageInfo: z.object({
                hasPreviousPage: z.boolean(),
                endCursor: z.string().nullable(),
              }),
            }),
          })
          .parse(data);
        checkOwner(issue, p.issueId, p.teamId);
        if (result.nodes.some((c) => c.issueId !== p.issueId)) fail("missing_grant");
        const rows = [...(resume?.tail ?? []), ...result.nodes].sort(
          (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
        );
        if (!result.pageInfo.hasPreviousPage) return { nodes: rows, continuation: null };
        const before = result.pageInfo.endCursor;
        const last = rows.at(-1);
        if (!before || before === resume?.before || !last || !result.nodes.length) fail("rejected");
        const split = rows.findIndex((c) => Date.parse(c.createdAt) === Date.parse(last.createdAt));
        if (split < 0) fail("rejected");
        return {
          nodes: rows.slice(0, split),
          continuation: remember({
            scope,
            before,
            tail: rows.slice(split),
            expires: Date.now() + 3600000,
          }),
        };
      }),
      dataCommentCreate: method(
        "dataCommentCreate",
        async ({ issueId, body, id, createAsUser, displayIconUrl }, a) => {
          await a.check(issueId);
          const row = await a.mutate(
            "commentCreate(input:$input)",
            "$input:CommentCreateInput!",
            { input: { issueId, body, id, createAsUser, displayIconUrl } },
            `comment{${commentFields}}`,
          );
          const c = ref.extend({ issueId: linearId }).parse(row);
          if (c.issueId !== issueId || (id && c.id !== id)) fail("unknown_outcome");
          return row;
        },
      ),
      dataAttachments: method("dataAttachments", async (p, a) => {
        if ("issueId" in p) {
          const result = await a.page("attachments", attachmentFields, p, undefined, p.issueId);
          if (
            z
              .object({ nodes: z.array(z.object({ issue: owner })) })
              .parse(result)
              .nodes.some((x) => x.issue.id !== p.issueId || x.issue.team.id !== p.teamId)
          )
            fail("missing_grant");
          return result;
        }
        const page = z
          .object({
            nodes: z.array(z.object({ issue: owner, url: z.string() }).loose()),
            pageInfo: z.unknown(),
          })
          .parse(
            await a.page("attachments", attachmentFields, p, [
              "AttachmentFilter",
              {
                url: { startsWith: p.urlPrefix },
                updatedAt: p.since ? { gte: p.since } : undefined,
              },
            ]),
          );
        const selectedTeams = new Set(p.teamIds);
        return {
          ...page,
          nodes: page.nodes.filter(
            (x) => selectedTeams.has(x.issue.team.id) && x.url.startsWith(p.urlPrefix),
          ),
        };
      }),
      dataAttachmentUpsert: method("dataAttachmentUpsert", async (p, a) => {
        await a.check(p.issueId);
        const row = await a.mutate(
          "attachmentCreate(input:$input)",
          "$input:AttachmentCreateInput!",
          { input: { issueId: p.issueId, title: p.title, url: p.url, metadata: p.metadata } },
          `attachment{${attachmentFields}}`,
        );
        const x = z.object({ issue: owner, url: z.string() }).parse(row);
        if (x.issue.id !== p.issueId || x.issue.team.id !== p.teamId || x.url !== p.url)
          fail("unknown_outcome");
        return row;
      }),
      dataAttachmentDelete: method("dataAttachmentDelete", async (p, a) => {
        const x = grant.parse(
          await a.read("attachment", "attachment(id:$id){issue{id team{id}} url}", "$id:String!", {
            id: p.id,
          }),
        ).attachment;
        checkOwner(x?.issue, p.issueId, p.teamId);
        if (x?.url !== p.url) fail("missing_grant");
        return a.mutate("attachmentDelete(id:$id)", "$id:String!", { id: p.id }, "");
      }),
      dataUpload: method("dataUpload", async (p, a) => {
        if (Buffer.byteLength(p.base64, "base64") > MAX_UPLOAD_BYTES) fail("invalid");
        if (!uploadContentType.test(p.contentType)) fail("invalid");
        const headers = new Headers({
          "Content-Type": p.contentType,
          "Cache-Control": "public, max-age=31536000",
        });
        await a.check();
        const body = Buffer.from(p.base64, "base64");
        const file = upload.parse(
          await a.mutate(
            "fileUpload(filename:$filename,contentType:$contentType,size:$size)",
            "$filename:String!,$contentType:String!,$size:Int!",
            { filename: p.filename, contentType: p.contentType, size: body.length },
            "uploadFile{assetUrl uploadUrl headers{key value}}",
          ),
        );
        asset(file.assetUrl);
        const url = new URL(file.uploadUrl);
        if (url.protocol !== "https:") fail("invalid");

        for (const { key, value } of file.headers) headers.set(key, value);
        await a.transfer(url, { method: "PUT", body, headers });
        return file.assetUrl;
      }),
      dataDownload: method("dataDownload", async (p, a) => {
        const url = asset(p.assetUrl);
        await a.check();
        return a.download(url);
      }),
      dataSubscribe: method("dataSubscribe", async (p, _a, caller) => {
        return subscribe(p.organizationId, caller);
      }),
    };
  }
  const handlers = methods();
  bb.rpc.register(dataContract, handlers, { experimental_discoverable: false });
  /** A data method for this plugin's own issue API: what its RPC does, without the trip through bb. */
  const call: DataCall = async (name, input, signal) => {
    // bb parses an RPC's input before its handler runs; nothing has been sent when this refuses.
    const parsed = dataContract[name].input.safeParse(input);
    if (!parsed.success)
      return { ok: false, code: "invalid", retryable: false, retryAfterMs: null } satisfies Failure;
    const handler = handlers[name] as (input: unknown, ctx: DataContext) => unknown;
    return handler(parsed.data, {
      experimental_signal: signal,
      experimental_caller: { kind: "plugin", pluginId: PLUGIN_ID },
    });
  };
  return {
    handlers,
    call,
    maxWebhookSeq: store.maxWebhookSeq,
    delegationEvidence: store.delegationEvidence,
    headroom: (org: string) => runtime.run(Linear.use((l) => l.dataHeadroom(org))),
    // Deliberately private to the CLI. Check the current owner before cleanup.
    async archive(
      input: Pick<DataInput<"dataIssueUpdate">, "organizationId" | "teamId" | "issueId">,
      ctx: DataContext,
    ) {
      const api = client(
        input,
        ctx.experimental_signal,
        { stream: false, reserve: "write" },
        ctx.observe,
      );
      await api.check(input.issueId);
      await api.mutate("issueArchive(id:$id)", "$id:String!", { id: input.issueId }, "");
    },
  };
}
