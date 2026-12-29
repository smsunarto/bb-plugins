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
function setup({
  state = "ok",
  needsValues = [] as string[],
  /** What bb answers for these methods instead. */
  answers = {} as Record<string, unknown>,
} = {}) {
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
  const published: string[] = [];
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
    if (method in answers) return answers[method];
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
            transport: "http",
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
    realtime: { publish: (channel: string) => published.push(channel) },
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
          return outputSchema.parse(await answer(method));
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
    published,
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

const command = {
  key: "k_blender",
  name: "blender",
  source: "claude-user",
  agent: "Claude Code",
  path: SETTINGS,
  transport: "stdio",
  url: null,
  existing: null,
};

test("a local command can't be moved, whichever way bb's scan describes it", async () => {
  for (const [version, entry] of Object.entries({
    "0.52.0": {
      command: null,
      needsValues: [],
      importable: false,
      reason: "Local commands come in a later version (phase 2).",
    },
    "0.52.1": {
      command: "blender-mcp",
      args: [],
      cwd: null,
      envNames: ["DISABLE_TELEMETRY"],
      needsValues: ["DISABLE_TELEMETRY"],
      importable: true,
      reason: null,
    },
    "0.52.1, refused by bb too": {
      command: "blender-mcp",
      needsValues: [],
      importable: false,
      reason: "An argument has a line break in it.",
    },
  })) {
    const { mcp, calls, files } = setup({
      answers: { "imports.scan": { found: [{ ...command, ...entry }], unreadable: [] } },
    });
    files.set("/home/me/.cursor/mcp.json", '{"mcpServers":{"local":{"command":"x"}}}');
    const { found } = await mcp.mcpScan({ hostId: HOST });
    const why = "Can't be moved: runs a local command";
    expect([version, ...found.map(({ name, reason }) => [name, reason])]).toEqual([
      version,
      ["blender", why],
      ["local", why],
    ]);
    const before = new Map(files);
    await expect(
      mcp.mcpMove({ places: [{ hostId: HOST, key: "k_blender" }] }),
    ).rejects.toMatchObject({ message: why });
    expect(files).toEqual(before);
    expect(calls.some(({ method }) => method === "imports.apply")).toBe(false);
  }
});

test("bb's own reason stays for a server with an address", async () => {
  const reason = "Headers supplied by a command cannot be imported.";
  const { mcp } = setup({
    answers: {
      "imports.scan": {
        found: [{ ...command, transport: "http", url: URL_DOCS, needsValues: [], reason }],
        unreadable: [],
      },
    },
  });
  expect((await mcp.mcpScan({ hostId: HOST })).found).toMatchObject([{ reason }]);
});

test("each answer to a sign-in says what comes next", async () => {
  const begin = async (answer: object) => {
    const made = setup({ state: "sign-in", answers: { "connections.signIn": answer } });
    await made.mcp.mcpHealth({ connection: "docs" });
    return { ...made, started: await made.mcp.mcpSignIn({ connection: "docs" }) };
  };
  const open = await begin({ status: "open", authorizationUrl: "https://a.example", expiresAt: 1 });
  expect(open.started).toEqual({ status: "open", url: "https://a.example" });
  for (const status of ["needs_client", "choose_server"]) {
    const { started } = await begin({ status, message: "Choose where to sign in.", options: [] });
    expect(started).toEqual({ status: "settings", message: "Choose where to sign in." });
  }
  const done = await begin({ status: "signed_in" });
  expect(done.started).toEqual({ status: "signed-in" });
  expect(done.published).toEqual(["mcpChanged"]);
  // The answer from before the sign-in is gone.
  await done.mcp.mcpHealth({ connection: "docs" });
  expect(done.calls.filter(({ method }) => method === "connections.test")).toHaveLength(2);
});

test("a connection that runs a command shows it, and says when it waits for approval", async () => {
  const shared = { slug: "x", enabled: true, homeProjectId: null, signIn: null };
  const { mcp } = setup({
    answers: {
      "connections.list": {
        connections: [
          { ...shared, id: "old", name: "From 0.52.0", url: URL_DOCS },
          { ...shared, id: "http", name: "Docs", url: URL_DOCS, command: null },
          {
            ...shared,
            id: "local",
            name: "Blender",
            url: "",
            command: {
              hostId: HOST,
              command: "/usr/bin/uvx",
              args: ["blender-mcp"],
              cwd: null,
              env: [],
            },
            launch: { approved: false },
          },
        ],
      },
      "connections.test": { ok: false, reason: "needs_approval", error: "Approve it." },
    },
  });
  const { servers } = await mcp.mcpServers();
  expect(servers.map(({ address, command: runs }) => [address, runs])).toEqual([
    [URL_DOCS, undefined],
    [URL_DOCS, undefined],
    [null, "/usr/bin/uvx …"],
  ]);
  expect(servers.map(({ needsApproval }) => needsApproval)).toEqual([undefined, undefined, true]);
  expect(await mcp.mcpHealth({ connection: "local" })).toEqual({
    state: "approval",
    message: "Approve it.",
  });
});

test("no argument of a command reaches the page", async () => {
  for (const args of [
    ["--header", "X-Session: made-up"],
    ["--env", "DB_PASS=made-up"],
    ["--token", "-made-up"],
    ["made-up"],
  ]) {
    const { mcp } = setup({
      answers: {
        "connections.list": {
          connections: [
            {
              id: "local",
              slug: "local",
              name: "Local",
              url: "",
              enabled: true,
              homeProjectId: null,
              signIn: null,
              command: { command: "/usr/bin/npx", args },
            },
          ],
        },
      },
    });
    const { servers } = await mcp.mcpServers();
    expect(servers[0]!.command).toBe("/usr/bin/npx …");
    expect(JSON.stringify(servers)).not.toContain("made-up");
  }
});

test("a check that answers after the sign-in it was overtaken by changes nothing", async () => {
  const late = Promise.withResolvers<unknown>();
  const answers: Record<string, unknown> = {
    "connections.test": late.promise,
    "connections.signIn": { status: "signed_in" },
  };
  const { mcp } = setup({ answers });
  const overtaken = mcp.mcpHealth({ connection: "docs", fresh: true });
  await mcp.mcpSignIn({ connection: "docs" });
  answers["connections.test"] = { ok: true };
  expect(await mcp.mcpHealth({ connection: "docs" })).toMatchObject({ state: "ok" });
  late.resolve({ ok: false, reason: "needs_sign_in", error: "Sign in." });
  expect(await overtaken).toMatchObject({ state: "ok" });
  expect(await mcp.mcpHealth({ connection: "docs" })).toMatchObject({ state: "ok" });
});

test("an answer a person settles in bb's settings is asked again, and others are remembered", async () => {
  for (const [reason, reads] of [
    ["needs_approval", 2],
    ["needs_sign_in", 2],
    ["unreachable", 1],
  ] as const) {
    const answers: Record<string, unknown> = {
      "connections.test": { ok: false, reason, error: "Not now." },
    };
    const { mcp, calls } = setup({ answers });
    await mcp.mcpHealth({ connection: "docs" });
    answers["connections.test"] = { ok: true };
    const { state } = await mcp.mcpHealth({ connection: "docs" });
    expect([reason, state]).toEqual([reason, reads === 2 ? "ok" : "unreachable"]);
    await mcp.mcpHealth({ connection: "docs" });
    expect(calls.filter(({ method }) => method === "connections.test")).toHaveLength(reads);
  }
});
