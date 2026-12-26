importScripts('routing.js');
const HOST = '127.0.0.1';
const PORT = 1081;
const defaults = { enabled: false, mode: 'tunnel', profile: Routing.empty, profiles: [{ name: 'SOCKS5', port: PORT }], selected: PORT };
const proxy = chrome.proxy.settings;
const rtc = chrome.privacy.network.webRTCIPHandlingPolicy;
const policy = 'disable_non_proxied_udp';
const menu = chrome.contextMenus;
const read = () => chrome.storage.local.get(defaults);

function apply(state) {
  if (!state.enabled) return proxy.clear({ scope: 'regular' });
  if (state.mode === 'rules') {
    return proxy.set({ scope: 'regular', value: {
      mode: 'pac_script', pacScript: { mandatory: true, data: Routing.pac(state.profile) }
    } });
  }
  const port = state.selected;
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
  for (const [id, title] of [['off', 'Выключено'], ['tunnel', 'Туннель'], ['rules', 'Правила']]) {
    menu.create({ id, title, type: 'radio', contexts: ['action'],
      checked: id === (state.enabled ? state.mode : 'off') });
  }
  menu.create({ id: 'profiles', title: 'Туннели', contexts: ['action'] });
  for (const { name, port } of state.profiles) {
    menu.create({ id: String(port), title: name + ' · ' + HOST + ':' + port,
      parentId: 'profiles', contexts: ['action'], type: 'radio', checked: port === state.selected });
  }
  menu.create({ id: 'divider', parentId: 'profiles', type: 'separator', contexts: ['action'] });
  menu.create({ id: 'check', parentId: 'profiles', title: 'Проверить сейчас', contexts: ['action'], enabled: state.enabled && state.mode === 'tunnel' });
  menu.create({ id: 'manage', title: 'Настройки…', contexts: ['action'] });
}

async function handle({ type, port, name, mode, profile }) {
  const state = await read();
  const previous = { ...state };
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
    case 'save':
      try {
        state.profile = Routing.normalize(profile);
      } catch (error) {
        return { error: error.message };
      }
      break;
    case 'mode':
      if (!['tunnel', 'rules', 'off'].includes(mode)) return { error: 'Неизвестный режим.' };
      state.enabled = mode !== 'off';
      if (state.enabled) state.mode = mode;
      break;
    case 'toggle': state.enabled = !state.enabled; break;
    case 'start': break;
    default:
      await refresh(state, type);
      return state;
  }
  cancelCheck();
  const changeRoute = type === 'toggle' || type === 'mode' || type === 'start' ||
    (state.enabled && (state.mode === 'rules' ? type === 'save' : ['select', 'add'].includes(type)));
  if (changeRoute) await apply(state);
  if (type !== 'start') {
    try {
      await chrome.storage.local.set(state);
    } catch (error) {
      if (changeRoute) await apply(previous);
      throw error;
    }
  }
  if (type === 'start') await rtc.set({ value: policy });
  if (state.enabled && state.mode === 'tunnel') {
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

// The 407 challenge identifies the proxy, not the destination website.
// Never retry rejected credentials in a loop, even after a redirect.
const attempted = new Set();
async function proxyAuth({ isProxy, challenger, requestId }) {
  if (!isProxy || !challenger) return {};
  const state = await read();
  if (!state.enabled || state.mode !== 'rules') return {};
  const server = state.profile.proxies.find(p => p.type === 'HTTPS' &&
    p.host === challenger.host.toLowerCase() && p.port === challenger.port);
  if (!server?.username || !server.password ||
      !state.profile.rules.some(rule => rule.proxy === server.id) || await problem(state)) return {};
  if (attempted.has(requestId)) return { cancel: true };
  // Keep only recent IDs. No need to observe every completed page request.
  if (attempted.size >= 512) attempted.delete(attempted.values().next().value);
  attempted.add(requestId);
  return { authCredentials: { username: server.username, password: server.password } };
}

const filter = { urls: ['<all_urls>'] };
chrome.webRequest.onAuthRequired.addListener((details, respond) => {
  proxyAuth(details).then(respond, () => respond({}));
}, filter, ['asyncBlocking']);

chrome.runtime.onInstalled.addListener(() => enqueue('start'));
chrome.runtime.onStartup.addListener(() => enqueue('start'));
chrome.action.onClicked.addListener(() => enqueue('toggle'));
chrome.proxy.onProxyError.addListener(() => enqueue('error'));
proxy.onChange.addListener(() => enqueue('refresh'));
rtc.onChange.addListener(() => enqueue('refresh'));
menu.onClicked.addListener(({ menuItemId }) => {
  if (menuItemId === 'manage') chrome.runtime.openOptionsPage();
  else if (menuItemId === 'check') enqueue('check');
  else if (['off', 'tunnel', 'rules'].includes(menuItemId)) enqueue('mode', { mode: menuItemId });
  else enqueue('select', { port: Number(menuItemId) });
});
chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (!['list', 'add', 'remove', 'select', 'save', 'mode'].includes(request.type)) return;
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

async function problem({ selected, mode, profile }) {
  const { levelOfControl, value } = await proxy.get({});
  if (levelOfControl === 'controlled_by_other_extensions') return 'Прокси контролирует другое расширение';
  if (levelOfControl === 'not_controllable') return 'Chrome запрещает менять прокси';
  if (mode === 'rules') {
    if (levelOfControl !== 'controlled_by_this_extension' || value.mode !== 'pac_script' ||
        !value.pacScript?.mandatory || value.pacScript.data !== Routing.pac(profile)) {
      return 'Правила не применяются';
    }
    return;
  }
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
  if (state.mode === 'rules') return badge('PAC', '#1857A4', 'Правила');
  if (type === 'error') {
    cancelCheck();
    retry = setTimeout(() => enqueue('retry'), 5000);
    return warning(description(state) + '\nОшибка прокси — проверь SSH-туннель');
  }
  if (current || (type === 'focus' && Date.now() - lastCheck < 3000)) return;
  if (['mode', 'toggle', 'select', 'add', 'check'].includes(type) || !await chrome.action.getBadgeText({})) {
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
  if (!state.enabled || state.mode !== 'tunnel') return;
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
