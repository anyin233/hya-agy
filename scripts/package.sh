#!/usr/bin/env bash
# Build the native library and pack dist/anyin233-agy-<version>-<target>.hyabundle.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
target="$(rustc -vV | sed -n 's/^host: //p')"
version="$(sed -n 's/^  version: "\(.*\)"$/\1/p' bundle/bundle.yaml)"
[ -d .sdk ] || ./scripts/fetch-sdk.sh
cargo build --release --locked
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -r bundle/. "$stage/"
mkdir -p "$stage/native" dist
cp target/release/libhya_agy.so "$stage/native/"
hya bundle verify --strict "$stage"
out="dist/anyin233-agy-${version}-${target}.hyabundle"
hya bundle pack "$stage" "$out"
hya bundle verify --strict "$out"
echo "$out"
