import { useState } from "react";
import type { z } from "zod";

/**
 * This browser's copy of a read's last answer, so the sidebar opens on what it
 * last showed while the read runs. bb Desktop and mobile load each server from
 * its own origin, so servers never share a copy. Never act on a copy: it may be
 * out of date.
 */
const PREFIX = "gtd-sidebar:";

export function savedAnswer<T>(name: string, schema: z.ZodType<T>): T | undefined {
  try {
    return schema.safeParse(JSON.parse(localStorage.getItem(PREFIX + name)!)).data;
  } catch {
    return undefined;
  }
}

/** The copy as it was when the component mounted. */
export const useSavedAnswer = <T>(name: string, schema: z.ZodType<T>): T | undefined =>
  useState(() => savedAnswer(name, schema))[0];

export function saveAnswer(name: string, answer: unknown): void {
  try {
    localStorage.setItem(PREFIX + name, JSON.stringify(answer));
  } catch {
    // Private mode or a full quota: the next load waits for the read instead.
  }
}
