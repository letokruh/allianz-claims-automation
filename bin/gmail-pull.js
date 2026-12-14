#!/usr/bin/env node
/*
 * Bridge: pull invoice PDF attachments from Gmail (label _todo, with attachments) into intake/.
 * Lets the file-based intake flow consume email invoices. Read-only unless you later file them.
 *
 *   node bin/gmail-pull.js                 pull last ~13 months of _todo invoice attachments
 *   node bin/gmail-pull.js "after:2025/10/15"   custom Gmail query (appended to the label filter)
 *
 * Requires gws authenticated (see README). Does NOT relabel — relabel happens after a claim is
 * filed and confirmed, via lib/gmail.markDone (intake/--submit can call it for Gmail-sourced files).
 */
const path = require('path');
const C = require('../lib/config');
const gmail = require('../lib/gmail');

const fs = require('fs');

function processedPrefixes(dir) {
  return new Set((fs.existsSync(dir) ? fs.readdirSync(dir) : []).map(f => f.split('_')[0]));
}
if (require.main !== module) { module.exports = { processedPrefixes }; return; }

const cfg = C.load();
const INTAKE = path.join(cfg._root, 'intake');
const extra = process.argv[2] || 'newer_than:13m';
const query = `label:${cfg.gmail.todoLabelName || '_todo'} has:attachment ${extra}`;

// Paid ("uhrazené") copies and forwarded therapist invoices often skip the _todo label:
// config.gmail.extraQueries adds them, e.g. "from:schill.cz has:attachment".
const queries = [query, ...(cfg.gmail.extraQueries || []).map(q => `${q} ${extra}`)];
// extraQueries ignore labels, so a filed message would come back: skip ids already in _processed/
// (files there are named <first 8 chars of the message id>_<n>_<name>).
const done = processedPrefixes(path.join(INTAKE, '_processed'));
const ids = [...new Set(queries.flatMap(q => gmail.listMessages(q, 100)))].filter(id => !done.has(id.slice(0, 8)));
console.log(`Query: ${query}\n${ids.length} message(s) with attachments.`);
let total = 0;
for (const id of ids) {
  const saved = gmail.downloadAttachments(id, INTAKE);
  saved.forEach(p => console.log('  ↓', path.basename(p)));
  total += saved.length;
}
console.log(`\nDownloaded ${total} PDF(s) to intake/. Review, remove non-invoices, then:  node bin/intake.js`);
