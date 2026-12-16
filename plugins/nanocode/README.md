# Nanocode for bb

Select **Nanocode** in bb’s model picker to run [Nanocode 1.0](https://github.com/nanocodexyz/nanocode/releases/tag/v1.0.0) on the machine that owns the checkout. This private plugin uses bb’s provider SDK and native composer, timeline, and machine settings.

## Set up a machine

Install this plugin from the repository root with `bb plugin install ./plugins/nanocode`. The bb server loads the plugin once. Each checkout machine needs its own Nanocode CLI and model sign-in.

- Run `nanocode --version` on the checkout machine. The minimum version is 1.0.0. When the CLI is missing and Cargo is available on macOS or Linux, bb offers a build from the pinned 1.0.0 source revision. Manage an existing installation with its original installer.
- The bridge checks `BB_NANOCODE_EXECUTABLE` first, then searches PATH, `~/.nanocode/bin`, and `~/.cargo/bin` for `nanocode`. An explicit override must work. It never runs the `nc` alias.
- Run `nanocode` interactively and use `/login codex`, `/login claude`, or `/login google` for the models you use. The provider checks the installed version. Nanocode checks the selected account when you send a prompt.
- Check the model list with `bb provider models nanocode --machine "<machine name>"`. The picker reads `nanocode models` and `nanocode default` on that machine. It offers the listed thinking levels and speeds. Nanocode’s paid Tempo models, tools, and local payment proxy are disabled. Normal model charges and account limits still apply.

## Use a thread

**Full Access is required.** Nanocode’s headless CLI can execute commands without an approval callback. Use a trusted checkout. The plugin does not offer approval prompts or plan mode.

Choose **Solo** to disable subagents or **Allow subagents** to make them available. Codex models can use **Code Mode** to group calls in JavaScript or **Direct tools** to call tools individually. bb shows the union of available options before the first prompt.

A thread keeps its Nanocode model and session on the original machine. Start another thread to change the model. You can change effort and speed between prompts. Steering queues input behind the running prompt. Stop interrupts that run and drops outstanding follow-ups. bb can resume the last saved session. There is no fork, manual compaction, or provider-side archive operation.

## Data and tools

- The bridge sends prompt text, bb instructions, and a skill index on stdin. It refreshes changed instructions and skills on later prompts. Files and images are referenced by path on the checkout machine. Inline images are temporary files for the current prompt.
- Each bb thread has a private Nanocode home under the host’s provider data directory. It holds Nanocode’s session store and a small `binding.json` that ties the native session to the bb thread. The bridge resumes by ID and never guesses from the working directory.
- During a prompt, bb’s dynamic tools are available through a loopback MCP endpoint scoped to that thread. The bridge combines them with the machine’s Nanocode `mcp.json` and bb-provided HTTP servers in a temporary private file. bb entries win name collisions. The name `bb` is reserved for the tool relay. The original config remains untouched.
- Nanocode emits JSON lines for messages, reasoning summaries, tools, and token usage. The estimated context meter uses the latest model call. The bridge limits large tool previews and disables Nanocode telemetry for its commands.

## Development

From the repository root, run `bun run --cwd plugins/nanocode test` and `bun run --cwd plugins/nanocode typecheck`. The tests use the public SDK conformance suite, a subprocess fixture, and an isolated loopback MCP client. They require no provider credentials.
