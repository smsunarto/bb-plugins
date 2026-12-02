/**
 * The host's workspace read hands a Retry's `fresh` name to the shared read,
 * so a Retry asks the checkout again instead of joining a read that hangs.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { runGit } from "./cli.ts";
import hostEntry from "./host.ts";
import { providers } from "./providers.ts";

const signal = new AbortController().signal;
let repository = "";

beforeAll(async () => {
  repository = await mkdtemp(join(tmpdir(), "source-control-fresh-"));
  await runGit(repository, ["init", "--quiet", "--initial-branch=main", "."], signal);
  await runGit(repository, ["config", "user.email", "test@example.com"], signal);
  await runGit(repository, ["config", "user.name", "Test Person"], signal);
  await runGit(repository, ["config", "commit.gpgsign", "false"], signal);
  await writeFile(join(repository, "file.txt"), "one\n");
  await runGit(repository, ["add", "file.txt"], signal);
  await runGit(repository, ["commit", "--quiet", "-m", "one"], signal);
});

afterAll(async () => {
  await rm(repository, { recursive: true, force: true });
});

test("a workspace read naming `fresh` starts its own provider read beside one that hangs", async () => {
  const host = experimental_createHostEntryHarness(hostEntry);
  const read = providers.git.read;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The first provider read hangs until released; every later one answers at once.
  const spy = vi
    .spyOn(providers.git, "read")
    .mockImplementationOnce(async (checkout, shared) => {
      await held;
      return read(checkout, shared);
    })
    .mockImplementation(read);
  try {
    const hung = host.experimental_call("workspace", { path: repository, readAs: "git" });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const retry = await host.experimental_call("workspace", {
      path: repository,
      readAs: "git",
      fresh: "retry-1",
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(retry).toMatchObject({ ok: true, value: { state: "workspace" } });
    release();
    expect(await hung).toMatchObject({ ok: true, value: { state: "workspace" } });
  } finally {
    release();
    spy.mockRestore();
    await host.experimental_dispose();
  }
});
