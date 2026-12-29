# Agent Instructions

Agent Instructions adds an **Agent Instructions** page to bb's nav rail. Its left sidebar lists **Preview**, **Duplicates**, **Recently deleted**, and **Needs attention** (only when something needs a person), then the groups **Yours** (Global AGENTS.md, Rules, Skills), **Projects**, **Plugins**, and **MCP**. Global files, rules, and skills are plain files in `<dataDir>/plugins/agent-instructions/source/`; the plugin publishes them into bb's user tier (`<dataDir>/AGENTS.md`, `<dataDir>/skills/<name>`) and syncs them two-way with every connected host's mirror. MCP servers are bb's own gateway connections.

## Sub-features

- `ai-nav` opens the page from the nav rail, lists every item in the sidebar, and names the open item in the title bar's `Where you are` trail.
- `ai-preview` shows the text an agent gets for a chosen agent, machine, project, and model, with a `Parts` outline and `Copy all`.
- `ai-global` edits Global AGENTS.md, turns it off and on, and adds, renames, or deletes further global files.
- `ai-rules` lists rules with who reads them, and adds, edits, limits (agents, machines, projects, models), turns off, and deletes one.
- `ai-rules-delivery` sends matching rules to a thread's agent through bb's agent configuration. Its proof is `bb agent-instructions preview` and the agent's prompt.
- `ai-skills` lists your skills, selects several to turn off or delete, creates one, and edits, adds, or deletes a skill's files.
- `ai-save` keeps edits on the page until `Save` or Ctrl/Cmd+S, shows them as a diff, and reverts them.
- `ai-leave` asks before unsaved text is lost, whether the way out is the page's own links, the nav rail, or Back.
- `ai-conflict` compares both versions when the file changed on disk under unsaved text.
- `ai-deleted` restores a deleted rule, skill, or global file, or deletes it for good.
- `ai-attention` lists what only a person can fix: a failed publish, a rule file bb can't read, a two-machine conflict, a skill another plugin also delivers, too much rule text, or an MCP server that is signed out or silent.
- `ai-duplicates` finds skills, instruction lines, and MCP servers held twice, compares skills, and removes the copy you don't keep.
- `ai-projects` lists a checkout's instruction files and skills with the agents that read each, and edits or creates one.
- `ai-merge` starts an agent thread that folds `CLAUDE.md` into `AGENTS.md`.
- `ai-plugins` shows each plugin's tools, prompts, and skills, and edits those of plugins installed from a path. It refuses an edit that drops a `{{placeholder}}`, empties a tool description, or exceeds a thread note's 4,096 characters.
- `ai-mcp` adds, turns off, signs in or out, and removes a server, and turns single tools off.
- `ai-mcp-move` moves servers from an agent's own settings into bb, and takes them out of those settings once bb's copy answers.
- `ai-disk-edit` picks up direct edits of the source folder, publishes them, and refreshes open pages.
- `ai-mirror-sync` syncs `source/` two-way with each connected non-primary host, and keeps concurrent edits under `conflicts/<host>-<timestamp>-<rand>/<path>`.
- `ai-publish` publishes from `Needs attention` or `bb agent-instructions publish`. It reports a `clash` when a user-tier entry it did not create blocks a name.
- `ai-startup-publish` republishes `source/` each time the plugin loads. Drive it with `"$TB" plugin reload agent-instructions` and the plugin's logs.
- `ai-cli-catalog` covers `path`, `catalog`, `sync`, `skill show|create|write|delete`, and `doc show|write|delete`, with `--expect <sha256>` guards.
- `ai-phone` opens on the list, shows one page at a time with a `Back` link, and adds items from the title bar's `New` menu.

## How to get to it (user POV)

