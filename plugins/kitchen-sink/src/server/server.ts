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
  cancelAntigravityLoginContract,
  createAntigravityBilling,
  defaultAdcPath,
  finishAntigravityLoginContract,
  readQuotaProject,
  removeAntigravityAccountContract,
  setAntigravityBillingContract,
  startAntigravityLoginContract,
} from "./rpc/antigravity-billing.ts";
import { createAntigravityAccounts } from "./lib/antigravity-accounts.ts";
import { createLoginRunner } from "./lib/antigravity-login.ts";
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
  const keyring = secretServiceKeyring();
  const accounts = keyring
    ? createAntigravityAccounts({
        keyring,
        saved: fileSignIns(() => bb.storage.experimental_directory()),
        kv: bb.storage.kv,
      })
    : null;
  const login = keyring ? createLoginRunner() : null;
  const antigravity = createAntigravityBilling({ bb, adcPath, accounts, login });
  if (accounts) {
    // A session that started as another account writes its refreshed token back about hourly.
    const timer = setInterval(() => {
      accounts.reconcile().catch((error: unknown) => {
        bb.log.warn(
          `Antigravity account check failed: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      });
    }, 60_000);
    timer.unref?.();
    bb.onDispose(() => {
      clearInterval(timer);
      login?.disposeAll();
    });
  }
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
      setAntigravityBilling: (input) => antigravity.setAntigravityBilling(input),
      startAntigravityLogin: () => antigravity.startAntigravityLogin(),
      finishAntigravityLogin: (input) => antigravity.finishAntigravityLogin(input),
      cancelAntigravityLogin: (input) => antigravity.cancelAntigravityLogin(input),
      removeAntigravityAccount: (input) => antigravity.removeAntigravityAccount(input),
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
