#!/bin/sh
# Render the options page with sample data in an isolated, temporary Chrome profile.
set -eu
cd "$(dirname "$0")/.."
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
tmp=$(mktemp -d)
cp options.js "$tmp/"
sed 's|<script src="options.js">|<script src="demo.js"></script><script src="options.js">|' options.html > "$tmp/options.html"
cat > "$tmp/demo.js" <<'JS'
chrome.runtime = {
  sendMessage: async () => ({
    enabled: true, selected: 1081,
    profiles: [{ name: 'Дом', port: 1081 }, { name: 'Офис', port: 1082 }]
  })
};
JS
mkdir -p docs/store
"$chrome" --headless --disable-background-networking --no-first-run --no-default-browser-check \
  --user-data-dir="$tmp/profile" --window-size=1280,800 --force-device-scale-factor=1 \
  --screenshot="$PWD/docs/store/options.png" "file://$tmp/options.html"
