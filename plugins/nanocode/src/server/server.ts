import { instructionFiles } from "@bb-plugins/instructions";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { effortLabels, fallbackModels, installUrl, signIn, tiers } from "../shared/models.ts";
import { registerPool } from "./pool.ts";

export default function nanocode(bb: BbPluginApi) {
  registerPool(bb);
  const prompts = instructionFiles(import.meta.url);
  bb.agents.configure(({ provider }) =>
    provider.id === "nanocode"
      ? { instructions: prompts.read("context"), tools: [], skills: [] }
      : { tools: [], skills: [] },
  );
  bb.providers.register({
    id: "nanocode",
    displayName: "Nanocode",
    icon: "./assets/icon.svg",
    strings: { signInHint: signIn, expiredHint: signIn, installUrl },
    maintenance: { health: true, installation: true },
    capabilities: {
      // Headless Nanocode runs local commands without an approval callback.
      permissionModes: ["full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max", "ultra"],
      supportsServiceTier: true,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
    },
    composerActions: [],
    // The list above takes only bb's standard levels, which leave out Persistent.
    reasoningLevels: Array.from(effortLabels, ([id, label]) => ({ id, label })),
    serviceTiers: tiers,
    models: { scope: "host", fallback: fallbackModels },
    deriveProviderOptions: ({ settings }) => ({ accountPool: settings.accountPool === true }),
    experimental_nativeSkillRoots: {
      user: [".nanocode/skills", ".agents/skills"],
      project: [{ path: ".agents/skills", ancestors: true }],
    },
    env: { passthrough: ["BB_NANOCODE_EXECUTABLE"] },
  });
}
