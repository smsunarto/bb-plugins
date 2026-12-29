import { homedir } from "node:os";
import { join } from "node:path";
import {
  BRIDGE_JSON_RPC_ERRORS as errors,
  experimental_buildProviderCliEnv as environment,
  experimental_commandOutput as commandOutput,
  experimental_compareVersions as compareVersions,
  experimental_formatCommand as formatCommand,
  experimental_installationVerification as verification,
  experimental_readCliVersion as readVersion,
  experimental_resolveExecutablePath as resolveExecutable,
  type ProviderInstallationStatus,
  type ProviderInstallationRunParams,
  type ProviderInstallationRunResult,
  type ProviderHealthResult,
  type ProviderMaintenanceParams,
  type BridgeExecutionOptions,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  effortLabels,
  minimumVersion,
  parseModels,
  signIn,
  type Preferences,
} from "../shared/models.ts";
import { poolTicketEnv, poolUrlEnv } from "../shared/pool.ts";

export type EnvVars = Record<string, string> | undefined;

// bb's key for calls from its own machine. Only the bridge may hold it: the
// CLI's environment reaches every command the model runs.
export const localAccessEnv = "BB_LOCAL_ACCESS_TOKEN";
export interface LocalAccess {
  token?: string;
  serverUrl?: string;
}

export async function resolveCli(vars: EnvVars) {
  const env = environment(vars);
  delete env[poolUrlEnv];
  delete env[poolTicketEnv];
  const access: LocalAccess = { token: env[localAccessEnv], serverUrl: env.BB_SERVER_URL };
  delete env[localAccessEnv];
  const override = env.BB_NANOCODE_EXECUTABLE?.trim();
  const home = env.HOME || homedir();
  const command = override
    ? await resolveExecutable(override, env)
    : ((await resolveExecutable("nanocode", env)) ??
      (await resolveExecutable(join(home, ".nanocode/bin/nanocode"), env)) ??
      (await resolveExecutable(join(home, ".cargo/bin/nanocode"), env)));
  return { command, env, home, override, access };
}

// A bridge may be opened directly, without a preceding settings probe.
export async function executable(vars: EnvVars) {
  const { command, env } = await resolveCli(vars);
  if (!command)
    throw Object.assign(new Error("Install Nanocode 1.0 on this machine."), {
      code: errors.MISSING_EXECUTABLE,
    });
  const version = await readVersion(command, env);
  if (!version) throw new Error("Could not read the Nanocode version. Check nanocode --version.");
  if (compareVersions(version, minimumVersion) < 0)
    throw new Error(`Nanocode ${version} lacks the 1.0 event stream. Install 1.0 or later.`);
  return { command, env };
}

// The unversioned installer still serves 0.7 on some hosts. Build the exact
// 1.0.0 tag if Cargo is present. Never replace an externally managed CLI.
async function inspect(
  { envVars }: Pick<ProviderMaintenanceParams, "envVars">,
  checkUpdates: boolean,
) {
  const { command, env, home, override } = await resolveCli(envVars);
  const currentVersion = command && (await readVersion(command, env));
  const unsupported = !!currentVersion && compareVersions(currentVersion, minimumVersion) < 0;
  const cargo =
    checkUpdates && !command && !override && ["darwin", "linux"].includes(process.platform)
      ? await resolveExecutable("cargo", env)
      : null;
  const args = [
    "install",
    "--locked",
    "--git",
    "https://github.com/nanocodexyz/nanocode",
    "--rev",
    "861875010af41e2a7c92ffddaa5c763fac154547",
    "--root",
    join(home, ".nanocode"),
    "nanocode-cli",
    "nanocode-python-cli",
  ];
  if (process.platform === "darwin") args.push("nanocode-cua-driver");
  const plan = cargo ? { command: cargo, args, displayCommand: formatCommand(cargo, args) } : null;
  const status: ProviderInstallationStatus = {
    installed: !!command,
    executableName: "nanocode",
    executablePath: command,
    installSource: command ? "external" : "notInstalled",
    currentVersion,
    latestVersion: null,
    minimumSupportedVersion: minimumVersion,
    versionUnsupported: unsupported,
    needsUpdate: unsupported,
    npmGlobalPackageVersion: null,
    npmPackageName: null,
    installAction: plan && { command: plan.displayCommand, kind: "install", label: "Install" },
  };
  return { status, plan };
}

