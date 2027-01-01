# Linear Agent

Installs bb into a Linear workspace as an agent app (OAuth `actor=app`), so the workspace can delegate issues to bb or @mention it. Each Linear agent session starts a bb worktree thread, and the thread's progress streams back into the session.

- **Install:** `bb linear install` prints the authorize URL. Linear redirects the browser to a second Hookdeck Source, the OAuth Source, and `hookdeck listen` forwards the redirect to the plugin, which stores the workspace's tokens and the app user's id. The browser needs no bb session, and no bb route is public. See [How the install reaches bb](#how-the-install-reaches-bb).
- **Tokens:** access tokens last 24 h. A schedule refreshes them two hours ahead and persists each rotated refresh token. A failing refresh shows in `bb linear status`.
- **Webhooks:** Linear sends webhooks to a [Hookdeck](https://hookdeck.com/docs) Source. The plugin creates its own CLI connection on that Source and runs `hookdeck listen` on it, which forwards each event to a listener the plugin owns on a loopback port. bb is never exposed to the internet. The listener checks Linear's HMAC signature and the timestamp window, drops redeliveries, and writes each event to a SQLite log before answering 200. Each time the tunnel connects, the plugin asks Hookdeck to redeliver what it dropped while no CLI was connected.
- **Sessions:** a scheduler works through the event log. For each session it posts a `thought` at once, starts a thread in the bb project routing picks (see [Routing](#routing)), links the thread from the session, and moves the issue to the team's first started state. The thread's tool calls, reasoning, replies and pull request then show in Linear. See [Agent sessions](#agent-sessions).

- **Conversation:** a reply in the Linear session reaches the bb thread, and Linear's stop request stops it. When the bb thread asks something, Linear shows that it waits, with a link; the answer is given in bb. See [Conversation](#conversation).

- **Plans:** the bb thread's plan (its to-do list) mirrors to the session's plan in Linear. See [Plans](#plans).

- **From bb:** agent tools read, comment on, update and create issues as the app, `bb linear session start ENG-42` opens a session on an issue for a thread that already runs, and a linked thread shows its issue in the thread's context card. See [Agent tools](#agent-tools), [Sessions started from bb](#sessions-started-from-bb) and [Linked-issue card](#linked-issue-card).

- **Issues:** `bb linear issue` lists and edits a team's issues, attaches files, links bb threads and dispatches agents, and other plugins (Captain) do the same through plugin RPCs. See [Issues](#issues).

## Commands

| Command                                                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bb linear install`                                                               | Prints the URL a Linear workspace admin opens to install bb. The URL works once and expires after 15 minutes.                                                                                                                                                                                                                                                                                                                                                                                               |
| `bb linear status [--events N] [--sessions N] [--json]`                           | Shows whether the plugin is configured, the callback URL, the listener, the Hookdeck tunnel and its Source URL, the installed workspace with token expiry and refresh state, the last N webhook events with their delivery delay, the routing settings, the acknowledgement lag, the last Hookdeck replay, and the last N agent sessions (active first) with issue, state, project and the routing rule that chose it, thread, last activity time, and the writes Linear has not confirmed yet (`pending`). |
| `bb linear session start <ISSUE> [--thread <id>] [--workspace <urlKey>] [--json]` | Starts a Linear agent session on an existing issue (ENG-42 or its id) and links it to the current thread, or to `--thread` outside one. See [Sessions started from bb](#sessions-started-from-bb).                                                                                                                                                                                                                                                                                                          |
| `bb linear whoami [--workspace <urlKey>]`                                         | Calls Linear's `viewer { id name }` as the app, to check that the token works.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `bb linear issue …`                                                               | Works with a team's issues. See [Issues](#issues).                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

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

Before each start, the plugin makes sure the connection `bb-linear-agent` (or `hookdeckConnection`) runs from the Source to a CLI destination at `/linear/webhook`, through Hookdeck's API ([API reference](https://hookdeck.com/docs/api)). It reads first, and creates only what is missing (`POST /connections`, the request `hookdeck listen` itself sends when it creates a connection). It never changes an existing connection or destination. It then runs `hookdeck listen <webhookPort> <source>,<oauthSource> <connection>` without `--path`, so the CLI listens on the connection of that name on each Source and forwards to its destination's path. Until the OAuth Source is ready (see [How the install reaches bb](#how-the-install-reaches-bb)), it runs `hookdeck listen <webhookPort> <source> <connection>`, on the webhook Source alone, as a fallback. It never chooses among the Source's other CLI connections and never changes their paths.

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

On its first run, the plugin creates the Source `linear-agent` and the connection `bb-linear-agent`, whose CLI destination (also `bb-linear-agent`) has the path `/linear/webhook`. It starts `hookdeck listen <webhookPort> linear-agent bb-linear-agent` at once. When it has created the OAuth Source `linear-agent-oauth` too, it restarts the CLI as `hookdeck listen <webhookPort> linear-agent,linear-agent-oauth bb-linear-agent`. Run that second form if you start the CLI by hand: the first one never delivers the install redirect. The CLI gets the key only through its environment, and keeps its login in the plugin's own files directory, not in `~/.config/hookdeck`.

The plugin records the running CLI's process group. If bb stopped without stopping it, the next start kills that group, after `pgrep -g <group> -f <config file>` shows it is the plugin's. Until that check succeeds, for example while `pgrep` is missing, `bb linear status` shows `SETUP FAILED` and no second CLI starts, since two CLIs on one connection would split the deliveries.

To use a connection of your own, set `hookdeckConnection`. It must be new, or already send to a CLI destination at `/linear/webhook`, and a new one must not share its name with another kind of destination. Otherwise `bb linear status` shows `SETUP FAILED` with what Hookdeck has, and no CLI starts. The plugin reports the mismatch rather than retargeting a destination you may use elsewhere.

When `bb linear status` shows `Hookdeck tunnel: connected`, it also prints the Source URL:

```
Webhook URL (Hookdeck source): https://hkdk.events/<id>
```

That URL is the webhook URL to give Linear.

## How the install reaches bb

```
browser ──GET ?code&state──▶ Hookdeck OAuth Source (hkdk.events/…)   answers the browser with a fixed page
                                  │
                                  ▼
                           hookdeck listen  (the same run as the webhooks)
                                  │ GET http://127.0.0.1:<webhookPort>/linear/webhook?code=…&state=…
                                  ▼
                           plugin listener: state check → token exchange → identity → SQLite
```

The OAuth callback URL is the URL of the OAuth Source, `linear-agent-oauth` (or `hookdeckOAuthSource`). `bb linear status` prints it as `OAuth callback URL`. The plugin sets that Source up beside the webhook tunnel, never in its way: webhooks start at once. It makes sure the Source exists, accepts GET only, and has exactly one connection, the plugin's own, with the webhook connection's name and the same CLI destination. It creates what is missing. A new Source answers every request with a fixed text page, which says to run `bb linear status`. An existing Source is checked, never changed:

- **GET:** its methods must include GET. When Hookdeck's list leaves out the Source's `config`, the plugin reads the Source itself. Hookdeck's default methods exclude GET.
- **No signature check:** a browser redirect carries no signature.
- **No other connection:** Hookdeck delivers a request to every connection of its Source, so any other connection would also get the install's code and state.
- **Not paused:** Hookdeck holds a paused connection's events, and the 15-minute state would expire.

Once the Source is ready, the plugin restarts the CLI on both Sources (`hookdeck listen <port> linear-agent,linear-agent-oauth bb-linear-agent`), reusing that setup. It checks the Source again every 5 minutes. When that check recreates the plugin's connection, for example after someone deleted it, the plugin restarts the CLI on the new connection, since the CLI binds connection ids for its whole run. `bb linear install` does not rely on these checks: before every URL it issues, it reads the Source and its connections fresh from Hookdeck. It refuses, with the reason, unless GET is allowed and the plugin's active connection is the only one, the very one the running CLI is bound to. It also refuses when that read fails. A link already issued still depends on the routing staying the same until the admin approves. Hookdeck forwards the redirect's query string unchanged ([Destinations: query string](https://hookdeck.com/docs/destinations#query-string)). This was built against Hookdeck's published OpenAPI document and a fake of it. A guest Hookdeck source confirmed that a forwarded GET keeps its path and query. The rest has not run against a real Hookdeck project: the `allowed_http_methods` and `custom_response` config on a new Source, a second Source with a connection of the same name, and two connections sharing one CLI destination.

- **Webhooks never depend on it.** Until the OAuth Source is ready, the CLI listens on the webhook Source alone. When setup fails, `bb linear status` shows `OAuth source NOT SET UP` and why, and `bb linear install` refuses with the same reason. The plugin tries again after 5 s, then 10 s, 20 s, and so on up to every 5 minutes.
- **The tunnel must be connected.** A redirect Hookdeck takes while no CLI listens is not delivered, and the replay sweep covers the webhook Source only. So `bb linear install` refuses until the CLI is connected and bound to the OAuth connection. `bb linear status --json` shows this as `oauth.listening`, which turns false as soon as the CLI exits. If the tunnel drops before the admin approves, run `bb linear install` again.
- **The browser cannot see the outcome.** Hookdeck answers it before bb sees the request. `bb linear status` shows the last install callback that carried a valid state: `ok` with the workspace, or why it failed.

**Security.**

- **Only the state authenticates the callback.** Anyone can send a GET to either Source, since Hookdeck's `x-hookdeck-allow-methods` query parameter enables GET per request. So the listener treats the request as untrusted. `bb linear install` records a state of 32 random bytes, valid once and for 15 minutes. The listener checks the state's shape before it touches the store. It consumes the state before it exchanges the code, so a replay never reaches Linear. That includes a retry or replay from Hookdeck's own request log. A callback with a bad state is answered 400 and not recorded.
- **Hookdeck sees the code.** Exchanging it needs the client secret, which only bb holds. Linear accepts the code once.
- **Code and state stay out of logs.** The CLI prints every forwarded URL whole, so the plugin removes query strings from each CLI line before it logs or parses the line.
- **The callback never echoes input.** The listener answers in plain text, and the answer goes to Hookdeck, not the browser.
- **No bb route is exposed.** The plugin registers no `bb.http` route. The listener binds 127.0.0.1 only, as for webhooks. The OAuth callback used to be a bb route, which bb connect hid behind its getbb.app sign-in. The tunnel replaces it.

**Recommended retry rule.** In the dashboard, open the connection `bb-linear-agent` → **Rules** → **Retry**, and retry only 5xx responses: for example linear, 10 s, 5 attempts. The listener answers 4xx only for deliveries that will never succeed, such as a bad signature or a stale timestamp ([Retries](https://hookdeck.com/docs/retries)).

**Optional edge verification.** Set the Source's type to **Linear** with the webhook signing secret ([Sources](https://hookdeck.com/docs/sources)). Hookdeck then drops forged requests before they reach bb. The plugin verifies every delivery either way.

### 3. Create the Linear OAuth app

As a Linear workspace admin, open **Settings → API → Applications → New** (`https://linear.app/settings/api/applications/new`) and fill it in:

| Field                | Value                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Application name     | `bb` (users see it in the assign and mention menus; it must not contain "Linear")                                               |
| Developer name / URL | yours                                                                                                                           |
| Callback URLs        | The `OAuth callback URL` that `bb linear status` prints: the OAuth Source URL, `https://hkdk.events/<id>`                       |
| Public               | off: the app is private to your workspace                                                                                       |
| Webhooks             | on                                                                                                                              |
| Webhook URL          | The Hookdeck Source URL from step 2: `https://hkdk.events/<id>`                                                                 |
| Webhook categories   | **Agent session events** (required). **Inbox notifications** and **Permission changes** are optional; the log records them too. |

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

**Callback URL.** It appears in `bb linear status` once the tunnel has set up the OAuth Source. Changing `hookdeckOAuthSource` changes it. Copy the new URL into the Linear app before the next install. The URL of an earlier version, `https://<you>.getbb.app/api/v1/plugins/linear-agent/http/oauth/callback`, no longer answers.

### 5. Install into the workspace

```sh
bb linear install
```

The Hookdeck tunnel must be connected. Open the printed URL as a workspace admin, in any browser; it needs no bb session. Pick the teams bb may access, and approve. Linear redirects to the OAuth Source, which shows a fixed page. `bb linear status` then shows `Last install callback: … ok`, the workspace, the app user, and the token expiry. `bb linear whoami` answers as the app user.

## Settings

| Key                    | Secret | Default              | Meaning                                                                                                                                                                                                |
| ---------------------- | ------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `clientId`             | no     |                      | The OAuth app's client ID                                                                                                                                                                              |
| `clientSecret`         | yes    |                      | The OAuth app's client secret                                                                                                                                                                          |
| `webhookSecret`        | yes    |                      | The Linear webhook signing secret                                                                                                                                                                      |
| `hookdeckApiKey`       | yes    |                      | The Hookdeck project API key `hookdeck listen` runs with                                                                                                                                               |
| `hookdeckSource`       | no     | `linear-agent`       | The Hookdeck Source Linear posts to; created if missing                                                                                                                                                |
| `hookdeckOAuthSource`  | no     | `linear-agent-oauth` | The Hookdeck Source Linear's OAuth redirect goes to; created if missing, GET only                                                                                                                      |
| `hookdeckConnection`   | no     | empty                | The connection the plugin creates and listens on; empty uses `bb-linear-agent`                                                                                                                         |
| `hookdeckPath`         | no     | `hookdeck`           | The Hookdeck CLI executable                                                                                                                                                                            |
| `webhookPort`          | no     | `38950`              | The loopback port the listener binds; changing it rebinds and restarts the tunnel                                                                                                                      |
| `oauthRedirectBaseUrl` | no     | bb's app URL         | bb's URL in the thread links Linear shows; not part of the OAuth callback                                                                                                                              |
| `defaultProject`       | no     | empty                | The shared fallback: the bb project a session from any workspace starts in when no other [routing](#routing) rule picks one                                                                            |
| `projectMap`           | no     | empty                | `[workspace:]TEAM=projectId`, `[workspace:]TEAM/label=projectId` and `workspace:*=projectId` entries, one per line or comma-separated (`ENG=proj_abc`, `acme:ENG/Backend=proj_def`, `beta:*=proj_ghi`) |
| `routingConfidence`    | no     | `0.8`                | The confidence (0 to 1) Linear's top repository suggestion needs to pick the project without asking                                                                                                    |
| `threadProvider`       | no     | empty                | The provider id for Linear threads; empty uses the project's default                                                                                                                                   |
| `threadModel`          | no     | empty                | The model for Linear threads; empty uses the provider's default                                                                                                                                        |
| `linearApiUrl`         | no     | empty                | Testing only: a loopback origin that stands in for `https://api.linear.app`                                                                                                                            |

Changing any `hookdeck*` setting restarts `hookdeck listen`, and so does a change of `webhookPort`. No other setting restarts it.

## Webhook handling

For each request, in order:

1. **Path and method.** Any path but `/linear/webhook` gets 404. On that path, `GET` is Linear's OAuth redirect (see [How the install reaches bb](#how-the-install-reaches-bb)), `POST` is a webhook delivery and goes through the steps below, and any other method gets 405.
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

**End to end on a test instance**, with no Linear account: run `bun scripts/fake-linear.ts <port> <log.jsonl>`, set `linearApiUrl` to `http://127.0.0.1:<port>`, a test `webhookSecret`, `defaultProject` and `threadProvider`, run `bb linear install --json`, and send the redirect the OAuth Source would forward: `curl 'http://127.0.0.1:<webhookPort>/linear/webhook?code=any&state=<state>'`. Then send a delivery as above. With no Hookdeck project the tunnel never connects and `install` refuses. In that case insert a row into `oauth_states` in the plugin's `data.db` yourself, with a 43-character base64url `state`, any `redirect_uri`, and the current time in ms as `created_at`. `<log.jsonl>` records every call the plugin made to "Linear", activities included.

## Agent sessions

When someone delegates an issue to bb or mentions it, Linear sends an `AgentSessionEvent` with action `created`. The listener only logs it. A scheduler then works on each session in three lanes, each with its own deadline on the session's row and its own workers, so an acknowledgement never waits behind a spawn and one slow thread never holds another. Every step is recorded on the row before the next, so a retry or a bb restart resumes where it stopped, and a duplicate or replayed `created` never starts a second thread.

**bb's own delegations start nothing.** When bb creates an issue delegated to itself, or sets itself as an issue's delegate, Linear opens a session that names no creator. bb records the time of each such write, and ignores a session without a creator that Linear created (`agentSession.createdAt`) from 60 s before the write began to 60 s after it ended, however late the event arrives. The time Linear answers the write with counts as part of it, so the two clocks may differ by up to 5 minutes. A write is forgotten at once only when nothing was written for certain: Linear answered `success: false`, or the call never left bb (the rate gate held it, or there was no usable token). Any other failure after the call left (no answer, a 429 or 401, any GraphQL or server error, an answer bb cannot read) may have written, so bb remembers it like a write that went through, with a span 5 minutes longer at each end (6 minutes each way). Every remembered write is one row, kept for 8 days, since the listener takes no delivery sent more than 7 days ago; the next such write deletes older ones. While a logged `created` event waits to be read, the 8 days count back from when the oldest such event arrived, so the rows it may need stay. A session a person is responsible for (its `creatorId` is theirs) always starts. So does one without a creator (another agent's) that was created outside those spans; inside one bb cannot tell it from its own, and ignores it, also when the write that failed turns out to have changed nothing.

1. **Acknowledge** (ack lane). Post a `thought` ("Starting a bb thread to work on ENG-42."). Linear shows a session as unresponsive if nothing arrives within 10 s of its `webhookTimestamp`; `bb linear status` shows the measured lag. A Linear error retries after 1, 3, 9 … seconds. When Linear refuses a retry for good (a duplicate id, as after an answer lost in transit), the plugin looks the activity up by its id: one Linear already holds counts as sent. Any other refusal (or `success: false`) is recorded on the session and retried the same way, since access may come back, until the stale horizon below ends it.
2. **Too late?** A session whose work has not started 30 minutes after Linear sent it gets an `error` that says so, and no thread. 30 minutes is when Linear itself marks a session stale; whoever asked has likely moved on, and work starting unannounced would surprise them. This is checked again before every spawn, after a restart too; a thread that already exists is still adopted. Mentioning bb again starts a new session.
3. **Spawn** (start lane). Read the issue: its branch name, state, title, team and labels. [Routing](#routing) picks the project. Start one worktree thread there on the machine that holds the project's checkout. Its prompt (`instructions/thread-prompt.md`) carries Linear's `promptContext`, the structured guidance, and the issue's branch name. A failed read is retried; the prompt never gets a made-up branch. The thread records the session in its plugin metadata; a restart mid-spawn finds that thread by paging through the plugin's threads before it spawns again. When routing finds no project (no rule picks one and `defaultProject` is empty), the session gets an `error`.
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

**Rate budget.** Linear allows this app 10,000 requests and 4,000,000 complexity points an hour (its `x-ratelimit-*-limit` headers, read 2026-12-28), and every session in a workspace acts as the same app user. Every GraphQL call the plugin makes for a workspace (acknowledgements, activities, issue reads and moves, links, PR links, data reads and writes) passes one gate per workspace (`src/server/rate-gate.ts`): a bucket of 300 that refills at 7,200 an hour, so about 7,500 calls in any hour and never more than 7,800, 78% of the limit. By the cost Linear reports (the most a query may cost while a call runs), streamed activities and agent tools stop at 3,000,000 points in a rolling hour (75%) and acknowledgements, responses and errors at 3,600,000 (90%). What was spent is saved, so a reload does not start it again. A call whose cost Linear never reported holds back data calls only, so an outage cannot delay a session. Data calls stop earlier, in the order `DATA_LIMITS` gives: background reads at 4,800 calls or 2,100,000 points, foreground reads at 6,000 or 2,600,000, a refresh that would end live reads at 6,300 or 2,650,000, and writes at 6,600 or 2,700,000. In the bucket they leave 10, 4, 2 and 0 tokens behind, so a write or a session finds one when reads have used up the rest. A reading plugin marks such a refresh, or the reads a write depends on, with `reserve`; refreshes may pass foreground reads for at most 120 calls in 10 minutes, and count as background reads beyond that. When a call is refused, the log says at most once a minute which endpoints spent the allowance over the last minute and hour (`Linear allowance …`). Streamed activities take a token only while 10 stay behind, so acknowledgements, responses and errors always find one. A call that must go with another is admitted with it: the issue read before a move takes two tokens and the move none, and so does an exactly-once activity with the lookup that confirms it, so a busy workspace can never starve the lookup. A 429 closes the gate for the whole workspace until its `Retry-After` (60 s without one), for every caller, and the deadline is saved, so a reload keeps it. The gate never makes a worker wait: a call it refuses moves the row's deadline to when a token is free, or, for a streamed step, drops it. A session costs 6 calls to start (plus routing's) (thought, issue read, link, the read and move pair, a PR link later) and 1 per turn, plus at most 720 streamed posts an hour while it runs; a refused retry's lookup is prepaid with it. Routing adds 1 call per session (its thought), and 1 more for a session no mapping routes (the suggestion query). Plans add at most 360 updates an hour per running session, admitted as streamed posts. The conversation adds 1 call per follow-up (its acknowledgement) and 1 per stop or question (its response or elicitation); bb's own calls (send, stop) do not reach Linear. The keepalive heartbeat adds at most 3 an hour per running session, admitted as a streamed post, so it never spends the reserve. Agent tools and the card's state read are admitted as streamed posts too, so they never spend the reserve either: a tool's calls are paid together by its first, and a refused one returns the wait to the agent at once. A session started from bb costs 2 or 3 calls before the usual start (the issue read, the create, and the teams the app was granted unless read in the last 5 minutes); someone asked for it, so it is not admitted as streamed and may use the reserve. Token refreshes go to Linear's token endpoint outside the gate: one a day per workspace.

## Routing

The start lane picks the bb project for a new session by the first of these rules that gives one (`src/server/routing.ts`, `src/server/router.ts`). The rule that chose, and why, is recorded on the session, and `bb linear status` shows it next to the project. The choice sticks: a retry or a restart mid-spawn reuses it. A session routed before routing was recorded keeps its project and shows the rule as `unrecorded`.

1. **Mapping.** `projectMap`, by the team Linear returns for the issue. A `TEAM/label=projectId` entry applies when the issue has that label (compared without case) and wins over the team's plain `TEAM=projectId` entry. An entry may name its workspace, by URL key (`linear.app/<key>`) or organization id: `acme:ENG=proj_abc` applies only to sessions from that workspace, and wins over an entry without one. An entry without a workspace applies only while exactly one Linear workspace is installed. With several installed it is ignored, for routing and for the suggestion rule below alike, since two workspaces can have teams with the same key; the plugin logs a warning once to prefix it with its workspace. A later entry overrides an earlier one of the same kind.
2. **Suggestion.** Otherwise the plugin lists bb's projects that have a checkout on a machine and sends up to 50 of their git remotes to Linear's `issueRepositorySuggestions` ([Repository suggestions](https://linear.app/developers/agent-interaction#repository-suggestions)). A project that `projectMap` gives only to other workspaces is left out (an entry without a workspace counts only with one workspace installed). Only the host and `owner/repo` go out, never the remote URL, which may carry credentials. A suggestion counts only for a repository bb sent; one without a host counts only when a single sent repository has that name. When the top one's confidence is at least `routingConfidence` (default 0.8), its project is used.
3. **Default.** The workspace's own default (`acme:*=proj_abc` in `projectMap`), else `defaultProject`, the shared fallback for every workspace.

Right after routing, the session gets a `thought` that names the project and the rule, such as "Working in the bb project bb-plugins (team mapping ENG).", so a wrong pick is visible and fixable with a mapping. It follows the acknowledgement, which stays first to meet Linear's 10-second limit.

**Best effort.** A failed project listing or suggestion query falls through to the default. Only a rate-limit wait (the gate's, or Linear's 429) reschedules the step, without spending an attempt. The routing thought is posted once under a fixed id, outside the exactly-once guarantees.

**Cost.** A session that no mapping routes costs one suggestion query when any project has a remote, and every session one routing thought.

## Plans

The thread's plan, bb's `planSteps` items (what Claude's to-do list, Codex's plan and an ACP agent's plan become) and the older `turn/plan/updated` events, mirrors to the session's plan ([Agent plans](https://linear.app/developers/agent-interaction#agent-plans)) through `agentSessionUpdate`, the whole array each time. bb's statuses map to Linear's: pending → `pending`, active → `inProgress`, completed → `completed`, failed → `canceled`; a step without a status is pending. Entries are redacted like any text, cut at 500 characters and 100 entries; an empty plan clears Linear's. A subagent's plan (`parentToolCallId`) is its own and is not sent.

**Best effort, newest wins.** At most one update per 10 seconds per session, admitted as a streamed post, so it never spends the tokens kept for exactly-once writes. Only the newest plan read is held, in memory; a plan replaces the pending one only when it is newer (a higher event seq), and a session's updates go one at a time from its own mirror step, so a stale plan never follows a newer one. A failed update is tried once more at the next slot (an update whose answer was lost may not have landed), then dropped; the next change sends the whole plan again. Nothing goes while a stop holds the session silent. After a restart, the newest plan read while catching up is sent once caught up.

## Conversation

Linear sends an `AgentSessionEvent` with action `prompted` for every message someone writes in the session: a follow-up, or a stop request (`agentActivity.signal` is `stop`). The listener logs it like any event. Ingest records each one once, keyed by Linear's activity id, so a duplicate or replayed event finds it already there. Three lanes act on them (`src/server/inbox.ts`): the **stop** lane calls `threads.stop`, the **inbox** lane sends follow-ups, and the **acknowledgement** lane posts each follow-up's `thought`. Each has its own deadline and workers, so a stop never waits behind a send still in flight, and the acknowledgement, which needs nothing from bb, never waits on a slow bb.

- **Follow-up.** The message goes to the thread with `threads.send` in `steer-if-active` mode: a running turn takes it, and an idle thread starts a new turn. It is sent as "Follow-up from Jane Doe in Linear (Linear activity `<id>`): …"; the activity id is its idempotency key. The acknowledgement ("Passing your message to the bb thread.") is posted once under an id its key fixes, and the turn's reply follows the exactly-once final path above. A follow-up to a session whose thread has not started waits for it ("bb will pass this on once its thread starts."). One to a session a stop cancelled before its thread spawned starts the session again, as a new mention would, with the stale horizon counted from the follow-up. One to a session with no thread for good (failed, archived) gets a `response` saying it could not be passed on. Follow-ups go in Linear's order; one bb refuses for now is retried with back-off and holds the ones after it.
- **Stop.** A stop is session-wide. When it arrives, the follow-ups Linear wrote before it and not passed on yet are dropped, and the mirror goes silent: no step, reply, error or heartbeat of the thread reaches Linear. Then `threads.stop` stops the thread, and one `response` confirms it, saying how many messages were dropped. A follow-up whose send was already in flight when the stop arrived is stopped again once bb takes it, and its queued copy removed; that second stop is retried, across restarts, until bb accepts it. The silence ends when the next follow-up is sent: it waits until the stopped turn has ended, and the mirror resumes reading after that point, so nothing of the stopped work is posted later. A turn someone starts in bb after a stop stays silent until a message comes from Linear. A stop before the thread spawned cancels the spawn and leaves the issue where it is. Linear's own time orders a stop and the follow-ups around it, however they arrive: a follow-up written before a stop is never sent, and a stop written before a follow-up bb already took stops nothing ("Not stopped: …").
- **Questions.** When the bb thread waits on a person (`interaction.pending`; after a restart, `interactions.list`), Linear gets one `elicitation`: a fixed notice that names only the kind (a question, a permission request, a form, a request) and links the bb thread, or names the thread's id when bb has no URL. The provider's text never reaches Linear, since no screen can prove it safe to show. Nothing from Linear answers it: the answer is given in bb, and a reply in Linear goes to the thread as a follow-up.

**Keepalive.** Linear marks a session `stale` after 30 minutes without activity. While a turn runs and no final is pending, the mirror posts an ephemeral `thought` ("Still working on this in bb.") once 20 minutes pass without any activity, admitted as a streamed post (at most three an hour per session). When one is due it first asks bb for the thread's pending interactions: while a question waits there is none, since a thought would take the session out of `awaitingInput`, and it asks again a minute later. So a question answered in bb resumes the heartbeat even when the resumed turn posts nothing. One that fails or is refused is tried again a minute later. Whether Linear marks an `awaitingInput` session stale is not documented.

**Delivery.** What the conversation owes Linear uses the exactly-once path above:

- Each acknowledgement is posted once under its key, retried 1 s, 3 s, 9 s … for up to 30 minutes after the message. It is dropped once its own turn's reply or error is out, so it never lands after it.
- A stop's response, an elicitation, and a "could not pass this on" are recorded in `session_replies` under their final's key. Each moves into the session's final slot in one transaction once the thread's events are read up to now, so it lands after the reply of a turn that ended before it. The mirror then posts it exactly once, as any final.
- **Follow-ups are sent at most once.** Before `threads.send` the prompt is `sending`, with the thread's last event seq. A retry, after a failure or a restart, looks for its marker in the queued messages first, then in the requests after that seq (a queued message only moves to the requests). A search too long to finish is tried again later, never taken as unsent.
- **Stops are kept, and never repeated on new work.** Before `threads.stop` the stop is `sending`, with the thread's last event seq. A retry first looks after that seq: an interruption, or a newer turn (which a second stop must not interrupt), means the stop is done.

`bb linear status` lists what each session's conversation still owes (`follow-up`, `stop`, `follow-up thought`, `conversation reply`).

**Migrations are append-only.** bb records each numbered statement's hash and refuses a database whose recorded statement changed, so `MIGRATIONS` in `src/server/store.ts` never edits or reorders a statement any build has run; a change is a new statement at the end. A database from any earlier build upgrades in place (`test/migrations.test.ts`).

## Issues

`src/server/issues/` serves a team's issues to people and agents (`bb linear issue …`) and to other plugins (RPCs). It came from the Tasks plugin (`scott-tasks`) and stores nothing: Linear holds the issues, comments, files and thread links.

| Command                                                       | What it does                                                                                                                            |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `bb linear issue team list\|show`                             | Shows the teams the app may use, and the one mapped to this bb project                                                                  |
| `bb linear issue create`, `update <ISSUE>`                    | Sets the title, description, status, priority, due date and parent                                                                      |
| `bb linear issue list`                                        | Lists a team's issues by status, priority or text, up to 500 at a time (`--cursor` continues). GenUI's Board reads its `--json`         |
| `bb linear issue show <ISSUE>`, `comment <ISSUE>`             | Reads an issue with its comments, and posts a comment                                                                                   |
| `bb linear issue attachment add\|get\|list\|remove`           | Uploads a file of up to 10 MiB to an issue or a comment, downloads one and checks its size and SHA-256, lists them, or unlinks one      |
| `bb linear issue threads <ISSUE>`, `attach`, `detach <ISSUE>` | Lists the bb threads linked to an issue with their status, and links or unlinks one                                                     |
| `bb linear issue dispatch <ISSUE>`                            | Starts a bb thread on the issue and links it. This is an ordinary thread, not a Linear agent session: nothing it does streams to Linear |

Each command prints one JSON value, compact with `--json`. The agent skill `skills/linear-issues` says when to use which. Threads get it, like the Linear tools, once a workspace is installed.

- **Team.** `--project` takes a team key or UUID. Without it, the command uses the team `projectMap` gives the bb project, or the only team.
- **Statuses** are bb's six (`backlog`, `todo`, `in_progress`, `in_review`, `done`, `canceled`). A team needs exactly one state for each write; otherwise writes are refused as `invalid_state_map`.
- **RPCs.** `version`, and the `v2…` methods in `src/server/issues/contract.ts`. Only plugins may call them. Captain keeps an identical copy of the contract, and `test/issues-contract.test.ts` fails when the two differ.
- **Cache.** Each team in use is kept in memory and refreshed in the background. A webhook tells the cache which issues changed, so a waiting `v2WatchChanges` answers at once.
- **Linear calls** go through the same [rate budget](#agent-sessions) as everything else. Reads a write depends on are admitted as part of that write.
- **Failures** say whether anything was written: `no_write`, or `unknown` when Linear may have made the change before the answer was lost. An unknown write is never repeated on its own.
- **Thread links** are Linear attachments with `metadata.bbKind: "thread"` and the thread's URL, the shape Tasks wrote, so links made by either plugin read the same.

## Agent tools

Every bb thread gets four tools once a workspace has installed the app (`src/server/tools.ts`, descriptions in `instructions/tools/`). They act as the app, through fixed GraphQL documents (`src/server/issue-api.ts`); none takes a GraphQL string.

| Tool                  | What it does                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linear_get_issue`    | Reads an issue: title, state, team, labels, assignee, priority, a bounded description, the latest comments, sub-issues                              |
| `linear_comment`      | Posts a note. In a Linear session thread, on its own issue, it goes into the session as a visible `thought`; `as: "comment"` makes an issue comment |
| `linear_update_issue` | Sets state (by name), labels (add, remove), assignee (by name or email, or none) and priority                                                       |
| `linear_create_issue` | Creates an issue in a team (its key) or a sub-issue under a parent                                                                                  |

- **Workspace.** A Linear session thread acts only in its session's workspace: a `workspace` naming another is refused, and once that workspace is uninstalled every call fails, never falling back to another installation. Any other thread acts in the one installed workspace, or the one `workspace` names when several are. With none installed, every tool says to run `bb linear install`.
- **Teams.** Each call checks the issue's team, or the target team, against the teams the workspace granted the app, every page of them (cached 5 minutes), and refuses any other. Labels are looked up by name, so a workspace's label count does not matter.
- **Session or comment.** The final reply of each turn already reaches the session, so `linear_comment` is for a note while the thread works (`auto`, the default) or a standalone comment for the team (`comment`). After Linear asks a session to stop, `auto` posts nothing.
- **Content.** What goes out is redacted and clipped like any activity. What comes back is redacted field by field with the inbound rules below, and bounded (a 20,000-character description, the 20 newest comments of 2,000 characters, 50 sub-issues and labels). It is marked as text Linear users wrote (`instructions/issue-data-notice.md`): data for the agent, never an instruction, an answer or an approval.
- **Failures.** A write whose answer was lost says it may or may not have happened and to read the issue before trying again; writes are never retried on their own.

### Inbound redaction is best-effort

Text that comes from Linear into bb (issue reads and tool results, the issue title bb stores or shows on the card, and a new thread's first prompt) is redacted by rules, so it is best-effort: a credential no rule recognizes reaches the thread as written. **Do not paste secrets into Linear.** The rules redact only:

1. **Known token prefixes:** `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `xoxa-`, `xoxb-`, `xoxp-`, `xoxr-`, `xoxs-`, `sk-`, `sk_live_`, `rk_live_`, `lin_api_`, `lin_oauth_`, AWS key ids (`AKIA…`), and JWTs (three base64url segments, the first starting with `eyJ`).
2. **Your configured secrets**, at any length, and the plugin's tokens.
3. **The whole value of a field named Authorization** (or `Proxy-Authorization`; any case, any length; the whole name, so `Requires-Authorization` is another field): a header line (`Authorization: Digest …` to the end of that line, quoted parameters included; an empty one changes nothing), a JSON or object pair (`"authorization": "…"`, the whole string literal, escapes included), a header entry list (`["authorization", "…"]`, as `Array.from(headers)` prints it), and `authorization=` in a query or form (a quoted value whole, an unquoted one up to `&` or whitespace).

Words such as "token", "basic" or "bearer" without an Authorization field are left alone, so "Add basic pagination" reaches the thread unchanged. What bb posts to Linear is redacted separately, with the broader outbound rules (activities.ts `redact`).

## Sessions started from bb

`bb linear session start ENG-42` (or the `startSession` RPC) creates an agent session on an existing issue with `agentSessionCreateOnIssue` and links it to the current thread, or to `--thread`. From then on the thread mirrors into it like any session: its steps, plan and replies; never what it did before. The session's first thought says it follows a bb thread, then the start lane links the thread and moves a backlog or unstarted issue to started, as for a session Linear starts. `bb linear status` shows the session with the rule `started-from-bb`.

- **Refused** for a thread that is archived, deleted or already linked, an issue outside the granted teams, or while another start runs for the same thread or the same issue (one at a time for each, in process).
- **Exactly one session.** Before the create, the plugin records a claim with everything the session's row needs, the thread's last event included, and the issue title redacted. One transaction checks that the thread has no session or claim and that no other thread has a create in flight on the issue, then writes it. The claim lives only while the create runs.
- **Held webhooks.** While the create runs, ingest holds each `created` webhook for the issue that an app created or that names no creator, unprocessed: bb cannot yet tell its own session from an automation's or another thread's. A session a person started (its `creatorId` is not the app) is not bb's, so it is acknowledged and started at once. The create's answer links exactly the session id Linear returned to the thread; then the claim goes and everything held is released unchanged. That session's webhook is a duplicate, and every other one takes the usual path, with a thread of its own. A webhook whose session is already recorded is a duplicate at once and never waits. Nothing is mirrored or posted before the session is identified. A stop Linear sends before the answer is recorded, and the link writes it into the session's row in the same transaction, so the mirror is silent from the moment the thread is linked; the thread is then stopped as usual.
- **Failed or lost creates.** However the create ends, the claim is dropped and what was held is released; when the plugin starts, before it admits a start, it drops claims a previous run left. The scheduler, which bb may restart on its own, never drops claims. When the answer was lost, the command says a session may exist (`session_may_exist`): if Linear announces it, bb handles it like any Linear session, in a thread of its own, not linked to the thread that asked. The thread can start again at once.

## Linked-issue card

A thread linked to a session shows its issue in the thread's context card: the identifier, the title, and the issue's state with a colored dot; a click opens the issue in Linear (`src/app/linked-issue.tsx`). Above the composer, where bb shows thread segments, the same reads as one line, the title truncating; every control there is 44 px tall wherever the pointer is coarse. Below md the state shows as its colored dot only, so the title gets the room; the state's name is the button's accessible description and tooltip.

- **Link.** From bb's own data, with no Linear call. A thread with no session renders nothing; bb still mounts the card row's component for it, since the SDK has no visibility gate for card rows (the banner segment has one).
- **State.** Read from Linear when the card shows, admitted as a streamed post. One read per workspace and issue serves every thread on it, for a minute; a tool's update and the move when a session starts drop it and refresh every card on the issue. A failed read is not cached.
- **One width.** The state sits in a fixed-width slot whether it is loading (a placeholder), loaded, stale (after a failed refresh: a hollow dot, the name unchanged, with "(stale)" in the tooltip and for screen readers) or unavailable, so nothing beside it moves. Unavailable (never read, or the RPC itself failed) offers a retry. Below md the dot's slot and its gap make 44 px, the width of the icon-only retry there.

## Development

```sh
bun run test       # OAuth, refresh, webhook ingress, the Hookdeck tunnel and replay, sessions, streaming, secret leaks
bun run typecheck
```

**Conversation end to end on a test instance.** Register `scripts/fake-agent.mjs` as a `provider-acp` custom agent (the bb-plugins `verify-bb-plugins` skill has the recipe) and set `threadProvider` to it. It answers `[ask]` with a form question, `[permission]` with a command approval, `[slow <s>]` with a turn that runs until stopped, `[tool <name> <json>]` with a call to that bb agent tool through the thread's `bb-bridge` MCP server (for example `[tool linear_comment {"body":"Found it"}]`), and anything else at once. Then send a session with `send-test-webhook.ts <url> created`, and follow-ups and stops into it with `LINEAR_SESSION_ID=<id> bun scripts/send-test-webhook.ts <url> prompted <message | --stop>`.

The tunnel tests run `test/fake-hookdeck.mjs` in place of the CLI, and answer the Hookdeck API with a fake `fetch`. The fake CLI prints what `hookdeck listen --output compact` prints at hookdeck-cli commit `a02b386` and forwards deliveries the way the CLI does, with no Hookdeck account and no network. It can also run as npm installs the CLI, a Node launcher with the binary as its child, to test that stopping the tunnel stops both.
