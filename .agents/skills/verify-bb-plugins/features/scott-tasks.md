# Tasks

`scott-tasks` serves the older `bb tasks` CLI. New work uses [`bb linear issue`](linear-agent.md). Linear provides the task UI. Verify that the plugin runs before checking for missing controls. A disabled plugin would also hide them.

## CLI and plugin checks

Run the [doctor](../SKILL.md#doctor) with `--plugin scott-tasks`. Use the isolated instance's wrapper for every command.

The instance mirrors live's `linear` backend, where the commands below are refused. Switch to local storage first; it never reaches Linear.

```bash
"$TB" plugin config scott-tasks set backend local
"$TB" plugin list --json | jq -e '.plugins[] | select(.id == "scott-tasks") |
  .enabled and .status == "running" and .app.hasApp == false and .app.bundle == null'
"$TB" tasks list
"$TB" tasks list --json | jq -e '.tasks | type == "array"'
"$TB" tasks project list --json
```

An empty instance prints `No tasks.`. For the following checks, use an unused project prefix. If `VER` already exists, substitute a fresh prefix throughout. Stop if creation fails. Record the returned tracker project ID and task key for cleanup and readback.

```bash
"$TB" tasks project create --name verify-tracker --prefix VER --json | jq -er .project.id
"$TB" tasks create --project VER --title "Verify task one" --priority high --json | jq -er .task.key
"$TB" tasks update VER-1 --status todo
"$TB" tasks show VER-1 --json | jq -e '.task.status == "todo" and .task.priority == "high"'
"$TB" tasks list --project VER --json | jq -e 'any(.tasks[]; .key == "VER-1")'
```

## Check that bb has no Tasks UI

1. Open `$URL` and wait for sidebar navigation. Inspect the rail and its **More** menu. Neither has a **Tasks** entry or badge. Confirm `[data-sidebar-navigation-item="scott-tasks/tasks"]` has zero matches.
2. Create a disposable bb project and register the [free local fake agent](../SKILL.md#free-agent-turns). Write the reply below before spawning the thread. Use only `acp-verify-fake`. Replace the project and thread placeholders with the bb project ID and the returned thread ID.

   ```bash
   printf 'Here is the task\n\n::task{key="VER-1"}\n' > "$EV/reply.md"
   "$TB" thread spawn --project <bb-project-id> --provider acp-verify-fake --prompt hello --json | jq -er '.thread.id // .id'
   "$TB" thread wait <thread-id>
   "$TB" tasks attach VER-1 --thread <thread-id>
   "$TB" tasks threads VER-1
   ```

3. Confirm the thread ID appears in the CLI output. Open `$URL/threads/<thread-id>` and wait for **Here is the task**. The standalone `::task` directive must produce no task card, open button, or task tab. Check the thread header for a linked-task row and thread Info for a **Tasks** section. Both must be absent.
4. Open the right panel and choose **New tab**. Wait for the launcher actions to load. Confirm there is no **Task** action or **Task** tab. In the composer, type `@VER-1` and check that no **Tasks** suggestion group appears. Clear the draft without sending.
5. Save the CLI readbacks and browser snapshots under `$EV`. Captain's own Overview and the Dotfiles plugin have separate **Tasks** sections.

## Cleanup

Detach the fixture with `"$TB" tasks detach VER-1 --thread <thread-id>`. Use only the tracker project ID returned by this run's create command. The RPC deletes the project and its tasks.

```bash
jq -n --arg id "<tracker-project-id>" '{projectId: $id, force: true}' > "$EV/delete-project.json"
"$TB" plugin rpc call scott-tasks deleteProject --input-file "$EV/delete-project.json" --json
"$TB" tasks project list --json
```

Confirm the fixture is gone, then restore the backend with `"$TB" plugin config scott-tasks set backend linear`. Delete the disposable bb project with `"$TB" project delete <bb-project-id> --yes` and restore the original fake-agent configuration as described in [Free agent turns](../SKILL.md#free-agent-turns).
