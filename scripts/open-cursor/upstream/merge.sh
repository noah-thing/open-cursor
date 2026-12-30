#!/bin/bash
# Merges one VS Code release into the current branch.
#
# The branch `upstream` has one commit per release: Microsoft's tree without the folders OpenCursor does not
# carry. Each builds on the one before, so git compares release with release and only the files both sides
# changed can conflict. Files with a known answer are settled here; anything else stops the merge with exit 2.
# Usage: merge.sh <tag> <commit>
set -euo pipefail
cd "$(dirname "$0")/../../.."
tag=$1 commit=$2
not_carried=(.github extensions/copilot AGENTS.md)
always_ours=(CONTRIBUTING.md README.md resources/linux/rpm/code.spec.template)

if [ "$(git log -1 --format='%(trailers:key=Upstream-Tag,valueonly)' upstream | tr -d '[:space:]')" != "$tag" ]; then
	git fetch -q --no-tags --depth 1 https://github.com/microsoft/vscode.git "$commit"
	index=$(mktemp -u)
	GIT_INDEX_FILE=$index git read-tree "$commit"
	GIT_INDEX_FILE=$index git rm -r -q --cached --ignore-unmatch "${not_carried[@]}" >/dev/null
	tree=$(GIT_INDEX_FILE=$index git write-tree)
	rm -f "$index"
	git branch -f upstream "$(printf 'Code-OSS %s (MIT, microsoft/vscode)\n\nUpstream-Tag: %s\nUpstream-Commit: %s\n' "$tag" "$tag" "$commit" | git commit-tree "$tree" -p upstream)"
fi

before=$(git merge-base upstream HEAD)
# rename detection pairs the folders we dropped with unrelated files and reports conflicts that are not there
git merge --no-ff --no-commit -X no-renames upstream || true

while read -r file; do
	[ -n "$file" ] || continue
	if [ "$file" = product.json ]; then
		node scripts/open-cursor/upstream/product.mjs "$before" HEAD upstream
	elif [[ " ${always_ours[*]} " == *" $file "* ]]; then
		git checkout -q --ours -- "$file"
	else
		continue
	fi
	git add -- "$file"
done <<<"$(git diff --name-only --diff-filter=U)"

left=$(git diff --name-only --diff-filter=U)
if [ -n "$left" ]; then
	printf '%s\n' "$left"
	exit 2
fi
git commit -q -m "Update to Code - OSS $tag"
