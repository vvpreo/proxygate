#!/bin/sh
# Exercise the actual editor DOM with a local stand-in for extension messaging.
set -eu
cd "$(dirname "$0")/.."
chrome=${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp routing.js options.js "$tmp/"
sed 's|<script src="options.js"></script>|<script src="mock.js"></script><script src="options.js"></script><script src="test.js"></script>|' options.html > "$tmp/options.html"
cat > "$tmp/mock.js" <<'JS'
const state = { selected: 1081, enabled: false, rulesEnabled: false, profiles: [], profile: Routing.empty };
chrome.storage = { onChanged: { addListener() {} } };
chrome.runtime = {
  async sendMessage(cmd) {
    if (cmd.type === 'save') {
      state.profile = cmd.profile;
      if (cmd.activate) state.rulesEnabled = true;
    }
    if (cmd.type === 'switch') state[cmd.key] = cmd.checked;
    return structuredClone(state);
  }
};
JS
cat > "$tmp/test.js" <<'JS'
function check(ok, label) {
  if (!ok) throw new Error(label);
}
async function click(id) {
  $(id).click();
  await new Promise(resolve => setTimeout(resolve, 10));
}
async function testEditor() {
  await new Promise(resolve => setTimeout(resolve, 20));
  check(!$('#editor').inert && $('#save').disabled, 'initial');
  await click('#addRule');
  check(!$('#save').disabled && !$('#discard').hidden, 'dirty');
  check($('#rules .row').contains($('#save')), 'save by rule');
  await click('#save');
  check($('#message').classList.contains('error') && !$('#save').disabled, 'validation');
  const pattern = $('#rules input');
  pattern.value = 'example.org';
  pattern.dispatchEvent(new Event('input', {bubbles:true}));
  await click('#save');
  check(!state.rulesEnabled && state.profile.rules[0].pattern === 'example.org', 'save inactive');
  await click('#rulesEnabled');
  check(state.rulesEnabled && $('#save').textContent === 'Сохранить и применить', 'enable');
  await click('#addProxy');
  check($('#servers .row').contains($('#save')), 'save by proxy');
  await click('#discard');
  check(!$('#servers input') && $('#save').disabled, 'discard');
  $('#json').value = JSON.stringify({ version: 1, proxies: [], rules: [{pattern: '.demo.test', proxy: 'DIRECT'}] });
  $('#import').open = true;
  $('#json').dispatchEvent(new Event('input'));
  await click('#paste');
  check($('#transfer').contains($('#save')) && !$('#changes').hidden, 'save by import');
  check($('#paste').getBoundingClientRect().bottom < $('#chooseFile').getBoundingClientRect().top, 'separate file import');
  check(state.profile.rules[0].pattern === 'example.org' && !$('#save').disabled, 'import preview');
  await click('#save');
  check(state.profile.rules[0].pattern === '.demo.test' && state.rulesEnabled, 'apply');
  await click('#rulesEnabled');
  await click('#addRule');
  window.confirm = () => false;
  await click('#rulesEnabled');
  check(!state.rulesEnabled && !$('#save').disabled, 'cancel enable');
  window.confirm = () => true;
  await click('#rulesEnabled');
  check(!state.rulesEnabled && $('#message').classList.contains('error'), 'invalid enable');
  const field = $('#rules .row:last-child input');
  field.value = 'video.test';
  field.dispatchEvent(new Event('input', {bubbles:true}));
  await click('#rulesEnabled');
  check(state.rulesEnabled && state.profile.rules.length === 2 && $('#save').disabled, 'save and enable');
  await click('#rules .row:last-child [title="Выше"]');
  check($('#rules .row').contains($('#save')), 'save follows moved rule');
  await click('#rules .row [title="Удалить правило"]');
  check(!$('#changes').hidden && $('#rules .row').contains($('#save')), 'save survives delete');
  await click('#discard');
  check($('#changes').hidden && $('#rules').children.length === 2, 'restore deleted rule');
  const transferData = new DataTransfer();
  transferData.items.add(new File([JSON.stringify(Routing.empty)], 'empty.json'));
  $('#file').files = transferData.files;
  await $('#file').onchange();
  check($('#transfer').contains($('#save')) && !$('#changes').hidden && !$('#rules input'), 'file preview');
  await click('#discard');
}
testEditor().then(() => document.body.textContent = 'EDITOR_PASS',
  error => document.body.textContent = 'EDITOR_FAIL ' + error.message);
JS
"$chrome" --headless --use-mock-keychain --disable-background-networking --no-first-run --no-default-browser-check \
  --user-data-dir="$tmp/profile" --virtual-time-budget=2000 --dump-dom "file://$tmp/options.html" > "$tmp/result"
grep 'EDITOR_' "$tmp/result" || exit 1
grep -q 'EDITOR_PASS' "$tmp/result"