- Choose the **Agent Instructions** button in bb's nav rail. The route is `/plugins/agent-instructions/instructions`: Preview on a wide screen, the list on a phone.
- Pages under that route: `preview`, `duplicates`, `deleted`, `attention`, `docs/<doc-id>`, `rules`, `rules/new`, `rules/<rule-id>`, `skills`, `skills/<name>/<path>`, `projects/<project-id>[/<source-id>[/<path>]]`, `plugins/<plugin-id>/tool/<name>`, `plugins/<plugin-id>/file/<path>`, `mcp/add`, `mcp/move`, `mcp/<connection-id>`.
- `projects/at/<host-id>/<encoded folder>/<path>` opens the project that holds that folder; the Dotfiles plugin links this way.
- The CLI is `bb agent-instructions path|sync|list|add|remove|preview|catalog|publish|skill show|skill create|skill write|skill delete|doc show|doc write|doc delete`.
- There is no plugin settings page, and the plugin registers no agent tool.

## Driving it with agent-browser

Set `P="$URL/plugins/agent-instructions/instructions"`.

Preconditions:

- The doctor passes with `--plugin agent-instructions`, and `--plugin at-plugin` too for the plugin prompt recipe.
- The test instance's source folder `$INST/data/plugins/agent-instructions/source/` starts empty (`instructions/`, `rules/`, `skills/`), `catalog --json` has empty `docs`/`skills`/`conflicts`, `list --json` prints `{"rules":[]}`, `$INST/data/AGENTS.md` does not exist, and `$INST/data/skills` is empty. Record that state before any write:

  ```bash
  SRC=$("$TB" agent-instructions path)
  ls -la "$SRC" "$INST/data/skills" "$INST/data/AGENTS.md" 2>&1 | tee "$EV/ai-usertier-before.txt"
  "$TB" agent-instructions catalog --json | tee "$EV/ai-catalog-before.json"
  "$TB" agent-instructions list --json | tee "$EV/ai-rules-before.json"
  ```

  If `$INST/data/AGENTS.md` already exists and is not a link into `$INST/data/plugins/agent-instructions/`, the plugin leaves it alone and reports a `clash`; `ai-doc-edit` cannot then prove publishing.

- The skill-name check and the project page need a project. Create one fixture project with a disposable checkout, and record its id and source id:

  ```bash
  FX="$BB_THREAD_STORAGE/verify/$RUN-fixtures"; mkdir -p "$FX/verify-ai"
  git init -q "$FX/verify-ai" && printf '# verify AGENTS\n' > "$FX/verify-ai/AGENTS.md"
  git -C "$FX/verify-ai" add -A && git -C "$FX/verify-ai" -c user.name=V -c user.email=v@example.invalid commit -q -m init
  "$TB" project create --name verify-ai --root "$FX/verify-ai" --json | jq -r .id
  "$TB" project show <project-id> --json | jq -r '.sources[0].id'   # src_…; .sources[0].hostId is the host
  ```

- **Rule delivery and the edited-prompt check need a free agent.** Register the fake agent from SKILL.md **Free agent turns** (provider `acp-verify-fake`) and a fixture thread on it as [Source Control](source-control.md) **Free local agent** and **Fixture project and thread** describe. With `printf '{{ECHO}}\n' > "$FX/reply.md"` its reply quotes every prompt block bb sent, so `thread output` shows what the agent received.
- **MCP recipes need servers that are not real.** Run a small HTTP MCP server of your own on `127.0.0.1` and connect only that. To test moving, write the server into the instance's own `$INST/home/.claude.json` and `$INST/home/.codex/config.toml`; confirm with `readlink -f` that both resolve under `$INST` first.

Recipes:

- **Direct on-disk edit (`ai-disk-edit`).**
  - Get the folder with `SRC=$("$TB" agent-instructions path)`.
  - Write `$SRC/instructions/shared.md`, `$SRC/rules/disk-rule.md` (with `when.providers: ["acp-verify-fake"]`), and `$SRC/skills/disk-skill/SKILL.md` directly with plain shell/file writes (no `bb agent-instructions` write call).
  - Wait ~500 ms for the watcher debounce and publish, then verify:
    - `cat "$INST/data/AGENTS.md"` matches `shared.md`.
    - `cat "$INST/data/skills/disk-skill/SKILL.md"` matches `disk-skill/SKILL.md`.
    - `"$TB" agent-instructions preview --thread <tid>` shows `disk-rule.md`'s text, and a new turn on `<tid>` receives the updated global doc, rule, and skill.
    - An open page updates live without a reload; one with unsaved text shows the conflict banner described under **Conflict**.
  - Clean up these fixture files from `$SRC` before proceeding to the UI recipes if you want a clean starting state.
