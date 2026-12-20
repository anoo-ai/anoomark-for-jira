// "Fix it for me": propose a corrected label. Each repair is a small,
// explainable edit to the ZPL, and the result is checked again by the same
// engine. The proposal is only a new version: a person still has to approve it.
import { analyse, reviewIssue } from './review.js';
import { attach, comment } from './jira.js';
import { audit, getApproved, setProposal, sha256 } from './store.js';
import { compare, gs1Elements, gs1Date, DATE_AIS, barcodeDatesOf } from './rules.js';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const BARCODE_FIT = new Set(['off_label', 'unreadable', 'quiet_zone']);

const letters = (t) => `${String(t.d).padStart(2, '0')} ${MONTHS[t.m - 1]} ${t.y}`;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function gs1Values(facts) {
  const map = new Map();
  for (const s of facts.symbols || []) for (const e of gs1Elements(s)) if (!map.has(e.ai)) map.set(e.ai, e.value);
  return map;
}

/** Replace a GS1 value in bracketed data, in the HRI, and in a Digital Link. */
function replaceAi(zpl, ai, from, to) {
  return zpl
    .replace(new RegExp(`\\(${ai}\\)${escapeRe(from)}`, 'g'), `(${ai})${to}`)
    .replace(new RegExp(`([?&]${ai}=)${escapeRe(from)}`, 'g'), `$1${to}`)
    .replace(new RegExp(`(/${ai}/)${escapeRe(from)}`, 'g'), `$1${to}`);
}

/** Only edit inside ^FD fields, so commands are never touched. */
function replaceInFields(zpl, from, to) {
  return zpl.replace(/\^FD([^^]*)/g, (m, body) => `^FD${body.split(from).join(to)}`);
}

const errorsOf = (a) => a.findings.filter((f) => f.severity === 'error');

/** Each barcode field of a label: from ^FO/^FT to ^FS, with the ^BY in force. */
function barcodeFields(zpl) {
  const fields = [];
  let by = null;
  const re = /\^F[OT][^^]*(?:\^(?!FS)[^^]*)*?\^FS/g;
  let last = 0;
  for (const m of zpl.matchAll(re)) {
    const between = zpl.slice(last, m.index);
    for (const b of between.matchAll(/\^BY[^^]*/g)) by = b[0];
    const block = m[0];
    for (const b of block.matchAll(/\^BY[^^]*/g)) by = b[0];
    last = m.index + block.length;
    if (!/\^B(?!Y)[A-Z0-9]/.test(block)) continue;
    const fd = /\^FD([^^]*)/.exec(block);
    fields.push({ block, by, data: fd ? fd[1] : '' });
  }
  return fields;
}

const removedBarcodes = (approvedFacts, facts) =>
  compare(approvedFacts, facts).changes.filter((c) => c.what === 'Removed barcode').length;

function restoreBarcodes(zpl, approvedZpl, approved, a, datePolicy) {
  const before = gs1Values(approved.facts);
  const now = gs1Values(a.facts);
  // Same product and lot only: another lot's barcode must never come back.
  for (const ai of ['01', '10']) if (before.get(ai) !== now.get(ai)) return { zpl, analysis: a, steps: [] };
  let out = zpl;
  let current = a;
  const steps = [];
  const present = new Set(barcodeFields(zpl).map((f) => f.data));
  for (const f of barcodeFields(approvedZpl)) {
    if (present.has(f.data)) continue;
    let block = /\^BY/.test(f.block) || !f.by ? f.block : f.block.replace(/^(\^F[OT][^^]*)/, `$1${f.by}`);
    // Carry this version's dates, so the restored barcode agrees with the rest of the label.
    for (const ai of Object.keys(DATE_AIS)) {
      if (before.has(ai) && now.has(ai) && before.get(ai) !== now.get(ai)) block = replaceAi(block, ai, before.get(ai), now.get(ai));
    }
    const next = out.replace(/\^XZ(?![\s\S]*\^XZ)/, `${block}\n^XZ`);
    if (next === out) continue;
    const b = analyse(next, { withSvg: false, datePolicy });
    if (removedBarcodes(approved.facts, b.facts) >= removedBarcodes(approved.facts, current.facts)) continue;
    if (errorsOf(b).length > errorsOf(current).length) continue;
    const sym = b.facts.symbols.find((s) => !current.facts.symbols.some((t) => t.symbology === s.symbology && t.expected === s.expected));
    out = next;
    current = b;
    steps.push(`Put back the ${sym ? sym.symbology : 'barcode'} from the approved version${sym && sym.expected ? ` (${sym.expected})` : ''}.`);
  }
  return { zpl: out, analysis: current, steps };
}

/**
 * Propose a fix for a label. Returns {zpl, steps, passed, findings, changed}.
 * steps are plain sentences a reviewer can check one by one.
 */
