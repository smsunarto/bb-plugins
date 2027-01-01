# Dev Cloud

Shuts down the cloud machine `scott-dev-cloud` once no bb thread has run on it for an hour, and wakes it from a button in the sidebar footer. It is for that one machine.

- **The footer icon** is a full cloud while the machine is on, an empty one with a Z while it sleeps, and one that pulses on the way from one to the other. An exclamation mark means something is wrong. bb puts a new footer item last, so it can be in the **More** menu.
- **The panel** behind it says the same in words, with when the machine goes to sleep or what keeps it on. **Wake** is there while it sleeps.

## What keeps it on

- A thread on it that starts, runs, stops, or waits for an approval or an answer. Hidden threads count.
- A background command, agent or workflow that a finished turn left running, as bb reports it. A dev server left running keeps the machine on until it ends.
- Anything that bb or Google can't say. Then the plugin looks again a minute later.

These do **not** keep it on: an open terminal, an SSH session, a program that bb didn't start, and a message that is queued or scheduled for later.

The hour begins when the last of these ends, and again each time the machine starts, also from Google's console. A restart of bb or of the plugin goes on counting. Right before a shutdown, the plugin looks at the threads once more. A thread that starts in the second after that is cut off by the shutdown.

## Settings

**Minutes until it sleeps** is how long nothing has to run on it: 60 by default, and 720 at most.

The plugin finds the machine in bb by the name it has at Google, `scott-dev-cloud`, so keep that name in bb. Without it nothing is shut down, and the panel says why. Google's project and zone are in `src/server/gcloud.ts`.

## How it talks to Google

bb's server runs `~/.local/share/native-cli/bin/gcloud` with the login that is there. The plugin holds no key. It describes, starts and stops the one machine, and nothing else.

While the machine is connected to bb, it asks once when the plugin starts and once before a shutdown. While the machine sleeps it asks every 5 minutes if someone has bb open, and every 30 if not. bb's own "suspend" isn't used, because it needs a machine that a plugin created, and this one was enrolled by hand.
