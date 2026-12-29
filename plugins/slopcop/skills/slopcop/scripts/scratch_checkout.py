#!/usr/bin/env python3
"""Run one command in a throwaway bb worktree at a PR head, then delete the worktree."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time

POLL_SECONDS = float(os.environ.get('SLOPCOP_SCRATCH_POLL', 3))
PREPARING = ('creating', 'provisioning')  # The rest are ready or terminal.
NAME_PREFIX = 'slopcop-scratch-'
BUSY = 75  # EX_TEMPFAIL: nothing ran; the machine had no room.


class ScratchError(Exception):
    """The checkout could not be prepared or removed."""


def bb(*args):
    done = subprocess.run(['bb', *args, '--json'], capture_output=True, text=True)
    try:
        value = json.loads(done.stdout)
    except ValueError:
        value = None
    if done.returncode or value is None:
        raise ScratchError(f'bb {" ".join(args[:2])} failed: {(done.stderr or done.stdout).strip()}')
    return value


def say(message):
    print(f'[scratch-checkout] {message}', file=sys.stderr, flush=True)


def free_memory_gb():
    """Memory a new process can use, or None where the kernel does not report it (macOS)."""
    try:
        meminfo = Path('/proc/meminfo').read_text()
    except OSError:
        return None
    return int(re.search(r'^MemAvailable:\s+(\d+) kB', meminfo, re.MULTILINE).group(1)) / 1024**2


def wait_for_room(lock, min_free_gb, deadline):
    """Hold the machine-wide lock and see enough free memory, or return why not."""
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            free = free_memory_gb()
            if free is None or free >= min_free_gb:
                return None
            fcntl.flock(lock, fcntl.LOCK_UN)
            reason = f'{free:.0f} GB of memory is free and this needs {min_free_gb:g} GB'
        except BlockingIOError:
            reason = 'another scratch checkout is running'
        if time.monotonic() >= deadline:
            return reason
        time.sleep(POLL_SECONDS)


def delete(environment):
    try:
        bb('environment', 'delete', environment)
        say(f'deleted {environment}')
    except ScratchError as exc:
        say(f'could not delete {environment}; run `bb environment delete {environment}`: {exc}')


def sweep(machine):
    """Delete checkouts a killed run left behind. The lock proves no other run owns one."""
    for environment in bb('environment', 'list'):
        if (environment.get('name') or '').startswith(NAME_PREFIX) and environment['hostId'] == machine:
            delete(environment['id'])


def create(args, machine):
    inputs = {'branch': {'kind': 'default'}, 'folders': [args.folder] if args.folder else []}
    return bb('environment', 'create', '--project', args.project, '--machine', machine,
              '--provider', 'git-worktree', '--inputs', json.dumps(inputs),
              '--name', NAME_PREFIX + args.head[:12])['id']


def wait_until_ready(environment, deadline):
    while True:
        state = bb('environment', 'show', environment)
        if state['status'] == 'ready':
            return state
        if state['status'] not in PREPARING or time.monotonic() >= deadline:
            raise ScratchError(f'checkout is {state["status"]}: {state.get("statusMessage")}')
        time.sleep(POLL_SECONDS)


def checkout_path(state, folder):
    if not folder:
        return state['path']
    for extra in state['additionalPaths']:
        if extra['replaces'] == folder:
            return extra['path']
    raise ScratchError(f'the checkout has no copy of {folder}')


def git(path, *args):
    done = subprocess.run(['git', '-C', path, *args], capture_output=True, text=True)
    if done.returncode:
        raise ScratchError(f'git {args[0]} failed: {done.stderr.strip()}')


def pin(path, head, pr_number):
    try:
        git(path, 'cat-file', '-e', f'{head}^{{commit}}')
    except ScratchError:
        git(path, 'fetch', '--quiet', '--no-tags', 'origin', f'refs/pull/{pr_number}/head')
    git(path, 'checkout', '--quiet', '--detach', head)


def run(command, path, timeout):
    """Run in its own process group, so a timeout or signal also stops what it started."""
    child = subprocess.Popen(command, cwd=path, start_new_session=True)
    try:
        return child.wait(timeout)
    except subprocess.TimeoutExpired:
        raise ScratchError(f'the command ran longer than {timeout}s') from None
    finally:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                break
            time.sleep(2)
        child.wait()


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog=f'Everything after -- runs in the checkout. Exits with its status, {BUSY} when the machine had no '
        'room and nothing ran, or 1 when the checkout failed. Write results outside the checkout, such as to '
        '$BB_THREAD_STORAGE: it is deleted afterwards. Only one scratch checkout runs per machine.')
    parser.add_argument('--project', required=True, help='bb project ID that owns the checkout')
    parser.add_argument('--folder', help='Path of the project folder to branch, when the PR is not in the project\'s main repository')
    parser.add_argument('--head', required=True, help='Full PR head SHA')
    parser.add_argument('--pr-number', required=True, type=int)
    parser.add_argument('--machine', help='Machine ID; defaults to this thread\'s machine')
    parser.add_argument('--min-free-gb', type=float, default=0, help='Memory that must be free before starting (Linux)')
    parser.add_argument('--wait', type=int, default=600, help='Seconds to wait for room (default 600)')
    parser.add_argument('--timeout', type=int, default=3600, help='Seconds the command may run (default 3600)')
    parser.add_argument('command', nargs='+', help='Command to run, after --')
    args = parser.parse_args(argv)
    if not re.fullmatch(r'[0-9a-f]{40}', args.head):
        parser.error('--head must be a full 40-character SHA')
    if args.folder:
        args.folder = os.path.abspath(os.path.expanduser(args.folder))
    return args


def main(argv=None):
    args = parse_args(argv)
    # Turn a stop request into an exception, so the checkout is still deleted.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(128 + signal.SIGTERM))
    with open(Path(tempfile.gettempdir()) / f'slopcop-scratch-{os.getuid()}.lock', 'w') as lock:
        busy = wait_for_room(lock, args.min_free_gb, time.monotonic() + args.wait)
        if busy:
            say(f'not started: {busy}')
            return BUSY
        environment = None
        try:
            machine = args.machine or bb('environment', 'show', os.environ['BB_ENVIRONMENT_ID'])['hostId']
            sweep(machine)
            environment = create(args, machine)
            say(f'preparing {environment}')
            path = checkout_path(wait_until_ready(environment, time.monotonic() + 1800), args.folder)
            pin(path, args.head, args.pr_number)
            say(f'running in {path}')
            return run(args.command, path, args.timeout)
        except ScratchError as exc:
            say(str(exc))
            return 1
        finally:
            if environment:
                delete(environment)


if __name__ == '__main__':
    raise SystemExit(main())
