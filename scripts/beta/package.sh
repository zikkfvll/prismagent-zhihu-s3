#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
sha=$(git rev-parse --short=12 HEAD)
git diff --quiet HEAD -- scripts/beta scripts/competition-pages.mjs apps/api web packages package.json package-lock.json || { echo 'commit changes before packaging' >&2; exit 1; }
mkdir -p output
tmp=$(mktemp -d output/release.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
git archive HEAD package.json package-lock.json apps/api apps/web/package.json packages worker/package.json web/package.json scripts/beta | tar -xf - -C "$tmp"
node scripts/beta/build-pages.mjs --out "$tmp/pages"
tar -czf "output/beta-$sha.tar.gz" -C "$tmp" .
printf '%s\n' "output/beta-$sha.tar.gz"
