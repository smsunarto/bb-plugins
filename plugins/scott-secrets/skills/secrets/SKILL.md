---
name: secrets
description: "Asks the user for API keys, tokens, or passwords through a secure form that writes a dotenv file, or runs a command with sudo after the user approves it. Use instead of asking for a credential in chat, and when sudo needs a password."
---

# Request secrets securely

```bash
bb secret request OPENAI_API_KEY RESEND_API_KEY \
  --purpose "Configure application credentials" \
  --describe OPENAI_API_KEY "OpenAI API key used by the server" \
  --describe RESEND_API_KEY "Resend API key used for transactional email" \
  --write-env .env.local
```

1. Find the variable names in the docs or `.env.example`. Don't open an existing
   env file that holds secrets.
2. Ask for every variable you know of in one request, each with a short plain
   description, plus a purpose and the exact file to write.
3. The command waits until the user submits or cancels.
4. Trust its result: the path, the names, and the added, updated, and unchanged
   counts. Never check with `cat`, `sed`, `env`, or anything else that shows the
   file.

Never put a secret value in a command argument, prompt, comment, log, or message.

A relative `--write-env` starts at the current directory; an absolute one can be
anywhere on the thread's machine.

## Without an environment

A bb harness thread must name the destination machine and an absolute path. The
machine running the CLI is _not_ automatically the destination:

```bash
bb secret request OPENAI_API_KEY --host <machine> \
  --purpose "Configure application credentials" \
  --describe OPENAI_API_KEY "OpenAI API key used by the server" \
  --write-env /home/me/my-app/.env.local
```

- When several machines share a name, the CLI refuses it and lists the ids. Pass
  the id.
- A thread that has a machine can write only there, so leave `--host` off.

A plugin calls the same form through
`plugins.callRpc({ pluginId: "scott-secrets", method: "request", input: { threadId, names: ["OPENAI_API_KEY"], host: "<machine>", writeEnv: "/absolute/path/.env.local" }, outputSchema })`
and gets only metadata back.

## When it fails

- **Duplicate assignments in the file**: fix the structure without reading the
  values, then run the request again.
- **Repeated write conflicts**: run the same request again. Don't fall back to
  asking in chat.
- **Blocked by a sandbox**: the CLI needs loopback access to the bb server.
  Claude's macOS folder sandbox allows it; Linux and other sandboxes may ask for
  approval.

## Run a command as root

When `sudo -n <command>` fails because a password is required, run the command through `bb secret sudo` instead. Do not request `SUDO_PASSWORD` into a dotenv file.

```bash
bb secret sudo --purpose "Install the PostgreSQL client" -- pacman -S --noconfirm postgresql-libs
```

- Put the whole command after `--`, as separate arguments. There is no shell: for pipes, redirection, or several steps, write `-- sh -c '…'`, and keep that script short enough for the user to read.
- Give one `--purpose` line that says why the command needs root.
- The first request in a thread shows the user the exact command, its working directory, and the host, and asks for the password. Later requests from the same thread run without a form until the cache window (15 minutes by default, fixed from when the password was typed) ends. The password stays in memory on the thread's host and is never written to disk or shown to you.
- The command runs non-interactively: its stdin is closed, so a prompt reads end-of-file and usually aborts. Pass flags such as `--noconfirm` or `-y`. `--timeout` (default 600 seconds) ends a command that runs too long.
- The call blocks while the user decides, then while the command runs. Give your shell tool a timeout longer than both, or run it in the background; a shell timeout that cuts the CLI off abandons the request.
- The CLI exits with the command's exit code and prints its stdout and stderr. Each stream is captured up to 4 MiB.
- Run one command per meaningful step, even when no form appears. Do not batch unrelated root changes into one `sh -c`, and tell the user what you ran as root in your reply.
- Never answer a sudo form yourself with `bb thread interactions respond` or any other API. Approval must come from the user.

Errors:

- `sudo_request_denied`: the user declined the password form. Do not retry the same command; ask what they want instead.
- `sudo_auth_failed`: sudo rejected the password, and nothing ran. Rerun once so the user can type it again. Stop and tell the user if it fails again, since repeated failures can lock the account.

`bb secret forget-sudo` drops this thread's cached password. Run it when the user asks, or after a sensitive task the user wants closed off.
