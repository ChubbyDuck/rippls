#!/bin/sh
# Builds this checkout, packs it, and installs the tarball globally with npm: a
# frozen copy, so editing the source never breaks a run in progress.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
pack=$(mktemp -d)
trap 'rm -rf "$pack"' EXIT

cd "$root"
# Packing runs the prepack script, which builds the bundle.
pnpm pack --pack-destination "$pack"
npm install --global --no-audit --no-fund "$pack"/rippls-*.tgz
