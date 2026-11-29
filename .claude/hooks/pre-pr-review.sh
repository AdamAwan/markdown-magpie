#!/usr/bin/env bash
# PreToolUse hook — before opening a PR (GitHub MCP create_pull_request, or
# `gh pr create` via Bash), require that /code-review and /simplify have run on
# the current branch. Blocks once per branch with instructions; Claude runs both
# skills, commits any fixes, records the branch in a marker, then retries.
#
# Marker: .git/magpie-pr-reviewed lists reviewed branch names, one per line.
# Once per branch, so review-fix commits do not re-trigger it.
# Kept jq-free (jq is not guaranteed on PATH).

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
branch="$(git -C "$dir" branch --show-current 2>/dev/null)"
[ -n "$branch" ] || exit 0
gitdir="$(git -C "$dir" rev-parse --absolute-git-dir 2>/dev/null)" || exit 0
marker="$gitdir/magpie-pr-reviewed"

if [ -f "$marker" ] && grep -qxF "$branch" "$marker"; then
  exit 0
fi

reason="Before opening a PR: run /code-review and then /simplify on this branch's changes, fix and commit what they find (run npm run verify, then push), then run: git branch --show-current >> \\\"\$(git rev-parse --absolute-git-dir)/magpie-pr-reviewed\\\" and retry opening the PR."
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\n' "$reason"
