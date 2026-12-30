import { expect, test } from "vite-plus/test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { poolToken } from "../src/server/lib/credentials.ts";

test("credential paths accept real account IDs and reject traversal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-bar-secrets-"));
  const accounts = join(dir, "plugins/account-pool/secrets/accounts");
  try {
    await mkdir(join(accounts, "account-.."), { recursive: true });
    const data = JSON.stringify({ kind: "oauth", accessToken: "fixture-token", expiresAt: null });
    await writeFile(join(accounts, "account-valid_id.json"), data);
    await writeFile(join(accounts, "escape.json"), data);
    expect(await poolToken(dir, "valid_id")).toBe("fixture-token");
    expect(await poolToken(dir, "../escape")).toBeNull();
    expect(await poolToken(dir, "valid_id/../../escape")).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pool tokens load from the pool's storage directory first, then its old secrets layout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-bar-secrets-"));
  const pool = join(dir, "plugins/account-pool");
  const secret = (accessToken: string) =>
    JSON.stringify({ kind: "oauth", accessToken, expiresAt: null });
  try {
    await mkdir(join(pool, "files/accounts"), { recursive: true });
    await mkdir(join(pool, "secrets/accounts"), { recursive: true });
    await writeFile(join(pool, "files/accounts/account-moved.json"), secret("files-token"));
    await writeFile(join(pool, "secrets/accounts/account-old.json"), secret("secrets-token"));
    await writeFile(join(pool, "files/accounts/account-both.json"), secret("files-both"));
    await writeFile(join(pool, "secrets/accounts/account-both.json"), secret("secrets-both"));
    expect(await poolToken(dir, "moved")).toBe("files-token");
    expect(await poolToken(dir, "old")).toBe("secrets-token");
    expect(await poolToken(dir, "both")).toBe("files-both");
    expect(await poolToken(dir, "missing")).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
