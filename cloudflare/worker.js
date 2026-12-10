const JWKS_TTL_MS = 60 * 60 * 1000;
const MIN_JWKS_REFRESH_MS = 10 * 1000;
const MAX_XML_BYTES = 1_500_000;
const MAX_TITLE_LENGTH = 200;
const LIST_LIMIT = 200;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_NAME = 'drawio-workspace';
const SERVER_VERSION = '1.0.0';
const SCOPE = 'workspace';
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const TOKEN_BYTES = 32;
const MAX_TOKEN_BODY_BYTES = 8 * 1024;
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 500;
const MAX_CLIENT_NAME_LENGTH = 120;
const MAX_OAUTH_PARAM_LENGTH = 500;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];
const RATE_LIMIT_WINDOW_SECONDS = 60;
const PUBLIC_RATE_LIMITER = 'PUBLIC_LIMITER';
const PUBLIC_RATE_LIMIT = 90;
const RATE_LIMIT_BUCKETS = [
  { path: '/mcp', name: 'MCP_LIMITER', limit: 30 },
  { path: '/oauth/token', name: 'TOKEN_LIMITER', limit: 6 },
  { path: '/oauth/revoke', name: 'TOKEN_LIMITER', limit: 6 },
  { path: '/oauth/register', name: 'REGISTER_LIMITER', limit: 2 },
  { prefix: '/.well-known/', name: 'DISCOVERY_LIMITER', limit: 10 },
];
const MAX_LOCAL_COUNTERS = 512;
const localCounters = new Map();
const MAX_CLIENTS = 200;
const CLIENT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

class AuthError extends Error {}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src * data: blob:",
  "media-src * data: blob:",
  "font-src * data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const TOOLS = [
  {
    name: 'list_diagrams',
    description: 'List the diagrams in the workspace with their id, title and version.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_diagram',
    description: 'Return one diagram, including its draw.io XML and its current version.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Diagram uuid' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_diagram',
    description: 'Create a diagram from draw.io XML (an mxfile or mxGraphModel document) and return its new id.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        xml: { type: 'string' },
      },
      required: ['title', 'xml'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_diagram',
    description:
      'Replace the XML of an existing diagram. Send the version returned by get_diagram, or the write is rejected with 409.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        xml: { type: 'string' },
        version: { type: 'integer' },
        title: { type: 'string' },
      },
      required: ['id', 'xml', 'version'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_diagram',
    description: 'Delete a diagram by id.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

let jwksCache = { fetchedAt: 0, keys: new Map() };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const limited = await enforceRateLimit(request, env, url.pathname);

    if (limited !== null) {
      return limited;
    }

    if (url.pathname === '/mcp') {
      return handleMcp(request, env, url);
    }

    if (url.pathname.startsWith('/.well-known/')) {
      return handleDiscovery(request, url);
    }

    if (url.pathname === '/oauth/authorize') {
      return handleAuthorize(request, env, url);
    }

    if (url.pathname === '/oauth/token') {
      return handleToken(request, env);
    }

    if (url.pathname === '/oauth/register') {
      return handleRegister(request, env);
    }

    if (url.pathname === '/oauth/revoke') {
      return handleRevoke(request, env);
    }

    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env, url);
    }

    const assetResponse = await env.ASSETS.fetch(request);

    if (!isHtml(assetResponse)) {
      return assetResponse;
    }

    const response = new Response(assetResponse.body, assetResponse);
    response.headers.set('content-security-policy', CONTENT_SECURITY_POLICY);
    response.headers.set('x-content-type-options', 'nosniff');
    response.headers.set('referrer-policy', 'same-origin');

    return response;
  },
};

async function enforceRateLimit(request, env, pathname) {
  const bucket = RATE_LIMIT_BUCKETS.find((entry) =>
    entry.path === undefined ? pathname.startsWith(entry.prefix) : pathname === entry.path,
  );

  if (bucket === undefined) {
    return null;
  }

  const ip = clientIp(request);

  if (
    localLimitExceeded(PUBLIC_RATE_LIMITER, ip, PUBLIC_RATE_LIMIT) ||
    localLimitExceeded(bucket.name, ip, bucket.limit)
  ) {
    return tooManyRequests();
  }

  for (const name of [PUBLIC_RATE_LIMITER, bucket.name]) {
    const limiter = env[name];

    if (limiter === undefined || typeof limiter.limit !== 'function') {
      continue;
    }

    const { success } = await limiter.limit({ key: `${name}:${ip}` });

    if (!success) {
      return tooManyRequests();
    }
  }

  return null;
}