- **Two-host mirror sync (`ai-mirror-sync`).**
  - With a second enrolled host connected to the test server, run `MIRROR=$("$TB" agent-instructions path --host <host2>)`.
  - Confirm a file written in `$SRC` arrives in `$MIRROR`, and a file edited in `$MIRROR` flows back to `$SRC`, updates `<dataDir>/AGENTS.md` / `<dataDir>/skills/`, and reaches a new thread's prompt.
  - Edit the same file concurrently on both `$SRC` and `$MIRROR` (while offline or before `"$TB" agent-instructions sync --host <host2>`): verify the server version stays at the canonical path and the host's bytes are preserved under `conflicts/<host>-<timestamp>-<rand>/<path>`.
- **Open from the nav rail (`ai-nav`).** Run `agent-browser --session "$RUN" open "$URL"`, `agent-browser --session "$RUN" wait 'button[aria-label^="New thread"]'`, and `agent-browser --session "$RUN" find role button click --name "Agent Instructions" --exact`.
  - The sidebar is nav `Agent instructions` with links `Preview`, `Duplicates`, and `Recently deleted`, then regions `Yours`, `Projects`, `Plugins`, and `MCP`. Each region's button of the same name folds it. A long group ends in `<N> more`. A row with a page and rows of its own is a link beside a button `Open <name>` or `Close <name>`. Arrow keys, Home and End move through headers and rows; Left and Right fold them.
  - `Open Rules`, `Open Skills`, `Open <project>`, and a plugin's own row unfold their children.
  - The page region is named `Agent Instructions`; its title is nav `Where you are`.
- **Preview (`ai-preview`).** Open `"$P/preview"`. Comboboxes `Agent`, `Machine`, `Project`, and `Model` choose the thread; nav `Parts` lists each part with its size, and clicking one scrolls to it. Change `Agent` and compare the text with `"$TB" agent-instructions preview --thread <tid>` for a thread of that agent.
- **Edit and publish (`ai-global`, `ai-save`).**
  - Open `"$P/docs/<doc-id>"` (id from `"$TB" agent-instructions catalog --json`). Choose `More`, then `Edit as Markdown`, so `fill` works on the plain textarea.
  - Fill it. The bar under the text reads `Unsaved changes`, with `Show what changed`, `Revert`, and `Save`, and the sidebar row gains a dot. `Show what changed` replaces the text with a diff.
  - `press Control+s`. The bar leaves. Prove the side effect:

    ```bash
    cat "$SRC/instructions/<doc-id>.md"
    readlink "$INST/data/AGENTS.md"     # plugins/agent-instructions/agents-md/<sha>.md
    cat "$INST/data/AGENTS.md"
    "$TB" agent-instructions doc show <doc-id>
    ```

  - The title bar's switch `Global AGENTS.md on` turns it off; with no other global file, `test -e "$INST/data/AGENTS.md" || echo gone` prints `gone`. `More` holds `New global file`, and with several files `Rename` and `Delete`.
- **CLI doc edit (`ai-cli-catalog`).**

  ```bash
  DSHA=$("$TB" agent-instructions doc show <doc-id> --json | jq -r .sha256)   # keys: content, enabled, executable, id, name, sha256, size
  "$TB" agent-instructions doc write <doc-id> --content "VERIFY-AI global line from CLI" --expect "$DSHA"
  # "<doc-id>: saved as revision N, sha256 …" then "Published for new threads"
  cat "$INST/data/AGENTS.md"          # VERIFY-AI global line from CLI
  ```

  An open unmodified editor refreshes live via `sourceChanged`.

