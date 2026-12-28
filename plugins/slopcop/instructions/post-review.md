## POSTING

Submit your review with one `bb slopcop review` call. It posts the summary and
every inline comment together as one GitHub review under SlopCop's identity,
anchored to the head SHA above:

```sh
bb slopcop review {{number}} --repo {{repo}} --event comment{{coverageFlag}} \
  --body "$(cat <<'EOF'
<summary>
EOF
)" \
  --comments "$(cat <<'EOF'
[{"path": "src/file.ts", "line": 42, "priority": 1, "category": "J", "body": "<finding>"}]
EOF
)"
```

- Use `--event comment`. Use `approve` or `request-changes` only when the rule
  instructions ask for that verdict.

{{coverageNote}}{{findingTags}}

- SlopCop prefixes each comment with its priority and category tag, such as
  `` `P1` `J · lost behavior` ``; do not write your own tag.
- Each inline `line` must fall inside the PR's diff. `side` defaults to `RIGHT`
  (new code); use `LEFT` for removed lines and `startLine` for a range.
- Each run posts one review; the command refuses a second. If a call's outcome is unknown, report the
  uncertainty without retrying or reading existing PR reviews. SlopCop verifies
  attribution through its backend. Run `bb slopcop review --help` for every option.{{identityNote}}
