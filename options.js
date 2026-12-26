const $ = selector => document.querySelector(selector);
const form = $('form');
const message = $('#message');
const servers = $('#servers');
const rules = $('#rules');
const changes = $('#changes');
const transfer = $('#transfer');
let noticeTimer;
let dirty = false;
let savedProfile, savedFields;
let saving = false;

function updateBar() {
  const active = $('#rulesEnabled').checked;
  changes.hidden = !dirty;
  $('#discard').hidden = !dirty || saving;
  $('#save').disabled = !dirty || saving;
  $('#save').textContent = saving ? 'Сохранение…' : active ? 'Сохранить и применить' : 'Сохранить';
  $('#saveState').textContent = active
    ? 'Изменения всего профиля вступят в силу сразу.'
    : 'Сохранится весь профиль. Правила останутся выключены.';
}

function restore(profile) {
  savedProfile = profile;
  render(profile);
  savedFields = JSON.stringify(readFields());
  dirty = false;
  $('#editor').inert = false;
  updateBar();
}

window.addEventListener('beforeunload', event => {
  if (!dirty) return;
  event.preventDefault();
  event.returnValue = true;
});

function status(text, error = false) {
  clearTimeout(noticeTimer);
  const target = dirty ? changes : $('#notice');
  if (message.parentElement !== target) target.append(message);
  if (!dirty && text) noticeTimer = setTimeout(() => { message.textContent = ''; }, error ? 8000 : 3500);
  message.className = error ? 'error' : '';
  message.textContent = text;
}

// One set of actions saves the entire profile, wherever the last edit happened.
function changed(anchor) {
  if (changes.parentElement !== anchor) anchor.append(changes);
  dirty = JSON.stringify(readFields()) !== savedFields;
  status('');
  updateBar();
}

function action(fn) {
  return async () => {
    try { await fn(); }
    catch (error) { status(error.message, true); }
  };
}

function addServer(data) {
  const row = $('#server').content.firstElementChild.cloneNode(true);
  const fields = Object.fromEntries([...row.querySelectorAll('[name]')].map(el => [el.name, el]));
  for (const [key, field] of Object.entries(fields)) field.value = data[key] ?? '';
  function update() {
    const local = fields.type.value === 'SOCKS5';
    fields.host.disabled = fields.username.disabled = fields.password.disabled = local;
    if (local) {
      fields.host.value = '127.0.0.1';
      fields.username.value = fields.password.value = '';
    }
  }
  update();
  fields.type.onchange = () => { update(); changed(row); };
  // Do not silently reuse a saved secret on a different endpoint.
  fields.host.oninput = fields.port.oninput = () => { fields.password.value = ''; };
  fields.id.oninput = () => {
    for (const select of rules.querySelectorAll('select')) {
      select.options[1 + [...servers.children].indexOf(row)].text = fields.id.value;
    }
  };
  row.querySelector('button').onclick = () => {
    const index = 1 + [...servers.children].indexOf(row);
    for (const select of rules.querySelectorAll('select')) {
      if (select.selectedIndex === index) return status('Сначала измени связанные маршруты.', true);
    }
    for (const select of rules.querySelectorAll('select')) select.remove(index);
    removeRow(row);
  };
  servers.append(row);
  for (const select of rules.querySelectorAll('select')) select.add(new Option(data.id));
}

function removeRow(row) {
  const anchor = row.nextElementSibling || row.previousElementSibling || row.closest('section');
  row.remove();
  changed(anchor);
}

function names() {
  return ['DIRECT', ...[...servers.querySelectorAll('[name=id]')].map(el => el.value.trim())];
}

function addRule(data) {
  const row = $('#rule').content.firstElementChild.cloneNode(true);
  row.querySelector('input').value = data.pattern;
  const select = row.querySelector('select');
  for (const name of names()) select.add(new Option(name));
  select.value = data.proxy;
  const [up, down, remove] = row.querySelectorAll('button');
  up.onclick = () => {
    if (row.previousElementSibling) rules.insertBefore(row, row.previousElementSibling);
    changed(row);
  };
  down.onclick = () => {
    if (row.nextElementSibling) rules.insertBefore(row.nextElementSibling, row);
    changed(row);
  };
  remove.onclick = () => removeRow(row);
  rules.append(row);
}

function render(profile) {
  transfer.append(changes);
  servers.replaceChildren();
  rules.replaceChildren();
  profile.proxies.forEach(addServer);
  profile.rules.forEach(addRule);
  $('#secrets').checked = false;
}

function readFields() {
  const proxies = [...servers.children].map(row => {
    const p = Object.fromEntries([...row.querySelectorAll('[name]')].map(el => [el.name, el.value]));
    p.id = p.id.trim();
    p.port = Number(p.port);
    return p;
  });
  const ids = names();
  const routes = [...rules.children].map(row => ({
    pattern: row.querySelector('input').value,
    proxy: ids[row.querySelector('select').selectedIndex]
  }));
  return { version: 1, proxies, rules: routes };
}

function draft(includePasswords = true) {
  return Routing.normalize(readFields(), includePasswords);
}

