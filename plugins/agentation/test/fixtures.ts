import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { installDom } from "@bb-plugins/testing";

import type { Annotation, StoredAnnotation } from "../lib/afs.ts";

/** Install jsdom with Radix-compatible Event constructors and a matchMedia stub. */
export function installAgentationDom(): void {
  installDom();
  const jsdomWindow = window as unknown as {
    Event: typeof Event;
    CustomEvent: typeof CustomEvent;
  };
  Object.assign(globalThis, { Event: jsdomWindow.Event, CustomEvent: jsdomWindow.CustomEvent });
  window.matchMedia ??= (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

/** Run a test file in an isolated bun child process when its module mocks must not leak. */
export function runIsolatedChildTest(envVar: string, metaUrl: string, label: string): boolean {
  if (process.env[envVar]) return false;
  test(label, () => {
    const child = spawnSync(process.execPath, ["test", fileURLToPath(metaUrl)], {
      env: { ...process.env, [envVar]: "1" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(child.status, child.stderr).toBe(0);
  });
  return true;
}

export function makeAnnotation(overrides: Partial<Annotation> = {}): Annotation {
  return {
    id: "ann_1",
    comment: "The label wraps at 320px",
    elementPath: "body > main > button.cta",
    timestamp: 1_760_000_000_000,
    x: 40,
    y: 200,
    element: "button",
    ...overrides,
  } as Annotation;
}

export function makeStoredAnnotation(
  overrides: Partial<Omit<StoredAnnotation, "bb">> & {
    bb?: Partial<StoredAnnotation["bb"]>;
  } = {},
): StoredAnnotation {
  const { bb, ...rest } = overrides;
  return {
    id: "ann_1",
    comment: "The Dismissed filter label is clipped",
    element: "button",
    elementPath: "main > button",
    timestamp: 1,
    x: 10,
    y: 20,
    sessionId: "ses_1",
    status: "pending",
    kind: "feedback",
    thread: [],
    bb: {
      route: "/settings",
      routeLabel: "Settings",
      threadId: null,
      projectId: null,
      pluginId: null,
      surface: null,
      ...bb,
    },
    createdAt: "2026-10-23T00:00:00.000Z",
    updatedAt: "2026-10-23T00:00:00.000Z",
    resolution: null,
    seq: 1,
    ...rest,
  } as StoredAnnotation;
}
