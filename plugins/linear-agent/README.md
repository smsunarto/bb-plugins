# Linear Agent

Installs bb into a Linear workspace as an agent app (OAuth `actor=app`), so the workspace can delegate issues to bb or @mention it. Each Linear agent session starts a bb worktree thread, and the thread's progress streams back into the session.

- **Install:** `bb linear install` prints the authorize URL. bb's OAuth callback stores the workspace's tokens and the app user's id.
- **Tokens:** access tokens last 24 h. A schedule refreshes them two hours ahead and persists each rotated refresh token. A failing refresh shows in `bb linear status`.
- **Webhooks:** Linear sends webhooks to a [Hookdeck](https://hookdeck.com/docs) Source. The plugin creates its own CLI connection on that Source and runs `hookdeck listen` on it, which forwards each event to a listener the plugin owns on a loopback port. bb is never exposed to the internet. The listener checks Linear's HMAC signature and the timestamp window, drops redeliveries, and writes each event to a SQLite log before answering 200. Each time the tunnel connects, the plugin asks Hookdeck to redeliver what it dropped while no CLI was connected.
- **Sessions:** a scheduler works through the event log. For each session it posts a `thought` at once, starts a thread in the team's bb project, links the thread from the session, and moves the issue to the team's first started state. The thread's tool calls, reasoning, replies and pull request then show in Linear. See [Agent sessions](#agent-sessions).

- **Conversation:** a reply in the Linear session reaches the bb thread, Linear's stop request stops it, and a question the bb agent asks shows in Linear and is answered from there. Requests for credentials or permissions never leave bb. See [Conversation](#conversation).

Plans are not handled yet.

## Commands

| Command                                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bb linear install`                                     | Prints the URL a Linear workspace admin opens to install bb. The URL works once and expires after 15 minutes.                                                                                                                                                                                                                                                                                                                             |
| `bb linear status [--events N] [--sessions N] [--json]` | Shows whether the plugin is configured, the callback URL, the listener, the Hookdeck tunnel and its Source URL, the installed workspace with token expiry and refresh state, the last N webhook events with their delivery delay, the acknowledgement lag, the last Hookdeck replay, and the last N agent sessions (active first) with issue, thread, state, last activity time, and the writes Linear has not confirmed yet (`pending`). |
| `bb linear whoami [--workspace <urlKey>]`               | Calls Linear's `viewer { id name }` as the app, to check that the token works.                                                                                                                                                                                                                                                                                                                                                            |

## How a webhook reaches bb

```
Linear ──HTTPS──▶ Hookdeck Source (hkdk.events/…)        acknowledges Linear at once
                      │ queue, retries
                      ▼
               hookdeck listen  (run by the plugin; outbound websocket to Hookdeck)
                      │ http://127.0.0.1:<webhookPort>/linear/webhook
                      ▼
               plugin listener: signature → dedupe → 7-day check → SQLite → 200
                      │
                      ▼
               session worker → thought, bb thread, links, issue state
               thread mirror  → actions, thoughts, response / error
```

Before each start, the plugin makes sure the connection `bb-linear-agent` (or `hookdeckConnection`) runs from the Source to a CLI destination at `/linear/webhook`, through Hookdeck's API ([API reference](https://hookdeck.com/docs/api)). It reads first, and creates only what is missing (`POST /connections`, the request `hookdeck listen` itself sends when it creates a connection). It never changes an existing connection or destination. It then runs `hookdeck listen <webhookPort> <source> <connection>` without `--path`, so the CLI listens on that connection only and forwards to its destination's path. It never chooses among the Source's other CLI connections and never changes their paths.

Hookdeck's CLI destination was chosen because it is the only Hookdeck delivery mode that needs no public endpoint on bb's side ([CLI: listen](https://hookdeck.com/docs/cli/listen), [Test and debug on localhost](https://hookdeck.com/docs/use-cases/test-debug-localhost)). Hookdeck forwards the original headers and body ([Destinations](https://hookdeck.com/docs/destinations)), so Linear's own signature still verifies.

**Limits to know:**

- **The CLI must be connected.** While no `hookdeck listen` is connected, Hookdeck stores each request but creates no event (`CLI_DISCONNECTED`), and nothing is delivered later on its own ([Events received while you are not listening](https://hookdeck.com/docs/cli/listen#events-received-while-you-are-not-listening)). Retry or replay those requests from the Hookdeck dashboard. `bb linear status` shows whether the tunnel is connected.
- **Missed deliveries are redelivered on reconnect.** Each time `hookdeck listen` connects, the plugin lists the Source's requests since its last sweep (at most 7 days back) and retries, through `POST /requests/{id}/retry` limited to its own connection, each one whose ignored event on that connection has the cause `CLI_DISCONNECTED`. A retry counts only when Hookdeck's answer holds an event for that connection; otherwise it is tried again a minute later, up to three times per connection, and once more each time the tunnel reconnects (`bb linear status` counts the ones still unconfirmed). A request younger than a minute, whose ignored events Hookdeck may not have counted yet, is looked at again a minute after it arrived. Each request keeps its own record and time, so the sweep moves past it and a long backlog is never held behind one request. The listener drops any copy it already logged. While the tunnel stays connected, a sweep that fails is repeated after 2 s, 10 s, 1 minute, then every 5 minutes, and a sweep that stops at its 1,000-request cap continues at once, until one ends clean; a reconnect cuts any wait short. `bb linear status` shows the last sweep. This was built against Hookdeck's published OpenAPI document and a fake of it; it has not run against a real Hookdeck project.
- **Deliveries older than 7 days are refused.** Hookdeck keeps a request for 3 days on its free plan and 7 on Team, and can redeliver it until then, so the listener accepts anything Linear signed up to 7 days ago (and refuses a time more than 5 minutes ahead). An event older than that is answered 401, unless the log already has it, in which case the answer is 200.

## Setup

### 1. Install the Hookdeck CLI on the bb server machine

Use Hookdeck CLI **v2.6.0 or later**. From v2.5.0, `hookdeck listen` logs in with `HOOKDECK_API_KEY` itself. From v2.6.0, its compact output prints the `Connected.` line when piped to the plugin; v2.5.0 printed it only to a terminal. The plugin runs `hookdeck --version` before each start and refuses an older CLI with `SETUP FAILED` in `bb linear status`. The flags the plugin passes were checked against v3.2.0. Install it from [the CLI docs](https://hookdeck.com/docs/cli#installation), e.g. `npm install hookdeck-cli -g` or `brew install hookdeck`. The plugin finds `hookdeck` on bb's PATH. If it is elsewhere, set `hookdeckPath` to its absolute path.

### 2. Give the plugin a Hookdeck project API key

Create a project API key in the Hookdeck dashboard's [project API key settings](https://dashboard.hookdeck.com/settings/project/secrets) ([API keys](https://hookdeck.com/docs/platform/api-keys)):

```sh
bb plugin config linear-agent set hookdeckApiKey <project api key>
```

On its first run, the plugin creates the Source `linear-agent` and the connection `bb-linear-agent`, whose CLI destination (also `bb-linear-agent`) has the path `/linear/webhook`. It then starts `hookdeck listen <webhookPort> linear-agent bb-linear-agent`. The CLI gets the key only through its environment, and keeps its login in the plugin's own files directory, not in `~/.config/hookdeck`.

The plugin records the running CLI's process group. If bb stopped without stopping it, the next start kills that group, after `pgrep -g <group> -f <config file>` shows it is the plugin's. Until that check succeeds, for example while `pgrep` is missing, `bb linear status` shows `SETUP FAILED` and no second CLI starts, since two CLIs on one connection would split the deliveries.

To use a connection of your own, set `hookdeckConnection`. It must be new, or already send to a CLI destination at `/linear/webhook`, and a new one must not share its name with another kind of destination. Otherwise `bb linear status` shows `SETUP FAILED` with what Hookdeck has, and no CLI starts. The plugin reports the mismatch rather than retargeting a destination you may use elsewhere.

When `bb linear status` shows `Hookdeck tunnel: connected`, it also prints the Source URL:

```
Webhook URL (Hookdeck source): https://hkdk.events/<id>
```

That URL is the webhook URL to give Linear.

**Recommended retry rule.** In the dashboard, open the connection `bb-linear-agent` → **Rules** → **Retry**, and retry only 5xx responses: for example linear, 10 s, 5 attempts. The listener answers 4xx only for deliveries that will never succeed, such as a bad signature or a stale timestamp ([Retries](https://hookdeck.com/docs/retries)).

**Optional edge verification.** Set the Source's type to **Linear** with the webhook signing secret ([Sources](https://hookdeck.com/docs/sources)). Hookdeck then drops forged requests before they reach bb. The plugin verifies every delivery either way.

### 3. Create the Linear OAuth app

As a Linear workspace admin, open **Settings → API → Applications → New** (`https://linear.app/settings/api/applications/new`) and fill it in:

| Field                | Value                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Application name     | `bb` (users see it in the assign and mention menus; it must not contain "Linear")                                                       |
| Developer name / URL | yours                                                                                                                                   |
| Callback URLs        | The `OAuth callback URL` that `bb linear status` prints, e.g. `https://<you>.getbb.app/api/v1/plugins/linear-agent/http/oauth/callback` |
| Public               | off: the app is private to your workspace                                                                                               |
| Webhooks             | on                                                                                                                                      |
| Webhook URL          | The Hookdeck Source URL from step 2: `https://hkdk.events/<id>`                                                                         |
| Webhook categories   | **Agent session events** (required). **Inbox notifications** and **Permission changes** are optional; the log records them too.         |

- **Scopes:** you do not set scopes on the app. The install URL requests `read,write,app:assignable,app:mentionable` with `actor=app`.
- **Agent session events:** enabling them turns on Linear's agent session UI for the workspace right away.

### 4. Give bb the app's credentials

Copy the client ID, client secret and webhook signing secret from the app page:

```sh
bb plugin config linear-agent set clientId <client id>
bb plugin config linear-agent set clientSecret <client secret>
bb plugin config linear-agent set webhookSecret <webhook signing secret>
```

The secrets are secret settings: bb stores them in 0600 files and never sends them to the browser. The plugin never logs or prints them.

**OAuth callback base.** `oauthRedirectBaseUrl` defaults to bb's configured app URL. Set it when your browser reaches bb at a different URL, then copy the new callback URL from `bb linear status` into the Linear app.

### 5. Install into the workspace

```sh
bb linear install
```

Open the printed URL as a workspace admin, pick the teams bb may access, and approve. Linear redirects back to bb, which shows "bb is installed in the Linear workspace …". `bb linear status` then shows the workspace, the app user, and the token expiry, and `bb linear whoami` answers as the app user.

## Settings

| Key                    | Secret | Default        | Meaning                                                                           |
| ---------------------- | ------ | -------------- | --------------------------------------------------------------------------------- |
| `clientId`             | no     |                | The OAuth app's client ID                                                         |
| `clientSecret`         | yes    |                | The OAuth app's client secret                                                     |
| `webhookSecret`        | yes    |                | The Linear webhook signing secret                                                 |
| `hookdeckApiKey`       | yes    |                | The Hookdeck project API key `hookdeck listen` runs with                          |
| `hookdeckSource`       | no     | `linear-agent` | The Hookdeck Source Linear posts to; created if missing                           |
| `hookdeckConnection`   | no     | empty          | The connection the plugin creates and listens on; empty uses `bb-linear-agent`    |
| `hookdeckPath`         | no     | `hookdeck`     | The Hookdeck CLI executable                                                       |
| `webhookPort`          | no     | `38950`        | The loopback port the listener binds; changing it rebinds and restarts the tunnel |
| `oauthRedirectBaseUrl` | no     | bb's app URL   | The base of the OAuth callback URL                                                |
| `defaultProject`       | no     | empty          | The bb project a session's thread starts in when its team is not in `projectMap`  |
| `projectMap`           | no     | empty          | `TEAM=projectId` pairs, one per line or comma-separated (`ENG=proj_abc`)          |
| `threadProvider`       | no     | empty          | The provider id for Linear threads; empty uses the project's default              |
| `threadModel`          | no     | empty          | The model for Linear threads; empty uses the provider's default                   |
| `linearApiUrl`         | no     | empty          | Testing only: a loopback origin that stands in for `https://api.linear.app`       |

Changing any `hookdeck*` setting restarts `hookdeck listen`, and so does a change of `webhookPort`. No other setting restarts it.

## Webhook handling

For each request, in order:

1. **Path and method.** Anything but `POST /linear/webhook` gets 404 or 405.
2. **Size.** A body over 1 MiB gets 413.
3. **Signature.** The `Linear-Signature` header must be the hex HMAC-SHA256 of the raw body under `webhookSecret`. A bad signature gets 401. With no secret set, every request gets 503.
4. **Dedupe.** The delivery is a duplicate if the log already has its `Linear-Delivery` id or the same body bytes. A duplicate gets 200 and is not logged again, so Hookdeck stops retrying it.
5. **Freshness.** The signed body's `webhookTimestamp` must be at most 7 days old and at most 5 minutes ahead. Anything else gets 401. Linear suggests 60 s, but Hookdeck holds and replays deliveries for days; replays inside the window are refused by the signature and the dedupe, and the event log is never pruned.
6. **Log.** The event is written to the `webhook_events` table in the plugin's `data.db` before the 200 goes out, with Hookdeck's event id and attempt count for tracing. A failed write answers 500, so Hookdeck retries.

The plugin keeps its storage directory at 0700 and `data.db` with its `-wal` and `-shm` files at 0600 whatever the umask, since they hold OAuth tokens. It fixes the modes on every start.

The listener binds 127.0.0.1 only and times requests out after 4 s.

No request the plugin makes follows a redirect: every fetch, to Linear, its token endpoint or Hookdeck, is sent with `redirect: "error"`, so a client secret or token never reaches a host it was not addressed to.

**Delivery delay.** `bb linear status` shows each event's delay from Linear's signed send time to the moment the listener logged it, through Hookdeck. Linear expects the agent's first activity within 10 s of a session's `created` event, so this delay is the part of that budget the transport uses.

To send a simulated delivery straight to a running listener:

```sh
LINEAR_WEBHOOK_SECRET=<test secret> bun scripts/send-test-webhook.ts http://127.0.0.1:38950/linear/webhook
```

**End to end on a test instance**, with no Linear account: run `bun scripts/fake-linear.ts <port> <log.jsonl>`, set `linearApiUrl` to `http://127.0.0.1:<port>`, a test `webhookSecret`, `defaultProject` and `threadProvider`, run `bb linear install --json` and open the callback URL with its `state` and any `code`, then send a delivery as above. `<log.jsonl>` records every call the plugin made to "Linear", activities included.

## Agent sessions

When someone delegates an issue to bb or mentions it, Linear sends an `AgentSessionEvent` with action `created`. The listener only logs it. A scheduler then works on each session in three lanes, each with its own deadline on the session's row and its own workers, so an acknowledgement never waits behind a spawn and one slow thread never holds another. Every step is recorded on the row before the next, so a retry or a bb restart resumes where it stopped, and a duplicate or replayed `created` never starts a second thread.

1. **Acknowledge** (ack lane). Post a `thought` ("Starting a bb thread to work on ENG-42."). Linear shows a session as unresponsive if nothing arrives within 10 s of its `webhookTimestamp`; `bb linear status` shows the measured lag. A Linear error retries after 1, 3, 9 … seconds. When Linear refuses a retry for good (a duplicate id, as after an answer lost in transit), the plugin looks the activity up by its id: one Linear already holds counts as sent. Any other refusal (or `success: false`) is recorded on the session and retried the same way, since access may come back, until the stale horizon below ends it.
2. **Too late?** A session whose work has not started 30 minutes after Linear sent it gets an `error` that says so, and no thread. 30 minutes is when Linear itself marks a session stale; whoever asked has likely moved on, and work starting unannounced would surprise them. This is checked again before every spawn, after a restart too; a thread that already exists is still adopted. Mentioning bb again starts a new session.
3. **Spawn** (start lane). Read the issue: its branch name, state, title and team. The team Linear returns picks the project: `projectMap`, else `defaultProject`. Start one worktree thread there on the machine that holds the project's checkout. Its prompt (`instructions/thread-prompt.md`) carries Linear's `promptContext`, the structured guidance, and the issue's branch name. A failed read is retried; the prompt never gets a made-up branch. The thread records the session in its plugin metadata; a restart mid-spawn finds that thread by paging through the plugin's threads before it spawns again. With no project for the team, the session gets an `error`.
4. **Link.** `agentSessionUpdate` adds the bb thread to the session's external URLs (`addedExternalUrls`, never a replacement, so a retry cannot remove the PR link).
5. **Issue state.** The issue is read again right before the move. One in a backlog or unstarted state moves to the team's first started state (lowest position). Nothing else moves. The read is admitted with the move (it takes both rate tokens), so a busy workspace delays the pair but never lets the read through alone. Any failure retries both, a refusal (or `success: false`) included: it is recorded on the session and shown by `bb linear status` until the move goes through, also after the thread is archived or deleted. **Known race:** Linear's `issueUpdate` takes no expected state, so an issue someone completes in the milliseconds between the read and the move is moved back to started. Closing it needs a conditional update from Linear.

The mirror lane then streams the thread into the session:

| bb thread                                      | Linear activity                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| Command, file change, tool call, search, fetch | `action`: ephemeral while it runs, then with its result (exit code, file count) |
| Reasoning                                      | ephemeral `thought`                                                             |
| Turn completed                                 | `response` with the turn's own last agent message, once per turn                |
| Turn failed or interrupted; thread failed      | `error` with bb's error, once                                                   |
| The thread's environment has a pull request    | the PR URL added to the session's external URLs                                 |

**Delivery.** Two guarantees, by kind:

- **Exactly once, retried until Linear has it:** the acknowledgement, the thread and PR links, the issue move, and each turn's `response` or `error` (and the error that ends a session). A turn's end is recorded on the session with the cursor that reached it, and the mirror reads no further until it is posted, so turns are answered once and in order across failures, refusals and restarts. Its id derives from the session and the turn, and a refused retry is looked up by that id (as for the acknowledgement). Its retry wait is its own: new thread events do not cut it short. A refusal (no access, `success: false`) never drops a write: it stays pending with back-off (at most 10 minutes for a link or move, an hour for a response or error, retried at once after a restart), and `bb linear status` lists each session's pending writes with the last refusal. A found pull request is recorded before it is linked, and every URL one lookup returns is recorded before the first link goes out. A failed link is retried from that URL on every pull request pass (each minute), however long ago it was found and whatever the lookup reports now. Only the acknowledgement stops, at the stale horizon; the thread's link and move stay owed after it is archived or deleted.
- **Best effort:** streamed thoughts and steps, and the keepalive heartbeat. At most one step every 5 seconds per session, the newest; nothing stores them. One that fails, that the rate gate refuses, or that is waiting when bb stops is dropped, never retried.

Only the root turn answers: a nested turn (a subagent inside a tool call, `parentToolCallId`) never ends the turn nor supplies its message, matched by bb's `scope.turnId` the way bb's own turn tracking does. A completed turn without a message of its own says so; it never borrows another turn's output.

After a restart every running session reads its thread again, its status included: a thread archived or deleted while bb was away is read to its end first, so its last response still posts, and then the session ends. History is read for responses only: steps that happened while bb was away are not streamed, and streaming resumes once the session has read up to now. An archived thread whose events cannot be read is retried until they can; only a thread bb confirms deleted ends its session unread.

**Content.** A summary, never output: a command posts the names of the programs it runs from an allowlist (`git checkout`, `bun test`, `curl`; anything else is "a command") and its exit code, never its arguments; a change posts its paths; a tool its name. Diffs and tool results are never sent. Secret-shaped text and the plugin's own secrets and tokens are redacted from what remains as a backstop. Parameters are cut at 500 characters, results at 2,000 and responses at 50,000 (Linear accepts 250,000).

**Rate budget.** Linear allows an OAuth app 5,000 requests an hour per app user, and every session in a workspace acts as the same app user. Every GraphQL call the plugin makes for a workspace (acknowledgements, activities, issue reads and moves, links, PR links) passes one gate per workspace (`src/server/rate-gate.ts`): a bucket of 30 that refills at 3,600 an hour. That is a hard cap of 3,600 + 30 calls an hour, 72% of Linear's limit. Streamed activities take a token only while 10 stay behind, so acknowledgements, responses and errors always find one. A call that must go with another is admitted with it: the issue read before a move takes two tokens and the move none, and so does an exactly-once activity with the lookup that confirms it, so a busy workspace can never starve the lookup. A 429 closes the gate for the whole workspace until its `Retry-After` (60 s without one), for every caller, and the deadline is saved, so a reload keeps it. The gate never makes a worker wait: a call it refuses moves the row's deadline to when a token is free, or, for a streamed step, drops it. A session costs 6 calls to start (thought, issue read, link, the read and move pair, a PR link later) and 1 per turn, plus at most 720 streamed posts an hour while it runs; a refused retry's lookup is prepaid with it. The conversation adds 1 call per follow-up or answer (its acknowledgement) and 1 per stop or question (its response or elicitation); bb's own calls (send, stop, resolve) do not reach Linear. The keepalive heartbeat adds at most 3 an hour per running session, and none while it streams. Token refreshes go to Linear's token endpoint outside the gate: one a day per workspace.

## Conversation

Linear sends an `AgentSessionEvent` with action `prompted` for every message someone writes in the session: a follow-up, a reply to a question, or a stop request (`agentActivity.signal` is `stop`). The listener logs it like any event. Ingest records each one once, keyed by Linear's activity id, so a duplicate or replayed event finds it already there. The **inbox** lane then acts on it. It is a fourth lane beside ack, start and mirror, so a stop or a follow-up never waits behind the mirror reading a busy thread or posting to Linear.

- **Follow-up.** The message goes to the thread with `threads.send` in `steer-if-active` mode: a running turn takes it, and an idle thread starts a new turn. It is sent as "Follow-up from Jane Doe in Linear (Linear activity `<id>`): …". The plugin acknowledges it with a `thought` ("Passing your message to the bb thread."), posted once under an id its key fixes. The turn's reply then follows the exactly-once final path above. A follow-up to a session whose thread has not started waits for the thread ("bb will pass this on once its thread starts."). One to a session with no thread (stopped, failed, archived) gets a `response` saying it could not be passed on. Follow-ups go in Linear's order: one bb refuses for now (the thread is stopping, say) is retried with back-off, and holds the ones after it.
- **Stop.** A running thread is stopped with `threads.stop`, and one `response` confirms it ("Stopped. …"). The turn the stop interrupted posts nothing more: no step, no reply, no error. The session is marked silent before the stop goes out, then from the thread's last event once it went through; every turn that started by then is silent. A later follow-up starts a new turn as usual. A stop before the thread spawned cancels the spawn. A stop received while the session is new ends it `stopped`; one that arrives while the project is read is checked again right before `threads.spawn`; one that arrives while the spawn runs stops the new thread as soon as it exists. Either way the issue is not moved to started. A follow-up received before the stop and not passed on yet is dropped (sending it after the stop would restart the work), and the stop's response says so.
- **Questions.** When the bb thread raises a pending interaction (`interaction.pending`; after a restart, `interactions.list`), the plugin either relays it as an `elicitation` or posts a `response` saying it waits in bb, with the thread link (see the rule below). A relayed question with one single-choice question of 1 to 100 options uses the `select` signal; other relayed questions list their options in the body. The next message someone writes after Linear has the elicitation is the answer: a number, an option's label or value (comma-separated for a multi-select) selects it, other text is the free-text answer where the question takes one, and a reply that does neither asks again. `interactions.resolve` then answers it in bb, acknowledged with "Passing your answer to bb.". A message written before the question reached Linear is a follow-up, not an answer. If the question is no longer pending in bb (someone answered it there, or its turn ended), the reply goes on as a follow-up instead.

**Which interactions reach Linear.** The rule is an allowlist by kind, with a text screen as a backstop (`src/server/conversation.ts`):

| bb interaction                                                                                          | In Linear                                   |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `user_question` that one reply can answer (one question, or several that all take free text)            | `elicitation`, answered from Linear         |
| the same, when its prompt, labels or options mention a credential (token, password, key, sudo, login …) | notice: "waits in bb", with the thread link |
| any `approval`: a command, a file change, a permission grant, a tool use, a plan                        | notice                                      |
| a plugin form (bb's secret and sudo requests are plugin forms)                                          | notice                                      |
| any other kind, including an MCP elicitation and kinds bb adds later                                    | notice                                      |

Approving a plan moves the thread out of read-only plan mode into its permission mode, so it grants as much as a permission does; it stays in bb. A notice names only the kind of request, never its content. An answer from Linear can only resolve a relayed question: the resolution is built from that row's recorded options, and a reply while only a notice is open goes on as a follow-up.

**Keepalive.** Linear marks a session `stale` after 30 minutes without activity. While a turn runs, with no question pending and no final waiting, the mirror posts an ephemeral `thought` ("Still working on this in bb.") once 20 minutes pass without any activity, through the workspace's rate gate (at most three an hour per session). One that fails or is refused is tried again a minute later. There is none while a question waits on a person: a thought would take the session out of `awaitingInput`. Whether Linear marks an `awaitingInput` session stale is not documented.

**Delivery.** What the conversation owes Linear uses the exactly-once path above:

- Each acknowledgement is posted once under its key, retried 1 s, 3 s, 9 s … until Linear has it, for up to 30 minutes after the message.
- A stop's response, an elicitation, a notice, a question asked again, and an "could not pass this on" are recorded on the prompt or interaction that owes them. Each moves into the session's final slot in one transaction once the thread's events are read up to now, so it lands after the reply of a turn that ended before it. The mirror then posts it exactly once, as any final.
- **Follow-ups are sent once.** A prompt is marked `sending` before `threads.send`. Any later attempt, after a failure or a restart, first looks for its marker in the thread's sent and queued messages.
- **Answers resolve once.** A prompt is marked `answering` before `interactions.resolve`. A retry first asks bb whether the question is still pending, or resolved with this answer.
- **Stops are kept.** A stop stays pending until `threads.stop` went through and is recorded. A restart stops the thread again, which is harmless. The session stays silent until then.

`bb linear status` lists what each session's conversation still owes (`follow-up`, `stop`, `follow-up thought`, replies).

## Development

```sh
bun run test       # vitest: OAuth, refresh, webhook ingress, the Hookdeck tunnel and replay, sessions, streaming, secret leaks
bun run typecheck
```

**Conversation end to end on a test instance.** Register `scripts/fake-agent.mjs` as a `provider-acp` custom agent (the bb-plugins `verify-bb-plugins` skill has the recipe) and set `threadProvider` to it. It answers `[ask]` with a form question, `[slow <s>]` with a turn that runs until stopped, and anything else at once. Then send a session with `send-test-webhook.ts <url> created`, and follow-ups, answers and stops into it with `LINEAR_SESSION_ID=<id> bun scripts/send-test-webhook.ts <url> prompted <message | --stop>`.

The tunnel tests run `test/fake-hookdeck.mjs` in place of the CLI, and answer the Hookdeck API with a fake `fetch`. The fake CLI prints what `hookdeck listen --output compact` prints at hookdeck-cli commit `a02b386` and forwards deliveries the way the CLI does, with no Hookdeck account and no network. It can also run as npm installs the CLI, a Node launcher with the binary as its child, to test that stopping the tunnel stops both.
