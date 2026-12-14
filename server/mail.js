'use strict';
/* =====================================================================
   Microsoft 365 mail sync, run by the server (not the browser).

   The ERP server signs in to Microsoft Graph as an "app registration"
   (client-credentials flow; Exchange limits it to Mail.Read on chosen
   mailboxes). Staff do not sign in to Microsoft in the browser and no
   Microsoft token ever reaches a browser.

   Two ways to prove it is that app:
   • On Azure, no secret at all: the web app's managed identity lives in
     the Gravity BP tenant and cannot get tokens in ServeGas's tenant, so
     it vouches for a multi-tenant app registration that trusts it (a
     federated credential), and ServeGas's admin allows that app.
   • Elsewhere (e.g. an office PC): a client secret in M365_CLIENT_SECRET.

   What it reads (read-only, never sends/moves/deletes):
   • the company mailbox (Settings → Email sync → Mailbox address);
   • a person's own mailbox, only after that person clicks "Connect my
     mailbox", and only the address the GN Master entered for that
     employee in the Employee master (so nobody can type someone else's
     address and read their mail).
   ===================================================================== */
const C = require('./core');

const CFG = {
  tenant: process.env.M365_TENANT_ID || '',
  clientId: process.env.M365_CLIENT_ID || '',
  secret: process.env.M365_CLIENT_SECRET || '',
  // App Service sets these once a managed identity is switched on; M365_MI_CLIENT_ID picks a user-assigned one
  mi: process.env.IDENTITY_ENDPOINT && process.env.IDENTITY_HEADER ? { endpoint: process.env.IDENTITY_ENDPOINT, header: process.env.IDENTITY_HEADER, clientId: process.env.M365_MI_CLIENT_ID || '' } : null,
};
const mode = () => CFG.secret ? 'client secret' : CFG.mi ? 'managed identity' : '';
const enabled = () => !!(CFG.tenant && CFG.clientId && mode());

