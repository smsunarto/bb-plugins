import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ANTIGRAVITY_ADC_ENV } from "../../shared/antigravity-billing.ts";
import {
  createAntigravityBilling,
  defaultAdcPath,
  readQuotaProject,
} from "./antigravity-billing.ts";

function billing(bb: BbPluginApi, adcPath: string) {
  return createAntigravityBilling({ bb, adcPath, accounts: null, login: null });
}
const UNSUPPORTED = { supported: false, list: [], active: null };

type Variable = { name: string; note: string | null; secret: true; value: null };

function context(initial: string[] = []) {
  const names = new Set(initial);
  const calls: string[] = [];
  const list = () => ({
    builtInGit: { status: "logged in" as const, statusMessage: "" },
    variables: [...names].map((name): Variable => ({
      name,
      note: null,
      secret: true,
      value: null,
    })),
  });
  const bb = {
    sdk: {
      system: {
        machineEnvironment: async () => list(),
        setMachineEnvironmentVariable: async (input: { name: string; value: string }) => {
          calls.push(`set ${input.name}=${input.value}`);
          names.add(input.name);
          return list();
        },
        deleteMachineEnvironmentVariable: async (input: { name: string }) => {
          calls.push(`delete ${input.name}`);
          names.delete(input.name);
          return list();
        },
      },
    },
  } as unknown as BbPluginApi;
  return { ctx: { bb }, calls, names };
}

async function adcFile(contents: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ks-adc-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "application_default_credentials.json");
  await writeFile(path, contents);
  return path;
}

test("no variable reads as the Google AI plan; its presence reads as Google Cloud", async () => {
  const adc = await adcFile(
    JSON.stringify({ quota_project_id: "proj-1", type: "authorized_user" }),
  );
  expect(await billing(context().ctx.bb, adc).antigravityBilling()).toEqual({
    mode: "plan",
    quotaProject: "proj-1",
    accounts: UNSUPPORTED,
  });
  expect(await billing(context([ANTIGRAVITY_ADC_ENV]).ctx.bb, adc).antigravityBilling()).toEqual({
    mode: "cloud",
    quotaProject: "proj-1",
    accounts: UNSUPPORTED,
  });
});

test("switching sets or removes only the ADC variable, and repeats are no-ops", async () => {
  const { ctx, calls, names } = context(["OTHER"]);
  const handlers = billing(ctx.bb, join(tmpdir(), "missing-adc.json"));
  expect(await handlers.setAntigravityBilling({ mode: "cloud" })).toEqual({
    mode: "cloud",
    quotaProject: null,
    accounts: UNSUPPORTED,
  });
  await handlers.setAntigravityBilling({ mode: "cloud" });
  expect(await handlers.setAntigravityBilling({ mode: "plan" })).toMatchObject({ mode: "plan" });
  await handlers.setAntigravityBilling({ mode: "plan" });
  await expect(
    handlers.setAntigravityBilling({ mode: "plan", account: "a@x.com" }),
  ).rejects.toThrow("Linux keyring");
  expect(calls).toEqual([`set ${ANTIGRAVITY_ADC_ENV}=1`, `delete ${ANTIGRAVITY_ADC_ENV}`]);
  expect([...names]).toEqual(["OTHER"]);
});

test("a missing, malformed, or project-less ADC file has no quota project", async () => {
  expect(await readQuotaProject(join(tmpdir(), "nope.json"))).toBeNull();
  expect(await readQuotaProject(await adcFile("{not json"))).toBeNull();
  expect(
    await readQuotaProject(await adcFile(JSON.stringify({ quota_project_id: "" }))),
  ).toBeNull();
  expect(await readQuotaProject(await adcFile("null"))).toBeNull();
});

test("the ADC path follows CLOUDSDK_CONFIG when set", () => {
  expect(defaultAdcPath({ CLOUDSDK_CONFIG: "/x/gcloud" })).toBe(
    "/x/gcloud/application_default_credentials.json",
  );
  expect(defaultAdcPath({})).toEndWith(".config/gcloud/application_default_credentials.json");
});
