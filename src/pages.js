import { html } from './util.js';
import { authEnabled, isAdmin, sameLogin } from './auth.js';

const GITHUB = 'https://github.com/Skriptlabs-MC';
export const REVIEW_LENGTH = 1000;

const count = (number, noun) => `${number.toLocaleString('en')} ${noun}${number === 1 ? '' : 's'}`;

function date(value) {
  const day = new Date(value);
  return Number.isNaN(day.getTime()) ? '' : html`<time datetime="${day.toISOString().slice(0, 10)}">${
    day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}</time>`;
}

const orNewer = (range) => range.replace(/^>=\s*(.+)$/, '$1 or newer');

const logo = (name, size) => html`<img class="slot" src="/logos/${name}" alt="" width="${size}" height="${size}">`;

const tagLinks = (tags) => html`<ul class="tags">${tags.map((tag) =>
  html`<li><a href="/?tag=${encodeURIComponent(tag)}">${tag}</a></li>`)}</ul>`;

const rating = ({ rating: average, reviews }) =>
  (reviews ? `${average.toFixed(1)} of 5 from ${count(reviews, 'review')}` : 'No ratings yet');

// The values that the registry's CI writes. Any other value is shown as it is.
const SCANS = new Map([['static-scan', 'Checked by automatic rules'], ['llm-reviewed', 'Checked by automatic rules and an AI review']]);

/** The page shell. `band` is the content of the colored header band below the navigation. */
export function layout({ env, user, title, description, band, body }) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
${description && html`<meta name="description" content="${description}">`}
<link rel="preload" href="/fonts/pixelify-sans.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/style.css">
<link rel="icon" type="image/svg+xml" href="/logos/skpm">
<script src="/app.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="band">
<nav class="wrap" aria-label="Site">
<a class="wordmark" href="/">SkriptLabs</a>
${authEnabled(env) && (user
    ? html`<a href="/account">${user.login}</a>
<form method="post" action="/auth/logout"><button class="link">Sign out</button></form>`
    : html`<a href="/auth/login">Sign in with GitHub</a>`)}
</nav>
${band && html`<div class="wrap">${band}</div>`}
</header>
<main id="main" class="wrap" tabindex="-1">
${body}
</main>
<footer class="wrap">
<ul>
<li><a href="${GITHUB}/skpm">SKPM plugin</a></li>
<li><a href="${GITHUB}/skpm-skripts/blob/main/CONTRIBUTING.md">Publish your script</a></li>
<li><a href="${GITHUB}/skriptlabs-web">Website source code</a></li>
</ul>
<p>Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.</p>
</footer>
</body>
</html>`;
}

export function homePage({ packages, stats, query, tag }) {
  const tags = [...new Set(packages.flatMap((pkg) => pkg.tags))].sort();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = packages
    .filter((pkg) => !tag || pkg.tags.includes(tag))
    .filter((pkg) => {
      const text = [pkg.name, pkg.title, pkg.short, pkg.author, ...pkg.tags].join(' ').toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => stats(b.name).downloads - stats(a.name).downloads || a.title.localeCompare(b.title));
  const filtered = Boolean(query || tag);
  const summary = `${count(found.length, 'package')}${tag ? ` tagged ${tag}` : ''}${query ? ` matching “${query}”` : ''}`;

  return {
    title: filtered ? `${summary} | SkriptLabs` : 'SkriptLabs: Skript packages for Minecraft servers',
    description: 'Search Skript packages for your Minecraft server and install them with the SKPM plugin.',
    band: html`<h1>Skript packages for your Minecraft server</h1>
<p class="lead">Pick a script and type <code>/skpm install</code> with its name. Your server needs the <a href="${GITHUB}/skpm">SKPM plugin</a>.</p>
<form class="search" role="search" action="/">
<div><label for="q">Search packages</label><input id="q" name="q" type="search" value="${query}" maxlength="100"></div>
<div><label for="tag">Tag</label><select id="tag" name="tag"><option value="">Any tag</option>${tags.map((option) =>
      html`<option${option === tag && html` selected`}>${option}</option>`)}</select></div>
<button class="button">Search</button>
</form>`,
    body: html`<div class="results"><h2>${summary}</h2>${filtered && html`<a href="/">Show all packages</a>`}</div>
