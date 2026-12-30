'use strict';
/* =====================================================================
   ServeGas ERP – central server.
   One server, one database: every employee on every computer sees the
   same data, live. Start with:  node server/server.js   (Node 22.13+)
   Settings come from environment variables – see docs/Server-Setup.md.
   ===================================================================== */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const C = require('./core');
const mail = require('./mail');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const INDEX = path.resolve(process.env.INDEX_FILE || path.join(__dirname, '..', 'index.html'));
// Behind Azure (or nginx / Cloudflare with TRUST_PROXY=1) the visitor's address and https are in X-Forwarded-* headers.
// A server reached directly must not trust them, or anyone could fake their address and dodge the sign-in limits.
const TRUST_PROXY = process.env.TRUST_PROXY ? process.env.TRUST_PROXY !== '0' : C.ON_AZURE;
const IDLE_H = +process.env.SESSION_IDLE_HOURS || 12, MAX_D = +process.env.SESSION_MAX_DAYS || 30;
const FILE_MAX = (+process.env.FILE_MAX_MB || 25) * 1048576;
const MIN_FREE = (+process.env.MIN_FREE_MB || 300) * 1048576; // uploads stop before the disk is full (the database must still be saved)
const VERSION = require('../package.json').version;
const STARTING = 'The ERP server is starting – please try again in a few seconds.';

const problems = C.configProblems();
if (problems.length) { console.error('ServeGas ERP will not start until these settings are fixed:\n  - ' + problems.join('\n  - ')); process.exit(1) }
let ready = false; // true once this server has the database open (see "start-up" at the end)

/* ---------------- live updates (Server-Sent Events) ---------------- */
const streams = new Set();
C.setBroadcast(kind => {
  const msg = `event: ${kind || 'rev'}\ndata: ${C.kv('rev', 0)}\n\n`;
  for (const s of streams) { try { s.res.write(msg) } catch (e) { streams.delete(s) } }
});
setInterval(() => { for (const s of streams) { try { s.res.write(': ping\n\n') } catch (e) { streams.delete(s) } } }, 25000);
function dropStreams(u) { for (const s of streams) if (s.u === u) { streams.delete(s); try { s.res.end() } catch (e) { } } }

