import { DAY, clientKey, now, readLimited } from './util.js';
import { NAME, getIndex } from './registry.js';

const SERVER_DAYS = 30;
const MAX_TELEMETRY = 16 * 1024;
const NO_STATS = { downloads: 0, servers: 0, rating: null, reviews: 0 };

/** Returns a function that gives the stats of a package. Pass `name` to load that one package only. */
export async function loadStats(env, name) {
  const query = `SELECT package, downloads, servers, rating, reviews FROM stats ${name ? 'WHERE package = ?' : ''}`;
  const { results } = await env.DB.prepare(query).bind(...(name ? [name] : [])).all();
  const stats = new Map(results.map(({ package: key, ...values }) => [key, values]));
  return (key) => stats.get(key) ?? NO_STATS;
}

export async function countDownload(request, env, name) {
  if (!(await env.DOWNLOAD_LIMIT.limit({ key: `${clientKey(request)} ${name}` })).success) return;
  await env.DB.prepare(
    'INSERT INTO stats (package, downloads) VALUES (?, 1) ON CONFLICT (package) DO UPDATE SET downloads = downloads + 1').bind(name).run();
}

/** The statement that brings the rating of a package up to date. It belongs in the same batch as the review change. */
export const updateRating = (env, name) => env.DB.prepare(
  `INSERT INTO stats (package, rating, reviews) SELECT ?1, ROUND(AVG(rating), 1), COUNT(*) FROM reviews WHERE package = ?1
   ON CONFLICT (package) DO UPDATE SET rating = excluded.rating, reviews = excluded.reviews`).bind(name);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION = /^[\w.+() :-]{1,64}$/;
const isVersion = (value) => typeof value === 'string' && VERSION.test(value);

/** Stores one telemetry report and returns the HTTP status for it. */
export async function saveTelemetry(request, env) {
  const bytes = await readLimited(request.body, MAX_TELEMETRY);
  if (!bytes) return 413;
  let report;
  try {
    report = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return 400;
  }
  const { id, skpm, skript, server, packages } = report ?? {};
  const valid = typeof id === 'string' && UUID.test(id) && [skpm, skript, server].every(isVersion)
    && typeof packages === 'object' && packages !== null && !Array.isArray(packages)
    && Object.entries(packages).every(([name, version]) => NAME.test(name) && isVersion(version));
  if (!valid) return 400;

  const index = await getIndex(env);
  const known = Object.fromEntries(Object.entries(packages).filter(([name]) => index.has(name)));
  await env.DB.prepare(
    `INSERT INTO servers (id, skpm, skript, server, packages, seen_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET skpm = excluded.skpm, skript = excluded.skript, server = excluded.server,
       packages = excluded.packages, seen_at = excluded.seen_at`)
    .bind(id.toLowerCase(), skpm, skript, server, JSON.stringify(known), now()).run();
  return 204;
}

/** Hourly: removes what has expired and counts the active servers of each package. */
export const maintain = (env) => env.DB.batch([
  env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now()),
  env.DB.prepare(`DELETE FROM users WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE user_id = id)
    AND NOT EXISTS (SELECT 1 FROM reviews WHERE user_id = id)`),
  env.DB.prepare('DELETE FROM servers WHERE seen_at <= ?').bind(now() - SERVER_DAYS * DAY),
  env.DB.prepare(`UPDATE stats SET servers = 0
    WHERE servers > 0 AND package NOT IN (SELECT key FROM servers, json_each(servers.packages))`),
  env.DB.prepare(`INSERT INTO stats (package, servers)
    SELECT key, COUNT(*) FROM servers, json_each(servers.packages) WHERE true GROUP BY key
    ON CONFLICT (package) DO UPDATE SET servers = excluded.servers WHERE servers <> excluded.servers`),
]);
