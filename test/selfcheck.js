#!/usr/bin/env node
// Self-check for the pure parsing/classification/dedup logic — no portal, no network.
//   node test/selfcheck.js
const assert = require('assert');
const path = require('path');
const { matchPatientInText, extractDate } = require('../lib/pdf');
const { classify } = require('../lib/classify');
const { dedupeByVs, findSubmitted, paymentIssue } = require('../bin/intake');

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ✓', name); };

const cfg = {
  patients: {
    Pavol: { portalLabel: 'Pavol Dravecky (1985)', aliases: ['Pavol Dravecký'] },
    Eliza: { portalLabel: 'Eliza Dravecka (2009)', aliases: ['Eliza Dravecká'] },
    Agnes: { portalLabel: 'Agnes Dravecka (2010)', aliases: ['Agnes Dravecká'] },
  },
  treatmentTypes: {
    orthodontic:   { category: 'Dental Expenses', subtype: 'Orthodontic treatment', requiredDocs: [], keywords: ['ortodont', 'niti', 'oblouk'] },
    routineDental: { category: 'Dental Expenses', subtype: 'Routine Dental Treatment', requiredDocs: [], keywords: ['rtg', 'bitewing', 'preventivní', 'prohlídka', 'zubn'] },
    psychotherapy: { category: 'Doctor Visit', subtype: 'Psychotherapy consultation', requiredDocs: [], keywords: ['psychoterap', 'terapie'] },
  },
  supplementaryDocs: {}, patientOverrides: {},
};

console.log('patient matching (recipient wins; dentist first-name must not collide):');
ok('recipient patient beats dentist with same first name', () => {
  const t = 'Dodavatel: Schill Dental Clinic   Odběratel: Eliza Dravecká\nK Panskému poli\nOdpovědná osoba: MDDr. Pavol Čurilla';
  assert.strictEqual(matchPatientInText(cfg, t), 'Eliza');
});
ok('dentist named Pavol on Agnes invoice → Agnes', () => {
  const t = 'Odběratel: Agnes Dravecká\nVystavil: MDDr. Pavol Čurilla';
  assert.strictEqual(matchPatientInText(cfg, t), 'Agnes');
});
ok('no known patient → null', () => {
  assert.strictEqual(matchPatientInText(cfg, 'Odběratel: Someone Else'), null);
});

console.log('date parsing (1–2 digit, . or / separators, label variants):');
ok('single-digit Czech D.M.YYYY', () => assert.strictEqual(extractDate('Datum vystavení: 11.6.2025'), '11/06/2025'));
ok('slash D/M/YYYY', () => assert.strictEqual(extractDate('Datum vystavení: 29/6/2026'), '29/06/2026'));
ok('two-digit taxable-supply date', () => assert.strictEqual(extractDate('Datum uskut. zdaň. plnění: 16.06.2025'), '16/06/2025'));
ok('English Invoice date', () => assert.strictEqual(extractDate('Invoice date: 02.07.2025'), '02/07/2025'));
ok('ISO Invoice date YYYY-MM-DD (Klimešová)', () => assert.strictEqual(extractDate('Invoice date:            2025-03-20'), '20/03/2025'));
ok('no date → ?', () => assert.strictEqual(extractDate('no dates here'), '?'));

console.log('classification (whitespace-tolerant against mangled pdftotext output):');
ok('mangled "O rtodontická" → orthodontic', () => {
  assert.strictEqual(classify({ items: [], raw: 'O 06 - O rtodontická kontrola aktívni léčby' }, cfg).typeKey, 'orthodontic');
});
ok('RTG + prohlídka → routineDental', () => {
  assert.strictEqual(classify({ items: [], raw: 'D53 - RTG BITEWING\nD02 - Preventivní prohlíd ka' }, cfg).typeKey, 'routineDental');
});
ok('psychoterapie → psychotherapy', () => {
  assert.strictEqual(classify({ items: [], raw: 'individuální psychoterapie' }, cfg).typeKey, 'psychotherapy');
});

ok('shipped config: Schill "O 38 - Retenční deska" (retainer plate) → orthodontic', () => {
  const ex = require('../config.example.json');
  const c = { ...cfg, treatmentTypes: ex.treatmentTypes };
  assert.strictEqual(classify({ items: [], raw: 'O 38 - Retenční deska 1 13 120,00 Kč' }, c).typeKey, 'orthodontic');
});

