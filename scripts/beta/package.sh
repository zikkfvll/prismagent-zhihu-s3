#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 022
commit=$(git rev-parse HEAD)
sha=$(git rev-parse --short=12 "$commit")
git diff --quiet "$commit" -- scripts/beta packages/shared package.json package-lock.json || { echo 'commit packaging and dependency changes first' >&2; exit 1; }
mkdir -p output
tmp=$(mktemp -d output/release.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
# Build both halves from the same commit, even while the checkout is being edited.
# Keep mktemp's private 0700 directory outside the archive.
mkdir -m 755 "$tmp/source" "$tmp/release"
git archive "$commit" tsconfig.base.json web scripts/competition-pages.mjs scripts/competition-home.js scripts/desktop-review-updates.mjs scripts/beta | tar -xf - -C "$tmp/source"
git archive "$commit" package.json package-lock.json apps/api apps/web/package.json packages worker/package.json web/package.json scripts/beta | tar -xf - -C "$tmp/release"
node "$tmp/source/scripts/beta/build-pages.mjs" --out "$tmp/release/pages"
tar -czf "output/beta-$sha.tar.gz" -C "$tmp/release" .
printf '%s\n' "output/beta-$sha.tar.gz"
