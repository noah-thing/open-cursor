#!/bin/bash
# Finds out whether VS Code has a release OpenCursor does not have yet. Prints tag=, commit= and update= lines.
# Microsoft's update server names the commit it ships to users; the tag on GitHub has to point at the same one.
# Usage: check.sh [hours a new x.y.0 has to be out first, default 48]     (needs GH_TOKEN)
set -euo pipefail
cd "$(dirname "$0")/../../.."
hold=${1:-48}

release=$(curl -fsS --retry 3 https://update.code.visualstudio.com/api/update/linux-x64/stable/latest)
tag=$(jq -r .productVersion <<<"$release")
commit=$(jq -r .version <<<"$release")
[[ $tag =~ ^1\.[0-9]+\.[0-9]+$ && $commit =~ ^[0-9a-f]{40}$ ]] || { echo "unexpected answer from the update server" >&2; exit 1; }
tagged=$(gh api "repos/microsoft/vscode/commits/$tag" --jq .sha)
[ "$tagged" = "$commit" ] || { echo "tag $tag is $tagged, but Microsoft ships $commit" >&2; exit 1; }

have=$(git log -1 --format='%(trailers:key=Upstream-Tag,valueonly)' "$(git merge-base origin/upstream HEAD)" | tr -d '[:space:]')
age=$(( ($(date +%s) - $(jq -r .timestamp <<<"$release") / 1000) / 3600 ))
update=true
if [ "$(printf '%s\n%s\n' "$have" "$tag" | sort -V | tail -1)" = "$have" ]; then
	update=false
	echo "OpenCursor already has VS Code $have" >&2
elif [[ $tag == *.0 ]] && (( age < hold )); then
	# the first patch often follows within a day or two; security fixes always come as a patch and never wait
	update=false
	echo "VS Code $tag is $age hours old; waiting until it is $hold" >&2
fi
printf 'tag=%s\ncommit=%s\nhave=%s\nupdate=%s\n' "$tag" "$commit" "$have" "$update"
