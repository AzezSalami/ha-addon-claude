#!/bin/bash
# Pins the latest Claude CLI and yt-dlp in the Dockerfile and raises the add-on's patch version if either changed.
# Run from the repository root. Writes version=... and notes=... to $GITHUB_OUTPUT, only when there is an update.
set -euo pipefail

DOCKERFILE=claude_api/Dockerfile
CONFIG=claude_api/config.yaml
OUTPUT="${GITHUB_OUTPUT:-/dev/stdout}"
VERSION_RE='^[0-9]+(\.[0-9]+)+$'
notes=()

# update <name> <Dockerfile ARG> <latest version>
update() {
    local current
    current="$(sed -n "s/^ARG $2=//p" "$DOCKERFILE")"
    if ! [[ "$current" =~ $VERSION_RE && "$3" =~ $VERSION_RE ]]; then
        echo "Unexpected version for $1: current '$current', latest '$3'" >&2
        exit 1
    fi
    # Only ever move forward, also if a release is withdrawn and "latest" goes back.
    if [ "$current" = "$3" ] || [ "$(printf '%s\n' "$current" "$3" | sort -V | tail -n 1)" = "$current" ]; then
        echo "$1 $current is up to date"
        return
    fi
    sed -i "s/^ARG $2=.*/ARG $2=$3/" "$DOCKERFILE"
    notes+=("$1 $current to $3")
}

claude_latest="$(curl -fsS --retry 3 https://registry.npmjs.org/@anthropic-ai/claude-code/latest | jq -r .version)"
ytdlp_latest="$(curl -fsS --retry 3 https://pypi.org/pypi/yt-dlp/json | jq -r .info.version)"
update "Claude CLI" CLAUDE_CODE_VERSION "$claude_latest"
update "yt-dlp" YT_DLP_VERSION "$ytdlp_latest"

[ "${#notes[@]}" -gt 0 ] || exit 0

old="$(sed -n 's/^version: "\(.*\)"$/\1/p' "$CONFIG")"
if ! [[ "$old" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "Unexpected add-on version '$old'" >&2
    exit 1
fi
new="${old%.*}.$((${old##*.} + 1))"
sed -i "s/^version: .*/version: \"$new\"/" "$CONFIG"

joined="$(printf '%s, ' "${notes[@]}")"
echo "version=$new" >> "$OUTPUT"
echo "notes=Update ${joined%, }" >> "$OUTPUT"