console.log('already-filed check (exact, then ±14 days on same patient + amount):');
ok('issue date 3 days before filed treatment date → already filed', () => {
  const sub = { 'Pavlina|24/01/2025|2706': 'C31362290' };
  assert.match(findSubmitted(sub, 'Pavlina', '21/01/2025', '2706'), /C31362290/);
});
ok('same amount a month later is a new invoice', () => {
  const sub = { 'Agnes|03/11/2026|1442': 'C1' };
  assert.strictEqual(findSubmitted(sub, 'Agnes', '23/11/2026', '1442'), null);
});
ok('other patient, same date and amount → not filed', () => {
  assert.strictEqual(findSubmitted({ 'Eliza|01/12/2026|2706': 'C1' }, 'Pavlina', '01/12/2026', '2706'), null);
});

console.log('invoice number (used as VS to pair a bank confirmation):');
ok('Klimešová "Faktura číslo: 582026" → 582026', () => assert.strictEqual(require('../lib/pdf').invoiceNumber('   Faktura číslo:     582026\n   Variabilní symbol:'), '582026'));
ok('Schill "DOKLAD Č. 2260006616" → 2260006616', () => assert.strictEqual(require('../lib/pdf').invoiceNumber('FAKTURA - DAŇOVÝ DOKLAD Č. 2260006616'), '2260006616'));

console.log('portal ai-flow reason text:');
ok('subtype + reason, capped at 100 chars', () => {
  const { reasonText } = require('../lib/portal');
  assert.strictEqual(reasonText({ subtype: 'Orthodontic treatment', reason: 'Teeth misalignment' }), 'Orthodontic treatment - Teeth misalignment');
  assert.strictEqual(reasonText({ category: 'Doctor Visit', subtype: 'Psychotherapy consultation', reason: null }), 'Psychotherapy consultation');
  assert.ok(reasonText({ subtype: 'x'.repeat(90), reason: 'y'.repeat(30) }).length <= 100);
});

console.log('payment (unpaid invoices are held):');
ok('amount still due, no confirmation → held', () => assert.match(paymentIssue({ paid: false }, null), /unpaid/));
ok('amount due but bank confirmation present → ok', () => assert.strictEqual(paymentIssue({ paid: false }, 'c.pdf'), null));
ok('paid, or no payment field (therapist invoice) → ok', () => { assert.strictEqual(paymentIssue({ paid: true }, null), null); assert.strictEqual(paymentIssue({ paid: null }, null), null); });

console.log('dedup by faktura number (keeps the paid copy):');
ok('unpaid original flagged duplicate of paid receipt', () => {
  const plan = [
    { file: 'a-FAKTURA.pdf', parsed: { vs: '123', paid: false }, issues: [] },
    { file: 'b-Doklad-uhrazeno.pdf', parsed: { vs: '123', paid: true }, issues: [] },
  ];
  dedupeByVs(plan);
  assert.ok(plan[0].issues.some(i => /duplicate/.test(i)), 'unpaid original should be flagged');
  assert.strictEqual(plan[1].issues.length, 0, 'paid receipt should be kept clean');
});
ok('distinct faktura numbers are not deduped', () => {
  const plan = [
    { file: 'x.pdf', parsed: { vs: '1', paid: true }, issues: [] },
    { file: 'y.pdf', parsed: { vs: '2', paid: true }, issues: [] },
  ];
  dedupeByVs(plan);
  assert.strictEqual(plan[0].issues.length + plan[1].issues.length, 0);
});

ok('gmail-pull skips messages already in _processed', () => {
  const os = require('os'), fs = require('fs'), path = require('path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  fs.writeFileSync(path.join(d, '1a2751bd_0_Doklad.pdf'), '');
  const set = require('../bin/gmail-pull.js').processedPrefixes(d);
  assert.ok(set.has('1a2751bd') && !set.has('1a2751be'));
  assert.strictEqual(require('../bin/gmail-pull.js').processedPrefixes(path.join(d, 'nope')).size, 0);
});

console.log(`\nAll ${n} checks passed.`);