${found.length
      ? html`<ul class="packages">${found.map((pkg) => {
        const own = stats(pkg.name);
        return html`<li>
${logo(pkg.name, 64)}
<div>
<h3><a href="/packages/${pkg.name}">${pkg.title}</a></h3>
<p>${pkg.short}</p>
${tagLinks(pkg.tags)}
</div>
<ul class="numbers"><li>${count(own.downloads, 'download')}</li><li>${count(own.servers, 'active server')}</li><li>${rating(own)}</li></ul>
</li>`;
      })}</ul>`
      : html`<p class="empty">${filtered
        ? 'No package fits this search. Try fewer words or another tag.'
        : html`The registry has no packages yet. <a href="${GITHUB}/skpm-skripts/blob/main/CONTRIBUTING.md">Publish the first one</a>.`}</p>`}`,
  };
}

/** Marks comments, strings and variables of a Skript file. */
function highlight(script) {
  const parts = [];
  let last = 0;
  for (const match of script.matchAll(/(^[ \t]*#.*$)|("(?:[^"\n]|"")*")|(\{[^{}\n]*\})/gm)) {
    const kind = match[1] ? 'comment' : match[2] ? 'string' : 'variable';
    parts.push(script.slice(last, match.index), html`<span class="${kind}">${match[0]}</span>`);
    last = match.index + match[0].length;
  }
  return [...parts, script.slice(last)];
}

function requirements(pkg) {
  const links = (names) => html`<ul>${names.map((name) => html`<li><a href="/packages/${encodeURIComponent(name)}">${name}</a></li>`)}</ul>`;
  const rows = [
    ['Skript', orNewer(pkg.skript)],
    ['Minecraft', pkg.minServer && `${pkg.minServer} or newer`],
    ['Plugins', pkg.plugins.length ? html`<ul>${pkg.plugins.map(([name, version]) => html`<li>${name} ${orNewer(version)}</li>`)}</ul>` : 'None'],
    ['Other packages', pkg.depends.length ? links(pkg.depends) : 'None'],
    ['Conflicts with', pkg.conflicts.length > 0 && links(pkg.conflicts)],
  ];
  return html`<section><h2>Requirements</h2><dl class="facts">${rows.map(([term, value]) =>
    value && html`<div><dt>${term}</dt><dd>${value}</dd></div>`)}</dl></section>`;
}

function reviewForm({ env, user, pkg, mine }) {
  if (!authEnabled(env)) return '';
  if (!user) return html`<p><a class="button stone" href="/auth/login?from=${pkg.name}">Sign in with GitHub to review</a></p>`;
  if (sameLogin(pkg.author, user.login)) return html`<p>You are the author of this package, so you cannot review it.</p>`;
  return html`<form class="review-form" method="post" action="/packages/${pkg.name}/review">
<h3>${mine ? 'Edit your review' : 'Write a review'}</h3>
<fieldset><legend>Rating, 5 is best</legend>${[1, 2, 3, 4, 5].map((value) =>
    html`<label><input type="radio" name="rating" value="${value}" required${mine?.rating === value && html` checked`}>${value}</label>`)}</fieldset>
<label for="text">Review (optional, up to ${REVIEW_LENGTH} characters)</label>
<textarea id="text" name="text" rows="4" maxlength="${REVIEW_LENGTH}">
${mine?.body}</textarea>
<button class="button">Save review</button>
</form>`;
}

function review({ item, user, admin, pkg }) {
  const own = item.user_id === user?.id;
  return html`<li>
<h3>${item.login}</h3>
<p class="meta">Rated ${item.rating} of 5 on ${date(item.updated_at * 1000)}</p>
${item.body && html`<p class="text">${item.body}</p>`}
${(own || admin) && html`<details><summary>Delete ${own ? 'your' : 'this'} review</summary>
<form method="post" action="/packages/${pkg.name}/review/delete"><input type="hidden" name="user" value="${item.user_id}"><button class="button stone">Delete for good</button></form></details>`}
</li>`;
}

export function packagePage({ env, user, pkg, stats, reviews, mine, notice }) {
  const versions = pkg.versions.some(({ version }) => version === pkg.version)
    ? pkg.versions : [{ version: pkg.version, date: '', changes: [] }, ...pkg.versions];
  const command = `/skpm install ${pkg.name}`;
  const { scan } = pkg;
  const admin = Boolean(user) && isAdmin(env, user);

  return {
    title: `${pkg.title} | SkriptLabs`,
    description: pkg.short,
    band: html`<div class="title">${logo(pkg.name, 96)}<div>
<h1>${pkg.title}</h1>
<p class="lead">Version ${pkg.version}${pkg.author && html` by <a href="/?q=${encodeURIComponent(pkg.author)}">${pkg.author}</a>`}</p>
</div></div>
<div class="install"><code>${command}</code><button class="button" type="button" data-copy="${command}" hidden>Copy command</button>${pkg.script !== null
      && html`<a class="button stone" href="/repo/packages/${pkg.name}/main.sk" download="${pkg.name}.sk">Download script</a>`}</div>`,
    body: html`<div class="package">
