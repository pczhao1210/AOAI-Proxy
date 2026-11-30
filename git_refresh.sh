#!/usr/bin/env bash
# Refresh a local clone after the remote history was rewritten.
#
# - Fetches origin and prunes deleted branches/tags.
# - Resets the long-lived branches (aoai-nextgen, master) to origin.
# - Commits that exist only locally (by patch content, so rewritten copies of
#   already-pushed commits are ignored) are kept on a refresh-backup/* branch.
# - Local branches whose upstream was deleted are removed when they contain no
#   unique work, otherwise kept and reported.
#
# Usage: ./git_refresh.sh [--stash] [--gc]
#   --stash  stash uncommitted changes (incl. untracked) instead of aborting
#   --gc     expire reflogs and gc so old rewritten objects are dropped
#
# On a clone that does not have this script yet:
#   git fetch origin && git show origin/aoai-nextgen:git_refresh.sh | bash -s -- [--stash] [--gc]
set -euo pipefail

REMOTE=origin
BRANCHES=(aoai-nextgen master)
STASH=0
GC=0
for arg in "$@"; do
  case "$arg" in
    --stash) STASH=1 ;;
    --gc) GC=1 ;;
    -h|--help) sed -n '2,17p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

cd "$(git rev-parse --show-toplevel)"
STAMP=$(date +%Y%m%d-%H%M%S)

for state in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD; do
  if git rev-parse -q --verify "$state" >/dev/null; then
    echo "A merge/rebase/cherry-pick is in progress; finish or abort it first." >&2
    exit 1
  fi
done
if [ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]; then
  echo "A rebase is in progress; finish or abort it first." >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  if [ "$STASH" -eq 1 ]; then
    git stash push -u -m "git_refresh $STAMP"
    echo "Uncommitted changes stashed as 'git_refresh $STAMP' (restore with: git stash pop)."
  else
    echo "Working tree has uncommitted changes. Commit them, or rerun with --stash." >&2
    git status --short >&2
    exit 1
  fi
fi

echo "Fetching $REMOTE ..."
git fetch "$REMOTE" --prune --prune-tags --force

CURRENT=$(git symbolic-ref --quiet --short HEAD || true)

# Prints commits on $2 whose changes are not present on $1.
unique_commits() {
  git cherry "$1" "$2" 2>/dev/null | awk '$1 == "+" { print $2 }'
}

backup_if_unique() {
  local upstream=$1 branch=$2 unique
  unique=$(unique_commits "$upstream" "$branch")
  if [ -n "$unique" ]; then
    local backup="refresh-backup/$branch-$STAMP"
    git branch -f "$backup" "$branch"
    echo "  ! $branch has $(echo "$unique" | wc -l) local-only commit(s); saved as $backup"
    echo "    Re-apply with: git cherry-pick $(echo "$unique" | tr '\n' ' ')"
    return 0
  fi
  return 1
}

for branch in "${BRANCHES[@]}"; do
  upstream="$REMOTE/$branch"
  if ! git rev-parse -q --verify "refs/remotes/$upstream" >/dev/null; then
    echo "- $upstream not found on remote; skipped."
    continue
  fi
  if ! git rev-parse -q --verify "refs/heads/$branch" >/dev/null; then
    git branch --track "$branch" "$upstream" >/dev/null
    echo "- $branch created from $upstream"
    continue
  fi
  if [ "$(git rev-parse "$branch")" = "$(git rev-parse "$upstream")" ]; then
    echo "- $branch already up to date"
    git branch --set-upstream-to="$upstream" "$branch" >/dev/null 2>&1
    continue
  fi
  backup_if_unique "$upstream" "$branch" || true
  if [ "$branch" = "$CURRENT" ]; then
    git reset --hard "$upstream" >/dev/null
  else
    git branch -f "$branch" "$upstream"
  fi
  git branch --set-upstream-to="$upstream" "$branch" >/dev/null 2>&1
  echo "- $branch reset to $upstream ($(git rev-parse --short "$upstream"))"
done

# Local branches whose remote branch was deleted (e.g. copilot/action-workflow-source).
while read -r branch track; do
  [ "$track" = "[gone]" ] || continue
  if backup_if_unique "$REMOTE/${BRANCHES[0]}" "$branch"; then
    echo "  ! $branch: upstream deleted but it has unique work; kept."
    continue
  fi
  if [ "$branch" = "$(git symbolic-ref --quiet --short HEAD || true)" ]; then
    git switch -q "${BRANCHES[0]}"
  fi
  git branch -D "$branch" >/dev/null
  echo "- deleted $branch (upstream gone, no unique work)"
done < <(git for-each-ref --format='%(refname:short) %(upstream:track)' refs/heads)

if [ "$GC" -eq 1 ]; then
  echo "Expiring reflogs and running gc ..."
  # Keep refs/stash: its reflog is where stash entries live.
  git for-each-ref --format='%(refname)' | grep -vx 'refs/stash' |
    xargs -r git reflog expire --expire=now HEAD
  git gc --prune=now --quiet
fi

echo
git status -sb | head -1
git --no-pager branch -vv
