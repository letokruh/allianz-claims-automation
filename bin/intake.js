#!/usr/bin/env node
/*
 * Intake processor — the "drop invoices in a folder and I file them" surface.
 *
 *   node bin/intake.js              Dry run: parse + classify everything in intake/, print the plan.
 *   node bin/intake.js --file       Fill a claim in the portal (stops at the overview for review).
 *   node bin/intake.js --submit     Fill + submit + relabel source threads + move PDFs to _processed/.
 *   ... --submit --note "text"     Also fill the claim's Additional information box (max 250 chars).
 *
 * Each invoice is parsed (patient, date, amount, treatment), classified, and matched
 * to required supplementary docs (dental plan, RTG, prescription, ...) from config.
 * Invoices with blocking issues (unknown patient, missing required docs, unclassified)
 * are reported and skipped, not filed.
 */
const fs = require('fs');
const path = require('path');
const C = require('../lib/config');
const { parse, supported } = require('../lib/pdf');
const { classify } = require('../lib/classify');
const portal = require('../lib/portal');

const cfg = C.load();
const MODE = process.argv.includes('--submit') ? 'submit' : process.argv.includes('--file') ? 'file' : 'dry';
const INTAKE = path.join(cfg._root, 'intake');
const PROCESSED = path.join(INTAKE, '_processed');
const CONF = path.join(cfg._root, 'confirmations');

function detectProvider(raw) {
  for (const [name, kws] of Object.entries(cfg.providers || {}))
    if (kws.some(k => raw.toLowerCase().includes(k.toLowerCase()))) return name;
  return cfg.defaultProvider;
}

// Index payment confirmations by VS (faktura number).
function indexConfirmations() {
  const byVs = {};
  if (!fs.existsSync(CONF)) return byVs;
  for (const f of fs.readdirSync(CONF)) {
    if (!supported(path.join(CONF, f))) continue;
    const p = parse(path.join(CONF, f), cfg);
    if (p.vs) byVs[p.vs] = path.join(CONF, f);
  }
  return byVs;
}

// Signatures of invoices already filed, from the crawled history (data/claims.json). Lets us
// skip re-filing something that's already a claim. Keyed by patientKey|DD/MM/YYYY|roundedAmount.
function loadSubmitted() {
  const f = path.join(cfg._root, 'data', 'claims.json');
  if (!fs.existsSync(f)) return null; // no history crawled yet → can't check, don't block
  const MON = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
  const norm = s => { const m = s && s.match(/(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})/); return m ? `${m[1].padStart(2, '0')}/${MON[m[2].toLowerCase()]}/${m[3]}` : null; };
  const data = JSON.parse(fs.readFileSync(f, 'utf8'));
  const claims = Array.isArray(data) ? data : (data.claims || []);
  const byKey = {};
  for (const c of claims) for (const inv of (c.invoices || [])) {
    const key = `${(inv.patient || '').split(/\s+/)[0]}|${norm(inv.invoice_date)}|${Math.round(inv.amount)}`;
    byKey[key] = c.id;
  }
  return byKey;
}

// Exact key first; else the same patient + amount within ±14 days counts as already filed
// (invoice issue date vs treatment date often differ by a few days). Returns claim id or null.
function findSubmitted(byKey, patient, date, amount) {
  const amt = Math.round(Number(amount));
  const exact = byKey[`${patient}|${date}|${amt}`];
  if (exact) return exact;
  const toDay = d => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d || ''); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) / 864e5 : null; };
  const day = toDay(date); if (day == null) return null;
  for (const [k, id] of Object.entries(byKey)) {
    const [p, d, a] = k.split('|');
    if (p === patient && Number(a) === amt && Math.abs(toDay(d) - day) <= 14) return `${id}, near match ${d}`;
  }
  return null;
}

// Allianz reimburses paid invoices. An invoice that still shows an amount due (Zbývá uhradit > 0)
// is held until it is paid: a reissued paid copy arrives, or a bank confirmation sits in confirmations/.
function paymentIssue(parsed, conf) {
  return parsed.paid === false && !conf ? 'unpaid (Zbývá uhradit > 0) — pay it, then re-pull the paid copy or add the bank confirmation to confirmations/' : null;
}

