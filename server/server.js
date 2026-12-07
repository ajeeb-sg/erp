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
const { pipeline } = require('node:stream/promises');
const C = require('./core');
const mail = require('./mail');

const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const INDEX = path.resolve(process.env.INDEX_FILE || path.join(__dirname, '..', 'index.html'));
const TRUST_PROXY = process.env.TRUST_PROXY !== '0'; // behind Render / Cloudflare / nginx the real visitor IP is in X-Forwarded-For
const IDLE_H = +process.env.SESSION_IDLE_HOURS || 12, MAX_D = +process.env.SESSION_MAX_DAYS || 30;
const FILE_MAX = (+process.env.FILE_MAX_MB || 25) * 1048576;
const VERSION = require('../package.json').version;

C.ensure();

/* ---------------- live updates (Server-Sent Events) ---------------- */
const streams = new Set();
C.setBroadcast(kind => {
  const msg = `event: ${kind || 'rev'}\ndata: ${C.kv('rev', 0)}\n\n`;
  for (const s of streams) { try { s.res.write(msg) } catch (e) { streams.delete(s) } }
});
setInterval(() => { for (const s of streams) { try { s.res.write(': ping\n\n') } catch (e) { streams.delete(s) } } }, 25000);

/* ---------------- sessions ---------------- */
const SQ = {
  get: C.db.prepare('SELECT * FROM sessions WHERE tok=?'),
  put: C.db.prepare('INSERT INTO sessions(tok,u,created,seen,ip) VALUES(?,?,?,?,?)'),
  seen: C.db.prepare('UPDATE sessions SET seen=? WHERE tok=?'),
  del: C.db.prepare('DELETE FROM sessions WHERE tok=?'),
  delUser: C.db.prepare('DELETE FROM sessions WHERE u=?'),
  delUserExcept: C.db.prepare('DELETE FROM sessions WHERE u=? AND tok<>?'),
  rename: C.db.prepare('UPDATE sessions SET u=? WHERE u=?'),
  delOthers: C.db.prepare('DELETE FROM sessions WHERE u<>?'),
  old: C.db.prepare('DELETE FROM sessions WHERE seen<? OR created<?'),
};
const th = t => crypto.createHash('sha256').update(t).digest('hex');
function cookies(req) { const o = {}; for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()) } return o }
const isHttps = req => req.socket.encrypted || (TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
const ipOf = req => { // Azure adds the visitor's port ("1.2.3.4:5678"); drop it so sign-in throttling counts per address
  let ip = (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(ip) || /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(ip); return m ? m[1] : ip;
};
function sessionOf(req) {
  const t = cookies(req).sg_sid; if (!t) return null;
  const s = SQ.get.get(th(t)); if (!s) return null;
  const now = Date.now();
  if (now - s.seen > IDLE_H * 3600e3 || now - s.created > MAX_D * 864e5) { SQ.del.run(s.tok); return null }
  if (now - s.seen > 60e3) SQ.seen.run(now, s.tok);
  return s;
}
function newSession(req, res, u) {
  const t = crypto.randomBytes(32).toString('base64url'), now = Date.now();
  SQ.put.run(th(t), u, now, now, ipOf(req).slice(0, 60));
  res.setHeader('Set-Cookie', `sg_sid=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_D * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
const clearCookie = (req, res) => res.setHeader('Set-Cookie', `sg_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps(req) ? '; Secure' : ''}`);
setInterval(() => { const n = Date.now(); SQ.old.run(n - IDLE_H * 3600e3, n - MAX_D * 864e5) }, 3600e3);

/* ---------------- sign-in throttling ---------------- */
const fails = new Map();
const failKey = (req, u) => ipOf(req) + '|' + u;
function blocked(k) { const f = fails.get(k); if (!f) return false; if (Date.now() - f.t > 15 * 60e3) { fails.delete(k); return false } return f.n >= 8 }
function failed(k) { const f = fails.get(k); if (!f || Date.now() - f.t > 15 * 60e3) fails.set(k, { n: 1, t: Date.now() }); else f.n++ }
setInterval(() => { const n = Date.now(); for (const [k, f] of fails) if (n - f.t > 15 * 60e3) fails.delete(k) }, 600e3);

/* ---------------- helpers ---------------- */
const SEC = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' };
function send(res, status, obj) { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC }); res.end(b) }
class HttpErr extends Error { constructor(code, msg) { super(msg); this.code = code } }
async function readBody(req, limit) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpErr(413, 'Request too large'); chunks.push(c) }
  return Buffer.concat(chunks);
}
async function readJSON(req, limit) { const b = await readBody(req, limit || 5 * 1048576); if (!b.length) return {}; try { const j = JSON.parse(b.toString('utf8')); return j && typeof j === 'object' ? j : {} } catch (e) { throw new HttpErr(400, 'Invalid JSON') } }
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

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
function backupNow() { // full copy of the database file (attachments stay in data/files)
  let f = `erp-${stamp()}.sqlite`; for (let i = 2; fs.existsSync(path.join(C.BACKUP_DIR, f)); i++) f = `erp-${stamp()}-${i}.sqlite`;
  C.snapshotTo(path.join(C.BACKUP_DIR, f));
  const keep = +process.env.BACKUP_KEEP || 30;
  listBackups().slice(keep).forEach(x => fs.rmSync(path.join(C.BACKUP_DIR, x), { force: true }));
  return f;
}
const listBackups = () => fs.readdirSync(C.BACKUP_DIR).filter(f => /^erp-.*\.sqlite$/.test(f)).sort().reverse();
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
      for (const u of Object.values(D.users || {})) if (u && u.u) C.putUser({ ...u, mustChange: true }); // test passwords are not kept in use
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

/* ---------------- Zoho Books proxy (same as the Netlify _redirects file) ---------------- */
const ZDC = new Set(['com', 'eu', 'in', 'com.au', 'jp', 'ca', 'sa', 'ae']);
async function zohoProxy(req, res, p) {
  const m = /^\/zoho\/([a-z.]+)\/(.*)$/.exec(p); if (!m || !ZDC.has(m[1])) return send(res, 404, { error: 'Not found' });
  const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req, 5 * 1048576);
  const r = await fetch(`https://www.zohoapis.${m[1]}/${m[2]}${q}`, { method: req.method, body, headers: { ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}), ...(req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}) } });
  res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', ...SEC });
  res.end(Buffer.from(await r.arrayBuffer()));
}

/* ---------------- API ---------------- */
async function api(req, res, M, p, q) {
  if (p === '/api/health') return send(res, 200, { ok: true, server: true, rev: C.kv('rev', 0), mail: mail.enabled() ? 'server' : '' });
  if (p === '/api/info') { const g = C.getUser('gn'); return send(res, 200, { company: C.COMPANY, server: true, version: VERSION, fresh: !!(g && g.mustChange), mail: mail.enabled() ? 'server' : '' }) }
  if (M !== 'GET' && req.headers['x-sg-req'] !== '1') return send(res, 403, { error: 'Missing request header' }); // blocks cross-site form posts
  if (p === '/api/login' && M === 'POST') {
    const b = await readJSON(req, 65536), un = String(b.u || '').trim().toLowerCase().slice(0, 60), k = failKey(req, un);
    if (blocked(k)) return send(res, 429, { error: 'Too many failed attempts. Wait 15 minutes and try again.' });
    const U = C.getUser(un);
    if (!U || U.active === false || !C.checkPw(U, b.p || '')) { failed(k); C.tx(() => C.audit(null, 'Failed sign-in attempt for "' + un.slice(0, 40) + '" from ' + ipOf(req))); return send(res, 401, { error: 'Incorrect username or password, or the account is disabled.' }) }
    fails.delete(k);
    if (U.alg !== 'scrypt') C.tx(() => { const X = C.getUser(U.u); C.setPw(X, b.p); C.putUser(X) }); // upgrade old hash format
    newSession(req, res, U.u); C.tx(() => C.audit(U, 'Signed in')); C.broadcast();
    return send(res, 200, { me: C.pubUser(U) });
  }
  const S = sessionOf(req), U = S && C.getUser(S.u);
  if (!U || U.active === false) { if (S) SQ.del.run(S.tok); return send(res, 401, { error: 'Not signed in' }) }
  if (p === '/api/logout') { SQ.del.run(S.tok); clearCookie(req, res); C.tx(() => C.audit(U, 'Signed out')); return send(res, 200, { ok: true }) }
  if (p === '/api/me') return send(res, 200, { me: C.pubUser(U) });
  if (p === '/api/password' && M === 'POST') {
    const b = await readJSON(req, 65536), a = String(b.pw || '');
    if (a.length < 8 || !/\d/.test(a)) return send(res, 400, { error: 'Password must be at least 8 characters and include a number' });
    if (a === C.INIT_PW.admin || a === C.INIT_PW.staff || a === 'Admin@123' || a === 'ServeGas@123') return send(res, 400, { error: 'Choose a password different from the initial one' });
    if (!U.mustChange && !C.checkPw(U, b.cur || '')) return send(res, 400, { error: 'Current password is incorrect' });
    C.tx(() => { const X = C.getUser(U.u); C.setPw(X, a); X.mustChange = false; C.putUser(X); C.audit(X, 'Password changed') });
    SQ.delUserExcept.run(U.u, S.tok);
    return send(res, 200, { me: C.pubUser(C.getUser(U.u)) });
  }
  if (U.mustChange) return send(res, 403, { error: 'Please set a new password first (password change required)' });

  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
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
    const [c, r] = C.findRef(f.ref); if (!r || !C.canSee(U, c, r, C.ctx())) return send(res, 403, { error: 'Not permitted' });
    const fp = path.join(C.FILES_DIR, f.id); if (!fs.existsSync(fp)) return send(res, 404, { error: 'File is missing on the server' });
    const safeType = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain|text\/csv|application\/(vnd\.|msword|zip|octet-stream)[\w.+-]*)$/.test(f.type) ? f.type : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': safeType, 'Content-Length': fs.statSync(fp).size, 'Content-Disposition': `attachment; filename="${String(f.name).replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`, 'Cache-Control': 'private, no-store', ...SEC });
    return fs.createReadStream(fp).pipe(res);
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
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="ServeGas_ERP_backup_${stamp()}.json"`, 'Cache-Control': 'no-store', ...SEC });
      return res.end(body);
    }
    if (p === '/api/admin/backups') return send(res, 200, { files: listBackups() });
    if (M !== 'POST' && M !== 'PATCH') return send(res, 405, { error: 'Method not allowed' });
    const b = await readJSON(req, p === '/api/admin/restore' ? 300 * 1048576 : 1048576);
    if (p === '/api/users' && M === 'POST') {
      const u = String(b.u || '').trim().toLowerCase(), role = C.ROLES.includes(b.role) ? b.role : 'emp';
      if (!/^[a-z0-9._-]{3,30}$/.test(u)) return send(res, 400, { error: 'Username: 3–30 letters, numbers, dot, dash' });
      if (C.getUser(u)) return send(res, 400, { error: 'Username already exists' });
      if (b.emp && C.allUsers().some(x => x.emp === b.emp)) return send(res, 400, { error: 'This employee already has a login' });
      if (role !== 'admin' && !b.emp) return send(res, 400, { error: 'Link the user to an employee' });
      C.tx(() => { C.putUser(C.mkUser(u, b.emp || u, role, b.emp || '', C.INIT_PW.staff)); C.audit(U, `User created: ${u} (${role})`) });
      C.broadcast('users'); return send(res, 200, { ok: true });
    }
    const m = p.match(/^\/api\/users\/([a-z0-9._-]+)(\/reset)?$/);
    if (m) {
      const T = C.getUser(m[1]); if (!T) return send(res, 404, { error: 'No such user' });
      if (m[2]) { C.tx(() => { C.setPw(T, C.INIT_PW.staff); T.mustChange = true; C.putUser(T); C.audit(U, 'Password reset for ' + T.u) }); if (T.u !== U.u) SQ.delUser.run(T.u); C.broadcast('users'); return send(res, 200, { ok: true }) }
      const admins = C.allUsers().filter(x => x.role === 'admin' && x.active !== false);
      if (T.role === 'admin' && admins.length < 2 && ((b.role && b.role !== 'admin') || b.active === false)) return send(res, 400, { error: 'At least one active GN Master account is required' });
      if (T.u === U.u && b.active === false) return send(res, 400, { error: 'You cannot disable your own account' });
      C.tx(() => { if (b.role && C.ROLES.includes(b.role)) T.role = b.role; if ('active' in b) T.active = !!b.active; if ('mods' in b) T.mods = Array.isArray(b.mods) && b.mods.length ? b.mods.map(String).slice(0, 50) : null; C.putUser(T); C.audit(U, `User ${T.u} updated: ${JSON.stringify({ role: b.role, active: b.active, mods: b.mods })}`) });
      if (T.active === false) SQ.delUser.run(T.u);
      C.broadcast('users'); return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/backup-now') { const f = backupNow(); C.tx(() => C.audit(U, 'Server backup created: ' + f)); return send(res, 200, { file: f }) }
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
      if (lu) SQ.delUser.run(lu.u);
      C.broadcast('reload'); return send(res, 200, { ok: true, u: lu ? lu.u : '' });
    }
    if (p === '/api/admin/reset') {
      if (b.confirm !== 'RESET') return send(res, 400, { error: 'Type RESET to confirm' });
      const f = backupNow(); C.wipe(); C.tx(() => C.audit(U, 'All business data reset (a backup was saved first: ' + f + ')'));
      C.broadcast('reload'); return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/restore') {
      if (b.format === 'servegas-erp-server-backup' || b.format === 'servegas-erp-test-backup') { const f = backupNow(); restore(U, b); C.tx(() => C.audit(U, 'Previous data saved as ' + f)); return send(res, 200, { restored: true }) }
      return send(res, 200, C.importLegacy(U, b));
    }
  }
  return send(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname, M = req.method;
  try {
    if (p.startsWith('/api/')) return await api(req, res, M, p, u.searchParams);
    if (p.startsWith('/zoho/')) return await zohoProxy(req, res, p);
    if ((p === '/' || p === '/index.html') && (M === 'GET' || M === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...SEC });
      return M === 'HEAD' ? res.end() : fs.createReadStream(INDEX).pipe(res);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain', ...SEC }); res.end('Not found');
  } catch (e) {
    const code = e.code >= 400 && e.code < 600 ? e.code : 500;
    if (code === 500) console.error(new Date().toISOString(), M, p, e);
    if (!res.headersSent) send(res, code, { error: code === 500 ? 'Server error – please try again' : e.message }); else res.end();
  }
});
server.requestTimeout = 0; // live-update streams stay open
server.headersTimeout = 60000;

/* ---------------- background jobs ---------------- */
setInterval(() => C.deadlineJob(), 10 * 60e3); setTimeout(() => C.deadlineJob(), 5000);
function dailyBackup() { try { const last = listBackups()[0]; if (!last || Date.now() - fs.statSync(path.join(C.BACKUP_DIR, last)).mtimeMs > 20 * 3600e3) console.log('Automatic backup:', backupNow()); C.Q.audTrim.run() } catch (e) { console.error('backup', e) } }
setTimeout(dailyBackup, 30000); setInterval(dailyBackup, 3600e3);
mail.start();

server.listen(PORT, HOST, () => console.log(`ServeGas ERP server ${VERSION} on port ${PORT}  (data: ${C.DATA_DIR}${C.LIVE_FILE !== C.DB_FILE ? '; working copy: ' + C.LIVE_FILE : ''}; Microsoft 365 mail: ${mail.enabled() ? 'on' : 'off'})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); try { C.persist() } catch (e) { console.error('final save failed', e) } try { C.db.close() } catch (e) { } process.exit(0) });
