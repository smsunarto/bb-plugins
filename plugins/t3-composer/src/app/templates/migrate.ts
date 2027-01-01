import { normalizeEntry, type PromptStashEntry } from "../../core/templates";

/** Where drafts were saved before the server kept them. */
export const PROMPT_STASH_STORAGE_KEY = "t3-composer:prompt-stash:v1";

// Leave the browser copy intact until the entire batch has been acknowledged.
export async function migrateTemplates(add: (entries: PromptStashEntry[]) => Promise<unknown>) {
  const raw = localStorage.getItem(PROMPT_STASH_STORAGE_KEY);
  if (!raw) return;
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("Invalid saved drafts");
  const entries = items.map(normalizeEntry);
  if (entries.some((e) => !e)) throw new Error("Invalid saved draft");
  await add(entries.filter((e) => e !== null));
  if (localStorage.getItem(PROMPT_STASH_STORAGE_KEY) === raw)
    localStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
}