function localLimitExceeded(name, ip, limit) {
  const key = `${name}:${ip}`;
  const now = Date.now();
  const entry = localCounters.get(key);

  if (entry === undefined || now - entry.windowStart >= RATE_LIMIT_WINDOW_SECONDS * 1000) {
    localCounters.set(key, { windowStart: now, count: 1 });
    pruneLocalCounters(now);

    return false;
  }

  entry.count += 1;

  return entry.count > limit;
}

function pruneLocalCounters(now) {
  if (localCounters.size <= MAX_LOCAL_COUNTERS) {
    return;
  }

  for (const [key, entry] of localCounters) {
    if (now - entry.windowStart >= RATE_LIMIT_WINDOW_SECONDS * 1000) {
      localCounters.delete(key);
    }
  }
}

function tooManyRequests() {
  return Response.json(
    { error: 'rate limited' },
    {
      status: 429,
      headers: {
        'retry-after': String(RATE_LIMIT_WINDOW_SECONDS),
        'cache-control': 'no-store',
      },
    },
  );
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') ?? 'unknown';
}

function isHtml(response) {
  return (response.headers.get('content-type') ?? '').startsWith('text/html');
}

function handleDiscovery(request, url) {
  if (request.method !== 'GET') {
    return methodNotAllowed('GET');
  }

  const origin = url.origin;

  switch (url.pathname) {
    case '/.well-known/oauth-protected-resource':
    case '/.well-known/oauth-protected-resource/mcp':
      return Response.json({
        resource: `${origin}/mcp`,
        resource_name: SERVER_NAME,
        authorization_servers: [origin],
        scopes_supported: [SCOPE],
        bearer_methods_supported: ['header'],
      });

    case '/.well-known/oauth-authorization-server':
    case '/.well-known/oauth-authorization-server/mcp':
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: AUTH_METHODS,
        scopes_supported: [SCOPE],
      });

    default:
      return jsonError('not found', 404);
  }
}

async function handleRegister(request, env) {
  if (request.method !== 'POST') {
    return methodNotAllowed('POST');
  }

  const params = await readOAuthParams(request);

  if (params === null) {
    return jsonError('body must be JSON', 400);
  }

  const redirectUris = params.redirect_uris;

  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    return jsonError(`redirect_uris must be an array of 1-${MAX_REDIRECT_URIS} absolute URIs`, 400);
  }

  for (const redirectUri of redirectUris) {
    if (!isAcceptableRedirectUri(redirectUri)) {
      return jsonError(`redirect_uri must be an http loopback URI: ${redirectUri}`, 400);
    }
  }

  const authMethod = typeof params.token_endpoint_auth_method === 'string' ? params.token_endpoint_auth_method : 'none';

  if (!AUTH_METHODS.includes(authMethod)) {
    return jsonError('unsupported token_endpoint_auth_method', 400);
  }

  const clientName =
    typeof params.client_name === 'string' && params.client_name.length > 0
      ? params.client_name.slice(0, MAX_CLIENT_NAME_LENGTH)
      : null;

  const clientId = randomHex();
  const clientSecret = authMethod === 'none' ? null : randomHex();
  const now = Date.now();
  const capacity = await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_clients WHERE created_at < ?1').bind(now - CLIENT_MAX_AGE_MS),
    env.DB.prepare('SELECT COUNT(*) AS total FROM oauth_clients'),
  ]);

  if (capacity[1].results[0].total >= MAX_CLIENTS) {
    return jsonError('client registration is full', 429);
  }

  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, client_secret_hash, redirect_uris, client_name, token_endpoint_auth_method, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  )
    .bind(
      clientId,
      clientSecret === null ? null : await sha256Hex(clientSecret),
      JSON.stringify(redirectUris),
      clientName,
      authMethod,
      now,
    )
    .run();

  return Response.json(
    {
      client_id: clientId,
      client_secret: clientSecret,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: SCOPE,
    },
    { status: 201 },
  );
}

