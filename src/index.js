import { clientKey, log, now, readLimited } from './util.js';
import { NAME, RegistryError, getFile, getIndex, getLogo, getPackage } from './registry.js';
import { countDownload, loadStats, maintain, saveTelemetry, updateRating } from './stats.js';
import { authEnabled, finishSignIn, getUser, isAdmin, sameLogin, signOut, startSignIn } from './auth.js';
import { REVIEW_LENGTH, accountPage, homePage, layout, messagePage, packagePage } from './pages.js';
import { monogram } from './monogram.js';

const MAX_FORM = 16 * 1024;
const REVIEWS_SHOWN = 100;

const HEADERS = {
  'x-content-type-options': 'nosniff',
  // "no-referrer" would make browsers send "Origin: null" with forms, which the CSRF check refuses.
  'referrer-policy': 'same-origin',
  'strict-transport-security': 'max-age=31536000',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};
const PAGE_CSP = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self'; "
  + "form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** A response that ends the request early, thrown from anywhere below `fetch`. */
class PageError extends Error {
  constructor(status, title, text, link) {
    super(title);
    this.status = status;
    this.page = messagePage(title, text, link);
  }
}

const notFound = () => new PageError(404, 'Page not found', 'No package or page has this address. Check the spelling, or look in the catalog.');

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': status === 200 ? 'public, max-age=60' : 'no-store' } });
}

function send(env, user, page, status = 200, headers = {}) {
  return new Response(layout({ env, user, ...page }).text, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache', 'content-security-policy': PAGE_CSP, ...headers },
  });
}

async function limitWrites(request, env, action, key = clientKey(request)) {
  return (await env.WRITE_LIMIT.limit({ key: `${action} ${key}` })).success;
}

const FILE_TYPES = { json: 'application/json', sk: 'text/plain', md: 'text/plain', sig: 'text/plain' };

async function repo(request, env, ctx, path) {
  const file = path.match(/^(?:index\.json(?:\.sig)?|packages\/([^/]+)\/(main\.sk|package\.json|CHANGELOG\.md))$/);
  const name = file?.[1];
  const entry = name && (await getIndex(env)).get(name);
  const bytes = file && (!name || entry) ? await getFile(env, path, entry?.sha256[file[2]]) : null;
  if (!bytes) return new Response('Not found\n', { status: 404 });
  if (file[2] === 'main.sk' && request.method === 'GET') {
    ctx.waitUntil(countDownload(request, env, name).catch((error) => log('download not counted', error)));
  }
  return new Response(bytes, {
    headers: { 'content-type': `${FILE_TYPES[path.split('.').pop()]}; charset=utf-8`, 'cache-control': 'no-cache, no-transform' },
  });
}

async function api(request, env, path) {
  if (path === 'telemetry') {
    if (request.method !== 'POST') return json({ error: 'Use POST' }, 405);
    if (!(await limitWrites(request, env, 'telemetry'))) return json({ error: 'Too many reports, try again in a minute' }, 429);
    const status = await saveTelemetry(request, env);
    return status === 204 ? new Response(null, { status })
      : json({ error: status === 413 ? 'The report is too large' : 'The report is not valid' }, status);
  }
  if (path === 'packages') {
    const [index, stats] = await Promise.all([getIndex(env), loadStats(env)]);
    return json(Object.fromEntries([...index.keys()].map((name) => [name, stats(name)])));
  }
  const name = path.match(/^packages\/([^/]+)$/)?.[1];
  if (!name || !(await getIndex(env)).has(name)) return json({ error: 'Not found' }, 404);
  return json((await loadStats(env, name))(name));
}

/** Serves the package's own logo.png, or a drawn monogram, so that a logo address always works. */
async function logo(env, name) {
  let entry;
  let png = null;
  try {
    entry = (await getIndex(env)).get(name);
    png = entry ? await getLogo(env, name) : null;
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
  }
  return new Response(png ?? monogram(name, entry?.title ?? name, entry?.tags[0]), {
    headers: { 'content-type': png ? 'image/png' : 'image/svg+xml', 'cache-control': 'public, max-age=86400' },
  });
}

