# Cloudflare deployment

draw.io (`src/main/webapp`) served as Workers static assets, optionally behind
Cloudflare Access, with diagrams in D1.

`wrangler.jsonc` is generic on purpose: it deploys as-is on any account, with no
personal identifiers, no hostname and no resource IDs. Instance-specific values
live outside the repository:

| Value | Where it lives | Why not in the repo |
|---|---|---|
| `TEAM_DOMAIN`, `POLICY_AUD` | Worker secrets (`wrangler secret put`) | per-instance identity |
| D1 database id | nowhere, provisioned on first deploy | not needed any more |
| hostname, `workers_dev: false` | `wrangler.local.jsonc` (git-ignored) | your domain |

Wrangler does not interpolate environment variables into a config file; only
Wrangler v1 did that. Values are literal, passed as CLI flags (`--var`, `vars`
only), or supplied at runtime as secrets. That is why the split is by file.

## Files

| Path | Purpose |
|---|---|
| `wrangler.jsonc` | committed, generic: assets, D1 binding without an id, `workers_dev: true` |
| `wrangler.local.jsonc` | git-ignored: this deployment's hostname and `workers_dev: false` |
| `cloudflare/make-local-config.mjs` | builds `wrangler.local.jsonc` from `wrangler.jsonc` + `DEPLOY_HOSTNAME` + `D1_DATABASE_ID` |
| `.github/workflows/deploy.yml` | deploys on a `v*` tag or manual dispatch |
| `cloudflare/worker.js` | serves `ASSETS`, adds CSP to HTML, `/api/diagrams` over D1 |
| `cloudflare/migrations/0001_init.sql` | `diagrams` table |
| `src/main/webapp/js/PreConfig.js` | deployment URL, cloud integrations off, service worker off |

Only `/`, `/index.html` and `/api/*` invoke the Worker (`assets.run_worker_first`);
every other request is served by the asset layer, which is free and unmetered.
On the free plan a path listed in `run_worker_first` returns 429 once the daily
Worker quota is exhausted instead of falling back to assets, so the list stays
at three patterns.

## Deploy (own instance)

```bash
npx wrangler@4 login

DEPLOY_HOSTNAME=draw.example.com node cloudflare/make-local-config.mjs
npx wrangler@4 deploy -c wrangler.local.jsonc --dry-run   # validates, uploads nothing
npx wrangler@4 deploy -c wrangler.local.jsonc             # provisions the D1 database

# get the id that provisioning created, then regenerate so later deploys reuse it
npx wrangler@4 d1 list
DEPLOY_HOSTNAME=draw.example.com D1_DATABASE_ID=<uuid> node cloudflare/make-local-config.mjs
npx wrangler@4 d1 migrations apply DB --remote -c wrangler.local.jsonc

npx wrangler@4 secret put TEAM_DOMAIN -c wrangler.local.jsonc
npx wrangler@4 secret put POLICY_AUD  -c wrangler.local.jsonc
```

Secrets can only be written to an existing Worker, hence the deploy before
`secret put`. Until both are present `/api/*` answers 401. The Worker fails
closed by design.

## Deploy (GitHub Actions)

`.github/workflows/deploy.yml` runs when a `v*` tag is pushed, and on manual
dispatch. A normal push to `dev` deploys nothing, so the live site only changes
when you bring in an upstream release:

```bash
git fetch --depth 1 upstream dev && git merge --ff-only upstream/dev
git tag -a v32.9.0 -m "32.9.0" && git push origin v32.9.0
```

The workflow rejects a tag that does not match the `VERSION` file, then checks
`cloudflare/worker.js` syntax, generates `wrangler.local.jsonc` from repository
secrets, deploys, and applies pending D1 migrations. The migrations table records
what already ran, so that step is idempotent.

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | token with *Workers Scripts:Edit*, *D1:Edit*, *Workers Routes:Edit* |
| `CLOUDFLARE_ACCOUNT_ID` | account id |
| `DEPLOY_HOSTNAME` | `draw.example.com` |
| `D1_DATABASE_ID` | the database uuid |

They are repository secrets, so no deployment value ever lands in the tree, and
nothing is echoed into the workflow log. Two further guards keep the values out
of the (public) log itself:

1. `::add-mask::` runs before anything else, so the hostname and database id are
   redacted wherever they appear, including output that Wrangler prints.
2. `WRANGLER_LOG=warn` suppresses the info-level lines that echo routes and
   database ids. Wrangler sanitises API tokens, emails and account ids on its own.

The generator also prints only *whether* the route and database were
configured, never their values.

Actions are disabled by default on a fork. Enable them in the Actions tab. The
inherited `stale.yml` and `war.yml` workflows stay dormant (`war.yml` only fires
on `v*` tags).

## Access

Create the Access application after the custom domain exists.

```bash
cf zero-trust access applications create --body '{
  "name": "drawio",
  "type": "self_hosted",
  "destinations": [{ "type": "public", "uri": "draw.example.com" }],
  "policies": [{ "id": "<POLICY_ID>", "precedence": 1 }],
  "session_duration": "720h"
}'
```

Policy: `allow`, include the emails that may use it, session duration `720h`.
Copy the app `aud` into `npx wrangler@4 secret put POLICY_AUD`. The Worker
validates `Cf-Access-Jwt-Assertion` against
`https://<TEAM_DOMAIN>/cdn-cgi/access/certs` (RS256, issuer, audience, expiry)
and rejects everything else.

Then swap One-time PIN for Google:

```bash
printf '%s' '{"name":"Google","type":"google","config":{"client_id":"<ID>","client_secret":"<SECRET>","pkce_enabled":true}}' > /tmp/google-idp.json
chmod 600 /tmp/google-idp.json
cf zero-trust identity-providers create --body "$(cat /tmp/google-idp.json)"
rm /tmp/google-idp.json
```

Google Cloud Console OAuth client: JavaScript origin
`https://<TEAM_DOMAIN>`, redirect URI
`https://<TEAM_DOMAIN>/cdn-cgi/access/callback`. Then set
`allowed_idps: ["<idp id>"]` and `auto_redirect_to_identity: true` on the
application, and raise the global session duration:

```bash
cf zero-trust organization edit --session-duration 720h
```

## Tables and limits

`diagrams(id, owner_email, title, xml, version, updated_at)` with
`diagrams_owner(owner_email, updated_at)` for listing. Saves are capped at 1.5 MB
by the Worker because D1's row limit is 2 MB. The upsert is guarded on owner and
version, so a stale save or another user's write returns 409 instead of
overwriting.

## Verification

```bash
curl -sI https://draw.example.com | grep -i content-security-policy   # CSP present
curl -s  https://draw.example.com/api/diagrams                        # 302 to Access, not JSON
curl -sI https://drawio.<subdomain>.workers.dev | head -1              # 000/404: workers.dev disabled
```

Then in a browser: draw, export PNG and SVG, and `Extras -> Animation...` for
the flow-animation GIF (all client-side, no server involved).

## Limits

- No real-time collaboration (upstream draw.io requirement, unrelated to hosting).
- `/proxy`, `/embed2.js`, OAuth storage integrations and server-side PDF export
  are Java servlets and are not part of this deployment.
- Free plan: 3,324 asset files against 20,000, largest asset 21 MiB against 25 MiB.
- Updating draw.io: `git fetch --depth 1 upstream dev && git merge --ff-only upstream/dev`,
  then redeploy. Keep local changes in `PreConfig.js` and `cloudflare/`.
