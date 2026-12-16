# Inline UI reference

Write one statement per line. Bind inputs to state like `$x = 8`, declare a value with `name = expr` or a function with `f = (a, b) => expr`. Bare expressions render. Named arguments go last, as in `Slider($n, 0, 10, label: "N")`.

Use JS expressions, arrays, objects, string interpolation, map/filter/find/join/length, round, fmt, sum, min, max, abs, entries, sqrt, floor, ceil, clamp and range. For dependent inputs use a top-level `Watch($x, Set($y, v))`. Components accept `visible: condition`. Use `checks: [...]` for validation. See `ui_examples(["recipes"])` for patterns and rules.

## Components

`?` marks an optional argument. Where supported, tone can be neutral, good, warn, bad or info.

{{components}}

Actions run in list order. A picked Send puts its text in the user's draft.

{{actions}}

{{sharing}}

Common icons include Check, X, Plus, Copy, Trash2, Download, ExternalLink, Play, Search, Settings, FileText, AlertTriangle, Info, Lock, Bug and GitBranch.

## Data

Load(path) reads JSON, CSV, TSV or JSONL from the workspace, "$BB_THREAD_STORAGE/x.json" or /tmp. It reads other files as text. Use Snippet for file excerpts and Image for local screenshots. Copy outside files into thread storage. Never retype values a file or command holds. When a Table, Chart or Metric uses other numbers, give `source:` as "illustrative", "user-provided" or a URL.

Use `ui_examples(["app"])` for offline HTML pages with custom visualizations, simulations or games. Run `check_ui` on blocks with inputs, Load, Snippet, local media or apps. Inspect complex geometry and apps with `preview_ui`.