async function handleAuthorize(request, env, url) {
  if (request.method !== 'GET') {
    return methodNotAllowed('GET');
  }

  const params = url.searchParams;
  const clientId = params.get('client_id');

  if (clientId === null || clientId.length === 0 || clientId.length > MAX_OAUTH_PARAM_LENGTH) {
    return jsonError('missing client_id', 400);
  }

  const client = await env.DB.prepare(
    'SELECT client_id, redirect_uris, token_endpoint_auth_method FROM oauth_clients WHERE client_id = ?1',
  )
    .bind(clientId)
    .first();

  if (client === null) {
    return jsonError('unknown client', 400);
  }

  const redirectUri = params.get('redirect_uri');

  if (redirectUri === null || !redirectUriMatches(client.redirect_uris, redirectUri)) {
    return jsonError('invalid redirect_uri', 400);
  }

  const state = params.get('state');
  const responseType = params.get('response_type');

  if (responseType !== 'code') {
    return redirectWithError(redirectUri, 'unsupported_response_type', state);
  }

  const codeChallenge = params.get('code_challenge');
  const codeChallengeMethod = params.get('code_challenge_method') ?? 'plain';

  if (codeChallenge === null || codeChallenge.length > MAX_OAUTH_PARAM_LENGTH || codeChallengeMethod !== 'S256') {
    return redirectWithError(redirectUri, 'invalid_request', state);
  }

  let email;

  try {
    email = await verifyAccessJwt(request, env);
  } catch (error) {
    if (error instanceof AuthError) {
      return jsonError(`access denied: ${error.message}`, 401);
    }

    console.error('access verification unavailable', error);
    return jsonError('identity verification unavailable', 500);
  }

  const code = randomHex();
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?1').bind(now),
    env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, email, redirect_uri, code_challenge, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
    ).bind(await sha256Hex(code), clientId, email, redirectUri, codeChallenge, now + AUTH_CODE_TTL_MS),
  ]);

  const location = new URL(redirectUri);
  location.searchParams.set('code', code);

  if (state !== null) {
    location.searchParams.set('state', state);
  }

  return new Response(null, { status: 302, headers: { location: location.toString() } });
}

async function handleRevoke(request, env) {
  if (request.method !== 'POST') {
    return methodNotAllowed('POST');
  }

  const params = await readOAuthParams(request);

  if (params === null) {
    return jsonError('body must be form encoded or JSON', 400);
  }

  const client = await authenticateClient(request, env, params);

  if (client === null) {
    return jsonError('invalid client', 401);
  }

  const token = params.token;

  if (typeof token === 'string' && token.length > 0 && token.length <= MAX_OAUTH_PARAM_LENGTH) {
    await env.DB.prepare('DELETE FROM oauth_tokens WHERE token_hash = ?1 AND client_id = ?2')
      .bind(await sha256Hex(token), client.client_id)
      .run();
  }

  return new Response(null, { status: 200 });
}

async function handleToken(request, env) {
  if (request.method !== 'POST') {
    return methodNotAllowed('POST');
  }

  const params = await readOAuthParams(request);

  if (params === null) {
    return jsonError('body must be form encoded or JSON', 400);
  }

  const client = await authenticateClient(request, env, params);

  if (client === null) {
    return jsonError('invalid client', 401);
  }

  switch (params.grant_type) {
    case 'authorization_code':
      return await exchangeCode(params, env, client);

    case 'refresh_token':
      return await exchangeRefreshToken(params, env, client);

    default:
      return jsonError('unsupported grant_type', 400);
  }
}

async function exchangeCode(params, env, client) {
  const code = params.code;

  if (typeof code !== 'string' || code.length === 0 || code.length > MAX_OAUTH_PARAM_LENGTH) {
    return jsonError('invalid code', 400);
  }

  const row = await env.DB.prepare(
    'DELETE FROM oauth_codes WHERE code_hash = ?1 RETURNING client_id, email, redirect_uri, code_challenge, expires_at',
  )
    .bind(await sha256Hex(code))
    .first();

  if (row === null || row.expires_at < Date.now() || row.client_id !== client.client_id) {
    return jsonError('invalid code', 400);
  }

  const redirectUri = params.redirect_uri;

  if (typeof redirectUri === 'string' && redirectUri !== row.redirect_uri) {
    return jsonError('redirect_uri mismatch', 400);
  }

  const verifier = params.code_verifier;

  if (typeof verifier !== 'string' || verifier.length === 0 || verifier.length > MAX_OAUTH_PARAM_LENGTH) {
    return jsonError('missing code_verifier', 400);
  }

  if ((await sha256Base64Url(verifier)) !== row.code_challenge) {
    return jsonError('code_verifier mismatch', 400);
  }

  return await issueTokens(env, row.client_id, row.email);
}

