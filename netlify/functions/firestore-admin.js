// netlify/functions/firestore-admin.js
// Server-side Firestore access with the admin key (bypasses security rules),
// so it must do its own checks. Currently the site does NOT use this function
// (FIRESTORE_ADMIN_PROXY is '' in index.html), but it is still deployed and
// publicly reachable, so it is hardened here:
//  - only your site may call it, with a per-IP rate limit
//  - "create" accepts only known fields, makes its own id and can't overwrite
//  - one confirm vote and one resolve vote per visitor per report
//  - the resolve threshold comes from the server, never from the request
//  - errors don't leak internal details
const admin = require('firebase-admin');
const crypto = require('crypto');
const { corsHeaders, checkOrigin, rateLimited, clientIp } = require('../lib/guard');

const TYPES = ['pothole', 'crack', 'flooding', 'signage', 'sidewalk', 'other'];
const SEVS = ['critical', 'high', 'medium', 'low'];
const CITIES = ['Ottawa', 'Gatineau'];
const RESOLVE_THRESHOLD = parseInt(process.env.RESOLVE_THRESHOLD || '50', 10);

let db = null;
function initAdmin() {
  if (db) return db;
  if (!process.env.FIREBASE_ADMIN_JSON) throw new Error('FIREBASE_ADMIN_JSON not set');
  const sa = JSON.parse(process.env.FIREBASE_ADMIN_JSON);
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  db = admin.firestore();
  return db;
}

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const validId = id => /^\d{1,20}$/.test(String(id || ''));
// Who voted is stored as a salted hash, not the raw IP address.
const voterKey = (event, id, kind) =>
  crypto.createHash('sha256')
    .update((process.env.VOTE_SALT || 'route-watch') + '|' + clientIp(event) + '|' + id + '|' + kind)
    .digest('hex').slice(0, 40);

exports.handler = async (event) => {
  const origin = (event.headers.origin || event.headers.Origin || '').replace(/\/+$/, '');
  const headers = corsHeaders(origin);
  const reply = (code, obj) => ({ statusCode: code, headers, body: JSON.stringify(obj) });

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  const denied = checkOrigin(event);
  if (denied) return denied;
  if (rateLimited(event, 'fs-admin', 30, 60 * 1000)) return reply(429, { error: 'Too many requests' });

  try {
    const firestore = initAdmin();

    if (event.httpMethod === 'GET') {
      const q = event.queryStringParameters || {};
      if ((q.op || 'list') === 'list') {
        const limit = Math.min(Math.max(parseInt(q.limit || '100', 10) || 100, 1), 200);
        const snap = await firestore.collection('issues').orderBy('created_at', 'desc').limit(limit).get();
        return reply(200, { issues: snap.docs.map(d => d.data()) });
      }
      return reply(400, { error: 'unsupported' });
    }

    if (event.httpMethod !== 'POST') return reply(405, { error: 'Method not allowed' });
    if ((event.body || '').length > 10000) return reply(413, { error: 'Request too large' });

    let body;
    try { body = JSON.parse(event.body || '{}'); } catch { return reply(400, { error: 'bad json' }); }
    const op = body.op;

    if (op === 'create') {
      if (rateLimited(event, 'fs-create', 10, 60 * 60 * 1000)) return reply(429, { error: 'Too many reports' });
      const i = body.issue || {};
      const lat = Number(i.lat), lng = Number(i.lng);
      if (!TYPES.includes(i.type) || !SEVS.includes(i.sev || i.severity) || !CITIES.includes(i.city) ||
          !isFinite(lat) || !isFinite(lng) || lat < 44.5 || lat > 46.5 || lng < -77.5 || lng > -74.5 ||
          !str(i.addr, 300)) {
        return reply(400, { error: 'invalid issue' });
      }
      const id = String(Date.now()) + String(Math.floor(Math.random() * 1000)).padStart(3, '0');
      const payload = {
        id,
        type: i.type,
        severity: i.sev || i.severity,
        city: i.city,
        lat, lng,
        addr: str(i.addr, 300),
        description: str(i.desc || i.description, 2000),
        ward: i.ward ? str(i.ward, 100) : null,
        votes: 0,
        resolved: false,
        resolve_votes: 0,
        created_at: new Date().toISOString(),
      };
      await firestore.collection('issues').doc(id).create(payload); // create() fails if it already exists
      return reply(200, { ok: true, issue: payload });
    }

    if (op === 'incVotes' || op === 'incResolve') {
      if (!validId(body.id)) return reply(400, { error: 'missing id' });
      const id = String(body.id);
      const kind = op === 'incVotes' ? 'vote' : 'resolve';
      const ref = firestore.collection('issues').doc(id);
      const voteRef = firestore.collection('vote_log').doc(voterKey(event, id, kind));
      let already = false;
      await firestore.runTransaction(async t => {
        const [doc, prior] = await Promise.all([t.get(ref), t.get(voteRef)]);
        if (!doc.exists) throw Object.assign(new Error('not found'), { code: 404 });
        if (prior.exists) { already = true; return; }
        const data = doc.data();
        if (kind === 'vote') {
          t.update(ref, { votes: (data.votes || 0) + 1 });
        } else {
          const next = (data.resolve_votes || 0) + 1;
          const updates = { resolve_votes: next };
          if (next >= RESOLVE_THRESHOLD) updates.resolved = true;
          t.update(ref, updates);
        }
        t.set(voteRef, { at: admin.firestore.FieldValue.serverTimestamp() });
      });
      return reply(200, { ok: true, alreadyVoted: already });
    }

    return reply(400, { error: 'unsupported' });
  } catch (err) {
    console.error('firestore-admin error', err.message);
    if (err.code === 404) return reply(404, { error: 'not found' });
    return reply(500, { error: 'server error' });
  }
};
