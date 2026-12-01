import type { CatalogModel } from "./catalog";

// Each provider's most recently listed models, from any machine, kept in localStorage.
//
// Until a composer's machine lists its models, the pickers draw from the provider's last list
// (see `catalogFor`). Kept only in memory, that list was empty on every page load: BB's own
// picker filled the toolbar until the machine answered, then these pickers replaced it at
// another width and moved the controls beside them. Kept here, a page load draws these pickers
// at once, and the machine's answer replaces the list without changing the toolbar.

const STORAGE_KEY = "bb-plugin:t3-composer:listed-models";
/** Bump when the stored shape changes; an entry from another version is ignored. */
const VERSION = 1;

interface Stored {
  version: typeof VERSION;
  providers: Record<string, readonly CatalogModel[]>;
}

let listed: Map<string, readonly CatalogModel[]> | null = null;
/** Each provider's list as last written, so an unchanged answer writes nothing. */
const written = new Map<string, string>();

/** The fields the pickers read without a guard; a list missing one is not drawn from. */
function isCatalogModel(value: unknown): value is CatalogModel {
  if (typeof value !== "object" || value === null) return false;
  const model = value as Record<string, unknown>;
  return (
    typeof model.id === "string" &&
    typeof model.model === "string" &&
    typeof model.displayName === "string" &&
    Array.isArray(model.supportedReasoningEfforts)
  );
}

function readStored(): Map<string, readonly CatalogModel[]> {
  const result = new Map<string, readonly CatalogModel[]>();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return result;
    const stored = parsed as Partial<Stored>;
    if (stored.version !== VERSION || typeof stored.providers !== "object") return result;
    for (const [providerId, models] of Object.entries(stored.providers ?? {})) {
      if (Array.isArray(models) && models.length > 0 && models.every(isCatalogModel)) {
        result.set(providerId, models);
        written.set(providerId, JSON.stringify(models));
      }
    }
  } catch {
    // Storage can be disabled or hold something else; the pickers wait for the machine.
  }
  return result;
}

function listedModels(): Map<string, readonly CatalogModel[]> {
  listed ??= readStored();
  return listed;
}

/** The provider's most recently listed models, from this page or an earlier one. */
export function lastListedModels(providerId: string): readonly CatalogModel[] | undefined {
  return listedModels().get(providerId);
}

/** Records a machine's answer as the provider's last list, here and for later page loads. */
export function rememberListedModels(providerId: string, models: readonly CatalogModel[]): void {
  const all = listedModels();
  all.set(providerId, models);
  const serialized = JSON.stringify(models);
  if (written.get(providerId) === serialized) return;
  written.set(providerId, serialized);
  const stored: Stored = { version: VERSION, providers: Object.fromEntries(all) };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Storage can be full or disabled; the list still applies for this page.
  }
}

/** For tests: forgets every list, stored ones included. */
export function forgetListedModels(): void {
  listed = null;
  written.clear();
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing stored to forget.
  }
}
