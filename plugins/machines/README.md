# Machines

Shows how busy each machine connected to bb is, and which threads make it so.

- **The page**, in the sidebar's navigation, has a section per machine: CPU, memory and GPU now and over the last hour, and how full the disk is. Below that are the threads that use the most, then other programs. A thread's line adds up its agent, builds and test runs, and opens the thread.
- **The footer item** is two small meters, CPU on the left and memory on the right, for the busiest machine. It opens a panel with a line per machine, and a line opens the page there. bb puts a new footer item last. When the footer is full, the last ones are in its **More** menu: right-click the footer to change the order.
- **`bb machines`** prints the same numbers. `--top` adds threads and processes, `--machine <name>` picks one, `--json` is for scripts.

Amber means a machine has really been short for minutes: memory nearly gone for one, reading back from swap for two, or a full CPU for three. A build's peak never shows.

## What the numbers mean

| Number  | Linux                                                                                                    | macOS                                                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| CPU     | Share of all cores that worked. Waiting for a disk is not work.                                          | The same                                                                                                                        |
| Memory  | All but `MemAvailable`, so caches count as free                                                          | All but what `memory_pressure` says programs can still get                                                                      |
| Disk    | The volume with bb's data directory, as `df` counts it                                                   | The same                                                                                                                        |
| GPU     | What an AMD driver says, or what your own programs did on Intel's `i915` and `xe`. Others can't be read. | What the graphics driver says                                                                                                   |
| Threads | Exact: an agent's processes carry their thread's id                                                      | By the folder each agent works in, so a line can name two threads of one checkout. What can't be placed for sure stays with bb. |

On macOS, other processes are your own only, without the system's.

A program's memory leaves out what it shares with others on Linux, so lines can be added up.

## What it reads, and what it keeps

- **Names only.** It never reads command lines or arguments, which can hold secrets. On Linux it takes the one value `BB_THREAD_ID` from the environment of what bb started and of programs left behind, once for each and only for the user bb runs as, and wipes the rest at once. macOS can't give out one value alone, so nothing is read there.
- **Thread titles** show in bb only. The terminal prints ids, also with `--json`.
- **History** is in the bb server's memory: one hour in 120 steps. Nothing is written to disk. A restart begins a new hour.
- **Cost:** Linux reads files under `/proc` and `/sys` and starts no process. macOS runs `sysctl`, `ioreg`, `ps` and, once for each agent and program left behind, `lsof`. Machines are read every 30 seconds, and every 5 while the page or the panel is open. Processes and the Mac's GPU take more work, so they are read every 60 seconds, and every 30 while something is open. A tool that fails waits for its next turn, or for **Retry**.
- **Which machines:** those you connected yourself. Cloud machines are left out. Each is read on its own, so one that sleeps holds up nobody.

## Development

`vp test run` covers both systems' readers with recorded output and a made-up `/proc`. The macOS part has not run on a Mac yet; `test/fixtures/macos.ts` says where its samples come from.
