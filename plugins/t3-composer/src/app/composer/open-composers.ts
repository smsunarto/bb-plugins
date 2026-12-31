import type { ComposerController } from "./controller";

type OpenComposer = Pick<ComposerController, "submit">;

/** The prompt boxes on screen by bb's composer key, for the dialogs and links outside them. */
export class OpenComposers {
  readonly #open = new Map<string, readonly OpenComposer[]>();

  /** The one that mounted last, since two panes can show the same draft. */
  find(key: string): OpenComposer | null {
    return this.#open.get(key)?.at(-1) ?? null;
  }

  add(key: string, composer: OpenComposer): () => void {
    this.#open.set(key, [...(this.#open.get(key) ?? []), composer]);
    return () => {
      const left = (this.#open.get(key) ?? []).filter((open) => open !== composer);
      if (left.length > 0) this.#open.set(key, left);
      else this.#open.delete(key);
    };
  }
}