async function exchangeRefreshToken(params, env, client) {
  const presented = params.refresh_token;

  if (typeof presented !== 'string' || presented.length === 0 || presented.length > MAX_OAUTH_PARAM_LENGTH) {
    return jsonError('invalid refresh_token', 400);
  }

  const row = await env.DB.prepare(
    "DELETE FROM oauth_tokens WHERE token_hash = ?1 AND kind = 'refresh' RETURNING client_id, email, expires_at",
  )
    .bind(await sha256Hex(presented))
    .first();

  if (row === null || row.expires_at < Date.now() || row.client_id !== client.client_id) {
    return jsonError('invalid refresh_token', 400);
  }

  return await issueTokens(env, row.client_id, row.email);
}

async function issueTokens(env, clientId, email) {
  const now = Date.now();
  const accessToken = randomHex();
  const refreshToken = randomHex();
  const insertToken = env.DB.prepare(
    `INSERT INTO oauth_tokens (token_hash, kind, client_id, email, created_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
  );

  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?1').bind(now),
    insertToken.bind(await sha256Hex(accessToken), 'access', clientId, email, now, now + ACCESS_TOKEN_TTL_MS),
    insertToken.bind(await sha256Hex(refreshToken), 'refresh', clientId, email, now, now + REFRESH_TOKEN_TTL_MS),
  ]);

  return Response.json(
    {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: SCOPE,
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

async function authenticateClient(request, env, params) {
  const basic = basicCredentials(request);
  const clientId = basic === null ? params.client_id : basic.clientId;

  if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > MAX_OAUTH_PARAM_LENGTH) {
    return null;
  }

  const client = await env.DB.prepare(
    'SELECT client_id, client_secret_hash FROM oauth_clients WHERE client_id = ?1',
  )
    .bind(clientId)
    .first();

  if (client === null || client.client_secret_hash === null) {
    return client;
  }

  const presented = basic === null ? params.client_secret : basic.clientSecret;

  if (typeof presented !== 'string' || presented.length === 0) {
    return null;
  }

  return (await sha256Hex(presented)) === client.client_secret_hash ? client : null;
}

function basicCredentials(request) {
  const header = request.headers.get('authorization') ?? '';

  if (!header.startsWith('Basic ')) {
    return null;
  }

  let decoded;

  try {
    decoded = atob(header.slice('Basic '.length));
  } catch {
    return null;
  }

  const separator = decoded.indexOf(':');

  if (separator === -1) {
    return null;
  }

  return { clientId: decoded.slice(0, separator), clientSecret: decoded.slice(separator + 1) };
}

async function readOAuthParams(request) {
  const body = await request.text();

  if (body.length > MAX_TOKEN_BODY_BYTES) {
    return null;
  }

  if ((request.headers.get('content-type') ?? '').includes('json')) {
    try {
      const parsed = JSON.parse(body);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  return Object.fromEntries(new URLSearchParams(body));
}

function isAcceptableRedirectUri(uri) {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > MAX_REDIRECT_URI_LENGTH) {
    return false;
  }

  let parsed;

  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  return parsed.protocol === 'http:' && LOOPBACK_HOSTS.includes(parsed.hostname);
}

function redirectUriMatches(registeredUris, requested) {
  const registered = JSON.parse(registeredUris);

  if (registered.includes(requested)) {
    return true;
  }

  if (!isAcceptableRedirectUri(requested)) {
    return false;
  }

  const requestedUrl = new URL(requested);

  if (requestedUrl.protocol !== 'http:' || !LOOPBACK_HOSTS.includes(requestedUrl.hostname)) {
    return false;
  }

  return registered.some((candidate) => {
    if (!isAcceptableRedirectUri(candidate)) {
      return false;
    }

    const candidateUrl = new URL(candidate);

    return (
      candidateUrl.protocol === 'http:' &&
      candidateUrl.hostname === requestedUrl.hostname &&
      candidateUrl.pathname === requestedUrl.pathname
    );
  });
}

function redirectWithError(redirectUri, code, state) {
  const location = new URL(redirectUri);
  location.searchParams.set('error', code);

  if (state !== null) {
    location.searchParams.set('state', state);
  }

  return new Response(null, { status: 302, headers: { location: location.toString() } });
}

async function handleMcp(request, env, url) {
  const email = await authenticateAgent(request, env);

  if (email === null) {
    return unauthorized(url.origin);
  }

  if (request.method !== 'POST') {
    return methodNotAllowed('POST');
  }

  const body = await request.text();

  if (body.length > MAX_XML_BYTES) {
    return rpcError(null, -32600, 'request too large', 413);
  }

  let message;

  try {
    message = JSON.parse(body);
  } catch {
    return rpcError(null, -32700, 'parse error', 400);
  }

  if (Array.isArray(message)) {
    const responses = [];

    for (const entry of message) {
      const response = await handleMcpMessage(entry, env, email);

      if (response !== null) {
        responses.push(response);
      }
    }

    return responses.length === 0 ? new Response(null, { status: 202 }) : Response.json(responses);
  }

  const response = await handleMcpMessage(message, env, email);

  return response === null ? new Response(null, { status: 202 }) : Response.json(response);
}

async function authenticateAgent(request, env) {
  const header = request.headers.get('authorization') ?? '';
  const prefix = 'Bearer ';

  if (!header.startsWith(prefix)) {
    return null;
  }

  const token = header.slice(prefix.length);

  if (token.length !== TOKEN_BYTES * 2) {
    return null;
  }

  const row = await env.DB.prepare(
    "SELECT email FROM oauth_tokens WHERE token_hash = ?1 AND kind = 'access' AND expires_at > ?2",
  )
    .bind(await sha256Hex(token), Date.now())
    .first();

  return row === null ? null : row.email;
}

function unauthorized(origin) {
  const metadata = `${origin}/.well-known/oauth-protected-resource/mcp`;

  return Response.json(
    { error: 'unauthorized' },
    {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${metadata}", scope="${SCOPE}"`,
      },
    },
  );
}

