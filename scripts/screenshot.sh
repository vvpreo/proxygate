#!/bin/sh
# Render the options page with sample data in an isolated, temporary Chrome profile.
set -eu
cd "$(dirname "$0")/.."
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
tmp=$(mktemp -d)
cp routing.js options.js "$tmp/"
sed 's|<script src="options.js">|<script src="demo.js"></script><script src="options.js">|' options.html > "$tmp/options.html"
cat > "$tmp/demo.js" <<'JS'
chrome.storage = { onChanged: { addListener() {} } };
chrome.runtime = {
  sendMessage: async () => ({
    enabled: false, rulesEnabled: true, selected: 1081,
    profile: { version: 1, proxies: [
      { id: 'office', type: 'HTTPS', host: 'proxy.example.org', port: 443, username: 'demo' },
      { id: 'home', type: 'SOCKS5', host: '127.0.0.1', port: 1081 }
    ], rules: [
      { pattern: '.example.org', proxy: 'office' },
      { pattern: 'video.example.com', proxy: 'home' }
    ] },
    profiles: [{ name: 'Дом', port: 1081 }, { name: 'Офис', port: 1082 }]
  })
};
JS
mkdir -p docs/store
"$chrome" --headless --use-mock-keychain --disable-background-networking --no-first-run --no-default-browser-check \
  --user-data-dir="$tmp/profile" --window-size=1280,800 --force-device-scale-factor=1 \
  --screenshot="$PWD/docs/store/options.png" "file://$tmp/options.html"
