// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/rich.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// A translated sentence with React nodes in its {slots}, such as a bold name, so the whole sentence stays one message
// and each language puts the node where its words need it.
import { createElement, Fragment, type ReactElement, type ReactNode } from "react";

/** `text` is a message read without vars, so its {slots} are still there; each becomes its node from `nodes`. */
export function rich(text: string, nodes: Record<string, ReactNode>): ReactElement {
  const parts = text
    .split(/\{(\w+)\}/g)
    .map((part, i) => (i % 2 ? (nodes[part] ?? `{${part}}`) : part));
  return createElement(Fragment, null, ...parts);
}