async function handleMcpMessage(message, env, email) {
  if (message == null || typeof message !== 'object' || typeof message.method !== 'string') {
    return rpcError(message?.id ?? null, -32600, 'invalid request');
  }

  const id = message.id ?? null;
  const isNotification = message.id === undefined;

  try {
    switch (message.method) {
      case 'initialize':
        return rpcResult(id, initializeResult(message.params));

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;

      case 'ping':
        return rpcResult(id, {});

      case 'tools/list':
        return rpcResult(id, { tools: TOOLS });

      case 'tools/call':
        return rpcResult(id, await callTool(message.params, env, email));

      default:
        return isNotification ? null : rpcError(id, -32601, `unknown method: ${message.method}`);
    }
  } catch (error) {
    console.error('mcp request failed', error);
    return isNotification ? null : rpcError(id, -32603, 'internal error');
  }
}

function initializeResult(params) {
  const requested = params?.protocolVersion;
  const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];

  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  };
}

async function callTool(params, env, email) {
  const name = params?.name;
  const args = params?.arguments ?? {};

  switch (name) {
    case 'list_diagrams':
      return await toolListDiagrams(env, email);

    case 'get_diagram':
      return await toolGetDiagram(env, email, args.id);

    case 'create_diagram':
      return await toolCreateDiagram(env, email, args.title, args.xml);

    case 'update_diagram':
      return await toolUpdateDiagram(env, email, args.id, args.title, args.xml, args.version);

    case 'delete_diagram':
      return await toolDeleteDiagram(env, email, args.id);

    default:
      return toolError(`unknown tool: ${name}`);
  }
}

async function toolListDiagrams(env, email) {
  const { results } = await env.DB.prepare(
    `SELECT id, title, version, updated_at FROM diagrams WHERE owner_email = ?1 ORDER BY updated_at DESC LIMIT ${LIST_LIMIT}`,
  )
    .bind(email)
    .all();

  return toolText(JSON.stringify({ diagrams: results }));
}

async function toolGetDiagram(env, email, id) {
  if (!ID_PATTERN.test(String(id))) {
    return toolError('invalid id');
  }

  const row = await env.DB.prepare(
    'SELECT id, title, xml, version, updated_at FROM diagrams WHERE id = ?1 AND owner_email = ?2',
  )
    .bind(id, email)
    .first();

  return row === null ? toolError('diagram not found') : toolText(JSON.stringify(row));
}

