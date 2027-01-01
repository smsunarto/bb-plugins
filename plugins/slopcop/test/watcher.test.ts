import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { beforeAll, expect, it, vi } from "vite-plus/test";
import plugin from "../server";

// The watcher's startup and its polling pass, against a real `gh` process:
// each test points the ghPath setting at a shell script that prints what the
// real `gh` prints in that situation.
// Made in beforeAll, not at import, so a run that skips every test creates nothing.
let scripts = "";
beforeAll(() => {
  scripts = mkdtempSync(join(tmpdir(), "slopcop-gh-"));
});

const OFFLINE = `error connecting to api.github.com
check your internet connection or https://githubstatus.com`;
const NOT_A_COMMAND = `unknown command "slopcop-login" for "gh"`;

/** Writes a fake `gh`: `login` answers `api user`, `slopcop-login` the bot lookup, `other` the rest. */
function fakeGh(name: string, script: { login: string; slopcopLogin?: string; other?: string }) {
  const path = join(scripts, name);
  writeFileSync(
    path,
    `#!/bin/sh
case "$1 $2" in
  "api user") ${script.login} ;;
  "slopcop-login ") ${script.slopcopLogin ?? `echo '${NOT_A_COMMAND}' >&2; exit 1`} ;;
  *) ${script.other ?? "exit 0"} ;;
esac
`,
    { mode: 0o755 },
  );
  return path;
}

function startWatcher(ghPath: string) {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop", settings: { ghPath } });
  return { bb, harness };
}

it("takes a bot wrapper's login when GitHub has no user for its token", async () => {
  const { bb, harness } = startWatcher(
    fakeGh("bot", {
      login: `echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1`,
      slopcopLogin: "echo 'slopcop[bot]'",
    }),
  );
  try {
    await plugin(bb);
    const service = harness.behavior.runService("watcher");
    await vi.waitFor(async () =>
      expect(await harness.behavior.callRpc("status", null)).toMatchObject({
        ghAvailable: true,
        ghLogin: "slopcop[bot]",
      }),
    );
    service.controller.abort();
    await service.done;
    expect(harness.inspection.needsConfigurationMessages).toEqual([]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("fails the watcher, so bb restarts it, when gh cannot reach GitHub", async () => {
  const { bb, harness } = startWatcher(
    fakeGh("offline", { login: `echo '${OFFLINE}' >&2; exit 1` }),
  );
  try {
    await plugin(bb);
    // A page open now must not read the missing account as signed out.
    expect(await harness.behavior.callRpc("status", null)).toMatchObject({ ghCheck: "pending" });
    await expect(harness.behavior.runService("watcher").done).rejects.toThrow(
      "error connecting to api.github.com",
    );
    expect(await harness.behavior.callRpc("status", null)).toMatchObject({
      ghLogin: null,
      ghCheck: "unreachable",
    });
    // bb restarts the failed service; the same outage is not told again.
    await expect(harness.behavior.runService("watcher").done).rejects.toThrow();
    expect(harness.inspection.realtimeSignals.map((sent) => sent.channel)).toEqual(["gh-checked"]);
    expect(harness.inspection.needsConfigurationMessages).toEqual([]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
