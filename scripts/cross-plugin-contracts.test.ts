import { describe, expect, test } from "vite-plus/test";
import {
  CAPTAIN_NAME_MAX,
  CAPTAINS_TAG,
  HIDDEN_CAPTAINS_TAG,
  asksTag,
  crewTag,
  captainContract as captainRpcContract,
} from "../plugins/captain/src/contract/rpc.ts";
import {
  CAPTAIN_NAME_MAX as GTD_CAPTAIN_NAME_MAX,
  captainContract as gtdCaptainContract,
} from "../plugins/gtd-sidebar/lib/captain-contract.ts";
import { secretsRpcContract } from "../plugins/scott-secrets/src/server/server.ts";
import { captainProjectsContract } from "../plugins/t3-composer/src/contract/captain.ts";
import { scottSecretsEphemeralContract } from "../plugins/t3-composer/src/contract/secrets.ts";

describe("cross-plugin RPC contracts", () => {
  test("t3-composer homeProjects mirror matches captain provider schema and tags", () => {
    const provider = captainRpcContract.homeProjects;
    const consumer = captainProjectsContract.homeProjects;

    expect(provider.input.parse({})).toEqual(consumer.input.parse({}));
    expect(() => provider.input.parse({ extra: true })).toThrow();
    expect(() => consumer.input.parse({ extra: true })).toThrow();

    const sample = { projectIds: ["proj_alpha", "proj_beta"] };
    expect(consumer.output.parse(provider.output.parse(sample))).toEqual(sample);
    expect(consumer.tags?.({}, sample)).toEqual(provider.tags?.({}, sample));
    expect(consumer.tags?.({}, sample)).toEqual([CAPTAINS_TAG]);
  });

  test("gtd-sidebar captain mirror matches captain provider schemas and tags", () => {
    expect(GTD_CAPTAIN_NAME_MAX).toBe(CAPTAIN_NAME_MAX);

    // captains
    const captainsOut = { ids: ["thr_abc123"] };
    expect(gtdCaptainContract.captains.tags?.({}, captainsOut)).toEqual(
      captainRpcContract.captains.tags?.({}, captainsOut),
    );
    expect(
      gtdCaptainContract.captains.output.parse(
        captainRpcContract.captains.output.parse(captainsOut),
      ),
    ).toEqual(captainsOut);

    // hiddenCaptains
    expect(gtdCaptainContract.hiddenCaptains.tags?.({}, captainsOut)).toEqual(
      captainRpcContract.hiddenCaptains.tags?.({}, captainsOut),
    );
    expect(gtdCaptainContract.hiddenCaptains.tags?.({}, captainsOut)).toEqual([
      CAPTAINS_TAG,
      HIDDEN_CAPTAINS_TAG,
    ]);
    expect(
      gtdCaptainContract.hiddenCaptains.output.parse(
        captainRpcContract.hiddenCaptains.output.parse(captainsOut),
      ),
    ).toEqual(captainsOut);

    // needsYou
    const keysIn = { keys: ["thr_abc123"] };
    expect(
      captainRpcContract.needsYou.input.parse(gtdCaptainContract.needsYou.input.parse(keysIn)),
    ).toEqual(keysIn);
    const needsOut = { thr_abc123: 2 };
    expect(
      gtdCaptainContract.needsYou.output.parse(captainRpcContract.needsYou.output.parse(needsOut)),
    ).toEqual(needsOut);
    expect(gtdCaptainContract.needsYou.keyTags?.("thr_abc123", 2)).toEqual(
      captainRpcContract.needsYou.keyTags?.("thr_abc123", 2),
    );
    expect(gtdCaptainContract.needsYou.keyTags?.("thr_abc123", 2)).toEqual([
      asksTag("thr_abc123"),
      crewTag("thr_abc123"),
    ]);

    // newCaptain
    const newIn = { name: "Platform", repos: ["smsunarto/bb-plugins"] };
    expect(
      captainRpcContract.newCaptain.input.parse(gtdCaptainContract.newCaptain.input.parse(newIn)),
    ).toEqual(newIn);
    const startedOut = {
      ok: true as const,
      threadId: "thr_abc123",
      state: "started" as const,
      warnings: ["note"],
    };
    expect(
      gtdCaptainContract.newCaptain.output.parse(
        captainRpcContract.newCaptain.output.parse(startedOut),
      ),
    ).toEqual(startedOut);
    const blockedOut = {
      ok: false as const,
      blockers: [{ reason: "missing repo", fix: "clone it" }],
    };
    expect(
      gtdCaptainContract.newCaptain.output.parse(
        captainRpcContract.newCaptain.output.parse(blockedOut),
      ),
    ).toEqual(blockedOut);
  });

  test("t3-composer storeEphemeralSecrets mirror matches scott-secrets provider", () => {
    const provider = secretsRpcContract.storeEphemeralSecrets;
    const consumer = scottSecretsEphemeralContract.storeEphemeralSecrets;

    const validInput = {
      threadId: "thr_abc123",
      environmentId: "env_abc123",
      hostId: "host_abc123",
      projectId: "proj_abc123",
      secrets: [{ name: "OPENAI_API_KEY", value: "sk-test-value" }],
    };
    expect(provider.input.parse(consumer.input.parse(validInput))).toEqual(validInput);

    const validOutput = {
      stored: [{ name: "OPENAI_API_KEY", filePath: "/tmp/secret", expiresAt: 1_800_000_000_000 }],
    };
    expect(consumer.output.parse(provider.output.parse(validOutput))).toEqual(validOutput);
  });
});
