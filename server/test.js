'use strict';
/* End-to-end check of the ERP server: npm test
   Starts a throw-away server with an empty database and walks through
   sign-in, forced password change, assignment flow between two people,
   permissions, attachments, admin actions, backup and restore.
   With --live it runs the way it runs on Azure (database on local disk, copied to DATA_DIR) and
   also checks the hand-over from an old to a new server and recovery from a damaged saved copy. */
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto'), assert = require('node:assert/strict');

const PORT = 3000 + Math.floor(Math.random() * 600); // up to PORT + 7 is used; fetch refuses ports 3659, 4045 and 4190 ("bad port")
let BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-erp-test-'));
const LIVE = process.argv.includes('--live'); // Azure mode: database works on local disk, copied to DATA_DIR
const STAFF_PW = 'Staff#Temp2026'; // INIT_STAFF_PASSWORD for this run
const SERVER = ['--disable-warning=ExperimentalWarning', path.join(__dirname, 'server.js')];
const TEMP = [DATA], PROCS = [];
const tmpDir = p => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); TEMP.push(d); return d };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function startServer(port = PORT) { // in Azure mode every start gets an empty local disk, like a new Azure container
  const s = spawn(process.execPath, SERVER, { env: { ...process.env, PORT: String(port), DATA_DIR: DATA, HOST: '127.0.0.1', LIVE_DB_DIR: LIVE ? tmpDir('sg-erp-live-') : '', PERSIST_SECONDS: '1', LEASE_SECONDS: '3', INIT_ADMIN_PASSWORD: '', INIT_STAFF_PASSWORD: STAFF_PW, WEBSITE_SITE_NAME: '', NODE_ENV: '', TRUST_PROXY: '', M365_TENANT_ID: '', M365_CLIENT_ID: '', M365_CLIENT_SECRET: '' }, stdio: ['ignore', 'ignore', 'inherit'] });
  PROCS.push(s); return s;
}
const stop = s => new Promise(r => { if (s.exitCode !== null || s.signalCode !== null) return r(); s.once('exit', r); s.kill('SIGTERM') });
const health = base => fetch(base + '/api/health').then(x => x.json());
async function waitUp(base = BASE) { for (let i = 0; i < 100; i++) { try { return await health(base) } catch (e) { await sleep(100) } } throw new Error('server did not start at ' + base) }
async function waitReady(base = BASE) { for (let i = 0; i < 300; i++) { try { if ((await health(base)).ready) return } catch (e) { } await sleep(100) } throw new Error('server at ' + base + ' did not open the database') }
let srv = startServer();

class Client {
  constructor() { this.cookie = '' }
  async req(p, { method, body, raw, headers, noHdr, base } = {}) {
    const h = { ...(noHdr ? {} : { 'X-SG-Req': '1' }), ...(this.cookie ? { Cookie: this.cookie } : {}), ...(headers || {}) };
    if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
    const r = await fetch((base || BASE) + p, { method: method || (body !== undefined ? 'POST' : 'GET'), headers: h, body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined });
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

/* Mail sign-in without a secret, with Microsoft's endpoints faked: the managed identity's token becomes the client assertion */
async function managedIdentitySignIn() {
  const env = { DATA_DIR: tmpDir('sg-erp-mail-'), M365_TENANT_ID: 'servegas-tenant', M365_CLIENT_ID: 'mail-app', M365_CLIENT_SECRET: '', M365_MI_CLIENT_ID: '', IDENTITY_ENDPOINT: 'http://identity.test/msi/token', IDENTITY_HEADER: 'header-value' };
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]])), realFetch = global.fetch, calls = [];
  Object.assign(process.env, env);
  global.fetch = async (url, opt = {}) => { calls.push({ url: String(url), opt }); return new Response(JSON.stringify(String(url).startsWith('http://identity.test/') ? { access_token: 'identity-token' } : { access_token: 'graph-token', expires_in: 3600 }), { status: 200 }) };
  try {
    const mail = require('./mail');
    assert.equal(mail.enabled(), true); assert.equal(mail.mode(), 'managed identity');
    assert.equal(await mail.token(), 'graph-token');
    const [id, tk] = calls; assert.equal(calls.length, 2);
    assert.equal(new URL(id.url).searchParams.get('resource'), 'api://AzureADTokenExchange'); assert.equal(id.opt.headers['X-IDENTITY-HEADER'], 'header-value');
    assert.equal(tk.url, 'https://login.microsoftonline.com/servegas-tenant/oauth2/v2.0/token');
    const b = new URLSearchParams(tk.opt.body);
    assert.equal(b.get('client_id'), 'mail-app'); assert.equal(b.get('client_assertion'), 'identity-token'); assert.equal(b.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'); assert.equal(b.has('client_secret'), false);
  } finally {
    global.fetch = realFetch;
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  ok('mail sign-in without a secret: managed identity token → federated client assertion → Graph token');
}

/* "Forgot password" with Microsoft 365 connected: a server whose Graph calls are faked (preloaded fetch stub) */
async function forgotWithMail() {
  const dir = tmpDir('sg-erp-forgot-'), outbox = path.join(dir, 'outbox.json'), stub = path.join(dir, 'fake-graph.js');
  fs.writeFileSync(stub, `const fs = require('fs'), real = global.fetch;
global.fetch = async (url, opt = {}) => { url = String(url);
  if (url.startsWith('https://login.microsoftonline.com/')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
  if (url.startsWith('https://graph.microsoft.com/')) { const o = fs.existsSync(${JSON.stringify(outbox)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(outbox)})) : []; o.push({ url, body: JSON.parse(opt.body || '{}') }); fs.writeFileSync(${JSON.stringify(outbox)}, JSON.stringify(o)); return new Response(null, { status: 202 }) }
  return real(url, opt) };`);
  const port = PORT + 5, base = `http://127.0.0.1:${port}`;
  const s = spawn(process.execPath, ['--require', stub, ...SERVER], { env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), HOST: '127.0.0.1', LIVE_DB_DIR: '', INIT_ADMIN_PASSWORD: '', INIT_STAFF_PASSWORD: STAFF_PW, WEBSITE_SITE_NAME: '', NODE_ENV: '', RESET_LOGINS: '', M365_TENANT_ID: 'tenant', M365_CLIENT_ID: 'app', M365_CLIENT_SECRET: 'secret', COMPANY_MAILBOX: '', RESET_MAIL_TO: '' }, stdio: ['ignore', 'ignore', 'inherit'] });
  PROCS.push(s);
  try {
    await waitReady(base);
    const sal = new Client(); let r = await sal.req('/api/login', { body: { u: 'salah', p: STAFF_PW }, base }); assert.equal(r.s, 200);
    r = await sal.req('/api/password', { body: { pw: 'Salah#Mine1' }, base }); assert.equal(r.s, 200);
    r = await new Client().req('/api/forgot', { body: { who: 'Muhammad Salah' }, base }); assert.equal(r.s, 200);
    const sent = JSON.parse(fs.readFileSync(outbox, 'utf8')); assert.equal(sent.length, 1);
    assert.ok(sent[0].url.includes('/users/contact%40servegas.qa/sendMail')); const m = sent[0].body.message;
    assert.equal(m.toRecipients[0].emailAddress.address, 'contact@servegas.qa'); assert.ok(/Username: salah/.test(m.body.content));
    const temp = /Temporary password: (\S+)/.exec(m.body.content)[1];
    r = await new Client().req('/api/login', { body: { u: 'salah', p: 'Salah#Mine1' }, base }); assert.equal(r.s, 200); // old one still works…
    r = await new Client().req('/api/login', { body: { u: 'salah', p: temp }, base }); assert.equal(r.s, 401); // …and using it cancels the emailed one
    r = await new Client().req('/api/forgot', { body: { who: 'salah' }, base }); assert.equal(r.s, 200);
    const temp2 = /Temporary password: (\S+)/.exec(JSON.parse(fs.readFileSync(outbox, 'utf8'))[1].body.message.body.content)[1];
    const c = new Client(); r = await c.req('/api/login', { body: { u: 'salah', p: temp2 }, base }); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true);
    r = await c.req('/api/password', { body: { pw: 'Salah#New22' }, base }); assert.equal(r.s, 200);
    r = await new Client().req('/api/login', { body: { u: 'salah', p: 'Salah#New22' }, base }); assert.equal(r.s, 200);
    r = await new Client().req('/api/login', { body: { u: 'salah', p: temp2 }, base }); assert.equal(r.s, 401);
    ok('"Forgot password": username + temporary password emailed to contact@servegas.qa; it signs in once with a forced change; the old password works until then');
  } finally { await stop(s) }
}