async function showPackage(env, user, name, url) {
  const pkg = await getPackage(env, name);
  if (!pkg) throw notFound();
  const query = `SELECT user_id, login, rating, body, updated_at FROM reviews JOIN users ON id = user_id WHERE package = ?`;
  const [stats, { results: reviews }, mine] = await Promise.all([
    loadStats(env, name),
    env.DB.prepare(`${query} ORDER BY updated_at DESC LIMIT ?`).bind(name, REVIEWS_SHOWN).all(),
    user && env.DB.prepare(`${query} AND user_id = ?`).bind(name, user.id).first(),
  ]);
  const notice = { saved: 'Your review is saved.', deleted: 'The review is deleted.' }[url.searchParams.get('review')];
  return send(env, user, packagePage({ env, user, pkg, stats: stats(name), reviews, mine, notice }));
}

async function showAccount(env, user) {
  const [index, stats, { results: reviews }] = await Promise.all([
    getIndex(env),
    loadStats(env),
    env.DB.prepare('SELECT package, rating, body, updated_at FROM reviews WHERE user_id = ? ORDER BY updated_at DESC').bind(user.id).all(),
  ]);
  const packages = [...index.values()].filter((pkg) => sameLogin(pkg.author, user.login));
  const titles = new Map([...index.values()].map((pkg) => [pkg.name, pkg.title]));
  return send(env, user, accountPage({ user, packages, stats, reviews, titles }));
}

async function changeReview(request, env, user, name, action) {
  const back = { href: `/packages/${name}#reviews`, label: 'Back to the package' };
  if (!user) throw new PageError(401, 'You are signed out', 'Sign in with GitHub, then try again.', back);
  if (!(await limitWrites(request, env, 'review', user.id))) {
    throw new PageError(429, 'Too many changes', 'You changed reviews too often. Wait a minute, then try again.', back);
  }
  const bytes = await readLimited(request.body, MAX_FORM);
  if (!bytes) throw new PageError(413, 'The review is too long', `A review can have up to ${REVIEW_LENGTH} characters.`, back);
  const form = new URLSearchParams(new TextDecoder().decode(bytes));

  if (action === 'delete') {
    const author = form.get('user') ?? String(user.id);
    if (author !== String(user.id) && !isAdmin(env, user)) {
      throw new PageError(403, 'You cannot delete this review', 'Only its author and the site moderators can.', back);
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM reviews WHERE package = ? AND user_id = ?').bind(name, author),
      updateRating(env, name),
    ]);
    const location = form.get('from') === 'account' ? '/account' : `/packages/${name}?review=deleted`;
    return new Response(null, { status: 303, headers: { location } });
  }

  const pkg = await getPackage(env, name);
  if (!pkg) throw notFound();
  if (sameLogin(pkg.author, user.login)) {
    throw new PageError(403, 'You cannot review your own package', 'Reviews come from other server owners.', back);
  }
  const rating = form.get('rating') ?? '';
  const text = (form.get('text') ?? '').replace(/\r\n?/g, '\n').trim();
  if (!/^[1-5]$/.test(rating)) throw new PageError(400, 'The rating is missing', 'Choose a rating from 1 to 5.', back);
  if ([...text].length > REVIEW_LENGTH) {
    throw new PageError(400, 'The review is too long', `A review can have up to ${REVIEW_LENGTH} characters.`, back);
  }
  await env.DB.batch([env.DB.prepare(
    `INSERT INTO reviews (package, user_id, rating, body, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (package, user_id) DO UPDATE SET rating = excluded.rating, body = excluded.body, updated_at = excluded.updated_at`)
    .bind(name, user.id, Number(rating), text, now()), updateRating(env, name)]);
  return new Response(null, { status: 303, headers: { location: `/packages/${name}?review=saved` } });
}