function buildPlan() {
  if (!fs.existsSync(INTAKE)) fs.mkdirSync(INTAKE, { recursive: true });
  const confByVs = indexConfirmations();
  const submitted = loadSubmitted();
  const files = fs.readdirSync(INTAKE).filter(f => supported(f) && f !== '_processed');
  const plan = [];
  for (const f of files) {
    const full = path.join(INTAKE, f);
    const parsed = parse(full, cfg);
    const isImage = /\.(png|jpe?g|tiff?|bmp|gif|webp|heic|heif)$/i.test(f);

    // Vision fallback: if the agent (or you) dropped a sidecar `<file>.json`, trust it over OCR.
    // Shape: { patient, date "DD/MM/YYYY", amount, provider, treatmentType, vs? }
    let forced = null;
    const scf = full + '.json';
    if (fs.existsSync(scf)) {
      try {
        const s = JSON.parse(fs.readFileSync(scf, 'utf8'));
        if (s.patient) { const k = cfg.patients[s.patient] ? s.patient : (C.matchPatient(cfg, s.patient) || {}).key; if (k) parsed.patientName = k; }
        if (s.date) parsed.date = s.date;
        if (s.amount != null) parsed.amount = String(s.amount);
        if (s.provider) parsed.provider_hint = s.provider;
        if (s.vs) parsed.vs = s.vs;
        forced = s.treatmentType || null;
        parsed.error = null;
        parsed._sidecar = true;
      } catch { /* malformed sidecar — fall through to OCR result */ }
    }

    const issues = [];
    if (parsed.error) issues.push(parsed.error);
    if (parsed.patientName === '?') issues.push('unknown patient');
    if (parsed.amount === '?') issues.push('no amount');
    const cls = classify(parsed, cfg, forced);
    if (!cls.typeKey) issues.push('unclassified treatment');
    cls.missingDocs.forEach(d => issues.push(`missing ${d}`));

    // AI-first fallback: an image we couldn't read and that has no sidecar yet → one clear instruction
    if (isImage && !parsed._sidecar && (parsed.error || parsed.patientName === '?' || parsed.amount === '?'))
      issues.length = 0, issues.push(`needs agent vision — view this image and write ${f}.json {patient, date "DD/MM/YYYY", amount, provider, treatmentType}`);

    // Already filed in a previous claim? (matched by patient + date + amount against history.)
    if (submitted && parsed.amount !== '?' && parsed.date !== '?') {
      const already = findSubmitted(submitted, parsed.patientName, parsed.date, parsed.amount);
      if (already) issues.push(`already submitted (claim ${already})`);
    }

    const patient = cfg.patients[parsed.patientName];
    const conf = parsed.vs && confByVs[parsed.vs] ? confByVs[parsed.vs] : null;
    const unpaid = paymentIssue(parsed, conf);
    if (unpaid) issues.push(unpaid);
    plan.push({ file: f, full, parsed, cls, patient, conf, issues });
  }
  dedupeByVs(plan);
  return plan;
}

// The same invoice often arrives more than once (original + reissued "paid" copy + a receipt).
// Collapse entries that share a faktura number (VS): keep the best one, flag the rest so they
// aren't filed twice. Best = paid, then no other issues, then a filename that looks like a receipt.
function dedupeByVs(plan) {
  const groups = {};
  for (const e of plan) { const vs = e.parsed.vs; if (vs) (groups[vs] ||= []).push(e); }
  const rank = e => (e.parsed.paid === true ? 4 : 0) + (e.issues.length === 0 ? 2 : 0) + (/doklad|uhrazen/i.test(e.file) ? 1 : 0);
  for (const [vs, group] of Object.entries(groups)) {
    if (group.length < 2) continue;
    const keep = group.slice().sort((a, b) => rank(b) - rank(a))[0];
    for (const e of group) if (e !== keep) e.issues.push(`duplicate of ${keep.file} (VS ${vs})`);
  }
}

