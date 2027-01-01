import { starKey, type StarredModel } from "../../contract/starred-models";
import { Store } from "../store";

/** Also where the device-only stars were kept, which is how an old list is found. */
const CACHE_KEY = "bb-plugin:t3-composer:model-favorites";
const ADOPTED_KEY = "bb-plugin:t3-composer:model-favorites:synced";
const ADOPT_RETRY_MS = 30_000;
const NO_KEYS: readonly string[] = [];

export interface StarsHere {
  /** `starKey` strings, in star order. */
  keys: readonly string[];
  /** Whether this device's own stars have reached the server. */
  adopted: boolean;
}

export function parseStarKey(key: string): StarredModel | null {
  const separator = key.indexOf("\u0000");
  if (separator <= 0 || separator === key.length - 1) return null;
  return { providerId: key.slice(0, separator), model: key.slice(separator + 1) };
}

export const keysOf = (models: readonly StarredModel[]) =>
  models.map(({ providerId, model }) => starKey(providerId, model));

/** The starred models this device last saw, kept in localStorage. */
export class DeviceStars extends Store {
  #stars: StarsHere | null = null;
  #isAdopting = false;
  #adoptRetryAt = 0;

  /** The same object until the stars change. */
  readonly read = (): StarsHere => {
    if (this.#stars) return this.#stars;
    let keys = NO_KEYS;
    let adopted = false;
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "[]");
      if (Array.isArray(parsed)) keys = parsed.filter((key) => typeof key === "string");
      adopted = localStorage.getItem(ADOPTED_KEY) === "1";
    } catch {
      // Storage can be disabled; the server's list still shows once it loads.
    }
    this.#stars = { keys, adopted };
    return this.#stars;
  };

  /** Also hears another window of this device change them. */
  readonly watch = (listener: () => void): (() => void) => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== CACHE_KEY && event.key !== ADOPTED_KEY) return;
      this.#stars = null;
      listener();
    };
    const stop = this.subscribe(listener);
    window.addEventListener("storage", onStorage);
    return () => {
      stop();
      window.removeEventListener("storage", onStorage);
    };
  };

  write(next: StarsHere): void {
    this.#stars = next;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(next.keys));
      if (next.adopted) localStorage.setItem(ADOPTED_KEY, "1");
    } catch {
      // Storage can be full or disabled; the list still applies for this session.
    }
    this.changed();
  }

  /**
   * Adds the stars this device had before stars synced to the server's list, once. `add` answers
   * with every star the server then has, so nothing starred since is lost.
   */
  adopt(
    server: readonly string[],
    add: (own: StarredModel[]) => Promise<readonly StarredModel[]>,
  ): void {
    const { keys, adopted } = this.read();
    if (adopted || this.#isAdopting || Date.now() < this.#adoptRetryAt) return;
    const known = new Set(server);
    const own = keys.flatMap((key) => (known.has(key) ? [] : (parseStarKey(key) ?? [])));
    if (own.length === 0) return this.write({ keys: server, adopted: true });
    this.#isAdopting = true;
    add(own)
      .then((models) => this.write({ keys: keysOf(models), adopted: true }))
      .catch(() => {
        this.#adoptRetryAt = Date.now() + ADOPT_RETRY_MS;
      })
      .finally(() => {
        this.#isAdopting = false;
      });
  }
}
