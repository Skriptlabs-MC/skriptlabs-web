import { log, now, readLimited } from './util.js';

const FRESH_SECONDS = 120;
// For files that the index has no checksum for: logos and changelogs.
const FRESH_SECONDS_EXTRA = 3600;
const RETRY_SECONDS = 30;
// shortcut: D1 rows hold 2 MB, so files stop at 1 MiB (about 2500 packages in index.json). Move them to R2 or KV above that.
const MAX_FILE = 1024 * 1024;
const MAX_LOGO = 256 * 1024;

export const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

export class RegistryError extends Error {}

/** Returns the bytes of a registry file, or null when the registry does not have it. */
async function download(env, path) {
  const response = await fetch(`${env.REGISTRY_URL.replace(/\/+$/, '')}/${path}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`${path}: HTTP ${response.status}`);
  const bytes = await readLimited(response.body, MAX_FILE);
  if (!bytes) throw new Error(`${path}: larger than ${MAX_FILE} bytes`);
  return bytes;
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Fetches `path` and returns the files to store, as [path, bytes or null] pairs. */
async function refresh(env, path) {
  if (!path.startsWith('index.json')) return [[path, await download(env, path)]];
  // The index and its signature only verify as a pair, so they are always replaced together.
  const [index, signature] = await Promise.all([download(env, 'index.json'), download(env, 'index.json.sig')]);
  if (!index || !isObject(JSON.parse(new TextDecoder().decode(index)))) throw new Error('index.json: missing or invalid');
  return [['index.json', index], ['index.json.sig', signature]];
}

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

/** The site must keep answering when D1 refuses writes, for example after the daily limit of the free plan. */
async function tryWrite(statements, env) {
  try {
    await env.DB.batch(statements);
  } catch (error) {
    log('registry copy not saved', error);
  }
}

/**
 * Returns the bytes of a registry file, or null when the registry does not have it.
 * Serves the last good copy when the registry does not answer. When the index has a checksum for the file, only bytes
 * with that checksum are served: GitHub can answer with an old file for minutes after a change.
 */
export async function getFile(env, path, checksum) {
  const saved = await env.DB.prepare('SELECT body, checked_at FROM registry_files WHERE path = ?').bind(path).first();
  const savedBytes = () => (saved.body === null ? null : Uint8Array.fromBase64(saved.body));
  if (checksum) {
    if (saved?.body && await sha256(savedBytes()) === checksum) return savedBytes();
  } else {
    const fresh = /\/(?:logo\.png|CHANGELOG\.md)$/.test(path) ? FRESH_SECONDS_EXTRA : FRESH_SECONDS;
    if (saved && saved.checked_at > now() - fresh) return savedBytes();
  }

  let files;
  try {
    files = await refresh(env, path);
    if (checksum && (!files[0][1] || await sha256(files[0][1]) !== checksum)) throw new Error(`${path}: does not match the index`);
  } catch (error) {
    log('registry refresh failed', error);
    if (!saved || checksum) throw new RegistryError(path);
    await tryWrite([env.DB.prepare('UPDATE registry_files SET checked_at = ? WHERE path = ?')
      .bind(now() - FRESH_SECONDS + RETRY_SECONDS, path)], env);
    return savedBytes();
  }

  const upsert = env.DB.prepare(
    `INSERT INTO registry_files (path, body, checked_at) VALUES (?, ?, ?)
     ON CONFLICT (path) DO UPDATE SET body = excluded.body, checked_at = excluded.checked_at`);
  const statements = files.map(([file, bytes]) => upsert.bind(file, bytes && bytes.toBase64(), now()));
  if (files[0][0] === 'index.json') {
    // A new index lists new checksums, so the package files must be fetched again.
    statements.unshift(env.DB.prepare(
      `UPDATE registry_files SET checked_at = 0 WHERE path LIKE 'packages/%'
       AND NOT EXISTS (SELECT 1 FROM registry_files WHERE path = 'index.json' AND body = ?)`).bind(files[0][1].toBase64()));
  }
  await tryWrite(statements, env);
  return files.find(([file]) => file === path)[1];
}

const string = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max).toWellFormed() : '');
const strings = (value) => (Array.isArray(value) ? [...new Set(value.map((item) => string(item, 100)).filter(Boolean))].slice(0, 50) : []);

/** Returns the catalog as a Map from package name to entry. Registry content is untrusted, so every field is checked. */
export async function getIndex(env) {
  const index = JSON.parse(new TextDecoder().decode(await getFile(env, 'index.json')));
  return new Map(Object.entries(index)
    .filter(([name, entry]) => NAME.test(name) && isObject(entry))
    .map(([name, entry]) => [name, {
      name,
      title: string(entry.name) || name,
      version: string(entry.version, 50),
      short: string(entry.short, 300),
      tags: strings(entry.tags),
      author: string(entry.author, 100),
      sha256: isObject(entry.sha256) ? entry.sha256 : {},
    }]));
}

/** Returns everything that the package page shows, or null when the index does not list the package. */
export async function getPackage(env, name) {
  const entry = (await getIndex(env)).get(name);
  if (!entry) return null;
  const [manifest, script, changelog] = await Promise.all(
    ['package.json', 'main.sk', 'CHANGELOG.md'].map((file) => getFile(env, `packages/${name}/${file}`, entry.sha256[file])));
  let data = {};
  try {
    const parsed = JSON.parse(new TextDecoder().decode(manifest ?? new Uint8Array()));
    if (isObject(parsed)) data = parsed;
  } catch (error) {
    log(`invalid package.json: ${name}`, error);
  }
  const security = isObject(data.security) ? data.security : {};
  return {
    ...entry,
    author: string(data.author, 100) || entry.author,
    description: string(data.description, 5000) || entry.short,
    skript: string(data.skript, 50),
    minServer: string(data.minServer, 50),
    license: string(data.license, 50),
    depends: strings(data.depends),
    conflicts: strings(data.conflicts),
    plugins: Object.entries(isObject(data.pluginDepends) ? data.pluginDepends : {})
      .slice(0, 50).map(([plugin, version]) => [string(plugin, 100), string(version, 50)]),
    scan: {
      status: string(security.status, 50),
      risk: Number.isFinite(security.risk) ? security.risk : null,
      date: string(security.lastScan, 10),
    },
    script: script && new TextDecoder().decode(script),
    versions: parseChangelog(changelog ? new TextDecoder().decode(changelog) : ''),
  };
}

/** Parses "## 1.2.0 - 2026-12-25" headings and "- text" bullets. Other lines are ignored. */
export function parseChangelog(text) {
  const versions = [];
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^##\s+(\S+)(?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*$/);
    const bullet = line.match(/^[-*]\s+(\S.*)$/);
    if (heading) versions.push({ version: heading[1], date: heading[2] ?? '', changes: [] });
    else if (bullet) versions.at(-1)?.changes.push(bullet[1].trim());
  }
  return versions;
}

/** Returns the logo.png of a listed package, or null when there is none or it is not a real PNG. */
export async function getLogo(env, name) {
  const bytes = await getFile(env, `packages/${name}/logo.png`);
  const isPng = bytes && bytes.length <= MAX_LOGO && bytes.subarray(0, 8).toHex() === '89504e470d0a1a0a'
    && new TextDecoder().decode(bytes.subarray(12, 16)) === 'IHDR';
  return isPng ? bytes : null;
}
