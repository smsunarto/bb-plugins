import { describe, expect, it } from "vite-plus/test";
import { lastMessage, MESSAGE_CHARS, pendingAsk } from "./thread-activity";

/** A provider interaction as BB's threads.interactions.list returns it (SDK `ProviderPendingInteraction`). */
function provider(payload: object, overrides: object = {}) {
  return {
    id: "pi_1",
    createdAt: 100,
    providerId: "claude-code",
    providerRequestId: "req_1",
    providerThreadId: "pt_1",
    payload,
    resolution: null,
    resolvedAt: null,
    status: "pending",
    statusReason: null,
    threadId: "thr_lane01",
    turnId: "turn_1",
    ...overrides,
  };
}

describe("lastMessage", () => {
  it("cuts a long message at a word and closes a code fence it cut open", () => {
    const long = `Result:\n\n\`\`\`\n${"word ".repeat(600)}\n\`\`\`\nAfter.`;
    const kept = lastMessage(long);
    expect(kept?.truncated).toBe(true);
    expect(kept!.text.length).toBeLessThanOrEqual(MESSAGE_CHARS + 4);
    expect(kept!.text.endsWith("word\n```")).toBe(true);
  });
});

describe("pendingAsk", () => {
  it("names what an approval would do: a command, file changes, a permission, a plan, a tool", () => {
    const command = {
      kind: "command",
      command: "xcrun devicectl device install app --device 0000 build/Orbit.app",
      cwd: "/repo",
      itemId: "i",
      actions: [],
      sessionGrant: null,
    };
    const approval = (subject: object) =>
      pendingAsk([
        provider({
          kind: "approval",
          availableDecisions: ["allow_once", "deny"],
          reason: null,
          subject,
        }),
      ]);
    expect(approval(command)).toMatchObject({
      kind: "approval",
      action: "Approve running a command",
      text: command.command,
      code: true,
    });
    expect(
      approval({ kind: "file_change", itemId: "i", sessionGrant: null, writeScope: "/repo/src" }),
    ).toMatchObject({ action: "Approve file changes", text: "In /repo/src" });
    expect(
      approval({
        kind: "permission_grant",
        itemId: "i",
        toolName: null,
        permissions: { fileSystem: { read: [], write: ["/tmp/out"] }, network: { enabled: true } },
      }),
    ).toMatchObject({ action: "Grant a permission", text: "write /tmp/out · network access" });
    expect(
      approval({
        kind: "plan",
        itemId: "i",
        plan: "## Plan\n\n1. Build on the Mac\n2. Install",
        planFilePath: null,
      }),
    ).toMatchObject({
      kind: "plan",
      action: "Approve a plan",
      text: "Plan Build on the Mac Install",
    });
    expect(
      approval({
        kind: "tool_use",
        itemId: "i",
        tool: "WebFetch",
        presentation: {
          icon: { glyph: "Globe" },
          label: { pending: "Fetching docs.bb.dev", completed: "Fetched" },
        },
      }),
    ).toMatchObject({ action: "Approve using WebFetch", text: "Fetching docs.bb.dev" });
  });

  it("reads a real plugin request (the secrets plugin's form)", () => {
    // A row of BB's pending_interactions table, as the SDK returns it.
    const ask = pendingAsk([
      {
        id: "pi_s",
        createdAt: 50,
        origin: { kind: "plugin", pluginId: "secrets", rendererId: "secret-request" },
        payload: {
          kind: "plugin",
          title: "Add secrets",
          data: {
            purpose: "Push the edited Orbit email templates to the mail provider",
            fields: [{ name: "MAIL_API_KEY" }],
          },
          presentation: {
            label: { pending: "Requesting MAIL_API_KEY", completed: "Requested MAIL_API_KEY" },
            icon: { glyph: "Lock" },
          },
        },
        resolution: null,
        resolvedAt: null,
        status: "pending",
        statusReason: null,
        threadId: "thr_x3r6g1lh8c",
        turnId: null,
      },
    ]);
    expect(ask).toMatchObject({
      kind: "request",
      action: "Add secrets",
      text: "Requesting MAIL_API_KEY",
      more: 0,
      since: 50,
    });
  });

  it("takes the oldest pending interaction, counts the others, and ignores resolved or unknown ones", () => {
    const question = (prompt: string, createdAt: number, status = "pending") =>
      provider(
        {
          kind: "user_question",
          questions: [{ id: "q", prompt, allowFreeText: true, multiSelect: false }],
        },
        { createdAt, status },
      );
    const ask = pendingAsk([
      question("Newer?", 300),
      question("Answered", 50, "resolved"),
      question("Older?", 200),
      { status: "pending" },
    ]);
    expect(ask).toMatchObject({ text: "Older?", more: 2 });
    expect(
      pendingAsk([question("Done", 1, "resolved"), question("Stopped", 2, "interrupted")]),
    ).toBeNull();
    expect(pendingAsk([])).toBeNull();
    expect(pendingAsk("nonsense")).toBeNull();
  });
});
