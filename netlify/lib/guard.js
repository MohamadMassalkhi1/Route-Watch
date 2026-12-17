// netlify/lib/guard.js
// Shared protections for the public Netlify functions:
//  - only your own site may call them (Origin check + CORS)
//  - a simple per-IP rate limit
//
// Allowed origins: your Netlify site URLs (Netlify sets URL / DEPLOY_PRIME_URL
// automatically) plus anything listed in ALLOWED_ORIGINS (comma-separated),
// e.g. ALLOWED_ORIGINS=https://routewatch.ca,https://www.routewatch.ca
//
// NOTE: the rate limit lives in the function's memory, so it resets when
// Netlify starts a new instance. It stops casual abuse; for a hard ceiling also
// set a monthly spend limit in the Anthropic Console.

// The live site, plus Netlify deploy previews / branch deploys of THIS site
// (e.g. https://deploy-preview-3--route-watch.netlify.app). Only Netlify can
// serve those subdomains, so they are safe to allow.
const OWN_SITE = /^https:\/\/([a-z0-9-]+--)?route-watch\.netlify\.app$/;

function isAllowed(origin) {
  return OWN_SITE.test(origin) || allowedOrigins().has(origin);
}

function allowedOrigins() {
  const list = [process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL]
    .concat((process.env.ALLOWED_ORIGINS || '').split(','))
    .map(s => (s || '').trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (process.env.NETLIFY_DEV === 'true') list.push('http://localhost:8888');
  return new Set(list);
}

function corsHeaders(origin) {
  const headers = {
    'Content-Type': 'application/json',
    'Vary': 'Origin',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
  if (origin && isAllowed(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

// Returns an error response if the caller isn't your site, else null.
function checkOrigin(event) {
  const origin = (event.headers.origin || event.headers.Origin || '').replace(/\/+$/, '');
  const referer = event.headers.referer || event.headers.Referer || '';
  let refOrigin = '';
  try { refOrigin = new URL(referer).origin; } catch {}
  const ok = origin ? isAllowed(origin) : (!!refOrigin && isAllowed(refOrigin));
  if (!ok) {
    return { statusCode: 403, headers: corsHeaders(null), body: JSON.stringify({ error: 'forbidden' }) };
  }
  return null;
}

const buckets = new Map();
// limit = max requests per windowMs per IP for this key
function rateLimited(event, key, limit, windowMs) {
  const ip = event.headers['x-nf-client-connection-ip'] ||
             (event.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const now = Date.now();
  const id = key + ':' + ip;
  const hits = (buckets.get(id) || []).filter(t => now - t < windowMs);
  hits.push(now);
  buckets.set(id, hits);
  if (buckets.size > 5000) buckets.clear(); // keep memory bounded
  return hits.length > limit;
}

function clientIp(event) {
  return event.headers['x-nf-client-connection-ip'] ||
         (event.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
}

module.exports = { corsHeaders, checkOrigin, rateLimited, clientIp };
