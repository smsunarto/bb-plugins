import { Store } from "../store";

/** A read older than this is read again when the panel opens, since BB can change the value
 * elsewhere, roll back a slow failed update, or offer a switch it hid while busy. */
const KNOWN_FOR_MS = 120_000;

export interface KnownSwitch {
  /** The switch's value, or "missing" where BB's picker does not offer it. */
  on: boolean | "missing";
  /** False for a value a press has only just set, which BB may still roll back. */
  verified: boolean;
  at: number;
}

/**
 * Each composer and model's last known agent option, such as Daybreak, so a reopened panel shows
 * it at once.
 */
export class AgentSwitches extends Store {
  readonly #known = new Map<string, KnownSwitch>();

  get(key: string): KnownSwitch | undefined {
    return this.#known.get(key);
  }

  isFresh(key: string): boolean {
    const known = this.#known.get(key);
    return known !== undefined && known.verified && Date.now() - known.at < KNOWN_FOR_MS;
  }

  set(key: string, on: KnownSwitch["on"], verified: boolean): void {
    this.#known.set(key, { on, verified, at: Date.now() });
    this.changed();
  }
}
