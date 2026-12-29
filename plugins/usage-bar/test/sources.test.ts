import { expect, test } from "bun:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { parseCodexCredential } from "../src/server/lib/credentials.ts";
import { claudeExtras } from "../src/server/lib/extras.ts";
import { createSourceReader } from "../src/server/lib/sources.ts";

const resource = {
  id: "local",
  providerId: "codex",
  label: "Codex",
  scope: { kind: "host", hostId: "mac" },
};
const signal = new AbortController().signal;

test("fallback keeps failed collections until Refresh and isolates the next account", async () => {
  let generation = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-bar",
    sdk: {
      system: { config: async () => ({ primaryHostId: "mac" }) },
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "provider-codex" }],
        callRpc: async ({ method }) => {
          if (method.endsWith("listResources")) return { resources: [resource] };
          generation += 1;
          return generation === 1
            ? {
                accountKey: "openai:chatgpt:old",
                observedAt: null,
                usage: { status: "unauthenticated" },
              }
            : {
                accountKey: "openai:chatgpt:new",
                observedAt: 12,
                usage: { status: "ok", accountEmail: "same@example.com", windows: [] },
              };
        },
      },
    },
  });
  try {
    const read = createSourceReader(bb);
    const first = await read(signal, false);
    expect(first.providers[0]?.accounts[0]).toMatchObject({
      id: "provider-codex:local:openai:chatgpt:old",
      status: "error",
      error: "Not signed in",
    });
    expect((await read(signal, false)).providers[0]?.accounts[0]).toMatchObject({
      status: "error",
      error: "Not signed in",
    });
    const refreshed = await read(signal, true);
    expect(refreshed.providers[0]?.accounts[0]).toMatchObject({
      id: "provider-codex:local:openai:chatgpt:new",
      identity: "same@example.com",
      status: "ready",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("Codex workspace identity can come from the ID token", () => {
  const jwt = (body: unknown) =>
    `header.${Buffer.from(JSON.stringify(body)).toString("base64url")}.signature`;
  expect(
    parseCodexCredential({
      tokens: {
        access_token: jwt({ exp: 4102444800 }),
        id_token: jwt({
          email: "same@example.com",
          "https://api.openai.com/auth": { chatgpt_account_id: "workspace" },
        }),
      },
    }),
  ).toMatchObject({
    accountId: "workspace",
    accountKey: "openai:chatgpt:workspace",
  });
});

test("Claude throttling makes one request and surface gating yields a usage-page notice", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return requests === 1
      ? Response.json({}, { status: 429 })
      : Response.json({
          cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [] },
          extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000 },
        });
  };
  try {
    expect(await claudeExtras("fixture-token")).toStrictEqual({});
    expect(requests).toBe(1);
    expect(await claudeExtras("fixture-token")).toStrictEqual({
      resetCredits: null,
      extraUsage: { kind: "spend", used: 10, limit: 50, currency: "USD" },
      resetNotice: "Check Claude for full resets",
      webResetCredits: null,
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("one failed resource does not hide a healthy built-in account", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-bar",
    sdk: {
      system: { config: async () => ({ primaryHostId: "mac" }) },
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "provider-codex" }],
        callRpc: async ({ method, input }) => {
          if (method.endsWith("listResources"))
            return {
              resources: [
                { ...resource, id: "broken" },
                { ...resource, id: "healthy" },
              ],
            };
          if ((input as { resourceId: string }).resourceId === "broken")
            throw new Error("private credential");
          return {
            accountKey: "openai:chatgpt:healthy",
            observedAt: 12,
            usage: { status: "ok", accountEmail: "healthy@example.com", windows: [] },
          };
        },
      },
    },
  });
  try {
    const result = await createSourceReader(bb)(signal, false);
    expect(
      result.providers[0]?.accounts.map((a) => ({ identity: a.identity, status: a.status })),
    ).toEqual([
      { identity: "Codex", status: "error" },
      { identity: "healthy@example.com", status: "ready" },
    ]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("all failed built-in sources report failure instead of an empty successful menu", async () => {
  let failed = true;
  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-bar",
    sdk: {
      system: { config: async () => ({ primaryHostId: "mac" }) },
      plugins: {
        experimental_discoverRpc: async () => [{ pluginId: "provider-codex" }],
        callRpc: async ({ method }) => {
          if (method.endsWith("listResources")) return { resources: [resource] };
          if (failed) throw new Error("private credential");
          return {
            accountKey: "openai:chatgpt:healthy",
            observedAt: 12,
            usage: { status: "ok", accountEmail: "healthy@example.com", windows: [] },
          };
        },
      },
    },
  });
  try {
    const read = createSourceReader(bb);
    expect((await read(signal, false)).providers[0]?.accounts[0]).toMatchObject({
      identity: "Codex",
      error: "Usage unavailable. Check the provider in bb.",
    });
    failed = false;
    expect((await read(signal, true)).providers[0]?.accounts[0]?.identity).toBe(
      "healthy@example.com",
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

/** Codex and Claude on this Mac; a test flips what each one answers. */
function twoProviders() {
  const usage = (email: string) => ({
    accountKey: `key:${email}`,
    observedAt: 12,
    usage: {
      status: "ok",
      accountEmail: email,
      windows: [{ kind: "weekly", label: "7d", usedPercent: 40, resetsAt: null, model: null }],
    },
  });
  const answers: Record<string, { list: boolean; read: unknown }> = {
    "provider-codex": { list: true, read: usage("codex@example.com") },
    "provider-claude-code": { list: true, read: usage("claude@example.com") },
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "usage-bar",
    sdk: {
      system: { config: async () => ({ primaryHostId: "mac" }) },
      plugins: {
        experimental_discoverRpc: async () =>
          Object.keys(answers).map((pluginId) => ({ pluginId })),
        callRpc: async ({ pluginId, method }) => {
          const { list, read } = answers[pluginId]!;
          if (method.endsWith("listResources")) {
            if (!list) throw new Error("private credential");
            const codex = pluginId === "provider-codex";
            return {
              resources: [
                {
                  ...resource,
                  providerId: codex ? "codex" : "claude-code",
                  label: codex ? "Codex" : "Claude Code",
                },
              ],
            };
          }
          if (read === null) throw new Error("private credential");
          return read;
        },
      },
    },
  });
  const read = createSourceReader(bb);
  return {
    codex: answers["provider-codex"]!,
    claude: answers["provider-claude-code"]!,
    dispose: () => harness.lifecycle.dispose(),
    async shown() {
      const { providers } = await read(signal, true);
      return providers.map(({ id, error, accounts }) => ({
        id,
        error,
        accounts: accounts.map(({ identity, error, windows }) => [
          identity,
          error,
          windows.map((window) => window.usedPercent),
        ]),
      }));
    },
  };
}
const healthyClaude = {
  id: "claude" as const,
  error: undefined,
  accounts: [["claude@example.com", null, [40]]],
};

test("a provider whose read fails keeps its last reading beside a healthy one", async () => {
  const mac = twoProviders();
  const stale = {
    id: "codex" as const,
    error: undefined,
    accounts: [["codex@example.com", "Couldn't refresh usage. Showing the last reading.", [40]]],
  };
  try {
    await mac.shown();
    mac.codex.read = null;
    expect(await mac.shown()).toEqual([stale, healthyClaude]);
    // Failing again, or failing to list at all, changes nothing.
    mac.codex.list = false;
    expect(await mac.shown()).toEqual([stale, healthyClaude]);
    // A definite answer still removes the item, and a later failure keeps it removed.
    mac.codex.list = true;
    mac.codex.read = { accountKey: null, observedAt: 1, usage: { status: "not_installed" } };
    expect(await mac.shown()).toEqual([healthyClaude]);
    mac.codex.read = null;
    expect(await mac.shown()).toEqual([healthyClaude]);
  } finally {
    await mac.dispose();
  }
});

test("a provider that was never read stays, and says it could not be read", async () => {
  const mac = twoProviders();
  try {
    mac.codex.list = false;
    expect(await mac.shown()).toEqual([
      { id: "codex", error: "Couldn't read usage.", accounts: [] },
      healthyClaude,
    ]);
    mac.codex.list = true;
    mac.codex.read = null;
    expect(await mac.shown()).toEqual([
      {
        id: "codex",
        error: undefined,
        accounts: [["Codex", "Usage unavailable. Check the provider in bb.", []]],
      },
      healthyClaude,
    ]);
    const empty = twoProviders();
    empty.codex.list = empty.claude.list = false;
    await expect(empty.shown()).rejects.toThrow("Usage sources unavailable");
    await empty.dispose();
  } finally {
    await mac.dispose();
  }
});

test("malformed JWT payloads are ignored without crashing credential reads", () => {
  const jwt = (value: unknown) =>
    `header.${Buffer.from(JSON.stringify(value)).toString("base64url")}.signature`;
  expect(
    parseCodexCredential({
      tokens: { access_token: jwt(null), id_token: jwt(null), account_id: "workspace" },
    }),
  ).toMatchObject({ accountKey: "openai:chatgpt:workspace" });
  expect(
    parseCodexCredential({ tokens: { access_token: jwt({ exp: 1 }), account_id: "workspace" } }),
  ).toBeNull();
});
