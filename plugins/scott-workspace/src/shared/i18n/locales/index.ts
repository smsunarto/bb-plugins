// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/locales/index.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The catalog: English, the source yoji translates from. Its keys are the Key type.
import type { Message } from "../types";
import en from "./en";

export type { Message, Plural } from "../types";
export type Key = keyof typeof en;
export type Catalog = Record<Key, Message>;
/** One area of a catalog, typed by its English file, so a translation can't drop or invent a key. */
export type Area<T> = { [K in keyof T]: Message };

export const catalogs = { en: en as Catalog };
