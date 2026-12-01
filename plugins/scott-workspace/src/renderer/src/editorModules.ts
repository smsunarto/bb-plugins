// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/editorModules.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// yoji loaded the editor in its own chunk. bb builds a plugin's app as one file with no code splitting, so the editor
// is imported directly and `use()` answers at once.
import * as TaskNotes from "./TaskNotes";

export const taskNotesModule = { use: (): typeof TaskNotes => TaskNotes };
