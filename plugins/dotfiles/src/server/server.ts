import { defineCli, defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { cat } from "./command/cat.ts";
import { check } from "./command/check.ts";
import { list } from "./command/list.ts";
import { render } from "./command/render.ts";
import { status } from "./command/status.ts";
import { sync } from "./command/sync.ts";
import { hosts, hostsContract } from "./rpc/hosts.ts";
import { overview, overviewContract } from "./rpc/overview.ts";
import { publish, publishContract } from "./rpc/publish.ts";
import { readFile, readFileContract } from "./rpc/read-file.ts";
import { removeSkill, removeSkillContract } from "./rpc/remove-skill.ts";
import { runTask, runTaskContract } from "./rpc/run-task.ts";
import { saveFile, saveFileContract } from "./rpc/save-file.ts";
import { selectHost, selectHostContract } from "./rpc/select-host.ts";
import { createDotfilesGit, type GitContext } from "./git.ts";

export const contract = defineRpcContract({
  hosts: hostsContract,
  overview: overviewContract,
  publish: publishContract,
  readFile: readFileContract,
  removeSkill: removeSkillContract,
  runTask: runTaskContract,
  saveFile: saveFileContract,
  selectHost: selectHostContract,
});

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const ctx: GitContext = Object.freeze({ bb, git: createDotfilesGit(bb) });
  bb.rpc.register(contract, {
    hosts: () => hosts(ctx),
    overview: (input) => overview(ctx, input),
    publish: (input) => publish(ctx, input),
    readFile: (input) => readFile(ctx, input),
    removeSkill: (input) => removeSkill(ctx, input),
    runTask: (input) => runTask(ctx, input),
    saveFile: (input) => saveFile(ctx, input),
    selectHost: (input) => selectHost(ctx, input),
  });
  const commands = { cat, check, list, render, status, sync };
  bb.cli.register(
    defineCli({
      name: "dotfiles",
      summary: "CLI for the dotfiles plugin",
      commands: Object.fromEntries(
        Object.entries(commands).map(([name, command]) => [name, command(ctx)]),
      ),
    }),
  );
}