- **Leaving (`ai-leave`).** With unsaved text, click a sidebar link, press Back, or click another nav-rail button. Dialog `Discard changes to <name>?` offers `Keep editing` and `Discard`. `Keep editing` returns to the text; `Discard` goes on to where you were heading. For the rail and Back, bb leaves first and the page comes back to ask.
- **Conflict (`ai-conflict`).** With unsaved text, edit the same file on disk. The banner reads `This file changed on disk after you started editing.` (or `This file was deleted on disk while you edited it.`), radios `Write` and `Compare` switch between your text and the diff, and `Discard mine` and `Overwrite with mine` settle it. Keep a rule's or skill's frontmatter intact in the disk edit, or the file becomes unreadable instead.
- **Rules (`ai-rules`).**
  - Open `"$P/rules"` and choose `New`, or open `"$P/rules/new"`. Textbox `Name`, comboboxes `Agents`, `Machines`, `Projects`, and `Models`, and textbox `What it says` appear. Nothing is written until `Save`.
  - Type in a combobox to filter and press Enter to add a chip; an empty field means every agent, machine, project, or model. `Models` takes a family word such as `opus` or an exact id.
  - After `Save` the route ends in the new rule's id. `"$TB" agent-instructions list --json` and `$SRC/rules/<id>.md` hold it.
  - The title bar has `Preview` (opens Preview for a thread this rule reaches), switch `<name> on`, and `More` → `Delete`, which moves the rule to Recently deleted without asking.
  - CLI twin: `"$TB" agent-instructions add --name verify-cli --model opus VERIFY cli rule` prints `Added rule_…`; `remove <rule-id>` prints `Removed <rule-id>`. `add --host here x` outside a thread fails with `"here" only works inside a bb thread`.
- **Rule delivery (`ai-rules-delivery`).** `"$TB" agent-instructions preview --thread <unseen-id>` fails with `No agent session seen for <id> since this plugin loaded (Send the thread a message, then retry.)`. With the rule scoped to the free agent, send the free-agent thread a message (`"$TB" thread tell <tid> "rule check"` and `thread wait`). Then `"$TB" agent-instructions preview --thread <tid>` prints `host <host> · provider verify fake (local, no model) · model acp-default · project <name>` and `VERIFY rule text`, and `"$TB" thread output <tid>` shows the agent received `The following dynamic instructions come from the BB plugin "agent-instructions":` followed by `VERIFY rule text`.
- **Skills (`ai-skills`).**
  - Open `"$P/skills"`. Each row has checkbox `Select <name>`, a link, and switch `<name> on`. Selecting any shows a bar that turns off or deletes all of them.
  - `New` opens dialog `New skill` with `Name`, `When to use it`, and `Create`. It refuses a bad or taken name, an empty description, and a name that would hide a skill bb already delivers, and stays open with the reason.
  - A skill's page has textbox `Description`, its text, and its files as links. `More` holds `New file`, `Delete this file`, and `Delete skill`.
  - Prove a change with `readlink "$INST/data/skills/<name>"`, which names a new tree sha after each save, and `"$TB" skill list --json`.
  - Turned off, `$SRC/skills/<name>/.disabled` exists and `$INST/data/skills/<name>` does not.
