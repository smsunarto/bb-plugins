import { cliCommand } from "@get-bb/plugin-sdk";

import { requireAllowedFile, type GitContext } from "../git.ts";
import { actedOn, commandCheckout } from "../lib/command-checkout.ts";

export function cat(ctx: GitContext) {
  return cliCommand({
    summary: "Print a tweakable file from this thread's machine",
    positionals: [{ name: "path", description: "repo-relative path", required: true }],
    async run({ positionals }, cli) {
      const { path } = positionals;
      const snapshot = await commandCheckout(ctx, cli, path);
      requireAllowedFile(snapshot, path);
      const file = await ctx.git.readFile(snapshot, path);
      return { exitCode: 0, stdout: file.content, stderr: actedOn(snapshot) };
    },
  });
}
