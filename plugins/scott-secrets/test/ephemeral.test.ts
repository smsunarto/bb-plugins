import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vite-plus/test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { experimental_PluginRpcCallError } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createEphemeralSecretStore } from "../src/host/ephemeral.ts";
import plugin from "../src/server/server.ts";
import {
  EPHEMERAL_SECRET_TTL_MS,
  storeEphemeralSecretsOutputSchema,
} from "../src/shared/schema.ts";

const FAKE_ANTHROPIC = ["sk", "ant", "api03", "supersecret1234567890"].join("-");
const FAKE_GITHUB = ["ghp", "1234567890abcdefghijklmno123456"].join("_");
const FAKE_NEVER_LEAK = ["sk", "ant", "api03", "never-leak-this-value"].join("-");
const FAKE_OPENAI = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz5678"].join("-");
const FAKE_MUST_NOT_LEAK = ["sk", "ant", "api03", "must-never-leak-anywhere"].join("-");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scott-secrets-ephemeral-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("EphemeralSecretStore (host)", () => {
  test("writes atomic 0600 files inside a 0700 ephemeral directory with 24h TTL", () => {
    let clock = 1_700_000_000_000;
    const store = createEphemeralSecretStore({ now: () => clock, cleanupIntervalMs: 0 });
    onTestFinished(() => store.dispose());

    const result = store.store(
      {
        secrets: [
          { name: "ANTHROPIC_API_KEY", value: FAKE_ANTHROPIC },
          { name: "GITHUB_TOKEN", value: FAKE_GITHUB },
        ],
      },
      dir,
    );

    expect(result.stored).toHaveLength(2);
    const [first, second] = result.stored;
    expect(first?.name).toBe("ANTHROPIC_API_KEY");
    expect(first?.expiresAt).toBe(clock + EPHEMERAL_SECRET_TTL_MS);
    expect(second?.name).toBe("GITHUB_TOKEN");
    expect(second?.expiresAt).toBe(clock + EPHEMERAL_SECRET_TTL_MS);

    expect(readFileSync(first!.filePath, "utf8")).toBe(FAKE_ANTHROPIC);
    expect(readFileSync(second!.filePath, "utf8")).toBe(FAKE_GITHUB);

    if (process.platform !== "win32") {
      expect(statSync(first!.filePath).mode & 0o777).toBe(0o600);
      expect(statSync(second!.filePath).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(first!.filePath)).mode & 0o777).toBe(0o700);
    }

    // Output metadata never contains secret values.
    expect(JSON.stringify(result)).not.toContain(FAKE_ANTHROPIC);
    expect(JSON.stringify(result)).not.toContain(FAKE_GITHUB);
  });

  test("cleans up expired secret files on startup, on store, and via cleanupExpired", () => {
    let clock = 1_700_000_000_000;
    const ephemeralDir = join(dir, "ephemeral-secrets");
    mkdirSync(ephemeralDir, { recursive: true, mode: 0o700 });

    const expiredFile = join(ephemeralDir, `OLD_KEY-${clock - 1000}-0123456789abcdef.secret`);
    const freshFile = join(ephemeralDir, `FRESH_KEY-${clock + 60_000}-0123456789abcdef.secret`);
    const staleTmp = join(ephemeralDir, ".tmp-deadbeefcafebabe");
    writeFileSync(expiredFile, "old-secret", { mode: 0o600 });
    writeFileSync(freshFile, "fresh-secret", { mode: 0o600 });
    writeFileSync(staleTmp, "partial", { mode: 0o600 });
    const tenMinAgo = new Date(clock - 10 * 60 * 1000);
    utimesSync(staleTmp, tenMinAgo, tenMinAgo);

    const store = createEphemeralSecretStore({
      now: () => clock,
      cleanupIntervalMs: 0,
      startupRootDir: dir,
    });
    onTestFinished(() => store.dispose());

    expect(existsSync(expiredFile)).toBe(false);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshFile)).toBe(true);

    // Advance clock past freshFile expiry and run cleanup.
    clock += 120_000;
    expect(store.cleanupExpired()).toBe(1);
    expect(existsSync(freshFile)).toBe(false);
  });

  test("rejects invalid or duplicate variable names without leaking values", () => {
    const store = createEphemeralSecretStore({ cleanupIntervalMs: 0 });
    onTestFinished(() => store.dispose());
    const secretVal = FAKE_NEVER_LEAK;

    expect(() => store.store({ secrets: [{ name: "../BAD", value: secretVal }] }, dir)).toThrow(
      /Variable name must start with a letter/u,
    );

    try {
      store.store(
        {
          secrets: [
            { name: "DUP_KEY", value: secretVal },
            { name: "DUP_KEY", value: secretVal },
          ],
        },
        dir,
      );
      throw new Error("expected duplicate rejection");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).toContain("Duplicate variable name: DUP_KEY");
      expect(msg).not.toContain(secretVal);
    }
  });
});

