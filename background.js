const HOST = '127.0.0.1';
const PORT = 1081;
const defaults = { enabled: true, profiles: [{ name: 'SOCKS5', port: PORT }], selected: PORT };
const proxy = chrome.proxy.settings;
const rtc = chrome.privacy.network.webRTCIPHandlingPolicy;
const policy = 'disable_non_proxied_udp';
const menu = chrome.contextMenus;
const read = () => chrome.storage.local.get(defaults);

function apply(port) {
  return proxy.set({ scope: 'regular', value: {
    mode: 'fixed_servers',
    rules: {
      singleProxy: { scheme: 'socks5', host: HOST, port },
      bypassList: ['<-loopback>']
    }
  } });
}

function badge(text, color, title) {
  menu.update('status', { title: title.replaceAll('\n', ' · ') }, () => {
    // При первом запуске меню может ещё не существовать.
    if (chrome.runtime.lastError) console.warn(chrome.runtime.lastError.message);
  });
  return Promise.all([
    chrome.action.setBadgeBackgroundColor({ color }),
    chrome.action.setBadgeText({ text }),
    chrome.action.setTitle({ title })
  ]);
}
const warning = title => badge('!', '#C5221F', title);

async function rebuild(state) {
  await new Promise(resolve => menu.removeAll(resolve));
  menu.create({ id: 'status', title: 'Проверяю настройки…', contexts: ['action'], enabled: false });
  // Chrome показывает максимум шесть пунктов верхнего уровня.
  const nested = state.profiles.length > 2;
  if (nested) menu.create({ id: 'profiles', title: 'Выбрать прокси', contexts: ['action'] });
  for (const { name, port } of state.profiles) {
    menu.create({ id: String(port), title: name + ' · ' + HOST + ':' + port,
      ...(nested ? { parentId: 'profiles' } : {}), contexts: ['action'], type: 'radio', checked: port === state.selected });
  }
  menu.create({ id: 'divider', type: 'separator', contexts: ['action'] });
  menu.create({ id: 'check', title: 'Проверить сейчас', contexts: ['action'], enabled: state.enabled });
  menu.create({ id: 'manage', title: 'Добавить или удалить прокси…', contexts: ['action'] });
}

async function handle({ type, port, name }) {
  let state;
  try {
    state = await read();
  } catch (error) {
    if (type === 'start' && (await proxy.get({})).levelOfControl === 'controllable_by_this_extension') {
      await apply(PORT);
    }
    throw error;
  }
  const exists = state.profiles.some(item => item.port === port);
  switch (type) {
    case 'list': return state;
    case 'add':
      if (!name || name.length > 40 || !Number.isInteger(port) || port < 1 || port > 65535)
        return { error: 'Укажи название и порт от 1 до 65535.' };
      if (exists) return { error: 'Этот порт уже есть в списке.' };
      state.profiles.push({ name, port });
      state.selected = port;
      break;
    case 'remove':
      if (port === state.selected) return { error: 'Сначала выбери другой туннель.' };
      state.profiles = state.profiles.filter(item => item.port !== port);
      break;
    case 'select':
      if (!exists) return { error: 'Порт уже удалён.' };
      state.selected = port;
      break;
    case 'toggle': state.enabled = !state.enabled; break;
    case 'start': break;
    default:
      await refresh(state, type);
      return state;
  }
  cancelCheck();
  if (state.enabled && type !== 'remove') await apply(state.selected);
  if (type !== 'start') await chrome.storage.local.set(state);
  if (!state.enabled && (type === 'start' || type === 'toggle')) {
    await proxy.clear({ scope: 'regular' });
  }
  if (type === 'start') await rtc.set({ value: policy });
  if (state.enabled) {
    if (!await chrome.alarms.get('ip')) await chrome.alarms.create('ip', { periodInMinutes: 0.5 });
  } else {
    await chrome.alarms.clear('ip');
  }
  await rebuild(state);
  await refresh(state, type);
  return state;
}

let pending = Promise.resolve();
function enqueue(type, args = {}) {
  const job = pending.then(() => type === 'result' ? finish(args) : handle({ ...args, type }));
  pending = job.catch(async error => {
    cancelCheck();
    console.error(error);
    const state = await proxy.get({}).catch(() => null);
    await warning(state?.levelOfControl === 'controlled_by_other_extensions'
      ? 'Прокси контролирует другое расширение' : 'Ошибка настроек — проверь расширение в Chrome');
    return { error: 'Не удалось применить настройки. Проверь расширение в Chrome.' };
  });
  return pending;
}

