# skriptlabs-web

The website of SkriptLabs: the catalog of [Skript packages](https://github.com/Skriptlabs-MC/skpm-skripts) and the API
that the [SKPM plugin](https://github.com/Skriptlabs-MC/skpm) can use. It is one Cloudflare Worker with a D1 database.
The pages are plain HTML from the server, and the catalog works without JavaScript.

## API

| Address | Answer |
| --- | --- |
| `GET /repo/index.json`, `/repo/index.json.sig`, `/repo/packages/<name>/{main.sk,package.json,CHANGELOG.md}` | The unchanged bytes of the registry file. A `GET` of `main.sk` counts one download, at most 3 per minute for each network address and package. |
| `GET /api/v1/packages` | `{"<name>": {"downloads": 0, "servers": 0, "rating": null, "reviews": 0}}` for every package |
| `GET /api/v1/packages/<name>` | The same object for one package, or a 404 |
| `POST /api/v1/telemetry` | 204. The body is `{"id": "<random UUID v4>", "skpm": "1.0.0", "skript": "2.9.5", "server": "1.20.4", "packages": {"homesystem": "1.0.0"}}`, up to 16 KiB. |
| `GET /logos/<name>` | The `logo.png` of the package (up to 256 KiB), or a drawn monogram |

To count the downloads of a Minecraft server, set `repo-url` in the plugin to `https://sk.efenow.xyz/repo`.

The index is cached in D1 for two minutes, logos and changelogs for an hour. Scripts and `package.json` files stay cached
as long as their checksum matches the index. When GitHub does not answer, the site serves the last good copy.
`servers` is the number of servers that sent telemetry with the package in the last 30 days, counted every hour.

## What the site stores

- For a signed-in visitor: the GitHub login and user ID, the reviews, and a hash of the session token for 30 days.
  Without a review, the login and ID are deleted once the session ends.
- For telemetry: the fields of the request body and the time of the last report. An hourly job deletes reports after 30 days.
- No IP addresses. The rate limits use them in memory, and request logs and traces are turned off in `wrangler.jsonc`.

## Local development

You need Node.js 22 or newer.

```sh
npm ci
npm test
npm run dev
```

`npm run dev` serves the site at <http://localhost:8787> with a local database. It reads the public registry on GitHub.
To use a local copy of the registry, serve its folder and pass the address:

```sh
npx http-server ../skpm-skripts -p 9000
npm run dev -- --var REGISTRY_URL:http://127.0.0.1:9000
```

To try the sign-in, create a separate GitHub OAuth app with the callback URL `http://localhost:8787/auth/callback`
and put its values into a file named `.dev.vars`, which Git ignores:

```sh
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
```

## Deploy

The site runs at `https://sk.efenow.xyz`. Every push to `main` runs the tests and then deploys, including new files in
`migrations/`. This needs two things once:

1. **Cloudflare token.** In the Cloudflare dashboard, open **My Profile**, **API Tokens**, and create a custom token with
   the account permissions **Workers Scripts: Edit** and **D1: Edit** and, for the zone `efenow.xyz`, **Workers Routes: Edit**.
   Save it in this repository as the Actions secret `CLOUDFLARE_API_TOKEN`.
2. **GitHub sign-in.** Without this step the site works, and it hides the sign-in and the review form.
   1. On GitHub, open the settings of the organization, then **Developer settings**, **OAuth Apps**, **New OAuth app**.
   2. Set the homepage URL to `https://sk.efenow.xyz` and the authorization callback URL to `https://sk.efenow.xyz/auth/callback`.
   3. After the first deployment, open the Worker `skriptlabs-web` in the Cloudflare dashboard, then **Settings**,
      **Variables and Secrets**, and add the secrets `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

To deploy by hand, run `npx wrangler login` and `npm run deploy`.

`ADMIN_IDS` in `wrangler.jsonc` holds the numeric GitHub user IDs, separated by commas, that may delete any review.
`https://api.github.com/users/<login>` shows the ID.

To deploy to another Cloudflare account, change `account_id` and `routes`, create a database with
`npx wrangler d1 create skriptlabs-web`, and set its `database_id`. The `namespace_id` values under `ratelimits` must not
be in use by another Worker of that account.

To move the site to another host, change `routes` in `wrangler.jsonc` and the callback URL of the OAuth app.

## License

The code is licensed under the [GNU AGPL 3.0](LICENSE). The fonts in `public/fonts` are licensed under the
[SIL Open Font License 1.1](public/fonts/OFL.txt).
