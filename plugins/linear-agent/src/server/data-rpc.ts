import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { Effect, Schema } from "effect";
import { z } from "zod";
import { Linear } from "./linear.ts";
import type { Fetch } from "./linear-http.ts";
import type { Store } from "./store.ts";
import { dataContract, failure, type DataInput, type DataResult } from "./data-contract.ts";

type Failure = z.infer<typeof failure>;
function fail(code: Failure["code"], retryAfterMs: number | null = null): never {
  throw {
    ok: false,
    code,
    retryable: code === "offline" || code === "rate_limited",
    retryAfterMs,
  } satisfies Failure;
}
const issueFields =
  "id team{id} identifier number title description priority state{id name type color} parent{id} labelIds dueDate sortOrder createdAt updatedAt url";
const commentFields =
  "id issueId body createdAt updatedAt parentId user{id name} externalUser{id name} botActor{name}";
const attachmentFields = "id issue{id team{id}} title url metadata createdAt updatedAt";
const info = "pageInfo{hasNextPage endCursor}";
const ref = z.object({ id: z.string() });
const owner = ref.extend({ team: ref });
const grant = z.object({
  organization: ref,
  team: ref.optional(),
  issue: owner.optional(),
  parent: owner.optional(),
  attachment: z.object({ issue: owner, url: z.string() }).optional(),
});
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

