import { installDom } from "@bb-plugins/testing";

import type { StoredAnnotation } from "../lib/afs.ts";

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
