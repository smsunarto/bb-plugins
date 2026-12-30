/** A checkout GitButler left on its own branch answers with that branch, and nothing of it is read. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { hostWorkspaceSchema } from "../contract/host.ts";
import { runGit } from "./cli.ts";
import hostEntry from "./host.ts";
import * as workspace from "./git-workspace.ts";

test("a leftover GitButler branch is answered without reading the workspace", async () => {
  const signal = new AbortController().signal;
  const path = await mkdtemp(join(tmpdir(), "source-control-leftover-"));
  onTestFinished(() => rm(path, { recursive: true, force: true }));
  const git = (...args: string[]) => runGit(path, args, signal);
  await git("init", "--quiet", "--initial-branch=main", ".");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test Person");
  await git("config", "commit.gpgsign", "false");
  await git("remote", "add", "origin", "https://github.com/acme/api.git");
  await writeFile(join(path, "file.txt"), "one\n");
  await git("add", "file.txt");
  await git("commit", "--quiet", "-m", "one");
  await git("checkout", "--quiet", "-b", "gitbutler/workspace");
  await writeFile(join(path, "file.txt"), "two\n");

  const host = experimental_createHostEntryHarness(hostEntry);
  onTestFinished(() => host.experimental_dispose());
  const read = vi.spyOn(workspace, "readGitWorkspace");
  onTestFinished(() => read.mockRestore());

  const answer = (await host.experimental_call("workspace", { path })) as {
    ok: true;
    value: unknown;
  };
  expect(read).not.toHaveBeenCalled();
  // The strict shape every released server parses.
  expect(hostWorkspaceSchema.parse(answer.value)).toMatchObject({
    state: "workspace",
    value: {
      checkedOut: "gitbutler/workspace",
      github: { repo: { owner: "acme", name: "api" } },
      uncommitted: [],
      moreUncommitted: 0,
      stacks: [],
    },
  });

  // Moved back to a branch, it is read in full again.
  await git("checkout", "--quiet", "main");
  expect(await host.experimental_call("workspace", { path, fresh: "back" })).toMatchObject({
    ok: true,
    value: { value: { checkedOut: "main", uncommitted: [{ path: "file.txt" }] } },
  });
  expect(read).toHaveBeenCalledTimes(1);
});
