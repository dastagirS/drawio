const JWKS_TTL_MS = 60 * 60 * 1000;
const MIN_JWKS_REFRESH_MS = 10 * 1000;
const MAX_XML_BYTES = 1_500_000;
const MAX_TITLE_LENGTH = 200;
const LIST_LIMIT = 200;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

let jwksCache = { fetchedAt: 0, keys: new Map() };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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

function isHtml(response) {
  return (response.headers.get('content-type') ?? '').startsWith('text/html');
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
  const detailPath = url.pathname.startsWith('/api/diagrams/');

  try {
    if (listPath) {
      if (request.method !== 'GET') {
        return jsonError('method not allowed', 405);
      }

      return await listDiagrams(env, email);
    }

    if (!detailPath) {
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
  const xml = typeof payload.xml === 'string' ? payload.xml : '';
  const expectedVersion = Number.isInteger(payload.version) ? payload.version : 0;

  if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
    return jsonError(`title must be 1-${MAX_TITLE_LENGTH} characters`, 400);
  }

  if (xml.length === 0 || !(xml.includes('<mxfile') || xml.includes('<mxGraphModel'))) {
    return jsonError('xml must be a draw.io document', 400);
  }

  const now = Date.now();
  const updated = await env.DB.prepare(
    `INSERT INTO diagrams (id, owner_email, title, xml, version, updated_at)
     VALUES (?1, ?2, ?3, ?4, 1, ?5)
     ON CONFLICT (id) DO UPDATE SET
       title = excluded.title,
       xml = excluded.xml,
       version = diagrams.version + 1,
       updated_at = excluded.updated_at
     WHERE diagrams.owner_email = excluded.owner_email AND diagrams.version = ?6
     RETURNING version, updated_at`,
  )
    .bind(id, email, title, xml, now, expectedVersion)
    .first();

  if (updated === null) {
    return jsonError('version conflict or not owned by you', 409);
  }

  return Response.json(updated);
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

function jsonError(message, status) {
  return Response.json({ error: message }, { status });
}
