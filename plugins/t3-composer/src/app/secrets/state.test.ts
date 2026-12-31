import { describe, expect, it } from "vite-plus/test";
import { detectPastedSecrets } from "../../core/secret-detect";
import {
  duplicateSecretNames,
  findConflictingSecret,
  formatRawSecretsForPaste,
  formatStoredSecretReferences,
  removeStagedSecret,
  renameStagedSecret,
  resolveEphemeralTarget,
  stageDetectedSecrets,
} from "./state";

const FIRST_ANTHROPIC = ["sk", "ant", "api03", "firstkey1234567890"].join("-");
const SECOND_ANTHROPIC = ["sk", "ant", "api03", "secondkey9876543210"].join("-");

describe("secret-paste state helpers", () => {
  it("stages detected secrets, deduplicates repeats, and handles bare vs assignment collisions", () => {
    let seq = 0;
    const nextId = () => `s_${++seq}`;

    const firstBatch = detectPastedSecrets(`${FIRST_ANTHROPIC}\nAPI_KEY=secret_value_one`).secrets;
    const staged1 = stageDetectedSecrets([], firstBatch, nextId);
    expect(staged1.map((s) => s.name)).toEqual(["ANTHROPIC_API_KEY", "API_KEY"]);

    // Second paste has:
    // - identical bare Anthropic key (deduplicated)
    // - different bare Anthropic key (auto-suffixed _2)
    // - colliding explicit API_KEY assignment (keeps API_KEY so user chooses Rename / Replace)
    const secondBatch = detectPastedSecrets(
      [FIRST_ANTHROPIC, SECOND_ANTHROPIC, "API_KEY=secret_value_two"].join("\n"),
    ).secrets;
    const staged2 = stageDetectedSecrets(staged1, secondBatch, nextId);
    expect(staged2.map((s) => s.name)).toEqual([
      "ANTHROPIC_API_KEY",
      "API_KEY",
      "ANTHROPIC_API_KEY_2",
      "API_KEY",
    ]);
    expect([...duplicateSecretNames(staged2)]).toEqual(["API_KEY"]);
  });

  it("supports renaming and replacing existing conflicting secrets", () => {
    const initial = stageDetectedSecrets(
      [],
      [
        ...detectPastedSecrets("API_KEY=secret_value_one").secrets,
        ...detectPastedSecrets("OTHER_API_KEY=secret_value_two").secrets,
      ],
      (() => {
        let i = 0;
        return () => `s_${++i}`;
      })(),
    );

    expect(findConflictingSecret(initial, "s_2", "API_KEY")?.id).toBe("s_1");

    const renamed = renameStagedSecret(initial, "s_2", "SECOND_API_KEY", "rename");
    expect(renamed.map((s) => s.name)).toEqual(["API_KEY", "SECOND_API_KEY"]);

    const replaced = renameStagedSecret(initial, "s_2", "API_KEY", "replace");
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.id).toBe("s_2");
    expect(replaced[0]?.value).toBe("secret_value_two");

    expect(removeStagedSecret(initial, "s_1").map((s) => s.id)).toEqual(["s_2"]);
  });

  it("formats stored references and raw paste-as-is lines", () => {
    expect(
      formatStoredSecretReferences([
        {
          name: "ANTHROPIC_API_KEY",
          filePath: "/var/lib/bb/ephemeral-secrets/ANTHROPIC_API_KEY-123.secret",
          expiresAt: 123,
        },
      ]),
    ).toBe(
      "ANTHROPIC_API_KEY (stored in /var/lib/bb/ephemeral-secrets/ANTHROPIC_API_KEY-123.secret, expires in 24h)",
    );

    const staged = stageDetectedSecrets(
      [],
      detectPastedSecrets("export API_KEY=secret_value_one").secrets,
      () => "s_1",
    );
    expect(formatRawSecretsForPaste(staged)).toBe("export API_KEY=secret_value_one");
    const renamed = renameStagedSecret(staged, "s_1", "STAGING_API_KEY", "rename");
    expect(formatRawSecretsForPaste(renamed)).toBe("STAGING_API_KEY=secret_value_one");
  });

  it("resolves target host/thread/environment/project from composer scope and selection", () => {
    expect(
      resolveEphemeralTarget({
        scope: { kind: "thread", threadId: "thr_1", projectId: "proj_1", environmentId: "env_1" },
        selection: null,
      }),
    ).toEqual({ threadId: "thr_1", environmentId: "env_1", projectId: "proj_1" });

    expect(
      resolveEphemeralTarget({
        scope: { kind: "new-thread", projectId: "proj_1" },
        selection: {
          projectId: "proj_2",
          environment: { type: "host", hostId: "host_9", workspace: { type: "personal" } },
        },
      }),
    ).toEqual({ hostId: "host_9", projectId: "proj_2" });

    expect(
      resolveEphemeralTarget({
        scope: { kind: "new-thread", projectId: "proj_1" },
        selection: { environment: { type: "reuse", environmentId: "env_7" } },
      }),
    ).toEqual({ environmentId: "env_7", projectId: "proj_1" });
  });
});