async function run(command) {
  const state = await chrome.runtime.sendMessage(command);
  if (state.error) throw new Error(state.error);
  showRoute(state);
  const list = $('#list');
  list.replaceChildren();
  for (const { name, port } of state.profiles) {
    const row = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = name + ' · 127.0.0.1:' + port;
    for (const [type, text] of [['select', 'Выбрать'], ['remove', 'Удалить']]) {
      const button = document.createElement('button');
      button.disabled = port === state.selected;
      button.textContent = button.disabled && type === 'select' ? 'Выбран' : text;
      button.onclick = action(() => run({ type, port }));
      row.append(button);
    }
    row.prepend(label);
    list.append(row);
  }
  if (command.type === 'list' && !dirty && !saving &&
      JSON.stringify(savedProfile) !== JSON.stringify(state.profile)) restore(state.profile);
  if (command.type === 'add') form.reset();
  return state;
}

async function save(activate = false) {
  if (!dirty || saving) return;
  const profile = draft();
  saving = true;
  $('#editor').inert = true;
  updateBar();
  try {
    const state = await run({ type: 'save', profile, activate });
    restore(state.profile);
    if (state.issue) status('Профиль сохранён. ' + state.issue, true);
    else status(state.rulesEnabled ? 'Изменения применены.' : 'Профиль сохранён без включения правил.');
  } finally {
    saving = false;
    $('#editor').inert = false;
    updateBar();
  }
}

function showRoute({ enabled, rulesEnabled, selected, issue }) {
  $('#enabled').checked = enabled;
  $('#rulesEnabled').checked = rulesEnabled;
  $('#off').disabled = !enabled && !rulesEnabled;
  updateBar();
  if (issue) {
    $('#route').textContent = issue;
    return;
  }
  const tunnel = 'через SOCKS5 на 127.0.0.1:' + selected;
  $('#route').textContent = rulesEnabled
    ? 'Действуют правила. Остальные сайты — ' + (enabled ? tunnel : 'напрямую') + '.'
    : enabled ? 'Все сайты — ' + tunnel + '.' : 'Оба переключателя выключены. Действуют настройки Chrome.';
}

for (const input of $('#modes').querySelectorAll('input')) {
  input.onchange = action(async () => {
    const checked = input.checked;
    input.checked = !checked;
    if (input.id === 'rulesEnabled' && checked && dirty) {
      if (confirm('Сохранить изменения и включить правила?')) await save(true);
      return;
    }
    await run({ type: 'switch', key: input.id, checked });
    if (!dirty) status('');
  });
}
$('#off').onclick = action(async () => {
  await run({ type: 'off' });
  status('');
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.enabled || changes.rulesEnabled || changes.selected))
    action(async () => showRoute(await chrome.runtime.sendMessage({ type: 'list' })))();
});
servers.oninput = rules.oninput = event => changed(event.target.closest('.row'));
function beginRow(container, selector) {
  const row = container.lastElementChild;
  changed(row);
  row.querySelector(selector).focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
}
$('#addProxy').onclick = () => {
  let index = 1;
  while (names().includes('proxy' + index)) index++;
  addServer({ id: 'proxy' + index, type: 'HTTPS', port: 443 });
  beginRow(servers, '[name=host]');
};
$('#addRule').onclick = () => {
  addRule({ pattern: '', proxy: names()[1] || 'DIRECT' });
  beginRow(rules, 'input');
};
$('#save').onclick = action(() => save());
$('#discard').onclick = () => {
  restore(savedProfile);
  status('Изменения отменены.');
};

function load(text) {
  let input;
  try { input = JSON.parse(text); }
  catch { throw new Error('Не удалось прочитать JSON. Проверь формат.'); }
  const profile = Routing.normalize(input);
  if (dirty && !confirm('Заменить несохранённые изменения импортированным профилем?')) return;
  render(profile);
  changed(transfer);
  $('#json').value = '';
  $('#paste').disabled = true;
  status(dirty ? 'В черновике прокси — ' + profile.proxies.length + ', правил — ' + profile.rules.length + '.'
    : 'Этот профиль уже сохранён.');
  transfer.scrollIntoView({ block: 'nearest' });
}
$('#json').oninput = () => { $('#paste').disabled = !$('#json').value.trim(); };
$('#json').onkeydown = event => {
  if (event.key === 'Enter') $('#paste').click();
};
$('#chooseFile').onclick = () => $('#file').click();
$('#paste').onclick = action(() => load($('#json').value));
$('#file').onchange = action(async () => {
  const [file] = $('#file').files;
  $('#file').value = '';
  if (!file) return;
  if (file.size > 2000000) throw new Error('Файл больше 2 МБ.');
  load(await file.text());
});
function serialize() {
  const text = JSON.stringify(draft($('#secrets').checked));
  $('#secrets').checked = false;
  return text;
}
$('#copy').onclick = action(async () => {
  await navigator.clipboard.writeText(serialize());
  status('JSON скопирован.');
});
$('#download').onclick = action(() => {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([serialize()], { type: 'application/json' }));
  link.download = 'proxygate.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
});
form.onsubmit = event => {
  event.preventDefault();
  action(() => run({ type: 'add', name: form.elements.label.value.trim(), port: form.elements.port.valueAsNumber }))();
};
const refresh = action(() => run({ type: 'list' }));
window.addEventListener('focus', refresh);
refresh();
