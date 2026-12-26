// Shared by the service worker and the options page. PAC contains no credentials.
const Routing = (() => {
  const empty = { version: 1, proxies: [], rules: [] };
  function requireValid(ok, message) {
    if (!ok) throw new Error(message);
  }

  function hostName(raw) {
    if (typeof raw !== 'string') return '';
    const host = raw.trim().toLowerCase().replace(/\.$/, '');
    if (host.length > 253 || !host.split('.').every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return '';
    if (/^[\d.]+$/.test(host) && (host.split('.').length !== 4 ||
      host.split('.').some(n => Number(n) > 255 || String(Number(n)) !== n))) return '';
    return host;
  }

  const validPort = n => Number.isInteger(n) && n > 0 && n <= 65535;

  function normalize(input, includePasswords = true) {
    requireValid(input?.version === 1 && Array.isArray(input.proxies) && Array.isArray(input.rules),
      'Нужен профиль ProxyGate версии 1 с массивами proxies и rules.');
    requireValid(input.proxies.length <= 100 && input.rules.length <= 1000, 'Максимум 100 прокси и 1000 правил.');
    const ids = new Set(['DIRECT']);
    const endpoints = new Set();
    const proxies = input.proxies.map((item, i) => {
      const { id, type, port, username = '', password = '' } = item ?? {};
      const host = type === 'SOCKS5' ? '127.0.0.1' : hostName(item?.host);
      const error = 'Прокси №' + (i + 1) + '. ';
      requireValid(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(id) && !ids.has(id),
        error + 'Укажи уникальное имя из латинских букв, цифр, дефиса и подчёркивания.');
      requireValid(['HTTPS', 'SOCKS5'].includes(type) && host && validPort(port) &&
        (type !== 'SOCKS5' || item.host === host), error + 'Проверь тип, хост и порт.');
      requireValid(!endpoints.has(host + ':' + port), error + 'Такой хост и порт уже есть.');
      requireValid(typeof username === 'string' && typeof password === 'string' &&
        username.length <= 128 && password.length <= 128 && !/[\r\n\0]/.test(username + password) &&
        (!password || username) && (type === 'HTTPS' || (!username && !password)),
        error + 'Проверь логин и пароль (до 128 символов).');
      ids.add(id);
      endpoints.add(host + ':' + port);
      const server = { id, type, host, port };
      if (username) {
        server.username = username;
        if (includePasswords && password) server.password = password;
      }
      return server;
    });
    const rules = input.rules.map((item, i) => {
      const pattern = typeof item?.pattern === 'string' ? item.pattern.trim().toLowerCase() : '';
      const [domain, port, ...extra] = pattern.split(':');
      const prefix = domain.match(/^(?:\*\.|\.)/)?.[0] || '';
      const host = domain === '*' ? '*' : hostName(domain.slice(prefix.length));
      requireValid(host && !extra.length && (port === undefined || (/^\d+$/.test(port) && validPort(+port))) &&
        ids.has(item?.proxy), 'Правило №' + (i + 1) + '. Проверь адрес, порт и маршрут.');
      return { pattern: prefix + host + (port ? ':' + Number(port) : ''), proxy: item.proxy };
    });
    return { version: 1, proxies, rules };
  }

  function pac(profile, tunnelPort) {
    const routes = new Map([['DIRECT', 'DIRECT']]);
    for (const p of profile.proxies) routes.set(p.id, p.type + ' ' + p.host + ':' + p.port);
    const lines = profile.rules.map(({ pattern, proxy }) => {
      const [domain, port] = pattern.split(':');
      let match;
      if (domain === '*') match = 'true';
      else if (domain.startsWith('*.')) match = 'shExpMatch(host, ' + JSON.stringify(domain) + ')';
      else if (domain.startsWith('.')) match = '(host === ' + JSON.stringify(domain.slice(1)) +
        ' || dnsDomainIs(host, ' + JSON.stringify(domain) + '))';
      else match = 'host === ' + JSON.stringify(domain);
      if (port) match += ' && port === ' + Number(port);
      return '  if (' + match + ') return ' + JSON.stringify(routes.get(proxy)) + ';';
    });
    return `function FindProxyForURL(url, host) {
  host = host.toLowerCase().replace(/:\\d+$/, "").replace(/\\.$/, "");
  var parts = /^([a-z]+):\\/\\/(?:[^/?#@]*@)?(?:\\[[^\\]]+\\]|[^:/?#]+)(?::(\\d+))?/i.exec(url);
  var port = parts && (Number(parts[2]) || ({https:443, wss:443, http:80, ws:80, ftp:21})[parts[1].toLowerCase()]);
${lines.join('\n')}
  return ${JSON.stringify(tunnelPort ? "SOCKS5 127.0.0.1:" + tunnelPort : "DIRECT")};
}`;
  }
  return { empty, normalize, pac };
})();
