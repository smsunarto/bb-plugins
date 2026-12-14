// Test-instance entry only. Never imported by the production server. Exercise
// Captain's real transport, replacing only external data and thread lookups.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { selectTasksClient } from "../../captain/src/server/tasks-v2";
import { dataContract } from "../../linear-agent/src/server/data-contract";
import { contract, type Method } from "../shared/v2-contract";
import {
  fixtures,
  appUrl,
  sample,
  states,
  list,
  watch,
  ok,
  page,
  file,
  type Key,
} from "./fixtures";

async function probe(bb: BbPluginApi) {
  const client = selectTasksClient(bb as Parameters<typeof selectTasksClient>[0], "v2");
  const version = await client.version({});
  if (!version.ok || version.major !== 2) throw Error(JSON.stringify(version));
  await client.getStateMap(sample("getStateMap"));
  const passed: string[] = [];
  for (const m of Object.keys(contract) as Method[]) {
    const args =
      m === "listTeams"
        ? list
        : m === "watchChanges"
          ? watch
          : m === "updateTask"
            ? sample(m, { expectedStateId: states[1].id })
            : sample(m);
    const result = await client[m](args as never);
    if (!result.ok) throw Error(m + " " + JSON.stringify(result));
    passed.push(m);
  }
  return { exitCode: 0, stdout: JSON.stringify(passed) };
}

export function isolated(bb: BbPluginApi): BbPluginApi {
  const { replies, links } = fixtures();
  return {
    ...bb,
    server: { ...bb.server, experimental_appUrl: appUrl },
    cli: {
      ...bb.cli,
      register(spec) {
        return bb.cli.register({
          ...spec,
          run(argv, ctx) {
            return argv[0] === "conformance" ? probe(bb) : spec.run(argv, ctx);
          },
        });
      },
    },
    sdk: {
      ...bb.sdk,
      threads: {
        ...bb.sdk.threads,
        get: async ({ threadId }) => ({ id: threadId, projectId: "p", status: "idle" }) as never,
      },
      plugins: {
        ...bb.sdk.plugins,
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          if (pluginId !== "linear-agent") throw Error("No external services during conformance");
          const key = method as Key;
          const args = dataContract[key].input.parse(input);
          const reply = replies[key] ?? ok(page("teamIds" in args ? links : [file]));
          return outputSchema.parse(dataContract[key].output.parse(reply));
        },
      },
    },
  };
}