export function proposeFix(zpl, approvedZpl = null, datePolicy = 'global') {
  let out = zpl;
  const steps = [];
  let a = analyse(out, { withSvg: false, datePolicy });
  const approved = approvedZpl ? analyse(approvedZpl, { withSvg: false, datePolicy }) : null;

  // 1. A lot's dates don't change with a template: put back the approved ones.
  if (approved) {
    const before = gs1Values(approved.facts);
    const now = gs1Values(a.facts);
    const diff = compare(approved.facts, a.facts);
    for (const f of diff.findings.filter((x) => x.code === 'date_changed_same_lot')) {
      const ai = /^\((\d{2,4})\)/.exec(f.text)?.[1];
      if (!ai || !before.has(ai) || !now.has(ai)) continue;
      const next = replaceAi(out, ai, now.get(ai), before.get(ai));
      if (next !== out) {
        out = next;
        const t = gs1Date(before.get(ai));
        steps.push(`Put the ${DATE_AIS[ai]} (${ai}) back to ${t ? letters(t) : before.get(ai)}, as approved for lot ${before.get('10') || ''}`.trim() + '.');
      }
    }
    a = analyse(out, { withSvg: false, datePolicy });
  }

  // 2. Printed dates people can misread, or that differ from the barcode:
  //    print the date the matching barcode AI carries, month in letters.
  const dates = barcodeDatesOf(a.facts);
  for (const f of a.findings.filter((x) => (x.code === 'ambiguous_date' || x.code === 'date_mismatch') && x.text)) {
    const b = dates.find((d) => d.ai === f.ai) || dates[0];
    if (!b) continue;
    const to = letters(b.date);
    const next = replaceInFields(out, f.text, to);
    if (next !== out) {
      out = next;
      steps.push(`Print the date as "${to}" instead of "${f.text}", to match the barcode.`);
    }
  }
  a = analyse(out, { withSvg: false, datePolicy });

  // 3. Barcodes that run off the label or can't be read: narrow the bars
  //    one step at a time, while the check still says they read back.
  if (a.findings.some((f) => BARCODE_FIT.has(f.code))) {
    const widths = [...out.matchAll(/\^BY(\d+)/g)].map((m) => +m[1]);
    const start = Math.max(0, ...widths);
    for (let w = start - 1; w >= 1; w--) {
      const next = out.replace(/\^BY(\d+)/g, (m, n) => (+n > w ? `^BY${w}` : m));
      const b = analyse(next, { withSvg: false, datePolicy });
      if (!b.findings.some((f) => BARCODE_FIT.has(f.code))) {
        out = next;
        a = b;
        steps.push(`Narrow the barcode bars from ${start} to ${w} dots so it fits on the label.`);
        break;
      }
    }
  }

  // 4. Barcodes the approved version had but this one dropped: put them back,
  //    only for the same product and lot, carrying this version's dates.
  if (approved) {
    const restored = restoreBarcodes(out, approvedZpl, approved, a, datePolicy);
    if (restored.zpl !== out) {
      out = restored.zpl;
      a = restored.analysis;
      steps.push(...restored.steps);
    }
  }

  const errors = errorsOf(a);
  return {
    zpl: out,
    changed: out !== zpl,
    steps,
    passed: errors.length === 0,
    findings: a.findings.map((f) => ({ severity: f.severity, code: f.code, message: f.message })),
  };
}

/** Next file name for a proposal: formula-case-v2.zpl -> formula-case-v3.zpl. */
export function nextFileName(name, file) {
  const m = /-v(\d+)\.zpl$/i.exec(file || '');
  return `${name}-v${m ? +m[1] + 1 : 2}.zpl`;
}

/**
 * Propose a fix for a blocked label on a work item: attach the corrected
 * version as the app, comment the steps, and write an audit record.
 * The person who asked may not approve it (four-eyes).
 */
export async function proposeFixOnIssue(issueKey, name, user) {
  const r = await reviewIssue(issueKey);
  const label = name ? r.labels.find((l) => l.name === name) : r.labels.find((l) => l.status === 'blocked');
  if (!label) throw new Error(name ? `No label called ${name} on ${issueKey}.` : `No blocked label on ${issueKey}.`);
  if (label.kind !== 'zpl') throw new Error(`${label.file} is a template: fix its data file, then attach it again.`);
  if (label.status !== 'blocked') throw new Error(`${label.file} has no errors to fix (status: ${label.status}).`);
  const approved = await getApproved(r.projectKey, label.name);
  const p = proposeFix(label.zpl, approved ? approved.zpl : null, r.datePolicy);
  if (!p.changed) {
    throw new Error('There is no safe automatic fix for these findings. A label engineer has to change the label.');
  }
  const file = nextFileName(label.name, label.file);
  const sha = sha256(p.zpl);
  await setProposal(issueKey, sha, { by: user.accountId, byName: user.displayName, at: new Date().toISOString(), from: label.sha });
  await attach(issueKey, file, p.zpl);
  const entry = await audit(r.projectKey, {
    event: 'fix_proposed',
    issueKey,
    label: label.name,
    file,
    from: label.sha,
    sha,
    by: user.displayName,
    steps: p.steps,
    passed: p.passed,
  });
  await comment(issueKey, [
    `AnooMark proposed a fix for "${label.name}" (${label.file}) at ${user.displayName}'s request, attached as ${file}.`,
    ...p.steps.map((s, i) => `${i + 1}. ${s}`),
    p.passed
      ? `The check passes on ${file}. A person other than ${user.displayName} must still approve it. Audit record #${entry.seq}.`
      : `The check still finds problems on ${file}: a label engineer has to finish it. Audit record #${entry.seq}.`,
  ]);
  return { file, sha, steps: p.steps, passed: p.passed, findings: p.findings, audit: entry.seq };
}
