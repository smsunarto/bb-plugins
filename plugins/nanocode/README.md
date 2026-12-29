# Nanocode for bb

Select **Nanocode** in bb’s model picker to run [Nanocode 1.0](https://github.com/nanocodexyz/nanocode/releases/tag/v1.0.0) on the machine that owns the checkout. This private plugin uses bb’s provider SDK and native composer, timeline, and machine settings.

## Set up a machine

Install this plugin from the repository root with `bb plugin install ./plugins/nanocode`. The bb server loads the plugin once. Each checkout machine needs its own Nanocode CLI.

- Run `nanocode --version` on the checkout machine. The minimum version is 1.0.0. When the CLI is missing and Cargo is available on macOS or Linux, bb offers a build from the pinned 1.0.0 source revision. Manage an existing installation with its original installer.
- The bridge checks `BB_NANOCODE_EXECUTABLE` first, then searches PATH, `~/.nanocode/bin`, and `~/.cargo/bin` for `nanocode`. An explicit override must work. It never runs the `nc` alias.
- For local sign-in, run `nanocode` interactively and use `/login codex`, `/login claude`, or `/login google` for the models you use. You can skip local Claude and Codex sign-in when using Account Pooler.
- Check the model list with `bb provider models nanocode --machine "<machine name>"`. The picker reads `nanocode models` and `nanocode default` on that machine. It offers the listed thinking levels and speeds. Nanocode’s paid Tempo models, tools, and local payment proxy are disabled. Normal model charges and account limits still apply.

## Use Account Pooler

Turn on **Use Account Pooler** in Nanocode’s plugin settings or run `bb plugin config nanocode set accountPool true`. The switch starts off on a fresh install. It applies to BB’s Nanocode provider across all checkout machines. Standalone CLI sessions and Gemini keep their existing connections.

Run `bb nanocode pool` to check whether the hub offers each route. Add `--json` for scripts. This check sends no prompts and cannot confirm a model entitlement or remaining quota. If a route is unavailable, check `bb pool status` and the accounts enabled for that provider. A pooled request stops if its route fails. It never retries against a local account. To return to machine sign-in for both families, turn off the switch before the next turn.

For GPT and Claude turns, the host gives Nanocode a temporary loopback endpoint for each family, including delegated calls. The bridge sends model requests through BB’s authenticated connection to the server. The server resolves Account Pooler’s plugin route for each request. The pool selects the account using its current rules. The account credentials and plugin token stay on the server. Nanocode 1.0 saves custom OpenAI defaults, so the bridge gives each pooled turn a disposable settings directory alongside its persistent conversation store.

## Use a thread

**Full Access is required.** Nanocode’s headless CLI can execute commands without an approval callback. Use a trusted checkout. The plugin does not offer approval prompts or plan mode.

Choose **Solo** to disable subagents or **Allow subagents** to make them available. Codex models can use **Code Mode** to group calls in JavaScript or **Direct tools** to call tools individually. bb shows the union of available options before the first prompt.

A thread keeps its Nanocode model and session on the original machine. Start another thread to change the model. You can change effort and speed between prompts. Steering queues input behind the running prompt. Stop interrupts that run and drops outstanding follow-ups. bb can resume the last saved session. There is no fork, manual compaction, or provider-side archive operation.

## Data and tools

- The bridge sends prompt text, bb instructions, and a skill index on stdin. It refreshes changed instructions and skills on later prompts. Files and images are referenced by path on the checkout machine. Inline images are temporary files for the current prompt.
- Each bb thread has a private Nanocode home under the host’s provider data directory. It holds Nanocode’s session store and a small `binding.json` that ties the native session to the bb thread. The bridge resumes by ID and never guesses from the working directory.
- During a prompt, a loopback endpoint offers Nanocode two MCP servers. `bb` has bb’s own tools for the thread. `bb_connections` has the tools of your MCP connections, such as `linear__create_issue`, which the bridge reads from bb’s gateway and calls there. Nanocode finds both with `tool_search`, so their number does not change the size of the first request.
- The first `tool_search` of a prompt reads the connections’ tools again. It waits up to 5 seconds, then goes on with the last list it has while the gateway finishes. One connection that hangs therefore holds up neither the thread’s own tools nor the other connections for long. A thread opened while no connection was on gets `bb_connections` when bb next opens its session.
- The bridge combines these two with the machine’s Nanocode `mcp.json` and any other server bb provides, in a temporary private file. bb entries win name collisions. bb’s access key and the gateway’s token stay in the bridge, out of that file and the CLI’s environment. The original config remains untouched.
- Nanocode emits JSON lines for messages, reasoning summaries, tools, and token usage. The estimated context meter uses the latest model call. The bridge limits large tool previews and disables Nanocode telemetry for its commands.

## Development

From the repository root, run `bun run --cwd plugins/nanocode test` and `bun run --cwd plugins/nanocode typecheck`. The tests use the public SDK conformance suite, a subprocess fixture, and isolated loopback MCP and model endpoints. They require no provider credentials.
