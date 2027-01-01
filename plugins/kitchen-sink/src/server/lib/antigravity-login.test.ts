import { expect, test } from "vite-plus/test";
import { join } from "node:path";
import { expectEnded, fakeBinary, written } from "./antigravity-cli.fixture.ts";
import { createLoginRunner } from "./antigravity-login.ts";

const URL = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=";
const CHILD = "sleep 60 & echo $! > $DIR/child";

test("a sign-in that fails says so at once, without what agy printed", async () => {
  const missing = createLoginRunner({ binary: () => join("/nonexistent", "agy") });
  await expect(missing.start()).rejects.toThrow("agy login stopped");
  const early = await fakeBinary(`echo "secret-code for someone" >&2; exit 3`);
  await expect(createLoginRunner(early).start()).rejects.toThrow(/^agy login failed \(3\)$/);

  for (const [printed, message] of [
    ["oauth2: invalid_grant secret-code", "Google didn't accept that code"],
    ["Error: secret-code refused", "Antigravity didn't finish signing in"],
  ]) {
    const { binary } = await fakeBinary(`echo '${URL}a'; read code; echo "${printed}" >&2; exit 1`);
    const login = createLoginRunner({ binary });
    const { loginId } = await login.start();
    const error = await login.finish(loginId, "4/code").catch((reason: unknown) => reason);
    expect(String(error)).toContain(message!);
    expect(String(error)).not.toContain("secret-code");
  }

  // It is gone before the code arrives.
  const { binary } = await fakeBinary(`echo '${URL}a'; exec <&-; sleep 0.1; exit 1`);
  const login = createLoginRunner({ binary });
  const { loginId } = await login.start();
  await expect(login.finish(loginId, "x".repeat(100_000))).rejects.toThrow("didn't finish");
});

test("closing the menu or the plugin ends agy, also before it gave its link", async () => {
  const waits = `echo '${URL}a'; ${CHILD}; wait`;
  const silent = `${CHILD}; wait`;
  for (const [script, stop] of [
    [waits, "cancel"],
    [waits, "dispose"],
    [silent, "cancel"],
    [silent, "dispose"],
  ] as const) {
    const { dir, binary } = await fakeBinary(script);
    const login = createLoginRunner({ binary });
    const started = login.start().then(
      () => "started",
      () => "stopped",
    );
    await written(dir, "child");
    if (script === waits) expect(await started).toBe("started");
    login[stop]();
    await expectEnded(dir);
    if (script === silent) expect(await started).toBe("stopped");
    if (stop === "dispose") await expect(login.start()).rejects.toThrow("restarting");
  }
});
