'use strict';
/* End-to-end check of the ERP server: npm test
   Starts a throw-away server with an empty database and walks through
   sign-in, forced password change, assignment flow between two people,
   permissions, attachments, admin actions, backup and restore. */
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');

const PORT = 3000 + Math.floor(Math.random() * 2000), BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-erp-test-'));
const LIVE = process.argv.includes('--live'); // Azure mode: database works on local disk, copied to DATA_DIR
const LIVE_DIR = LIVE ? fs.mkdtempSync(path.join(os.tmpdir(), 'sg-erp-live-')) : '';
const startServer = () => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(__dirname, 'server.js')], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, HOST: '127.0.0.1', LIVE_DB_DIR: LIVE_DIR, PERSIST_SECONDS: '1', M365_TENANT_ID: '', M365_CLIENT_ID: '', M365_CLIENT_SECRET: '' }, stdio: ['ignore', 'ignore', 'inherit'] });
let srv = startServer();
const waitUp = async () => { for (let i = 0; i < 80; i++) { try { await fetch(BASE + '/api/health'); return } catch (e) { await new Promise(r => setTimeout(r, 100)) } } throw new Error('server did not start') };

class Client {
  constructor() { this.cookie = '' }
  async req(p, { method, body, raw, headers, noHdr } = {}) {
    const h = { ...(noHdr ? {} : { 'X-SG-Req': '1' }), ...(this.cookie ? { Cookie: this.cookie } : {}), ...(headers || {}) };
    if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
    const r = await fetch(BASE + p, { method: method || (body !== undefined ? 'POST' : 'GET'), headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || ''; const j = ct.includes('json') ? await r.json() : await r.arrayBuffer();
    return { s: r.status, j };
  }
  async login(u, p) { return this.req('/api/login', { body: { u, p } }) }
  async ready(u, p0, p1) { let r = await this.login(u, p0); assert.equal(r.s, 200, u + ' login'); assert.equal(r.j.me.mustChange, true); r = await this.req('/api/password', { body: { pw: p1 } }); assert.equal(r.s, 200, JSON.stringify(r.j)); return this }
  state() { return this.req('/api/state?since=0').then(r => { assert.equal(r.s, 200); return r.j }) }
  ref(k) { return this.req('/api/seq/' + k, { method: 'POST' }).then(r => r.j.ref) }
  sync(ops) { return this.req('/api/sync', { body: { ops, audit: [] } }).then(r => { assert.equal(r.s, 200); return r.j }) }
}
const ok = m => console.log('  ✓ ' + m);

async function main() {
  console.log(LIVE ? 'Mode: Azure-style (live copy on local disk)' : 'Mode: normal');
  await waitUp();
  let r = await fetch(BASE + '/api/health').then(x => x.json()); assert.equal(r.server, true); ok('server answers /api/health');
  r = await fetch(BASE + '/').then(x => x.text()); assert.match(r, /SG_SERVER/); ok('serves index.html');

  const gn = new Client();
  r = await gn.login('gn', 'wrong'); assert.equal(r.s, 401); ok('wrong password refused');
  r = await gn.login('gn', 'Admin@123'); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true);
  r = await gn.req('/api/state'); assert.equal(r.s, 403); ok('first sign-in must change password before seeing data');
  r = await gn.req('/api/password', { body: { pw: 'ServeGas@123' } }); assert.equal(r.s, 400); ok('initial password cannot be reused');
  r = await gn.req('/api/password', { body: { pw: 'GnStrong#2026' } }); assert.equal(r.s, 200);
  let st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'emps')); assert.ok(!JSON.stringify(st.users).includes('hash')); ok('state loads; password hashes never sent');
  r = await gn.req('/api/sync', { body: { ops: [] }, noHdr: true }); assert.equal(r.s, 403); ok('requests without the ERP header are refused');

  const fathima = await new Client().ready('fathima', 'ServeGas@123', 'Fathima#2026');
  const asif = await new Client().ready('asif', 'ServeGas@123', 'Asif#20261');
  const absar = await new Client().ready('absar', 'ServeGas@123', 'Absar#2026');

  const tref = await fathima.ref('tasks'); assert.match(tref, /^TSK-0001$/);
  r = await fathima.sync([{ c: 'tasks', id: tref, set: { ref: tref, kind: 'wf', title: 'Collect supplier quotes', assignee: 'Asif Ahamed', status: 'Assigned – Awaiting Acknowledgement', priority: 'High', deadline: '2030-01-01', hist: [] } }]);
  assert.equal(r.applied, 1, JSON.stringify(r)); ok('Fathima assigns a task to Asif');
  st = await asif.state(); let t = st.recs.find(x => x.c === 'tasks' && x.id === tref); assert.ok(t); assert.equal(t.d.assignedByU, 'fathima'); ok('Asif sees it on his own computer');
  st = await absar.state(); assert.ok(!st.recs.some(x => x.c === 'tasks')); ok('Absar (not involved) does not see it');
  r = await asif.sync([{ c: 'tasks', id: tref, set: { status: 'In Progress', priority: 'Low' }, app: { hist: ['started'] } }]);
  st = await fathima.state(); t = st.recs.find(x => x.id === tref).d; assert.equal(t.status, 'In Progress'); assert.equal(t.priority, 'High'); assert.deepEqual(t.hist, ['started']); ok('Asif’s status flows back to Fathima; locked fields (priority) stay');
  { // every staff member can assign work to every other staff member, both directions
    const ajeeb = await new Client().ready('ajeeb', 'ServeGas@123', 'Ajeeb#2026');
    const pairs = [[asif, 'asif', 'Ajeeb Palliyali', ajeeb, 'mgmt'], [absar, 'absar', 'Asif Ahamed', asif, 'wf'], [ajeeb, 'ajeeb', 'Muhammed Absar', absar, 'mgmt'], [absar, 'absar', 'Fathima Mir', fathima, 'wf']];
    for (const [from, fu, to, toC, kind] of pairs) {
      const ref = await from.ref('tasks');
      r = await from.sync([{ c: 'tasks', id: ref, set: { ref, kind, title: 'Cross-team job ' + ref, assignee: to, status: 'Assigned – Awaiting Acknowledgement', priority: 'Medium', deadline: '2030-01-01', hist: [] } }]);
      assert.equal(r.applied, 1, fu + ' -> ' + to + ' ' + JSON.stringify(r));
      st = await toC.state(); t = st.recs.find(x => x.c === 'tasks' && x.id === ref); assert.ok(t, to + ' sees task from ' + fu); assert.equal(t.d.assignedByU, fu);
      await toC.sync([{ c: 'tasks', id: ref, set: { status: 'In Progress' } }]);
      st = await from.state(); assert.equal(st.recs.find(x => x.id === ref).d.status, 'In Progress', fu + ' sees status back');
    }
    ok('cross-team assignment works both ways (Asif → Ajeeb, Absar → Asif, Ajeeb → Absar, Absar → Fathima)');
  }
  r = await asif.sync([{ c: 'tasks', id: tref, del: true }]); assert.equal(r.rejected.length, 1); ok('only GN Master can delete');

  r = await asif.req(`/api/files?ref=${tref}&name=quote.pdf`, { body: Buffer.from('%PDF-1.4 test'), raw: true, headers: { 'Content-Type': 'application/pdf' } }); assert.equal(r.s, 200); const fid = r.j.id;
  r = await fathima.req('/api/files/' + fid); assert.equal(r.s, 200); assert.equal(Buffer.from(r.j).toString(), '%PDF-1.4 test');
  r = await absar.req('/api/files/' + fid); assert.equal(r.s, 403); ok('attachments upload, download, and stay private');

  r = await asif.req('/api/admin/backups'); assert.equal(r.s, 403); ok('admin pages need GN Master');
  r = await gn.req('/api/users', { body: { u: 'newbie', emp: 'Sidharth', role: 'emp' } }); assert.equal(r.s, 400); ok('one login per employee');
  const emp = (await gn.state()).recs.find(x => x.c === 'emps' && x.d.name === 'Absar' || x.c === 'emps' && x.d.name === 'Muhammed Absar');
  r = await gn.req('/api/admin/emp-rename', { body: { id: emp.id, name: 'Muhammed Absar K', u: 'absark' } }); assert.equal(r.s, 200); assert.equal(r.j.u, 'absark');
  r = await absar.req('/api/me'); assert.equal(r.s, 200); assert.equal(r.j.me.u, 'absark'); ok('rename employee + login; their session follows');

  r = await gn.req('/api/admin/backup-now', { body: {} }); assert.equal(r.s, 200); assert.match(r.j.file, /^erp-.*\.sqlite$/); ok('server backup file created');
  r = await gn.req('/api/admin/backup'); assert.equal(r.s, 200); const backup = r.j; assert.equal(backup.format, 'servegas-erp-server-backup');
  r = await gn.req('/api/admin/reset', { body: { confirm: 'RESET' } }); assert.equal(r.s, 200);
  st = await gn.state(); assert.ok(!st.recs.some(x => x.c === 'tasks')); ok('reset clears business data, logins stay');
  r = await gn.req('/api/admin/restore', { body: backup }); assert.equal(r.s, 200);
  st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'tasks' && x.id === tref)); ok('restore brings it back');
  r = await fathima.req('/api/me'); assert.equal(r.s, 401); r = await fathima.login('fathima', 'Fathima#2026'); assert.equal(r.s, 200); ok('others sign in again after restore');

  for (let i = 0; i < 8; i++) await new Client().login('salah', 'bad' + i);
  r = await new Client().login('salah', 'ServeGas@123'); assert.equal(r.s, 429); ok('repeated wrong passwords are blocked for 15 minutes');

  r = await gn.req('/api/users/asif', { method: 'PATCH', body: { active: false } }); assert.equal(r.s, 200);
  r = await asif.req('/api/state'); assert.equal(r.s, 401); ok('disabling a user signs them out at once');
  if (LIVE) { await new Promise(r => setTimeout(r, 1500)); assert.ok(fs.existsSync(path.join(DATA, 'erp.sqlite'))); ok('database copied to the data folder') }
  await new Promise(r => { srv.once('exit', r); srv.kill('SIGTERM') });
  if (LIVE) fs.rmSync(LIVE_DIR, { recursive: true, force: true }), fs.mkdirSync(LIVE_DIR); // a new Azure container starts with an empty local disk
  srv = startServer(); await waitUp();
  r = await gn.req('/api/me'); assert.equal(r.s, 200); st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'tasks' && x.id === tref)); ok('after a restart, data and sign-ins are still there');
  console.log('\nAll server checks passed.');
}
main().then(async () => { await new Promise(r => { srv.once('exit', r); srv.kill('SIGTERM') }); fs.rmSync(DATA, { recursive: true, force: true }); if (LIVE_DIR) fs.rmSync(LIVE_DIR, { recursive: true, force: true }) }, e => { console.error(e); srv.kill(); process.exit(1) });