describe("storeEphemeralSecrets RPC (server -> host)", () => {
  async function loadServer(
    options: {
      threadHost?: { id: string; name: string } | null;
      hosts?: Array<{ id: string; name: string; status?: string; lifecycle?: { phase: string } }>;
      failHostWith?: string;
    } = {},
  ) {
    const ephemeral = createEphemeralSecretStore({ cleanupIntervalMs: 0 });
    const { harness, bb } = createFakePluginHost({
      pluginId: "scott-secrets",
      sdk: {},
      experimental_callHostRpc: ({ method, input }) => {
        if (method === "storeEphemeralSecrets") {
          if (options.failHostWith) throw new Error(options.failHostWith);
          return ephemeral.store(input as Parameters<typeof ephemeral.store>[0], dir);
        }
        throw new Error(`unexpected host method ${method}`);
      },
    });
    onTestFinished(() => {
      ephemeral.dispose();
      return harness.lifecycle.dispose();
    });
    harness.sdk.stub("threads.get", () => ({
      id: "thr_1",
      host:
        options.threadHost === undefined ? { id: "host_1", name: "dev-pc" } : options.threadHost,
    }));
    harness.sdk.stub(
      "hosts.list",
      () => options.hosts ?? [{ id: "host_1", name: "dev-pc", status: "connected" }],
    );
    harness.sdk.stub("environments.get", () => ({ id: "env_1", hostId: "host_env" }));
    harness.sdk.stub("projects.get", () => ({
      id: "proj_1",
      sources: [{ hostId: "host_proj", isDefault: true }],
    }));
    await plugin(bb);
    return harness;
  }

  test("routes to thread host and returns only metadata", async () => {
    const harness = await loadServer();
    const secretVal = FAKE_OPENAI;
    const result = storeEphemeralSecretsOutputSchema.parse(
      await harness.callRpc("storeEphemeralSecrets", {
        threadId: "thr_1",
        secrets: [{ name: "OPENAI_API_KEY", value: secretVal }],
      }),
    );

    expect(result.stored).toHaveLength(1);
    expect(result.stored[0]?.name).toBe("OPENAI_API_KEY");
    expect(readFileSync(result.stored[0]!.filePath, "utf8")).toBe(secretVal);
    expect(JSON.stringify(result)).not.toContain(secretVal);
    expect(harness.experimental_hostRpcCalls[0]?.hostId).toBe("host_1");
  });

  test("resolves host from environmentId or projectId for new-thread flows", async () => {
    const harness = await loadServer({ threadHost: null });
    await harness.callRpc("storeEphemeralSecrets", {
      environmentId: "env_1",
      secrets: [{ name: "API_KEY", value: FAKE_OPENAI }],
    });
    expect(harness.experimental_hostRpcCalls[0]?.hostId).toBe("host_env");

    await harness.callRpc("storeEphemeralSecrets", {
      projectId: "proj_1",
      secrets: [{ name: "API_KEY", value: FAKE_OPENAI }],
    });
    expect(harness.experimental_hostRpcCalls[1]?.hostId).toBe("host_proj");
  });

  test("refuses host mismatch for a hosted thread and duplicate variable names", async () => {
    const harness = await loadServer();
    try {
      await harness.callRpc("storeEphemeralSecrets", {
        threadId: "thr_1",
        hostId: "host_other",
        secrets: [{ name: "API_KEY", value: FAKE_OPENAI }],
      });
      throw new Error("expected refusal");
    } catch (error) {
      expect(experimental_PluginRpcCallError.from(error)).toMatchObject({
        code: "forbidden",
        issues: [{ message: "host_mismatch" }],
      });
    }

    try {
      await harness.callRpc("storeEphemeralSecrets", {
        threadId: "thr_1",
        secrets: [
          { name: "API_KEY", value: "value-one-12345" },
          { name: "API_KEY", value: "value-two-67890" },
        ],
      });
      throw new Error("expected duplicate refusal");
    } catch (error) {
      expect(experimental_PluginRpcCallError.from(error)).toMatchObject({
        code: "invalid",
        issues: [{ message: "duplicate_variable_name" }],
      });
    }
  });

  test("sanitizes host errors so secret values never leak in thrown messages", async () => {
    const secretVal = FAKE_MUST_NOT_LEAK;
    const harness = await loadServer({
      failHostWith: `boom while writing ${secretVal}`,
    });
    try {
      await harness.callRpc("storeEphemeralSecrets", {
        threadId: "thr_1",
        secrets: [{ name: "ANTHROPIC_API_KEY", value: secretVal }],
      });
      throw new Error("expected failure");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      expect(msg).not.toContain(secretVal);
      expect(msg).toContain("Could not store ephemeral secrets");
    }
  });
});
