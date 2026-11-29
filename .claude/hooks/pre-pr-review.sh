#!/usr/bin/env bash
# PreToolUse hook — before opening a PR (GitHub MCP create_pull_request, or
# `gh pr create` via Bash), require that /code-review and /simplify have run on
# the current HEAD. Blocks once with instructions; Claude runs both skills,
# commits any fixes, records HEAD in a marker, then retries.
#
# Marker: .git/magpie-pr-reviewed holds the HEAD sha that was reviewed. Any new
# commit after that invalidates it. Kept jq-free (jq isn't guaranteed on PATH).

input="$(cat)"

tool="$(printf '%s' "$input" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
case "$tool" in
  *create_pull_request) ;;
  Bash)
    cmd="$(printf '%s' "$input" | sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\(\([^"\\]\|\\.\)*\)".*/\1/p')"
    printf '%s' "$cmd" | grep -Eq '(^|[;&|])[[:space:]]*gh[[:space:]]+pr[[:space:]]+create' || exit 0
    ;;
  *) exit 0 ;;
esac

dir="${CLAUDE_PROJECT_DIR:-$PWD}"
head="$(git -C "$dir" rev-parse HEAD 2>/dev/null)" || exit 0
gitdir="$(git -C "$dir" rev-parse --absolute-git-dir 2>/dev/null)" || exit 0
marker="$gitdir/magpie-pr-reviewed"

if [ -f "$marker" ] && [ "$(cat "$marker")" = "$head" ]; then
  exit 0
fi

reason="Before opening a PR: run /code-review and then /simplify on this branch's changes, fix and commit what they find (run npm run verify, then push), then run: git rev-parse HEAD > \\\"\$(git rev-parse --absolute-git-dir)/magpie-pr-reviewed\\\" and retry opening the PR."
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason"
