import { describe, expect, it } from "vite-plus/test";
import {
  decideSubmission,
  type SendIntent,
  type SendPlace,
  type SubmissionFacts,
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
});