<div>
${notice && html`<p class="notice" role="status">${notice}</p>`}
<p class="description">${pkg.description}</p>
${tagLinks(pkg.tags)}
</div>
<aside aria-label="Package facts">
<dl class="facts">
<div><dt>Downloads</dt><dd>${stats.downloads.toLocaleString('en')}</dd></div>
<div><dt>Active servers</dt><dd>${stats.servers.toLocaleString('en')}<small>in the last 30 days, from servers that share statistics</small></dd></div>
<div><dt>Rating</dt><dd><a href="#reviews">${rating(stats)}</a></dd></div>
<div><dt>Security scan</dt><dd>${scan.status
      ? html`${SCANS.get(scan.status) ?? scan.status}<small>${scan.risk !== null && `Risk ${scan.risk} of 100, lower is safer. `}${date(scan.date) && html`Scanned on ${date(scan.date)}.`}</small>`
      : 'Not scanned yet'}</dd></div>
${pkg.license && html`<div><dt>License</dt><dd>${pkg.license}</dd></div>`}
</dl>
</aside>
<div>
${requirements(pkg)}
<section><h2 id="source">Script source</h2>
${pkg.script === null
      ? html`<p>The registry has no script file for this package.</p>`
      : html`<pre tabindex="0" role="region" aria-labelledby="source"><code>${highlight(pkg.script)}</code></pre>`}</section>
<section><h2>Versions</h2><ol class="versions">${versions.map(({ version, date: day, changes }) => html`<li>
<h3>${version}${version === pkg.version && ' (current)'}</h3>${day && html`<p class="meta">${date(day)}</p>`}
${changes.length ? html`<ul>${changes.map((change) => html`<li>${change}</li>`)}</ul>` : html`<p>The author wrote no change notes for this version.</p>`}</li>`)}</ol></section>
<section><h2 id="reviews">Reviews</h2>
${reviews.length ? html`<ul class="reviews">${reviews.map((item) => review({ item, user, admin, pkg }))}</ul>` : html`<p>Nobody has reviewed this package yet.</p>`}
${stats.reviews > reviews.length && html`<p>Showing the newest ${reviews.length} of ${stats.reviews} reviews.</p>`}
${reviewForm({ env, user, pkg, mine })}</section>
</div>
</div>`,
  };
}

export function accountPage({ user, packages, stats, reviews, titles }) {
  return {
    title: 'Your account | SkriptLabs',
    band: html`<h1>${user.login}</h1><p class="lead">Signed in with GitHub. This site stores your GitHub name and user ID, and your reviews.</p>`,
    body: html`<section><h2>Your packages</h2>
${packages.length ? html`<div class="scroll" tabindex="0" role="region" aria-label="Your packages"><table>
<thead><tr><th scope="col">Package</th><th scope="col">Version</th><th scope="col">Downloads</th><th scope="col">Active servers</th><th scope="col">Rating</th></tr></thead>
<tbody>${packages.map((pkg) => html`<tr><th scope="row"><a href="/packages/${pkg.name}">${pkg.title}</a></th><td>${pkg.version}</td>
<td>${stats(pkg.name).downloads.toLocaleString('en')}</td><td>${stats(pkg.name).servers.toLocaleString('en')}</td><td>${rating(stats(pkg.name))}</td></tr>`)}</tbody>
</table></div>`
      : html`<p>No package names “${user.login}” as its author. <a href="${GITHUB}/skpm-skripts/blob/main/CONTRIBUTING.md">Read how to publish a script</a>.</p>`}</section>
<section><h2>Your reviews</h2>
${reviews.length ? html`<ul class="reviews">${reviews.map((item) => html`<li>
<h3><a href="/packages/${item.package}#reviews">${titles.get(item.package) ?? item.package}</a></h3>
<p class="meta">Rated ${item.rating} of 5 on ${date(item.updated_at * 1000)}</p>
${item.body && html`<p class="text">${item.body}</p>`}
<details><summary>Delete your review</summary>
<form method="post" action="/packages/${item.package}/review/delete"><input type="hidden" name="from" value="account"><button class="button stone">Delete for good</button></form></details></li>`)}</ul>`
      : html`<p>You have not reviewed a package yet. <a href="/">Choose one from the catalog</a>.</p>`}</section>`,
  };
}

export const messagePage = (title, text, link = { href: '/', label: 'Show all packages' }) => ({
  title: `${title} | SkriptLabs`,
  band: html`<h1>${title}</h1>`,
  body: html`<p class="empty">${text}</p><p><a href="${link.href}">${link.label}</a></p>`,
});
