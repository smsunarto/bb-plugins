import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import type { AntigravityAutoSwitch } from "../lib/antigravity-auto-switch.ts";
import type { LoginRunner } from "../lib/antigravity-login.ts";
import {
  ANTIGRAVITY_ADC_ENV,
  antigravityBillingInputSchema,
  antigravityBillingOutputSchema,
  cancelAntigravityLoginInputSchema,
  finishAntigravityLoginInputSchema,
  removeAntigravityAccountInputSchema,
  setAntigravityAccountOrderInputSchema,
  setAntigravityAutoSwitchInputSchema,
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
    "Switch Antigravity to a saved Google account on the Google AI plan, or to the gcloud ADC Google Cloud project. Google Cloud costs money: turn it on only when the user asks for it. Other plugins can't turn it on or off.",
  input: setAntigravityBillingInputSchema,
  output: antigravityBillingOutputSchema,
};

export const setAntigravityAutoSwitchContract = {
  experimental_description:
    "Turn on or off moving Antigravity to the next saved Google account when one runs out. It never turns on Google Cloud.",
  input: setAntigravityAutoSwitchInputSchema,
  output: antigravityBillingOutputSchema,
};

export const setAntigravityAccountOrderContract = {
  experimental_description:
    "Set the order Antigravity uses its saved Google accounts in: every saved account once, first choice first.",
  input: setAntigravityAccountOrderInputSchema,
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
  experimental_description: "Stop a pending Antigravity sign-in, or every one.",
  input: cancelAntigravityLoginInputSchema,
  output: z.strictObject({}),
};

export const removeAntigravityAccountContract = {
  experimental_description:
    "Forget a saved Antigravity Google account other than the active one. Other plugins can't.",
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
  /** Every change of account goes through `auto`. Null where the host keyring can't be reached. */
  switcher: { auto: AntigravityAutoSwitch; login: LoginRunner } | null;
};

/**
 * Whether machines are set to bill Google Cloud. bb takes about half a second
 * to say, since it asks `gh` for a token too.
 */
export async function billsGoogleCloud(bb: Pick<BbPluginApi, "sdk">): Promise<boolean> {
  return modeOf((await bb.sdk.system.machineEnvironment()).variables) === "cloud";
}

type Caller = Pick<ExperimentalPluginRpcHandlerContext, "experimental_caller">;

/**
 * Google Cloud billing and removing an account are the user's to change. Their
 * click, `bb` and agents all come as "client"; bb tells only plugins apart.
 */
const isUser = ({ experimental_caller: caller }: Caller) => caller.kind === "client";
const usersOnly = () => new Error("Only the user can change this");

/** The Antigravity menu's RPC handlers. */
export function createAntigravityBilling(deps: AntigravityBillingDeps) {
  const { bb, switcher } = deps;
  const adcPath = deps.adcPath ?? defaultAdcPath();
  const system = bb.sdk.system;

  /** Set or remove the variable; bb hands machine variables to every agent it launches next. */
  async function setMode(mode: AntigravityBillingMode): Promise<void> {
    if (mode === ((await billsGoogleCloud(bb)) ? "cloud" : "plan")) return;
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

  async function read(): Promise<AntigravityBilling> {
    const [cloud, quotaProject, saved] = await Promise.all([
      billsGoogleCloud(bb),
      readQuotaProject(adcPath),
      switcher?.auto.view() ?? null,
    ]);
    const mode = cloud ? "cloud" : "plan";
    if (saved === null) {
      return {
        mode,
        quotaProject,
        accounts: { supported: false, list: [], active: null },
        autoSwitch: { enabled: false, lastSwitch: null, allOutUntil: null },
      };
    }
    const { accounts: states, ...autoSwitch } = saved.auto;
    return {
      mode,
      quotaProject,
      accounts: {
        supported: true,
        list: saved.accounts.map((account) => ({
          ...account,
          ...(states.get(account.email) ?? { outUntil: null, signInFailed: false }),
        })),
        active: saved.active,
      },
      autoSwitch,
    };
  }

  function requireSwitcher() {
    if (!switcher) {
      throw new Error("Saved Google accounts need the Linux keyring on the bb server's machine");
    }
    return switcher;
  }

  return {
    antigravityBilling: () => read(),

    /** Pick the account first, so a failed switch leaves billing as it was. */
    async setAntigravityBilling(
      input: z.output<typeof setAntigravityBillingInputSchema>,
      caller: Caller,
    ) {
      const user = isUser(caller);
      if (!user && (input.mode === "cloud" || (await billsGoogleCloud(bb)))) throw usersOnly();
      if (input.mode === "plan" && input.account !== undefined) {
        await requireSwitcher().auto.pick(input.account.toLowerCase());
      }
      // A plugin only picks an account, so Google Cloud stays as the user sets it meanwhile.
      if (user) await setMode(input.mode);
      return read();
    },

    async setAntigravityAutoSwitch(input: z.output<typeof setAntigravityAutoSwitchInputSchema>) {
      await requireSwitcher().auto.setEnabled(input.enabled);
      return read();
    },

    async setAntigravityAccountOrder(
      input: z.output<typeof setAntigravityAccountOrderInputSchema>,
    ) {
      await requireSwitcher().auto.reorder(input.emails.map((email) => email.toLowerCase()));
      return read();
    },

    startAntigravityLogin: () => requireSwitcher().login.start(),

    async finishAntigravityLogin(
      input: z.output<typeof finishAntigravityLoginInputSchema>,
      caller: Caller,
    ) {
      const { auto, login } = requireSwitcher();
      const user = isUser(caller);
      if (!user && (await billsGoogleCloud(bb))) throw usersOnly();
      await auto.signIn(() => login.finish(input.loginId, input.code));
      if (user) await setMode("plan");
      return read();
    },

    cancelAntigravityLogin(input: z.output<typeof cancelAntigravityLoginInputSchema>) {
      switcher?.login.cancel(input.loginId);
      return {};
    },

    async removeAntigravityAccount(
      input: z.output<typeof removeAntigravityAccountInputSchema>,
      caller: Caller,
    ) {
      if (!isUser(caller)) throw usersOnly();
      await requireSwitcher().auto.remove(input.email.toLowerCase());
      return read();
    },
  };
}
