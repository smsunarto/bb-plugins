/** Every way a person can ask a composer to send its draft, or to put it aside. */
export type SendIntent =
  /**
   * Enter, the send button or a tap on it. `stay` (Shift+Enter) starts a new thread without
   * leaving the page, and `blur` puts a phone's keyboard away.
   */
  | { kind: "send"; stay?: boolean; blur?: boolean }
  /** The uploads that a send waited for are done. */
  | { kind: "resume"; stay: boolean; blur: boolean }
  /** Cmd/Ctrl+Enter: send, and get on with the next thing. */
  | { kind: "background" }
  /** bb's own modified send, which queues or steers a running thread. */
  | { kind: "modifier" }
  /** A command that runs as soon as it is picked: `/clear`, `/compact` or `/handoff`. */
  | { kind: "command" }
  /** A voice transcript that bb asked to send. */
  | { kind: "transcript" }
  /** Cmd/Ctrl+S: keep the draft as a template, or open the templates when there is none. */
  | { kind: "template" }
  /** The templates dialog, or a prompt link about to replace the draft: keep it as a template. */
  | { kind: "save-template" }
  /** The Save draft button. */
  | { kind: "draft" };

/** What this composer's messages go to. */
export type SendPlace =
  | "thread"
  /** The New thread popup. bb hands the request back to this plugin, which starts the thread. */
  | "popup"
  /** bb's New thread page. */
  | "page"
  /** A side chat, which only its own tab can start. */
  | "side-chat"
  /** Another plugin's new-thread composer. */
  | "embedded";

/** What the popup shows after a send: the thread, the page behind it, or itself, empty again. */
export type AfterSend = "thread" | "page" | "popup";

/** What a composer knows when it is asked to send. */
export interface SubmissionFacts {
  place: SendPlace;
  /** Whether pasted secrets are still waiting to be stored or removed. */
  hasPendingSecrets: boolean;
  /** Whether a send is already waiting for uploads. */
  isQueued: boolean;
  /** Whether a send now could wait for the uploads in flight. */
  canQueue: boolean;
  canSend: boolean;
  canSendModified: boolean;
  /** Like `canSend`, but while bb still shows voice input. */
  canSendTranscript: boolean;
  /** Whether several models are picked, each of which gets a thread. */
  isFanout: boolean;
  /** Whether the selection is complete enough for this plugin to start a thread itself. */
  canStartThreads: boolean;
  isDraftEmpty: boolean;
  isUploading: boolean;
  canSaveDraft: boolean;
}

export type SubmissionStep =
  | { kind: "nothing" }
  | { kind: "warn-secrets" }
  | { kind: "cancel-queued" }
  | { kind: "queue"; stay: boolean; blur: boolean }
  /** bb sends the draft with its own `action`. */
  | {
      kind: "bb";
      action: "enter" | "modifier";
      /** Whether a `/handoff` in the draft is put first, where bb reads it. */
      handoff: boolean;
      after: AfterSend;
      /** Whether the next thread that needs the person opens. */
      advance: boolean;
      blur: boolean;
    }
  /** This plugin starts the threads. `stay` leaves the page as it is. */
  | { kind: "start-threads"; stay: boolean; blur: boolean }
  | { kind: "save-template" }
  | { kind: "open-templates" }
  | { kind: "save-draft" };

const NOTHING: SubmissionStep = { kind: "nothing" };
const viaBb = (step: Partial<Extract<SubmissionStep, { kind: "bb" }>> = {}): SubmissionStep => ({
  kind: "bb",
  action: "enter",
  handoff: true,
  after: "thread",
  advance: false,
  blur: false,
  ...step,
});

/**
 * The one place that decides what a send does. It is pure: `performSubmission` carries the step
 * out.
 */
export function decideSubmission(intent: SendIntent, facts: SubmissionFacts): SubmissionStep {
  switch (intent.kind) {
    case "draft":
      return facts.canSaveDraft ? { kind: "save-draft" } : NOTHING;
    // The words were just spoken into the draft, so nothing in it is rearranged or fanned out.
    case "transcript":
      return facts.canSendTranscript ? viaBb({ handoff: false }) : NOTHING;
    // Neither was asked for this moment, so a secret that holds it back gives no warning.
    case "command":
      return sendNow(facts);
    case "resume":
      return sendNow(facts, intent.stay, intent.blur);
  }
  if (facts.hasPendingSecrets) return { kind: "warn-secrets" };
  switch (intent.kind) {
    case "template":
      return facts.isDraftEmpty && !facts.isUploading
        ? { kind: "open-templates" }
        : { kind: "save-template" };
    case "save-template":
      return { kind: "save-template" };
    case "modifier":
      return facts.canSendModified ? viaBb({ action: "modifier" }) : NOTHING;
    case "background":
      return sendInBackground(facts);
    case "send": {
      const { stay = false, blur = false } = intent;
      if (facts.isQueued) return { kind: "cancel-queued" };
      return facts.canQueue ? { kind: "queue", stay, blur } : sendNow(facts, stay, blur);
    }
  }
}

function sendNow(facts: SubmissionFacts, stay = false, blur = false): SubmissionStep {
  const { place } = facts;
  if (!facts.canSend) return NOTHING;
  if (place === "popup") return viaBb({ after: stay ? "page" : "thread", blur });
  if (place === "thread" || place === "side-chat") return viaBb({ blur });
  const stays = stay && place === "page";
  if ((stays || facts.isFanout) && facts.canStartThreads)
    return { kind: "start-threads", stay: stays, blur };
  // bb's own send would open the thread.
  return stays ? NOTHING : viaBb({ blur });
}

function sendInBackground(facts: SubmissionFacts): SubmissionStep {
  if (!facts.canSend || facts.isQueued || facts.canQueue) return NOTHING;
  switch (facts.place) {
    case "popup":
      return viaBb({ after: "popup" });
    case "thread":
      return viaBb({ advance: true });
    case "side-chat":
      return viaBb();
    case "page":
    case "embedded":
      return facts.canStartThreads ? { kind: "start-threads", stay: true, blur: false } : NOTHING;
  }
}
