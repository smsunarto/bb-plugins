# Machines

Machines shows how busy each machine connected to bb is: CPU, memory, disk and GPU, the last hour, and which threads and programs use the most. It has a page, a sidebar footer item with a panel, and `bb machines`.

## Sub-features

- `ma-page` is one section per machine with four numbers, three graphs of the last hour, a bar for the disk, and two lists.
- `ma-threads` adds up a thread's agent, builds and test runs on one line, which links to the thread.
- `ma-footer` is two meters for the busiest machine. bb's tooltip and the button's `aria-description` say them in words.
- `ma-panel` opens above the footer with a line per machine. A line opens the page at that machine.
- `ma-pressure` turns the short number amber after minutes of real shortage.
- `ma-offline` keeps a dropped machine's last numbers with `Offline, numbers from … ago`.
- `ma-problem` says why a machine can't be read, with **Retry**. The row shimmers until Retry has answered.
- `ma-cli` prints the same numbers in the terminal, without thread titles.

## How to get to it (user POV)

- Click **Machines** in the sidebar's navigation, or open `/plugins/machines/machines`. A machine's id behind it opens the page at that machine.
- Click the two meters in the sidebar footer, or **Machines** in **More footer actions** when the footer is full.
- Run `bb machines`.

## Driving it with agent-browser

Preconditions:

- The doctor passes with `--plugin machines`. The test instance's only host is this Linux machine, so the page has one section unless you answer the RPC yourself.

- **Page (`ma-page`).** Open `$URL/plugins/machines/machines`. The section shows CPU, Memory, GPU and Disk. Compare with `free -b`, `top -bn2 -d5` and `df -k` run at the same moment.
- **Threads (`ma-threads`).** Run a build in a thread and keep the page open for a minute. The thread's line has the build's CPU, and its link opens the thread.
- **Panel (`ma-panel`).** Click `[data-footer-item="plugin:machines/machines"] button`. Click a line: the page opens and the panel closes.
- **Other states (`ma-pressure`, `ma-offline`, `ma-problem`).** Answer `POST **/api/v1/plugins/machines/rpc/overview` in the browser with `overview()` from `plugins/machines/test/fixtures/overview.ts`.
- **Terminal (`ma-cli`).** Run `"$TB" machines --top`, then `"$TB" machines --json` and check that no thread title is in it.

## Gotchas

- Live has the plugin only once it is installed there. Until then, install it on the test bb with `"$TB" plugin install "$INST/src/plugins/machines" --yes`.
- The first reading of a machine takes a second. Processes are read every 30 seconds while the page is open, so a build shows up after that.
- Live and the test bb run on the same machine. Live's agents count as other processes on the test bb, and what they left behind as `Unknown threads`.
- A new footer item starts last, so it can be in the More menu.
