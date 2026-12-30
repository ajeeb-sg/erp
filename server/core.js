'use strict';
/* =====================================================================
   ServeGas ERP – server business logic.
   The rules below (permissions, quotation workflow, task locks, rename,
   deadline reminders) are the same code the browser test version runs
   (index.html, "BROWSER TEST VERSION backend"), so both behave alike.
   Only the storage layer differs: here it is a SQLite database file.
   ===================================================================== */
process.env.TZ = process.env.TZ || 'Asia/Qatar';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const DB_FILE = path.join(DATA_DIR, 'erp.sqlite');
const FILES_DIR = path.join(DATA_DIR, 'files'), BACKUP_DIR = path.join(DATA_DIR, 'backups');
for (const d of [DATA_DIR, FILES_DIR, BACKUP_DIR]) fs.mkdirSync(d, { recursive: true });
/* Azure App Service keeps files only under /home, but /home is a network share (SMB/CIFS) whose file locks
   SQLite cannot rely on. So on Azure (or when LIVE_DB_DIR is set) the database runs on the fast local disk and
   a consistent copy is written to DATA_DIR a few seconds after every change (and on shutdown). */
const ON_AZURE = !!process.env.WEBSITE_SITE_NAME;
const PROD = ON_AZURE || process.env.NODE_ENV === 'production';
const LIVE_DIR = process.env.LIVE_DB_DIR || (ON_AZURE ? path.join(os.tmpdir(), 'servegas-erp-live') : '');
const LIVE_FILE = LIVE_DIR ? path.join(LIVE_DIR, 'erp.sqlite') : DB_FILE;
const PUBLIC_PW = ['Admin@123', 'ServeGas@123']; // published in GitHub and the docs

/* settings a production server must have before it starts */
function configProblems() {
  if (!PROD) return [];
  const p = [], weak = v => !v || v.length < 8 || !/\d/.test(v) || PUBLIC_PW.includes(v);
  if (weak(process.env.INIT_ADMIN_PASSWORD)) p.push('INIT_ADMIN_PASSWORD is missing, shorter than 8 characters, has no number, or is the published default');
  if (weak(process.env.INIT_STAFF_PASSWORD)) p.push('INIT_STAFF_PASSWORD is missing, shorter than 8 characters, has no number, or is the published default');
  if (ON_AZURE && process.platform === 'linux' && !(DATA_DIR + '/').startsWith('/home/')) p.push(`DATA_DIR (${DATA_DIR}) must be inside /home, e.g. /home/data – Azure erases everything else on restart`);
  return p;
}

/* ---- one server at a time (live-copy mode) ----
   Azure starts the new server before it stops the old one (deployments, restarts). Two servers would each keep
   their own copy of the database and whichever saved last would silently drop the other's changes. So only the
   server holding DATA_DIR/erp.lock opens the database; a new one waits until the old one has saved and let go
   (or has stopped renewing the lock for LEASE_SECONDS, e.g. after a crash). */
