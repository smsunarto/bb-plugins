// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/locales/en/settings.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how. Only the keys the task views use; the tags strings no longer mention sessions.
export default {
  "settings.cancel": "Cancel",
  "settings.delete": "Delete",
  "settings.keys": "Keyboard shortcuts",
  "settings.notifications": "Notifications",
  "settings.rename": "Rename",
  "settings.tags.desc":
    "Tags group tasks. Renaming or deleting one updates every task that uses it.",
  "settings.tags.new": "New tag",
  "settings.tags.name": "Name",
  "settings.tags.tasks": "Tasks",
  "settings.tags.reorder": "Reorder {name}. Option and arrow keys move it.",
  "settings.tags.colorOf": "Color of {name}",
  "settings.tags.color": "Tag color",
  "settings.tags.colorN": "Color {n}",
  "settings.tags.placeholder": "Tag name",
  "settings.tags.renameName": "Rename {name}",
  "settings.tags.renameHint": "Rename  ↵",
  "settings.tags.deleteName": "Delete {name}",
  "settings.tags.newName": "New tag name",
  "settings.tags.empty": "No tags yet.",
  "settings.tags.deleteLabel": "Delete tag {name}",
  "settings.tags.deleteTitle": "Delete tag “{name}”?",
  "settings.tags.removeTasks": {
    one: "It will be removed from {count} task. The task stays.",
    other: "It will be removed from {count} tasks. The tasks stay.",
  },
  "settings.tags.unused": "No task uses it.",
  "settings.tags.undoKey": "You can undo this with {key}.",
};
