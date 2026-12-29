#!/usr/bin/env python3
"""Print the `git diff` that shows only the author's changes since the last reviewed head."""

import argparse
from pathlib import Path
import subprocess
import sys

GIT_TIMEOUT_SECONDS = 120


class RangeError(Exception):
    """The previously reviewed head cannot be compared with the new one."""


def git(checkout, *args, ok=(0,)):
    done = subprocess.run(['git', '-C', str(checkout), *args], capture_output=True, text=True,
                          timeout=GIT_TIMEOUT_SECONDS)
    if done.returncode not in ok:
        raise RangeError(f'git {args[0]} failed: {(done.stderr or done.stdout).strip()}')
    return done.stdout.strip()


def review_range(checkout, since, head, base):
    """Return the diff arguments for `since`..`head` without work from the base branch.

    A plain `git diff since head` also shows whatever the author merged or rebased in.
    Merging `since` with the head's own base first puts that work on the old side, so
    the diff keeps only the author's changes and conflict resolutions. Without base
    movement the merged tree is `since` itself. The merge writes only Git objects.
    """
    try:
        git(checkout, 'cat-file', '-e', f'{since}^{{commit}}')
    except RangeError as exc:
        raise RangeError(f'the previously reviewed head {since} is unavailable; '
                         'review the whole PR instead') from exc
    merge_base = git(checkout, 'merge-base', head, base)
    # Exit 1 means conflicts; the first line is still the tree, with markers in those files.
    merged = git(checkout, 'merge-tree', '--write-tree', '--no-messages', since, merge_base, ok=(0, 1))
    tree = merged.splitlines()[0]
    if tree == git(checkout, 'rev-parse', f'{since}^{{tree}}'):
        return since, head
    return tree, head


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, epilog='Returns 1 when the old head is unavailable.')
    parser.add_argument('--since', required=True, help='Previously reviewed head SHA')
    parser.add_argument('--head', required=True, help='Head SHA under review')
    parser.add_argument('--base', required=True, help='Base branch ref or commit, such as origin/main')
    parser.add_argument('--checkout', type=Path, default=Path.cwd(), help='Review worktree; defaults to the current directory')
    args = parser.parse_args(argv)
    try:
        print('git diff', *review_range(args.checkout, args.since, args.head, args.base))
    except (RangeError, OSError, subprocess.SubprocessError) as exc:
        print(exc, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
