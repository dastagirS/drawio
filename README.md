# draw.io

## This fork deploys draw.io on Cloudflare Workers

This repository wraps the unmodified draw.io editor and runs it on Cloudflare
Workers, with diagrams stored in Cloudflare D1. It is not affiliated with,
endorsed by, or sponsored by draw.io Ltd or draw.io AG.

The Worker serves the editor from Cloudflare's static asset layer and answers
`/api/diagrams` with JSON. Cloudflare Access sits in front of the hostname and
supplies the user identity.

- The asset layer serves the editor, 3,324 files. Requests for `/`, `/index.html`
  and `/api/*` run the Worker code. The asset layer answers every other request,
  and Cloudflare does not meter or bill those.
- The Worker reads `Cf-Access-Jwt-Assertion` and checks the RS256 signature,
  issuer, audience and expiry. A request without a valid token gets 401.
- Diagrams live in D1 in a `diagrams` table with the columns `id`, `owner_email`,
  `title`, `xml`, `version` and `updated_at`. Queries filter rows by the Access
  email, so each person sees only their own documents.
- A save carries the version it started from. The upsert increments `version` and
  returns 409 when the stored version differs, so a stale save cannot overwrite a
  newer one. D1 allows a row up to 2 MB. The Worker rejects saves above 1.5 MB.
- The API is `GET /api/diagrams` for the list, `GET /api/diagrams/:id` for one
  document, and `PUT /api/diagrams/:id` to create or update.
- The only public paths are the MCP ones: `/mcp`, `/oauth/token`,
  `/oauth/register`, `/oauth/revoke` and four `/.well-known/oauth-*` documents.
  Every other path, assets included, requires the Access login. Each public path
  is rate limited per IP: 90 requests a minute in total, and within that, 2
  registrations, 6 token calls, 30 MCP calls and 10 discovery reads.
- `POST /mcp` exposes the same workspace to an agent over MCP. Authentication is
  OAuth with PKCE, and the authorization step goes through Access, so only the
  identities your Access policy allows can obtain a token. There is no shared
  secret to rotate. Tools cover list, get, create, update and delete.

### Deploy your own

```bash
npx wrangler@4 login
DEPLOY_HOSTNAME=draw.example.com node cloudflare/make-local-config.mjs
npx wrangler@4 deploy -c wrangler.local.jsonc      # provisions the D1 database
npx wrangler@4 d1 migrations apply DB --remote -c wrangler.local.jsonc
npx wrangler@4 secret put TEAM_DOMAIN -c wrangler.local.jsonc
npx wrangler@4 secret put POLICY_AUD  -c wrangler.local.jsonc
```

`wrangler.jsonc` holds no hostname, account id or resource id, so this repository
deploys on any Cloudflare account. Put the hostname and the database id in
`wrangler.local.jsonc`, which git ignores, and the identity values in Worker
secrets. Put Cloudflare Access in front of the hostname. Without Access the
editor and the API are public. `cloudflare/README.md` covers the Access setup and
the GitHub Actions pipeline, which deploys on a `v*` tag rather than on every push.

### Agent access over MCP

The Worker serves `POST /mcp`, so an agent creates and edits the same diagrams the
editor shows. It needs no secret, binding or variable of its own. What it does need
is one more Access application, because an MCP client cannot complete a Google
login while calling the endpoint:

- Keep `/oauth/authorize` on the human application, so the browser login and your
  policy are what authorize the agent.
- Add a second self-hosted application for `/mcp`, `/oauth/token`,
  `/oauth/register`, `/oauth/revoke` and the four `/.well-known/oauth-*` paths,
  with a single bypass policy, so the Worker can authenticate those paths itself
  using its own tokens.

`cloudflare/README.md` has the exact destinations and the policy command. Once the
application exists, any MCP client with OAuth support connects with just the URL:

```json
{
  "mcpServers": {
    "drawio": { "url": "https://draw.example.com/mcp" }
  }
}
```