async function toolCreateDiagram(env, email, title, xml) {
  if (typeof title !== 'string' || title.trim().length === 0 || title.length > MAX_TITLE_LENGTH) {
    return toolError(`title must be 1-${MAX_TITLE_LENGTH} characters`);
  }

  const validationError = validateXml(xml);

  if (validationError !== null) {
    return toolError(validationError);
  }

  const id = crypto.randomUUID();
  const row = await upsertDiagram(env, email, id, title.trim(), xml, 0);

  return row === null ? toolError('create failed') : toolText(JSON.stringify(row));
}

async function toolUpdateDiagram(env, email, id, title, xml, version) {
  if (!ID_PATTERN.test(String(id))) {
    return toolError('invalid id');
  }

  if (!Number.isInteger(version)) {
    return toolError('version must be an integer');
  }

  const validationError = validateXml(xml);

  if (validationError !== null) {
    return toolError(validationError);
  }

  const existing = await env.DB.prepare('SELECT title FROM diagrams WHERE id = ?1 AND owner_email = ?2')
    .bind(id, email)
    .first();

  if (existing === null) {
    return toolError('diagram not found');
  }

  const nextTitle = typeof title === 'string' && title.trim().length > 0 ? title.trim() : existing.title;

  if (nextTitle.length > MAX_TITLE_LENGTH) {
    return toolError(`title must be at most ${MAX_TITLE_LENGTH} characters`);
  }

  const row = await upsertDiagram(env, email, id, nextTitle, xml, version);

  return row === null
    ? toolError('version conflict: call get_diagram and retry with the current version')
    : toolText(JSON.stringify(row));
}

async function toolDeleteDiagram(env, email, id) {
  if (!ID_PATTERN.test(String(id))) {
    return toolError('invalid id');
  }

  const result = await env.DB.prepare('DELETE FROM diagrams WHERE id = ?1 AND owner_email = ?2')
    .bind(id, email)
    .run();

  return result.meta.changes === 0 ? toolError('diagram not found') : toolText(JSON.stringify({ deleted: id }));
}

function toolText(text) {
  return { content: [{ type: 'text', text }] };
}

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, status) {
  const body = { jsonrpc: '2.0', id, error: { code, message } };

  return status === undefined ? body : Response.json(body, { status });
}

async function handleApi(request, env, url) {
  let email;

  try {
    email = await verifyAccessJwt(request, env);
  } catch (error) {
    if (error instanceof AuthError) {
      return jsonError(error.message, 401);
    }

    console.error('access verification unavailable', error);
    return jsonError('identity verification unavailable', 500);
  }

  const listPath = url.pathname === '/api/diagrams';

  try {
    if (listPath) {
      if (request.method !== 'GET') {
        return jsonError('method not allowed', 405);
      }

      return await listDiagrams(env, email);
    }

    if (!url.pathname.startsWith('/api/diagrams/')) {
      return jsonError('not found', 404);
    }

    const id = url.pathname.slice('/api/diagrams/'.length);

    if (!ID_PATTERN.test(id)) {
      return jsonError('invalid id', 400);
    }

    if (request.method === 'GET') {
      return await getDiagram(env, email, id);
    }

    if (request.method === 'PUT') {
      return await putDiagram(request, env, email, id);
    }

    return jsonError('method not allowed', 405);
  } catch (error) {
    console.error('database request failed', error);
    return jsonError('storage unavailable', 500);
  }
}

async function listDiagrams(env, email) {
  const { results } = await env.DB.prepare(
    `SELECT id, title, version, updated_at FROM diagrams WHERE owner_email = ?1 ORDER BY updated_at DESC LIMIT ${LIST_LIMIT}`,
  )
    .bind(email)
    .all();

  return Response.json({ diagrams: results });
}

async function getDiagram(env, email, id) {
  const row = await env.DB.prepare(
    'SELECT id, title, xml, version, updated_at FROM diagrams WHERE id = ?1 AND owner_email = ?2',
  )
    .bind(id, email)
    .first();

  if (row === null) {
    return jsonError('not found', 404);
  }

  return Response.json(row);
}

