# Devin

**Run [Devin](https://devin.ai/cli) in a bb thread, locally or on a Devin Cloud VM.**

Choose **Devin** once in the provider picker. Local threads run the signed-in
CLI on the checkout machine. On a personal bb with external session support,
**Cloud** uses the bb server’s connection to Devin. Cloud work stays available
on a phone or desktop when the checkout machine is offline.

## Install

```sh
bb marketplace add git:github.com/smsunarto/bb-plugins
bb plugin install devin
```

For local threads, install the [Devin CLI](https://cli.devin.ai/docs) and
run `devin auth login` on each machine you want to use.

## Connect Devin Cloud

1. On a single-owner bb, open **Settings → Devin**. The server holds one
   connection. Use a [personal access token](https://docs.devin.ai/api-reference/personal-access-tokens)
   from **Devin API → PATs** in the workspace you want to sync. A token has
   your account permissions. Use only the secret setting to supply it.
2. If the suggested workspace is wrong or absent, enter the workspace’s
   `org-` identifier. The server verifies your identity and workspace. It
   refuses to merge data from a different account or workspace.
3. Run `bb devin status` to check connectivity and pending operations.
   Use `bb devin sync` to retry or reconcile the whole workspace. If the
   import project is missing, restore the same private project before retrying.

The server discovers sessions you started, sessions assigned to you and
runs of automations you own. It needs session view and management permissions
and permission to view automations. The optional **Limit sync to sessions**
setting takes comma-separated `devin-` IDs on a fresh test connection.
It also disables new Cloud jobs.

## Work with a session

- **Start in bb.** Switch on **Cloud** in the draft before sending, or use
  `bb thread spawn --project <id> --provider devin-cloud --prompt <text>`.
  Each draft has its own switch. The new thread stays in that project. If
  the project has a Git remote, bb checks the repository against Devin’s
  choices before sending. With no remote, Devin uses its workspace defaults.
- **Start elsewhere.** New and historical jobs arrive in the private
  **Devin Cloud** project. Opening a thread or searching history sends
  no prompt. The plugin uses [ACP v2](https://docs.devin.ai/api-reference/acp)
  for live work and REST v3 to reconcile messages, access and archives.
  Devin labels the live interface unstable.
- **Reply or steer.** Send text in the native composer. Follow live tools,
  answer questions and review permissions in the timeline. A blocked job
  may just need a normal reply. When a decision is answered elsewhere,
  bb withdraws it. Check the original in Devin before clearing a delivery
  warning or retrying a message.
- **Stop.** Interrupt the foreground run. Background tasks can continue.
  The thread keeps the same session ID. Start a new thread if you need
  a fresh context.
- **Settle.** This archives the job and its descendants in Devin and puts
  running members of that tree to sleep, including children outside bb.
  Use Undo from any connected client within ten seconds, or run
  `bb devin undo --operation <id>` with the operation ID from status.
  Reopening later unarchives only the selected job. Work resumes on a new
  prompt.

With GTD Sidebar, unarchived finished jobs stay in Next Action until manually
settled. An archive or reactivation in Devin updates the same bb thread.
Reassignment away from you pauses sync and keeps previously authorized
history in Settled if you can still view the job. Losing access removes that
history from bb.

## Local and legacy CLI behavior

On older bb releases without external session support, Cloud still runs
`devin acp --cloud` through the checkout machine. Its one-shot switch expires
after ten minutes. Existing CLI Cloud threads retain their original target.
The following model and mode settings apply to CLI threads.

### Models

Devin lists its models in no particular order, so the plugin orders the
picker. It starts with Fusion pairs whose primary is the latest Astra or
Sol, paired with the highest SWE-2 reasoning level that Devin actually
offers for that primary. Other Fusion pairs are omitted. The reasoning
selector controls the primary model independently. The sidekick's fixed
effort stays in the model name. A standalone SWE-2 effort is not assumed to
be available in Fusion.

Next come the latest Astra, Fable, Sol, Opus, and SWE, then Adaptive
(Devin's automatic model router), then the remaining models grouped by
vendor (Anthropic, OpenAI, others), largest to smallest and newest to
oldest.

### Fast

bb's fast toggle sets Devin's Speed option for the turn.

### Permissions and modes

Each bb permission mode runs Devin in one of its own modes:

- **Accept Edits** runs Devin in Code mode, which approves workspace edits
  and asks bb for everything else.
- **Auto** runs Devin in Smart mode, which approves what Devin judges safe
  and asks bb for the rest.
- **Full** runs Devin in Bypass mode and approves every Devin tool request.

bb's **Plan** action (`/plan`) runs that turn in Devin's Plan mode. The next
turn returns to the permission mode's Devin mode. A mode picked in the
**Agent options** menu, such as Ask, holds until the permission mode changes
or a plan turn is sent.

## Known limits

- Attach files in Devin. bb sends text to the server-backed Cloud provider.
  Use Open in Devin for interaction types that bb cannot represent safely.
- REST can recover chat history. Tool detail depends on what Devin replays
  or streams for that session.

- `devin acp --cloud` can answer the prompt before it streams Devin's final
  message. The plugin holds the end of a Cloud turn for up to 1.5 seconds so
  that message still lands in the turn, which is why a Cloud turn shows as
  running a moment after Devin's last reply.
- Cloud threads use Devin Cloud's default model. The bb model picker applies
  to local threads.
- bb's thread rename stays in bb. The SDK's ACP bridge has no way to pass a
  rename to Devin's session.

## Develop

```sh
bun run typecheck
bun run test
bun run build
```
