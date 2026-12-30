import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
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
  const kvStore = new Map<string, unknown>();
  const kv = {
    get: async <T>(k: string) => kvStore.get(k) as T | undefined,
    set: async (k: string, v: unknown) => {
      kvStore.set(k, structuredClone(v));
    },
  };
  return {
    deps: { keyring, saved, kv },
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

const A = "a@gmail.com";
const U = "ultra@gmail.com";
const ULTRA = "Google AI Ultra";
const list = (...entries: Array<[string, string | null]>) =>
  entries.map(([email, plan]) => ({ email, plan }));

test("sign-in payloads give their email and plan, never from bad input", () => {
  expect(signInInfo(signIn("A@Gmail.com"))).toEqual({ email: A, plan: null });
  expect(signInInfo(signIn(U, 1, ULTRA))).toEqual({ email: U, plan: ULTRA });
  expect(signInInfo(`go-keyring-base64:${Buffer.from(signIn(A)).toString("base64")}`)?.email).toBe(
    A,
  );
  expect(signInInfo("not json")).toBeNull();
  expect(signInInfo(JSON.stringify({ id_token_email: "no-at-sign" }))).toBeNull();
});

test("the unified item is what agy uses; the older item counts only without it", async () => {
  const both = fakes({ legacy: signIn(A), unified: signIn(U, 1, ULTRA) });
  expect(await createAntigravityAccounts(both.deps).reconcile()).toEqual({
    accounts: list([U, ULTRA]),
    active: U,
  });
  const old = fakes({ legacy: signIn(A) });
  expect(await createAntigravityAccounts(old.deps).reconcile()).toEqual({
    accounts: list([A, null]),
    active: A,
  });
  expect(await createAntigravityAccounts(fakes().deps).reconcile()).toEqual({
    accounts: [],
    active: null,
  });
});

test("switching writes only the unified item, keeping the outgoing sign-in first", async () => {
  const f = fakes({ legacy: signIn(A) });
  const store = createAntigravityAccounts(f.deps);
  await store.reconcile();
  expect(await store.signIn(async () => f.setUnified(signIn(U, 1, ULTRA)))).toEqual({
    accounts: list([A, null], [U, ULTRA]),
    active: U,
  });

  // agy refreshed the Ultra token before the switch.
  f.setUnified(signIn(U, 2, ULTRA));
  expect(await store.use(A)).toEqual({ accounts: list([A, null], [U, ULTRA]), active: A });
  expect(f.agyEmail()).toBe(A);
  expect(f.savedStore.get(U)).toBe(signIn(U, 2, ULTRA));

  await store.use(U);
  expect(f.unified()).toBe(signIn(U, 2, ULTRA));
  expect(f.legacy()).toBe(signIn(A));
  expect(f.writes.every((write) => write === UNIFIED)).toBe(true);
});

test("a stale session's write-back is kept for its account and the selected one is restored", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  // An Ultra session from before the switch refreshes and writes back.
  f.setUnified(signIn(U, 2, ULTRA));
  expect((await store.reconcile()).active).toBe(A);
  expect(f.agyEmail()).toBe(A);
  expect(f.savedStore.get(U)).toBe(signIn(U, 2, ULTRA));
});

test("a keyring that drops secrets never loses an account", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  // The keyring loses agy's item: agy is signed out, both accounts stay saved.
  f.setUnified("");
  expect(await store.reconcile()).toEqual({ accounts: list([U, ULTRA], [A, null]), active: null });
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

test("unknown accounts fail; only inactive ones can be removed; unsaved ones drop out", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  await expect(store.use("c@gmail.com")).rejects.toThrow("not a saved account");
  await expect(store.remove(A)).rejects.toThrow("Switch to another account");
  expect(await store.remove(U)).toEqual({ accounts: list([A, null]), active: A });

  f.savedStore.set(U, signIn(U, 1, ULTRA));
  await store.signIn(async () => f.setUnified(signIn(U, 1, ULTRA)));
  f.savedStore.delete(A);
  expect(await store.reconcile()).toEqual({ accounts: list([U, ULTRA]), active: U });
});

test("an unchanged state writes nothing", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.reconcile();
  await store.reconcile();
  await store.use(U);
  expect(f.writes).toEqual([]);
});

test("saved sign-ins are 0600 files that read back what was written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ks-signins-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = fileSignIns(() => dir);
  await files.write(U, signIn(U, 1, ULTRA));
  expect(await files.read(U)).toBe(signIn(U, 1, ULTRA));
  const mode = (await stat(join(dir, "antigravity-sign-ins", `${encodeURIComponent(U)}.json`)))
    .mode;
  expect(mode & 0o777).toBe(0o600);
  expect(await files.read(A)).toBeNull();
  await files.remove(U);
  expect(await files.read(U)).toBeNull();
});
