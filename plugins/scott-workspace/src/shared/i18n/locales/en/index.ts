// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/locales/en/index.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import time from "./time";
import tasks from "./tasks";
import shell from "./shell";
import settings from "./settings";

/** English: the source every other catalog translates, and the fallback for a key one lacks. */
export default { ...time, ...tasks, ...shell, ...settings };
