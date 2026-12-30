import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { registerLegacyUnityClaims } from "./lib/legacy-unity-claims.ts";
import type { KitchenSinkContext } from "./lib/context.ts";

import { migrateStorage } from "./lib/storage-migrations.ts";
import { registerCompletionSound } from "./lib/completion-sound.ts";
import { registerWorkspaceSignals } from "./lib/workspace-signals.ts";
import { registerRpivTodos } from "./lib/rpiv-todos.ts";
import { registerWorktreeLifecycle } from "./lib/worktree-lifecycle.ts";
import { createDevServersHostClient } from "./lib/dev-servers.ts";
import { projectScripts, projectScriptsContract } from "./rpc/project-scripts.ts";
import { saveProjectScript, saveProjectScriptContract } from "./rpc/save-project-script.ts";
import { registerSideChats } from "./rpc/side-chats.ts";
import {
  stopDevServer,
  stopDevServerContract,
  threadDevServers,
  threadDevServersContract,
} from "./rpc/dev-servers.ts";
import { recordScriptTerminalContract } from "./rpc/worktree-lifecycle.ts";
import {
  antigravityBillingContract,
  billsGoogleCloud,
  cancelAntigravityLoginContract,
  createAntigravityBilling,
  type AntigravityBillingDeps,
  defaultAdcPath,
  finishAntigravityLoginContract,
  readQuotaProject,
  removeAntigravityAccountContract,
  setAntigravityAccountOrderContract,
  setAntigravityAutoSwitchContract,
  setAntigravityBillingContract,
  startAntigravityLoginContract,
} from "./rpc/antigravity-billing.ts";
import { createAntigravityAccounts } from "./lib/antigravity-accounts.ts";
import { createAntigravityAutoSwitch } from "./lib/antigravity-auto-switch.ts";
import { createLoginRunner } from "./lib/antigravity-login.ts";
import {
  antigravityThreads,
  connectAntigravityThreads,
  primaryHost,
} from "./lib/antigravity-threads.ts";
import { readAgyUsage } from "./lib/antigravity-usage.ts";
import { secretServiceKeyring } from "./lib/keyring.ts";
import { fileSignIns } from "./lib/saved-sign-ins.ts";
import { createGoogleCloudClient } from "./lib/google-cloud.ts";
import { createGoogleCloudSpend, googleCloudSpendContract } from "./rpc/google-cloud-spend.ts";
import { GOOGLE_CLOUD_BILLING_TABLE_SETTING } from "../shared/google-cloud-spend.ts";

export const contract = defineRpcContract({
  projectScripts: projectScriptsContract,
  saveProjectScript: saveProjectScriptContract,
  recordScriptTerminal: recordScriptTerminalContract,
  threadDevServers: threadDevServersContract,
  stopDevServer: stopDevServerContract,
  antigravityBilling: antigravityBillingContract,
  setAntigravityBilling: setAntigravityBillingContract,
  setAntigravityAutoSwitch: setAntigravityAutoSwitchContract,
  setAntigravityAccountOrder: setAntigravityAccountOrderContract,
  startAntigravityLogin: startAntigravityLoginContract,
  finishAntigravityLogin: finishAntigravityLoginContract,
  cancelAntigravityLogin: cancelAntigravityLoginContract,
  removeAntigravityAccount: removeAntigravityAccountContract,
  googleCloudSpend: googleCloudSpendContract,
});

export default async function plugin(bb: BbPluginApi): Promise<void> {
  migrateStorage(bb);
  const ctx: KitchenSinkContext = Object.freeze({ bb });
  const devServersHost = createDevServersHostClient(bb);
  const settings = bb.settings.define({
    [GOOGLE_CLOUD_BILLING_TABLE_SETTING]: {
      type: "string",
      label: "Google Cloud billing export table",
      description:
        "BigQuery table of the Cloud Billing export, as project.dataset.table. The Antigravity billing menu shows the gcloud ADC quota project's spend from it.",
    },
  });
  const adcPath = defaultAdcPath();
  const googleCloudSpend = createGoogleCloudSpend({
    client: createGoogleCloudClient({ adcPath }),
    billingTable: async () => (await settings.get())[GOOGLE_CLOUD_BILLING_TABLE_SETTING],
    quotaProject: () => readQuotaProject(adcPath),
  });
  const antigravity = createAntigravityBilling({ bb, adcPath, switcher: antigravitySwitcher(bb) });
  const lifecycle = registerWorktreeLifecycle(bb);
  bb.rpc.register(
    contract,
    {
      projectScripts: (input) => projectScripts(ctx, input),
      saveProjectScript: (input) => saveProjectScript(ctx, input),
      recordScriptTerminal: lifecycle.recordScriptTerminal,
      threadDevServers: (input) => threadDevServers(ctx, input, devServersHost),
      stopDevServer: (input) => stopDevServer(ctx, input, devServersHost),
      antigravityBilling: () => antigravity.antigravityBilling(),
      setAntigravityBilling: (input, context) => antigravity.setAntigravityBilling(input, context),
      setAntigravityAutoSwitch: (input) => antigravity.setAntigravityAutoSwitch(input),
      setAntigravityAccountOrder: (input) => antigravity.setAntigravityAccountOrder(input),
      startAntigravityLogin: () => antigravity.startAntigravityLogin(),
      finishAntigravityLogin: (input, context) =>
        antigravity.finishAntigravityLogin(input, context),
      cancelAntigravityLogin: (input) => antigravity.cancelAntigravityLogin(input),
      removeAntigravityAccount: (input, context) =>
        antigravity.removeAntigravityAccount(input, context),
      googleCloudSpend,
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Project scripts, lifecycle hooks, dev servers for threads, and the Antigravity account and billing switch with Google Cloud spend.",
    },
  );

  registerLegacyUnityClaims(bb);
  registerRpivTodos(bb);
  registerWorkspaceSignals(bb);
  registerCompletionSound(bb);
  registerSideChats(bb);
}

/** Saved Google accounts and automatic switching, where this machine's keyring can be reached. */
function antigravitySwitcher(bb: BbPluginApi): AntigravityBillingDeps["switcher"] {
  const keyring = secretServiceKeyring();
  if (keyring === null) return null;
  const { kv } = bb.storage;
  const cloud = () => billsGoogleCloud(bb);
  const thisHost = primaryHost(bb);
  const login = createLoginRunner();
  const auto = createAntigravityAutoSwitch({
    accounts: createAntigravityAccounts({
      keyring,
      saved: fileSignIns(() => bb.storage.experimental_directory()),
      kv,
      cloud,
    }),
    kv,
    readUsage: (signal) => readAgyUsage({ signal }),
    cloud,
    threads: antigravityThreads(bb, thisHost),
    now: Date.now,
    warn: (message) => bb.log.warn(message),
  });
  connectAntigravityThreads(bb, auto, thisHost);
  const timer = setInterval(() => void auto.tick(), 60_000);
  timer.unref?.();
  bb.onDispose(() => {
    clearInterval(timer);
    login.dispose();
    auto.dispose();
  });
  return { auto, login };
}
