"""The scratch checkout's lifecycle against a fake bb and a real Git worktree."""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

from test_review_range import PullRequestRepo

SCRIPT = Path(__file__).with_name('scratch_checkout.py')
FAKE_BB = r'''#!/usr/bin/env python3
import json, os, sys
args = [arg for arg in sys.argv[1:] if arg != '--json']
with open(os.environ['CALL_LOG'], 'a') as log:
    log.write(json.dumps(args) + '\n')
if args[:2] == ['environment', 'create']:
    print(json.dumps({'id': 'env_scratch'}))
elif args[:2] == ['environment', 'list']:
    print(os.environ.get('FAKE_LIST', '[]'))
elif args[:2] == ['environment', 'delete']:
    print('{}')
elif args[2] == 'env_thread':
    print(json.dumps({'hostId': 'host_here'}))
else:
    shown = sum('show' in line for line in open(os.environ['CALL_LOG'])) - 2
    statuses = os.environ.get('FAKE_STATUS', 'creating,provisioning,ready').split(',')
    print(json.dumps({'status': statuses[min(shown, len(statuses) - 1)], 'statusMessage': 'why', 'path': '/main',
                      'additionalPaths': [{'replaces': os.environ['FOLDER'], 'path': os.environ['WORKTREE']}]}))
'''


class ScratchCheckoutTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.repo = PullRequestRepo(self.root / 'repo')
        self.head = self.repo.commit('feature.txt', 'pr')
        self.worktree = self.root / 'worktree'
        self.repo.git('worktree', 'add', '--quiet', '-b', 'scratch', str(self.worktree), 'main')
        fake = self.root / 'bin' / 'bb'
        fake.parent.mkdir()
        fake.write_text(FAKE_BB)
        fake.chmod(0o755)
        self.log = self.root / 'calls.jsonl'
        self.env = dict(os.environ, PATH=f'{fake.parent}:{os.environ["PATH"]}', CALL_LOG=str(self.log),
                        SLOPCOP_SCRATCH_POLL='0.05',
                        TMPDIR=str(self.root), BB_ENVIRONMENT_ID='env_thread', FOLDER=str(self.repo.path),
                        WORKTREE=str(self.worktree))

    def argv(self, *command, flags=()):
        return [sys.executable, str(SCRIPT), '--project', 'proj_1', '--folder', str(self.repo.path),
                '--head', self.head, '--pr-number', '7', *flags, '--', *command]

    def run_script(self, *command, flags=(), **env):
        done = subprocess.run(self.argv(*command, flags=flags), capture_output=True, text=True,
                              env=dict(self.env, **env))
        return done, self.calls()

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def test_runs_at_the_pr_head_and_deletes_the_checkout(self):
        done, calls = self.run_script('cat', 'feature.txt')
        self.assertEqual((done.returncode, done.stdout), (0, 'pr\n'), done.stderr)
        create = calls[2]
        self.assertEqual(create[create.index('--machine') + 1], 'host_here')
        self.assertEqual(json.loads(create[create.index('--inputs') + 1])['folders'], [str(self.repo.path)])
        self.assertEqual(calls[-1], ['environment', 'delete', 'env_scratch'])

    def test_passes_the_commands_failure_through_and_still_deletes(self):
        done, calls = self.run_script('sh', '-c', 'exit 3')
        self.assertEqual(done.returncode, 3)
        self.assertEqual(calls[-1][:2], ['environment', 'delete'])

    def test_a_failed_checkout_is_reported_and_deleted(self):
        done, calls = self.run_script('true', FAKE_STATUS='error')
        self.assertEqual(done.returncode, 1)
        self.assertIn('checkout is error: why', done.stderr)
        self.assertEqual(calls[-1][:2], ['environment', 'delete'])

    def test_removes_what_a_killed_run_left_on_this_machine(self):
        left = [{'id': 'env_left', 'name': 'slopcop-scratch-abc', 'hostId': 'host_here'},
                {'id': 'env_other_machine', 'name': 'slopcop-scratch-abc', 'hostId': 'host_there'},
                {'id': 'env_unrelated', 'name': None, 'hostId': 'host_here'}]
        done, calls = self.run_script('true', FAKE_LIST=json.dumps(left))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual([call[2] for call in calls if call[1] == 'delete'], ['env_left', 'env_scratch'])

    def test_no_room_creates_nothing(self):
        done, calls = self.run_script('true', flags=['--min-free-gb', '1000000', '--wait', '0'])
        self.assertEqual((done.returncode, calls), (75, []))

    def test_stopping_it_deletes_the_checkout_and_the_command(self):
        started = self.root / 'started'
        child = subprocess.Popen(self.argv('sh', '-c', f'echo $$ > {started}; exec sleep 60'), env=self.env,
                                 stderr=subprocess.DEVNULL)
        while not (started.exists() and started.read_text()):
            self.assertIsNone(child.poll())
            time.sleep(0.05)
        child.send_signal(signal.SIGTERM)
        self.assertEqual(child.wait(20), 143)
        self.assertEqual(self.calls()[-1][:2], ['environment', 'delete'])
        with self.assertRaises(ProcessLookupError):
            os.kill(int(started.read_text()), 0)


if __name__ == '__main__':
    unittest.main()
