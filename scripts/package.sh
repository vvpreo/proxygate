#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
node --check routing.js
node --check background.js
node --check options.js
node --test tests/*.test.cjs
version=$(node -p 'require("./manifest.json").version')
mkdir -p dist
tmp=$(mktemp -d dist/build.XXXXXX)
trap 'rm -f "$tmp/package.zip"; rmdir "$tmp"' EXIT
zip -q -X "$tmp/package.zip" manifest.json routing.js background.js options.html options.js \
  icons/16.png icons/32.png icons/48.png icons/128.png
unzip -tq "$tmp/package.zip"
mv "$tmp/package.zip" "dist/ProxyGate-$version.zip"
echo "dist/ProxyGate-$version.zip"