const LOCK_FILE = path.join(DATA_DIR, 'erp.lock');
const LEASE_MS = (+process.env.LEASE_SECONDS || 20) * 1000;
const ME = { id: crypto.randomBytes(8).toString('hex'), host: os.hostname(), pid: process.pid };
let leaseTimer = null;
function lockOwner() { // 'me' | 'other' | 'stale' (another server stopped renewing) | 'none' | 'unknown' (share not readable now)
  let l; try { l = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8')) } catch (e) { return e.code === 'ENOENT' ? 'none' : 'unknown' }
  if (l.id === ME.id) return 'me';
  return Date.now() - (+l.t || 0) < LEASE_MS ? 'other' : 'stale';
}
function writeLock() { const tmp = `${LOCK_FILE}.${ME.id}`; fs.writeFileSync(tmp, JSON.stringify({ ...ME, t: Date.now() })); fs.renameSync(tmp, LOCK_FILE) }
function leaseLost() { console.error(`${new Date().toISOString()} Another ERP server has taken over the database – this one stops now so it cannot overwrite newer data.`); process.exit(1) }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function acquireLease(onWait) {
  if (!LIVE_DIR) return;
  for (let told = false; ;) {
    const o = lockOwner();
    if (o === 'none' || o === 'stale') {
      try { writeLock() } catch (e) { console.error('Could not write ' + LOCK_FILE, e) }
      await sleep(1500); // a server starting at the same moment may have written too – the last write wins
      if (lockOwner() === 'me') break;
    } else if (!told) { told = true; if (onWait) onWait() }
    await sleep(1000);
  }
  leaseTimer = setInterval(() => {
    const o = lockOwner();
    if (o === 'other' || o === 'stale') return leaseLost();
    if (o !== 'unknown') try { writeLock() } catch (e) { console.error('Could not renew ' + LOCK_FILE, e) }
  }, Math.max(1000, LEASE_MS / 4));
}
function releaseLease() { if (!leaseTimer) return; clearInterval(leaseTimer); leaseTimer = null; try { if (lockOwner() === 'me') fs.rmSync(LOCK_FILE, { force: true }) } catch (e) { } }

/* ---- opening the database ---- */
let db = null, recoveredFrom = '', qChanges = null, savedChanges = -1, persisting = false, snapSeq = 0;
const Q = {};
// newest first; "erp-<time>-2.sqlite" (a second backup in the same second) is newer than "erp-<time>.sqlite"
const backupKey = f => { const m = /^erp-(\d{8}-\d{6})(?:-(\d+))?\.sqlite$/.exec(f); return m ? m[1] + '-' + String(+m[2] || 1).padStart(4, '0') : f };
const listBackups = () => { try { return fs.readdirSync(BACKUP_DIR).filter(f => /^erp-.*\.sqlite$/.test(f)).sort((a, b) => backupKey(a) < backupKey(b) ? 1 : -1) } catch (e) { return [] } };
function usable(file) { // a complete, undamaged ERP database?
  let t = null;
  try { if (!fs.statSync(file).size) return false; t = new DatabaseSync(file); const c = t.prepare('PRAGMA quick_check').get(); return Object.values(c)[0] === 'ok' && !!t.prepare("SELECT 1 FROM kv WHERE k='init'").get() }
  catch (e) { return false } finally { try { if (t) t.close() } catch (e) { } }
}
function cleanTemp(dir, re, ageMs) { try { for (const f of fs.readdirSync(dir)) if (re.test(f)) { const p = path.join(dir, f); if (Date.now() - fs.statSync(p).mtimeMs > ageMs) fs.rmSync(p, { force: true }) } } catch (e) { } }
/* live-copy mode: start from the saved copy in DATA_DIR – or, if it is missing or damaged, from the newest good backup.
   Never start empty over existing data: if nothing usable is left, refuse to start so nothing gets overwritten. */
function prepareLiveCopy() {
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  const clear = () => { for (const x of ['', '-wal', '-shm', '-journal']) fs.rmSync(LIVE_FILE + x, { force: true }) };
  clear(); cleanTemp(DATA_DIR, /\.part$/, 3600e3);
  const saved = [DB_FILE, ...listBackups().map(f => path.join(BACKUP_DIR, f))].filter(f => fs.existsSync(f));
  if (!saved.length) return; // very first start: a new database is created
  for (const src of saved) {
    fs.copyFileSync(src, LIVE_FILE);
    if (usable(LIVE_FILE)) { if (src !== DB_FILE) recoveredFrom = path.basename(src); return }
    console.error(`${new Date().toISOString()} ${src} is missing data or damaged – trying the next backup`);
    clear();
  }
  throw new Error(`every saved copy of the database in ${DATA_DIR} is damaged. Not starting, so nothing gets overwritten – restore a backup by hand.`);
}
function open() {
  if (db) return;
  if (LIVE_DIR) prepareLiveCopy();
  db = new DatabaseSync(LIVE_FILE);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rec (seq INTEGER PRIMARY KEY AUTOINCREMENT, coll TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT NOT NULL, del INTEGER NOT NULL DEFAULT 0, UNIQUE(coll, id));
CREATE INDEX IF NOT EXISTS rec_rev ON rec(rev);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, iso TEXT, u TEXT, un TEXT, x TEXT);
CREATE TABLE IF NOT EXISTS users (u TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT, type TEXT, size INTEGER, ref TEXT, by TEXT, iso TEXT);
CREATE TABLE IF NOT EXISTS sessions (tok TEXT PRIMARY KEY, u TEXT NOT NULL, created INTEGER, seen INTEGER, ip TEXT);`);
  try { // email duplicate checks run for every message of every mail sync – without these they read every email record
    db.exec(`CREATE INDEX IF NOT EXISTS rec_eml_msg ON rec(CAST(json_extract(data,'$.msgId') AS TEXT)) WHERE coll='eml' AND del=0;
CREATE INDEX IF NOT EXISTS rec_eml_inet ON rec(json_extract(data,'$.internetId')) WHERE coll='eml' AND del=0;
CREATE INDEX IF NOT EXISTS rec_eml_conv ON rec(json_extract(data,'$.convId')) WHERE coll='eml' AND del=0;`);
  } catch (e) { console.error('Email lookup indexes not created:', e.message) }
  const P = sql => db.prepare(sql);
  Object.assign(Q, {
    kvGet: P('SELECT v FROM kv WHERE k=?'),
    kvSet: P('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v'),
    recGet: P('SELECT * FROM rec WHERE coll=? AND id=?'),
    recIns: P('INSERT INTO rec(coll,id,rev,data,del) VALUES(?,?,?,?,0)'),
    recUpd: P('UPDATE rec SET rev=?, data=?, del=? WHERE coll=? AND id=?'),
    recAll: P('SELECT * FROM rec WHERE del=0 ORDER BY seq'),
    recSince: P('SELECT * FROM rec WHERE rev>? ORDER BY seq'),
    recColl: P('SELECT id, data FROM rec WHERE del=0 AND coll=? ORDER BY seq'),
    recRaw: P('SELECT * FROM rec ORDER BY seq'),
    emlDup: P(`SELECT id FROM rec WHERE coll='eml' AND del=0 AND id<>? AND CAST(json_extract(data,'$.msgId') AS TEXT)=? AND COALESCE(json_extract(data,'$.box'),'company')=? LIMIT 1`),
    emlById: P(`SELECT id FROM rec WHERE coll='eml' AND del=0 AND CAST(json_extract(data,'$.msgId') AS TEXT)=? AND COALESCE(json_extract(data,'$.box'),'company')=? LIMIT 1`),
    emlByInet: P(`SELECT id FROM rec WHERE coll='eml' AND del=0 AND json_extract(data,'$.internetId')=? AND COALESCE(json_extract(data,'$.box'),'company')=? LIMIT 1`),
    emlConv: P(`SELECT data FROM rec WHERE coll='eml' AND del=0 AND json_extract(data,'$.convId')=? AND COALESCE(json_extract(data,'$.box'),'company')=? ORDER BY json_extract(data,'$.received'), seq`),
    emlLast: P(`SELECT MAX(json_extract(data,'$.received')) m FROM rec WHERE coll='eml' AND del=0 AND COALESCE(json_extract(data,'$.box'),'company')=? AND json_extract(data,'$.source')='Microsoft 365'`),
    audIns: P('INSERT INTO audit(iso,u,un,x) VALUES(?,?,?,?)'),
    audTrim: P('DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - 20000'),
    audLast: P('SELECT * FROM audit ORDER BY id DESC LIMIT ?'),
    audSince: P('SELECT * FROM audit WHERE id>? ORDER BY id DESC LIMIT 2000'),
    audMax: P('SELECT COALESCE(MAX(id),0) m FROM audit'),
    uGet: P('SELECT data FROM users WHERE u=?'),
    uAll: P('SELECT data FROM users ORDER BY u'),
    uPut: P('INSERT INTO users(u,data) VALUES(?,?) ON CONFLICT(u) DO UPDATE SET data=excluded.data'),
    uDel: P('DELETE FROM users WHERE u=?'),
  });
  // already imported? (same message id, or same internet message id when there is one) – two indexed lookups
  Q.emlKnown = { get: (box, msgId, inet) => Q.emlById.get(msgId, box) || (inet ? Q.emlByInet.get(inet, box) : undefined) };
  qChanges = P('SELECT total_changes() n');
  if (LIVE_DIR) setInterval(() => persistAsync().catch(e => console.error(`${nowISO()} Could not save the database to ${DB_FILE}`, e)), (+process.env.PERSIST_SECONDS || 3) * 1000).unref();
  if (recoveredFrom) {
    const m = `The saved database was missing or damaged – the server started from backup ${recoveredFrom}. Changes made after that backup are not included.`;
    console.error(m); tx(() => { audit(null, m); serverNote(nextRev(), 'admin', m) });
  }
}

/* ---- saving (live-copy mode) and backups: copy the whole database without opening the copy with SQLite (safe on network shares) ---- */
function snapshotFile() { const tmp = path.join(LIVE_DIR || DATA_DIR, `snap-${process.pid}-${++snapSeq}.sqlite`); db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); return tmp }
function snapshotTo(dest) { // blocking – used at shutdown
  const tmp = snapshotFile(), part = `${dest}.${process.pid}-${snapSeq}.part`;
  try { fs.copyFileSync(tmp, part); fs.renameSync(part, dest) } finally { fs.rmSync(tmp, { force: true }); fs.rmSync(part, { force: true }) }
}
async function snapshotToAsync(dest) { // the snapshot is taken at once on the local disk; the slow copy to the share runs in the background
  const tmp = snapshotFile(), part = `${dest}.${process.pid}-${snapSeq}.part`;
  try { await fsp.copyFile(tmp, part); await fsp.rename(part, dest) } finally { await fsp.rm(tmp, { force: true }); await fsp.rm(part, { force: true }) }
}
function persist() { // live copy → DATA_DIR now (shutdown); false when nothing changed or another server took over
  if (!LIVE_DIR || !db) return false;
  const n = qChanges.get().n, o = lockOwner(); if (n === savedChanges || o === 'other' || o === 'stale') return false;
  snapshotTo(DB_FILE); savedChanges = n; return true;
}
async function persistAsync() { // every few seconds while changes keep coming
  if (!LIVE_DIR || !db || persisting) return false;
  const n = qChanges.get().n; if (n === savedChanges) return false;
  const o = lockOwner(); if (o === 'other' || o === 'stale') return leaseLost(); if (o === 'unknown') return false;
  persisting = true;
  try { await snapshotToAsync(DB_FILE); savedChanges = n; return true } finally { persisting = false }
}

let txDepth = 0;
function tx(fn) { // re-entrant transaction: nested calls join the outer one
  if (txDepth > 0) { txDepth++; try { return fn() } finally { txDepth-- } }
  db.exec('BEGIN IMMEDIATE'); txDepth = 1;
  try { const r = fn(); db.exec('COMMIT'); return r }
  catch (e) { try { db.exec('ROLLBACK') } catch (x) { } throw e }
  finally { txDepth = 0 }
}
const uid = () => crypto.randomBytes(12).toString('hex');
let broadcastHook = () => { };
const broadcast = kind => broadcastHook(kind);

/* ---- passwords: scrypt on the server; old browser-test hashes (sha256) are accepted once and upgraded ---- */
function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return { alg: 'scrypt', salt, hash: crypto.scryptSync(String(pw), salt, 64).toString('hex') } }
function checkPw(U, pw) {
  if (!U || !U.hash) return false; pw = String(pw);
  let calc;
  if (U.alg === 'scrypt') calc = crypto.scryptSync(pw, U.salt, 64).toString('hex');
  else calc = crypto.createHash('sha256').update(U.salt + '|' + pw, 'utf8').digest('hex'); // browser test version format
  const a = Buffer.from(calc, 'hex'), b = Buffer.from(String(U.hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function setPw(U, pw) { Object.assign(U, hashPw(pw)) }
/* the same, with scrypt on a worker thread so a sign-in never stalls the server; an unknown user costs as much time as a known one */
const scryptHex = (pw, salt) => new Promise((ok, no) => crypto.scrypt(String(pw), salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
async function checkPwAsync(U, pw) {
  if (!U || !U.hash) { await scryptHex(pw, 'no-such-user'); return false }
  const calc = U.alg === 'scrypt' ? await scryptHex(pw, U.salt) : crypto.createHash('sha256').update(U.salt + '|' + String(pw), 'utf8').digest('hex');
  const a = Buffer.from(calc, 'hex'), b = Buffer.from(String(U.hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function hashPwAsync(pw) { const salt = crypto.randomBytes(16).toString('hex'); return { alg: 'scrypt', salt, hash: await scryptHex(pw, salt) } }
function mkUser(u, name, role, emp, pw) { return { u, name, role, emp: emp || '', ...hashPw(pw), mustChange: true, active: true, mods: null, created: new Date().toISOString() } }

/* ---------- shared business logic (copied from the browser test version) ---------- */
const COMPANY = 'ServeGas Solutions', MAILBOX = 'contact@servegas.qa';
const EMPS = [ // name, department, designation, username, role
  ['Muhammad Salah', 'Management', 'General Manager', 'salah', 'gm'],
  ['Abdul Saffdar', 'Projects', 'Technical Manager', 'saffdar', 'tm'],
  ['Asif Ahamed', 'Projects', 'Proposal Manager / Quotation Approver', 'asif', 'pm'],
  ['Muhammed Absar', 'Projects', 'Projects', 'absar', 'emp'],
  ['Leogin Joshi', 'Projects', 'Projects', 'leogin', 'emp'],
  ['Jithu Bhaskar', 'Proposal', 'Proposal', 'jithu', 'emp'],
  ['Fatima Mir', 'Sales', 'Sales / Business Support Executive', 'fathima', 'bse'],
  ['Amal Raj', 'Proposal', 'Proposal', 'amal', 'emp'],
  ['Sidharth', 'Proposal', 'Proposal', 'sidharth', 'emp'],
  ['Ajeeb Palliyali', 'Accounts & Finance', 'Manager – Accounts and Operations', 'ajeeb', 'am']];
const DEPTS = ['Accounts & Finance', 'HR', 'Admin', 'Sales', 'Proposal', 'Projects', 'Operations', 'Management', 'Stores'];
const AM_DEPTS = ['Accounts & Finance', 'Operations', 'Admin', 'HR', 'Stores'];
const CATS = ['Freight Forwarding Quotation Collection', 'Shipping / Logistics Coordination', 'Supplier Quotation Collection', 'Material Availability Follow-up', 'Delivery Coordination', 'Customer Documentation', 'Vendor Registration', 'Purchase / Supplier Coordination', 'Other Administrative Activities'];
const ROLES = ['admin', 'gm', 'tm', 'am', 'pm', 'bse', 'emp'];
const MGR = ['admin', 'gm', 'tm', 'am', 'pm'];
const BUS = ['eml', 'enq', 'quo', 'meet', 'ops', 'tasks'];
const PFX = { eml: 'EML', enq: 'ENQ', quo: 'QUO', meet: 'MTG', ops: 'OPS', tasks: 'TSK' };
const OWN = { eml: 'assignee', enq: 'assignee', quo: 'by', meet: 'pm', ops: 'assignee', tasks: 'assignee' };
const COLLS = new Set([...BUS, 'notes', 'emps', 'daily', 'mbx', 'mailLog', 'zohoLog', 'doc']);
const DOCS = new Set(['settings', 'mailState', 'zohoState', 'cats', 'depts', 'mfold', 'mailCap']);
const MFOLD = ['CV / Job applications (HR)', 'Company introductions / Vendors', 'Info only (FYI)', 'Spam / Not needed']; // email folders: mails that are not one person's work
const INIT_PW = { admin: process.env.INIT_ADMIN_PASSWORD || 'Admin@123', staff: process.env.INIT_STAFF_PASSWORD || 'ServeGas@123' };
const INIT_PW_PUBLIC = INIT_PW.admin === PUBLIC_PW[0] && INIT_PW.staff === PUBLIC_PW[1]; // the sign-in page may only show them then
const REC_MAX = (+process.env.RECORD_MAX_KB || 2048) * 1024; // one record (attachments are separate files)
const TS0 = 'Assigned – Awaiting Acknowledgement';
const QUO_DEFAULTS = { quoApprover: 'Asif Ahamed', quoAltApprover: 'Abdul Saffdar', quoTeam: ['Asif Ahamed', 'Muhammed Absar', 'Leogin Joshi', 'Jithu Bhaskar', 'Amal Raj', 'Sidharth'], quoSubmitSLA: 2 };
const QMAP = { 'Under Preparation': 'Draft', 'Internal Review': 'Submitted for Approval', 'Pending Approval': 'Pending Approval – Asif Ahamed', 'Ready for Submission': 'Approved and Ready for Submission', 'Submitted to Customer': 'Submitted', 'Follow-up Required': 'Under Customer Review', 'Negotiation': 'Under Customer Review', 'Awaiting Customer Decision': 'Under Customer Review', 'On Hold': 'Under Customer Review' };
const Q_AFTER = ['Submitted', 'Under Customer Review', 'Won', 'Lost'];
const Q_LOCKF = ['customer', 'project', 'enqRef', 'qno', 'desc', 'value', 'currency', 'cost', 'items', 'tech', 'payTerms', 'delTerms', 'validity', 'by'];
const qPendS = s => s === 'Submitted for Approval' || /^Pending Approval/.test(String(s || ''));
function quoLegacy(r) { const n = QMAP[r.status]; if (n) { r.status = n; r.hist = (r.hist || []).concat(`status mapped to the central quotation workflow: ${n}`) } if (r.status === 'Pending Approval – Asif Ahamed' || r.status === 'Submitted for Approval') r.approver = r.approver || 'Asif Ahamed'; if ((r.status === 'Approved and Ready for Submission' || Q_AFTER.includes(r.status)) && !r.approvedAt) { r.approvedAt = r.submitted || r.created || ''; r.approvedBy = r.approvedBy || 'legacy record'; r.legacyApproved = true } r.version = r.version || 1; return r }
function quoGuard(U, old, set, X, op) {
  const c = { ...QUO_DEFAULTS, ...X.settings }, me = U.emp || '';
  const keep = { approvedBy: set.approvedBy, approvedAt: set.approvedAt, approver: set.approver };
  delete set.approvedBy; delete set.approvedAt; delete set.approver;
  if (!old) {
    const team = c.quoTeam.includes(set.by); set.version = set.version || 1;
    if (!team || U.role === 'admin') { if (U.role === 'admin') for (const k in keep) if (keep[k] !== undefined) set[k] = keep[k]; if (!team && set.status === 'Submitted for Approval' && !set.approver) set.approver = set.by === c.quoApprover ? c.quoAltApprover : c.quoApprover; return null }
    if (!['Draft', 'Submitted for Approval'].includes(set.status || 'Draft')) set.status = 'Draft';
    if (set.status === 'Submitted for Approval') set.approver = set.by === c.quoApprover ? c.quoAltApprover : c.quoApprover;
    return null;
  }
  const by = 'by' in set ? set.by : old.by, team = c.quoTeam.includes(by) || c.quoTeam.includes(old.by);
  if (!team) { // prepared outside the proposal team: not restricted, but the approver and the approval are recorded
    if (set.status === 'Submitted for Approval') set.approver = by === c.quoApprover ? c.quoAltApprover : c.quoApprover;
    if (set.status === 'Approved and Ready for Submission' && me && me === old.approver && me !== old.by) { set.approvedBy = me; set.approvedAt = new Date().toISOString() }
    return null }
  const os = old.status, ns = 'status' in set ? set.status : os, apr = old.approver;
  const locked = !!os && !['Draft', 'Returned for Correction'].includes(os);
  if (locked && ns !== 'Draft' && ns !== 'Cancelled') {
    const ch = Q_LOCKF.filter(f => f in set && JSON.stringify(set[f] ?? '') !== JSON.stringify(old[f] ?? ''));
    const finalOnly = op.app && op.app.attachments && op.app.attachments.every(a => a && a.final === true) && os === 'Approved and Ready for Submission' && ns === 'Submitted';
    if (ch.length || (op.app && op.app.attachments && !finalOnly)) return `Quotation is locked (${os}) – use Revise; any change needs a fresh approval`;
  }
  const owner = me === old.by || holdsQuo(U, old) || old.createdBy === U.u || ['admin', 'gm', 'bse'].includes(U.role);
  if (ns !== os) {
    if (['Submitted for Approval', 'Submitted', 'Draft'].includes(ns) && !owner) return 'Only the quotation preparer (or management) can do this';
    if (ns === 'Submitted for Approval') {
      if (!['Draft', 'Returned for Correction'].includes(os)) return 'Only drafts or returned quotations can be submitted for approval';
      set.approver = by === c.quoApprover ? c.quoAltApprover : c.quoApprover; if (set.approver === by) return 'No independent approver is configured';
    } else if (qPendS(ns)) {
      if (os !== 'Submitted for Approval' || me !== apr || ns !== 'Pending Approval – ' + apr) return 'Only the designated approver can take this quotation into review';
    } else if (ns === 'Approved and Ready for Submission' || ns === 'Returned for Correction') {
      if (!qPendS(os)) return 'This quotation is not awaiting approval';
      if (!me || me !== apr || me === old.by) return `Only the designated approver (${apr || c.quoApprover}) can approve or return this quotation`;
      if (ns === 'Approved and Ready for Submission') { set.approvedBy = me; set.approvedAt = new Date().toISOString() }
    } else if (ns === 'Submitted') {
      if (os !== 'Approved and Ready for Submission') return 'Only quotations that are Approved and Ready for Submission can be marked as submitted';
    } else if (['Under Customer Review', 'Won', 'Lost'].includes(ns)) {
      if (!Q_AFTER.includes(os)) return 'The quotation must be approved and submitted to the customer first';
    } else if (ns === 'Draft') { set.approvedBy = ''; set.approvedAt = '' }
    else if (ns !== 'Cancelled') return 'Unknown quotation status';
  }
  return null;
}

const kv = (k, d) => { const r = Q.kvGet.get(k); return r ? JSON.parse(r.v) : d };
const setkv = (k, v) => Q.kvSet.run(k, JSON.stringify(v));
const nowISO = () => new Date().toISOString();
const pad = n => String(n).padStart(2, '0');
const isoD = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const td = () => isoD(new Date());
const ad = n => { const d = new Date(); d.setDate(d.getDate() + n); return isoD(d) };
const names = v => String(v || '').split(', ').filter(Boolean);
function nextRev() { const r = kv('rev', 0) + 1; setkv('rev', r); return r }
function getRec(c, id) { const r = Q.recGet.get(c, id); return r && !r.del ? JSON.parse(r.data) : null }
function putRec(c, id, d, rev, js = JSON.stringify(d)) { const ex = Q.recGet.get(c, id); if (ex) Q.recUpd.run(rev, js, 0, c, id); else Q.recIns.run(c, id, rev, js) }
function delRec(c, id, rev) { Q.recUpd.run(rev, '{}', 1, c, id) }
function audit(user, x) { Q.audIns.run(nowISO(), user ? (user.emp || user.name) : 'system', user ? user.u : 'system', String(x).slice(0, 2000)) }
function collOf(ref) { const p = String(ref).split('-')[0]; return Object.keys(PFX).find(k => PFX[k] === p) }
function findRef(ref) { const c = collOf(ref); return c ? [c, getRec(c, ref)] : [null, null] }
function nextRef(k) { const n = kv('n:' + k, 0) + 1; setkv('n:' + k, n); return PFX[k] + '-' + String(n).padStart(4, '0') }
function serverNote(rev, to, text, ref) { [].concat(to).filter(Boolean).forEach(t => { const id = uid(); putRec('notes', id, { id, to: t, text, ref: ref || '', t: nowISO(), read: 0 }, rev) }) }

const getUser = u => { const r = Q.uGet.get(u); return r ? JSON.parse(r.data) : null };
const putUser = o => Q.uPut.run(o.u, JSON.stringify(o));
const allUsers = () => Q.uAll.all().map(r => JSON.parse(r.data));
const pubUser = o => ({ u: o.u, name: o.name, role: o.role, emp: o.emp, active: o.active !== false, mustChange: !!o.mustChange, mods: o.mods || null });

const DEMO = [
  ['RFQ – Supply of LPG regulators and safety relief valves', 'Khalid Al-Mansoori', 'procurement@demo-petrochem.example', 'RFQ / Request for Quotation', 'Dear ServeGas team,\n\nPlease quote your best price and delivery for the following:\n1) LPG two-stage regulators, 50 kg/h – 12 nos\n2) Safety relief valves 1" – 8 nos\n\nQuotation required by end of next week. Kindly include datasheets.\n\nRegards,\nKhalid', [['RFQ_DP-2291.pdf', 145000]]],
  ['Enquiry for natural gas piping system – new warehouse', 'Omar Haddad', 'omar.haddad@demo-logistics.example', 'New Enquiry', 'Hello,\n\nWe are looking for a contractor for the natural gas piping system for our new warehouse in the Industrial Area (approx. 220 m run). Please let us know your availability for a site visit.\n\nOmar', []],
  ['Follow-up: status of our quotation request SG/Q/1042', 'Nasser Al-Kuwari', 'nasser@demo-utilities.example', 'Customer Follow-up', 'Dear Sir/Madam,\n\nThis is a reminder regarding our quotation request sent last week. Any update on the commercial offer?\n\nBest regards,\nNasser', []],
  ['Introducing our products – industrial gas detectors price list', 'Sales Desk', 'sales@demo-detectors.example', 'Supplier Enquiry', 'Dear Purchasing Manager,\n\nWe would like to introduce our range of fixed and portable gas detectors. Our latest price list and catalogue are attached.\n\nRegards', [['Price_List_2026.xlsx', 54000], ['Catalogue.pdf', 2100000]]],
  ['Purchase Order PO-77821 – Gas manifold skid', 'Yousef Ibrahim', 'yousef.ibrahim@demo-fabrication.example', 'Purchase Order', 'Dear ServeGas,\n\nPlease find attached our purchase order PO-77821 for the gas manifold skid as per your quotation. Kindly confirm the delivery schedule.\n\nYousef', [['PO-77821.pdf', 98000]]],
  ['Technical query – pressure rating of supplied ball valves', 'Eng. Rashid', 'rashid@demo-energy.example', 'Others', 'Hi,\n\nCould your technical team confirm the pressure rating and material certificates of the ball valves supplied under DN-5521? Our inspector needs it before commissioning.\n\nThanks,\nRashid', []],
  ['Payment reminder – Invoice INV-2026-0918 outstanding', 'Accounts Payable', 'ap@demo-supplies.example', 'Accounts & Finance', 'Dear Accounts team,\n\nOur invoice INV-2026-0918 dated last month is now outstanding. Kindly arrange payment or share the payment schedule.\n\nRegards,\nAccounts', [['INV-2026-0918.pdf', 76000]]],
  ['Remittance advice – payment for INV-2026-0874', 'Finance Department', 'finance@demo-petrochem.example', 'Accounts & Finance', 'Dear ServeGas,\n\nPlease find the remittance advice for our payment against your invoice INV-2026-0874.\n\nFinance', [['Remittance_0874.pdf', 42000]]],
  ['Job application – Mechanical Site Engineer (CV attached)', 'Arjun Menon', 'arjun.menon@demo-mail.example', 'HR', 'Dear Hiring Manager,\n\nI am applying for the Mechanical Site Engineer vacancy. My CV is attached for your consideration.\n\nArjun', [['CV_Arjun_Menon.pdf', 182000]]],
  ['Trade licence renewal reminder – action required', 'Business Services', 'notices@demo-gov-services.example', 'Admin', 'Dear Customer,\n\nYour trade licence renewal is due within 30 days. Please submit the renewal documents in time.\n\nBusiness Services', []],
  ['Invitation – Industrial Safety Forum 2026', 'Events Team', 'events@demo-forum.example', 'General Correspondence', 'Dear Sir,\n\nYou are invited to the Industrial Safety Forum 2026. Please confirm participation.\n\nEvents Team', []],
  ['Request for quotation – annual maintenance of gas detection system', 'Fatima Al-Sulaiti', 'facilities@demo-hospital.example', 'RFQ / Request for Quotation', 'Hello,\n\nKindly quote for the annual maintenance contract (AMC) of our gas detection system – 46 detectors, 2 control panels.\n\nRegards,\nFacilities', []],
  ['Requirement for nitrogen generator package', 'Hamad Saleh', 'hamad.saleh@demo-chemicals.example', 'New Enquiry', 'Dear team,\n\nWe require a nitrogen generator package (99.5%, 60 Nm3/h). Please share your technical and commercial proposal.\n\nHamad', [['Process_Data_Sheet.pdf', 210000]]],
  ['Revised price list – stainless steel tubing and fittings', 'Vendor Relations', 'vendors@demo-tubing.example', 'Supplier Enquiry', 'Dear Buyer,\n\nPlease note our revised price list for SS316 tubing and compression fittings effective next month.\n\nVendor Relations', [['Revised_Prices.pdf', 88000]]],
  ['Reminder: site visit confirmation for gas skid inspection', 'Project Coordinator', 'pc@demo-utilities.example', 'Customer Follow-up', 'Dear ServeGas,\n\nAwaiting your confirmation for the site visit and inspection planned for next Tuesday.\n\nThank you', []],
  ['Order confirmation – LPO 4471 for pressure regulators', 'Stores Department', 'stores@demo-facilities.example', 'Purchase Order', 'Dear Sir,\n\nWe confirm our LPO 4471 for the pressure regulators as per your offer. Delivery to our main store.\n\nStores', [['LPO_4471.pdf', 64000]]],
  ['Technical clarification – drawings for gas train assembly', 'Design Office', 'design@demo-epc.example', 'Others', 'Hello,\n\nPlease review the attached GA drawings for the gas train assembly and send your technical comments.\n\nDesign Office', [['GA_Gas_Train_Rev0.pdf', 1450000]]],
  ['Courier pickup – documents for vendor registration', 'Courier Desk', 'pickup@demo-courier.example', 'Admin', 'Dear Customer,\n\nYour courier pickup for vendor registration documents is booked for tomorrow 10:00.\n\nCourier Desk', []]];
const CAT_NEW = { 'New Enquiry':'Client Enquiry / RFQ','RFQ / Request for Quotation':'Client Enquiry / RFQ','Customer Follow-up':'Client Follow-up / PO','Purchase Order':'Client Follow-up / PO','Supplier Enquiry':'Supplier','Accounts & Finance':'Internal / Admin','HR':'Internal / Admin','Admin':'Internal / Admin','General Correspondence':'Info / Others','Others':'Info / Others' };
const CAT_DEPT = { 'Client Enquiry / RFQ': 'Sales', 'Client Follow-up / PO': 'Sales', 'Supplier': 'Operations', 'Internal / Admin': 'Admin', 'Info / Others': '', 'New Enquiry': 'Sales', 'RFQ / Request for Quotation': 'Sales', 'Customer Follow-up': 'Sales', 'Supplier Enquiry': 'Operations', 'Purchase Order': 'Sales', 'Accounts & Finance': 'Accounts & Finance', 'HR': 'HR', 'Admin': 'Admin', 'General Correspondence': 'Admin', 'Others': '' };
function clearTrial(fromDate) { // go-live: remove all trial business data; staff, logins, folders, settings and mailbox connections stay
  const rev = nextRev(), n = {};
  for (const c of [...BUS, 'notes', 'daily', 'mailLog', 'zohoLog']) { const L = Q.recColl.all(c); n[c] = L.length; for (const r of L) delRec(c, r.id, rev) }
  for (const k of Object.keys(PFX)) setkv('n:' + k, 0);
  if (fromDate) putRec('doc', 'mailCap', { v: { fromDate, by: 'GN Master (clear trial data)', at: nowISO() } }, rev);
  return n;
}
function seedDemo(rev) {
  let n = 0; const base = Date.now();
  const have = new Set(Q.recColl.all('eml').map(r => JSON.parse(r.data).msgId));
  DEMO.forEach((m, i) => {
    const msgId = 'demo-' + (i + 1); if (have.has(msgId)) return;
    const d = new Date(base - (i * 4 + 1) * 3600e3 - i * 997e3);
    const ref = nextRef('eml');
    putRec('eml', ref, { ref, demo: true, box: 'company', mailbox: MAILBOX, msgId, convId: 'DEMO-THREAD-' + (i + 1), internetId: '<' + msgId + '@demo.example>', subject: m[0], fromName: m[1], fromEmail: m[2], received: d.toISOString(), rdate: isoD(d), preview: m[4] + '\n\n— DEMO DATA: sample email for allocation testing. No real customer is involved and no email is ever sent from this record.', attachments: m[5].map(([name, size]) => ({ name, size, demo: true })), webLink: '', source: 'DEMO DATA', category: CAT_NEW[m[3]] || m[3], catAuto: true, dept: CAT_DEPT[m[3]] || '', assignee: '', status: 'New / Unprocessed', remarks: '', followUp: '', actions: '', created: isoD(d), hist: [] }, rev);
    n++
  });
  return n
}

function migratePM() { // Asif Ahamed becomes Proposal Manager (manager-level role over the proposal team)
  if (kv('mig:pm1', false) || !kv('init', false)) return;
  tx(() => { const rev = nextRev();
    const u = getUser('asif'); if (u && u.role === 'emp') { u.role = 'pm'; putUser(u) }
    for (const r of Q.recColl.all('emps')) { const e = JSON.parse(r.data); if (e.name === 'Asif Ahamed' && /^Projects( \/ Quotation Approver)?$/.test(e.desig || '')) { e.desig = 'Proposal Manager / Quotation Approver'; putRec('emps', e.id, e, rev) } }
    audit(null, 'Asif Ahamed set up as Proposal Manager / Quotation Approver'); setkv('mig:pm1', true) });
}
/* ---- employee rename / remove (GN Master), also used by data migrations ---- */
const USER_KEYS = new Set(['createdBy', 'assignedByU', 'allocByU', 'updatedBy', 'box', 'to', 'u', 'byU', 'reviewedByU', 'ackByU', 'closedByU']);
function swapName(v, o, n, sub) {
  if (typeof v === 'string') { if (v === o) return n; if (v.includes(', ') && v.split(', ').includes(o)) return v.split(', ').map(x => x === o ? n : x).join(', '); if (sub && v.includes(o)) return v.split(o).join(n); return v }
  if (Array.isArray(v)) return v.map(x => swapName(x, o, n, sub));
  if (v && typeof v === 'object') { const r = {}; for (const k of Object.keys(v)) r[k] = swapName(v[k], o, n, sub); return r }
  return v;
}
function swapUser(v, o, n, key) {
  if (typeof v === 'string') return USER_KEYS.has(key) && v === o ? n : v;
  if (Array.isArray(v)) return v.map(x => swapUser(x, o, n, key));
  if (v && typeof v === 'object') { const r = {}; for (const k of Object.keys(v)) r[k] = swapUser(v[k], o, n, k); return r }
  return v;
}
function renameEmpCore(o, n, ou, nu) { // call inside tx(); o/n = employee names, ou/nu = old/new username (optional)
  const rev = nextRev(), sub = /\s/.test(o) && o.length >= 6; let cnt = 0;
  for (const r of Q.recRaw.all()) {
    if (r.del) continue; let d; try { d = JSON.parse(r.data) } catch (e) { continue }
    let x = o !== n ? swapName(d, o, n, sub) : d; if (ou && nu && ou !== nu) x = swapUser(x, ou, nu, '');
    if (r.coll === 'mbx' && ou && nu && ou !== nu && r.id === ou) { delRec('mbx', ou, rev); x.u = nu; putRec('mbx', nu, x, rev); cnt++; continue }
    const js = JSON.stringify(x); if (js !== r.data) { putRec(r.coll, r.id, x, rev); cnt++ }
  }
  for (const U of allUsers()) { let ch = false; if (U.emp === o) { U.emp = n; ch = true } if (U.name === o) { U.name = n; ch = true } if (ch) putUser(U) }
  if (ou && nu && ou !== nu && getUser(ou)) { const U = getUser(ou); U.u = nu; Q.uDel.run(ou); putUser(U) }
  return cnt;
}
function migrateStaff() { // 2026-12: Aman Sayooj renamed Amal Raj (login amal); Sidharth added as Proposal staff like Amal
  if (!kv('init', false)) return;
  if (!kv('mig:amal1', false)) tx(() => {
    const has = n => Q.recColl.all('emps').some(r => JSON.parse(r.data).name === n);
    if (has('Aman Sayooj') && !has('Amal Raj')) { const nu = getUser('aman') && !getUser('amal') ? 'amal' : null; const c = renameEmpCore('Aman Sayooj', 'Amal Raj', nu ? 'aman' : null, nu); audit(null, `Employee renamed: Aman Sayooj → Amal Raj${nu ? ' (login aman → amal)' : ''}; ${c} records updated`) }
    setkv('mig:amal1', true) });
  if (!kv('mig:fatima1', false)) tx(() => { // v25: name spelt Fatima; login "fathima" and password unchanged
    const has = n => Q.recColl.all('emps').some(r => JSON.parse(r.data).name === n);
    if (has('Fathima Mir') && !has('Fatima Mir')) { const c = renameEmpCore('Fathima Mir', 'Fatima Mir', null, null); audit(null, `Employee renamed: Fathima Mir → Fatima Mir (login fathima unchanged); ${c} records updated`) }
    setkv('mig:fatima1', true) });
  if (!kv('mig:sid1', false)) tx(() => { const rev = nextRev();
    if (!Q.recColl.all('emps').some(r => /^sidharth\b/i.test(JSON.parse(r.data).name))) { const id = uid(); putRec('emps', id, { id, name: 'Sidharth', dept: 'Proposal', desig: 'Proposal', email: '', active: true }, rev) }
    if (!getUser('sidharth') && !allUsers().some(u => u.emp === 'Sidharth')) putUser(mkUser('sidharth', 'Sidharth', 'emp', 'Sidharth', INIT_PW.staff));
    const st = getRec('doc', 'settings'); if (st && st.v && Array.isArray(st.v.quoTeam) && !st.v.quoTeam.includes('Sidharth')) { st.v.quoTeam = st.v.quoTeam.concat('Sidharth'); putRec('doc', 'settings', st, rev) }
    audit(null, 'Employee Sidharth (Proposal) and login sidharth added'); setkv('mig:sid1', true) });
}
function migrateCats() { // 2026-12 (v23): 10 email categories reduced to 5; department stays as it was
  if (kv('mig:cat5', false)) return;
  tx(() => { const rev = nextRev(); let n = 0;
    for (const r of Q.recColl.all('eml')) { const e = JSON.parse(r.data); const c = CAT_NEW[e.category]; if (c && c !== e.category) { e.category = c; putRec('eml', e.ref, e, rev); n++ } }
    if (n) audit(null, `Email categories reduced to 5: ${n} emails moved to the new categories`);
    setkv('mig:cat5', true) });
}
const STAGE_OLD = { 'Estimation submitted': 'Quotation sent to customer', 'Task completed': '' };
function migrateStages() { // 2026-12 (v26): work stage "Estimation submitted" merged into "Quotation sent to customer"; "Task completed" is no longer a stage
  if (kv('mig:stage26', false)) return;
  tx(() => { const rev = nextRev(); let n = 0;
    for (const r of Q.recColl.all('tasks')) { const t = JSON.parse(r.data); if (Object.hasOwn(STAGE_OLD, t.stage)) { t.stage = STAGE_OLD[t.stage]; putRec('tasks', t.ref, t, rev); n++ } }
    if (n) audit(null, `Work stages simplified: ${n} tasks moved to the new stages`);
    setkv('mig:stage26', true) });
}
/* ---- task steps (v29) ----
   One order for quotation work: Estimation in progress → Submit for review → Approved → Quotation sent to customer → Waiting for customer
   reply → Won / Lost. The quotation is the one source: whenever its status changes, the tasks linked to it move with it, so the approver
   approves once. This block is the same text in server/core.js and in the browser test backend of index.html (npm test compares them). */
const STEP = ['Estimation in progress', 'Approved', 'Quotation sent to customer', 'Waiting for customer reply'];
const stepOfQuo = s => s === 'Approved and Ready for Submission' ? STEP[1] : s === 'Submitted' ? STEP[2] : s === 'Under Customer Review' ? STEP[3] : '';
const taskOpen_ = t => !t.draft && t.status !== 'Completed' && t.status !== 'Cancelled';
const withCustomer = t => !!t.sentOld || t.stage === STEP[2] || t.stage === STEP[3]; // the quotation has gone out: the task is not counted overdue
const enqOfTask = t => t.enqRef || (t.emlRef && (getRec('eml', t.emlRef) || {}).enqRef) || '';
function tasksOfQuo(q) { // open tasks this quotation belongs to; one made from the enquiry itself belongs to its preparer's task for that enquiry
  const L = Q.recColl.all('tasks').map(r => JSON.parse(r.data)).filter(taskOpen_);
  let R = L.filter(t => t.quoRef === q.ref);
  if (!R.length && q.taskRef) R = L.filter(t => t.ref === q.taskRef && !t.quoRef);
  if (!R.length && q.enqRef && q.status !== 'Cancelled') R = L.filter(t => t.assignee === q.by && !t.quoRef && enqOfTask(t) === q.enqRef).slice(-1);
  return R;
}
const holdsQuo = (U, q) => !!U.emp && Q.recColl.all('tasks').some(r => { const t = JSON.parse(r.data); return t.quoRef === q.ref && t.assignee === U.emp && taskOpen_(t) });
function linkQuo(t, q) { Object.assign(t, { quoRef: q.ref, quoVal: +q.value || 0, quoCur: q.currency || 'QAR', quoSt: q.status || 'Draft', quoAppr: q.approver || '' }) }
function moveTask(t, q, os, who, un) { // the quotation went from os to q.status: put the task on the matching step; returns what happened, '' = nothing
  const ns = q.status, was = t.status, held = was === TS0, now = nowISO(), st = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Qatar' });
  let a = '', what = '', note = '';
  t.ev = t.ev || []; t.hist = t.hist || [];
  if (qPendS(ns)) {
    if (qPendS(os)) return '';
    a = 'submit'; what = 'submitted for review'; t.status = 'Pending Review'; t.review = 'Pending Review'; t.submittedAt = now; t.stage = '';
    if (t.assignee === q.by && t.ack !== 'Acknowledged') { t.ack = 'Acknowledged'; t.ackAt = t.ackAt || now }
  } else if (ns === 'Returned for Correction') {
    a = 'return'; what = 'returned for correction'; note = q.returnNote || ''; if (!held) t.status = 'Rejected / Reopened'; t.review = 'Returned'; t.stage = '';
    if (note) t.comments = (t.comments || []).concat({ t: now, by: who, text: note });
  } else if (ns === 'Draft') {
    if (!os || os === 'Returned for Correction') return '';
    a = 'revise'; what = 'quotation taken back for changes'; if (!held) t.status = 'In Progress'; t.review = 'Not submitted'; t.stage = STEP[0];
  } else if (ns === 'Cancelled') {
    a = 'quocancel'; what = 'quotation cancelled'; if (!held) t.status = 'In Progress'; t.review = 'Not submitted'; t.stage = STEP[0];
    for (const k of ['quoRef', 'quoVal', 'quoCur', 'quoSt', 'quoAppr']) delete t[k];
  } else if (ns === 'Won' || ns === 'Lost') {
    a = ns.toLowerCase(); what = `quotation ${a} – task completed`; note = (ns === 'Won' ? q.po && 'PO ' + q.po : q.reason) || '';
    Object.assign(t, { status: 'Completed', review: 'Approved', completedAt: now, progress: 100, outcome: ns, stage: '', approvedBy: q.approvedBy || t.approvedBy || '' });
  } else if (stepOfQuo(ns)) {
    a = ns === 'Approved and Ready for Submission' ? 'approveq' : 'stage'; t.stage = stepOfQuo(ns); note = a === 'stage' ? t.stage : ''; what = a === 'stage' ? t.stage : 'approved – send the quotation to the customer';
    if (!held) t.status = 'In Progress'; t.review = 'Approved'; t.approvedBy = q.approvedBy || who; t.stageAt = now; t.stageBy = who;
  } else return '';
  if (Q_AFTER.includes(ns) && !t.sentAt) t.sentAt = q.submitted || now;
  t.ev.push({ t: now, u: who, un, a, s: t.status, from: was, note });
  t.hist.push(`${st} ${what} (${q.ref}) by ${who}${note && a !== 'stage' ? ': ' + note : ''}`);
  return what;
}
function mirrorMail(t, rev, who) { // the email the task came from shows the same position (index.html mirrorEml)
  const e = t.emlRef && getRec('eml', t.emlRef); if (!e || e.status === 'Filed') return;
  const m = { 'In Progress': 'In Progress', 'Waiting for Information': 'On Hold', 'On Hold': 'On Hold', 'Pending Review': 'In Progress', 'Completed': 'Completed' }[t.status] || 'Assigned';
  if (e.status === m && e.taskStatus === t.status) return;
  e.taskRef = t.ref; e.taskStatus = t.status; e.hist = e.hist || [];
  if (e.status !== m) { e.hist.push(`${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Qatar' })} ${e.status} → ${m} (task ${t.ref}: ${t.status}, ${who})`); e.status = m; if (m === 'Completed') e.completedAt = nowISO() }
  putRec('eml', e.ref, e, rev);
}
function quoMoveTasks(U, q, old, rev, ops) { // after a quotation was saved
  const os = old ? old.status || '' : '', who = U.emp || U.name;
  if (old && os === q.status && old.value === q.value && old.approver === q.approver) return;
  for (const t of tasksOfQuo(q)) {
    linkQuo(t, q);
    const own = ops.some(o => o && o.c === 'tasks' && String(o.id) === t.ref && o.set && 'status' in o.set); // the page moves this task itself in the same save
    const what = own || os === q.status ? '' : moveTask(t, q, os, who, U.u);
    putRec('tasks', t.ref, t, rev);
    if (!what) continue;
    mirrorMail(t, rev, who);
    serverNote(rev, [...new Set([t.assignee, t.assignedByU, ...(t.watchers || [])])].filter(x => x && x !== U.u && x !== U.emp && x !== q.by && x !== q.approver), `${t.ref} – ${what} (${who}): ${t.title || ''}`, t.ref);
  }
}
function stepGuard(old, set) { // no step can be skipped, whatever page or older version sends it
  const q = old.quoRef ? getRec('quo', old.quoRef) : null, s = q ? q.status : '', step = stepOfQuo(s);
  if (STEP.indexOf(set.stage) > 0 && set.stage !== old.stage && set.stage !== step) return `“${set.stage}” opens only after the earlier steps are done (price approved by the manager first). Please reload the page.`;
  if (!step && !qPendS(s)) return null;
  if (set.status === 'Completed' && old.status !== 'Completed') return qPendS(s) ? `quotation ${q.ref} is waiting for approval by ${q.approver || 'the approver'} – approve the quotation, the task moves with it. Please reload the page.` : `quotation ${q.ref} is still open – the task is completed when it is marked Won or Lost. Please reload the page.`;
  if (set.status === 'Pending Review' && old.status !== 'Pending Review' && step) return `quotation ${q.ref} is already approved – continue with the next step. Please reload the page.`;
  if (set.status === 'Rejected / Reopened' && set.review === 'Returned' && qPendS(s)) return `quotation ${q.ref} is with ${q.approver || 'the approver'} – only the approver can return it`;
  return null;
}
function migrateSteps() { // 2026-12 (v29): put every open task on the new step order. Nothing is deleted or completed without a decided quotation; notes stay in the task history
  if (kv('mig:step29', false)) return;
  tx(() => {
    const rev = nextRev(), n = { moved: 0, sent: 0, noPrice: 0 }, st = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Qatar' });
    const quos = Q.recColl.all('quo').map(r => JSON.parse(r.data)).filter(q => q.status !== 'Cancelled');
    for (const r of Q.recColl.all('tasks')) {
      const t = JSON.parse(r.data); if (!taskOpen_(t)) continue;
      const before = JSON.stringify(t), sent = t.stage === STEP[2] || t.stage === STEP[3], was = t.stage, er = enqOfTask(t);
      const hard = quos.find(q => q.ref === t.quoRef) || (!t.quoRef && quos.find(q => q.taskRef === t.ref));
      const q = hard || (!t.quoRef && er && quos.filter(x => x.enqRef === er && x.by === t.assignee && x.status !== 'Lost' && x.status !== 'Won').pop()) || null;
      const say = x => { t.hist = (t.hist || []).concat(`${st} new step order: ${x}`) };
      if (!q) { // sent without a price or an approval: it stays where it is and shows what is missing
        if (sent && !t.sentOld) { t.sentOld = { at: t.stageAt || '', by: t.stageBy || '' }; n.noPrice++; say(`“${was}” was set before prices and approvals were recorded – add the price to bring it into the sales pipeline`) }
      } else {
        if (sent && q.status === 'Approved and Ready for Submission') { // approved, and the task says it was sent: the quotation follows
          q.status = was === STEP[3] ? 'Under Customer Review' : 'Submitted'; q.submitted = q.submitted || isoD(new Date(t.stageAt || nowISO())); q.submittedBy = q.submittedBy || t.stageBy || ''; q.custSubmittedAt = q.custSubmittedAt || t.stageAt || nowISO();
          q.method = q.method || 'Email'; q.subDetails = q.subDetails || `Marked as sent on task ${t.ref}`; q.hist = (q.hist || []).concat(`${st} Approved and Ready for Submission → ${q.status}: task ${t.ref} already said “${was}”`); putRec('quo', q.ref, q, rev); n.sent++;
        } else if (sent && !Q_AFTER.includes(q.status)) t.sentOld = { at: t.stageAt || '', by: t.stageBy || '' };
        linkQuo(t, q);
        const s = q.status, step = stepOfQuo(s), pause = [TS0, 'Waiting for Information', 'On Hold'].includes(t.status);
        if (qPendS(s)) { if (t.status !== TS0) t.status = 'Pending Review'; t.review = 'Pending Review'; t.submittedAt = t.submittedAt || q.submittedForApprovalAt || nowISO(); t.stage = '' }
        else if (step) { t.stage = step; if (!pause && !(t.status === 'Rejected / Reopened' && t.review === 'Returned')) { t.status = 'In Progress'; t.review = 'Approved' } t.approvedBy = q.approvedBy || t.approvedBy || ''; if (step !== STEP[1] && !t.sentAt) t.sentAt = q.submitted || nowISO() }
        else if (s === 'Won' || s === 'Lost') { t.stage = ''; if (hard && t.status !== 'Rejected / Reopened') Object.assign(t, { status: 'Completed', review: 'Approved', completedAt: s === 'Won' && q.wonAt || nowISO(), progress: 100, outcome: s, sentAt: q.submitted || '' }) }
        else { t.stage = t.status === 'In Progress' ? STEP[0] : ''; if (t.status === 'Pending Review') { t.status = s === 'Returned for Correction' ? 'Rejected / Reopened' : 'In Progress'; t.review = s === 'Returned for Correction' ? 'Returned' : 'Not submitted'; if (t.status === 'In Progress') t.stage = STEP[0] } }
        const o = JSON.parse(before); if (o.status !== t.status || (o.stage || '') !== (t.stage || '')) say(`${[o.status, o.stage].filter(Boolean).join(' / ')} → ${[t.status, t.stage].filter(Boolean).join(' / ')} (quotation ${q.ref}: ${s})`);
      }
      if (JSON.stringify(t) !== before) { putRec('tasks', t.ref, t, rev); mirrorMail(t, rev, 'new step order'); n.moved++ }
    }
    if (n.moved) audit(null, `Tasks put on the new step order: ${n.moved} open tasks updated, ${n.sent} approved quotations marked as sent because their task said so, ${n.noPrice} tasks marked as sent earlier without a price`);
    setkv('mig:step29', true);
  });
}
/* ---- end of task steps ---- */
function migrate() { // upgrade older databases: Asif's designation, quotation workflow settings and statuses
  migratePM(); migrateStaff(); migrateCats(); migrateStages();
  if (!getRec('doc', 'mfold')) tx(() => putRec('doc', 'mfold', { v: MFOLD.slice() }, nextRev()));
  if (!kv('mig:quo2', false)) migrateQuo();
  if (!kv('mig:step29', false) && Q.recColl.all('tasks').length) try { snapshotTo(path.join(BACKUP_DIR, `erp-${isoD(new Date()).replace(/-/g, '')}-${[new Date().getHours(), new Date().getMinutes(), new Date().getSeconds()].map(pad).join('')}.sqlite`)) } catch (e) { console.error('Backup before the new step order failed', e) }
  migrateSteps();
}
function migrateQuo() {
  tx(() => { const rev = nextRev(); const st = getRec('doc', 'settings');
    if (st) { delete st.v.quoApprovers; st.v = { ...QUO_DEFAULTS, ...st.v }; putRec('doc', 'settings', st, rev) }
    for (const r of Q.recColl.all('emps')) { const e = JSON.parse(r.data); if (e.name === 'Asif Ahamed' && e.desig === 'Projects') { e.desig = 'Projects / Quotation Approver'; putRec('emps', e.id, e, rev) } }
    for (const r of Q.recColl.all('quo')) { const q = JSON.parse(r.data); const before = JSON.stringify(q); quoLegacy(q); if (JSON.stringify(q) !== before) putRec('quo', q.ref, q, rev) }
    setkv('mig:quo2', true) });
}
function ctx() {
  const emps = Q.recColl.all('emps').map(r => JSON.parse(r.data));
  const settings = (getRec('doc', 'settings') || { v: {} }).v;
  return { pteam: new Set(((settings.quoTeam && settings.quoTeam.length) ? settings.quoTeam : QUO_DEFAULTS.quoTeam)), team: new Set(emps.filter(e => e.dept === 'Projects').map(e => e.name)), amTeam: new Set(emps.filter(e => AM_DEPTS.includes(e.dept)).map(e => e.name)), settings, emps };
}
function involved(U, c, d) {
  const me = U.emp, o = names(d[OWN[c]]), w = [].concat(d.watchers || []);
  return (!!me && (o.includes(me) || w.includes(me) || d.approver === me || d.approvedBy === me || [].concat(d.reviewers || []).includes(me) || d.reviewer === me)) || d.createdBy === U.u || d.assignedByU === U.u || d.allocByU === U.u;
}
function canSee(U, c, d, X) {
  const r = U.role;
  if (c === 'doc' || c === 'emps' || c === 'daily') return true;
  if (c === 'mailLog' || c === 'zohoLog') return r !== 'emp';
  if (c === 'mbx') return d.u === U.u || r === 'admin';
  if (c === 'notes') return d.to === U.u || d.to === r || (!!U.emp && d.to === U.emp);
  if (!BUS.includes(c)) return false;
  if (c === 'tasks' && d.draft && d.assignedByU !== U.u && r !== 'admin' && r !== 'gm') return false;
  const mine = involved(U, c, d);
  if (c === 'eml' && d.box && d.box !== 'company') return d.box === U.u || mine || (r === 'admin' && !!X.settings.mgmtMailboxAccess);
  if (r === 'admin' || r === 'gm' || r === 'bse') return true;
  if (mine) return true;
  const o = names(d[OWN[c]]), w = [].concat(d.watchers || []);
  if (r === 'pm' && (o.some(n => X.pteam.has(n)) || w.some(n => X.pteam.has(n)))) return true;
  if (r === 'pm') return false;
  if (r === 'tm') return o.some(n => X.team.has(n)) || w.some(n => X.team.has(n)) || d.dept === 'Projects';
  if (r === 'am') return c === 'ops' || (c === 'tasks' && d.kind !== 'wf') || AM_DEPTS.includes(d.dept) || o.some(n => X.amTeam.has(n));
  return false;
}
/* v37: the Accounts & Operations Manager reads every business record like the General Manager, and the Technical Manager gets them for the
   Reports and Day-wise pages (marked x = outside the team); canSee still decides what may be changed. Personal mailboxes and other people's drafts stay private. */
function canRead(U, c, d, X) {
  return canSee(U, c, d, X) || ((U.role === 'am' || U.role === 'tm') && BUS.includes(c) && !(c === 'tasks' && d.draft) && !(c === 'eml' && d.box && d.box !== 'company'));
}
function isTaskMgr(U, t, X) {
  if (U.role === 'admin' || U.role === 'gm') return true;
  if (t.assignedByU === U.u) return true;
  if (U.emp && [].concat(t.watchers || []).includes(U.emp) && t.assignee !== U.emp) return true;
  if (U.role === 'tm' && (X.team.has(t.assignee) || t.dept === 'Projects')) return true;
  if (U.role === 'pm' && X.pteam.has(t.assignee) && t.assignee !== U.emp) return true;
  if (U.role === 'am' && t.kind !== 'wf' && X.amTeam.has(t.assignee)) return true;
  return isReviewer(U, t);
}
/* v40: the Accounts & Operations Manager chooses who reviews a task he submits: the General Manager, the Technical Manager, Business Support
   or the person who allocated it. That person may then approve or return it. */
function isReviewer(U, t) { return !!U.emp && t.reviewer === U.emp && t.assignee !== U.emp && ['Pending Review', 'Completed'].includes(t.status) }
function reviewerGuard(U, old, set) {
  if ('assignee' in set && set.assignee !== old.assignee) { if (old.reviewer || set.reviewer) set.reviewer = ''; return null }
  if (!('reviewer' in set)) return null;
  if (U.role !== 'am' || !U.emp || old.assignee !== U.emp) { delete set.reviewer; return null }
  const x = allUsers().find(y => y.emp === set.reviewer);
  return x && x.emp !== U.emp && (['gm', 'tm', 'bse'].includes(x.role) || x.u === old.assignedByU) ? null : 'this person cannot be chosen as the reviewer';
}
const TASK_LOCK = ['assignee', 'priority', 'deadline', 'title', 'kind', 'assignedBy', 'assignedByU', 'verified', 'rating', 'dept'];
function guard(U, c, id, old, op, X) {
  const set = op.set || {}, r = U.role, priv = r !== 'emp';
  if (c === 'doc') { if (!DOCS.has(id)) return 'unknown document'; if (id === 'mailCap') return ['admin', 'gm', 'bse'].includes(r) ? null : 'only GN Master, the General Manager or the Business Support Executive can change the email capture date'; if (id === 'settings' || id === 'depts') return r === 'admin' ? null : 'admin only'; return priv ? null : 'not permitted' }
  if (c === 'emps') return r === 'admin' ? null : 'admin only';
  if (c === 'daily') return priv ? null : 'not permitted';
  if (c === 'mbx') { const d = old || set; return (d.u === U.u && id === U.u) || r === 'admin' ? null : 'not your mailbox' }
  if (c === 'mailLog' || c === 'zohoLog') return old ? 'append only' : (priv ? null : 'not permitted');
  if (c === 'notes') { if (!old) return null; if (!canSee(U, c, old, X)) return 'not permitted'; for (const k of Object.keys(set)) if (k !== 'read') delete set[k]; return null }
  if (!BUS.includes(c)) return 'unknown collection';
  if (c === 'tasks' && Object.hasOwn(STAGE_OLD, set.stage)) set.stage = STAGE_OLD[set.stage]; // a page still open on the older version
  if (op.del) return r === 'admin' ? null : 'only GN Master can delete records';
  if (!old) {
    const d = set;
    if (c === 'eml') { const box = d.box || 'company'; if (box === 'company' && !priv) return 'only authorised users can capture company mailbox emails'; if (box !== 'company' && box !== U.u) return 'not your mailbox'; d.box = box }
    if (c === 'tasks' && d.kind !== 'wf' && !MGR.includes(r)) return 'only management can assign additional management tasks';
    if (c === 'tasks') { delete d.reviewer; d.assignedByU = U.u; d.assignedBy = U.emp || U.name }
    if (c === 'quo') { const w = quoGuard(U, null, d, X, op); if (w) return w }
    d.createdBy = U.u; return null
  }
  if (!canSee(U, c, old, X)) return 'not permitted';
  delete set.ref; delete set.createdBy; delete set.box;
  if (c === 'quo') { const w = quoGuard(U, old, set, X, op); if (w) return w }
  if (c === 'eml' && (old.box || 'company') === 'company' && !priv) { delete set.category; const own = old.assignee === U.emp && !!U.emp; if ('assignee' in set && !own) delete set.assignee; if (!(own && set.assignee)) delete set.dept } // the assignee may pass a wrongly allocated email on (dept follows the new person) or return it
  if (c === 'tasks') {
    const mgr = isTaskMgr(U, old, X);
    // the assignee of an email task may pass it on to the correct colleague (wrongly allocated email); the original allocator keeps monitoring
    const pass = !mgr && !!U.emp && old.assignee === U.emp && old.kind === 'wf' && !!old.emlRef && typeof set.assignee === 'string' && set.assignee !== U.emp && X.emps.some(e => e.name === set.assignee && e.active !== false);
    if (!mgr) { TASK_LOCK.forEach(k => { if (pass && (k === 'assignee' || k === 'dept')) return; delete set[k] }); if (op.app && !pass) delete op.app.watchers; if (set.status === 'Completed' && old.status !== 'Completed') set.status = 'Pending Review'; if (set.review === 'Approved') delete set.review }
    if ('deadline' in set && set.deadline !== old.deadline) { set.dueN = ''; set.odN = '' }
    const w = stepGuard(old, set) || reviewerGuard(U, old, set); if (w) return w;
  }
  return null
}
function idOf(c, d) { return c === 'mbx' ? d.u : (BUS.includes(c) ? d.ref : d.id) }

function stateFor(U, since, aud) {
  const X = ctx(), recs = [], del = [];
  const rows = since > 0 ? Q.recSince.all(since) : Q.recAll.all();
  for (const r of rows) {
    if (r.del) { if (since > 0) del.push({ c: r.coll, id: r.id }); continue }
    const d = JSON.parse(r.data);
    if (canRead(U, r.coll, d, X)) recs.push(U.role === 'tm' && !canSee(U, r.coll, d, X) ? { c: r.coll, id: r.id, d, x: 1 } : { c: r.coll, id: r.id, d }); else if (since > 0) del.push({ c: r.coll, id: r.id });
  }
  const full = ['admin', 'gm', 'am', 'tm', 'bse'].includes(U.role);
  const teamU = U.role === 'pm' ? new Set(allUsers().filter(x => X.pteam.has(x.emp)).map(x => x.u).concat(U.u)) : new Set([U.u]);
  const A = (aud > 0 ? Q.audSince.all(aud) : Q.audLast.all(4000)).filter(a => full || teamU.has(a.un)).map(a => ({ id: a.id, iso: a.iso, t: new Date(a.iso).toLocaleString('en-GB'), u: a.u, un: a.un, x: a.x }));
  return { rev: kv('rev', 0), aud: Q.audMax.get().m, recs, del, audit: A, users: allUsers().map(pubUser), me: { ...pubUser(U), desig: (X.emps.find(e => e.name === U.emp) || {}).desig || '' }, serverTime: nowISO(), tz: process.env.TZ };
}

function applySync(U, ops, audits) {
  const X = ctx(), rejected = [], applied = [];
  tx(() => {
    const rev = nextRev();
    for (const op of (Array.isArray(ops) ? ops : []).slice(0, 2000)) {
      if (!op || typeof op !== 'object') { rejected.push({ reason: 'invalid' }); continue }
      const c = op.c, id = String(op.id || '');
      if (!COLLS.has(c) || !id || id.length > 120) { rejected.push({ c, id, reason: 'invalid' }); continue }
      const old = getRec(c, id);
      if (!old && op.del) continue;
      op.set = op.set && typeof op.set === 'object' && !Array.isArray(op.set) ? op.set : {};
      if (op.app && typeof op.app !== 'object') op.app = null;
      for (const o of [op.set, op.app]) if (o) for (const k of ['__proto__', 'constructor', 'prototype']) delete o[k];
      const why = guard(U, c, id, old, op, X);
      if (why) { rejected.push({ c, id, reason: why }); continue }
      if (op.del) { delRec(c, id, rev); applied.push({ c, id }); continue }
      let d;
      if (!old) {
        d = { ...op.set }; for (const [f, items] of Object.entries(op.app || {})) d[f] = (Array.isArray(d[f]) ? d[f] : []).concat(items);
        if (c === 'eml' && d.msgId && Q.emlDup.get(id, String(d.msgId), d.box || 'company')) { rejected.push({ c, id, reason: 'duplicate email (already imported)' }); continue }
        if (BUS.includes(c)) d.ref = id; else if (c === 'mbx') d.u = id; else if (c !== 'doc' && c !== 'daily') d.id = id;
      } else {
        d = { ...old }; for (const [f, v] of Object.entries(op.set)) { if (v === null) delete d[f]; else d[f] = v }
        for (const [f, items] of Object.entries(op.app || {})) if (Array.isArray(items)) { const cur = Array.isArray(d[f]) ? d[f] : []; const seen = new Set(cur.map(x => JSON.stringify(x))); d[f] = cur.concat(items.filter(x => !seen.has(JSON.stringify(x)))) }
      }
      d.updatedAt = nowISO(); d.updatedBy = U.u;
      const js = JSON.stringify(d); if (js.length > REC_MAX) { rejected.push({ c, id, reason: `record too large (over ${REC_MAX / 1024} KB)` }); continue }
      putRec(c, id, d, rev, js); applied.push({ c, id });
      if (c === 'quo') quoMoveTasks(U, d, old, rev, ops);
    }
    for (const a of (Array.isArray(audits) ? audits : []).slice(0, 500)) if (a && a.x) audit(U, a.x);
  });
  if (applied.length || (audits && audits.length)) broadcast();
  return { rev: kv('rev', 0), rejected, applied: applied.length };
}

const NAME_MAP = { Aman: 'Amal Raj', Amal: 'Amal Raj', 'Aman Sayooj': 'Amal Raj', Sidharth: 'Sidharth', Jithu: 'Jithu Bhaskar', Absar: 'Muhammed Absar', Leo: 'Leogin Joshi', Asif: 'Asif Ahamed', Saffdar: 'Abdul Saffdar', Fathima: 'Fatima Mir', Fatima: 'Fatima Mir', 'Fathima Mir': 'Fatima Mir', 'JITHU BHASKAR': 'Jithu Bhaskar' };
function importLegacy(U, o) {
  if (!o || typeof o !== 'object' || !Array.isArray(o.enq)) throw Object.assign(new Error('Not a dashboard backup file'), { code: 400 });
  const mp = s => s ? String(s).split(', ').map(x => NAME_MAP[x] || x).join(', ') : s;
  let added = 0, skipped = 0;
  tx(() => {
    const rev = nextRev();
    for (const k of BUS) {
      for (const r0 of (o[k] || [])) {
        if (!r0 || !r0.ref) continue;
        if (getRec(k, r0.ref)) { skipped++; continue }
        const r = { ...r0, hist: r0.hist || [] }; const f = OWN[k]; if (r[f]) r[f] = mp(r[f]);
        if (k === 'eml') r.box = r.box || 'company';
        if (k === 'quo') quoLegacy(r);
        if (k === 'tasks') { r.kind = r.kind || 'mgmt'; if (r.status === 'Assigned') r.status = TS0; if (Object.hasOwn(STAGE_OLD, r.stage)) r.stage = STAGE_OLD[r.stage] }
        putRec(k, r.ref, r, rev); added++;
        const num = +String(r.ref).split('-')[1] || 0; if (num > kv('n:' + k, 0)) setkv('n:' + k, num);
      }
      const n = o.n && +o.n[k]; if (n > kv('n:' + k, 0)) setkv('n:' + k, n);
    }
    for (const [d, x] of Object.entries(o.daily || {})) if (!getRec('daily', d)) putRec('daily', d, { ...x }, rev);
    if (Array.isArray(o.cats)) { const cur = (getRec('doc', 'cats') || { v: [] }).v; putRec('doc', 'cats', { v: [...new Set([...cur, ...o.cats])] }, rev) }
    for (const n of (o.notes || []).slice(0, 500)) { const id = n.id || uid(); if (!getRec('notes', id)) putRec('notes', id, { ...n, id, to: NAME_MAP[n.to] || n.to }, rev) }
    for (const a of (o.audit || []).slice(0, 3000).reverse()) Q.audIns.run(a.iso || nowISO(), a.u || 'system', 'legacy', '[imported] ' + a.x);
    audit(U, `Imported previous dashboard backup: ${added} records added, ${skipped} already present`);
  });
  broadcast(); return { added, skipped };
}
function deadlineJob() {
  try {
    const t = td(), soon = ad(1); let changed = false;
    tx(() => {
      let rev = 0; const R = () => rev || (rev = nextRev());
      for (const row of Q.recColl.all('tasks')) {
        const x = JSON.parse(row.data); if (!x.deadline || x.status === 'Completed' || withCustomer(x)) continue;
        const to = [x.assignee, x.assignedByU].filter(Boolean);
        if (x.deadline < t && x.odN !== x.deadline) { x.odN = x.deadline; serverNote(R(), to, `Overdue: ${x.ref} – ${x.title} (due ${x.deadline})`, x.ref); putRec('tasks', x.ref, x, R()); changed = true }
        else if (x.deadline >= t && x.deadline <= soon && x.dueN !== x.deadline) { x.dueN = x.deadline; serverNote(R(), x.assignee, `Deadline approaching: ${x.ref} – ${x.title} (due ${x.deadline})`, x.ref); putRec('tasks', x.ref, x, R()); changed = true }
      }
      const cfg = { ...QUO_DEFAULTS, ...((getRec('doc', 'settings') || { v: {} }).v) }, now = Date.now();
      for (const row of Q.recColl.all('tasks')) {
        const x = JSON.parse(row.data); if (x.draft || x.status !== TS0 || x.ackN) continue;
        if (x.allocatedAt && now - Date.parse(x.allocatedAt) > 24 * 3600e3) { x.ackN = nowISO(); serverNote(R(), [x.assignee, x.assignedByU].filter(Boolean), `Not acknowledged for over 24 h: ${x.ref} – ${x.title} (assigned to ${x.assignee})`, x.ref); putRec('tasks', x.ref, x, R()); changed = true }
      }
      for (const row of Q.recColl.all('quo')) {
        const q = JSON.parse(row.data); let ch = false;
        if (q.status === 'Approved and Ready for Submission' && q.approvedAt && now - Date.parse(q.approvedAt) > (+cfg.quoSubmitSLA || 2) * 864e5 && q.subN !== q.approvedAt) { q.subN = q.approvedAt; serverNote(R(), [q.by, q.approvedBy].filter(Boolean), `Approved quotation ${q.ref} (${q.customer || ''}) has not been submitted to the customer within ${cfg.quoSubmitSLA} day(s) of approval`, q.ref); ch = true }
        const pre = !q.status || ['Draft', 'Submitted for Approval', 'Returned for Correction', 'Approved and Ready for Submission'].includes(q.status) || /^Pending Approval/.test(q.status);
        if (pre && q.expSub && q.expSub <= ad(2) && q.expN !== q.expSub) { q.expN = q.expSub; serverNote(R(), [...new Set([q.by, q.approver || cfg.quoApprover].filter(Boolean))], `Quotation ${q.ref} (${q.customer || ''}) expected submission ${q.expSub} – current status: ${q.status}`, q.ref); ch = true }
        if (ch) { putRec('quo', q.ref, q, R()); changed = true }
      }
    });
    if (changed) broadcast();
  } catch (e) { console.error('deadline job', e) }
}


/* ---- first start: employees, settings and logins ---- */
function init() {
  tx(() => {
    if (kv('init', false)) return; const rev = nextRev();
    if (!Q.recColl.all('emps').length) EMPS.forEach(([name, dept, desig]) => { const id = uid(); putRec('emps', id, { id, name, dept, desig, email: '', active: true }, rev) });
    if (!getRec('doc', 'depts')) putRec('doc', 'depts', { v: DEPTS.slice() }, rev);
    if (!getRec('doc', 'cats')) putRec('doc', 'cats', { v: CATS.slice() }, rev);
    if (!getRec('doc', 'settings')) putRec('doc', 'settings', { v: { mail: { provider: 'm365', tenant: '', clientId: '', mailbox: process.env.COMPANY_MAILBOX || MAILBOX, auto: true, interval: 10, sla: 4, initDays: 7, relayUrl: '' }, zoho: { dc: 'com', clientId: '', orgId: '', orgName: '', proxy: '', auto: false, interval: 60 }, mgmtMailboxAccess: false, sendEnabled: false, ...QUO_DEFAULTS } }, rev);
    if (!getRec('doc', 'mailState')) putRec('doc', 'mailState', { v: { status: 'Not connected', account: '', lastSync: '', lastError: '', connectedAt: '' } }, rev);
    if (!getRec('doc', 'zohoState')) putRec('doc', 'zohoState', { v: { status: 'Not connected', lastSync: '', lastError: '', connectedAt: '', orgs: [] } }, rev);
    if (!allUsers().length) { putUser(mkUser('gn', 'GN Master Management', 'admin', '', INIT_PW.admin)); EMPS.forEach(([name, , , u, role]) => putUser(mkUser(u, name, role, name, INIT_PW.staff))) }
    if (process.env.SEED_DEMO === '1') seedDemo(rev);
    // these one-time upgrades describe changes already built into EMPS above
    setkv('mig:pm1', true); setkv('mig:amal1', true); setkv('mig:sid1', true); setkv('mig:fatima1', true); setkv('mig:quo2', true); setkv('mig:cat5', true); setkv('mig:stage26', true); setkv('mig:step29', true);
    setkv('init', true);
    audit(null, `Server database initialised (${EMPS.length} employee accounts and GN Master; every account must set a new password at first sign-in)`);
  });
}
function ensure() { init(); migrate() }
function wipe() { // GN Master "Reset all data": business data, counters and files go; logins stay
  tx(() => { db.exec("DELETE FROM rec; DELETE FROM kv WHERE k<>'rev'; DELETE FROM files;"); });
  try { for (const f of fs.readdirSync(FILES_DIR)) fs.rmSync(path.join(FILES_DIR, f), { force: true }) } catch (e) { }
  init(); migrate();
}

module.exports = {
  get db() { return db }, Q, tx, uid, kv, setkv, nowISO, isoD, nextRev, getRec, putRec, delRec, audit, findRef, nextRef, serverNote, clearTrial,
  getUser, putUser, allUsers, pubUser, mkUser, checkPw, setPw, checkPwAsync, hashPwAsync, ctx, moveTask, linkQuo, canSee, canRead, stateFor, applySync, importLegacy, deadlineJob,
  seedDemo, renameEmpCore, ensure, wipe, init, migrate, open, configProblems, acquireLease, releaseLease, listBackups,
  COMPANY, MAILBOX, ROLES, BUS, INIT_PW, INIT_PW_PUBLIC, CAT_DEPT, CAT_NEW, DATA_DIR, FILES_DIR, BACKUP_DIR, DB_FILE, LIVE_FILE, LIVE: !!LIVE_DIR, ON_AZURE, PROD,
  snapshotTo, snapshotToAsync, persist,
  setBroadcast: f => { broadcastHook = f }, broadcast,
};
