import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "../shared/host-contract.ts";
import { createEphemeralSecretStore } from "./ephemeral.ts";
import { createSudoHandlers } from "./handlers.ts";
import { createSudoRunner } from "./sudo.ts";

const sudo = createSudoHandlers(createSudoRunner());
const ephemeral = createEphemeralSecretStore({
  startupRootDir: process.env.BB_PLUGIN_HOST_DATA_DIR || undefined,
});

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    sudoForget: ({ threadId }) => sudo.forget(threadId),
    sudoRun: (input, context) =>
      sudo.run(input, {
        signal: context.signal,
        retain: () => context.experimental_retainWorker(),
      }),
    storeEphemeralSecrets: (input, context) =>
      ephemeral.store(input, context.experimental_paths.dataDir),
  },
  dispose: () => {
    sudo.cache.clearAll();
    ephemeral.dispose();
  },
});
