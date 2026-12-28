"""The follow-up range against real merges, rebases and conflicts."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('review_range.py')


class PullRequestRepo:
    """A repository on branch `pr`, cut from `main`."""

    def __init__(self, path):
        self.path = path
        path.mkdir()
        self.git('init', '--quiet', '--initial-branch=main')
        self.commit('shared.txt', 'base')
        self.git('checkout', '--quiet', '-b', 'pr')

    def git(self, *args, ok=(0,)):
        done = subprocess.run(['git', '-C', str(self.path), '-c', 'user.name=t', '-c', 'user.email=t@example.com',
                               '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', *args],
                              capture_output=True, text=True)
        if done.returncode not in ok:
            raise AssertionError(f'git {args}: {done.stderr}')
        return done.stdout.strip()

    def commit(self, name, text):
        (self.path / name).write_text(text + '\n')
        self.git('add', name)
        self.git('commit', '--quiet', '-m', f'{name}: {text}')
        return self.git('rev-parse', 'HEAD')

    def advance_main(self, name='unrelated.txt', text='from main'):
        self.git('checkout', '--quiet', 'main')
        self.commit(name, text)
        self.git('checkout', '--quiet', 'pr')

    def merge_main_then_commit(self, name, text):
        self.git('merge', '--quiet', '--no-edit', 'main')
        return self.commit(name, text)


class ReviewRangeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = PullRequestRepo(Path(tmp.name) / 'repo')

    def run_script(self, since, head):
        return subprocess.run([sys.executable, str(SCRIPT), '--since', since, '--head', head, '--base', 'main',
                               '--checkout', str(self.repo.path)], capture_output=True, text=True)

    def changed(self, since, head):
        done = self.run_script(since, head)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertRegex(done.stdout, r'^git diff [0-9a-f]{40} [0-9a-f]{40}\n$')
        _, _, old, new = done.stdout.split()
        return self.repo.git('diff', '--name-only', old, new).split()

    def test_plain_push_diffs_the_two_heads(self):
        since = self.repo.commit('feature.txt', 'one')
        head = self.repo.commit('feature.txt', 'two')
        self.assertEqual(self.run_script(since, head).stdout, f'git diff {since} {head}\n')

    def test_merged_base_work_is_left_out(self):
        since = self.repo.commit('feature.txt', 'one')
        self.repo.advance_main()
        head = self.repo.merge_main_then_commit('feature.txt', 'two')
        self.assertIn('unrelated.txt', self.repo.git('diff', '--name-only', since, head))
        self.assertEqual(self.changed(since, head), ['feature.txt'])

    def test_rebase_keeps_only_the_new_commit(self):
        since = self.repo.commit('feature.txt', 'one')
        self.repo.advance_main()
        self.repo.git('rebase', '--quiet', 'main')
        self.assertEqual(self.changed(since, self.repo.git('rev-parse', 'HEAD')), [])
        self.assertEqual(self.changed(since, self.repo.commit('feature.txt', 'two')), ['feature.txt'])

    def test_conflict_resolution_is_reviewed(self):
        since = self.repo.commit('shared.txt', 'pr side')
        self.repo.advance_main('shared.txt', 'main side')
        self.repo.git('merge', '--quiet', 'main', ok=(1,))
        head = self.repo.commit('shared.txt', 'resolved')
        self.assertEqual(self.changed(since, head), ['shared.txt'])

    def test_missing_reviewed_head_says_what_to_do(self):
        done = self.run_script('c' * 40, self.repo.commit('feature.txt', 'one'))
        self.assertEqual((done.returncode, done.stdout), (1, ''))
        self.assertIn('review the whole PR instead', done.stderr)


if __name__ == '__main__':
    unittest.main()
