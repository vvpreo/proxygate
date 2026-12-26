const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const manifest = require('../manifest.json');
const source = fs.readFileSync(require.resolve('../background.js'), 'utf8');
const routing = fs.readFileSync(require.resolve('../routing.js'), 'utf8');
const Routing = vm.runInNewContext(routing + '\nRouting');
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
    async clear() { this.setting = undefined; },
    async set(setting) { this.setting = setting; },
    async get() { return this.setting; }
  };
  const chrome = {
    webRequest: { onAuthRequired: event() },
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
    importScripts: () => vm.runInContext(routing, context),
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
    chrome.runtime.onMessage.fire(typeof type === 'string' ? { type, port, name } : type, {}, resolve));
  return { chrome, ui, menu, proxy, rtc, requests, alarms, settle, send };
}

test('One SOCKS5 route, no direct fallback', async t => {
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  const b = browser(t, { enabled: true });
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
  const b = browser(t, { enabled: true });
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
  const b = browser(t, { enabled: true });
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
  const saved = { enabled: true };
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
  const b = browser(t, { enabled: true });
  await b.settle();
  b.proxy.state.levelOfControl = 'controlled_by_other_extensions';
  b.proxy.onChange.fire();
  await b.settle();
  assert.ok(b.requests[0].options.signal.aborted);
  assert.match(b.ui.title, /другое расширение/);
});

const profile = {
  version: 1,
  proxies: [
    { id: 'edge', type: 'HTTPS', host: 'Edge.Example', port: 443, username: 'alice', password: 'p'.repeat(128) },
    { id: 'local', type: 'SOCKS5', host: '127.0.0.1', port: 1081 }
  ],
  rules: [
    { pattern: 'skip.example.com', proxy: 'DIRECT' },
    { pattern: '*.EXAMPLE.com:8443', proxy: 'local' },
    { pattern: '.example.com', proxy: 'edge' },
    { pattern: 'one.test:443', proxy: 'edge' }
  ]
};

test('Fresh install is OFF. PAC takes over without polling and survives restarts', async t => {
  const saved = {};
  const b = browser(t, saved);
  await b.settle();
  assert.equal(b.ui.text, 'OFF');
  assert.equal(b.requests.length, 0);
  await b.send({ type: 'save', profile });
  assert.equal(b.ui.text, 'OFF');
  await b.send({ type: 'switch', key: 'rulesEnabled', checked: true });
  assert.equal(b.proxy.state.value.mode, 'pac_script');
  const pac = b.proxy.state.value.pacScript;
  assert.equal(pac.mandatory, true);
  assert.ok(!pac.data.includes('alice') && !pac.data.includes('p'.repeat(128)));
  b.chrome.windows.onFocusChanged.fire(1);
  b.chrome.alarms.onAlarm.fire({ name: 'ip' });
  b.chrome.proxy.onProxyError.fire();
  await b.settle();
  assert.equal(b.ui.text, 'PAC');
  assert.equal(b.requests.length, 0);
  assert.equal(b.alarms.size, 0);
  const restarted = browser(t, saved);
  await restarted.settle();
  assert.equal(restarted.ui.text, 'PAC');
  assert.equal(restarted.requests.length, 0);
  await restarted.send({ type: 'switch', key: 'enabled', checked: true });
  await restarted.send({ type: 'switch', key: 'rulesEnabled', checked: false });
  const request = restarted.requests[0];
  await restarted.send({ type: 'switch', key: 'rulesEnabled', checked: true });
  assert.ok(request.options.signal.aborted);
  request.respond(sample);
  await restarted.settle();
  assert.equal(restarted.ui.text, 'PAC+');
});

test('Generated PAC matches hosts, domain boundaries, precedence and destination ports', () => {
  const route = vm.runInNewContext(Routing.pac(Routing.normalize(profile)) + '\nFindProxyForURL', {
    dnsDomainIs: (host, suffix) => host.endsWith(suffix),
    shExpMatch: (host, pattern) => host.endsWith(pattern.slice(1))
  });
  const tls = 'HTTPS edge.example:443';
  assert.equal(route('https://skip.example.com:8443/', 'skip.example.com'), 'DIRECT');
  assert.equal(route('https://a.b.example.com:8443/', 'A.B.EXAMPLE.COM:8443'), 'SOCKS5 127.0.0.1:1081');
  assert.equal(route('https://example.com:8443/', 'EXAMPLE.COM.'), tls);
  assert.equal(route('https://www.example.com/', 'www.example.com'), tls);
  assert.equal(route('https://badexample.com/', 'badexample.com'), 'DIRECT');
  assert.equal(route('https://one.test/', 'one.test'), tls);
  assert.equal(route('http://one.test/', 'one.test'), 'DIRECT');
  assert.equal(route('http://one.test:443/', 'one.test'), tls);
});

test('Export can omit passwords. Invalid or executable profile fields are rejected', () => {
  const clean = Routing.normalize(profile, false);
  assert.equal(clean.proxies[0].username, 'alice');
  assert.ok(!JSON.stringify(clean).includes('password'));
  assert.deepEqual(Routing.normalize(JSON.parse(JSON.stringify(clean))), clean);
  for (const patch of [{ password: 'x'.repeat(129) }, { host: 'x"; alert(1)' }, { port: 65536 }]) {
    assert.throws(() => Routing.normalize({ ...profile, proxies: [{ ...profile.proxies[0], ...patch }, profile.proxies[1]] }));
  }
  for (const pattern of ['*example.com', 'example.com:0', 'a.com/path', 'evil";']) {
    assert.throws(() => Routing.normalize({ ...profile, rules: [{ pattern, proxy: 'edge' }] }));
  }
});

