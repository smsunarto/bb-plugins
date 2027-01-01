import type { ComposerDraftSnapshot } from "@get-bb/plugin-sdk/app";
import { nanoid } from "nanoid";

export function sameDraft(a: ComposerDraftSnapshot, b: ComposerDraftSnapshot) {
  return (
    a.text === b.text &&
    JSON.stringify(a.mentions) === JSON.stringify(b.mentions) &&
    JSON.stringify(a.attachments) === JSON.stringify(b.attachments)
  );
}

/** What stands between a composer's draft and a template, by the composer's key. */
export class TemplateSaves {
  readonly #uploading = new Set<string>();
  readonly #running = new Set<string>();
  /**
   * A failed response may follow a committed INSERT. Keep that operation's ID until
   * acknowledgement or a change to this composer's draft.
   */
  readonly #unconfirmed = new Map<string, { id: string; draft: ComposerDraftSnapshot }>();

  setUploading(key: string, isUploading: boolean): void {
    if (isUploading) this.#uploading.add(key);
    else this.#uploading.delete(key);
  }

  isUploading(key: string): boolean {
    return this.#uploading.has(key);
  }

  /** Has a draft other than the one last tried saved as a template of its own. */
  noteDraft(key: string, draft: ComposerDraftSnapshot): void {
    const last = this.#unconfirmed.get(key);
    if (last && !sameDraft(last.draft, draft)) this.#unconfirmed.delete(key);
  }

  /**
   * Starts a save, up to `end`. Returns the ID to save `draft` under, the same one for a retry of
   * the same draft, or null while another save of this composer runs.
   */
  begin(key: string, draft: ComposerDraftSnapshot): string | null {
    if (this.#running.has(key)) return null;
    this.noteDraft(key, draft);
    const id = this.#unconfirmed.get(key)?.id ?? nanoid();
    this.#unconfirmed.set(key, { id, draft });
    this.#running.add(key);
    return id;
  }

  /** The server has the draft, so the next save is another template. */
  confirm(key: string): void {
    this.#unconfirmed.delete(key);
  }

  end(key: string): void {
    this.#running.delete(key);
  }
}