/* Replies to allocated emails and staff mails with contact@ in CC (Graph inbox faked from a JSON file) */
async function threadMail() {
  const dir = tmpDir('sg-erp-thread-'), inbox = path.join(dir, 'inbox.json'), stub = path.join(dir, 'fake-graph.js');
  fs.writeFileSync(inbox, '[]');
  fs.writeFileSync(stub, `const fs = require('fs'), real = global.fetch;
global.fetch = async (url, opt = {}) => { url = String(url);
  if (url.startsWith('https://login.microsoftonline.com/')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
  if (/graph.microsoft.com.*attachments/.test(url)) return new Response(JSON.stringify({ value: [{ name: 'Quotation.pdf', size: 9, contentType: 'application/pdf' }] }), { status: 200 });
  if (url.startsWith('https://graph.microsoft.com/')) return new Response(JSON.stringify({ value: JSON.parse(fs.readFileSync(${JSON.stringify(inbox)}, 'utf8')) }), { status: 200 });
  return real(url, opt) };`);
  const port = PORT + 6, base = `http://127.0.0.1:${port}`, at = n => new Date(Date.now() - (10 - n) * 60000).toISOString();
  const msg = (n, conv, from, name, subject, to, cc) => ({ id: 'm' + n, conversationId: conv, internetMessageId: `<m${n}@x>`, subject, from: { emailAddress: { address: from, name } }, toRecipients: to.map(a => ({ emailAddress: { address: a } })), ccRecipients: (cc || []).map(a => ({ emailAddress: { address: a } })), receivedDateTime: at(n), body: { content: subject + ' body' }, hasAttachments: false, webLink: '' });
  const put = L => fs.writeFileSync(inbox, JSON.stringify(L));
  const s = spawn(process.execPath, ['--require', stub, ...SERVER], { env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), HOST: '127.0.0.1', LIVE_DB_DIR: '', INIT_ADMIN_PASSWORD: '', INIT_STAFF_PASSWORD: STAFF_PW, WEBSITE_SITE_NAME: '', NODE_ENV: '', RESET_LOGINS: '', M365_TENANT_ID: 'tenant', M365_CLIENT_ID: 'app', M365_CLIENT_SECRET: 'secret', COMPANY_MAILBOX: '' }, stdio: ['ignore', 'ignore', 'inherit'] });
  PROCS.push(s);
  try {
    await waitReady(base);
    const login = async (u, pw) => { const c = new Client(); let r = await c.req('/api/login', { body: { u, p: STAFF_PW }, base }); assert.equal(r.s, 200); r = await c.req('/api/password', { body: { pw }, base }); assert.equal(r.s, 200); return c };
    const fa = await login('fathima', 'Fathima#Mine1'), as = await login('asif', 'Asif#Mine12');
    const st = async c => (await c.req('/api/state?since=0', { base })).j, E = (S, id) => (S.recs.find(x => x.c === 'eml' && x.d.msgId === id) || {}).d;
    const m1 = msg(1, 'A', 'buyer@customer.example', 'Buyer', 'RFQ gas detectors', ['contact@servegas.qa']);
    put([m1]); let r = await fa.req('/api/mail/sync', { body: {}, base }); assert.equal(r.s, 200); assert.equal(r.j.added, 1);
    let S = await st(fa); const root = E(S, 'm1'); assert.equal(root.status, 'New / Unprocessed');
    const tk = (await fa.req('/api/seq/tasks', { method: 'POST', base })).j.ref;
    r = await fa.req('/api/sync', { body: { ops: [{ c: 'tasks', id: tk, set: { kind: 'wf', title: root.subject, assignee: 'Asif Ahamed', status: 'Completed', review: 'Approved', completedAt: at(1), emlRef: root.ref, hist: [], ev: [] } }, { c: 'eml', id: root.ref, set: { taskRef: tk, assignee: 'Asif Ahamed', status: 'Completed', allocByU: 'fathima' } }], audit: [] }, base });
    assert.equal(r.j.applied, 2, JSON.stringify(r.j));
    put([m1, msg(2, 'A', 'buyer@customer.example', 'Buyer', 'RE: RFQ gas detectors', ['contact@servegas.qa']),
      msg(3, 'B', 'asif@servegas.qa', 'Asif Ahamed', 'Quotation QUO-0009', ['buyer2@other.example'], ['contact@servegas.qa']),
      msg(4, 'C', 'asif@servegas.qa', 'Asif Ahamed', 'Please allocate this to Leogin', ['contact@servegas.qa']),
      msg(5, 'B', 'buyer2@other.example', 'Buyer Two', 'RE: Quotation QUO-0009', ['asif@servegas.qa'], ['contact@servegas.qa']),
      msg(6, 'A', 'asif@servegas.qa', 'Asif Ahamed', 'RE: RFQ gas detectors – our offer', ['buyer@customer.example'], ['contact@servegas.qa']),
      msg(7, 'D', 'asif@servegas.qa', 'Asif Ahamed', 'FW: enquiry from a friend', ['jithu@servegas.qa'], ['contact@servegas.qa']),
      msg(8, 'E', 'new@lead.example', 'New Lead', 'Enquiry nitrogen generator', ['contact@servegas.qa'])]);
    r = await fa.req('/api/mail/sync', { body: {}, base }); assert.equal(r.j.added, 7);
    S = await st(fa); const t = S.recs.find(x => x.id === tk).d, e = n => E(S, 'm' + n);
    assert.equal(e(2).status, 'Linked to thread'); assert.equal(e(2).parentRef, root.ref); assert.equal(e(2).assignee, 'Asif Ahamed'); assert.equal(e(2).linkTask, tk);
    assert.equal(t.status, 'Rejected / Reopened'); assert.equal(t.newReply, e(2).ref); assert.ok(t.hist.some(h => /reply received from Buyer/.test(h)));
    assert.equal(E(S, 'm1').status, 'Assigned');
    ok('a reply to an allocated email joins its task (not Unprocessed); the completed task is reopened');
    assert.equal(e(6).status, 'Linked to thread'); assert.equal(e(6).linkKind, 'staff'); assert.ok(t.hist.some(h => /mail sent by Asif Ahamed/.test(h))); assert.ok(!t.stage);
    assert.equal(e(3).status, 'Filed'); assert.equal(e(3).folder, 'Sent by our staff'); assert.ok(S.recs.find(x => x.id === 'mfold').d.v.includes('Sent by our staff'));
    assert.equal(e(5).status, 'Filed'); assert.equal(e(5).folder, 'Sent by our staff'); assert.equal(e(5).parentRef, e(3).ref);
    ok('staff mails with contact@ in CC: recorded on the task of their conversation (the step does not move without an approved quotation), otherwise filed in “Sent by our staff” (with replies to them)');
    assert.equal(e(4).status, 'New / Unprocessed'); assert.equal(e(7).status, 'New / Unprocessed'); assert.equal(e(8).status, 'New / Unprocessed');
    ok('new customer mails, staff mails addressed To contact@ and forwards still come to Unprocessed');
    const N = (await st(as)).recs.filter(x => x.c === 'notes').map(x => x.d.text).join('\n');
    assert.match(N, /New reply on .* from Buyer/);
    const sf = await login('saffdar', 'Saffdar#Mine1'), qr = (await as.req('/api/seq/quo', { method: 'POST', base })).j.ref, sq = async (c, set) => { const x = await c.req('/api/sync', { body: { ops: [{ c: 'quo', id: qr, set }], audit: [] }, base }); assert.equal(x.j.applied, 1, JSON.stringify(x.j)) };
    await sq(as, { ref: qr, taskRef: tk, by: 'Asif Ahamed', client: 'Buyer', value: 500, status: 'Submitted for Approval', hist: [] }); await sq(sf, { status: 'Approved and Ready for Submission' });
    const out = (n, name) => ({ ...msg(n, 'A', 'asif@servegas.qa', 'Asif Ahamed', 'RE: RFQ gas detectors – our quotation', ['buyer@customer.example'], ['contact@servegas.qa']), hasAttachments: name });
    put([out(9, false)]); await fa.req('/api/mail/sync', { body: {}, base }); S = await st(fa); assert.equal(S.recs.find(x => x.id === qr).d.status, 'Approved and Ready for Submission');
    put([out(10, true)]); await fa.req('/api/mail/sync', { body: {}, base }); S = await st(fa); assert.equal(S.recs.find(x => x.id === qr).d.status, 'Submitted'); assert.equal(S.recs.find(x => x.id === tk).d.stage, 'Quotation sent to customer');
    ok('an approved quotation mailed to the customer with its file marks quotation and task as sent; a mail without a file does not');
  } finally { await stop(s) }
}

