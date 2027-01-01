import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import type { SendIntent } from "../../core/submission";
import { EditorSession } from "../editor/editor-session";

/**
 * Whether it did what was asked. `showError` says why not, for a caller that covers the composer or
 * is outside it.
 */
type Submit = (
  intent: SendIntent,
  showError?: (message: string) => void,
) => Promise<boolean> | boolean;

/**
 * What one mounted composer owns besides bb's handle: its editor, and the one way to send from it.
 * `ComposerHandleProvider` makes it, so the pickers, the keywords and the prompt box share it.
 */
export class ComposerController {
  readonly editor: EditorSession;
  private send: Submit = () => false;

  constructor(composer: PluginComposerApi, isTouch: boolean) {
    this.editor = new EditorSession(composer, isTouch);
  }

  /** The prompt box says how to send, for as long as it is mounted. */
  connect(send: Submit): () => void {
    this.send = send;
    return () => {
      if (this.send === send) this.send = () => false;
    };
  }

  /** Asks to send. `decideSubmission` says what comes of it. */
  readonly submit: Submit = (intent, showError) => this.send(intent, showError);
}