- **CLI skill edit and conflict (`ai-cli-catalog`, `ai-conflict`).**

  ```bash
  "$TB" agent-instructions skill show verify-skill --json | jq -c 'del(.content)'   # skill, path, sha256, size, executable, treeSha, files
  SHA=$("$TB" agent-instructions skill show verify-skill --json | jq -r .sha256)
  "$TB" agent-instructions skill show verify-skill > "$EV/skill.md" 2>/dev/null; echo "CLI edit" >> "$EV/skill.md"
  "$TB" agent-instructions skill write verify-skill SKILL.md --content "$(cat "$EV/skill.md")" --expect "$SHA"
  # "verify-skill/SKILL.md: saved as revision N, sha256 …, tree sha256 …" then "Published for new threads"
  echo "second CLI edit" >> "$EV/skill.md"
  "$TB" agent-instructions skill write verify-skill SKILL.md --content "$(cat "$EV/skill.md")" --expect "$SHA"; echo "exit $?"
  # "SKILL.md changed since you opened it (Run `show` again, merge your change, and pass its sha256 to --expect)", exit 1
  ```

  - A new file takes `--expect new`; a tree sha is refused (`… was deleted (Run `show` again …)`). `SKILL.md` content without YAML frontmatter is refused with `SKILL.md: SKILL.md has no YAML frontmatter`.
  - `--file` needs `--host <host-id>` outside a thread (and refuses overriding `--host` inside a thread). Prefer `--content` here.

- **Recently deleted (`ai-deleted`).** Open `"$P/deleted"`. `Restore <name>` brings an item back and publishes it. `Delete <name> for good` asks once more, then forgets it. A rule deleted because its last machine or project left bb says so beside its name.
- **Needs attention (`ai-attention`).** Write `$SRC/rules/broken.md` with `models: ["gpt-*"]` under `when`. The sidebar gains `Needs attention`, and the page says `rules/broken.md can't be read, so no agent follows it.` with `Details` and `Copy path`. Remove the file and the line leaves.
- **Duplicates (`ai-duplicates`).** Put the same `SKILL.md` in `$SRC/skills/<name>/` and the fixture project's `.agents/skills/<name>/`, and one shared line in both `AGENTS.md` files. Open `"$P/duplicates"`.
  - Region `Skills` shows the pair with `Compare` when they differ, `Keep the other one`, which swaps the side that goes, and `Remove the copy of <name>`. Region `Instructions` does the same per line.
  - Removing a project's skill deletes its folder from the checkout, after a dialog that names the project.
- **Publish (`ai-publish`).** Run `"$TB" agent-instructions publish`.
  - It prints `Published skills: N added, N updated, N removed, N unchanged` and `Global instructions: published|updated|unchanged|not published: no enabled global instructions`, and exits 0.
  - A failed publish shows on `attention` as `Could not publish, so agents read the last version.` with `Publish again`. A clean one leaves nothing there.
- **Projects (`ai-projects`).** Open `"$P/projects/<project-id>"`. Combobox `Checkout` picks the machine and folder. `Read every time` lists `AGENTS.md`, `CLAUDE.md`, and `.bb/AGENTS.md` with the icons of the agents that read each; a missing one is `Create <name>`. `Skills` lists the checkout's own. `New` adds a file. After `Save`, `cat` the file in the fixture checkout.
- **Merge (`ai-merge`).** With both `AGENTS.md` and a `CLAUDE.md` that says more than `@AGENTS.md`, the project page offers `Merge with an agent`. It starts a real thread on the project's default provider, so a signed-in agent costs a turn. While it runs, the page reads `An agent is merging CLAUDE.md into AGENTS.md.` with `Open thread`. On an instance with no signed-in agent the thread ends in `error`, and `Merge with an agent` comes back beside `Open thread`.
- **Plugin prompts (`ai-plugins`).** This uses at-plugin's `instructions/installed-plugin.md`, which has placeholders `{{name}}` and `{{pluginId}}`.
  - Confirm the write lands in the test copy and keep the original: `SP=$("$TB" plugin source at-plugin | sed -n 's/^ *resolved: path://p')` must be under `$INST/src`; stop if it is not. `cp "$SP/instructions/installed-plugin.md" "$EV/installed-plugin.orig.md"`.
  - Open `"$P/plugins/at-plugin/file/instructions/installed-plugin.md"`. Placeholders are highlighted in the text. Deleting one shows `Missing {{name}}, which the plugin fills in.` with `Put it back`, and `Save` stays disabled until it is back.
  - A good save writes the file and reloads the plugin; a failed reload says so with `Reload <plugin>`. On the free-agent thread, insert a plugin pill and send ([Installed Plugin Mentions](at-plugin.md) **Resolve on send**) to see the edited text reach the agent. Restore the file and confirm `diff` is empty.
  - A tool page (`"$P/plugins/source-control/tool/source_control_share_change"`) has links `Description` and `Thread note`. A tool whose description lives in code, and every plugin not installed from a path, is read-only and says why.
