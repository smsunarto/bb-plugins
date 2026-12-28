import type { z } from "zod";

/**
 * This browser's copy of a read's last answer, so the sidebar opens on what it
 * last showed while the read runs. Entries name bb's own ids, which another
 * server's threads do not match. Never act on a copy: it may be out of date.
 */
const PREFIX = "gtd-sidebar:";

export function savedAnswer<T>(name: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.safeParse(JSON.parse(localStorage.getItem(PREFIX + name)!)).data;
  } catch {
    return undefined;
  }
}

export function saveAnswer(name: string, answer: unknown): void {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify(answer));
  } catch {
    // Private mode or a full quota: the next load waits for the read instead.
  }
}
