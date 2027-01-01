import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { CatalogRouting } from "../../core/catalog";

const DEADLINE_MS = 15_000;
/** Names bb's primary machine among the lookups; no environment has an empty id. */
const PRIMARY = "";

/** The place a routing leaves to bb, or null when it names its machine. */
function lookupOf(routing: CatalogRouting): string | null {
  switch (routing.kind) {
    case "host":
      return null;
    case "environment":
      return routing.environmentId;
    case "primary":
      return PRIMARY;
  }
}

/** The machine behind each routing, so that only that machine's changes re-read it. */
export class RoutingHosts {
  readonly #hosts = new Map<string, string>();
  readonly #pending = new Set<string>();

  /** The machine a routing reads, or null when this page does not know it. */
  get(routing: CatalogRouting): string | null {
    if (routing.kind === "host") return routing.hostId;
    return this.#hosts.get(lookupOf(routing) ?? "") ?? null;
  }

  /**
   * Learns the machine a routing reads, once. Until it is known every machine's change re-reads
   * it, and each such change retries a failed lookup.
   */
  resolve(sdk: PluginBrowserBbSdk, routing: CatalogRouting): void {
    const place = lookupOf(routing);
    if (place === null || this.#hosts.has(place) || this.#pending.has(place)) return;
    this.#pending.add(place);
    const signal = AbortSignal.timeout(DEADLINE_MS);
    Promise.resolve()
      .then(async () =>
        place === PRIMARY
          ? (await sdk.system.config({ signal })).primaryHostId
          : (await sdk.environments.get({ environmentId: place, signal })).hostId,
      )
      .then((hostId) => hostId !== null && this.#hosts.set(place, hostId))
      .catch(() => undefined)
      .finally(() => this.#pending.delete(place));
  }
}
