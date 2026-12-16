---
name: captain-access
description: Handle manual access, Aside handoffs, expired sessions, secret requests and multi-step approvals for a Captain.
---

# Manual access

Use `bb captain ask --kind access` for access or `bb captain post --kind blocker` for a blocker with no choice. Read their help for flags.

- Do sign-ins and device or OAuth flows yourself; use `--kind access` only for an account, a password, a 2FA step, or an approval the user must arrange.
- **For a manual step only the user can do** (a sign-in, a browser step, an approval): tell the user where to act in the access ask or blocker note.
  - Include `--task <key>` for a crew step. Follow the workspace browser policy. For a shareable page use `--url <https-url> --url-label "<label>"` with a label of at most 24 columns.
  - For a session-bound Aside step, name the open tab and remaining action in `--detail`. No BB session is required. Reserve `--browser-session` for a real BB desktop session when workspace policy allows it. Never forward credentials or one-time URLs.
  - **For two or more transferable steps with safe links or secret requests:** open the access ask with `--steps-file`, so the banner walks the user through one step at a time (`bb captain ask --help` gives the shape). Give each step its own `link` URL, and each credential a `secret` step; keep `--detail` to what is blocked.
    - A `secret` step fills only the `bb secret request <NAME> --write-env <file>` bound to it. Right after the ask, run that request for the one variable in the background from the checkout root, then `bb captain ask bind <id> --step <n>`; the ask prints both. **If the task's crew already has one pending:** bind theirs with `--thread <crew thread>` instead. **If the user already submitted it in bb's own form:** a plain bind names its id; bind it with `--interaction <id>`, and the step reads sent. Check the destination bind prints. Never ask for a credential's value any other way.
    - **If the step shows the request cancelled:** run a new request and bind it the same way.
    - The step reads `sent` once the user hands the value to that request; the secrets plugin writes the file after. Whoever ran the background `bb secret request` checks its exit status and value-free summary before using the variable. **If it failed or printed `dotenv_write_conflict`:** report it as `Blocked:` (for your own request, a blocker note), and run a new request.
  - Keep a single action in `--detail`. Use the link, open tab or steps file from the crew's report. Pass a Drive steps file unchanged as `--steps-file drive:crew/<key>-steps.json`. If the user cannot locate the action, request clarification from the crew with `bb captain tell`.
  - If the handoff expired, have the crew reopen the flow and check the remaining step. Replace stale instructions with the fresh handoff. A repeated ask retains omitted session fields, so never reuse an expired session for a link-only or Aside handoff.
- A crew thread's pending form, approval, question or plan-mode plan, and a secret request in your own thread, show in the banner on their own with a button to the form. Open no ask for them.