export async function installation(params: ProviderMaintenanceParams & { checkUpdates: boolean }) {
  return (await inspect(params, params.checkUpdates)).status;
}

export async function install(
  params: ProviderInstallationRunParams,
): Promise<ProviderInstallationRunResult> {
  const { status, plan } = await inspect(params, true);
  if (plan && params.action === "install") {
    return { available: true, command: plan, verification: verification(status, "install") };
  }
  return {
    available: false,
    message:
      "Install Nanocode 1.0 or later on the checkout machine. Existing installations are managed externally.",
  };
}

export async function health(params: ProviderMaintenanceParams): Promise<ProviderHealthResult> {
  const { status } = await inspect(params, true);
  const state = !status.installed
    ? "not_installed"
    : status.versionUnsupported
      ? "unsupported_version"
      : status.currentVersion
        ? "ready"
        : "unknown";
  const messages = {
    not_installed: "Install Nanocode 1.0 on the checkout machine.",
    unsupported_version: `Nanocode ${status.currentVersion} lacks the 1.0 event stream. Install 1.0 or later.`,
    unknown: "Could not read the Nanocode version. Check nanocode --version on this machine.",
    ready: "Nanocode checks sign-in for the selected model when the turn starts.",
  };
  return {
    supported: true,
    health: {
      status: state,
      statusMessage: messages[state],
      accountEmail: null,
      planLabel: null,
      installedVersion: status.currentVersion,
      minimumSupportedVersion: minimumVersion,
      canInstall: !!status.installAction,
      canUpdate: false,
      loginCommand: "nanocode",
    },
  };
}

export async function listModels(command: string, env: NodeJS.ProcessEnv) {
  const read = (subcommand: string) =>
    commandOutput(command, ["--telemetry", "off", "--no-tempo-tools", subcommand], env);
  const [catalog, defaults] = await Promise.all([read("models"), read("default")]);
  const models = parseModels(catalog ?? "", defaults ?? "");
  if (models.length === 0)
    throw new Error("No models returned. Check nanocode models on this machine.");
  return { models, selectedOnlyModels: [] };
}

export function execArgs(
  home: string,
  options: BridgeExecutionOptions,
  prefs: Preferences,
  sessionId?: string,
) {
  const args = ["exec", "--json", "--telemetry", "off", "--no-tempo-tools", "--home", home];
  if (sessionId) args.push("--resume", sessionId);
  if (options.model) args.push("--model", options.model);
  if (options.reasoningLevel && effortLabels.has(options.reasoningLevel))
    args.push("--thinking", options.reasoningLevel);
  if (options.serviceTier)
    args.push("--tier", options.serviceTier === "default" ? "standard" : options.serviceTier);
  args.push(prefs.delegation === "solo" ? "--no-subagents" : "--subagents");
  if (options.model?.startsWith("gpt-")) args.push("--codex-orchestration", prefs.orchestration);
  return args;
}

export function failure(message: string, pooled = false) {
  if (pooled && /\b424\b/.test(message) && message.includes("Account Pooler")) {
    return {
      message:
        "Account Pooler can’t serve this model. Run bb nanocode pool to check the routes and bb pool status to check accounts.",
    };
  }
  if (
    /\b401\b|\/login\b|not (?:authenticated|logged in|signed in)|login required|missing (?:credentials|api key)|failed to resolve .+ authorization/i.test(
      message,
    )
  ) {
    if (pooled)
      return {
        message:
          "BB’s Account Pooler could not authenticate this request. Check bb pool status and retry.",
      };
    return { kind: "authRequired" as const, message: signIn };
  }
  if (/\b429\b|rate.?limit/i.test(message)) {
    return {
      kind: "rateLimited" as const,
      message: "Nanocode reached this model's rate limit. Retry later or choose another model.",
    };
  }
  return {
    message: message
      .replace(/(bearer\s+|(?:key|token|password)[=:]\s*)[^\s&,]+/gi, "$1[redacted]")
      .slice(0, 1200),
  };
}
