import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { createTestHarness } from 'wrangler';

const SITE = 'http://sk.efenow.xyz'; // The local server has no TLS.
const REGISTRY = 'https://registry.test/main';
const XSS = '<script>alert(1)</script>"\'';
const DAY = 86400;
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(40)]);

let server;
let db;
let registry; // path -> body, or "down"
let requests; // outbound requests of the Worker
let github; // the user that the mock GitHub signs in
let ip = 0;

function entry(name, extra = {}) {
  return { version: '1.1.0', name: name.toUpperCase(), short: `About ${name}`, tags: ['utility'], url: `/packages/${name}`, ...extra };
}

function defaultRegistry() {
  return {
    'index.json': JSON.stringify({
      home: entry('home', { name: 'Home System', tags: ['teleport'], author: 'Alice' }),
      warp: entry('warp', { author: 'bob' }),
      evil: entry('evil', { name: XSS, short: XSS, tags: [XSS], author: XSS }),
      __proto__x: entry('__proto__x'),
    }),
    'index.json.sig': 'c2lnbmF0dXJl',
    'packages/home/package.json': JSON.stringify({
      name: 'home', author: 'Alice', description: 'Sets homes', depends: ['warp'], conflicts: ['evil'], skript: '>=2.7',
      pluginDepends: { Vault: '>=1.7.3' }, security: { status: 'static-scan', risk: 2, lastScan: '2026-04-19' },
    }),
    // Bytes that are not valid UTF-8, a byte order mark and CRLF must all survive.
    'packages/home/main.sk': Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x20, 0xff, 0xfe, 0x00, 0x0d, 0x0a, 0x61]),
    'packages/home/CHANGELOG.md': '# Changelog\n\n## 1.1.0 - 2026-12-25\n- Adds a cooldown\n\n## 1.0.0\n- First release\n',
    'packages/warp/package.json': JSON.stringify({ name: 'warp', author: 'bob' }),
    'packages/warp/main.sk': 'on join:\n    send "hi"\n',
    'packages/evil/package.json': JSON.stringify({
      name: 'evil', author: XSS, description: XSS, license: XSS, skript: XSS, minServer: XSS, depends: [XSS, 'javascript:alert(1)'],
      pluginDepends: { [XSS]: XSS }, security: { status: XSS, risk: XSS, lastScan: XSS }, tags: 7, conflicts: null,
    }),
    'packages/evil/main.sk': `# ${XSS}\nsend "${XSS}" to {${XSS}}\n</code></pre>${XSS}`,
    'packages/evil/CHANGELOG.md': `## ${XSS.replaceAll(' ', '')} - 2026-01-01\n- ${XSS}`,
    'packages/evil/secret.txt': 'must not be served',
  };
}

// The harness runs the Worker's outbound requests through the fetch function of Node.js.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  requests.push(request.url);
  if (request.url.startsWith(REGISTRY)) {
    const body = registry === 'down' ? undefined : registry[request.url.slice(REGISTRY.length + 1)];
    return new Response(body ?? 'x', { status: registry === 'down' ? 503 : body === undefined ? 404 : 200 });
  }
  if (request.url === 'https://github.com/login/oauth/access_token') {
    const form = new URLSearchParams(await request.text());
    const valid = form.get('client_id') === 'id' && form.get('client_secret') === 'secret' && form.get('code') === 'good'
      && form.get('redirect_uri') === `${SITE}/auth/callback`;
    return Response.json(valid ? { access_token: 'gho_test' } : { error: 'bad_verification_code' });
  }
  if (request.url === 'https://api.github.com/user' && request.headers.get('authorization') === 'Bearer gho_test') return Response.json(github);
  return new Response('unexpected request', { status: 500 });
};

const options = (secrets) => ({
  workers: [{ configPath: './wrangler.jsonc', vars: { REGISTRY_URL: REGISTRY, ADMIN_IDS: '3, 99' }, secrets }],
});

const get = (path, init = {}) => server.fetch(SITE + path, {
  redirect: 'manual', ...init, headers: { 'cf-connecting-ip': `10.0.0.${ip}`, ...init.headers },
});
const page = async (path, cookie = '') => (await get(path, { headers: { cookie } })).text();
const post = (path, cookie, fields = {}, headers = { origin: SITE }) =>
  get(path, { method: 'POST', headers: { cookie, ...headers }, body: new URLSearchParams(fields) });
