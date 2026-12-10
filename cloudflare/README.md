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
Keep the destination on the whole host. `/oauth/authorize` is served from it, so
that page is the only place a browser is asked to prove who it is; the MCP paths
below get their own application with a bypass policy.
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

## MCP endpoint

`POST /mcp` on the same Worker speaks JSON-RPC 2.0 and exposes the workspace to
an agent. Authentication is OAuth 2.1 with PKCE, and the authorization step runs
through Cloudflare Access, so the only identities that can obtain a token are the
ones your Access policy already allows.

Nothing extra is needed in the Worker: no secret, no binding, no variable. The
MCP endpoint ships with the deployment and is inert until an agent signs in.

Access needs a second application for the paths that MCP clients cannot reach
with a browser cookie. It uses a bypass policy, because the Worker authenticates
these paths itself:

- `/mcp`
- `/oauth/token`
- `/oauth/register`
- `/oauth/revoke`
- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server`
- `/.well-known/oauth-authorization-server/mcp`

`/oauth/authorize` stays on the human application, so the browser must pass the
Google login and the policy check before a code is ever issued. Deploy the Worker
first so these routes exist, then create the application below.

The same application can be built in the dashboard: Access, Applications, Add an
application, Self-hosted, then add each path above as a public hostname destination
with one bypass policy.

```bash
cf zero-trust access policies create --name "drawio mcp bypass" \
  --decision bypass --include '[{"everyone":{}}]'

cf zero-trust access applications create --body '{
  "name": "drawio mcp",
  "type": "self_hosted",
  "destinations": [
    { "type": "public", "uri": "draw.example.com/mcp" },
    { "type": "public", "uri": "draw.example.com/oauth/token" },
    { "type": "public", "uri": "draw.example.com/oauth/register" },
    { "type": "public", "uri": "draw.example.com/oauth/revoke" },
    { "type": "public", "uri": "draw.example.com/.well-known/oauth-protected-resource" },
    { "type": "public", "uri": "draw.example.com/.well-known/oauth-protected-resource/mcp" },
    { "type": "public", "uri": "draw.example.com/.well-known/oauth-authorization-server" },
    { "type": "public", "uri": "draw.example.com/.well-known/oauth-authorization-server/mcp" }
  ],
  "policies": [{ "id": "<POLICY_ID>", "precedence": 1 }],
  "session_duration": "24h"
}'
```

The flow, as a client sees it:

1. `POST /mcp` without a token returns 401 with a `WWW-Authenticate` header that
   points at `/.well-known/oauth-protected-resource/mcp`.
2. The client reads the authorization server metadata and registers itself at
   `POST /oauth/register`, which returns a client id. Only loopback redirect URIs
   are accepted, so a token can only be delivered to a process on the same machine
   as the browser. Registration is capped at 200 clients and stale entries are
   pruned after 30 days.
3. It opens `/oauth/authorize` in a browser. Access requires the Google login, the
   Worker reads the email from the Access JWT, and redirects back with a five
   minute, single use code bound to the PKCE challenge.
4. It exchanges the code at `POST /oauth/token` for an access token that lives one
   hour and a refresh token that lives thirty days. Refresh rotates both.
5. `/mcp` resolves the bearer token to the email that authorized it, which becomes
   the owner of every diagram the agent writes.

`POST /oauth/revoke` deletes an access token or a refresh token on request; clients
send each one separately.

Tokens and codes are stored as SHA-256 hashes in the `oauth_*` tables, so a
database dump cannot be replayed, and no shared secret exists to rotate. There is
no static token: a client that cannot pass Access cannot obtain one.

Tools: `list_diagrams`, `get_diagram`, `create_diagram`, `update_diagram`,
`delete_diagram`. `update_diagram` requires the version from `get_diagram` and
returns an error when it is stale.

Client configuration with OAuth support:

```json
{
  "mcpServers": {
    "drawio": { "url": "https://draw.example.com/mcp" }
  }
}
```

The endpoint answers `initialize`, `tools/list`, `tools/call`, `ping` and the
initialized notification, and accepts a JSON-RPC batch. It has no session state,
so it does not set `Mcp-Session-Id` and does not need a Durable Object.

## Exposure

The Worker answers on one hostname, the custom domain. `workers_dev` and
`preview_urls` are off, and the generator sets both to `false` again on every
deploy, so there is no second hostname to find.

On the custom domain, Access protects everything except the eight MCP paths listed
above. Every other request, including every static asset, returns 302 to the
Access login. Check the surface from outside:

```bash
for path in / /index.html /js/app.min.js /api/diagrams /mcp; do
  printf '%-20s %s\n' "$path" "$(curl -s -o /dev/null -w '%{http_code}' https://draw.example.com$path)"
done
# / /index.html /js/app.min.js /api/diagrams -> 302, /mcp -> 401
```

## Rate limits

The public paths are rate limited per client IP through the Workers Rate Limiting
binding, so a flood consumes a counter in the Cloudflare location that served it
instead of a D1 query:

| Bucket | Paths | Limit |
|---|---|---|
| `PUBLIC_LIMITER` | every public path, added together | 90 per minute |
| `REGISTER_LIMITER` | `/oauth/register` | 2 per minute |
| `TOKEN_LIMITER` | `/oauth/token`, `/oauth/revoke` | 6 per minute |
| `MCP_LIMITER` | `/mcp` | 30 per minute |
| `DISCOVERY_LIMITER` | `/.well-known/*` | 10 per minute |

Two layers enforce those numbers. Every request first counts against an in-isolate
window, which is exact for sequential traffic, then against the binding, which
counts across isolates in the Cloudflare location that served it. The binding on
its own is not enough: its counters propagate in the background, so a script that
sends requests one after another can outrun them. The Worker therefore keeps the
same numbers in `cloudflare/worker.js` and in `wrangler.jsonc`; change both.

A request must pass the umbrella bucket and its own bucket, so one IP gets at most
90 public requests a minute however it spreads them, and at most 2 registrations,
6 token calls, 30 MCP calls or 10 discovery reads. Signing in needs one
registration, one authorize redirect and one token call, so a legitimate client
uses a small fraction of its allowance.

Over the limit the Worker returns 429 with `retry-after: 60` and `cache-control:
no-store`. The counters are per Cloudflare location and approximate by design,
which is enough to stop scripted abuse. They are not a billing quota.

`/api/*` carries no limit of its own because every request there needs a valid
Access JWT, so the caller is already an identity you allowed. A signed-in user who
scripts the API quickly is bounded by D1 quotas rather than by this limiter.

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

curl -s  https://draw.example.com/.well-known/oauth-authorization-server   # 200 metadata
curl -s  https://draw.example.com/.well-known/oauth-protected-resource/mcp # 200 metadata
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://draw.example.com/mcp \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'  # 401
curl -s -o /dev/null -w '%{http_code}\n' "https://draw.example.com/oauth/authorize?client_id=x&response_type=code"  # 302 to Access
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
