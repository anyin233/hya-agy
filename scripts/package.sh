#!/usr/bin/env bash
# Test, build and pack dist/anyin233-agy-<version>-any.hyabundle.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
version="$(sed -n 's/^  version: "\(.*\)"$/\1/p' bundle/bundle.yaml)"
grep -q "\"version\": \"$version\"" package.json || { echo "package.json is not at $version" >&2; exit 1; }
bun install --frozen-lockfile
bun run typecheck
bun test ./test
bun run build
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -r bundle/. "$stage/"
mkdir -p "$stage/dist"
cp dist/main.mjs "$stage/dist/"
hya bundle verify --strict "$stage"
out="dist/anyin233-agy-${version}-any.hyabundle"
hya bundle pack "$stage" "$out"
hya bundle verify --strict "$out"
echo "$out"
