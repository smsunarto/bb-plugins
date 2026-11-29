import { VERDICT_FIELDS } from "./roles.ts";
import type { TrackerBackend } from "./tracker.ts";

export type Fields = ReturnType<typeof createFields>;

/**
 * Define Captain's owned verdict fields in the tracker. `defineField` is idempotent,
 * so the plugin calls it at startup and `verdict` calls it again until one run
 * succeeds, which covers the tracker loading after Captain.
 */
export function createFields(tracker: Pick<TrackerBackend, "defineField">) {
  let defined: Promise<void> | null = null;
  return {
    ensure(): Promise<void> {
      if (defined === null) {
        const attempt = (async () => {
          for (const [key, values] of Object.entries(VERDICT_FIELDS)) {
            await tracker.defineField(key, values);
          }
        })();
        defined = attempt;
        attempt.catch(() => {
          if (defined === attempt) defined = null;
        });
      }
      return defined;
    },
  };
}
