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
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'erp.sqlite');
/* Azure App Service keeps files only under /home, but /home is a network share (SMB/CIFS) whose file locks
   SQLite cannot rely on. So on Azure (or when LIVE_DB_DIR is set) the database runs on the fast local disk and
   a consistent copy is written to DATA_DIR a few seconds after every change (and on shutdown). */
const ON_AZURE = !!process.env.WEBSITE_SITE_NAME;
const LIVE_DIR = process.env.LIVE_DB_DIR || (ON_AZURE ? path.join(require('node:os').tmpdir(), 'servegas-erp-live') : '');
let LIVE_FILE = DB_FILE;
if (LIVE_DIR) {
  fs.mkdirSync(LIVE_DIR, { recursive: true }); LIVE_FILE = path.join(LIVE_DIR, 'erp.sqlite');
  for (const x of ['', '-wal', '-shm', '-journal']) fs.rmSync(LIVE_FILE + x, { force: true });
  if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, LIVE_FILE);
}
const db = new DatabaseSync(LIVE_FILE);
/* copy the whole database to `dest` without opening `dest` with SQLite (safe on network shares) */
function snapshotTo(dest) {
  const tmp = path.join(LIVE_DIR || DATA_DIR, `snap-${process.pid}-${Date.now()}.sqlite`);
  db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  try { fs.copyFileSync(tmp, dest + '.part'); fs.renameSync(dest + '.part', dest) } finally { fs.rmSync(tmp, { force: true }) }
}
let savedChanges = -1;
function persist() { // live copy → DATA_DIR (only when running on a local live copy)
  if (!LIVE_DIR) return false;
  const n = db.prepare('SELECT total_changes() n').get().n; if (n === savedChanges) return false;
  snapshotTo(DB_FILE); savedChanges = n; return true;
}
if (LIVE_DIR) setInterval(() => { try { persist() } catch (e) { console.error('Could not save the database to ' + DB_FILE, e) } }, +process.env.PERSIST_SECONDS * 1000 || 3000).unref();
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rec (seq INTEGER PRIMARY KEY AUTOINCREMENT, coll TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, data TEXT NOT NULL, del INTEGER NOT NULL DEFAULT 0, UNIQUE(coll, id));
CREATE INDEX IF NOT EXISTS rec_rev ON rec(rev);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, iso TEXT, u TEXT, un TEXT, x TEXT);
CREATE TABLE IF NOT EXISTS users (u TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT, type TEXT, size INTEGER, ref TEXT, by TEXT, iso TEXT);
CREATE TABLE IF NOT EXISTS sessions (tok TEXT PRIMARY KEY, u TEXT NOT NULL, created INTEGER, seen INTEGER, ip TEXT);`);

const P = sql => db.prepare(sql);
const Q = {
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
  emlKnown: P(`SELECT id FROM rec WHERE coll='eml' AND del=0 AND COALESCE(json_extract(data,'$.box'),'company')=? AND (CAST(json_extract(data,'$.msgId') AS TEXT)=? OR (?<>'' AND json_extract(data,'$.internetId')=?)) LIMIT 1`),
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
};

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
  ['Fathima Mir', 'Sales', 'Sales / Business Support Executive', 'fathima', 'bse'],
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
const DOCS = new Set(['settings', 'mailState', 'zohoState', 'cats', 'depts']);
const INIT_PW = { admin: process.env.INIT_ADMIN_PASSWORD || 'Admin@123', staff: process.env.INIT_STAFF_PASSWORD || 'ServeGas@123' };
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
    if (!team || U.role === 'admin') { if (U.role === 'admin') for (const k in keep) if (keep[k] !== undefined) set[k] = keep[k]; return null }
    if (!['Draft', 'Submitted for Approval'].includes(set.status || 'Draft')) set.status = 'Draft';
    if (set.status === 'Submitted for Approval') set.approver = set.by === c.quoApprover ? c.quoAltApprover : c.quoApprover;
    return null;
  }
  const by = 'by' in set ? set.by : old.by, team = c.quoTeam.includes(by) || c.quoTeam.includes(old.by);
  if (!team) return null;
  const os = old.status, ns = 'status' in set ? set.status : os, apr = old.approver;
  const locked = !!os && !['Draft', 'Returned for Correction'].includes(os);
  if (locked && ns !== 'Draft' && ns !== 'Cancelled') {
    const ch = Q_LOCKF.filter(f => f in set && JSON.stringify(set[f] ?? '') !== JSON.stringify(old[f] ?? ''));
    const finalOnly = op.app && op.app.attachments && op.app.attachments.every(a => a && a.final === true) && os === 'Approved and Ready for Submission' && ns === 'Submitted';
    if (ch.length || (op.app && op.app.attachments && !finalOnly)) return `Quotation is locked (${os}) – use Revise; any change needs a fresh approval`;
  }
  const owner = me === old.by || old.createdBy === U.u || ['admin', 'gm', 'bse'].includes(U.role);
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
function putRec(c, id, d, rev) { const ex = Q.recGet.get(c, id); if (ex) Q.recUpd.run(rev, JSON.stringify(d), 0, c, id); else Q.recIns.run(c, id, rev, JSON.stringify(d)) }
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
const CAT_DEPT = { 'New Enquiry': 'Sales', 'RFQ / Request for Quotation': 'Sales', 'Customer Follow-up': 'Sales', 'Supplier Enquiry': 'Operations', 'Purchase Order': 'Sales', 'Accounts & Finance': 'Accounts & Finance', 'HR': 'HR', 'Admin': 'Admin', 'General Correspondence': 'Admin', 'Others': '' };
function seedDemo(rev) {
  let n = 0; const base = Date.now();
  const have = new Set(Q.recColl.all('eml').map(r => JSON.parse(r.data).msgId));
  DEMO.forEach((m, i) => {
    const msgId = 'demo-' + (i + 1); if (have.has(msgId)) return;
    const d = new Date(base - (i * 4 + 1) * 3600e3 - i * 997e3);
    const ref = nextRef('eml');
    putRec('eml', ref, { ref, demo: true, box: 'company', mailbox: MAILBOX, msgId, convId: 'DEMO-THREAD-' + (i + 1), internetId: '<' + msgId + '@demo.example>', subject: m[0], fromName: m[1], fromEmail: m[2], received: d.toISOString(), rdate: isoD(d), preview: m[4] + '\n\n— DEMO DATA: sample email for allocation testing. No real customer is involved and no email is ever sent from this record.', attachments: m[5].map(([name, size]) => ({ name, size, demo: true })), webLink: '', source: 'DEMO DATA', category: m[3], catAuto: true, dept: CAT_DEPT[m[3]] || '', assignee: '', status: 'New / Unprocessed', remarks: '', followUp: '', actions: '', created: isoD(d), hist: [] }, rev);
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
  if (!kv('mig:sid1', false)) tx(() => { const rev = nextRev();
    if (!Q.recColl.all('emps').some(r => /^sidharth\b/i.test(JSON.parse(r.data).name))) { const id = uid(); putRec('emps', id, { id, name: 'Sidharth', dept: 'Proposal', desig: 'Proposal', email: '', active: true }, rev) }
    if (!getUser('sidharth') && !allUsers().some(u => u.emp === 'Sidharth')) putUser(mkUser('sidharth', 'Sidharth', 'emp', 'Sidharth', INIT_PW.staff));
    const st = getRec('doc', 'settings'); if (st && st.v && Array.isArray(st.v.quoTeam) && !st.v.quoTeam.includes('Sidharth')) { st.v.quoTeam = st.v.quoTeam.concat('Sidharth'); putRec('doc', 'settings', st, rev) }
    audit(null, 'Employee Sidharth (Proposal) and login sidharth added'); setkv('mig:sid1', true) });
}
function migrate() { // upgrade older databases: Asif's designation, quotation workflow settings and statuses
  migratePM(); migrateStaff();
  if (kv('mig:quo2', false)) return;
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
  return (!!me && (o.includes(me) || w.includes(me) || d.approver === me || d.approvedBy === me || [].concat(d.reviewers || []).includes(me))) || d.createdBy === U.u || d.assignedByU === U.u || d.allocByU === U.u;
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
function isTaskMgr(U, t, X) {
  if (U.role === 'admin' || U.role === 'gm') return true;
  if (t.assignedByU === U.u) return true;
  if (U.emp && [].concat(t.watchers || []).includes(U.emp) && t.assignee !== U.emp) return true;
  if (U.role === 'tm' && (X.team.has(t.assignee) || t.dept === 'Projects')) return true;
  if (U.role === 'pm' && X.pteam.has(t.assignee) && t.assignee !== U.emp) return true;
  if (U.role === 'am' && t.kind !== 'wf' && X.amTeam.has(t.assignee)) return true;
  return false;
}
const TASK_LOCK = ['assignee', 'priority', 'deadline', 'title', 'kind', 'assignedBy', 'assignedByU', 'verified', 'rating', 'dept'];
function guard(U, c, id, old, op, X) {
  const set = op.set || {}, r = U.role, priv = r !== 'emp';
  if (c === 'doc') { if (!DOCS.has(id)) return 'unknown document'; if (id === 'settings' || id === 'depts') return r === 'admin' ? null : 'admin only'; return priv ? null : 'not permitted' }
  if (c === 'emps') return r === 'admin' ? null : 'admin only';
  if (c === 'daily') return priv ? null : 'not permitted';
  if (c === 'mbx') { const d = old || set; return (d.u === U.u && id === U.u) || r === 'admin' ? null : 'not your mailbox' }
  if (c === 'mailLog' || c === 'zohoLog') return old ? 'append only' : (priv ? null : 'not permitted');
  if (c === 'notes') { if (!old) return null; if (!canSee(U, c, old, X)) return 'not permitted'; for (const k of Object.keys(set)) if (k !== 'read') delete set[k]; return null }
  if (!BUS.includes(c)) return 'unknown collection';
  if (op.del) return r === 'admin' ? null : 'only GN Master can delete records';
  if (!old) {
    const d = set;
    if (c === 'eml') { const box = d.box || 'company'; if (box === 'company' && !priv) return 'only authorised users can capture company mailbox emails'; if (box !== 'company' && box !== U.u) return 'not your mailbox'; d.box = box }
    if (c === 'tasks' && d.kind !== 'wf' && !MGR.includes(r)) return 'only management can assign additional management tasks';
    if (c === 'tasks') { d.assignedByU = U.u; d.assignedBy = U.emp || U.name }
    if (c === 'quo') { const w = quoGuard(U, null, d, X, op); if (w) return w }
    d.createdBy = U.u; return null
  }
  if (!canSee(U, c, old, X)) return 'not permitted';
  delete set.ref; delete set.createdBy; delete set.box;
  if (c === 'quo') { const w = quoGuard(U, old, set, X, op); if (w) return w }
  if (c === 'eml' && (old.box || 'company') === 'company' && !priv) { delete set.category; delete set.dept; if ('assignee' in set && !(old.assignee === U.emp)) delete set.assignee }
  if (c === 'tasks') {
    const mgr = isTaskMgr(U, old, X);
    if (!mgr) { TASK_LOCK.forEach(k => delete set[k]); if (op.app) delete op.app.watchers; if (set.status === 'Completed' && old.status !== 'Completed') set.status = 'Pending Review'; if (set.review === 'Approved') delete set.review }
    if ('deadline' in set && set.deadline !== old.deadline) { set.dueN = ''; set.odN = '' }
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
    if (canSee(U, r.coll, d, X)) recs.push({ c: r.coll, id: r.id, d }); else if (since > 0) del.push({ c: r.coll, id: r.id });
  }
  const full = ['admin', 'gm', 'bse'].includes(U.role);
  const teamU = U.role === 'tm' ? new Set(allUsers().filter(x => X.team.has(x.emp)).map(x => x.u).concat(U.u)) : U.role === 'pm' ? new Set(allUsers().filter(x => X.pteam.has(x.emp)).map(x => x.u).concat(U.u)) : new Set([U.u]);
  const A = (aud > 0 ? Q.audSince.all(aud) : Q.audLast.all(4000)).filter(a => full || teamU.has(a.un)).map(a => ({ id: a.id, iso: a.iso, t: new Date(a.iso).toLocaleString('en-GB'), u: a.u, un: a.un, x: a.x }));
  return { rev: kv('rev', 0), aud: Q.audMax.get().m, recs, del, audit: A, users: allUsers().map(pubUser), me: { ...pubUser(U), desig: (X.emps.find(e => e.name === U.emp) || {}).desig || '' }, serverTime: nowISO(), tz: process.env.TZ };
}

function applySync(U, ops, audits) {
  const X = ctx(), rejected = [], applied = [];
  tx(() => {
    const rev = nextRev();
    for (const op of (ops || []).slice(0, 2000)) {
      const c = op.c, id = String(op.id || '');
      if (!COLLS.has(c) || !id || id.length > 120) { rejected.push({ c, id, reason: 'invalid' }); continue }
      const old = getRec(c, id);
      if (!old && op.del) continue;
      op.set = op.set && typeof op.set === 'object' ? op.set : {};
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
      putRec(c, id, d, rev); applied.push({ c, id });
    }
    for (const a of (audits || []).slice(0, 500)) if (a && a.x) audit(U, a.x);
  });
  if (applied.length || (audits && audits.length)) broadcast();
  return { rev: kv('rev', 0), rejected, applied: applied.length };
}

const NAME_MAP = { Aman: 'Amal Raj', Amal: 'Amal Raj', 'Aman Sayooj': 'Amal Raj', Sidharth: 'Sidharth', Jithu: 'Jithu Bhaskar', Absar: 'Muhammed Absar', Leo: 'Leogin Joshi', Asif: 'Asif Ahamed', Saffdar: 'Abdul Saffdar', Fathima: 'Fathima Mir', 'JITHU BHASKAR': 'Jithu Bhaskar' };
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
        if (k === 'tasks') { r.kind = r.kind || 'mgmt'; if (r.status === 'Assigned') r.status = TS0 }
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
        const x = JSON.parse(row.data); if (!x.deadline || ['Completed'].includes(x.status)) continue;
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
    setkv('mig:pm1', true); setkv('mig:amal1', true); setkv('mig:sid1', true); setkv('mig:quo2', true);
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

const FILES_DIR = path.join(DATA_DIR, 'files'); fs.mkdirSync(FILES_DIR, { recursive: true });
const BACKUP_DIR = path.join(DATA_DIR, 'backups'); fs.mkdirSync(BACKUP_DIR, { recursive: true });

module.exports = {
  db, Q, tx, uid, kv, setkv, nowISO, isoD, nextRev, getRec, putRec, delRec, audit, findRef, nextRef, serverNote,
  getUser, putUser, allUsers, pubUser, mkUser, checkPw, setPw, ctx, canSee, stateFor, applySync, importLegacy, deadlineJob,
  seedDemo, renameEmpCore, ensure, wipe, init, migrate,
  COMPANY, MAILBOX, ROLES, BUS, INIT_PW, CAT_DEPT, DATA_DIR, FILES_DIR, BACKUP_DIR, DB_FILE, LIVE_FILE, ON_AZURE, snapshotTo, persist,
  setBroadcast: f => { broadcastHook = f }, broadcast,
};