export function registerDataRpc(
  bb: BbPluginApi,
  runtime: PluginRuntime<Linear>,
  store: Store,
  fetch: Fetch,
  subscribe: (org: string, plugin: string) => void,
) {
  function method<K extends keyof typeof dataContract>(
    name: K,
    fn: (input: DataInput<K>, api: ReturnType<typeof client>) => Promise<unknown>,
  ) {
    return async (
      input: DataInput<K>,
      ctx: ExperimentalPluginRpcHandlerContext,
    ): Promise<DataResult<K>> => {
      const write = /Create|Update|Upsert|Delete|Upload/.test(name);
      const api = client(
        input,
        ctx.experimental_signal,
        ["dataIssues", "dataAttachments", "dataComments", "dataTeams", "dataStates"].includes(name),
      );
      try {
        if (ctx.experimental_caller.kind !== "plugin") fail("missing_grant");
        const installation = store.installation(input.organizationId);
        if (!installation) fail("uninstalled");
        const scopes = installation.scope.split(/[,\s]+/);
        if (!scopes.includes("read") || (write && !scopes.includes("write"))) fail("missing_grant");
        const value = await fn(input, api);
        const output = dataContract[name].output.safeParse({ ok: true, value });
        if (!output.success) fail(write ? "unknown_outcome" : "rejected");
        if (name === "dataSubscribe")
          subscribe(input.organizationId, ctx.experimental_caller.pluginId);
        return output.data as DataResult<K>;
      } catch (error) {
        const parsed = failure.safeParse(error);
        return (
          parsed.success
            ? parsed.data
            : {
                ok: false,
                code: api.sent ? "unknown_outcome" : "rejected",
                retryable: false,
                retryAfterMs: null,
              }
        ) as DataResult<K>;
      }
    };
  }
  function client(
    input: { organizationId: string; teamId?: string },
    signal: AbortSignal,
    bulk: boolean,
  ) {
    const { organizationId: org, teamId } = input;
    let sent = false;
    async function request(query: string, variables: Record<string, unknown>, mutation = false) {
      if (signal.aborted) fail("offline");
      sent = mutation;
      const r = await runtime.run(
        Linear.use((l) =>
          l.request(org, { query, variables }, Schema.Unknown, { stream: bulk, data: true }),
        ).pipe(Effect.result),
        signal,
      );
      if (r._tag === "Success") return r.success;
      const e = r.failure;
      switch (e._tag) {
        case "LinearRateLimited":
          fail("rate_limited", e.retryAfterMs);
        case "TokenUnavailable":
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
          fail(mutation ? "unknown_outcome" : "offline");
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
          if (e.status >= 500) fail(mutation ? "unknown_outcome" : "offline");
          fail(mutation ? "unknown_outcome" : "rejected");
      }
    }
    async function read(selection: string, defs = "", variables: Record<string, unknown> = {}) {
      const args = [teamId ? "$teamId:String!" : "", defs].filter(Boolean).join(",");
      const data = await request(
        `query DataRead${args ? "(" + args + ")" : ""}{organization{id} ${teamId ? "team(id:$teamId){id}" : ""} ${selection}}`,
        { teamId, ...variables },
      );
      const g = grant.safeParse(data);
      if (!g.success || g.data.organization.id !== org || g.data.team?.id !== teamId)
        fail("missing_grant");
      return data;
    }
    async function check(issueId?: string, parentId?: string | null) {
      const data = grant.parse(
        await read(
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
      if (issueId && (data.issue?.id !== issueId || data.issue.team.id !== teamId))
        fail("missing_grant");
      if (parentId && (data.parent?.id !== parentId || data.parent.team.id !== teamId))
        fail("missing_grant");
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
          `mutation DataWrite(${defs}){result:${field}{success ${selection ? "value:" + selection : ""}}}`,
          variables,
          true,
        ),
      );
      if (!data.result.success) fail("rejected");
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
        `${issueId ? "issue(id:$issueId){id team{id}" : ""} result:${field}(first:$first,after:$after${filter ? ",filter:$filter" : ""}){nodes{${fields}} ${info}}${issueId ? "}" : ""}`,
        `$first:Int!,$after:String${filter ? ", $filter:" + filter[0] : ""}${issueId ? ", $issueId:String!" : ""}`,
        { first: p.first, after: p.after, filter: filter?.[1], issueId },
      );
      const result = z.object({ result: z.unknown() });
      if (!issueId) return result.parse(data).result;
      const row = z.object({ issue: owner.extend(result.shape) }).parse(data).issue;
      if (row.id !== issueId || row.team.id !== teamId) fail("missing_grant");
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
      read,
      check,
      page,
      mutate,
      transfer,
      get sent() {
        return sent;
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
  bb.rpc.register(
    dataContract,
    {
      dataTeams: method("dataTeams", (p, a) => a.page("teams", "id key name color", p)),
      dataStates: method("dataStates", (p, a) =>
        a.page("workflowStates", "id name type color", p, [
          "WorkflowStateFilter",
          { team: { id: { eq: p.teamId } } },
        ]),
      ),
      dataIssue: method("dataIssue", async (p, a) => {
        const row = z
          .object({ result: owner.loose() })
          .parse(
            await a.read(`result:issue(id:$id){${issueFields}}`, "$id:String!", { id: p.id }),
          ).result;
        if (row.team.id !== p.teamId) fail("missing_grant");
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
          fail("missing_grant");
        return rows;
      }),
      dataIssueCreate: method("dataIssueCreate", async (p, a) => {
        await a.check(undefined, p.fields.parentId);
        const row = await a.mutate(
          "issueCreate(input:$input)",
          "$input:IssueCreateInput!",
          { input: { ...p.fields, id: p.id, teamId: p.teamId } },
          `issue{${issueFields}}`,
        );
        const i = owner.parse(row);
        if (i.team.id !== p.teamId || (p.id && i.id !== p.id)) fail("unknown_outcome");
        return row;
      }),
      dataIssueUpdate: method("dataIssueUpdate", async (p, a) => {
        await a.check(p.issueId, p.fields.parentId);
        const row = await a.mutate(
          "issueUpdate(id:$id,input:$input)",
          "$id:String!,$input:IssueUpdateInput!",
          { id: p.issueId, input: p.fields },
          `issue{${issueFields}}`,
        );
        const i = owner.parse(row);
        if (i.team.id !== p.teamId || i.id !== p.issueId) fail("unknown_outcome");
        return row;
      }),
      dataComments: method("dataComments", async (p, a) => {
        await a.check(p.issueId);
        const rows = [];
        let after: string | null = null;
        for (;;) {
          const page = z
            .object({
              nodes: z.array(
                z.object({ id: z.string(), issueId: z.string(), createdAt: z.string() }).loose(),
              ),
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
            })
            .parse(
              await a.page("comments", commentFields, { first: 100, after: after ?? undefined }, [
                "CommentFilter",
                { issue: { id: { eq: p.issueId } } },
              ]),
            );
          if (page.nodes.some((c) => c.issueId !== p.issueId)) fail("missing_grant");
          rows.push(...page.nodes);
          if (!page.pageInfo.hasNextPage) break;
          if (!page.pageInfo.endCursor || after === page.pageInfo.endCursor) fail("rejected");
          after = page.pageInfo.endCursor;
        }
        return rows.sort(
          (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
        );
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
          const c = ref.extend({ issueId: z.string() }).parse(row);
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
        return {
          ...page,
          nodes: page.nodes.filter(
            (x) => x.issue.team.id === p.teamId && x.url.startsWith(p.urlPrefix),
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
          await a.read("attachment(id:$id){issue{id team{id}} url}", "$id:String!", { id: p.id }),
        ).attachment;
        if (x?.issue.id !== p.issueId || x.issue.team.id !== p.teamId || x.url !== p.url)
          fail("missing_grant");
        return a.mutate("attachmentDelete(id:$id)", "$id:String!", { id: p.id }, "");
      }),
      dataUpload: method("dataUpload", async (p, a) => {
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
        const headers = new Headers({
          "Content-Type": p.contentType,
          "Cache-Control": "public, max-age=31536000",
        });
        for (const { key, value } of file.headers) headers.set(key, value);
        await a.transfer(url, { method: "PUT", body, headers });
        return file.assetUrl;
      }),
      dataDownload: method("dataDownload", async (p, a) => {
        const url = asset(p.assetUrl);
        await a.check();
        return a.download(url);
      }),
      dataSubscribe: method("dataSubscribe", (_, a) => a.check()),
    },
    { experimental_discoverable: false },
  );
}