- **MCP (`ai-mcp`).** Open `"$P/mcp/add"`. Fill `Address` and `Name`, choose a radio in `Sign-in` (`In the browser`, `Token`, `None`), and choose `Add server`. The server's page lists its address, sign-in, projects, and tools, each with a switch. `More` → `Remove from bb` asks first. `"$TB"` gateway connections show the same servers.
- **Move to bb (`ai-mcp-move`).** With a server in the instance's agent settings, the sidebar's `MCP` header offers `Move <N> to bb`. Open `"$P/mcp/move"`, keep the servers you want checked, and choose `Move <N> to bb`. A server whose settings hold a header asks for the value in dialog `Token for <name>`. After `Moved`, the server is gone from `$INST/home/.claude.json` and `config.toml`, and the rest of each file is unchanged. A server whose bb copy needs a sign-in keeps its old copy and offers `Sign in`.
- **Phone layout (`ai-phone`).** Use `scripts/phone-shot.ts` and `scripts/phone-layout.ts`. The first page is the list, titled `Agent Instructions`, with `New` (`New rule`, `New skill`, `Add MCP server`). Every other page has a `Back` link. `phone-layout.ts` may report a link inside edited text as a small tap target; that is text, not a control.
- **Proof.** Before and after each write, run `agent-browser --session "$RUN" screenshot "$EV/ai-<state>.png"`, `ls -la "$INST/data/skills" "$INST/data/AGENTS.md" > "$EV/ai-usertier-<state>.txt" 2>&1`, and `"$TB" agent-instructions catalog --json > "$EV/ai-catalog-<state>.json"`.
- **Cleanup.**
  - Delete fixture skills, global files, and rules, then delete each for good on `deleted`. Clear fixture files under `$SRC/conflicts/`.
  - Run `"$TB" agent-instructions publish`. `ls -la "$INST/data/skills" "$INST/data/AGENTS.md"` must match `$EV/ai-usertier-before.txt` apart from directory timestamps.
  - Restore at-plugin's prompt file, remove the fixture MCP servers and agent settings, and stop your MCP server.
  - Run `"$TB" project delete <project-id> --yes`, then remove `$FX`.

## Gotchas

- Publishing writes into the test instance's data dir, `$INST/data`, never live's. It creates relative links `skills/<name>` and `AGENTS.md` that point into `$INST/data/plugins/agent-instructions/`. Never run these recipes against a bare `bb`: live's catalog holds every real skill and its global text.
- A user-tier entry the plugin did not make blocks its name: `Needs attention` lists it, and `publish` exits 1 with `… already exists and this plugin did not make it, so it was left alone`. This is correct behavior, not a gap.
- The skill-name check lists skills through a project, so with no project it silently allows any name. Create the fixture project first.
- `conflicts/` files are synced across hosts for easy merging and are left out of `AGENTS.md`, rules, and published skills.
- `preview` in the CLI only knows sessions seen since the plugin last loaded. A `plugin reload` or bb restart clears them. The Preview page needs no session.
- bb's nav rail has a `More` button too, so `find role button click --name "More"` can open the wrong menu. Click the last `button[aria-label=More]` in the document.
- Text fields default to rich text, a contenteditable `textbox`. `fill` is reliable only after `More` → `Edit as Markdown`.
- Opening `Duplicates` or `Move to bb` reads the agents' settings files on every connected machine, so the first load can take a few seconds.
- Saving a plugin prompt writes into whatever directory bb loads the plugin from, then reloads it. Check `"$TB" plugin source <id>` resolves under `$INST/src` first, or the edit lands in a real checkout. Until the file is restored, the doctor's "copy matches the checkout" check fails for that plugin.
