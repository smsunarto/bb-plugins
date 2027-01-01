import { expect, onTestFinished, test } from "vite-plus/test";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_SERVICE,
  createAntigravityAccounts,
  LEGACY,
  signInInfo,
  UNIFIED,
} from "./antigravity-accounts.ts";
import type { Keyring } from "./keyring.ts";
import { fileSignIns, type SavedSignIns } from "./saved-sign-ins.ts";

/** An agy sign-in payload for `email`; `n` stands in for a refreshed token. */
function signIn(email: string, n = 1, plan?: string): string {
  return JSON.stringify({
    token: { access_token: `at-${email}-${n}`, refresh_token: `rt-${email}` },
    auth_method: "consumer",
    id_token_email: email,
    ...(plan ? { unified: true, tier_display_name: plan } : {}),
  });
}

function fakes(items: { unified?: string; legacy?: string } = {}) {
  const store = new Map<string, string>();
  const key = (account: string) => `${AGY_SERVICE}\n${account}`;
  if (items.unified) store.set(key(UNIFIED), items.unified);
  if (items.legacy) store.set(key(LEGACY), items.legacy);
  const writes: string[] = [];
  const keyring: Keyring = {
    read: async (service, account) =>
      service === AGY_SERVICE ? (store.get(key(account)) ?? null) : null,
    write: async (_service, account, _label, value) => {
      writes.push(account);
      store.set(key(account), value);
    },
  };
  const savedStore = new Map<string, string>();
  const saved: SavedSignIns = {
    read: async (email) => savedStore.get(email) ?? null,
    write: async (email, value) => {
      savedStore.set(email, value);
    },
    remove: async (email) => {
      savedStore.delete(email);
    },
  };
  const billsCloud = { now: false };
  const kvStore = new Map<string, unknown>();
  const kv = {
    get: async <T>(k: string) => kvStore.get(k) as T | undefined,
    set: async (k: string, v: unknown) => {
      kvStore.set(k, structuredClone(v));
    },
  };
  return {
    deps: { keyring, saved, kv, cloud: async () => billsCloud.now },
    billsCloud,
    keyring,
    writes,
    savedStore,
    unified: () => store.get(key(UNIFIED)) ?? null,
    legacy: () => store.get(key(LEGACY)) ?? null,
    setUnified: (value: string): void => {
      store.set(key(UNIFIED), value);
    },
    /** What agy signs in as. */
    agyEmail: () =>
      signInInfo(store.get(key(UNIFIED)) ?? store.get(key(LEGACY)) ?? "")?.email ?? null,
  };
}

/** A made-up account. */
const address = (name: string) => [name, "example.invalid"].join("@");
const A = address("a");
const U = address("ultra");
const ULTRA = "Google AI Ultra";
const list = (...entries: Array<[string, string | null]>) =>
  entries.map(([email, plan]) => ({ email, plan }));

test("the unified item is what agy uses; the older item counts only without it", async () => {
  const both = fakes({ legacy: signIn(A), unified: signIn(U, 1, ULTRA) });
  expect(await createAntigravityAccounts(both.deps).reconcile()).toEqual({
    accounts: list([U, ULTRA]),
    active: U,
    picked: null,
  });
  const old = fakes({ legacy: signIn(A) });
  expect(await createAntigravityAccounts(old.deps).reconcile()).toEqual({
    accounts: list([A, null]),
    active: A,
    picked: null,
  });
  expect(await createAntigravityAccounts(fakes().deps).reconcile()).toEqual({
    accounts: [],
    active: null,
    picked: null,
  });
});

test("a keyring that drops secrets never loses an account", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  // The keyring loses agy's item: agy is signed out, both accounts stay saved.
  f.setUnified("");
  expect(await store.reconcile()).toMatchObject({
    accounts: list([U, ULTRA], [A, null]),
    active: null,
  });
  await store.use(U);
  expect(f.agyEmail()).toBe(U);

  const failing = fakes({ unified: signIn(U, 1, ULTRA) });
  failing.keyring.write = async () => {
    throw new Error("The keyring didn't keep the saved sign-in");
  };
  const broken = createAntigravityAccounts(failing.deps);
  await broken.signIn(async () => failing.setUnified(signIn(A)));
  await expect(broken.use(U)).rejects.toThrow("didn't keep");
  expect(failing.agyEmail()).toBe(A);
  expect(failing.savedStore.get(U)).toBe(signIn(U, 1, ULTRA));
});

test("an unchanged state writes nothing", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.reconcile();
  await store.reconcile();
  await store.use(U);
  expect(f.writes).toEqual([]);
});

test("a file error names no account and leaves no sign-in behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ks-signins-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = fileSignIns(() => dir);
  // A folder where the account's file belongs: it can't be read, replaced or removed as one.
  const folder = join(dir, "antigravity-sign-ins");
  await mkdir(join(folder, `${encodeURIComponent(A)}.json`, "in-the-way"), { recursive: true });
  for (const attempt of [
    () => files.read(A),
    () => files.write(A, signIn(A)),
    () => files.remove(A),
  ]) {
    const error = await attempt().then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(error?.message).toMatch(/^Couldn't .+ \([A-Z_]+\)$/);
    expect(error?.message).not.toContain("invalid");
  }
  expect(await readdir(folder)).toEqual([`${encodeURIComponent(A)}.json`]);
});

test("a damaged saved sign-in is not taken for a missing one, and unreadable files name no account", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ks-signins-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = fileSignIns(() => dir);
  const folder = join(dir, "antigravity-sign-ins");
  expect(await files.read(A)).toBeNull();
  await files.write(A, "value");
  expect(await files.read(A)).toBe("value");
  const [file] = await readdir(folder);
  await writeFile(join(folder, file!), "{ damaged");
  expect(await files.read(A)).toBe("");
  if (process.getuid?.() !== 0) {
    await chmod(join(folder, file!), 0);
    const error = await files.read(A).catch((cause: unknown) => cause);
    expect(String(error)).toBe("Error: Couldn't read a saved sign-in (EACCES)");
  }
});
