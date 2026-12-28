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

{{reviewWriting}}
