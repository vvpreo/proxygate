const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const manifest = require('../manifest.json');
const source = fs.readFileSync(require.resolve('../background.js'), 'utf8');
const sample = { ip: '192.0.2.1', country_code: 'DE', country: 'Germany' };

function event() {
  return { addListener(listener) { this.fire = listener; } };
}

// Keep requests pending until the test chooses their completion order.
function browser(t, saved = {}) {
  const ui = {};
  const requests = [];
  const menu = new Map();
  const alarms = new Map();
  const timers = new Set();
  t.after(() => timers.forEach(clearTimeout));
  const proxy = {
    onChange: event(),
    clears: 0,
    async set({ value, scope }) {
      assert.equal(scope, 'regular');
      this.state = { value: structuredClone(value), levelOfControl: 'controlled_by_this_extension' };
    },
    async clear() {
      this.clears++;
      this.state = { value: { mode: 'system' }, levelOfControl: 'controllable_by_this_extension' };
    },
    async get() { return this.state; }
  };
  const rtc = {
    onChange: event(),
    async set(setting) { this.setting = setting; },
    async get() { return this.setting; }
  };
  const chrome = {
    proxy: { settings: proxy, onProxyError: event() },
    privacy: { network: { webRTCIPHandlingPolicy: rtc } },
    windows: { onFocusChanged: event(), WINDOW_ID_NONE: -1 },
    runtime: { onInstalled: event(), onStartup: event(), onMessage: event() },
    storage: { local: {
      get: defaults => structuredClone({ ...defaults, ...saved }),
      set: data => Object.assign(saved, structuredClone(data))
    } },
    alarms: {
      onAlarm: event(), get: key => alarms.get(key),
      create: (key, value) => alarms.set(key, value), clear: key => alarms.delete(key)
    },
    contextMenus: {
      onClicked: event(),
      create: item => menu.set(item.id, item),
      removeAll(done) { menu.clear(); done(); },
      update(id, changes, done) { Object.assign(menu.get(id), changes); done(); }
    },
    action: {
      onClicked: event(), getBadgeText: () => ui.text,
      setBadgeText: ({ text }) => { ui.text = text; },
      setTitle: ({ title }) => { ui.title = title; },
      setBadgeBackgroundColor() {}
    }
  };
  const context = vm.createContext({
    chrome, console, AbortController, clearTimeout,
    setTimeout(fn, ms) {
      const timer = setTimeout(fn, ms);
      timers.add(timer);
      return timer;
    },
    fetch: (url, options) => new Promise(resolve => {
      requests.push({ url, options, respond: data => resolve({ ok: !!data, json: () => data }) });
    })
  });
  vm.runInContext(source, context);
  async function settle() {
    await new Promise(setImmediate);
    await vm.runInContext('pending', context);
  }
  const send = (type, port, name) => new Promise(resolve =>
    chrome.runtime.onMessage.fire({ type, port, name }, {}, resolve));
  return { chrome, ui, menu, proxy, rtc, requests, alarms, settle, send };
}

test('Only GeoJS is allowed. One SOCKS5 route, no direct fallback', async t => {
  assert.deepEqual(manifest.host_permissions, ['https://get.geojs.io/*']);
  const b = browser(t);
  await b.settle();
  assert.deepEqual(b.proxy.state.value, {
    mode: 'fixed_servers',
    rules: { singleProxy: { scheme: 'socks5', host: '127.0.0.1', port: 1081 }, bypassList: ['<-loopback>'] }
  });
  assert.equal(b.rtc.setting.value, 'disable_non_proxied_udp');
  const [request] = b.requests;
  assert.equal(request.url, 'https://get.geojs.io/v1/ip/geo.json');
  assert.equal(request.options.credentials, 'omit');
  request.respond(sample);
  await b.settle();
  assert.equal(b.ui.text, 'DE');
  assert.match(b.menu.get('status').title, /192\.0\.2\.1/);
});

test('Old responses cannot overwrite the selected tunnel', async t => {
  const b = browser(t);
  await b.settle();
  await b.send('add', 1082, 'Second');
  await b.send('add', 1083, 'Third');
  assert.equal(b.menu.get('1083').parentId, 'profiles');
  assert.ok((await b.send('remove', 1083)).error);
  assert.ok((await b.send('add', 1083, 'Duplicate')).error);
  b.requests.at(-1).respond(sample);
  await b.settle();
  b.requests[0].respond({ ...sample, country_code: 'US' });
  await b.settle();
  assert.equal(b.ui.text, 'DE');
  assert.equal(b.proxy.clears, 0);
});

test('Failures preserve the proxy, a successful retry restores the badge', async t => {
  const b = browser(t);
  await b.settle();
  b.requests[0].respond(null);
  await b.settle();
  assert.equal(b.ui.text, '!');
  b.chrome.alarms.onAlarm.fire({ name: 'ip' });
  await b.settle();
  b.requests[1].respond(sample);
  await b.settle();
  assert.equal(b.ui.text, 'DE');
  b.chrome.proxy.onProxyError.fire();
  await b.settle();
  assert.equal(b.ui.text, '!');
  assert.equal(b.proxy.clears, 0);
});

test('OFF persists across worker restarts and never polls', async t => {
  const saved = {};
  const a = browser(t, saved);
  await a.settle();
  a.chrome.action.onClicked.fire();
  await a.settle();
  assert.equal(a.proxy.clears, 1);
  const b = browser(t, saved);
  b.chrome.windows.onFocusChanged.fire(1);
  await b.send('add', 1082, 'Second');
  assert.equal(b.ui.text, 'OFF');
  assert.equal(b.requests.length, 0);
  assert.equal(b.alarms.size, 0);
  b.chrome.action.onClicked.fire();
  await b.settle();
  assert.equal(b.proxy.state.value.rules.singleProxy.port, 1082);
});

test('Loss of proxy control cancels the IP check', async t => {
  const b = browser(t);
  await b.settle();
  b.proxy.state.levelOfControl = 'controlled_by_other_extensions';
  b.proxy.onChange.fire();
  await b.settle();
  assert.ok(b.requests[0].options.signal.aborted);
  assert.match(b.ui.title, /другое расширение/);
});
