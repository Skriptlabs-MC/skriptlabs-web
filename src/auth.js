import { DAY, now } from './util.js';
import { NAME } from './registry.js';

const SESSION_DAYS = 30;
const SESSION = '__Host-session';
const STATE = '__Host-oauth';

export const authEnabled = (env) => Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);

export const sameLogin = (a, b) => Boolean(a) && a.toLowerCase() === b.toLowerCase();

export const isAdmin = (env, user) => (env.ADMIN_IDS ?? '').split(',').some((id) => id.trim() === String(user.id));

const cookie = (name, value, seconds) => `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;

function readCookie(request, name) {
  const pairs = (request.headers.get('cookie') ?? '').split(/;\s*/);
  return pairs.find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
}

const randomToken = () => crypto.getRandomValues(new Uint8Array(32)).toHex();

const hashToken = async (token) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toHex();

/** Returns the signed-in user as {id, login}, or null. */
export async function getUser(request, env) {
  const token = readCookie(request, SESSION);
  if (!authEnabled(env) || !token) return null;
  return env.DB.prepare('SELECT id, login FROM sessions JOIN users ON id = user_id WHERE token_hash = ? AND expires_at > ?')
    .bind(await hashToken(token), now()).first();
}

const redirect = (location, cookies) => {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const value of cookies) headers.append('set-cookie', value);
  return new Response(null, { status: 303, headers });
};

const callbackUrl = (url) => `${url.origin}/auth/callback`;

/** Sends the visitor to GitHub. No scope is requested, because only the public profile is needed. */
export function startSignIn(url, env) {
  const state = randomToken();
  const from = url.searchParams.get('from') ?? '';
  const github = new URL('https://github.com/login/oauth/authorize');
  github.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, redirect_uri: callbackUrl(url), state });
  return redirect(github.href, [cookie(STATE, `${state}.${NAME.test(from) ? from : ''}`, 600)]);
}

async function fetchGithubUser(url, env) {
  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json' },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code: url.searchParams.get('code'),
      redirect_uri: callbackUrl(url),
    }),
    signal: AbortSignal.timeout(8000),
  });
  const { access_token: token } = await tokenResponse.json();
  if (!token) throw new Error('GitHub did not return an access token');
  const userResponse = await fetch('https://api.github.com/user', {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'user-agent': 'skriptlabs-web' },
    signal: AbortSignal.timeout(8000),
  });
  const { id, login } = await userResponse.json();
  if (!userResponse.ok || !Number.isSafeInteger(id) || typeof login !== 'string') throw new Error('GitHub did not return a user');
  return { id, login };
}

/** Finishes the sign-in. Returns null when the state does not match the one in the visitor's cookie. */
export async function finishSignIn(request, url, env) {
  const [state, from] = readCookie(request, STATE).split('.');
  if (!state || state !== url.searchParams.get('state')) return null;
  const clearState = cookie(STATE, '', 0);
  // The visitor pressed "Cancel" on GitHub.
  if (!url.searchParams.get('code')) return redirect('/', [clearState]);

  const { id, login } = await fetchGithubUser(url, env);
  const token = randomToken();
  await env.DB.batch([
    // GitHub logins can be taken over after a rename. The previous holder must not keep the rights of this login.
    env.DB.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE login = ? AND id <> ?)').bind(login, id),
    env.DB.prepare('INSERT INTO users (id, login) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET login = excluded.login').bind(id, login),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .bind(await hashToken(token), id, now() + SESSION_DAYS * DAY),
  ]);
  return redirect(from ? `/packages/${from}#reviews` : '/account', [clearState, cookie(SESSION, token, SESSION_DAYS * DAY)]);
}

export async function signOut(request, env) {
  await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hashToken(readCookie(request, SESSION))).run();
  return redirect('/', [cookie(SESSION, '', 0)]);
}
