// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/types.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
/** Plural forms of one message, picked by its {count}: English, French, Spanish and German use one and other (French counts 0 as one), Japanese only other. */
export interface Plural {
  zero?: string;
  one?: string;
  two?: string;
  few?: string;
  many?: string;
  other: string;
}

/** A message: text with {name} slots, or its plural forms. */
export type Message = string | Plural;
