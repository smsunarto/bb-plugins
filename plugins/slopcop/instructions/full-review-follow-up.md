- Rerun the premise pass only when the new changes alter the PR's approach.
- Rerun the lenses over the author's new changes only. Skip them when those changes touch no code.
  Write the prompts with:

  ```sh
  python3 "{{skillDir}}/scripts/start_review.py" \
    --repository {{repo}} --pr-number {{number}} \
    --base-sha "$(git merge-base {{headSha}} origin/{{baseBranch}})" --head-sha {{headSha}} \
    --context-file <context-file>{{helperFlags}}
  ```

- {{lensLaunch}}
- Each lens writes its report to the `report_file` in the manifest. Write the review only when this check
  prints the `--coverage` code. While it names a lens, wait for that lens:

  ```sh
  python3 "{{skillDir}}/scripts/lens_reports.py" <prompts_dir>
  ```

{{reviewWriting}}
