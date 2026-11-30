import { readFileSync } from "node:fs";

/** A routine body from `test/fixtures/routines/`, trimmed as the routine schema stores it. */
export function routineFixture(id: string): string {
  return readFileSync(new URL(`./fixtures/routines/${id}.md`, import.meta.url), "utf8").trim();
}