const telemetry = (body) => get('/api/v1/telemetry', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
const report = (n, packages) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, skpm: '1.0.0', skript: '2.9.5', server: '1.20.4', packages,
});
const stats = async (name) => (await get(`/api/v1/packages/${name}`)).json();
const hourly = () => server.getWorker().scheduled({ cron: '17 * * * *' });
const sha256 = (body) => createHash('sha256').update(body).digest('hex');
const cookies = (response) => response.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');

async function signIn(id, login, from = '') {
  github = { id, login };
  const start = await get(`/auth/login?from=${from}`);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const done = await get(`/auth/callback?code=good&state=${state}`, { headers: { cookie: cookies(start) } });
  assert.equal(done.status, 303);
  return { cookie: cookies(done).split('; ').find((pair) => pair.startsWith('__Host-session=')), response: done };
}

/** Waits for work that the Worker does after its response. */
async function eventually(check) {
  for (let i = 0; ; i++) {
    try { return await check(); } catch (error) { if (i === 40) throw error; }
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
}

before(async () => {
  requests = [];
  server = createTestHarness(options({ GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' }));
  await server.listen();
  await server.getWorker().applyD1Migrations('DB');
  db = (await server.getWorker().getEnv()).DB;
});
after(async () => {
  await server.close();
  globalThis.fetch = realFetch;
});

beforeEach(async () => {
  registry = defaultRegistry();
  requests = [];
  ip += 1; // a new address, so that the rate limits of one test do not reach the next
  await db.batch(['registry_files', 'stats', 'servers', 'sessions', 'reviews', 'users'].map((table) => db.prepare(`DELETE FROM ${table}`)));
});

test('the catalog lists, searches and filters without JavaScript', async () => {
  const all = await page('/');
  assert.match(all, /4 packages/);
  assert.match(all, /0 downloads/);
  assert.match(all, /No ratings yet/);
  const found = await page('/?q=HOME+system&tag=teleport');
  assert.match(found, /1 package tagged teleport/);
  assert.ok(!found.includes('href="/packages/warp"'));
  assert.match(await page('/?q=nothing-like-this'), /No package fits this search/);
  assert.ok(!(await page(`/?q=${encodeURIComponent(XSS)}&tag=${encodeURIComponent(XSS)}`)).includes('<script>alert'));
});

test('the package page shows the registry data', async () => {
  const text = await page('/packages/home');
  for (const part of ['/skpm install home', 'Sets homes', 'Vault 1.7.3 or newer', 'href="/packages/warp"', 'Conflicts with', 'Checked by automatic rules',
    'Risk 2 of 100', '19 April 2026', '1.1.0 (current)', 'Adds a cooldown', 'First release', 'Nobody has reviewed']) assert.ok(text.includes(part), part);
  assert.match(await page('/packages/warp'), /Not scanned yet/);
  const short = await get('/home');
  assert.deepEqual([short.status, short.headers.get('location')], [302, '/packages/home']);
  for (const path of ['/packages/none', '/none', '/packages/constructor', '/constructor', '/a/b', '/packages/%2e%2e%2fx']) {
    assert.equal((await get(path)).status, 404, path);
  }
});

test('hostile registry content is escaped', async () => {
  for (const path of ['/', '/packages/evil']) {
    const response = await get(path);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.ok(!text.includes('<script>alert'), path);
    assert.ok(!/(?:href|src|action)="(?!\/|#|https:)/.test(text), path);
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.ok(!csp.includes('unsafe'));
  }
});

test('/repo passes the exact bytes through and only allows registry files', async () => {
  for (const path of ['index.json', 'index.json.sig', 'packages/home/main.sk', 'packages/home/package.json', 'packages/home/CHANGELOG.md']) {
    for (const source of ['registry', 'cache']) {
      const response = await get(`/repo/${path}`);
      assert.equal(response.status, 200, path);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(registry[path]), `${path} from ${source}`);
    }
  }
  requests = [];
  for (const path of ['packages/evil/secret.txt', 'packages/none/main.sk', 'packages/home/../../x', 'packages/home/logo.png', 'https://evil.test/',
    '/evil.test/', 'packages/home%2F..%2Fevil/main.sk', 'packages/constructor/main.sk', '', 'index.json/', 'packages/warp/CHANGELOG.md']) {
    assert.equal((await get(`/repo/${path}`)).status, 404, path);
  }
  assert.deepEqual(requests, [`${REGISTRY}/packages/warp/CHANGELOG.md`]);
  assert.equal((await get('/repo/index.json', { method: 'POST' })).status, 405);
  delete registry['index.json.sig'];
  await db.prepare('UPDATE registry_files SET checked_at = 0').run();
  assert.equal((await get('/repo/index.json.sig')).status, 404);
});

test('the last good copy is served while the registry is down, and a new index refreshes the package files', async () => {
  const expire = () => db.prepare('UPDATE registry_files SET checked_at = 0').run();
  await page('/packages/home');
  await get('/repo/index.json.sig');
  await expire();
  registry = 'down';
  assert.equal((await get('/packages/home')).status, 200);
  assert.equal(await (await get('/repo/index.json.sig')).text(), 'c2lnbmF0dXJl');

  registry = { ...defaultRegistry(), 'index.json': '<html>captive portal</html>' };
  await expire();
  assert.equal((await get('/packages/home')).status, 200);

  // Only the index has expired, but its new content must refresh the signature and the script as well.
  registry = { ...defaultRegistry(), 'packages/home/main.sk': 'new', 'index.json.sig': 'bmV3' };
  registry['index.json'] = registry['index.json'].replace('1.1.0', '1.2.0');
  await db.prepare("UPDATE registry_files SET checked_at = iif(path = 'index.json', 0, unixepoch())").run();
  assert.equal(await (await get('/repo/packages/home/main.sk')).text(), 'new');
  assert.equal(await (await get('/repo/index.json.sig')).text(), 'bmV3');
});

test('without a saved copy, a dead registry gives clear 503 answers', async () => {
  registry = 'down';
  const home = await get('/');
  assert.equal(home.status, 503);
  assert.match(await home.text(), /The catalog is unavailable/);
  for (const path of ['/repo/index.json', '/repo/packages/home/main.sk', '/api/v1/packages']) assert.equal((await get(path)).status, 503, path);
  assert.equal((await get('/logos/home')).status, 200);
});

test('logos are the real PNG of the package or a drawn monogram', async () => {
  const type = async (name) => (await get(`/logos/${name}`)).headers.get('content-type');
  registry['packages/home/logo.png'] = PNG;
  registry['packages/warp/logo.png'] = '<svg onload="alert(1)">';
  registry['packages/evil/logo.png'] = Buffer.concat([PNG, Buffer.alloc(256 * 1024)]);
  assert.equal(await type('home'), 'image/png');
  assert.deepEqual(Buffer.from(await (await get('/logos/home')).arrayBuffer()), PNG);
  assert.equal(await type('warp'), 'image/svg+xml');
  assert.equal(await type('evil'), 'image/svg+xml');
  assert.equal(await type('not-published-yet'), 'image/svg+xml');
  assert.ok(!(await (await get('/logos/evil')).text()).includes('script'));
  assert.equal((await get('/logos/..%2Fx')).status, 404);
});

test('a GET of main.sk counts one download, with a limit per address', async () => {
  await get('/repo/packages/home/main.sk');
  await eventually(async () => assert.equal((await stats('home')).downloads, 1));
  await get('/repo/packages/home/main.sk', { method: 'HEAD' });
  await get('/repo/packages/home/package.json');
  await page('/packages/home');
  for (let i = 0; i < 6; i++) assert.equal((await get('/repo/packages/home/main.sk')).status, 200);
  await eventually(async () => assert.equal((await stats('home')).downloads, 3));
  ip += 1;
  await get('/repo/packages/home/main.sk');
  await eventually(async () => assert.equal((await stats('home')).downloads, 4));
  assert.equal((await stats('warp')).downloads, 0);
});

test('the stats API has the agreed shape', async () => {
  const all = await get('/api/v1/packages');
  assert.deepEqual((await all.json()).warp, { downloads: 0, servers: 0, rating: null, reviews: 0 });
  assert.deepEqual(await stats('warp'), { downloads: 0, servers: 0, rating: null, reviews: 0 });
  for (const path of ['/api/v1/packages/none', '/api/v1/none']) {
    const response = await get(path);
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type'), /json/);
  }
});

test('telemetry replaces the report of a server and counts the last 30 days', async () => {
  assert.equal((await telemetry(report(1, { home: '1.0.0', warp: '1.0.0' }))).status, 204);
  assert.equal((await telemetry(report(2, { home: '1.0.0' }))).status, 204);
  await hourly();
  assert.deepEqual([(await stats('home')).servers, (await stats('warp')).servers], [2, 1]);
  await telemetry(report(1, { home: '1.1.0', 'not-in-the-registry': '1' }));
  await hourly();
  assert.deepEqual([(await stats('home')).servers, (await stats('warp')).servers], [2, 0]);

  const age = async (days) => {
    await db.prepare('UPDATE servers SET seen_at = unixepoch() - ? WHERE id LIKE ?').bind(days * DAY, '%2').run();
    await hourly();
  };
  await age(29);
  assert.equal((await stats('home')).servers, 2);
  await age(31);
  assert.equal((await stats('home')).servers, 1);
  const saved = JSON.stringify((await db.prepare('SELECT * FROM servers').all()).results);
  assert.ok(!saved.includes('10.0.0.') && !saved.includes('not-in-the-registry'));
});

test('telemetry refuses invalid and large reports, and limits each address', async () => {
  const good = report(1, {});
  const bad = ['', 'null', '[]', '{', { ...good, id: 'x' }, { ...good, id: '00000000-0000-1000-8000-000000000001' }, { ...good, skpm: 1 },
    { ...good, server: '<b>' }, { ...good, skript: undefined }, { ...good, packages: [] }, { ...good, packages: null },
    { ...good, packages: { '../x': '1' } }, { ...good, packages: { home: { a: 1 } } }, { ...good, packages: { home: 'x'.repeat(65) } }];
  for (const body of bad) assert.equal((await telemetry(body)).status, 400, JSON.stringify(body));
  assert.equal((await telemetry('x'.repeat(16 * 1024 + 1))).status, 413);
  assert.equal((await get('/api/v1/telemetry')).status, 405);
  let last;
  for (let i = 0; i < 10; i++) last = await telemetry(good);
  assert.equal(last.status, 429);
});

test('sign-in checks the state, and stores only a hash of the session token', async () => {
  const start = await get('/auth/login');
  const target = new URL(start.headers.get('location'));
  assert.equal(target.origin + target.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(target.searchParams.get('redirect_uri'), `${SITE}/auth/callback`);
  assert.ok(!target.searchParams.has('scope'));
  const state = target.searchParams.get('state');
  const callback = (query, cookie = cookies(start)) => get(`/auth/callback?${query}`, { headers: { cookie } });
  assert.equal((await callback(`code=good&state=${state}`, '')).status, 400);
  assert.equal((await callback('code=good&state=wrong')).status, 400);
  assert.equal((await callback('code=good')).status, 400);
  assert.equal((await callback(`code=stolen&state=${state}`)).status, 502);
  assert.equal((await callback(`error=access_denied&state=${state}`)).headers.get('location'), '/');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n, 0);

  const { cookie, response } = await signIn(1, 'Carol', 'home');
  assert.equal(response.headers.get('location'), '/packages/home#reviews');
  for (const line of response.headers.getSetCookie()) assert.match(line, /; HttpOnly; Secure; SameSite=Lax$/);
  const saved = await db.prepare('SELECT token_hash FROM sessions').first();
  assert.ok(!cookie.includes(saved.token_hash));
  assert.match(await page('/account', cookie), /Carol/);
  assert.equal((await signIn(1, 'Carol', '//evil.test')).response.headers.get('location'), '/account');

  assert.equal((await post('/auth/logout', cookie, {}, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await get('/auth/logout', { headers: { cookie } })).status, 405);
  assert.equal((await post('/auth/logout', cookie)).status, 303);
  assert.equal((await get('/account', { headers: { cookie } })).headers.get('location'), '/auth/login');
});

test('expired sessions and recycled logins are signed out', async () => {
  const { cookie } = await signIn(1, 'Mod');
  await signIn(2, 'mod');
  assert.equal((await get('/account', { headers: { cookie } })).status, 303);
  const second = await signIn(3, 'Dave');
  await db.prepare('UPDATE sessions SET expires_at = unixepoch() - 1').run();
  assert.equal((await get('/account', { headers: { cookie: second.cookie } })).status, 303);
});

test('the account page lists the packages and reviews of the user', async () => {
  const { cookie } = await signIn(1, 'ALICE');
  await post('/packages/warp/review', cookie, { rating: '3', text: 'Fine' });
  let text = await page('/account', cookie);
  assert.match(text, /<th scope="row"><a href="\/packages\/home">Home System/);
  assert.match(text, /Fine/);
  assert.ok(!text.includes('<th scope="row"><a href="/packages/warp">'));

  // The package page is gone, so the account page must be able to delete the review.
  registry['index.json'] = JSON.stringify({ home: entry('home') });
  await db.prepare('UPDATE registry_files SET checked_at = 0').run();
  text = await page('/account', cookie);
  assert.match(text, /action="\/packages\/warp\/review\/delete"/);
  assert.equal((await post('/packages/warp/review/delete', cookie, { from: 'account' })).headers.get('location'), '/account');
  assert.ok(!(await page('/account', cookie)).includes('Fine'));
});

test('a user has one review per package, can edit it and delete it', async () => {
  const carol = (await signIn(1, 'carol')).cookie;
  const dave = (await signIn(2, 'dave')).cookie;
  assert.equal((await post('/packages/home/review', carol, { rating: '5', text: XSS })).status, 303);
  const text = await page('/packages/home', carol);
  assert.ok(!text.includes('<script>alert'));
  assert.ok(text.includes('&lt;script&gt;alert(1)'));
  await post('/packages/home/review', carol, { rating: '4', text: '' });
  await post('/packages/home/review', dave, { rating: '5', text: `${'é'.repeat(999)}\r\n` });
  assert.deepEqual(await stats('home'), { downloads: 0, servers: 0, rating: 4.5, reviews: 2 });

  assert.equal((await post('/packages/home/review/delete', dave, { user: '1' })).status, 403);
  assert.equal((await stats('home')).reviews, 2);
  assert.equal((await post('/packages/home/review/delete', dave)).status, 303);
  assert.equal((await stats('home')).reviews, 1);
  const mod = (await signIn(3, 'mod')).cookie;
  assert.equal((await post('/packages/home/review/delete', mod, { user: '1' })).status, 303);
  assert.deepEqual(await stats('home'), { downloads: 0, servers: 0, rating: null, reviews: 0 });
});

test('reviews are refused for bad input, own packages, other origins and too many changes', async () => {
  const { cookie } = await signIn(10, 'erin');
  const send = async (fields, headers, path = '/packages/home/review') => (await post(path, cookie, fields, headers)).status;
  assert.equal(await send({ rating: '5' }, {}), 403);
  assert.equal(await send({ rating: '5' }, { origin: 'null' }), 403);
  assert.equal(await send({ rating: '5' }, { origin: 'https://sk.efenow.xyz.evil.test' }), 403);
  for (const rating of ['0', '6', '4.5', '', '5x']) assert.equal(await send({ rating }), 400, rating);
  assert.equal(await send({ rating: '5', text: 'x'.repeat(1001) }), 400);
  assert.equal(await send({ rating: '5', text: 'x'.repeat(20000) }), 413);
  assert.equal(await send({ rating: '5' }, undefined, '/packages/none/review'), 404);
  assert.equal((await post('/packages/home/review', '', { rating: '5' })).status, 401);
  const alice = (await signIn(11, 'alice')).cookie;
  assert.equal((await post('/packages/home/review', alice, { rating: '5' })).status, 403);
  assert.equal((await stats('home')).reviews, 0);
  let last;
  for (let i = 0; i < 20; i++) last = await send({ rating: '5' });
  assert.equal(last, 429);
});

test('the hourly job removes expired sessions, old telemetry and unused accounts', async () => {
  await signIn(1, 'carol');
  const dave = (await signIn(2, 'dave')).cookie;
  await post('/packages/home/review', dave, { rating: '5' });
  await telemetry(report(1, { home: '1.0.0' }));
  await telemetry(report(2, { home: '1.0.0' }));
  await db.batch([
    db.prepare('UPDATE sessions SET expires_at = unixepoch() - 1'),
    db.prepare("UPDATE servers SET seen_at = unixepoch() - ? WHERE id LIKE '%1'").bind(31 * DAY),
  ]);
  await hourly();
  const count = async (table) => (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
  assert.deepEqual([await count('sessions'), await count('servers'), await count('users')], [0, 1, 1]);
});

test('one IPv6 network counts as one visitor', async () => {
  const send = (address) => get('/api/v1/telemetry', { method: 'POST', body: JSON.stringify(report(1, {})), headers: { 'cf-connecting-ip': address } });
  const statuses = [];
  for (let i = 0; i < 21; i++) statuses.push((await send(i % 2 ? `2001:db8::${i.toString(16)}` : `2001:db8:0:0:${i}:1:2:3`)).status);
  assert.equal(statuses.at(-1), 429);
  assert.equal((await send('2001:db8:0:1::1')).status, 204);
});

test('scripts are only served when they match the checksum in the index', async () => {
  const publish = (script) => {
    const index = JSON.parse(defaultRegistry()['index.json']);
    index.home.sha256 = { 'main.sk': sha256(script), 'package.json': sha256(registry['packages/home/package.json']) };
    registry['index.json'] = JSON.stringify(index);
  };
  const script = () => get('/repo/packages/home/main.sk');
  const expireIndex = () => db.prepare("UPDATE registry_files SET checked_at = 0 WHERE path = 'index.json'").run();
  registry['packages/home/main.sk'] = 'old';
  publish('old');
  assert.equal(await (await script()).text(), 'old');
  // GitHub already has the new index, but still answers with the old script.
  publish('new');
  await expireIndex();
  assert.equal((await script()).status, 503);
  registry['packages/home/main.sk'] = 'new';
  assert.equal(await (await script()).text(), 'new');
  // The checksum proves that the saved script is current, so GitHub is not asked again.
  await db.prepare('UPDATE registry_files SET checked_at = 0').run();
  requests = [];
  await script();
  assert.ok(!requests.some((url) => url.endsWith('main.sk')));
});

test('the site keeps answering when the database refuses writes', async () => {
  await page('/packages/home');
  await db.prepare('UPDATE registry_files SET checked_at = 0').run();
  await db.batch(['INSERT', 'UPDATE'].map((action) =>
    db.prepare(`CREATE TRIGGER no_${action} BEFORE ${action} ON registry_files BEGIN SELECT RAISE(ABORT, 'limit'); END`)));
  try {
    for (const path of ['/', '/packages/home', '/repo/index.json', '/repo/packages/home/main.sk', '/logos/home']) {
      assert.equal((await get(path)).status, 200, path);
    }
  } finally {
    await db.batch(['INSERT', 'UPDATE'].map((action) => db.prepare(`DROP TRIGGER no_${action}`)));
  }
});

test('broken text in the registry does not break a page', async () => {
  registry['index.json'] = JSON.stringify({ home: entry('home', { tags: ['\ud800'], author: `${'a'.repeat(99)}😀` }) });
  registry['packages/home/package.json'] = '{}';
  registry['packages/home/CHANGELOG.md'] = `## 1.0.0\n- ${' '.repeat(200000)}\u2028`;
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/packages/home')).status, 200);
});

test('plain HTTP is redirected to HTTPS', async () => {
  const response = await server.getWorker().fetch(`${SITE}/account?x=1`, { redirect: 'manual', headers: { 'x-forwarded-proto': 'http' } });
  assert.deepEqual([response.status, response.headers.get('location')], [308, 'https://sk.efenow.xyz/account?x=1']);
});

// This test replaces the Worker's settings, so it stays last.
test('without the GitHub settings the site works and sign-in is hidden', async () => {
  const { cookie } = await signIn(1, 'carol');
  await server.update(options({ GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' }));
  await server.getWorker().applyD1Migrations('DB');
  assert.ok(!(await page('/packages/home', cookie)).includes('/auth/'));
  for (const path of ['/auth/login', '/auth/callback', '/account']) assert.equal((await get(path, { headers: { cookie } })).status, 404, path);
});
