#!/usr/bin/env python3
"""Check that every SlopCop lens has reported before the review is written."""

import argparse
import hashlib
import json
from pathlib import Path
import sys

LENS_IDS = tuple('ABCDEFGHJKI')


def done_line(lens):
    """The last line of a finished report; a file without it is still being written."""
    return f'<!-- lens {lens} done -->'


def report_file(prompts_dir, lens):
    return prompts_dir / f'report-{lens}.md'


def coverage_code(head_sha):
    """What `bb slopcop review --coverage` expects; lib/coverage.ts computes the same."""
    return hashlib.sha256(f'slopcop-coverage:{head_sha.lower()}'.encode()).hexdigest()[:12]


def state(prompts_dir, lens):
    path = report_file(prompts_dir, lens)
    if not path.is_file():
        return 'no report yet'
    lines = path.read_text(encoding='utf-8', errors='replace').rstrip().splitlines()
    if not lines or lines[-1].strip() != done_line(lens):
        return f'report has no closing {done_line(lens)} line yet'
    return None


def failure(value):
    lens, _, reason = value.partition('=')
    if lens not in LENS_IDS or not reason.strip():
        raise argparse.ArgumentTypeError('expected <lens letter>=<exact error>')
    return lens, reason.strip()


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog='Prints the --coverage code for `bb slopcop review` once all eleven lenses have '
        'reported or failed. Returns 1 while any is missing and 2 on invalid input.')
    parser.add_argument('prompts_dir', type=Path, help='The prompts_dir that start_review.py printed')
    parser.add_argument('--failed', type=failure, action='append', default=[], metavar='LENS=ERROR',
                        help='A lens whose one retry failed too, with its exact error (repeatable)')
    args = parser.parse_args(argv)
    try:
        head = json.loads((args.prompts_dir / 'target.json').read_text(encoding='utf-8'))['head_sha']
    except (OSError, ValueError, KeyError):
        parser.error(f'{args.prompts_dir} was not written by start_review.py')
    failed = dict(args.failed)
    missing = {lens: why for lens in LENS_IDS if lens not in failed and (why := state(args.prompts_dir, lens))}
    if missing:
        for lens, why in missing.items():
            print(f'Lens {lens}: {why}')
        print(f'{len(LENS_IDS) - len(missing)} of {len(LENS_IDS)} lenses are in. Do not write or post the review yet.')
        return 1
    print('Every lens is in. Read these reports, then post with '
          f'--coverage {coverage_code(head)}')
    for lens in LENS_IDS:
        print(f'Lens {lens}: ' + (f'failed: {failed[lens]}' if lens in failed else str(report_file(args.prompts_dir, lens))))
    return 0


if __name__ == '__main__':
    sys.exit(main())
