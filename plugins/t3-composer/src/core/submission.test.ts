import { describe, expect, it } from "vite-plus/test";
import {
  decideSubmission,
  type SendIntent,
  type SendPlace,
  type SubmissionFacts,
  type SubmissionStep,
} from "./submission";

const ready: SubmissionFacts = {
  place: "thread",
  hasPendingSecrets: false,
  isQueued: false,
  canQueue: false,
  canSend: true,
  canSendModified: true,
  canSendTranscript: true,
  isFanout: false,
  canStartThreads: true,
  isDraftEmpty: false,
  isUploading: false,
  canSaveDraft: true,
};
const decide = (intent: SendIntent, facts: Partial<SubmissionFacts> = {}) =>
  decideSubmission(intent, { ...ready, ...facts });
const kinds = (intent: SendIntent, facts?: Partial<SubmissionFacts>) => decide(intent, facts).kind;

const send: SendIntent = { kind: "send" };
const stay: SendIntent = { kind: "send", stay: true };
const background: SendIntent = { kind: "background" };
const every: SendIntent[] = [
  send,
  stay,
  { kind: "send", blur: true },
  { kind: "resume", stay: false, blur: false },
  background,
  { kind: "modifier" },
  { kind: "command" },
  { kind: "transcript" },
  { kind: "template" },
  { kind: "save-template" },
  { kind: "draft" },
];
const places: SendPlace[] = ["thread", "popup", "page", "side-chat", "embedded"];

/** What a step does, shortened for the table. */
function summary(step: SubmissionStep): string {
  if (step.kind === "bb")
    return ["bb", step.after, step.advance && "advance"].filter(Boolean).join(" ");
  return step.kind === "start-threads" ? `start${step.stay ? " stay" : ""}` : step.kind;
}

describe("where a send goes", () => {
  it.each<[SendPlace, "one" | "several", string, string, string]>([
    // place, models, Enter, Shift+Enter, Cmd/Ctrl+Enter
    ["thread", "one", "bb thread", "bb thread", "bb thread advance"],
    ["thread", "several", "bb thread", "bb thread", "bb thread advance"],
    ["popup", "one", "bb thread", "bb page", "bb popup"],
    ["popup", "several", "bb thread", "bb page", "bb popup"],
    ["page", "one", "bb thread", "start stay", "start stay"],
    ["page", "several", "start", "start stay", "start stay"],
    ["side-chat", "one", "bb thread", "bb thread", "bb thread"],
    ["side-chat", "several", "bb thread", "bb thread", "bb thread"],
    ["embedded", "one", "bb thread", "bb thread", "start stay"],
    ["embedded", "several", "start", "start", "start stay"],
  ])("from a %s with %s", (place, models, enter, shiftEnter, modEnter) => {
    const facts = { place, isFanout: models === "several" };
    expect([send, stay, background].map((intent) => summary(decide(intent, facts)))).toEqual([
      enter,
      shiftEnter,
      modEnter,
    ]);
  });

  it("never opens the thread for Shift+Enter when it cannot start one itself", () => {
    const facts = { place: "page", canStartThreads: false } as const;
    expect(kinds(stay, facts)).toBe("nothing");
    expect(kinds(background, facts)).toBe("nothing");
    expect(summary(decide(send, { ...facts, isFanout: true }))).toBe("bb thread");
  });

  it("carries the blur of a tap to whatever sends", () => {
    const tap: SendIntent = { kind: "send", blur: true };
    expect(decide(tap)).toMatchObject({ kind: "bb", blur: true });
    expect(decide(tap, { place: "page", isFanout: true })).toMatchObject({
      kind: "start-threads",
      blur: true,
    });
    expect(decide(tap, { canQueue: true })).toEqual({ kind: "queue", stay: false, blur: true });
  });
});

describe("what holds a send back", () => {
  it("warns about pending secrets whatever the person pressed, and sends nothing", () => {
    // A composer with pending secrets reports that it cannot send.
    const facts = {
      hasPendingSecrets: true,
      canSend: false,
      canSendModified: false,
      canSendTranscript: false,
    };
    for (const place of places) {
      const steps = every.map((intent) => [intent.kind, kinds(intent, { ...facts, place })]);
      expect(steps).toEqual([
        ["send", "warn-secrets"],
        ["send", "warn-secrets"],
        ["send", "warn-secrets"],
        ["resume", "nothing"],
        ["background", "warn-secrets"],
        ["modifier", "warn-secrets"],
        ["command", "nothing"],
        ["transcript", "nothing"],
        ["template", "warn-secrets"],
        ["save-template", "warn-secrets"],
        // Saving a draft sends nothing, and the secrets stay beside the composer.
        ["draft", "save-draft"],
      ]);
    }
  });

  it("does nothing where the composer cannot send", () => {
    const facts = { canSend: false, canSendModified: false, canSendTranscript: false };
    const saves = new Set<string>(["template", "save-template", "draft"]);
    const sends = every.filter(({ kind }) => !saves.has(kind));
    for (const place of places)
      expect(sends.map((intent) => kinds(intent, { ...facts, place }))).toEqual(
        sends.map(() => "nothing"),
      );
  });

  it("waits for uploads, and a second press takes the wait back", () => {
    const uploading = { canQueue: true, canSend: false, isUploading: true };
    expect(decide(stay, uploading)).toEqual({ kind: "queue", stay: true, blur: false });
    expect(kinds(send, { ...uploading, isQueued: true })).toBe("cancel-queued");
    // Only a plain send waits.
    expect(kinds(background, uploading)).toBe("nothing");
    expect(kinds(background, { isQueued: true })).toBe("nothing");
    expect(kinds({ kind: "command" }, uploading)).toBe("nothing");
  });

  it("sends a resumed upload even while it still counts as queued", () => {
    const resume: SendIntent = { kind: "resume", stay: true, blur: false };
    expect(summary(decide(resume, { isQueued: true, place: "page" }))).toBe("start stay");
    expect(kinds(resume, { isQueued: true, canSend: false })).toBe("nothing");
  });
});

describe("what goes to bb", () => {
  it("puts a handoff first for every send but a transcript", () => {
    const handoffs = every
      .map((intent) => decide(intent))
      .flatMap((step) => (step.kind === "bb" ? [step.handoff] : []));
    expect(handoffs).toEqual([true, true, true, true, true, true, true, false]);
  });

  it("runs bb's modified send for Queue and Steer", () => {
    expect(decide({ kind: "modifier" })).toMatchObject({ kind: "bb", action: "modifier" });
    expect(kinds({ kind: "modifier" }, { canSendModified: false })).toBe("nothing");
  });
});

describe("what puts a draft aside", () => {
  const template: SendIntent = { kind: "template" };
  it("saves a template, or opens them with nothing to save", () => {
    expect(kinds(template)).toBe("save-template");
    expect(kinds(template, { isDraftEmpty: true })).toBe("open-templates");
    // The save then says that the uploads hold it back.
    expect(kinds(template, { isDraftEmpty: true, isUploading: true })).toBe("save-template");
  });

  it("saves for a dialog, and never answers one by opening the templates", () => {
    const save: SendIntent = { kind: "save-template" };
    expect(kinds(save)).toBe("save-template");
    expect(kinds(save, { isDraftEmpty: true })).toBe("save-template");
  });

  it("saves a draft only where bb would take it", () => {
    expect(kinds({ kind: "draft" })).toBe("save-draft");
    expect(kinds({ kind: "draft" }, { canSaveDraft: false })).toBe("nothing");
  });
});
