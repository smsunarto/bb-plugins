import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { displayAddress, openMcp } from "./server.ts";

const HOST = "host_1";
const SETTINGS = "/home/me/.claude.json";
const CODEX = "/home/me/.codex/config.toml";
const URL_DOCS = "https://docs.example.com/mcp";
const TOKEN = "Bearer token-that-must-stay-put";

type Copy = { key: string; name: string; source: string; agent: string; path: string };

/** The gateway and one machine's files, as the module reaches them through the SDK. */
function setup({ state = "ok", needsValues = [] as string[] } = {}) {
  const files = new Map([
    [
      SETTINGS,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            docs: { url: URL_DOCS, headers: { Authorization: TOKEN } },
            other: { command: "x" },
          },
        },
        null,
        2,
      ),
    ],
    [CODEX, `model = "sol"\n\n[mcp_servers.docs]\nurl = "${URL_DOCS}"\n`],
  ]);
  const copies: Copy[] = [
    { key: "k_claude", name: "docs", source: "claude-user", agent: "Claude Code", path: SETTINGS },
    { key: "k_codex", name: "docs", source: "codex-config", agent: "Codex", path: CODEX },
  ];
  const connections: { id: string; slug: string; url: string }[] = [];
  const calls: { method: string; input: unknown }[] = [];
  const logs: string[] = [];
  let beforeWrite: (() => void) | null = null;
  const connection = (entry: (typeof connections)[number]) => ({
    ...entry,
    name: entry.slug,
    enabled: true,
    homeProjectId: null,
    signIn: null,
  });
  const defined = (copy: Copy) => files.get(copy.path)!.includes(URL_DOCS);
  const answer = (method: string): unknown => {
    switch (method) {
      case "connections.list":
        return { connections: connections.map(connection) };
      case "connections.test":
        return state === "ok"
          ? { ok: true }
          : {
              ok: false,
              reason: state === "sign-in" ? "needs_sign_in" : "timeout",
              error: "No answer.",
            };
      case "imports.scan":
        return {
          found: copies.filter(defined).map(({ key, name, source, agent, path }) => ({
            key,
            name,
            source,
            agent,
            path,
            url: URL_DOCS,
            needsValues,
            reason: null,
            existing: connections[0]?.slug ?? null,
          })),
          unreadable: [],
        };
      case "imports.apply":
        connections.push({ id: "con_docs", slug: "docs", url: URL_DOCS });
        return { added: [{ connection: connection(connections[0]!), needsValues }], skipped: [] };
      default:
        return null;
    }
  };
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const bb = {
    log: { warn: (line: string) => logs.push(line) },
    realtime: { publish: () => {} },
    sdk: {
      plugins: {
        callRpc: async ({
          method,
          input,
          outputSchema,
        }: {
          method: string;
          input: unknown;
          outputSchema: { parse: (value: unknown) => unknown };
        }) => {
          calls.push({ method, input });
          return outputSchema.parse(answer(method));
        },
      },
      hosts: { directory: async () => ({ directory: "/home/me" }) },
      files: {
        read: async ({ path }: { path: string }) => {
          const content = files.get(path);
          if (content === undefined) throw Object.assign(new Error("missing"), { status: 404 });
          return { content, contentEncoding: "utf8", sha256: sha(content) };
        },
        write: async ({
          path,
          content,
          expectedSha256,
        }: {
          path: string;
          content: string;
          expectedSha256: string;
        }) => {
          beforeWrite?.();
          beforeWrite = null;
          if (sha(files.get(path)!) !== expectedSha256) return { outcome: "conflict" };
          files.set(path, content);
          return { outcome: "written", sha256: sha(content) };
        },
      },
    },
  };
  return {
    mcp: openMcp(bb as never),
    files,
    calls,
    connections,
    logs,
    onWrite: (run: () => void) => (beforeWrite = run),
    places: copies.map(({ key }) => ({ hostId: HOST, key })),
  };
}

test("moving a server adds it to bb, then takes it out of every agent's settings", async () => {
  const { mcp, files, places, calls } = setup();
  expect(await mcp.mcpMove({ places })).toMatchObject({ outcome: "moved", connection: "docs" });
  expect(JSON.parse(files.get(SETTINGS)!)).toEqual({
    theme: "dark",
    mcpServers: { other: { command: "x" } },
  });
  expect(files.get(CODEX)).toBe('model = "sol"\n');
  expect(calls.filter(({ method }) => method === "imports.apply")).toHaveLength(1);
});

test("the agents keep their copies until bb's own copy answers", async () => {
  for (const [state, next] of [
    ["sign-in", "sign-in"],
    ["down", null],
  ] as const) {
    const { mcp, files, places } = setup({ state });
    const before = new Map(files);
    expect(await mcp.mcpMove({ places })).toMatchObject({ outcome: "kept", next });
    expect(files).toEqual(before);
    await expect(mcp.mcpRemoveCopies({ connection: "docs", places })).rejects.toThrow();
    expect(files).toEqual(before);
  }
});

test("a server that needs a token says so, and passes on only the header it asked for", async () => {
  const { mcp, places, calls } = setup({ state: "sign-in", needsValues: ["Authorization"] });
  expect(await mcp.mcpMove({ places })).toMatchObject({ outcome: "kept", next: "values" });
  await mcp.mcpMove({ places, values: { Authorization: TOKEN, "X-Other": "no" } });
  expect(calls.filter(({ method }) => method === "connections.setHeaderValues")).toEqual([
    {
      method: "connections.setHeaderValues",
      input: { connection: "docs", values: { Authorization: TOKEN } },
    },
  ]);
});

test("an agent rewriting its settings mid-edit loses nothing", async () => {
  const { mcp, files, onWrite } = setup();
  onWrite(() => files.set(SETTINGS, files.get(SETTINGS)!.replace("dark", "light")));
  await mcp.mcpMove({ places: [{ hostId: HOST, key: "k_claude" }] });
  expect(JSON.parse(files.get(SETTINGS)!)).toEqual({
    theme: "light",
    mcpServers: { other: { command: "x" } },
  });
});

test("a copy whose address no longer matches bb's stays", async () => {
  const { mcp, files, connections, places } = setup();
  connections.push({ id: "con_x", slug: "elsewhere", url: "https://other.example.com/mcp" });
  const before = new Map(files);
  const result = await mcp.mcpRemoveCopies({ connection: "docs", places });
  expect(result.removed).toBe(0);
  expect(result.failed).toHaveLength(2);
  expect(files).toEqual(before);
});

test("nothing the page or the log gets holds a header value or a key in an address", async () => {
  const { mcp, places, logs } = setup({ needsValues: ["Authorization"] });
  const seen = JSON.stringify([
    await mcp.mcpScan({ hostId: HOST }),
    await mcp.mcpMove({ places, values: { Authorization: TOKEN } }),
    await mcp.mcpServers(),
    logs,
  ]);
  expect(seen).not.toContain("token-that-must-stay-put");
  expect(displayAddress("https://u:p@mcp.example.com/s/abcdEFGH1234abcdEFGH1234?key=1#x")).toBe(
    "https://mcp.example.com/s/…",
  );
});
