import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { Store } from "../store";

export type Keybinding = Awaited<
  ReturnType<PluginBrowserBbSdk["system"]["config"]>
>["keybindings"][number];

const REFRESH_AFTER_MS = 60_000;
const DEADLINE_MS = 10_000;

/** BB's effective keybindings, read once for every composer. */
export class Keybindings extends Store {
  #bindings: readonly Keybinding[] = [];
  #fetchedAt = 0;
  #isReading = false;

  /** Empty until the first read lands. */
  readonly list = (): readonly Keybinding[] => this.#bindings;

  /** Reads them again unless they are fresh. A failure keeps the last ones for the next try. */
  refresh(sdk: PluginBrowserBbSdk): void {
    if (this.#isReading || Date.now() - this.#fetchedAt < REFRESH_AFTER_MS) return;
    this.#isReading = true;
    Promise.resolve()
      .then(() => sdk.system.config({ signal: AbortSignal.timeout(DEADLINE_MS) }))
      .then((config) => {
        this.#bindings = config.keybindings;
        this.#fetchedAt = Date.now();
        return this.changed();
      })
      .catch(() => undefined)
      .finally(() => {
        this.#isReading = false;
      });
  }
}
