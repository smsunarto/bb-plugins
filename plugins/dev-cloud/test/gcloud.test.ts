import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { Gcloud } from "../src/server/gcloud.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dev-cloud-"));
  vi.stubEnv("HOME", home);
});
afterEach(() => void vi.unstubAllEnvs());

/** A stand-in for gcloud in the place the plugin looks for it. */
async function install(script: string) {
  const bin = join(home, ".local/share/native-cli/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gcloud"), `#!/bin/sh\necho "$@" >> "$HOME/calls"\n${script}\n`, {
    mode: 0o755,
  });
}
const ask = (action: "describe" | "start" | "stop") =>
  Effect.runPromise(
    Gcloud.use((gcloud) => gcloud[action] as Effect.Effect<unknown, Error>).pipe(
      Effect.provide(Gcloud.layer),
      Effect.match({ onFailure: ({ message }) => message, onSuccess: (answer) => answer }),
    ),
  );

test("names the one machine in every command, and reads Google's answer", async () => {
  await install(
    `[ "$3" = describe ] && echo '{"status":"RUNNING","lastStartTimestamp":"2027-01-01T01:30:04.570-08:00"}' || echo Updated >&2`,
  );
  expect(await ask("describe")).toEqual({
    status: "RUNNING",
    startedAt: Date.parse("2027-01-01T09:30:04.570Z"),
  });
  await ask("start");
  await ask("stop");
  const vm = "scott-dev-cloud --project=argus-unity-agents --zone=us-west1-c --quiet";
  expect((await readFile(join(home, "calls"), "utf8")).trim().split("\n")).toEqual([
    `compute instances describe ${vm} --format=json(status,lastStartTimestamp)`,
    `compute instances start ${vm}`,
    `compute instances stop ${vm}`,
  ]);
});

test("says why in one line when something is wrong", async () => {
  expect(await ask("start")).toContain("gcloud isn’t installed");
  await install(
    `echo "Starting instance(s) scott-dev-cloud...failed." >&2
     echo "ERROR: (gcloud.compute.instances.start) Could not fetch resource:" >&2
     echo " - The zone does not have enough resources." >&2
     exit 1`,
  );
  expect(await ask("start")).toBe(
    "Could not fetch resource: - The zone does not have enough resources.",
  );
  // A start that isn't known could be a minute ago.
  for (const answer of [
    "nonsense",
    '{"status":"RUNNING"}',
    '{"status":"RUNNING","lastStartTimestamp":"soon"}',
  ]) {
    await install(`echo '${answer}'`);
    expect(await ask("describe")).toBe("Google Cloud’s answer can’t be read");
  }
  await install(`echo '{"status":"TERMINATED"}'`);
  expect(await ask("describe")).toEqual({ status: "TERMINATED", startedAt: null });
});
