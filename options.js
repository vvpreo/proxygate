const form = document.querySelector('form');
const message = document.querySelector('#message');

async function run(command) {
  message.textContent = '';
  try {
    const { profiles, selected, enabled, error } = await chrome.runtime.sendMessage(command);
    if (error) throw new Error(error);
    const list = document.querySelector('#list');
    list.replaceChildren();
    for (const { name, port } of profiles) {
      const active = selected === port;
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = name + ' · 127.0.0.1:' + port;
      const pick = document.createElement('button');
      pick.textContent = active ? (enabled ? 'Выбран' : 'Выбран · OFF') : 'Выбрать';
      pick.disabled = active;
      pick.onclick = () => run({ type: 'select', port });
      const remove = document.createElement('button');
      remove.textContent = 'Удалить';
      remove.disabled = active;
      remove.onclick = () => run({ type: 'remove', port });
      row.append(label, pick, remove);
      list.append(row);
    }
    if (command.type === 'add') form.reset();
  } catch (error) {
    message.textContent = error.message;
  }
}

form.onsubmit = event => {
  event.preventDefault();
  run({ type: 'add', name: form.elements.label.value.trim(), port: form.elements.port.valueAsNumber });
};
window.addEventListener('focus', () => run({ type: 'list' }));
run({ type: 'list' });
