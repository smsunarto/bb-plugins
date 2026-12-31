---
name: machines
description: Shows how busy each machine connected to bb is, in CPU, memory, disk and GPU, and which threads use the most. Use before a heavy build or full test run, to pick a machine for work, or when a machine is slow.
---

# Machines

`bb machines` reads every connected machine and prints one line each. It changes nothing.

- **Before a heavy build or full test run:** run `bb machines --machine "<name>"` and compare the free memory with what the run needs. If it is short, run fewer workers, wait, or use another machine.
- **To pick a machine:** run `bb machines` and compare the lines.
- **When a machine is slow:** add `--top` for the threads and processes that use the most. Threads are listed by id; `bb thread show <id>` tells what one is.
- **In a script:** add `--json`. Amounts are bytes, shares go from 0 to 1, and times are milliseconds.

## Reading the numbers

- CPU and each thread's CPU are shares of the whole machine: one full core of 16 is 6%.
- Free memory is what programs can still get, so caches count as free.
- Disk is the volume with bb's data and checkouts.
- **STATE** other than `ok` names the shortage, or why the machine has no fresh numbers. **READ** says how old its numbers are.
- `-` means not known, never zero.
- `Unknown threads` are deleted ones, or those of another bb on that machine.

Processes of others are not yours to stop. If another thread fills the machine, tell the user.
