import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { kitchenSinkHostContract } from "../shared/worktree-lifecycle-host.ts";
import { probeListeningDevServers, stopListeningDevServer } from "./dev-servers-probe.ts";

export default experimental_defineHostEntry({
  contract: kitchenSinkHostContract,
  handlers: {
    async probeDevServers({ paths }, { signal }) {
      const servers = await probeListeningDevServers(paths, signal);
      return { servers };
    },
    async stopDevServer({ paths, port, pid }, { signal }) {
      return stopListeningDevServer({ paths, port, pid }, signal);
    },
  },
});