/* ---------------- sessions ---------------- */
const SQ = {}; // prepared once the database is open
function prepareSessions() {
  const P = sql => C.db.prepare(sql);
  Object.assign(SQ, {
    get: P('SELECT * FROM sessions WHERE tok=?'),
    put: P('INSERT INTO sessions(tok,u,created,seen,ip) VALUES(?,?,?,?,?)'),
    seen: P('UPDATE sessions SET seen=? WHERE tok=?'),
    del: P('DELETE FROM sessions WHERE tok=?'),
    delUser: P('DELETE FROM sessions WHERE u=?'),
    delUserExcept: P('DELETE FROM sessions WHERE u=? AND tok<>?'),
    rename: P('UPDATE sessions SET u=? WHERE u=?'),
    delOthers: P('DELETE FROM sessions WHERE u<>?'),
    old: P('DELETE FROM sessions WHERE seen<? OR created<?'),
  });
}
const th = t => crypto.createHash('sha256').update(t).digest('hex');
function cookies(req) { const o = {}; for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()) } catch (e) { } } return o }
const isHttps = req => req.socket.encrypted || (TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
const PRIVATE_IP = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;
function cleanIp(ip) { // "1.2.3.4:5678" (Azure adds the port), "[::1]:5678", "::ffff:1.2.3.4" → the bare address
  let m = /^\[([^\]]+)\](?::\d+)?$/.exec(ip); if (m) ip = m[1]; else if ((m = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(ip))) ip = m[1];
  return ip.replace(/^::ffff:(?=\d+\.)/i, '');
}
const ipOf = req => { // the proxy appends the real address at the END of X-Forwarded-For; anything before it may be made up by the visitor
  const sock = cleanIp(req.socket.remoteAddress || '');
  if (!TRUST_PROXY) return sock;
  const list = String(req.headers['x-forwarded-for'] || '').split(',').map(s => cleanIp(s.trim())).filter(Boolean);
  for (let i = list.length - 1; i >= 0; i--) if (!PRIVATE_IP.test(list[i])) return list[i];
  return list[list.length - 1] || sock;
};
function sessionOf(req) {
  const t = cookies(req).sg_sid; if (!t) return null;
  const s = SQ.get.get(th(t)); if (!s) return null;
  const now = Date.now();
  if (now - s.seen > IDLE_H * 3600e3 || now - s.created > MAX_D * 864e5) { SQ.del.run(s.tok); return null }
  if (now - s.seen > 300e3) SQ.seen.run(now, s.tok); // at most every 5 minutes (on Azure every write means a fresh saved copy)
  return s;
}
function newSession(req, res, u) {
  const t = crypto.randomBytes(32).toString('base64url'), now = Date.now();
  SQ.put.run(th(t), u, now, now, ipOf(req).slice(0, 60));
  res.setHeader('Set-Cookie', `sg_sid=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_D * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
const clearCookie = (req, res) => res.setHeader('Set-Cookie', `sg_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps(req) ? '; Secure' : ''}`);

/* ---------------- sign-in throttling ----------------
   per address + username: 8 wrong passwords in 15 minutes;
   per address over all usernames: 30 (stops one address trying a password on every account) */
const fails = new Map(), FAIL_WIN = 15 * 60e3, FAIL_USER = 8, FAIL_IP = 30;
function blocked(k, max) { const f = fails.get(k); if (!f) return false; if (Date.now() - f.t > FAIL_WIN) { fails.delete(k); return false } return f.n >= max }
function failed(k) { const f = fails.get(k); if (!f || Date.now() - f.t > FAIL_WIN) { if (fails.size > 50000) fails.clear(); fails.set(k, { n: 1, t: Date.now() }) } else f.n++ }
const FORGOT_IP = 5, FORGOT_USER = 3; // per 15 minutes
const RESET_FROM = process.env.COMPANY_MAILBOX || C.MAILBOX, RESET_TO = process.env.RESET_MAIL_TO || RESET_FROM;
function tempPassword() { const L = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ', D = '23456789', pick = (a, n) => Array.from({ length: n }, () => a[crypto.randomInt(a.length)]).join(''); return pick(L, 5) + '-' + pick(D, 4) }
function findLogin(who) { // username, employee name or the employee's email address (Employee master)
  const us = C.allUsers().filter(x => x.active !== false), byU = us.find(x => x.u === who); if (byU) return byU;
  const e = C.Q.recColl.all('emps').map(r => JSON.parse(r.data)).filter(e => String(e.name || '').trim().toLowerCase() === who || String(e.email || '').trim().toLowerCase() === who);
  const hits = us.filter(x => x.emp && e.some(y => y.name === x.emp)); return hits.length === 1 ? hits[0] : null;
}
setInterval(() => { const n = Date.now(); for (const [k, f] of fails) if (n - f.t > FAIL_WIN) fails.delete(k) }, 600e3);

/* ---------------- helpers ---------------- */
const SEC = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN',
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()', 'X-Robots-Tag': 'noindex, nofollow',
};
// the page itself uses inline scripts and handlers, so the policy only closes framing, plugins, <base> and form targets
const PAGE_CSP = "frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'";
const sec = req => isHttps(req) ? { ...SEC, 'Strict-Transport-Security': 'max-age=31536000' } : SEC;
const gzipOk = req => /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
function sendBody(res, status, headers, body) { // larger replies are gzipped when the browser accepts it
  res.sgSent = true; body = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const h = { ...sec(res.req), ...headers };
  if (body.length < 2048 || !gzipOk(res.req)) { res.writeHead(status, { ...h, 'Content-Length': body.length }); return res.end(body) }
  zlib.gzip(body, (e, z) => {
    if (res.destroyed) return;
    if (e) { res.writeHead(status, { ...h, 'Content-Length': body.length }); return res.end(body) }
    res.writeHead(status, { ...h, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': z.length }); res.end(z);
  });
}
function send(res, status, obj) { sendBody(res, status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(obj)) }
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code } }
async function readBody(req, limit) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpErr(413, 'Request too large'); chunks.push(c) }
  return Buffer.concat(chunks);
}
async function readJSON(req, limit) { const b = await readBody(req, limit || 5 * 1048576); if (!b.length) return {}; try { const j = JSON.parse(b.toString('utf8')); return j && typeof j === 'object' ? j : {} } catch (e) { throw new HttpErr(400, 'Invalid JSON') } }
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
function freeBytes(dir) { try { const s = fs.statfsSync(dir); return s.bavail * s.bsize } catch (e) { return Infinity } }

/* ---------------- backups ---------------- */
function exportAll() {
  return {
    format: 'servegas-erp-server-backup', version: VERSION, exported: C.nowISO(),
    kv: C.db.prepare('SELECT k,v FROM kv').all().map(r => ({ ...r })),
    rec: C.db.prepare('SELECT coll,id,rev,data FROM rec WHERE del=0 ORDER BY seq').all().map(r => ({ ...r })),
    users: C.allUsers(),
    files: C.db.prepare('SELECT * FROM files').all().map(r => ({ ...r })),
    audit: C.db.prepare('SELECT iso,u,un,x FROM audit ORDER BY id DESC LIMIT 20000').all().map(r => ({ ...r })).reverse(),
  };
}
async function backupNow() { // full copy of the database file (attachments stay in data/files)
  let f = `erp-${stamp()}.sqlite`; for (let i = 2; fs.existsSync(path.join(C.BACKUP_DIR, f)); i++) f = `erp-${stamp()}-${i}.sqlite`;
  await C.snapshotToAsync(path.join(C.BACKUP_DIR, f));
  const keep = +process.env.BACKUP_KEEP || 30;
  C.listBackups().slice(keep).forEach(x => fs.rmSync(path.join(C.BACKUP_DIR, x), { force: true }));
  return f;
}
function restore(U, b) {
  const me = C.getUser(U.u), Ins = { rec: C.db.prepare('INSERT INTO rec(coll,id,rev,data,del) VALUES(?,?,?,?,0)'), kv: C.db.prepare('INSERT INTO kv(k,v) VALUES(?,?)'), aud: C.Q.audIns, f: C.db.prepare('INSERT OR REPLACE INTO files(id,name,type,size,ref,by,iso) VALUES(?,?,?,?,?,?,?)') };
  let fileData = [];
  const curRev = C.kv('rev', 0);
  C.tx(() => {
    C.db.exec('DELETE FROM rec; DELETE FROM kv; DELETE FROM users; DELETE FROM audit;');
    if (b.format === 'servegas-erp-server-backup') {
      for (const r of b.rec || []) Ins.rec.run(String(r.coll), String(r.id), +r.rev || 1, String(r.data));
      for (const r of b.kv || []) Ins.kv.run(String(r.k), String(r.v));
      for (const u of b.users || []) if (u && u.u) C.putUser(u);
      for (const f of b.files || []) Ins.f.run(f.id, f.name, f.type, f.size, f.ref, f.by, f.iso);
      for (const a of b.audit || []) Ins.aud.run(a.iso, a.u, a.un, a.x);
    } else { // browser TEST VERSION backup: moves test data onto the server
      const D = b.db || {};
      for (const r of Object.values(D.rec || {}).sort((x, y) => x.seq - y.seq)) if (r && !r.del) Ins.rec.run(String(r.coll), String(r.id), +r.rev || 1, String(r.data));
      for (const [k, v] of Object.entries(D.kv || {})) Ins.kv.run(k, String(v));
      // test-version passwords lived in a shared browser and were often the published defaults – everyone starts again from INIT_STAFF_PASSWORD
      for (const u of Object.values(D.users || {})) if (u && u.u) { const x = { ...u, mustChange: true }; C.setPw(x, C.INIT_PW.staff); C.putUser(x) }
      for (const a of D.audit || []) Ins.aud.run(a.iso, a.u, a.un, a.x);
      for (const f of Object.values(D.files || {})) { if (!f || !/^[a-f0-9]{24}$/.test(f.id)) continue; Ins.f.run(f.id, f.name, f.type, f.size, f.ref, f.by, f.iso); fileData.push(f) }
    }
    if (me) C.putUser(me); // the GN Master who restores stays signed in
    C.setkv('rev', Math.max(C.kv('rev', 0), curRev) + 1);
    C.audit(U, b.format === 'servegas-erp-server-backup' ? 'Server database restored from backup' : 'Browser test-version data imported into the server');
  });
  for (const f of fileData) { const m = /^data:[^,]*;base64,(.*)$/.exec(f.data || ''); if (m) fs.writeFileSync(path.join(C.FILES_DIR, f.id), Buffer.from(m[1], 'base64')) }
  SQ.delOthers.run(U.u);
  C.migrate();
  C.broadcast('reload');
}

/* ---------------- Zoho Books proxy (same as the Netlify _redirects file) ----------------
   Signed-in staff only, read-only, Zoho Books API only – otherwise anyone could use this server as a relay. */
const ZDC = new Set(['com', 'eu', 'in', 'com.au', 'jp', 'ca', 'sa', 'ae']);
async function zohoProxy(req, res, p) {
  if (!ready) return send(res, 503, { error: STARTING });
  const S = sessionOf(req), U = S && C.getUser(S.u);
  if (!U || U.active === false || U.mustChange) return send(res, 401, { error: 'Not signed in' });
  const m = /^\/zoho\/([a-z.]+)\/(books\/.*)$/.exec(p); if (!m || !ZDC.has(m[1])) return send(res, 404, { error: 'Not found' });
  if (req.method !== 'GET') return send(res, 405, { error: 'Zoho Books is read-only here' });
  const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  let r;
  try { r = await fetch(`https://www.zohoapis.${m[1]}/${m[2]}${q}`, { headers: req.headers.authorization ? { Authorization: req.headers.authorization } : {}, signal: AbortSignal.timeout(30000) }) }
  catch (e) { return send(res, 502, { error: 'Zoho Books did not answer: ' + e.message }) }
  sendBody(res, r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' }, Buffer.from(await r.arrayBuffer()));
}

/* ---------------- API ---------------- */
async function api(req, res, M, p, q) {
  // always answers (also while starting) – the page uses it to tell the real server from the browser test version
  if (p === '/api/health') return send(res, 200, { ok: true, server: true, ready, rev: ready ? C.kv('rev', 0) : 0, mail: mail.enabled() ? 'server' : '' });
  if (!ready) return send(res, 503, { error: STARTING });
  if (p === '/api/info') { const g = C.getUser('gn'); return send(res, 200, { company: C.COMPANY, server: true, version: VERSION, fresh: !!(g && g.mustChange) && C.INIT_PW_PUBLIC, mail: mail.enabled() ? 'server' : '' }) }
  if (M !== 'GET' && req.headers['x-sg-req'] !== '1') return send(res, 403, { error: 'Missing request header' }); // blocks cross-site form posts
  if (p === '/api/login' && M === 'POST') {
    const b = await readJSON(req, 65536), un = String(b.u || '').trim().toLowerCase().slice(0, 60), ip = ipOf(req), k = ip + '|' + un, kIp = ip + '|*';
    if (blocked(k, FAIL_USER) || blocked(kIp, FAIL_IP)) return send(res, 429, { error: 'Too many failed attempts. Wait 15 minutes and try again.' });
    const U0 = C.getUser(un); let U = U0 && U0.active !== false ? U0 : null;
    const viaReset = !!(U && U.reset && U.reset.exp > Date.now()) && !(await C.checkPwAsync(U, b.p || '')) && await C.checkPwAsync(U.reset, b.p || '');
    if (!viaReset && !(await C.checkPwAsync(U, b.p || ''))) { failed(k); failed(kIp); C.tx(() => C.audit(null, 'Failed sign-in attempt for "' + un.slice(0, 40) + '" from ' + ip)); return send(res, 401, { error: 'Incorrect username or password, or the account is disabled.' }) }
    fails.delete(k);
    if (viaReset) { C.tx(() => { const X = C.getUser(U.u); const { alg, salt, hash } = X.reset; Object.assign(X, { alg, salt, hash, mustChange: true }); delete X.reset; C.putUser(X); C.audit(X, 'Signed in with the emailed temporary password (forgot password)') }); U = C.getUser(un) }
    else if (U.reset) C.tx(() => { const X = C.getUser(U.u); delete X.reset; C.putUser(X) }); // remembered the old password: the emailed one stops working
    if (U.alg !== 'scrypt') { const h = await C.hashPwAsync(b.p); C.tx(() => { const X = C.getUser(U.u); if (X) { Object.assign(X, h); C.putUser(X) } }) } // upgrade old hash format
    newSession(req, res, U.u); C.tx(() => C.audit(U, 'Signed in')); C.broadcast();
    return send(res, 200, { me: C.pubUser(U) });
  }
  if (p === '/api/forgot' && M === 'POST') { // "Forgot password or username?" on the sign-in page
    const b = await readJSON(req, 4096), who = String(b.who || '').trim().toLowerCase().slice(0, 120), ip = ipOf(req), kIp = 'forgot|' + ip;
    if (!who) return send(res, 400, { error: 'Type your username, full name or email address' });
    if (blocked(kIp, FORGOT_IP)) return send(res, 429, { error: 'Too many requests. Wait 15 minutes and try again.' });
    failed(kIp);
    const done = { ok: true, to: RESET_TO }, T = findLogin(who); // same answer whether or not the account exists
    if (!T) { C.tx(() => C.audit(null, `Forgot-password request for "${who.slice(0, 40)}" from ${ip}: no active login matches`)); return send(res, 200, done) }
    if (blocked('forgot|u|' + T.u, FORGOT_USER)) return send(res, 200, done);
    failed('forgot|u|' + T.u);
    const temp = tempPassword(), h = await C.hashPwAsync(temp), name = T.emp || T.name || T.u;
    try {
      if (!mail.enabled()) throw new Error('Microsoft 365 is not connected on this server');
      await mail.sendMail(RESET_FROM, RESET_TO, `ERP password reset – ${name} (${T.u})`, [
        `${name} asked for a new ERP password on the sign-in page.`, '',
        `Username: ${T.u}`, `Temporary password: ${temp}`, '',
        'Give these to the person only after you have checked that it is really them (in person or by phone).',
        'The temporary password works for 24 hours. At sign-in they must set their own new password.',
        'If they did not ask for this, ignore this email: their current password keeps working.', '',
        `Requested ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Qatar' })} (Qatar time) from ${ip}.`].join('\n'));
      C.tx(() => { const X = C.getUser(T.u); X.reset = { ...h, exp: Date.now() + 24 * 3600e3 }; C.putUser(X); C.audit(null, `Forgot password: temporary password for ${T.u} emailed to ${RESET_TO} (request from ${ip})`) });
    } catch (e) {
      console.error(C.nowISO(), 'forgot-password email', e.message);
      C.tx(() => { C.serverNote(C.nextRev(), 'admin', `${name} (login ${T.u}) used "Forgot password", but the email to ${RESET_TO} could not be sent (${e.message}). Check it is really them, then reset the password in Settings & Masters → Users.`); C.audit(null, `Forgot password for ${T.u}: email not sent (${e.message}); GN Master notified`) });
      C.broadcast();
    }
    return send(res, 200, done);
  }
  const S = sessionOf(req), U = S && C.getUser(S.u);
  if (!U || U.active === false) { if (S) SQ.del.run(S.tok); return send(res, 401, { error: 'Not signed in' }) }
  if (p === '/api/logout') { SQ.del.run(S.tok); clearCookie(req, res); C.tx(() => C.audit(U, 'Signed out')); return send(res, 200, { ok: true }) }
  if (p === '/api/me') return send(res, 200, { me: C.pubUser(U) });
  if (p === '/api/password' && M === 'POST') {
    const b = await readJSON(req, 65536), a = String(b.pw || '');
    if (a.length < 8 || !/\d/.test(a)) return send(res, 400, { error: 'Password must be at least 8 characters and include a number' });
    if (a.length > 200) return send(res, 400, { error: 'Password is too long (200 characters at most)' });
    if (a === C.INIT_PW.admin || a === C.INIT_PW.staff || a === 'Admin@123' || a === 'ServeGas@123') return send(res, 400, { error: 'Choose a password different from the initial one' });
    if (!U.mustChange && !(await C.checkPwAsync(U, b.cur || ''))) return send(res, 400, { error: 'Current password is incorrect' });
    const h = await C.hashPwAsync(a);
    C.tx(() => { const X = C.getUser(U.u); Object.assign(X, h); X.mustChange = false; delete X.reset; C.putUser(X); C.audit(X, 'Password changed') });
    SQ.delUserExcept.run(U.u, S.tok);
    return send(res, 200, { me: C.pubUser(C.getUser(U.u)) });
  }
  if (U.mustChange) return send(res, 403, { error: 'Please set a new password first (password change required)' });

  if (p === '/api/events') {
    const mine = [...streams].filter(s => s.u === U.u); if (mine.length >= 8) { streams.delete(mine[0]); try { mine[0].res.end() } catch (e) { } } // a few tabs per person is normal
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...sec(req) });
    res.write(`retry: 5000\nevent: rev\ndata: ${C.kv('rev', 0)}\n\n`);
    const s = { res, u: U.u }; streams.add(s); req.on('close', () => streams.delete(s)); return;
  }
  if (p === '/api/state') return send(res, 200, C.stateFor(U, +q.get('since') || 0, +q.get('aud') || 0));
  if (p === '/api/sync' && M === 'POST') { const b = await readJSON(req, 20 * 1048576); return send(res, 200, C.applySync(U, b.ops, b.audit)) }
  if (p.startsWith('/api/seq/') && M === 'POST') { const k = p.slice(9); if (!C.BUS.includes(k)) return send(res, 400, { error: 'bad collection' }); return send(res, 200, { ref: C.tx(() => C.nextRef(k)) }) }

  if (p === '/api/files' && M === 'POST') {
    const ref = q.get('ref') || '', name = (q.get('name') || 'file').replace(/[\\/\r\n"]/g, '_').slice(0, 180);
    const [c, r] = C.findRef(ref); if (!r || !C.canSee(U, c, r, C.ctx())) return send(res, 403, { error: 'You cannot attach files to this record' });
    const len = +req.headers['content-length'] || 0; if (len > FILE_MAX) return send(res, 413, { error: `Files up to ${FILE_MAX / 1048576} MB` });
    if (freeBytes(C.FILES_DIR) < MIN_FREE + len) return send(res, 507, { error: 'The server is running out of storage space – ask the GN Master to free space before uploading more files.' });
    const id = C.uid(), tmp = path.join(C.FILES_DIR, id + '.part'); let size = 0;
    try {
      await pipeline(req, async function* (src) { for await (const ch of src) { size += ch.length; if (size > FILE_MAX) throw new HttpErr(413, `Files up to ${FILE_MAX / 1048576} MB`); yield ch } }, fs.createWriteStream(tmp));
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e }
    if (!size) { fs.rmSync(tmp, { force: true }); return send(res, 400, { error: 'No file' }) }
    fs.renameSync(tmp, path.join(C.FILES_DIR, id));
    const type = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 120), iso = C.nowISO();
    C.tx(() => { C.db.prepare('INSERT INTO files(id,name,type,size,ref,by,iso) VALUES(?,?,?,?,?,?,?)').run(id, name, type, size, ref, U.u, iso); C.audit(U, `Attachment uploaded to ${ref}: ${name} (${Math.ceil(size / 1024)} KB)`) });
    return send(res, 200, { id, name, size, by: U.emp || U.name, t: iso });
  }
  const fm = /^\/api\/files\/([a-f0-9]{24})$/.exec(p);
  if (fm && M === 'GET') {
    const f = C.db.prepare('SELECT * FROM files WHERE id=?').get(fm[1]); if (!f) return send(res, 404, { error: 'File not found' });
    const [c, r] = C.findRef(f.ref); if (!r || !C.canRead(U, c, r, C.ctx())) return send(res, 403, { error: 'Not permitted' });
    const fp = path.join(C.FILES_DIR, f.id); let st; try { st = fs.statSync(fp) } catch (e) { return send(res, 404, { error: 'File is missing on the server' }) }
    const safeType = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|text\/csv|application\/(vnd\.|msword|zip|octet-stream)[\w.+-]*)$/.test(f.type) ? f.type : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': safeType, 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${String(f.name).replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store', ...sec(req) });
    res.sgSent = true;
    return pipeline(fs.createReadStream(fp), res).catch(e => { if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('file download', f.id, e.message) });
  }

  if (p === '/api/mail/sync' && M === 'POST') {
    const b = await readJSON(req, 65536);
    if (b.box === 'me') { const r = await mail.syncPersonal(U.u, true); return send(res, r.error ? 400 : 200, r) }
    if (U.role === 'emp') return send(res, 403, { error: 'Only authorised users can sync the company mailbox' });
    const r = await mail.syncCompany(true, U.emp || U.name); return send(res, r.error ? 400 : 200, r);
  }

  if (p.startsWith('/api/users') || p.startsWith('/api/admin/')) {
    if (U.role !== 'admin') return send(res, 403, { error: 'GN Master Management access required' });
    if (p === '/api/admin/backup' && M === 'GET') {
      const body = JSON.stringify(exportAll()); C.tx(() => C.audit(U, 'Full backup downloaded'));
      return sendBody(res, 200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="ServeGas_ERP_backup_${stamp()}.json"`, 'Cache-Control': 'no-store' }, body);
    }
    if (p === '/api/admin/backups') return send(res, 200, { files: C.listBackups() });
    if (M !== 'POST' && M !== 'PATCH') return send(res, 405, { error: 'Method not allowed' });
    const b = await readJSON(req, p === '/api/admin/restore' ? 100 * 1048576 : 1048576);
    // the GN Master types the temporary password (and tells the person); without one, INIT_STAFF_PASSWORD as before
    const tempPw = () => { if (b.pw === undefined || b.pw === '') return C.INIT_PW.staff; const a = String(b.pw); if (a.length < 8 || !/\d/.test(a)) throw Object.assign(new Error('Temporary password must be at least 8 characters and include a number'), { code: 400 }); if (C.PROD && ['Admin@123', 'ServeGas@123'].includes(a)) throw Object.assign(new Error('This password is published in GitHub – choose another'), { code: 400 }); return a };
    if (p === '/api/users' && M === 'POST') {
      const u = String(b.u || '').trim().toLowerCase(), role = C.ROLES.includes(b.role) ? b.role : 'emp';
      if (!/^[a-z0-9._-]{3,30}$/.test(u)) return send(res, 400, { error: 'Username: 3–30 letters, numbers, dot, dash' });
      if (C.getUser(u)) return send(res, 400, { error: 'Username already exists' });
      if (b.emp && C.allUsers().some(x => x.emp === b.emp)) return send(res, 400, { error: 'This employee already has a login' });
      if (role !== 'admin' && !b.emp) return send(res, 400, { error: 'Link the user to an employee' });
      const pw = tempPw(); C.tx(() => { C.putUser(C.mkUser(u, b.emp || u, role, b.emp || '', pw)); C.audit(U, `User created: ${u} (${role})`) });
      C.broadcast('users'); return send(res, 200, { ok: true });
    }
    const m = p.match(/^\/api\/users\/([a-z0-9._-]+)(\/reset)?$/);
    if (m) {
      const T = C.getUser(m[1]); if (!T) return send(res, 404, { error: 'No such user' });
      if (m[2]) { const pw = tempPw(); C.tx(() => { C.setPw(T, pw); delete T.reset; T.active = true; T.mustChange = true; C.putUser(T); C.audit(U, 'Password reset for ' + T.u) }); if (T.u !== U.u) { SQ.delUser.run(T.u); dropStreams(T.u) } C.broadcast('users'); return send(res, 200, { ok: true }) }
      const admins = C.allUsers().filter(x => x.role === 'admin' && x.active !== false);
      if (T.role === 'admin' && admins.length < 2 && ((b.role && b.role !== 'admin') || b.active === false)) return send(res, 400, { error: 'At least one active GN Master account is required' });
      if (T.u === U.u && b.active === false) return send(res, 400, { error: 'You cannot disable your own account' });
      C.tx(() => { if (b.role && C.ROLES.includes(b.role)) T.role = b.role; if ('active' in b) T.active = !!b.active; if ('mods' in b) T.mods = Array.isArray(b.mods) && b.mods.length ? b.mods.map(String).slice(0, 50) : null; C.putUser(T); C.audit(U, `User ${T.u} updated: ${JSON.stringify({ role: b.role, active: b.active, mods: b.mods })}`) });
      if (T.active === false) { SQ.delUser.run(T.u); dropStreams(T.u) }
      C.broadcast('users'); return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/backup-now') { const f = await backupNow(); C.tx(() => C.audit(U, 'Server backup created: ' + f)); return send(res, 200, { file: f }) }
    if (p === '/api/admin/clear-trial') {
      const fd = String(b.fromDate || ''); if (b.confirm !== 'CLEAR') return send(res, 400, { error: 'Confirmation missing' }); if (fd && !/^\d{4}-\d{2}-\d{2}$/.test(fd)) return send(res, 400, { error: 'Invalid go-live date' });
      const f = await backupNow(); const n = C.tx(() => C.clearTrial(fd)); const tot = Object.values(n).reduce((a, x) => a + x, 0);
      C.tx(() => C.audit(U, `Trial data cleared before go-live (${tot} records: ${Object.entries(n).map(([k, v]) => k + ' ' + v).join(', ')}); backup ${f}; emails from ${fd || '(no date)'}`)); C.broadcast(); return send(res, 200, { removed: n, backup: f });
    }
    if (p === '/api/admin/demo') { const n = C.tx(() => C.seedDemo(C.nextRev())); C.tx(() => C.audit(U, `DEMO DATA emails re-seeded (${n} added)`)); C.broadcast(); return send(res, 200, { added: n }) }
    if (p === '/api/admin/emp-rename') {
      const er = C.Q.recColl.all('emps').find(r => r.id === String(b.id || '')); if (!er) return send(res, 404, { error: 'No such employee' });
      const e = JSON.parse(er.data), o = e.name, n = String(b.name || '').trim().replace(/\s+/g, ' ');
      if (!n) return send(res, 400, { error: 'Enter the employee name' });
      if (C.Q.recColl.all('emps').some(r => r.id !== er.id && JSON.parse(r.data).name.toLowerCase() === n.toLowerCase())) return send(res, 400, { error: 'An employee with this name already exists' });
      const lu = C.allUsers().find(x => x.emp === o); let ou = null, nu = null;
      if (lu && b.u) { nu = String(b.u).trim().toLowerCase(); if (nu !== lu.u) { if (!/^[a-z0-9._-]{3,30}$/.test(nu)) return send(res, 400, { error: 'Username: 3–30 letters, numbers, dot, dash' }); if (C.getUser(nu)) return send(res, 400, { error: 'Username already exists' }); ou = lu.u } else nu = null }
      if (n === o && !nu) return send(res, 200, { ok: true, count: 0 });
      const cnt = C.tx(() => { const c = C.renameEmpCore(o, n, ou, nu); if (ou && nu) SQ.rename.run(nu, ou); C.audit(U, `Employee renamed: ${o} → ${n}${nu ? ` (login ${ou} → ${nu})` : ''}; ${c} records updated`); return c });
      if (ou && nu) for (const s of streams) if (s.u === ou) s.u = nu;
      C.broadcast('reload'); return send(res, 200, { ok: true, count: cnt, u: nu });
    }
    if (p === '/api/admin/emp-remove') {
      const er = C.Q.recColl.all('emps').find(r => r.id === String(b.id || '')); if (!er) return send(res, 404, { error: 'No such employee' });
      const e = JSON.parse(er.data), st = C.getRec('doc', 'settings');
      if (st && st.v && (st.v.quoApprover === e.name || st.v.quoAltApprover === e.name)) return send(res, 400, { error: e.name + ' is the quotation approver. Choose another approver in System & data first.' });
      const lu = C.allUsers().find(x => x.emp === e.name); if (lu && lu.u === U.u) return send(res, 400, { error: 'You cannot remove your own employee record' });
      C.tx(() => {
        const rev = C.nextRev(); C.delRec('emps', er.id, rev);
        if (st && st.v && Array.isArray(st.v.quoTeam) && st.v.quoTeam.includes(e.name)) { st.v.quoTeam = st.v.quoTeam.filter(x => x !== e.name); C.putRec('doc', 'settings', st, rev) }
        if (lu) { const X = C.getUser(lu.u); X.active = false; C.putUser(X) }
        C.audit(U, `Employee removed: ${e.name}${lu ? ` (login ${lu.u} disabled)` : ''}`);
      });
      if (lu) { SQ.delUser.run(lu.u); dropStreams(lu.u) }
      C.broadcast('reload'); return send(res, 200, { ok: true, u: lu ? lu.u : '' });
    }
    if (p === '/api/admin/reset') {
      if (b.confirm !== 'RESET') return send(res, 400, { error: 'Type RESET to confirm' });
      const f = await backupNow(); C.wipe(); C.tx(() => C.audit(U, 'All business data reset (a backup was saved first: ' + f + ')'));
      C.broadcast('reload'); return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/restore') {
      if (b.format === 'servegas-erp-server-backup' || b.format === 'servegas-erp-test-backup') { const f = await backupNow(); restore(U, b); C.tx(() => C.audit(U, 'Previous data saved as ' + f)); return send(res, 200, { restored: true }) }
      return send(res, 200, C.importLegacy(U, b));
    }
  }
  return send(res, 404, { error: 'Not found' });
}

/* ---------------- the page ---------------- */
let page = null; // index.html in memory with a gzip copy and an ETag; read again when the file changes
function indexPage() {
  const st = fs.statSync(INDEX);
  if (!page || page.mtime !== st.mtimeMs || page.size !== st.size) {
    const raw = fs.readFileSync(INDEX);
    page = { mtime: st.mtimeMs, size: st.size, raw, gz: zlib.gzipSync(raw, { level: 9 }), etag: '"' + crypto.createHash('sha1').update(raw).digest('base64url') + '"' };
  }
  return page;
}

const server = http.createServer(async (req, res) => {
  const M = req.method;
  let p = '';
  try {
    let u; try { u = new URL(req.url, 'http://x') } catch (e) { throw new HttpErr(400, 'Bad request') }
    p = u.pathname;
    if (p.startsWith('/api/')) return await api(req, res, M, p, u.searchParams);
    if (p.startsWith('/zoho/')) return await zohoProxy(req, res, p);
    if ((p === '/' || p === '/index.html') && (M === 'GET' || M === 'HEAD')) {
      const pg = indexPage(), gz = gzipOk(req);
      const h = { ...sec(req), 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': PAGE_CSP, ETag: pg.etag, Vary: 'Accept-Encoding' };
      if (req.headers['if-none-match'] === pg.etag) { res.writeHead(304, h); return res.end() }
      const body = gz ? pg.gz : pg.raw;
      res.writeHead(200, { ...h, 'Content-Length': body.length, ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
      return M === 'HEAD' ? res.end() : res.end(body);
    }
    if (p === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain', ...sec(req) }); return res.end('User-agent: *\nDisallow: /\n') }
    res.writeHead(404, { 'Content-Type': 'text/plain', ...sec(req) }); res.end('Not found');
  } catch (e) {
    const code = e.code >= 400 && e.code < 600 ? e.code : 500;
    if (code === 500) console.error(new Date().toISOString(), M, p, e);
    if (!res.sgSent && !res.headersSent) send(res, code, { error: code === 500 ? 'Server error – please try again' : e.message }); else if (res.headersSent) res.end();
  }
});
server.requestTimeout = 0; // live-update streams stay open
server.headersTimeout = 66000;
server.keepAliveTimeout = 65000; // longer than the proxy in front, so it never reuses a connection we just closed

/* ---------------- background jobs ---------------- */
async function dailyBackup() { try { const last = C.listBackups()[0]; if (!last || Date.now() - fs.statSync(path.join(C.BACKUP_DIR, last)).mtimeMs > 20 * 3600e3) console.log('Automatic backup:', await backupNow()); C.Q.audTrim.run() } catch (e) { console.error('backup', e) } }
/* Password reset from outside the app, e.g. when nobody can sign in as GN Master. Whoever may change the web app
   (scripts/reset-password.ps1, or by hand in the Kudu / SSH console) puts DATA_DIR/reset-password.json there:
   {"u":"gn"} – or with "alg","salt","hash" (scrypt) of a temporary password made by the script, so the password
   itself never reaches the server. Without a hash the first-time password is used (INIT_ADMIN_PASSWORD for a
   GN Master, INIT_STAFF_PASSWORD for staff). The server holding the database picks it up within seconds and
   answers in reset-password.done.json. The person must choose a new password at the next sign-in. */
const RESET_REQ = path.join(C.DATA_DIR, 'reset-password.json'), RESET_DONE = path.join(C.DATA_DIR, 'reset-password.done.json');
function resetFromFile() {
  if (!fs.existsSync(RESET_REQ)) return;
  let b = {}; try { b = JSON.parse(fs.readFileSync(RESET_REQ, 'utf8')) } catch (e) { }
  fs.rmSync(RESET_REQ, { force: true });
  const u = String(b.u || '').trim().toLowerCase(), T = C.getUser(u), r = { id: String(b.id || '').slice(0, 64), u, at: C.nowISO() };
  const given = b.alg === 'scrypt' && /^[a-f0-9]{32}$/.test(b.salt || '') && /^[a-f0-9]{128}$/.test(b.hash || '');
  if (!T) Object.assign(r, { ok: false, error: `There is no user "${u}"`, admins: C.allUsers().filter(x => x.role === 'admin').map(x => x.u) });
  else if (b.hash && !given) Object.assign(r, { ok: false, error: 'The password hash in the request is not valid' });
  else {
    C.tx(() => { if (given) Object.assign(T, { alg: 'scrypt', salt: b.salt, hash: b.hash }); else C.setPw(T, T.role === 'admin' ? C.INIT_PW.admin : C.INIT_PW.staff); T.mustChange = true; C.putUser(T); C.audit(null, `Password reset for ${T.u} by a server command`) });
    SQ.delUser.run(T.u); dropStreams(T.u); for (const k of fails.keys()) if (k.endsWith('|' + T.u)) fails.delete(k); // signed out everywhere; a 15-minute sign-in block is lifted
    C.broadcast('users');
    Object.assign(r, { ok: true, name: T.name, role: T.role, active: T.active !== false, password: given ? 'temporary' : T.role === 'admin' ? 'INIT_ADMIN_PASSWORD' : 'INIT_STAFF_PASSWORD' });
  }
  fs.writeFileSync(RESET_DONE + '.part', JSON.stringify(r)); fs.renameSync(RESET_DONE + '.part', RESET_DONE);
  console.log(`${C.nowISO()} Password reset by a server command: ${r.ok ? r.u : r.error}`);
}
function startJobs() {
  setInterval(() => { try { resetFromFile() } catch (e) { console.error('password reset request', e) } }, 3000);
  setInterval(() => C.deadlineJob(), 10 * 60e3); setTimeout(() => C.deadlineJob(), 5000);
  setTimeout(dailyBackup, 30000); setInterval(dailyBackup, 3600e3);
  setInterval(() => { try { const n = Date.now(); SQ.old.run(n - IDLE_H * 3600e3, n - MAX_D * 864e5) } catch (e) { console.error('session clean-up', e) } }, 3600e3);
  mail.start();
}

/* ---------------- start-up and shutdown ---------------- */
let stopping = false;
function shutdown(code) {
  if (stopping) return; stopping = true;
  try { server.close() } catch (e) { }
  for (const s of streams) try { s.res.end() } catch (e) { }
  if (ready) { try { C.persist() } catch (e) { console.error('final save failed', e) } try { C.db.close() } catch (e) { } }
  C.releaseLease();
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(0));
process.on('uncaughtException', e => { console.error(new Date().toISOString(), 'Unexpected error – saving data and stopping (Azure restarts the server):', e); shutdown(1) });
process.on('unhandledRejection', e => console.error(new Date().toISOString(), 'Unhandled promise rejection:', e));
function fatal(e) { console.error('ServeGas ERP could not start:', (e && e.message) || e); C.releaseLease(); process.exit(1) }
function openDatabase() {
  C.open(); C.ensure(); prepareSessions();
  ready = true; startJobs();
  console.log(`${C.nowISO()} Database ready (${C.LIVE_FILE !== C.DB_FILE ? 'working copy ' + C.LIVE_FILE + ', saved to ' + C.DB_FILE : C.DB_FILE})`);
}
server.listen(PORT, HOST, () => console.log(`ServeGas ERP server ${VERSION} on port ${PORT}  (data: ${C.DATA_DIR}; Microsoft 365 mail: ${mail.enabled() ? 'on, ' + mail.mode() : 'off'})`));
// on Azure the page and /api/health answer at once; the database opens when the previous server (if any) has handed over
if (C.LIVE) C.acquireLease(() => console.log(`${C.nowISO()} Another ERP server still holds the database – waiting for it to save and hand over…`)).then(openDatabase).catch(fatal);
else try { openDatabase() } catch (e) { fatal(e) }