chrome.runtime.onInstalled.addListener(() => enqueue('start'));
chrome.runtime.onStartup.addListener(() => enqueue('start'));
chrome.action.onClicked.addListener(() => enqueue('toggle'));
chrome.proxy.onProxyError.addListener(() => enqueue('error'));
proxy.onChange.addListener(() => enqueue('refresh'));
rtc.onChange.addListener(() => enqueue('refresh'));
menu.onClicked.addListener(({ menuItemId }) => {
  if (menuItemId === 'manage') chrome.runtime.openOptionsPage();
  else if (menuItemId === 'check') enqueue('check');
  else enqueue('select', { port: Number(menuItemId) });
});
chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (!['list', 'add', 'remove', 'select'].includes(request.type)) return;
  enqueue(request.type, request).then(reply);
  return true;
});

let current;
let retry;
let lastCheck = 0;

function cancelCheck() {
  current?.abort();
  current = undefined;
  clearTimeout(retry);
}

async function problem({ selected }) {
  const { levelOfControl, value } = await proxy.get({});
  if (levelOfControl === 'controlled_by_other_extensions') return 'Прокси контролирует другое расширение';
  if (levelOfControl === 'not_controllable') return 'Chrome запрещает менять прокси';
  const server = value.rules?.singleProxy;
  if (levelOfControl !== 'controlled_by_this_extension' ||
      value.mode !== 'fixed_servers' || server?.scheme !== 'socks5' ||
      server.host !== HOST || server.port !== selected ||
      value.rules.bypassList?.length !== 1 || value.rules.bypassList[0] !== '<-loopback>') {
    return 'Выбранный прокси не применяется';
  }
  if ((await rtc.get({})).value !== policy) return 'Не удалось ограничить WebRTC';
}

function description(state) {
  return state.profiles.find(p => p.port === state.selected).name + ' · ' + HOST + ':' + state.selected;
}

async function refresh(state, type) {
  if (!state.enabled) {
    cancelCheck();
    const { levelOfControl } = await proxy.get({});
    if (levelOfControl === 'controlled_by_other_extensions') return warning('Прокси контролирует другое расширение');
    if (levelOfControl === 'not_controllable') return warning('Chrome запрещает менять прокси');
    if (levelOfControl === 'controlled_by_this_extension') return warning('Не удалось отключить прокси');
    return badge('OFF', '#62676E', 'Напрямую');
  }
  const issue = await problem(state);
  if (issue) {
    cancelCheck();
    return warning(issue);
  }
  if (type === 'error') {
    cancelCheck();
    retry = setTimeout(() => enqueue('retry'), 5000);
    return warning(description(state) + '\nОшибка прокси — проверь SSH-туннель');
  }
  if (current || (type === 'focus' && Date.now() - lastCheck < 3000)) return;
  if (['toggle', 'select', 'add', 'check'].includes(type) || !await chrome.action.getBadgeText({})) {
    await badge('…', '#596777', description(state) + '\nПроверяю внешний IP…');
  }
  clearTimeout(retry);
  lastCheck = Date.now();
  current = new AbortController();
  // Запрос не блокирует обработку кликов. При смене маршрута его результат устаревает.
  probe(current);
}

async function probe(controller) {
  const timer = setTimeout(() => controller.abort(), 7000);
  let location, code;
  try {
    const response = await fetch('https://get.geojs.io/v1/ip/geo.json', {
      signal: controller.signal, credentials: 'omit', cache: 'no-store',
      redirect: 'error', referrerPolicy: 'no-referrer'
    });
    if (response.ok) {
      const { ip, city, region, country, country_code } = await response.json();
      if (typeof ip === 'string' && /^[0-9a-f:.]{3,45}$/i.test(ip)) {
        code = /^[A-Z]{2}$/.test(country_code) ? country_code : 'ON';
        location = [ip, city || region, country].filter(v => typeof v === 'string' && v.length).join(' · ');
      }
    }
  } catch {
    // Сбой GeoJS сам по себе не доказывает обрыв туннеля.
  } finally {
    clearTimeout(timer);
  }
  enqueue('result', { controller, location, code });
}

async function finish({ controller, location, code }) {
  if (controller !== current) return;
  current = undefined;
  const state = await read();
  if (!state.enabled) return;
  const issue = await problem(state);
  if (issue) return warning(issue);
  if (!location) return warning(description(state) + '\nНет ответа через прокси — проверь туннель или GeoJS');
  return badge(code, '#137333', location + '\n' + description(state));
}

chrome.windows.onFocusChanged.addListener(id => {
  if (id !== chrome.windows.WINDOW_ID_NONE) enqueue('focus');
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'ip') enqueue('timer');
});
enqueue('start');
