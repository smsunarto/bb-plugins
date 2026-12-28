"""CLI contract tests for the lens report check."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from lens_reports import LENS_IDS, coverage_code, done_line, report_file

SCRIPT = Path(__file__).with_name('lens_reports.py')
HEAD = 'b' * 40


class LensReportsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / 'target.json').write_text(json.dumps({'head_sha': HEAD}))
        for lens in LENS_IDS:
            self.report(lens)

    def report(self, lens, ending=None):
        report_file(self.dir, lens).write_text(f'Findings\n\n{done_line(lens) if ending is None else ending}\n')

    def check(self, *extra):
        return subprocess.run([sys.executable, str(SCRIPT), str(self.dir), *extra], capture_output=True, text=True)

    def test_prints_the_code_once_every_lens_is_in(self):
        done = self.check()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn(f'--coverage {coverage_code(HEAD)}', done.stdout)
        # lib/core.test.ts pins the same value for lib/coverage.ts.
        self.assertEqual(coverage_code(HEAD), '74e6ff747b55')

    def test_names_a_lens_that_is_missing_or_still_writing(self):
        report_file(self.dir, 'H').unlink()
        self.report('C', ending='half a table')
        self.report('J', ending=done_line('A'))
        waiting = self.check()
        self.assertEqual(waiting.returncode, 1)
        self.assertNotIn('--coverage', waiting.stdout)
        self.assertEqual([line[5] for line in waiting.stdout.splitlines() if line.startswith('Lens ')], ['C', 'H', 'J'])
        self.assertIn('8 of 11', waiting.stdout)

    def test_accepts_a_recorded_failure_only_with_its_error(self):
        report_file(self.dir, 'H').unlink()
        self.assertEqual(self.check('--failed', 'H=').returncode, 2)
        self.assertEqual(self.check('--failed', 'Z=quota').returncode, 2)
        failed = self.check('--failed', 'H=quota exceeded')
        self.assertEqual(failed.returncode, 0, failed.stderr)
        self.assertIn('Lens H: failed: quota exceeded', failed.stdout)

    def test_rejects_a_folder_without_a_target(self):
        (self.dir / 'target.json').unlink()
        self.assertEqual(self.check().returncode, 2)


if __name__ == '__main__':
    unittest.main()