function printPlan(plan) {
  console.log(`\nIntake: ${plan.length} invoice(s) in ${INTAKE}\n`);
  for (const e of plan) {
    const t = e.cls.type || {};
    const ok = e.issues.length === 0;
    console.log(`${ok ? '✓' : '✗'} ${e.file}`);
    console.log(`    ${e.parsed.patientName} · ${e.parsed.date} · ${e.parsed.amount} CZK · ${e.cls.typeKey || '?'}` +
      `${t.subtype ? ' (' + t.subtype + ')' : ''}${e.cls.overridden ? ' [override]' : ''}`);
    if (e.conf) console.log(`    + payment confirmation: ${path.basename(e.conf)}`);
    Object.entries(e.cls.docs || {}).forEach(([k, v]) => console.log(`    + ${k}: ${v.length} file(s)`));
    if (e.issues.length) console.log(`    ⚠ ${e.issues.join('; ')}`);
  }
  const ready = plan.filter(e => !e.issues.length);
  console.log(`\n${ready.length}/${plan.length} ready to file.` +
    (ready.length < plan.length ? '  (fix the ⚠ items or add the missing docs to config/data)' : ''));
  return ready;
}

async function fileClaim(ready, submit) {
  const browser = await portal.connect(cfg);
  const page = await portal.getPage(browser);
  if (!page) throw new Error('No Allianz page found — run bin/launch-chrome.js and log in first.');
  if (!await portal.isLoggedIn(page)) throw new Error('Portal not logged in — log in in the Chrome window first.');

  await portal.startClaim(page, cfg);
  console.log('\nFiling claim...');
  const filed = [];
  for (const e of ready) {
    const inv = {
      invoiceFiles: [e.full, ...(e.conf ? [e.conf] : [])],
      patientLabel: e.patient.portalLabel,
      provider: e.parsed.provider_hint || detectProvider(e.parsed.raw || ''),
      date: e.parsed.date,
      amount: e.parsed.amount,
      category: e.cls.type.category,
      subtype: e.cls.type.subtype || null,
      reason: e.cls.type.reason || null,
      docs: e.cls.docs,
    };
    let r;
    try { r = await portal.addInvoiceAI(page, cfg, inv); }
    catch (err) { console.log(`  ✗ ${e.file}: ${err.message.split('\n')[0]} — stopping, ${filed.length} saved so far`); break; }
    if (r.saveDisabled) { console.log(`  ✗ ${e.file}: save disabled (invalid: ${r.invalid.join(',') || '?'}) — stopping, ${filed.length} saved so far`); break; }
    await portal.saveInvoice(page, cfg);
    console.log(`  ✓ ${e.parsed.patientName} ${e.parsed.amount} ${e.cls.typeKey}`);
    filed.push(e);
  }
  console.log('\nInvoices in claim:');
  (await portal.listInvoices(page)).forEach((s, i) => console.log(`  [${i + 1}] ${s}`));

  if (!submit) { console.log('\n--file mode: stopped at overview. Review in Chrome, then re-run with --submit.'); await browser.close(); return; }

  // --note "text": the overview's "Additional information" box (250 chars), e.g. to tie documents
  // in this claim to an older claim that is waiting for further information
  const ni = process.argv.indexOf('--note');
  if (ni > 0 && process.argv[ni + 1]) await page.locator('textarea').first().fill(process.argv[ni + 1].slice(0, 250));
  const claimNo = await portal.submitClaim(page);
  console.log(`\n✅ Submitted — claim ${claimNo}`);
  // move filed PDFs to _processed/
  fs.mkdirSync(PROCESSED, { recursive: true });
  for (const e of filed) fs.renameSync(e.full, path.join(PROCESSED, e.file));
  console.log(`Moved ${filed.length} processed invoice(s) to intake/_processed/.`);
  await browser.close();
}

// Exposed for the self-check test; also lets other tools reuse the pure helpers.
module.exports = { dedupeByVs, loadSubmitted, findSubmitted, paymentIssue };

if (require.main === module) (async () => {
  const plan = buildPlan();
  if (!plan.length) { console.log(`No invoices in ${INTAKE}. Drop invoice PDFs or photos (PDF/JPG/PNG/HEIC…) there and re-run.`); return; }
  const ready = printPlan(plan);
  if (MODE === 'dry') { console.log('\n(dry run — add --file to fill the portal, --submit to submit)'); return; }
  if (!ready.length) { console.log('\nNothing ready to file.'); return; }
  await fileClaim(ready, MODE === 'submit');
})().catch(e => { console.error('ERROR:', e.message); process.exit(1); });
