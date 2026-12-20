// End-to-end flow against in-memory Jira and storage: sample change is
// blocked, the agent explains it, the fix passes, four-eyes holds, approval
// lands in the registry and the audit chain verifies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, addAttachment } from './mocks/api.js';
import { store } from './mocks/kvs.js';
import { handler as R } from '../src/resolver.js';
import * as actions from '../src/actions.js';
import { run as validate } from '../src/validator.js';

const ctx = (key) => ({ accountId: db.me.accountId, extension: { issue: { key }, project: { key: 'LAB' } } });
const call = (fn, payload = {}, key = 'LAB-1') => R[fn]({ payload, context: ctx(key) });

test('sample change, review, fix, approval, audit', async () => {
  db.issues['LAB-1'] = { key: 'LAB-1', summary: 'Formula case label: new ERP date format', project: 'LAB', attachments: [] };
  let r = await call('getReview');
  assert.equal(r.labels.length, 0);

  await call('addSample', { which: 'change' });
  r = await call('getReview');
  assert.equal(r.labels.length, 1);
  let l = r.labels[0];
  assert.equal(l.name, 'formula-case');
  assert.equal(l.status, 'blocked');
  const codes = l.findings.map((f) => f.code).sort();
  assert.deepEqual(codes, ['ambiguous_date', 'date_changed_same_lot', 'off_label', 'unreadable']);
  assert.equal(l.approved.version, 1);
  assert.ok(l.approved.changes.some((c) => c.what.includes('(17)')));
  assert.ok(l.svg.startsWith('<svg'));

  assert.equal((await validate({ issue: { key: 'LAB-1' } })).result, false);
  await assert.rejects(call('approve', { name: l.name, sha: l.sha, note: '' }), /error\(s\)/);

  const agent = await actions.reviewLabels({ context: { jira: { issueKey: 'LAB-1' } } });
  assert.equal(agent.labels[0].status, 'blocked');
  assert.equal(agent.labels[0].findings.length, 4);

  await call('addSample', { which: 'fix' });
  r = await call('getReview');
  l = r.labels[0];
  assert.equal(l.file, 'formula-case-v3.zpl');
  assert.equal(l.olderVersions, 1);
  assert.equal(l.status, 'ready', JSON.stringify(l.findings));

  // four-eyes: the person who attached it cannot approve
  addAttachment('LAB-1', 'formula-case-v4.zpl', l.zpl.replace('^XZ', '^FO32,560^A0N,20,20^FDQA^FS\n^XZ'), db.me);
  r = await call('getReview');
  const mine = r.labels[0];
  await assert.rejects(call('approve', { name: mine.name, sha: mine.sha }), /four-eyes/);
  db.issues['LAB-1'].attachments.pop();

  r = await call('getReview');
  l = r.labels[0];
  const res = await call('approve', { name: l.name, sha: l.sha, note: 'Date back to 05 JUN 2027, GS1-128 fits.' });
  assert.equal(res.version, 2);
  r = await call('getReview');
  assert.equal(r.labels[0].status, 'approved');
  assert.equal(r.labels[0].approved.same, true);
  assert.equal((await validate({ issue: { key: 'LAB-1' } })).result, true);
  assert.equal(db.comments.length, 1);

  const reg = await R.getRegistry({ payload: {}, context: ctx('LAB-1') });
  assert.equal(reg.labels[0].version, 2);
  assert.ok(reg.labels[0].svg.startsWith('<svg'));
  assert.equal(reg.verify, null, 'verification runs on request, not on every page load');
  const ver = await R.verifyAudit({ payload: {}, context: ctx('LAB-1') });
  assert.equal(ver.ok, true);
  assert.equal(ver.records, 4);
  assert.equal((await R.getRegistry({ payload: {}, context: ctx('LAB-1') })).verify.ok, true);

  // tamper with a record: the chain notices
  const k = [...store.keys()].find((x) => x.startsWith('log:LAB:') && x.endsWith('2'));
  const rec = store.get(k); rec.by = 'Mallory'; store.set(k, rec);
  const v = await R.verifyAudit({ payload: {}, context: ctx('LAB-1') });
  assert.equal(v.ok, false);
  assert.match(v.problem, /changed/);
});

test('agent tools: check pasted ZPL and decode GS1', async () => {
  const c = await actions.checkZpl({ zpl: '^XA^FO40,40^A0N,30,30^FDBEST BEFORE 31/12/2027^FS^FO40,100^BY2^BCN,120,Y,N,N,D^FD(01)09506000134352(15)271130(10)A1^FS^XZ' });
  assert.equal(c.passed, false);
  assert.ok(c.findings.some((f) => f.code === 'date_mismatch'), JSON.stringify(c.findings));
  const g = await actions.decodeGs1({ data: '(01)09506000134352(17)270605(10)L2715B' });
  assert.equal(g.elements.length, 3);
  assert.ok(g.digital_link.includes('/01/09506000134352'));
  const bad = await actions.decodeGs1({ data: '(01)09506000134353' });
  assert.match(bad.error, /check digit/);
});