const CLS_RULES = [ // same rules as the browser (index.html classify)
  ['Purchase Order', /(purchase order|\bp\.?o\.?\s*(no|number|#|ref)|\blpo\b|order confirmation|confirmed order)/i],
  ['RFQ / Request for Quotation', /(\brfq\b|request for quot|quotation request|request for proposal|\brfp\b|tender|bid invitation|invitation to bid|please quote|kindly quote|price quote|quote for|best price)/i],
  ['Accounts & Finance', /(invoice|payment|remittance|statement of account|\bsoa\b|receipt|credit note|debit note|outstanding|\bvat\b|proforma)/i],
  ['HR', /(\bcv\b|resume|curriculum vitae|vacancy|job application|applying for|interview|leave application|recruit|payroll)/i],
  ['Customer Follow-up', /(follow[- ]?up|reminder|status update|any update|chasing|awaiting your)/i],
  ['Supplier Enquiry', /(supplier|vendor|our offer|price list|catalogue|catalog|distributor|introduc(e|ing) our|our products)/i],
  ['New Enquiry', /(enquiry|inquiry|requirement|interested in|looking for|request for information|we need|we require)/i],
  ['Admin', /(\badmin\b|office|renewal|licen[cs]e|\bcourier\b|registration|visa)/i]];
const classify = s => { for (const [c, re] of CLS_RULES) if (re.test(s)) return c; return 'General Correspondence' };

let tok = { a: '', exp: 0 };
async function assertion() { // a token from the managed identity, for the audience the federated credential trusts
  const u = new URL(CFG.mi.endpoint);
  u.searchParams.set('resource', 'api://AzureADTokenExchange'); u.searchParams.set('api-version', '2019-08-01');
  if (CFG.mi.clientId) u.searchParams.set('client_id', CFG.mi.clientId);
  const res = await fetch(u, { headers: { 'X-IDENTITY-HEADER': CFG.mi.header }, signal: AbortSignal.timeout(30000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error('The web app\'s managed identity gave no token: ' + (j.message || j.error_description || j.error || res.status));
  return j.access_token;
}
async function token() {
  if (tok.a && tok.exp > Date.now() + 120000) return tok.a;
  const body = { client_id: CFG.clientId, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' };
  if (CFG.secret) body.client_secret = CFG.secret;
  else Object.assign(body, { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: await assertion() });
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(CFG.tenant)}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(30000), // a request that hangs would otherwise block every later sync
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error('Microsoft sign-in for the ERP app failed: ' + (j.error_description ? String(j.error_description).split('\n')[0] : res.status));
  tok = { a: j.access_token, exp: Date.now() + (+j.expires_in || 3600) * 1000 };
  return tok.a;
}
async function gget(url) {
  for (let i = 0; i < 3; i++) {
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + await token(), Prefer: 'outlook.body-content-type="text"' }, signal: AbortSignal.timeout(60000) });
    if (res.status === 401 && i === 0) { tok = { a: '', exp: 0 }; continue }
    if (res.status === 429 || res.status === 503) { await new Promise(r => setTimeout(r, (+res.headers.get('retry-after') || 5) * 1000)); continue }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((j.error && j.error.message) || ('Graph request failed (' + res.status + ')'));
    return j;
  }
  throw new Error('Microsoft Graph is busy – will retry at the next sync');
}

/* Read new inbox messages of one mailbox into ERP email records. Returns the new records. */
/* "Capture emails from" date (Email Synchronisation page): emails received before it – old backlog already handled outside the ERP – are never brought in. */
function capFrom() { const d = ((C.getRec('doc', 'mailCap') || {}).v || {}).fromDate; if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return ''; const t = new Date(d + 'T00:00:00'); return isNaN(t) ? '' : t.toISOString() }
async function fetchBox(box, addr, initDays) {
  const last = (C.Q.emlLast.get(box) || {}).m, cf = capFrom();
  let since = last || new Date(Date.now() - (+initDays || 7) * 864e5).toISOString();
  if (cf && Date.parse(cf) > Date.parse(since)) since = cf;
  const base = 'https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(addr);
  // oldest first: when more than 20 pages are waiting, the next sync carries on from the newest one read instead of skipping the rest
  let url = `${base}/mailFolders/inbox/messages?$select=id,conversationId,internetMessageId,subject,from,receivedDateTime,bodyPreview,body,hasAttachments,webLink&$filter=${encodeURIComponent('receivedDateTime ge ' + since)}&$orderby=${encodeURIComponent('receivedDateTime asc')}&$top=50`;
  const found = []; let pages = 0;
  while (url && pages < 20) {
    const j = await gget(url);
    for (const m of (j.value || [])) {
      const inet = m.internetMessageId || '';
      if (C.Q.emlKnown.get(box, String(m.id), inet, inet) || found.some(x => x.msgId === m.id)) continue;
      if (cf && Date.parse(m.receivedDateTime) < Date.parse(cf)) continue;
      let att = [];
      if (m.hasAttachments) { try { const a = await gget(`${base}/messages/${encodeURIComponent(m.id)}/attachments?$select=name,size,contentType`); att = (a.value || []).map(z => ({ name: z.name, size: z.size, type: z.contentType })) } catch (e) { att = [{ name: '(attachment list unavailable: ' + e.message + ')' }] } }
      const fe = (m.from && m.from.emailAddress) || {};
      found.push({ msgId: m.id, conv: m.conversationId || '', inet, subject: m.subject, fromName: fe.name || '', fromEmail: fe.address || '', received: m.receivedDateTime, preview: (m.body && m.body.content) || m.bodyPreview || '', webLink: m.webLink || '', att });
    }
    url = j['@odata.nextLink']; pages++;
  }
  found.sort((a, b) => String(a.received).localeCompare(String(b.received)));
  const added = [];
  C.tx(() => {
    const rev = C.nextRev();
    for (const m of found) {
      if (C.Q.emlKnown.get(box, String(m.msgId), m.inet, m.inet)) continue;
      const cat = classify((m.subject || '') + ' \n ' + String(m.preview || '').slice(0, 800)), d = new Date(m.received), ref = C.nextRef('eml');
      const r = { ref, box, mailbox: addr, msgId: m.msgId, convId: m.conv, internetId: m.inet, subject: m.subject || '(no subject)', fromName: m.fromName, fromEmail: m.fromEmail, received: d.toISOString(), rdate: C.isoD(d), preview: String(m.preview).slice(0, 6000), attachments: m.att, webLink: m.webLink, source: 'Microsoft 365', category: cat, catAuto: true, dept: C.CAT_DEPT[cat] || '', assignee: '', status: 'New / Unprocessed', remarks: '', followUp: '', actions: '', created: C.isoD(d), hist: [], createdBy: 'system', updatedAt: C.nowISO(), updatedBy: 'system' };
      C.putRec('eml', ref, r, rev); added.push(r);
    }
  });
  return added;
}

function mlog(rev, text, count, err) { const id = C.uid(); C.putRec('mailLog', id, { id, t: C.nowISO(), text, count: count ?? '', err: !!err, by: 'ERP server' }, rev) }
const settings = () => ((C.getRec('doc', 'settings') || { v: {} }).v.mail) || {};

let busy = false;
/* Company mailbox. manual = someone pressed "Sync now". */
async function syncCompany(manual, who) {
  if (!enabled()) return { error: 'Microsoft 365 is not configured on the server' };
  if (busy) return { busy: true };
  busy = true; const s = settings(), addr = s.mailbox || C.MAILBOX;
  try {
    const added = await fetchBox('company', addr, s.initDays);
    C.tx(() => {
      const rev = C.nextRev(), st = C.getRec('doc', 'mailState') || { v: {} };
      st.v = { ...st.v, status: 'Connected', account: addr + ' (ERP server app)', lastSync: C.nowISO(), lastError: '', connectedAt: st.v.connectedAt || C.nowISO() };
      C.putRec('doc', 'mailState', st, rev);
      mlog(rev, `${manual ? 'Manual' : 'Automatic'} sync – ${added.length} new email${added.length == 1 ? '' : 's'}${who ? ' (requested by ' + who + ')' : ''}`, added.length);
      if (added.length) {
        C.serverNote(rev, 'bse', added.length == 1 ? `New email ${added[0].ref} from ${added[0].fromName || added[0].fromEmail}: ${added[0].subject}` : `${added.length} new emails received in ${addr}`, added.length == 1 ? added[0].ref : '');
        C.audit(null, `Email sync: ${added.length} new`);
      }
    });
    C.broadcast(); return { added: added.length };
  } catch (e) {
    const msg = 'Email sync failed: ' + e.message;
    C.tx(() => {
      const rev = C.nextRev(), st = C.getRec('doc', 'mailState') || { v: {} };
      const repeat = st.v.lastError === msg; st.v = { ...st.v, status: 'Error', lastError: msg }; C.putRec('doc', 'mailState', st, rev);
      mlog(rev, msg, '', true); if (!repeat) { C.serverNote(rev, ['admin', 'bse'], msg); C.audit(null, msg) }
    });
    C.broadcast(); return { error: e.message };
  } finally { busy = false }
}

/* Personal mailboxes: only for users who pressed "Connect my mailbox" and whose address matches the Employee master. */
function personalAddr(u) {
  const U = C.getUser(u); if (!U || U.active === false || !U.emp) return '';
  const e = C.Q.recColl.all('emps').map(r => JSON.parse(r.data)).find(x => x.name === U.emp);
  return e && e.email ? String(e.email).trim() : '';
}
const pBusy = new Set();
async function syncPersonal(u, manual) {
  if (!enabled()) return { error: 'Microsoft 365 is not configured on the server' };
  if (pBusy.has(u)) return { busy: true };
  const m = C.getRec('mbx', u); if (!m || !m.connectedAt) return { error: 'Connect your mailbox first' };
  const addr = personalAddr(u);
  const fail = why => { C.tx(() => { const rev = C.nextRev(), x = C.getRec('mbx', u) || m; x.status = 'Error'; x.lastError = why; x.log = [{ t: C.nowISO(), text: why, count: '', err: true }].concat(x.log || []).slice(0, 60); C.putRec('mbx', u, x, rev) }); C.broadcast(); return { error: why } };
  if (!addr) return fail('Your email address is not set in the Employee master – ask the GN Master to add it.');
  if (String(m.mailbox || '').toLowerCase() !== addr.toLowerCase()) return fail(`Only your own mailbox can be connected (${addr}, as set in the Employee master).`);
  pBusy.add(u);
  try {
    const added = await fetchBox(u, addr, settings().initDays);
    C.tx(() => { const rev = C.nextRev(), x = C.getRec('mbx', u) || m; Object.assign(x, { status: 'Connected', account: addr, lastSync: C.nowISO(), lastError: '' }); x.log = [{ t: C.nowISO(), text: `${manual ? 'Manual' : 'Automatic'} sync – ${added.length} new`, count: added.length, err: false }].concat(x.log || []).slice(0, 60); C.putRec('mbx', u, x, rev) });
    C.broadcast(); return { added: added.length };
  } catch (e) { return fail('Sync failed: ' + e.message) }
  finally { pBusy.delete(u) }
}

const tried = new Map();
/* Runs every minute; each mailbox is read when its interval has passed. */
async function tick() {
  if (!enabled()) return;
  const s = settings(), every = Math.max(5, +s.interval || 10) * 60000;
  if (s.auto !== false && s.provider !== 'relay') {
    const st = (C.getRec('doc', 'mailState') || { v: {} }).v, last = Math.max(Date.parse(st.lastSync || 0) || 0, tried.get('company') || 0);
    if (Date.now() - last >= every) { tried.set('company', Date.now()); await syncCompany(false) }
  }
  for (const r of C.Q.recColl.all('mbx')) {
    const m = JSON.parse(r.data); if (!m.connectedAt || m.auto === false) continue;
    const last = Math.max(Date.parse(m.lastSync || 0) || 0, tried.get('u:' + m.u) || 0);
    if (Date.now() - last >= every) { tried.set('u:' + m.u, Date.now()); await syncPersonal(m.u, false) }
  }
}
function start() { if (!enabled()) return; setTimeout(() => tick().catch(e => console.error('mail', e)), 15000); setInterval(() => tick().catch(e => console.error('mail', e)), 60000) }

/* The one thing the ERP sends: "Forgot password" mails, from and to the company mailbox only.
   Needs Exchange "Application Mail.Send" for the app, scoped to that one mailbox (docs/Server-Setup.md). */
async function sendMail(from, to, subject, text) {
  for (let i = 0; i < 2; i++) {
    const res = await fetch('https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(from) + '/sendMail', {
      method: 'POST', headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { subject, body: { contentType: 'Text', content: text }, toRecipients: [{ emailAddress: { address: to } }] }, saveToSentItems: false }),
      signal: AbortSignal.timeout(30000),
    });
    if (res.status === 401 && i === 0) { tok = { a: '', exp: 0 }; continue }
    if (res.ok) return;
    const j = await res.json().catch(() => ({}));
    throw new Error((j.error && j.error.message) || ('Graph sendMail failed (' + res.status + ')'));
  }
}

module.exports = { sendMail, capFrom, enabled, mode, token, syncCompany, syncPersonal, start, personalAddr };
