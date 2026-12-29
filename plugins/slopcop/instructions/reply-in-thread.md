## REPLYING IN A COMMENT THREAD

- Reply in the existing thread only when you dispute an author's answer or add new evidence.
  Everything else belongs in the new review.
- Use the thread's first comment ID, and keep the marker as the last line:

```sh
{{ghCommand}} api --method POST repos/{{repo}}/pulls/{{number}}/comments/<comment-id>/replies \
  -f body="$(cat <<'EOF'
<reply>

{{replyMarker}}
EOF
)"
```
