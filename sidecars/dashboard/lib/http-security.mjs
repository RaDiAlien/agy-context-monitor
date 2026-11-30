import { timingSafeEqual } from 'node:crypto';

export const MAX_BODY_BYTES = 16 * 1024;
const STATIC_PATHS = new Set(['/', '/full', '/styles.css', '/app.js', '/logo.svg', '/preload.js']);
// Browser ES modules (code only, no telemetry). Module requests cannot carry the token header.
const STATIC_MODULE_RE = /^\/js\/[a-z0-9][a-z0-9-]{0,40}\.js$/;

function equalToken(provided, expected) {
  if (typeof provided !== 'string' || provided.length > 512) return false;
  const actual = Buffer.from(provided);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/** One guard for both transports: the host SDK does not authenticate GET APIs. */
export function checkRequest(req, { token, port, standalone }) {
  let url;
  try {
    // Only origin-form targets are needed. Reject absolute URLs and network-path references.
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(req.url)) {
      return { status: 400, error: 'invalid_url' };
    }
    url = new URL(req.url, 'http://127.0.0.1');
  } catch {
    return { status: 400, error: 'invalid_url' };
  }

  if (standalone) {
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const host = req.headers.host?.toLowerCase();
    if (!allowedHosts.has(host)) return { status: 403, error: 'invalid_host' };
    if (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) {
      return { status: 403, error: 'invalid_origin' };
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      return { status: 403, error: 'cross_site_request' };
    }
  }

  const isStatic = req.method === 'GET' && (STATIC_PATHS.has(url.pathname) || STATIC_MODULE_RE.test(url.pathname));
  if (!isStatic && !equalToken(req.headers['x-sidecar-token'], token)) {
    return { status: 401, error: 'unauthorized' };
  }
  // API credentials are accepted in a header only, never in URLs or form bodies.
  if (url.pathname.startsWith('/api/') && url.searchParams.has('token')) {
    return { status: 400, error: 'token_in_url' };
  }
  return { url, isStatic };
}

export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const fail = (status, error) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(error), { status, publicError: error }));
    };
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      fail(415, 'json_required');
      req.resume();
      return;
    }
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
      fail(413, 'payload_too_large');
      req.resume();
      return;
    }
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return fail(413, 'payload_too_large');
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'invalid_json_object');
        settled = true;
        resolve(body);
      } catch {
        fail(400, 'invalid_json');
      }
    });
    req.on('aborted', () => fail(400, 'request_aborted'));
    req.on('error', () => fail(400, 'request_error'));
  });
}
