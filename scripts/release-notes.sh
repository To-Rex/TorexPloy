#!/bin/sh
# Release notes of one version: its section of CHANGELOG.md, then where the image and the full history are.
#   sh scripts/release-notes.sh 0.13.0
set -eu
version="$1"
cd "$(dirname "$0")/.."

notes=$(awk -v head="## [$version]" 'index($0, head) == 1 { on = 1; next } on && /^## \[/ { exit } on' CHANGELOG.md)
[ -n "$notes" ] || { echo "CHANGELOG.md has no section for $version" >&2; exit 1; }

printf '%s\n\n---\n\n' "$notes"
printf 'Image: `ghcr.io/to-rex/torexploy:%s` · [Oʻrnatish va yangilash](https://github.com/To-Rex/TorexPloy/blob/v%s/docs/INSTALLATION.md) · [Oʻzgarishlar tarixi](https://github.com/To-Rex/TorexPloy/blob/v%s/CHANGELOG.md)\n' "$version" "$version" "$version"
