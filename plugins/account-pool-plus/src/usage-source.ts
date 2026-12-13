import { type BbPluginApi } from "@get-bb/plugin-sdk";
import { accountPlan, type Account } from "./contracts.js";
import type { AccountStore, QuotaStore } from "./store.js";
import type { AccountPoolHub } from "./hub.js";
import {
  usageSourceRpcContract,
  usageListMethod,
  usageFetchMethod,
  type UsageMeasurement,
} from "./usage-contract.js";

export function usageWindowLabel(minutes: number | null, fallback: string): string {
  if (minutes === 300) return "Five-hour limit";
  if (minutes === 1_440) return "Daily limit";
  if (minutes === 10_080) return "Weekly limit";
  if (minutes === null) return fallback;
  return minutes % 1_440 === 0 ? `${minutes / 1_440} day limit` : `${minutes / 60} hour limit`;
}

function accountKey(account: Account): string | null {
  if (account.provider === "codex") {
    return account.codexAccountId ? `openai:chatgpt:${account.codexAccountId}` : null;
  }
  return account.accountUuid ? `anthropic:account:${account.accountUuid}` : null;
}

function usageProviderId(provider: Account["provider"]): string {
  return provider === "claude" ? "claude-code" : "codex";
}

function defaultProviderLabel(provider: Account["provider"]): string {
  return provider === "claude" ? "Claude Code" : "Codex";
}

export function registerUsageSource(
  bb: BbPluginApi,
  {
    hub,
    accounts,
    quotas,
    now,
  }: {
    hub: Pick<AccountPoolHub, "refreshUsage" | "usageCheckFailure">;
    accounts: Pick<AccountStore, "get" | "list">;
    quotas: Pick<QuotaStore, "get">;
    now: () => number;
  },
) {
  async function subscription(id: string): Promise<Account> {
    const account = await accounts.get(id);
    if (account?.kind !== "oauth") throw new Error("Usage resource no longer exists.");
    return account;
  }

  bb.rpc.register(
    usageSourceRpcContract,
    {
      async [usageListMethod]() {
        // Inventory needs the same priority order as status, without computing routes or quotas.
        const subscriptions = (await accounts.list())
          .filter((account) => account.kind === "oauth")
          .sort((left, right) => left.priority - right.priority);
        return {
          label: "Account Pooler+",
          resources: subscriptions.map((account) => ({
            id: account.id,
            accountKey: accountKey(account),
            providerId: usageProviderId(account.provider),
            label: account.email ?? account.label ?? defaultProviderLabel(account.provider),
            scope: { kind: "shared" as const },
          })),
        };
      },
      // oxlint-disable-next-line complexity/complexity -- projects provider-specific windows and collection errors into the usage contract
      async [usageFetchMethod]({ resourceId, refresh }): Promise<UsageMeasurement> {
        await subscription(resourceId);
        await hub.refreshUsage(resourceId, refresh);
        // A refresh can update plan metadata or race with removal. Recheck before reading quota.
        const account = await subscription(resourceId);
        const quota = quotas.get(resourceId);
        const windows: Extract<UsageMeasurement["usage"], { status: "ok" }>["windows"] = [];
        const add = (
          id: string,
          label: string,
          utilization: number | null,
          reset: number | null,
          model: string | null,
        ) => {
          if (utilization === null) return;
          windows.push({
            kind:
              label === "Five-hour limit"
                ? "five-hour"
                : label === "Daily limit"
                  ? "daily"
                  : label.startsWith("Weekly")
                    ? "weekly"
                    : "custom",
            id,
            label,
            usedPercent: Math.round(utilization * 100),
            resetsAt: reset === null ? null : new Date(reset).toISOString(),
            model,
            cost: null,
          });
        };
        for (const window of quota.limitWindows) {
          add(
            window.slot,
            usageWindowLabel(window.windowMinutes, window.slot),
            window.utilization,
            window.resetAt,
            null,
          );
        }
        for (const [family, window] of Object.entries(quota.familyWeekly)) {
          if (window !== null)
            add(
              `weekly:${family}`,
              `Weekly · ${family}`,
              window.utilization,
              window.resetAt,
              family,
            );
        }
        const plan = accountPlan(account);
        const accountFields = {
          plan: plan ? { id: plan.id, multiplier: null } : null,
          accountEmail: account.email,
          planLabel: plan?.label ?? null,
        };
        const currentTime = now();
        const hasCurrentWindow =
          quota.limitWindows.some(
            (window) =>
              window.utilization !== null &&
              (window.resetAt === null || window.resetAt > currentTime),
          ) ||
          Object.values(quota.familyWeekly).some(
            (window) =>
              window !== null &&
              window.utilization !== null &&
              (window.resetAt === null || window.resetAt > currentTime),
          );
        const checkFailure = hub.usageCheckFailure(account.id);
        const surfaceCheckFailure = refresh || quota.observedAt === null || !hasCurrentWindow;
        const error =
          (quota.error === null
            ? null
            : "Usage could not be collected for this account. Try refreshing usage.") ??
          (surfaceCheckFailure
            ? checkFailure === "rate-limited"
              ? `${account.provider === "claude" ? "Anthropic" : "OpenAI"} is rate-limiting usage checks for this account.`
              : checkFailure === "failed"
                ? "Couldn’t check usage for this account."
                : null
            : null) ??
          (quota.observedAt === null ? "Usage has not been observed for this account." : null);
        return {
          accountKey: accountKey(account),
          observedAt: quota.observedAt,
          usage:
            error === null
              ? { status: "ok", ...accountFields, windows }
              : { status: "error", ...accountFields, message: error },
        };
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Usage windows for Account Pooler's signed-in subscription accounts, independent of routing settings and host-local credentials. API-key accounts have no usage windows and are not listed.",
    },
  );
}