async function auth(request, env, url, action) {
  if (!authEnabled(env)) throw notFound();
  if (action === 'logout') return signOut(request, env);
  if (!(await limitWrites(request, env, 'auth'))) {
    throw new PageError(429, 'Too many sign-in attempts', 'Wait a minute, then try again.');
  }
  if (action === 'login') return startSignIn(url, env);
  const retry = { href: '/auth/login', label: 'Sign in again' };
  let response;
  try {
    response = await finishSignIn(request, url, env);
  } catch (error) {
    log('sign-in failed', error);
    throw new PageError(502, 'Sign-in did not work', 'GitHub did not confirm your account.', retry);
  }
  if (!response) throw new PageError(400, 'Sign-in expired', 'This sign-in link is too old or belongs to another browser.', retry);
  return response;
}

async function pages(request, env, url, user) {
  const { pathname } = url;
  const post = pathname.match(/^\/packages\/([^/]+)\/review(?:\/(delete))?$/);
  const isAction = Boolean(post) || pathname === '/auth/logout';
  if (isAction !== (request.method === 'POST')) {
    throw new PageError(405, 'This address does not work that way', 'Go back and use the buttons on the page.');
  }
  if (isAction && request.headers.get('origin') !== url.origin) {
    throw new PageError(403, 'Request refused', 'This form was sent from another website.');
  }

  const authAction = pathname.match(/^\/auth\/(login|callback|logout)$/)?.[1];
  if (authAction) return auth(request, env, url, authAction);
  if (post) {
    if (!NAME.test(post[1])) throw notFound();
    return changeReview(request, env, user, post[1], post[2]);
  }
  if (pathname === '/') {
    const [index, stats] = await Promise.all([getIndex(env), loadStats(env)]);
    const query = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
    const tag = (url.searchParams.get('tag') ?? '').slice(0, 100);
    return send(env, user, homePage({ packages: [...index.values()], stats, query, tag }));
  }
  if (pathname === '/account' && authEnabled(env)) {
    return user ? showAccount(env, user) : new Response(null, { status: 303, headers: { location: '/auth/login' } });
  }
  const name = pathname.match(/^\/packages\/([^/]+)$/)?.[1];
  if (name) return showPackage(env, user, name, url);
  const short = pathname.slice(1);
  if (NAME.test(short) && (await getIndex(env)).has(short)) {
    return new Response(null, { status: 302, headers: { location: `/packages/${short}` } });
  }
  throw notFound();
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  // Cloudflare sets this header. It is absent in local development, which uses plain HTTP.
  if (request.headers.get('x-forwarded-proto') === 'http') {
    url.protocol = 'https:';
    return new Response(null, { status: 308, headers: { location: url.href } });
  }
  const [, area, rest] = url.pathname.match(/^\/(repo|api\/v1|logos)\/(.*)$/) ?? [];
  const isTelemetry = area === 'api/v1' && rest === 'telemetry';
  if (area && !isTelemetry && !['GET', 'HEAD'].includes(request.method)) return json({ error: 'Use GET' }, 405);
  try {
    if (area === 'repo') return await repo(request, env, ctx, rest);
    if (area === 'api/v1') return await api(request, env, rest);
    if (area === 'logos' && NAME.test(rest)) return await logo(env, rest);
  } catch (error) {
    if (!(error instanceof RegistryError)) log('request failed', error);
    const unavailable = error instanceof RegistryError;
    return json({ error: unavailable ? 'The registry is unavailable' : 'Internal error' }, unavailable ? 503 : 500);
  }

  let user = null;
  try {
    user = await getUser(request, env);
    return await pages(request, env, url, user);
  } catch (error) {
    if (error instanceof PageError) return send(env, user, error.page, error.status);
    if (error instanceof RegistryError) {
      return send(env, user, messagePage('The catalog is unavailable',
        'GitHub stores the packages and does not answer right now. Try again in a minute.', { href: request.method === 'POST' ? '/' : url.pathname, label: 'Try again' }), 503, { 'retry-after': '60' });
    }
    log('request failed', error);
    return send(env, user, messagePage('Something broke on our side', 'The page could not be built. Try again in a minute.'), 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const response = await route(request, env, ctx);
    const headers = new Headers(HEADERS);
    for (const [name, value] of response.headers) headers.append(name, value);
    if (response.headers.has('content-security-policy')) headers.set('content-security-policy', response.headers.get('content-security-policy'));
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers });
  },
  async scheduled(event, env) {
    await maintain(env);
  },
};
