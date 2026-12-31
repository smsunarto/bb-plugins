# Agent Instructions

One page for everything your agents are told: global instructions, rules, skills, project files, plugin prompts, and MCP servers. Open **Agent Instructions** in the bb nav rail.

- **Preview** shows the exact text an agent gets, for the agent, machine, project, and model you pick.
- **Duplicates** finds skills, instruction lines, and MCP servers you have twice, compares them, and removes the spare copy.
- **Recently deleted** restores skills, rules, and global files, or deletes them for good.
- **Needs attention** appears when something needs you, such as a failed publish or a server that is signed out.
- **Yours** holds Global AGENTS.md, Rules, and Skills. A rule reaches every agent unless you limit it to agents, machines, projects, or models. When the last machine or project a rule is limited to is removed from bb, the rule moves to Recently deleted.
- **Projects** edits a checkout's `AGENTS.md`, `CLAUDE.md`, `.bb/AGENTS.md`, and skills. **Merge with an agent** starts a thread that folds `CLAUDE.md` into `AGENTS.md`.
- **Plugins** shows each plugin's tools, prompts, and skills, and edits those of plugins installed from a local path.
- **MCP** manages the servers connected to bb.

Edits stay on the page until you choose **Save** (Ctrl/⌘ S). Leaving a page with unsaved text asks first.

A click or tap on a link in a text opens it. A web link opens the way bb opens links, and a relative link opens that file here when the page can edit it. To change the words of a link:

- **Mouse:** Shift-click puts the cursor in them, and a drag selects them. Neither opens the link.
- **Keyboard:** the arrow keys move into them.
- **Touch, or to change the address:** choose **Edit as Markdown** in the page's menu.

## Where your instructions live

Global files, rules, and your own skills are plain files owned by the bb server:

```text
<serverDataDir>/plugins/agent-instructions/source/
  instructions/<id>.md     # Global files, published together as <dataDir>/AGENTS.md
  rules/<id>.md            # Scoped rules (YAML frontmatter + Markdown body)
  skills/<name>/...        # Skills (SKILL.md + references/scripts), published to <dataDir>/skills/<name>
  conflicts/<host>-<ts>/…  # Conflict copies from concurrent edits (never published)
```

- **Edit directly with ordinary file tools:** run `bb agent-instructions path` to get the editable folder on your current machine (the server folder on the primary host, or `<daemonDataDir>/plugins/agent-instructions/host-data/mirror/` on remote hosts).
- **Automatic publishing and live UI updates:** the server watches `source/`, updates `<dataDir>/AGENTS.md` and `<dataDir>/skills/<name>`, updates rule delivery for new threads, and refreshes open pages in realtime.
- **Two-way host mirror sync:** every connected non-primary host keeps an editable mirror at `<daemonDataDir>/plugins/agent-instructions/host-data/mirror/` watched via the daemon's native watcher. Edits made in a mirror sync back to the server, publish for new threads, and fan out to other hosts.
- **Conflict safety:** concurrent edits on two machines are never silently lost. The server keeps its version at the canonical path and writes the host's bytes to `conflicts/<host>-<timestamp>/<path>` on the server and all mirrors. `conflicts/` is never published to agents and is listed under **Needs attention** and by the CLI.

### File formats

- **Global files (`instructions/<id>.md`):** plain Markdown works with no frontmatter (`name` defaults to the filename stem, `enabled` defaults to `true`). Optional YAML frontmatter supports `name`, `enabled`, and `order`.
- **Scoped rules (`rules/<id>.md`):** optional YAML frontmatter (`name`, `enabled`, `order`, `when: { hosts, providers, models, projects }`) followed by the rule body. A model is a family word such as `opus`, or an exact model id; patterns with `*` are refused. Combined rule text per thread is capped at 32,768 characters (`bb.agents.configure` limit). A rule file bb can't read reaches no agent and is listed under **Needs attention**.
- **Skills (`skills/<name>/...`):** `SKILL.md` with valid `name` (matching the folder) and `description` frontmatter, plus any supporting files (executable bit preserved). Adding an empty `skills/<name>/.disabled` disables a skill without deleting its files.

## CLI

- `bb agent-instructions path [--host <id>] [--json]` — print the editable folder path on this machine.
- `bb agent-instructions catalog [--json]` — list global docs, skills, and sync conflicts.
- `bb agent-instructions list [--json]` — list scoped rules in delivery order.
- `bb agent-instructions preview [--thread <id>]` — print the rules matching a thread's session.
- `bb agent-instructions publish [--json]` — force republishing `source/` to bb's user tier.
- `bb agent-instructions sync [--host <id>] [--json]` — reconcile `source/` with connected host mirrors (or one specific host).
- Thin file-write helpers remain available: `add`, `remove`, `skill show|create|write|delete`, and `doc show|write|delete`.

## MCP servers

**MCP** lists the servers connected to bb's built-in MCP gateway, which every agent shares. Each server's page turns it or a single tool on and off, signs in or out, and removes it.

**Move to bb** lists servers that an agent's own settings file still defines (Claude Code, Codex, Cursor, Gemini, OpenCode, and a checkout's `.mcp.json`). Moving one connects it to bb, then removes it from those files.

- A copy leaves an agent's settings only once bb's own copy answers. If bb's copy is signed out or failing, the agent keeps its copy.
- bb never copies a header value or token. When a server needs one, the page asks you for it and passes it to the gateway; this plugin does not store it.
- If something else writes an agent's settings, such as a dotfiles manager, remove the server there too, or it comes back.

## Plugin prompts

Each plugin under **Plugins** lists:

- **Tools**: every agent tool bb reports for the plugin. A tool backed by `instructions/tools/<tool>.md` is editable; one that keeps its description in code is read-only.
- **Prompts**: `instructions/*.md` files the plugin reads at runtime.
- **Skills**: `skills/**/*.md`.

**Save** writes the file into the plugin's source directory and reloads the plugin, so new tool descriptions reach agents at once. Agent Instructions' own files are saved without a reload, because it reads them each time it uses them.

### Limits

- Only plugins installed from a local path are editable.
- A save fails if the file changed on disk since you opened it.
- `{{placeholders}}` are filled by the plugin's code. A save that adds or removes one is rejected.
- A tool thread snippet is capped at 4096 characters, the host limit.

### Making a plugin editable

Keep agent text in Markdown and read it with `@bb-plugins/instructions`:

```ts
import { instructionFiles } from "@bb-plugins/instructions";

const files = instructionFiles(import.meta.url);

bb.agents.registerTool({ name: "notes_find", ...files.tool("notes_find"), parameters, execute });
files.read("review-title", { count });
```

Include `instructions/` in the package's `files` list.