async function putDiagram(request, env, email, id) {
  if (Number(request.headers.get('content-length') ?? '0') > MAX_XML_BYTES) {
    return jsonError('diagram too large', 413);
  }

  const body = await request.text();

  if (body.length > MAX_XML_BYTES) {
    return jsonError('diagram too large', 413);
  }

  let payload;

  try {
    payload = JSON.parse(body);
  } catch {
    return jsonError('body must be JSON', 400);
  }

  const title = typeof payload.title === 'string' ? payload.title.trim() : '';

  if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
    return jsonError(`title must be 1-${MAX_TITLE_LENGTH} characters`, 400);
  }

  const validationError = validateXml(payload.xml);

  if (validationError !== null) {
    return jsonError(validationError, 400);
  }

  const version = Number.isInteger(payload.version) ? payload.version : 0;
  const updated = await upsertDiagram(env, email, id, title, payload.xml, version);

  if (updated === null) {
    return jsonError('version conflict or not owned by you', 409);
  }

  return Response.json(updated);
}

function validateXml(xml) {
  if (typeof xml !== 'string' || xml.length === 0) {
    return 'xml must be a non-empty string';
  }

  if (!(xml.includes('<mxfile') || xml.includes('<mxGraphModel'))) {
    return 'xml must be a draw.io document';
  }

  return null;
}

async function upsertDiagram(env, email, id, title, xml, expectedVersion) {
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO diagrams (id, owner_email, title, xml, version, updated_at)
     VALUES (?1, ?2, ?3, ?4, 1, ?5)
     ON CONFLICT (id) DO UPDATE SET
       title = excluded.title,
       xml = excluded.xml,
       version = diagrams.version + 1,
       updated_at = excluded.updated_at
     WHERE diagrams.owner_email = excluded.owner_email AND diagrams.version = ?6
     RETURNING id, title, version, updated_at`,
  )
    .bind(id, email, title, xml, now, expectedVersion)
    .first();

  return row ?? null;
}

async function verifyAccessJwt(request, env) {
  const token = request.headers.get('cf-access-jwt-assertion');

  if (token === null) {
    throw new AuthError('missing access token');
  }

  let headerPart;
  let payloadPart;
  let signature;
  let header;
  let payload;

  try {
    const parts = token.split('.');

    if (parts.length !== 3) {
      throw new AuthError('malformed access token');
    }

    [headerPart, payloadPart] = parts;
    signature = base64UrlDecode(parts[2]);
    header = JSON.parse(base64UrlDecodeToString(headerPart));
    payload = JSON.parse(base64UrlDecodeToString(payloadPart));
  } catch (error) {
    throw error instanceof AuthError ? error : new AuthError('malformed access token');
  }

  if (header.alg !== 'RS256') {
    throw new AuthError('unsupported token algorithm');
  }

  const key = await getSigningKey(env.TEAM_DOMAIN, header.kid);
  const signatureValid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    signature,
    new TextEncoder().encode(`${headerPart}.${payloadPart}`),
  );

  if (!signatureValid) {
    throw new AuthError('invalid token signature');
  }

  if (payload.iss !== `https://${env.TEAM_DOMAIN}`) {
    throw new AuthError('invalid token issuer');
  }

  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];

  if (!audience.includes(env.POLICY_AUD)) {
    throw new AuthError('token not issued for this application');
  }

  if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) {
    throw new AuthError('expired access token');
  }

  if (typeof payload.email !== 'string' || payload.email.length === 0) {
    throw new AuthError('token without email');
  }

  return payload.email;
}

async function getSigningKey(teamDomain, keyId) {
  const stale = Date.now() - jwksCache.fetchedAt > JWKS_TTL_MS;
  const missing = !jwksCache.keys.has(keyId);
  const refreshAllowed = Date.now() - jwksCache.fetchedAt > MIN_JWKS_REFRESH_MS;

  if (stale || (missing && refreshAllowed)) {
    const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);

    if (!response.ok) {
      throw new Error(`cannot fetch access certificates (${response.status})`);
    }

    const body = await response.json();
    jwksCache = { fetchedAt: Date.now(), keys: new Map(body.keys.map((key) => [key.kid, key])) };
  }

  const jwk = jwksCache.keys.get(keyId);

  if (jwk === undefined) {
    throw new AuthError('unknown signing key');
  }

  return crypto.subtle.importKey(
    'jwk',
    { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
}

function randomHex() {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));

  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const base64 = btoa(String.fromCharCode(...new Uint8Array(digest)));

  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function base64UrlDecodeToString(value) {
  return new TextDecoder().decode(base64UrlDecode(value));
}

function methodNotAllowed(allowed) {
  return new Response(null, { status: 405, headers: { allow: allowed } });
}

function jsonError(message, status) {
  return Response.json({ error: message }, { status });
}