The first connection opens the Access login. After that the agent holds an access
token for an hour and a refresh token for thirty days, both stored as hashes in D1
and revocable. Registration accepts only loopback redirect URIs, so a token can
only reach a process running on the same machine as the browser.

### Workspace storage

`File > Save to workspace` writes the current diagram to D1 through
`PUT /api/diagrams/:id` and reports the stored version. `File > Open from
workspace` lists the diagrams owned by your Access email and loads the one you
pick. The UI lives in `js/d1-workspace.js` and is installed by `js/PostConfig.js`
after the editor exists, so it ships with the deployment and needs no per-user
plugin setup.

Limits of this first version: it stores the current page, not every page of a
multi-page file, and a rename opens a new document because the id is fixed when
the document is created.

### What this deployment does not do

- Real-time collaboration, which upstream draw.io does not include in this
  repository.
- Server-side PDF and PNG export, `/proxy`, `/embed2.js`, and the Drive, OneDrive
  and GitLab sign-in. Those are Java servlets in `src/main/server/java`. Export
  runs in the browser, and a flow animation exports to animated GIF or MP4 in the
  browser.
- Store diagram bytes anywhere other than where you put them: D1 through the API,
  a browser draft for unsaved work, or a file you download. A redeploy deletes
  nothing.

The fork tracks an upstream release. To upgrade, add the upstream remote once
with `git remote add upstream https://github.com/jgraph/drawio.git`, then run
`git fetch --depth 1 upstream dev` and `git merge --ff-only upstream/dev`.

## About

draw.io is a configurable diagramming and whiteboarding application, jointly owned and developed by draw.io Ltd (previously named JGraph) and draw.io AG. We also run a production deployment at https://app.diagrams.net.

## License

The source code in this repository is licensed under the [Apache License 2.0](LICENSE).

The icon sets, stencil libraries, and diagram templates are provided under the following terms:

> The icon sets and stencil libraries included in this software, and any derivatives thereof (including conversions to other formats, traced reproductions, substantially similar visual representations, or AI-generated images created using these icons as reference or training input), may not be used as software assets in, distributed for use with, or incorporated into Atlassian products or products distributed through the Atlassian marketplace or plugin ecosystem, without explicit written permission.
>
> This restriction does not apply to end-user diagram output (such as exported images or documents) created using this software.

Some icons are originally defined by third-party copyright holders; we have verified that all original licenses permit use in this project. Additional third-party JavaScript libraries are included, all with licenses compatible with Apache 2.0 (no GPL or AGPL).

We make no copyright claim on diagrams you create with this software.

## Contributions

We do not accept pull requests. The project is developed entirely by the core team.

## Scope

draw.io is a diagramming and whiteboarding application. It is not an SVG editor. SVG export is intended for embedding in web pages, not for editing in other tools.

Note that draw.io does not support real-time collaborative editing in this version, currently.

For issues or questions about the editor in any draw.io product, the issue tracker and discussions here are a good starting point.

## Running

This repository is a test version of draw.io, for evaluating draw.io and trying it out. A paid production version is available for production deployments.

Options for running the test version:

- Fork this repository and [publish to GitHub Pages](https://help.github.com/categories/github-pages-basics/) for an [editor](https://jgraph.github.io/drawio/src/main/webapp/index.html) without integrations
- Use the [Docker image](https://github.com/jgraph/docker-drawio)
- Use the packaged .war files on the [releases page](https://github.com/jgraph/draw.io/releases)

For the desktop app, download [draw.io Desktop](https://get.diagrams.net).

## Supported Browsers

Chrome 123+, Firefox 120+, Safari 17.5+, Opera 109+, Edge 123+, WebView Android 137+, Safari iOS 18.5+.

## Trademark

draw.io is a registered EU trademark (#018062448).

Do not use the draw.io name or logo in ways that suggest affiliation with, endorsement by, or sponsorship by draw.io. Do not use draw.io logos for your own business, product, project, domain, or social media presence. Do not modify the draw.io logos. Use of draw.io trademarks requires prior written permission.