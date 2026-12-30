import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { AntigravityAccounts, AccountsView } from "../lib/antigravity-accounts.ts";
import type { LoginRunner } from "../lib/antigravity-login.ts";
import {
  ANTIGRAVITY_ADC_ENV,
  antigravityBillingInputSchema,
  antigravityBillingOutputSchema,
  cancelAntigravityLoginInputSchema,
  finishAntigravityLoginInputSchema,
  removeAntigravityAccountInputSchema,
  setAntigravityBillingInputSchema,
  startAntigravityLoginInputSchema,
  startAntigravityLoginOutputSchema,
  type AntigravityBilling,
  type AntigravityBillingMode,
} from "../../shared/antigravity-billing.ts";

export const antigravityBillingContract = {
  experimental_description:
    "Read whether Antigravity bills the Google AI plan (and as which saved Google account) or the gcloud ADC Google Cloud project.",
  input: antigravityBillingInputSchema,
  output: antigravityBillingOutputSchema,
};

export const setAntigravityBillingContract = {
  experimental_description:
    "Switch new Antigravity sessions to a saved Google account on the Google AI plan, or to the gcloud ADC Google Cloud project.",
  input: setAntigravityBillingInputSchema,
  output: antigravityBillingOutputSchema,
};

export const startAntigravityLoginContract = {
  experimental_description:
    "Start adding a Google account for Antigravity: returns Google's sign-in link. Finish with the code it shows.",
  input: startAntigravityLoginInputSchema,
  output: startAntigravityLoginOutputSchema,
};

export const finishAntigravityLoginContract = {
  experimental_description:
    "Finish adding a Google account with the authorization code; the account becomes the one new Antigravity sessions use.",
  input: finishAntigravityLoginInputSchema,
  output: antigravityBillingOutputSchema,
};

export const cancelAntigravityLoginContract = {
  experimental_description: "Stop a pending Antigravity sign-in.",
  input: cancelAntigravityLoginInputSchema,
  output: z.strictObject({}),
};

export const removeAntigravityAccountContract = {
  experimental_description: "Forget a saved Antigravity Google account other than the active one.",
  input: removeAntigravityAccountInputSchema,
  output: antigravityBillingOutputSchema,
};

const NOTE = "Kitchen Sink: Antigravity bills the gcloud ADC quota project";

/** gcloud's ADC file: `$CLOUDSDK_CONFIG` or `~/.config/gcloud` on macOS and Linux. */
export function defaultAdcPath(env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env["CLOUDSDK_CONFIG"] || join(homedir(), ".config", "gcloud");
  return join(configDir, "application_default_credentials.json");
}

/** The ADC quota project, or null when the file is missing, unreadable, or names none. */
export async function readQuotaProject(path: string): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return null;
    const project = (parsed as Record<string, unknown>)["quota_project_id"];
    return typeof project === "string" && project.length > 0 && project.length <= 200
      ? project
      : null;
  } catch {
    return null;
  }
}

function modeOf(variables: ReadonlyArray<{ name: string }>): AntigravityBillingMode {
  return variables.some((variable) => variable.name === ANTIGRAVITY_ADC_ENV) ? "cloud" : "plan";
}

export type AntigravityBillingDeps = {
  bb: Pick<BbPluginApi, "sdk">;
  adcPath?: string;
  /** Null where the host keyring can't be reached. */
  accounts: AntigravityAccounts | null;
  login: LoginRunner | null;
};

/** The Antigravity menu's RPC handlers. */
export function createAntigravityBilling(deps: AntigravityBillingDeps) {
  const { bb, accounts, login } = deps;
  const adcPath = deps.adcPath ?? defaultAdcPath();
  const system = bb.sdk.system;

  function view(
    mode: AntigravityBillingMode,
    quotaProject: string | null,
    saved: AccountsView | null,
  ): AntigravityBilling {
    return {
      mode,
      quotaProject,
      accounts: saved
        ? { supported: true, list: saved.accounts, active: saved.active }
        : { supported: false, list: [], active: null },
    };
  }

  /** Set or remove the variable; bb hands machine variables to every agent it launches next. */
  async function setMode(mode: AntigravityBillingMode): Promise<void> {
    const current = await system.machineEnvironment();
    if (mode === modeOf(current.variables)) return;
    if (mode === "cloud") {
      await system.setMachineEnvironmentVariable({
        name: ANTIGRAVITY_ADC_ENV,
        value: "1",
        note: NOTE,
      });
    } else {
      await system.deleteMachineEnvironmentVariable({ name: ANTIGRAVITY_ADC_ENV });
    }
  }

  async function read(saved?: AccountsView): Promise<AntigravityBilling> {
    const [environment, quotaProject, current] = await Promise.all([
      system.machineEnvironment(),
      readQuotaProject(adcPath),
      saved ?? accounts?.reconcile() ?? null,
    ]);
    return view(modeOf(environment.variables), quotaProject, current);
  }

  function requireAccounts(): { accounts: AntigravityAccounts; login: LoginRunner } {
    if (!accounts || !login) {
      throw new Error("Saved Google accounts need the Linux keyring on the bb server's machine");
    }
    return { accounts, login };
  }

  return {
    antigravityBilling: () => read(),

    /** Pick the account first, so a failed switch leaves billing as it was. */
    async setAntigravityBilling(input: z.output<typeof setAntigravityBillingInputSchema>) {
      const saved =
        input.mode === "plan" && input.account !== undefined
          ? await requireAccounts().accounts.use(input.account.toLowerCase())
          : undefined;
      await setMode(input.mode);
      return read(saved);
    },

    startAntigravityLogin: () => requireAccounts().login.start(),

    async finishAntigravityLogin(input: z.output<typeof finishAntigravityLoginInputSchema>) {
      const { accounts: store, login: runner } = requireAccounts();
      const saved = await store.signIn(() => runner.finish(input.loginId, input.code));
      await setMode("plan");
      return read(saved);
    },

    cancelAntigravityLogin(input: z.output<typeof cancelAntigravityLoginInputSchema>) {
      login?.cancel(input.loginId);
      return {};
    },

    async removeAntigravityAccount(input: z.output<typeof removeAntigravityAccountInputSchema>) {
      return read(await requireAccounts().accounts.remove(input.email.toLowerCase()));
    },
  };
}
