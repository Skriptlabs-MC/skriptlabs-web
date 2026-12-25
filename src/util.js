export const DAY = 86400;
export const now = () => Math.floor(Date.now() / 1000);

class Html {
  constructor(text) { this.text = text; }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function render(value) {
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/** Template tag that escapes every value, except the results of other `html` templates. */
export const html = (strings, ...values) =>
  new Html(strings.reduce((out, string, i) => out + render(values[i - 1]) + string));

/**
 * The visitor's address as a rate limit key. One IPv6 customer controls at least a /64 network, so only that part
 * counts. Otherwise a single visitor would have endless keys.
 */
export function clientKey(request) {
  const ip = request.headers.get('cf-connecting-ip') ?? '';
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':');
}

/** Reads a body into bytes, or returns null when it is longer than `max`. */
export async function readLimited(body, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

export const log = (message, error) =>
  console.error(JSON.stringify({ message, error: error instanceof Error ? error.message : String(error) }));