/* The step block is kept twice (server and browser test backend): both must be the same text */
function sameSteps() {
  const cut = f => { const m = /\/\* ---- task steps \(v29\)[\s\S]*?end of task steps ---- \*\//.exec(fs.readFileSync(path.join(__dirname, f), 'utf8')); assert.ok(m, f); return m[0] };
  assert.equal(cut('core.js'), cut('../index.html')); ok('the task step rules are identical in the server and in the test version');
}

/* Estimation → review with price → one approval → sent → waiting → won, seen from both people */
async function stepFlow(asif, fathima, absar) {
  const TS0 = 'Assigned – Awaiting Acknowledgement', PENDING = 'Submitted for Approval', APPROVED = 'Approved and Ready for Submission', q0 = 'Muhammed Absar';
  const get = async (c, id) => ((await fathima.state()).recs.find(x => x.c === c && x.id === id) || {}).d;
  const make = async () => { const ref = await fathima.ref('tasks'); const r = await fathima.sync([{ c: 'tasks', id: ref, set: { ref, kind: 'wf', title: 'RFQ ' + ref, assignee: q0, status: TS0, priority: 'High', deadline: '2030-01-01', hist: [] } }]); assert.equal(r.applied, 1); return ref };
  const price = async t => { const ref = await absar.ref('quo'); const r = await absar.sync([{ c: 'quo', id: ref, set: { ref, taskRef: t, by: q0, client: 'QatarEnergy', subject: 'Detectors', value: 125000, currency: 'QAR', status: PENDING, version: 1, hist: [] } }]); assert.equal(r.applied, 1, JSON.stringify(r)); return ref };
  const set = (c, k, id, s) => c.sync([{ c: k, id, set: s }]);
  const tk = await make(), qu = await price(tk);
  let t = await get('tasks', tk), r; assert.equal(t.status, 'Pending Review'); assert.equal(t.quoRef, qu); assert.equal(t.quoVal, 125000); assert.equal(t.quoAppr, 'Asif Ahamed');
  r = await set(fathima, 'tasks', tk, { status: 'Completed', review: 'Approved' }); assert.equal(r.applied, 0); assert.match(r.rejected[0].reason, /waiting for approval by Asif/);
  r = await set(absar, 'quo', qu, { status: 'Submitted' }); assert.equal(r.applied, 0);
  r = await set(asif, 'quo', qu, { status: 'Returned for Correction', returnNote: 'Check the freight' }); assert.equal(r.applied, 1, JSON.stringify(r));
  t = await get('tasks', tk); assert.equal(t.status, 'Rejected / Reopened'); assert.equal(t.stage, ''); assert.ok(t.comments.some(c => /freight/.test(c.text)));
  ok('submitting the price sends task and quotation to the approver together; a return brings both back with the comment');
  r = await set(absar, 'quo', qu, { status: PENDING, value: 130000 }); assert.equal(r.applied, 1, JSON.stringify(r)); assert.equal((await get('tasks', tk)).quoVal, 130000);
  r = await set(asif, 'quo', qu, { status: APPROVED }); assert.equal(r.applied, 1);
  t = await get('tasks', tk); assert.equal(t.stage, 'Approved'); assert.equal(t.status, 'In Progress'); assert.equal(t.approvedBy, 'Asif Ahamed');
  r = await set(absar, 'tasks', tk, { stage: 'Waiting for customer reply' }); assert.equal(r.applied, 0);
  r = await set(fathima, 'tasks', tk, { status: 'Completed' }); assert.equal(r.applied, 0);
  ok('one approval moves the task to “Approved”; it can neither skip a step nor be completed there');
  r = await set(absar, 'quo', qu, { status: 'Submitted', submitted: '2026-12-24' }); assert.equal(r.applied, 1, JSON.stringify(r)); t = await get('tasks', tk); assert.equal(t.stage, 'Quotation sent to customer'); assert.equal(t.sentAt, '2026-12-24');
  r = await set(absar, 'quo', qu, { status: 'Under Customer Review' }); assert.equal(r.applied, 1); assert.equal((await get('tasks', tk)).stage, 'Waiting for customer reply');
  r = await set(absar, 'quo', qu, { status: 'Won', po: 'PO-77', orderValue: 128000 }); assert.equal(r.applied, 1, JSON.stringify(r));
  t = await get('tasks', tk); assert.equal(t.status, 'Completed'); assert.equal(t.outcome, 'Won'); assert.ok(t.ev.some(e => e.a === 'won' && /PO-77/.test(e.note)));
  ok('sent → waiting → won on the quotation moves the task each time and completes it');
}

/* A database from v28 with tasks at every stage */
async function stepMigration() {
  const { DatabaseSync } = require('node:sqlite'), dir = tmpDir('sg-erp-steps-'), port = PORT + 7, base = `http://127.0.0.1:${port}`;
  const start = async () => { const s = spawn(process.execPath, SERVER, { env: { ...process.env, PORT: String(port), DATA_DIR: dir, HOST: '127.0.0.1', LIVE_DB_DIR: '', INIT_ADMIN_PASSWORD: '', INIT_STAFF_PASSWORD: STAFF_PW, WEBSITE_SITE_NAME: '' }, stdio: ['ignore', 'ignore', 'inherit'] }); PROCS.push(s); await waitReady(base); return s };
  let s = await start(); await stop(s);
  const T = (n, d) => ['tasks', 'TSK-' + n, { ref: 'TSK-' + n, kind: 'wf', title: 'T' + n, assignee: 'Muhammed Absar', assignedByU: 'fathima', deadline: '2026-01-01', hist: ['old note'], ...d }], Qo = (n, status, d) => ['quo', 'QUO-' + n, { ref: 'QUO-' + n, by: 'Muhammed Absar', status, value: 1000, approver: 'Asif Ahamed', hist: [], ...d }];
  const SENT = 'Quotation sent to customer', WAIT = 'Waiting for customer reply';
  const db = new DatabaseSync(path.join(dir, 'erp.sqlite')); db.exec("DELETE FROM kv WHERE k='mig:step29'"); let rev = 900000;
  for (const [c, id, d] of [T(1, { status: 'In Progress', stage: SENT, stageAt: '2026-12-01T08:00:00Z' }), T(2, { status: 'In Progress', stage: WAIT, quoRef: 'QUO-2' }), Qo(2, 'Approved and Ready for Submission'),
    T(3, { status: 'In Progress', stage: SENT, quoRef: 'QUO-3' }), Qo(3, 'Submitted for Approval'), T(4, { status: 'Pending Review' }), Qo(4, 'Approved and Ready for Submission', { taskRef: 'TSK-4' }), T(5, { status: 'In Progress', quoRef: 'QUO-5' }), Qo(5, 'Won'), T(6, { status: 'Completed', stage: '', quoRef: 'QUO-6' }), Qo(6, 'Submitted'), T(7, { status: 'In Progress', stage: 'Estimation in progress' })])
    db.prepare('INSERT INTO rec (coll,id,rev,data) VALUES (?,?,?,?)').run(c, id, ++rev, JSON.stringify(d));
  db.close(); s = await start();
  try {
    const c = new Client(); let r = await c.req('/api/login', { body: { u: 'fathima', p: STAFF_PW }, base }); assert.equal(r.s, 200); await c.req('/api/password', { body: { pw: 'Fathima#Mine1' }, base });
    const S = (await c.req('/api/state?since=0', { base })).j.recs, g = id => S.find(x => x.id === id).d, is = (n, status, stage) => { const t = g('TSK-' + n); assert.deepEqual([t.status, t.stage || ''], [status, stage], 'TSK-' + n); assert.equal(t.hist[0], 'old note'); return t };
    assert.equal(is(1, 'In Progress', SENT).sentOld.at, '2026-12-01T08:00:00Z');
    is(2, 'In Progress', WAIT); assert.equal(g('QUO-2').status, 'Under Customer Review');
    assert.ok(is(3, 'Pending Review', '').sentOld); assert.equal(g('QUO-3').status, 'Submitted for Approval');
    is(4, 'In Progress', 'Approved'); assert.equal(g('TSK-4').quoRef, 'QUO-4'); is(5, 'Completed', ''); is(6, 'Completed', ''); is(7, 'In Progress', 'Estimation in progress');
    ok('tasks from v28 at every stage land on the right step; none is lost, notes stay, tasks marked as sent without a price keep their place');
  } finally { await stop(s) }
}

async function main() {
  console.log(LIVE ? 'Mode: Azure-style (live copy on local disk)' : 'Mode: normal');
  const bad = spawn(process.execPath, SERVER, { env: { ...process.env, PORT: String(PORT + 2), DATA_DIR: tmpDir('sg-erp-bad-'), WEBSITE_SITE_NAME: 'erp-test', INIT_ADMIN_PASSWORD: '', INIT_STAFF_PASSWORD: 'ServeGas@123' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errText = ''; bad.stderr.on('data', d => { errText += d });
  assert.equal(await new Promise(r => bad.once('close', r)), 1); assert.match(errText, /INIT_ADMIN_PASSWORD/); assert.match(errText, /INIT_STAFF_PASSWORD/);
  ok('a production server will not start with missing or published first-time passwords');
  if (!LIVE) await managedIdentitySignIn();

  await waitReady();
  let r = await health(BASE); assert.equal(r.server, true); ok('server answers /api/health');
  let page = await fetch(BASE + '/', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.match(await page.text(), /SG_SERVER/); assert.equal(page.headers.get('content-encoding'), 'gzip');
  assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'self'/); assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  page = await fetch(BASE + '/', { headers: { 'If-None-Match': page.headers.get('etag') } }); assert.equal(page.status, 304); ok('serves index.html compressed, cacheable, with security headers');
  r = await fetch(BASE + '/api/info').then(x => x.json()); assert.equal(r.fresh, false); ok('the sign-in page does not show the published passwords once real ones are set');

  const gn = new Client();
  r = await gn.login('gn', 'wrong'); assert.equal(r.s, 401); ok('wrong password refused');
  r = await gn.login('gn', 'Admin@123'); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true);
  r = await gn.req('/api/state'); assert.equal(r.s, 403); ok('first sign-in must change password before seeing data');
  r = await gn.req('/api/password', { body: { pw: 'ServeGas@123' } }); assert.equal(r.s, 400); ok('initial password cannot be reused');
  r = await gn.req('/api/password', { body: { pw: 'GnStrong#2026' } }); assert.equal(r.s, 200);
  let st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'emps')); assert.ok(!JSON.stringify(st.users).includes('hash')); ok('state loads; password hashes never sent');
  r = await gn.req('/api/sync', { body: { ops: [] }, noHdr: true }); assert.equal(r.s, 403); ok('requests without the ERP header are refused');

  const fathima = await new Client().ready('fathima', STAFF_PW, 'Fathima#2026');
  const asif = await new Client().ready('asif', STAFF_PW, 'Asif#20261');
  const absar = await new Client().ready('absar', STAFF_PW, 'Absar#2026');

  const tref = await fathima.ref('tasks'); assert.match(tref, /^TSK-0001$/);
  r = await fathima.sync([{ c: 'tasks', id: tref, set: { ref: tref, kind: 'wf', title: 'Collect supplier quotes', assignee: 'Asif Ahamed', status: 'Assigned – Awaiting Acknowledgement', priority: 'High', deadline: '2030-01-01', hist: [] } }]);
  assert.equal(r.applied, 1, JSON.stringify(r)); ok('Fathima assigns a task to Asif');
  st = await asif.state(); let t = st.recs.find(x => x.c === 'tasks' && x.id === tref); assert.ok(t); assert.equal(t.d.assignedByU, 'fathima'); ok('Asif sees it on his own computer');
  for (const stage of ['Estimation submitted', 'Quotation sent to customer', 'Waiting for customer reply', 'Approved']) { r = await asif.sync([{ c: 'tasks', id: tref, set: { stage } }]); assert.equal(r.applied, 0); assert.match(r.rejected[0].reason, /earlier steps/) }
  ok('no task step can be skipped: “sent” and “waiting” are refused before the price is approved, also from an older page');
  st = await absar.state(); assert.ok(!st.recs.some(x => x.c === 'tasks')); ok('Absar (not involved) does not see it');
  r = await asif.sync([{ c: 'tasks', id: tref, set: { status: 'In Progress', priority: 'Low' }, app: { hist: ['started'] } }]);
  st = await fathima.state(); t = st.recs.find(x => x.id === tref).d; assert.equal(t.status, 'In Progress'); assert.equal(t.priority, 'High'); assert.deepEqual(t.hist, ['started']); ok('Asif’s status flows back to Fathima; locked fields (priority) stay');
  sameSteps(); await stepFlow(asif, fathima, absar);
  { // every staff member can assign work to every other staff member, both directions
    const ajeeb = await new Client().ready('ajeeb', STAFF_PW, 'Ajeeb#2026');
    const pairs = [[asif, 'asif', 'Ajeeb Palliyali', ajeeb, 'mgmt'], [absar, 'absar', 'Asif Ahamed', asif, 'wf'], [ajeeb, 'ajeeb', 'Muhammed Absar', absar, 'mgmt'], [absar, 'absar', 'Fatima Mir', fathima, 'wf']];
    for (const [from, fu, to, toC, kind] of pairs) {
      const ref = await from.ref('tasks');
      r = await from.sync([{ c: 'tasks', id: ref, set: { ref, kind, title: 'Cross-team job ' + ref, assignee: to, status: 'Assigned – Awaiting Acknowledgement', priority: 'Medium', deadline: '2030-01-01', hist: [] } }]);
      assert.equal(r.applied, 1, fu + ' -> ' + to + ' ' + JSON.stringify(r));
      st = await toC.state(); t = st.recs.find(x => x.c === 'tasks' && x.id === ref); assert.ok(t, to + ' sees task from ' + fu); assert.equal(t.d.assignedByU, fu);
      await toC.sync([{ c: 'tasks', id: ref, set: { status: 'In Progress' } }]);
      st = await from.state(); assert.equal(st.recs.find(x => x.id === ref).d.status, 'In Progress', fu + ' sees status back');
    }
    ok('cross-team assignment works both ways (Asif → Ajeeb, Absar → Asif, Ajeeb → Absar, Absar → Fathima)');
    { // v37: Ajeeb (Accounts & Operations) reads everybody's records but changes only the ones he could change before
      const q = await absar.ref('quo'), e = await fathima.ref('enq'), dr = await fathima.ref('tasks'), pm = await absar.ref('eml');
      r = await absar.sync([{ c: 'quo', id: q, set: { ref: q, customer: 'View Co', by: 'Muhammed Absar', value: 5000, status: 'Draft', hist: [] } }, { c: 'eml', id: pm, set: { ref: pm, box: 'absar', subject: 'Private mail', status: 'New / Unprocessed', hist: [] } }]); assert.equal(r.applied, 2, JSON.stringify(r));
      r = await fathima.sync([{ c: 'enq', id: e, set: { ref: e, customer: 'View Co', assignee: 'Muhammed Absar', dept: 'Projects', status: 'Allocated', hist: [] } }, { c: 'tasks', id: dr, set: { ref: dr, kind: 'wf', draft: true, title: 'Unsent draft', assignee: 'Muhammed Absar', hist: [] } }]); assert.equal(r.applied, 2, JSON.stringify(r));
      const has = (x, id) => x.recs.some(y => y.id === id);
      st = await ajeeb.state(); assert.ok(has(st, q) && has(st, e) && has(st, tref)); assert.ok(!has(st, pm) && !has(st, dr)); ok('Ajeeb sees everybody’s tasks, enquiries and quotations, but no personal mailbox and no unsent draft');
      r = await ajeeb.sync([{ c: 'quo', id: q, set: { value: 1 } }, { c: 'enq', id: e, set: { status: 'Closed' } }, { c: 'tasks', id: tref, set: { status: 'Completed' } }]); assert.equal(r.applied, 0); assert.equal(r.rejected.length, 3); ok('Ajeeb cannot change those records');
      const up = await fetch(BASE + '/api/files?ref=' + q + '&name=a.pdf', { method: 'POST', headers: { 'X-SG-Req': '1', Cookie: absar.cookie, 'Content-Type': 'application/pdf' }, body: 'x' }).then(x => x.json()); assert.ok(up.id, JSON.stringify(up));
      assert.equal((await ajeeb.req('/api/files/' + up.id)).s, 200); assert.equal((await ajeeb.req('/api/files?ref=' + q + '&name=b.pdf', { method: 'POST', body: 'x', raw: true })).s, 403); ok('Ajeeb can open a document of a colleague’s quotation, not add one');
      const leo = await new Client().ready('amal', STAFF_PW, 'Amal#20261'); st = await leo.state(); assert.ok(!has(st, q) && !has(st, e)); ok('other staff still see only their own work');
      const saf = await new Client().ready('saffdar', STAFF_PW, 'Saffdar#2026'), e2 = await fathima.ref('enq');
      await fathima.sync([{ c: 'enq', id: e2, set: { ref: e2, customer: 'Outside Co', assignee: 'Jithu Bhaskar', dept: 'Proposal', status: 'Allocated', hist: [] } }]);
      st = await saf.state(); const mk = id => (st.recs.find(y => y.id === id) || {}).x; assert.ok(has(st, e) && has(st, e2)); assert.equal(mk(e), undefined); assert.equal(mk(e2), 1); assert.ok(!has(st, pm) && !has(st, dr));
      r = await saf.sync([{ c: 'enq', id: e2, set: { status: 'Closed' } }]); assert.equal(r.applied, 0); r = await saf.sync([{ c: 'enq', id: e, set: { status: 'Under Review' } }]); assert.equal(r.applied, 1); ok('Saffdar gets other teams’ records for reports only (marked), and changes only the team’s');
      { // v40: Ajeeb chooses who reviews a task he submits
        const id = await fathima.ref('tasks'), get = async c => (await c.state()).recs.find(x => x.id === id);
        r = await fathima.sync([{ c: 'tasks', id, set: { ref: id, kind: 'wf', title: 'Calibration offer', assignee: 'Ajeeb Palliyali', dept: 'Accounts & Finance', status: 'In Progress', reviewer: 'Muhammad Salah', hist: [] } }]); assert.equal(r.applied, 1, JSON.stringify(r)); assert.ok(!(await get(ajeeb)).d.reviewer);
        r = await ajeeb.sync([{ c: 'tasks', id, set: { reviewer: 'Sidharth' } }]); assert.equal(r.applied, 0); r = await ajeeb.sync([{ c: 'tasks', id, set: { reviewer: 'Ajeeb Palliyali' } }]); assert.equal(r.applied, 0); ok('Ajeeb cannot choose just anybody, or himself, as the reviewer');
        assert.equal((await get(saf)).x, 1); r = await saf.sync([{ c: 'tasks', id, set: { status: 'Completed' } }]); assert.equal(r.applied, 0);
        r = await ajeeb.sync([{ c: 'tasks', id, set: { reviewer: 'Abdul Saffdar', status: 'Pending Review' } }]); assert.equal(r.applied, 1, JSON.stringify(r)); assert.equal((await get(saf)).x, undefined);
        await saf.sync([{ c: 'tasks', id, set: { reviewer: 'Fatima Mir' } }]); assert.equal((await get(ajeeb)).d.reviewer, 'Abdul Saffdar'); ok('the chosen reviewer gets the task; only Ajeeb changes the reviewer');
        r = await saf.sync([{ c: 'tasks', id, set: { status: 'Rejected / Reopened', review: 'Returned' } }]); assert.equal(r.applied, 1); assert.equal((await get(ajeeb)).d.status, 'Rejected / Reopened');
        r = await ajeeb.sync([{ c: 'tasks', id, set: { status: 'Pending Review', reviewer: 'Muhammad Salah' } }]); assert.equal(r.applied, 1); assert.equal((await get(saf)).x, 1); r = await saf.sync([{ c: 'tasks', id, set: { status: 'Completed' } }]); assert.equal(r.applied, 0);
        r = await ajeeb.sync([{ c: 'tasks', id, set: { reviewer: 'Abdul Saffdar' } }]); assert.equal(r.applied, 1); r = await saf.sync([{ c: 'tasks', id, set: { status: 'Completed', review: 'Approved' } }]); assert.equal(r.applied, 1); assert.equal((await get(ajeeb)).d.status, 'Completed'); ok('the reviewer can be changed while the task waits; the new one returns or approves it, the former one no longer can');
        await fathima.sync([{ c: 'tasks', id, set: { assignee: 'Sidharth' } }]); assert.equal((await get(ajeeb)).d.reviewer, ''); ok('a task passed to somebody else has no chosen reviewer any more');
      }
    }
  }
  { // email folders, returning a wrongly allocated email and passing it to the correct person
    st = await fathima.state(); const fold = st.recs.find(x => x.c === 'doc' && x.id === 'mfold'); assert.ok(fold && fold.d.v.length >= 4, 'default email folders'); ok('default email folders exist (CV, company introductions, info only, spam)');
    r = await fathima.sync([{ c: 'doc', id: 'mfold', set: { v: [...fold.d.v, 'Tenders'] } }]); assert.equal(r.applied, 1); r = await absar.sync([{ c: 'doc', id: 'mfold', set: { v: [] } }]); assert.equal(r.applied, 0); ok('Fathima can add a folder; staff cannot change folders');
    r = await asif.sync([{ c: 'doc', id: 'mailCap', set: { v: { fromDate: '2026-12-01' } } }]); assert.equal(r.applied, 0);
    r = await fathima.sync([{ c: 'doc', id: 'mailCap', set: { v: { fromDate: '2026-12-10', by: 'Fatima Mir' } } }]); assert.equal(r.applied, 1, JSON.stringify(r));
    st = await absar.state(); assert.equal(st.recs.find(x => x.c === 'doc' && x.id === 'mailCap').d.v.fromDate, '2026-12-10'); ok('only GN Master / GM / Fathima set the "capture emails from" date');
    const eref = await fathima.ref('eml'), tk = await fathima.ref('tasks');
    r = await fathima.sync([{ c: 'eml', id: eref, set: { ref: eref, box: 'company', msgId: 'fold-test-1', subject: 'Site visit request', status: 'Assigned', assignee: 'Muhammed Absar', allocByU: 'fathima', taskRef: tk, hist: [] } }, { c: 'tasks', id: tk, set: { ref: tk, kind: 'wf', emlRef: eref, title: 'Site visit request', assignee: 'Muhammed Absar', status: 'Assigned – Awaiting Acknowledgement', hist: [] } }]); assert.equal(r.applied, 2, JSON.stringify(r));
    const leogin = await new Client().ready('leogin', STAFF_PW, 'Leogin#2026');
    r = await leogin.sync([{ c: 'tasks', id: tk, set: { assignee: 'Leogin Joshi' } }, { c: 'eml', id: eref, set: { assignee: 'Leogin Joshi' } }]); assert.equal(r.applied, 0); st = await fathima.state(); assert.equal(st.recs.find(x => x.id === tk).d.assignee, 'Muhammed Absar'); ok('someone else cannot take over the email task');
    r = await absar.sync([{ c: 'eml', id: eref, set: { assignee: 'Leogin Joshi', dept: 'Projects' } }, { c: 'tasks', id: tk, set: { assignee: 'Leogin Joshi', dept: 'Projects', status: 'Assigned – Awaiting Acknowledgement', watchers: ['Muhammed Absar'] } }]); assert.equal(r.applied, 2, JSON.stringify(r));
    st = await fathima.state(); assert.equal(st.recs.find(x => x.id === tk).d.assignee, 'Leogin Joshi'); assert.equal(st.recs.find(x => x.id === eref).d.assignee, 'Leogin Joshi'); assert.equal(st.recs.find(x => x.id === eref).d.dept, 'Projects'); ok('the assignee passes a wrongly allocated email and its task to the correct person; Fathima still sees it');
    r = await leogin.sync([{ c: 'tasks', id: tk, set: { status: 'Cancelled' } }, { c: 'eml', id: eref, set: { assignee: '', status: 'Filed', folder: 'Info only (FYI)', filedByU: 'leogin' } }]); assert.equal(r.applied, 2, JSON.stringify(r));
    st = await fathima.state(); const e = st.recs.find(x => x.id === eref).d; assert.equal(e.status, 'Filed'); assert.equal(e.folder, 'Info only (FYI)'); assert.equal(e.assignee, ''); assert.equal(st.recs.find(x => x.id === tk).d.status, 'Cancelled'); ok('the assignee files the email in a folder (not deleted) and its task is cancelled');
  }
  r = await asif.sync([{ c: 'tasks', id: tref, del: true }]); assert.equal(r.rejected.length, 1); ok('only GN Master can delete');
  r = await fathima.sync([{ c: 'tasks', id: tref, set: { bigNote: 'x'.repeat(2100 * 1024) } }]); assert.equal(r.applied, 0); assert.match(r.rejected[0].reason, /too large/); ok('oversized records are refused');

  r = await asif.req(`/api/files?ref=${tref}&name=quote.pdf`, { body: Buffer.from('%PDF-1.4 test'), raw: true, headers: { 'Content-Type': 'application/pdf' } }); assert.equal(r.s, 200); const fid = r.j.id;
  r = await fathima.req('/api/files/' + fid); assert.equal(r.s, 200); assert.equal(Buffer.from(r.j).toString(), '%PDF-1.4 test');
  r = await absar.req('/api/files/' + fid); assert.equal(r.s, 403); ok('attachments upload, download, and stay private');

  r = await new Client().req('/zoho/com/books/v3/organizations'); assert.equal(r.s, 401);
  r = await gn.req('/zoho/com/books/v3/organizations', { method: 'POST', body: {} }); assert.equal(r.s, 405);
  r = await gn.req('/zoho/com/crm/v2/Leads'); assert.equal(r.s, 404); ok('Zoho proxy: signed-in staff only, read-only, Zoho Books only');

  r = await asif.req('/api/admin/backups'); assert.equal(r.s, 403); ok('admin pages need GN Master');
  r = await gn.req('/api/users', { body: { u: 'newbie', emp: 'Sidharth', role: 'emp' } }); assert.equal(r.s, 400); ok('one login per employee');
  const emp = (await gn.state()).recs.find(x => x.c === 'emps' && x.d.name === 'Absar' || x.c === 'emps' && x.d.name === 'Muhammed Absar');
  r = await gn.req('/api/admin/emp-rename', { body: { id: emp.id, name: 'Muhammed Absar K', u: 'absark' } }); assert.equal(r.s, 200); assert.equal(r.j.u, 'absark');
  r = await absar.req('/api/me'); assert.equal(r.s, 200); assert.equal(r.j.me.u, 'absark'); ok('rename employee + login; their session follows');

  r = await gn.req('/api/admin/backup-now', { body: {} }); assert.equal(r.s, 200); assert.match(r.j.file, /^erp-.*\.sqlite$/); ok('server backup file created');
  r = await gn.req('/api/admin/backup'); assert.equal(r.s, 200); const backup = r.j; assert.equal(backup.format, 'servegas-erp-server-backup');
  r = await gn.req('/api/admin/reset', { body: { confirm: 'RESET' } }); assert.equal(r.s, 200);
  st = await gn.state(); assert.ok(!st.recs.some(x => x.c === 'tasks')); ok('reset clears business data, logins stay');

  const sha = s => crypto.createHash('sha256').update(s).digest('hex');
  const testBackup = { format: 'servegas-erp-test-backup', db: { rec: { 'enq|ENQ-0042': { seq: 1, coll: 'enq', id: 'ENQ-0042', rev: 1, data: JSON.stringify({ ref: 'ENQ-0042', customer: 'Test Co', assignee: 'Jithu Bhaskar', hist: [] }), del: 0 } }, kv: { init: 'true', 'n:enq': '42' }, users: { jithu: { u: 'jithu', name: 'Jithu Bhaskar', role: 'emp', emp: 'Jithu Bhaskar', salt: 'ab', hash: sha('ab|Jithu#Old1'), active: true } }, audit: [], files: {} } };
  r = await gn.req('/api/admin/restore', { body: testBackup }); assert.equal(r.s, 200, JSON.stringify(r.j));
  st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'enq' && x.id === 'ENQ-0042'));
  r = await new Client().login('jithu', 'Jithu#Old1'); assert.equal(r.s, 401);
  r = await new Client().login('jithu', STAFF_PW); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true); ok('test-version data imports; its old passwords are replaced by the first-time staff password');

  r = await gn.req('/api/admin/restore', { body: backup }); assert.equal(r.s, 200);
  st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'tasks' && x.id === tref)); ok('restore brings it back');
  r = await fathima.req('/api/me'); assert.equal(r.s, 401); r = await fathima.login('fathima', 'Fathima#2026'); assert.equal(r.s, 200); ok('others sign in again after restore');

  { // password reset from outside the app (scripts/reset-password.ps1 drops a request file in DATA_DIR)
    const reset = async req => {
      const id = crypto.randomBytes(8).toString('hex'), done = path.join(DATA, 'reset-password.done.json');
      fs.writeFileSync(path.join(DATA, 'reset-password.json'), JSON.stringify({ ...req, id }));
      for (let i = 0; i < 100; i++) { await sleep(100); try { const d = JSON.parse(fs.readFileSync(done, 'utf8')); if (d.id === id) { assert.ok(!fs.existsSync(path.join(DATA, 'reset-password.json'))); return d } } catch (e) { } }
      throw new Error('the server did not answer the password reset request');
    };
    for (let i = 0; i < 8; i++) await new Client().login('leogin', 'bad' + i);
    r = await new Client().login('leogin', 'Leogin#2026'); assert.equal(r.s, 429);
    const tmp = 'Tmp-TEST-PASS-WORD', salt = crypto.randomBytes(16).toString('hex');
    let d = await reset({ u: 'leogin', alg: 'scrypt', salt, hash: crypto.scryptSync(tmp, salt, 64).toString('hex') }); assert.equal(d.ok, true); assert.equal(d.password, 'temporary');
    r = await new Client().login('leogin', 'Leogin#2026'); assert.equal(r.s, 401);
    r = await new Client().login('leogin', tmp); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true); ok('server command: a temporary password (sent only as a hash) replaces the old one, must be changed, and lifts the sign-in block');
    d = await reset({ u: 'gn' }); assert.equal(d.ok, true); assert.equal(d.password, 'INIT_ADMIN_PASSWORD');
    r = await gn.req('/api/me'); assert.equal(r.s, 401);
    r = await gn.login('gn', 'Admin@123'); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true);
    r = await gn.req('/api/password', { body: { pw: 'GnStrong#2026' } }); assert.equal(r.s, 200); ok('server command without a hash: GN Master gets the first-time password and is signed out everywhere');
    d = await reset({ u: 'nobody-here' }); assert.equal(d.ok, false); assert.deepEqual(d.admins, ['gn']);
    d = await reset({ u: 'fathima', alg: 'scrypt', salt, hash: 'not-a-hash' }); assert.equal(d.ok, false);
    r = await fathima.req('/api/me'); assert.equal(r.s, 200); ok('server command: an unknown user or a bad hash changes nothing and names the GN Master accounts');
  }

  for (let i = 0; i < 8; i++) await new Client().login('salah', 'bad' + i);
  r = await new Client().login('salah', STAFF_PW); assert.equal(r.s, 429); ok('repeated wrong passwords are blocked for 15 minutes');
  let blockedAt = 0;
  for (let i = 1; i <= 40 && !blockedAt; i++) if ((await new Client().login('nobody' + i, 'bad')).s === 429) blockedAt = i;
  assert.ok(blockedAt > 1, 'one address trying many usernames must be blocked');
  r = await new Client().req('/api/login', { body: { u: 'gn', p: 'GnStrong#2026' }, headers: { 'X-Forwarded-For': '203.0.113.9' } }); assert.equal(r.s, 429);
  ok('one address trying many usernames is blocked, and a made-up X-Forwarded-For does not get round it');

  r = await gn.req('/api/users/asif', { method: 'PATCH', body: { active: false } }); assert.equal(r.s, 200);
  r = await asif.req('/api/state'); assert.equal(r.s, 401); ok('disabling a user signs them out at once');

  if (LIVE) {
    await sleep(1500); assert.ok(fs.existsSync(path.join(DATA, 'erp.sqlite'))); ok('database copied to the data folder');
    // Azure starts the new server before it stops the old one
    const PORT2 = PORT + 1, BASE2 = `http://127.0.0.1:${PORT2}`, srv2 = startServer(PORT2);
    r = await waitUp(BASE2); assert.equal(r.ready, false);
    r = await gn.req('/api/me', { base: BASE2 }); assert.equal(r.s, 503); ok('a second server waits while the first one holds the database');
    const t2 = await gn.ref('tasks');
    r = await gn.sync([{ c: 'tasks', id: t2, set: { ref: t2, kind: 'mgmt', title: 'Hand-over check', assignee: 'Fatima Mir', status: 'Assigned – Awaiting Acknowledgement', hist: [] } }]); assert.equal(r.applied, 1);
    if (process.platform === 'win32') await sleep(1500); // Windows cannot send SIGTERM, so the old server gets no final save – wait for the regular one
    await stop(srv); srv = srv2; BASE = BASE2;
    await waitReady();
    r = await gn.req('/api/me'); assert.equal(r.s, 200); st = await gn.state();
    assert.ok(st.recs.some(x => x.id === tref) && st.recs.some(x => x.id === t2)); ok('the new server takes over with every change, and sign-ins still work');
    r = await gn.req('/api/admin/backup-now', { body: {} }); assert.equal(r.s, 200);
    await stop(srv); fs.writeFileSync(path.join(DATA, 'erp.sqlite'), 'not a database');
    srv = startServer(PORT2); await waitReady();
    st = await gn.state(); assert.ok(st.recs.some(x => x.id === t2)); assert.ok(st.recs.some(x => x.c === 'notes' && /started from backup/.test(x.d.text)));
    ok('a damaged saved copy is replaced by the newest good backup, and the GN Master is told');
  } else {
    await stop(srv); srv = startServer(); await waitReady();
    r = await gn.req('/api/me'); assert.equal(r.s, 200); st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'tasks' && x.id === tref)); ok('after a restart, data and sign-ins are still there');
  }
  { // GN Master resets a forgotten staff password with a temporary password they type
    const j = await new Client().ready('jithu', STAFF_PW, 'Jithu#2026');
    r = await gn.req('/api/users/jithu/reset', { body: { pw: 'short' } }); assert.equal(r.s, 400);
    r = await gn.req('/api/users/jithu/reset', { body: { pw: 'Temp#Jithu27' } }); assert.equal(r.s, 200);
    r = await j.req('/api/me'); assert.equal(r.s, 401);
    const j2 = new Client(); r = await j2.login('jithu', 'Jithu#2026'); assert.equal(r.s, 401);
    r = await j2.login('jithu', 'Temp#Jithu27'); assert.equal(r.s, 200); assert.equal(r.j.me.mustChange, true);
    r = await j2.req('/api/password', { body: { pw: 'JithuNew#27' } }); assert.equal(r.s, 200);
    r = await new Client().login('jithu', 'JithuNew#27'); assert.equal(r.s, 200);
    r = await gn.req('/api/users/jithu/reset', { body: {} }); assert.equal(r.s, 200);
    r = await new Client().login('jithu', STAFF_PW); assert.equal(r.s, 200);
    ok('GN Master resets a staff password to a temporary one they choose; the person signs in with it and sets their own');
  }
  { // "Forgot password" without Microsoft 365 connected: nothing changes, the GN Master is told
    const anon = new Client();
    r = await anon.req('/api/forgot', { body: { who: 'nobody-here' } }); assert.equal(r.s, 200);
    r = await anon.req('/api/forgot', { body: { who: 'Jithu Bhaskar' } }); assert.equal(r.s, 200); assert.equal(r.j.to, 'contact@servegas.qa');
    st = await gn.state(); assert.ok(st.recs.some(x => x.c === 'notes' && /jithu\) used "Forgot password"/.test(x.d.text)));
    r = await new Client().login('jithu', STAFF_PW); assert.equal(r.s, 200);
    for (let i = 0; i < 3; i++) await anon.req('/api/forgot', { body: { who: 'x' + i } });
    r = await anon.req('/api/forgot', { body: { who: 'jithu' } }); assert.equal(r.s, 429);
    ok('"Forgot password" without mail: same answer for unknown names, GN Master notified, password unchanged, repeated requests blocked');
  }
  await forgotWithMail();
  await threadMail();
  await stepMigration();
  { // go-live: GN Master clears trial data; staff and logins stay
    r = await asif.req('/api/admin/clear-trial', { body: { confirm: 'CLEAR', fromDate: '2027-01-01' } }); assert.ok([401, 403].includes(r.s));
    r = await gn.req('/api/admin/clear-trial', { body: { fromDate: '2027-01-01' } }); assert.equal(r.s, 400);
    r = await gn.req('/api/admin/clear-trial', { body: { confirm: 'CLEAR', fromDate: '2027-01-01' } }); assert.equal(r.s, 200, JSON.stringify(r.j)); assert.match(r.j.backup, /^erp-.*\.sqlite$/);
    st = await gn.state(); assert.ok(!st.recs.some(x => ['eml', 'enq', 'quo', 'meet', 'ops', 'tasks', 'notes'].includes(x.c) && !x.del));
    assert.ok(st.recs.some(x => x.c === 'emps')); assert.equal(st.recs.find(x => x.c === 'doc' && x.id === 'mailCap').d.v.fromDate, '2027-01-01');
    r = await new Client().login('jithu', STAFF_PW); assert.equal(r.s, 200);
    ok('Clear trial data: GN Master only, backup first, business records gone, staff/logins kept, emails from the go-live date');
  }
  console.log('\nAll server checks passed.');
}
main().then(async () => { await stop(srv); for (const d of TEMP) fs.rmSync(d, { recursive: true, force: true }) }, e => { console.error(e); for (const s of PROCS) try { s.kill() } catch (x) { } process.exit(1) });