test('fix it for me: proposes, re-checks, and keeps four-eyes', async () => {
  db.issues['FIX-1'] = { key: 'FIX-1', summary: 'Fix flow', project: 'FIX', attachments: [] };
  await call('addSample', { which: 'change' }, 'FIX-1');
  let r = await call('getReview', {}, 'FIX-1');
  assert.equal(r.labels[0].status, 'blocked');

  const res = await call('proposeFix', { name: 'formula-case' }, 'FIX-1');
  assert.equal(res.file, 'formula-case-v3.zpl');
  assert.equal(res.passed, true, JSON.stringify(res.findings));
  // On a fresh site the approved sample has the GS1 Digital Link QR, so the fix puts it back (as in the demo).
  assert.equal(res.steps.length, 4, res.steps.join(' | '));
  assert.ok(res.steps.some((s) => /Put back the .*QR/i.test(s)), res.steps.join(' | '));

  r = await call('getReview', {}, 'FIX-1');
  const l = r.labels[0];
  assert.equal(l.file, 'formula-case-v3.zpl');
  assert.equal(l.status, 'ready');
  assert.equal(l.proposedBy.accountId, db.me.accountId);
  assert.equal(l.approved.same, true, 'fix restores the approved label exactly');

  // the person who asked for the fix cannot approve it
  await assert.rejects(call('approve', { name: l.name, sha: l.sha, note: '' }, 'FIX-1'), /asked AnooMark/);
  // nothing left to fix
  await assert.rejects(call('proposeFix', { name: 'formula-case' }, 'FIX-1'), /no errors/);

  const agent = await actions.reviewLabels({ context: { jira: { issueKey: 'FIX-1' } } });
  assert.match(agent.labels[0].whoMayApprove, /except Quinn QA, who asked AnooMark/);

  const me = db.me;
  db.me = { accountId: 'u-lead', displayName: 'Lee Lead' };
  try {
    const ok = await call('approve', { name: l.name, sha: l.sha, note: '' }, 'FIX-1');
    assert.equal(ok.version, 2);
  } finally {
    db.me = me;
  }
});

test('fix it for me via Rovo, without an approved version', async () => {
  const { SAMPLE_V2 } = await import('../src/lib/samples.js');
  db.issues['FIX-2'] = { key: 'FIX-2', summary: 'No approved version', project: 'NEW', attachments: [] };
  addAttachment('FIX-2', 'pallet-label.zpl', SAMPLE_V2, { accountId: 'u-eng', displayName: 'Eve Engineer' });
  const res = await actions.proposeFix({ issueKey: 'FIX-2' });
  assert.equal(res.file, 'pallet-label-v2.zpl', JSON.stringify(res));
  assert.equal(res.passed, true, JSON.stringify(res.findings));
  assert.ok(res.steps.some((s) => s.includes('06 MAY 2027')), res.steps.join(' | '));
  const none = await actions.proposeFix({ issueKey: 'FIX-2' });
  assert.match(none.error, /No blocked label/);
});

test('fix it for me puts back a barcode the approved version had, with matching dates', async () => {
  const { SAMPLE_V2, SAMPLE_V3 } = await import('../src/lib/samples.js');
  const { proposeFix } = await import('../src/lib/fix.js');
  const { analyse } = await import('../src/lib/review.js');
  const { compare } = await import('../src/lib/rules.js');
  // Approved v3 has the GS1 Digital Link QR; the new draft dropped it and changed the date.
  const p = proposeFix(SAMPLE_V2, SAMPLE_V3);
  assert.equal(p.passed, true, JSON.stringify(p.findings));
  assert.match(p.zpl, /\^BQN,2,4\^FDQA,https:\/\/id\.gs1\.org\/01\/09506000134352\/10\/L2715B\?17=270605\^FS/);
  assert.ok(p.steps.some((s) => /Put back the .*QR/i.test(s)), p.steps.join(' | '));
  const diff = compare(analyse(SAMPLE_V3, { withSvg: false }).facts, analyse(p.zpl, { withSvg: false }).facts);
  assert.equal(diff.changes.filter((c) => c.what === 'Removed barcode').length, 0, JSON.stringify(diff.changes));
  assert.equal(diff.findings.length, 0);
  // Another lot: the old lot's QR must not come back.
  const otherLot = SAMPLE_V2.replace(/L2715B/g, 'L2716C');
  assert.doesNotMatch(proposeFix(otherLot, SAMPLE_V3).zpl, /\^BQN/);
});

test('a barcode the approved version had and the draft lost is flagged suspicious, never intended', async () => {
  const { SAMPLE_V2, SAMPLE_V3 } = await import('../src/lib/samples.js');
  const { analyse } = await import('../src/lib/review.js');
  const { compare } = await import('../src/lib/rules.js');
  // Approved v3 has the GS1 Digital Link QR; the draft (v2) dropped it.
  const diff = compare(analyse(SAMPLE_V3, { withSvg: false }).facts, analyse(SAMPLE_V2, { withSvg: false }).facts);
  const lost = diff.changes.filter((c) => c.before !== null && c.after === null && c.kind === 'barcode');
  assert.ok(lost.some((c) => c.what === 'Removed barcode' && /QR/i.test(c.before)), JSON.stringify(diff.changes));
  for (const c of lost) assert.equal(c.risk, 'suspicious', JSON.stringify(c));
  for (const c of diff.changes.filter((x) => x.after !== null)) assert.equal(c.risk, undefined, JSON.stringify(c));
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync('prompts/label-engineer.md', 'utf8'), /lacks is always suspicious[^\n]*never as intended/);
});

test('a newer action or change clears the old status banner in the panel', async () => {
  const { fingerprint, keepMessage } = await import('../static/panel/src/status.js');
  const before = { labels: [{ name: 'formula-case', sha: 'a', status: 'blocked', review: null }] };
  const after = { labels: [{ name: 'formula-case', sha: 'b', status: 'ready', review: null }] };
  const msg = { kind: 'success', text: 'Added a sample label change.', fp: fingerprint(before) };
  assert.equal(keepMessage(msg, before), msg); // same state: keep it
  assert.equal(keepMessage(msg, after), null); // fix attached (here or via Rovo): stale, drop it
  assert.equal(keepMessage({ kind: 'error', text: 'load failed' }, before), null); // load error without a state
  assert.equal(keepMessage(null, before), null);
});
