---
name: diffs
description: Use when an app uses @pierre/diffs to render or edit code files, diffs,
  patches, merge conflicts, or CodeView review surfaces, including React,
  workers, annotations, selection, and custom Shiki languages or themes.
---

# `@pierre/diffs`

Use `@pierre/diffs` to render syntax-highlighted files and diffs. Use its optional editor and worker entries for those capabilities.

## Install

```bash
bun add @pierre/diffs
```

Install `react` and `react-dom` when the app uses the React entry.

## Select an API reference

| Surface                                                      | Reference                                              |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| Root components, parsing, and file extension APIs            | [Core API](references/api-core.md)                     |
| Languages, themes, highlighter state, and streams            | [Highlighting API](references/api-highlighting.md)     |
| Renderers, managers, DOM helpers, comparisons, and constants | [Low-level rendering API](references/api-rendering.md) |
| Shared data, option, render, selection, and editor types     | [Shared types](references/api-types.md)                |
| `@pierre/diffs/react`                                        | [React API](references/api-react.md)                   |
| `@pierre/diffs/edit`                                         | [Editor API](references/api-editor.md)                 |
| `@pierre/diffs/worker` and worker scripts                    | [Worker API](references/api-worker.md)                 |

## Select a recipe

| Task                               | Recipe                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------ |
| Render a file or diff in React     | [Render with React](references/recipe-react.md)                          |
| Build a virtualized review surface | [Use CodeView](references/recipe-code-view.md)                           |
| Edit a React surface or CodeView   | [Edit with React](references/recipe-edit-react.md)                       |
| Highlight through a worker pool    | [Use workers](references/recipe-workers.md)                              |
| Add line annotations and selection | [Add annotations and selection](references/recipe-annotations.md)        |
| Register a Shiki language or theme | [Register custom highlighting](references/recipe-custom-highlighting.md) |