test('Only the selected HTTPS proxy receives credentials, once per request', async t => {
  const b = browser(t, { enabled: true, mode: 'rules', profile: Routing.normalize(profile) });
  await b.settle();
  const auth = patch => new Promise(resolve => b.chrome.webRequest.onAuthRequired.fire({
    requestId: '42', isProxy: true, challenger: { host: 'EDGE.example', port: 443 }, ...patch
  }, result => resolve(structuredClone(result))));
  assert.deepEqual(await auth({ isProxy: false }), {});
  assert.deepEqual(await auth({ challenger: { host: 'other.example', port: 443 } }), {});
  assert.deepEqual(await auth({ challenger: { host: 'edge.example', port: 80 } }), {});
  assert.deepEqual(await auth({}), { authCredentials: { username: 'alice', password: 'p'.repeat(128) } });
  assert.deepEqual(await auth({}), { cancel: true });
  b.proxy.state.levelOfControl = 'controlled_by_other_extensions';
  assert.deepEqual(await auth({ requestId: '43' }), {});
  await b.send({ type: 'off' });
  assert.deepEqual(await auth({ requestId: '44' }), {});
});

test('Independent switches, explicit DIRECT exceptions, and one-click shutdown', async t => {
  const saved = {};
  const b = browser(t, saved);
  const example = require('../docs/proxygate.example.json');
  const route = host => {
    const find = vm.runInNewContext(b.proxy.state.value.pacScript.data + '\nFindProxyForURL', {
      dnsDomainIs: (name, suffix) => name.endsWith(suffix)
    });
    return find('https://' + host + '/', host);
  };
  await b.settle();
  assert.equal(b.rtc.setting, undefined);
  await b.send({ type: 'save', profile: example, activate: true });
  assert.equal(b.ui.text, 'PAC');
  assert.equal(route('other.test'), 'DIRECT');
  assert.equal(route('app.example.com'), 'HTTPS proxy.example.net:443');
  b.chrome.action.onClicked.fire();
  await b.settle();
  assert.equal(b.ui.text, 'PAC+');
  assert.equal(route('other.test'), 'SOCKS5 127.0.0.1:1081');
  assert.equal(route('public.example.com'), 'DIRECT');
  assert.equal(route('app.example.com'), 'HTTPS proxy.example.net:443');
  await b.send('add', 1082, 'Second');
  assert.equal(route('other.test'), 'SOCKS5 127.0.0.1:1082');
  assert.equal(b.requests.length, 0);
  assert.equal(b.alarms.size, 0);
  b.chrome.contextMenus.onClicked.fire({ menuItemId: 'rulesEnabled', checked: false });
  await b.settle();
  assert.equal(b.proxy.state.value.rules.singleProxy.port, 1082);
  assert.equal(b.requests.length, 1);
  await b.send({ type: 'switch', key: 'rulesEnabled', checked: true });
  assert.equal(b.ui.text, 'PAC+');
  assert.ok(b.requests[0].options.signal.aborted);
  b.chrome.action.onClicked.fire();
  await b.settle();
  assert.equal(b.ui.text, 'PAC');
  assert.equal(route('other.test'), 'DIRECT');
  assert.equal(route('app.example.com'), 'HTTPS proxy.example.net:443');
  b.chrome.contextMenus.onClicked.fire({ menuItemId: 'off' });
  await b.settle();
  assert.equal(b.ui.text, 'OFF');
  assert.equal(b.rtc.setting, undefined);
  assert.equal(b.proxy.state.value.mode, 'system');
  assert.equal(saved.enabled, false);
  assert.equal(saved.rulesEnabled, false);
  assert.equal(saved.profile.rules.length, 3);
  const restarted = browser(t, saved);
  await restarted.settle();
  assert.equal(restarted.ui.text, 'OFF');
  assert.equal(restarted.requests.length, 0);
});

test('Version 1.2 rules migrate without enabling the default tunnel', async t => {
  for (const enabled of [false, true]) {
    const b = browser(t, { mode: 'rules', enabled, profile });
    const state = await b.send('list');
    assert.equal(state.enabled, false);
    assert.equal(state.rulesEnabled, enabled);
    assert.equal(b.ui.text, enabled ? 'PAC' : 'OFF');
    assert.equal(b.requests.length, 0);
  }
});

test('Saving rules distinguishes stored changes from active routes and rejects invalid edits', async t => {
  const saved = {};
  const b = browser(t, saved);
  await b.settle();
  const inactive = await b.send({ type: 'save', profile });
  assert.equal(inactive.rulesEnabled, false);
  assert.equal(b.proxy.state.value.mode, 'system');
  const active = await b.send({ type: 'save', profile, activate: true });
  assert.equal(active.rulesEnabled, true);
  assert.equal(active.issue, undefined);
  const previous = b.proxy.state.value.pacScript.data;
  const invalid = await b.send({ type: 'save', profile: { ...profile, rules: [{pattern: '', proxy: 'edge'}] } });
  assert.ok(invalid.error);
  assert.equal(b.proxy.state.value.pacScript.data, previous);
  assert.equal(saved.profile.rules.length, profile.rules.length);
  b.proxy.state.levelOfControl = 'controlled_by_other_extensions';
  b.proxy.set = async () => {};
  const blocked = await b.send({ type: 'save', profile: { ...profile, rules: [] } });
  assert.match(blocked.issue, /другое расширение/);
  assert.equal(saved.profile.rules.length, 0);
  assert.equal((await b.send('list')).issue, blocked.issue);
});
