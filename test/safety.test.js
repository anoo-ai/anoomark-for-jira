// The safety properties an approval product must keep, each found in the
// Kiro / GPT-5.6 review of 2026-12-19.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, addAttachment } from './mocks/api.js';
import { store, kvs } from './mocks/kvs.js';
import { handler as R } from '../src/resolver.js';
import { run as validate } from '../src/validator.js';
import { audit, auditLog, verifyAudit, setApproved, getApproved, getPolicy } from '../src/lib/store.js';
import { SAMPLE_V1, SAMPLE_V2 } from '../src/lib/samples.js';

const ctx = (key, project = 'SAF') => ({ accountId: db.me.accountId, extension: { issue: { key }, project: { key: project } } });
const call = (fn, payload, key) => R[fn]({ payload, context: ctx(key) });
const eng = { accountId: 'u-eng', displayName: 'Eve Engineer' };
function issue(key, project = 'SAF') {
  db.issues[key] = { key, summary: key, project, attachments: [] };
}
async function asUser(u, fn) {
  const prev = db.me; db.me = u;
  try { return await fn(); } finally { db.me = prev; }
}

test('an oversized newest version blocks the workflow instead of disappearing', async () => {
  issue('SAF-1');
  addAttachment('SAF-1', 'case.zpl', SAMPLE_V1, eng);
  let r = await call('getReview', {}, 'SAF-1');
  await call('approve', { name: 'case', sha: r.labels[0].sha }, 'SAF-1');
  assert.equal((await validate({ issue: { key: 'SAF-1' } })).result, true);
  addAttachment('SAF-1', 'case-v2.zpl', SAMPLE_V1 + '^FX' + 'x'.repeat(210 * 1024) + '^FS', eng);
  r = await call('getReview', {}, 'SAF-1');
  assert.equal(r.labels[0].status, 'invalid');
  assert.match(r.labels[0].error, /KB/);
  assert.equal((await validate({ issue: { key: 'SAF-1' } })).result, false);
});

test('a failed audit write leaves the label unapproved and the workflow locked', async () => {
  issue('SAF-2');
  addAttachment('SAF-2', 'tin.zpl', SAMPLE_V1, eng);
  const r = await call('getReview', {}, 'SAF-2');
  const set = kvs.set;
  kvs.set = async (k, v, o) => { if (k.startsWith('log:')) throw new Error('storage unavailable'); return set(k, v, o); };
  try {
    await assert.rejects(call('approve', { name: 'tin', sha: r.labels[0].sha }, 'SAF-2'), /storage unavailable/);
  } finally {
    kvs.set = set;
  }
  const after = await call('getReview', {}, 'SAF-2');
  assert.notEqual(after.labels[0].status, 'approved');
  assert.equal((await validate({ issue: { key: 'SAF-2' } })).result, false);
});

test('approvers need Jira permission and, when set, an approver group', async () => {
  issue('SAF-3');
  addAttachment('SAF-3', 'drum.zpl', SAMPLE_V1, eng);
  const r = await call('getReview', {}, 'SAF-3');
  const sha = r.labels[0].sha;
  db.denied.add(`${db.me.accountId}:TRANSITION_ISSUES`);
  try {
    await assert.rejects(call('approve', { name: 'drum', sha }, 'SAF-3'), /transition issues/);
    const view = await call('getReview', {}, 'SAF-3');
    assert.equal(view.canDecide, false);
  } finally {
    db.denied.clear();
  }
  // only project admins set the policy
  db.denied.add(`${db.me.accountId}:ADMINISTER_PROJECTS`); db.denied.add(`${db.me.accountId}:ADMINISTER`);
  await assert.rejects(call('setPolicy', { approverGroups: ['qa-approvers'] }, 'SAF-3'), /administer projects/);
  db.denied.clear();
  await call('setPolicy', { approverGroups: ['qa-approvers'] }, 'SAF-3');
  await assert.rejects(call('approve', { name: 'drum', sha }, 'SAF-3'), /qa-approvers/);
  db.groups[db.me.accountId] = ['qa-approvers'];
  const ok = await call('approve', { name: 'drum', sha }, 'SAF-3');
  assert.equal(ok.version, 1);
  await call('setPolicy', { approverGroups: [] }, 'SAF-3');
});

test('unknown attacher or unknown approver fails closed', async () => {
  issue('SAF-4');
  addAttachment('SAF-4', 'bag.zpl', SAMPLE_V1, null);
  const r = await call('getReview', {}, 'SAF-4');
  await assert.rejects(call('approve', { name: 'bag', sha: r.labels[0].sha }, 'SAF-4'), /four-eyes/);
  await asUser({ displayName: 'Ghost' }, () => assert.rejects(call('approve', { name: 'bag', sha: r.labels[0].sha }, 'SAF-4'), /who you are/));
});

test('a failed Jira comment is reported, the decision still stands', async () => {
  issue('SAF-5');
  addAttachment('SAF-5', 'pouch.zpl', SAMPLE_V2, eng);
  const r = await call('getReview', {}, 'SAF-5');
  db.commentsFail = true;
  try {
    const res = await call('reject', { name: 'pouch', sha: r.labels[0].sha, note: 'Date is ambiguous' }, 'SAF-5');
    assert.match(res.warning, /comment/);
  } finally {
    db.commentsFail = false;
  }
  assert.equal((await call('getReview', {}, 'SAF-5')).labels[0].status, 'rejected');
  // the same decision again (double click, retry) returns the first result
  const again = await call('reject', { name: 'pouch', sha: r.labels[0].sha, note: 'Date is ambiguous' }, 'SAF-5');
  assert.equal(again.repeated, true);
  // a different decision on a decided version is refused
  await assert.rejects(call('approve', { name: 'pouch', sha: r.labels[0].sha, note: 'Checked by hand, fine', override: true }, 'SAF-5'), /already rejected/);
  await assert.rejects(call('approve', { name: 'pouch', sha: r.labels[0].sha, note: 'x'.repeat(1001), override: true }, 'SAF-5'), /under 1000/);
});

test('concurrent audit events and approvals never overwrite each other', async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) => audit('RACE', { event: 'test', n: i })));
  const v = await verifyAudit('RACE');
  assert.equal(v.ok, true, v.problem);
  assert.equal(v.records, 12);
  const recs = await Promise.all(Array.from({ length: 5 }, (_, i) => setApproved('RACE', { name: 'lbl', sha: String(i), zpl: '' })));
  assert.deepEqual(recs.map((x) => x.version).sort(), [1, 2, 3, 4, 5]);
  assert.equal((await getApproved('RACE', 'lbl')).version, 5);
});

test('label names that differ only in punctuation or script do not collide', async () => {
  await setApproved('KEYS', { name: 'Drug/A', sha: '1', zpl: '' });
  await setApproved('KEYS', { name: 'Drug?A', sha: '2', zpl: '' });
  await setApproved('KEYS', { name: 'दवा', sha: '3', zpl: '' });
  await setApproved('KEYS', { name: 'औषध', sha: '4', zpl: '' });
  assert.equal((await getApproved('KEYS', 'Drug/A')).sha, '1');
  assert.equal((await getApproved('KEYS', 'Drug?A')).sha, '2');
  assert.equal((await getApproved('KEYS', 'दवा')).sha, '3');
  assert.equal((await getApproved('KEYS', 'औषध')).sha, '4');
  assert.ok([...store.keys()].some((k) => k === 'approved:KEYS:Drug_A' ) === false);
});

test('a printed date is compared with the barcode date its caption names', async () => {
  const { checkZpl } = await import('../src/actions.js');
  const { peopleVsScanner } = await import('../src/lib/explain.js');
  // (11) production 05 JUN 2026, (17) expiry 05 JUN 2027. The USE BY line wrongly shows the production date.
  const zpl = '^XA^PW812^LL609^FO40,30^A0N,30,30^FDPROD 05 JUN 2026^FS^FO40,70^A0N,30,30^FDUSE BY 05 JUN 2026^FS'
    + '^FO40,140^BY2^BCN,120,Y,N,N,D^FD(01)09506000134352(11)260605(17)270605(10)A1^FS^XZ';
  const r = await checkZpl({ zpl });
  const mm = r.findings.filter((f) => f.code === 'date_mismatch');
  assert.equal(mm.length, 1, JSON.stringify(r.findings));
  assert.match(mm[0].message, /use by/);
  const ok = zpl.replace('USE BY 05 JUN 2026', 'USE BY 05 JUN 2027');
  assert.equal((await checkZpl({ zpl: ok })).findings.filter((f) => f.severity === 'error').length, 0);
  // the date card shows each printed date against its own barcode date
  const { analyse } = await import('../src/lib/review.js');
  const cards = peopleVsScanner(analyse(zpl, { withSvg: false }).facts);
  assert.deepEqual(cards.map((c) => [c.scanner.ai, c.kind]), [['11', 'same'], ['17', 'different']]);
  // an impossible GS1 date is not a date
  const { gs1Date } = await import('../src/lib/rules.js');
  assert.equal(gs1Date('270231'), null);
  assert.equal(gs1Date('270200').d, 28);
});

test('the newest version wins even if the current pointer falls behind', async () => {
  const { getApprovedVersion } = await import('../src/lib/store.js');
  for (const sha of ['a', 'b', 'c']) await setApproved('PTR', { name: 'lid', sha, zpl: '' });
  const v1 = await getApprovedVersion('PTR', 'lid', 1);
  await kvs.set('approved:PTR:lid', v1); // a slow writer puts back an old pointer
  assert.equal((await getApproved('PTR', 'lid')).version, 3);
});

test('a double click or a retry never creates a second version', async () => {
  issue('SAF-6');
  addAttachment('SAF-6', 'carton.zpl', SAMPLE_V1, eng);
  const r = await call('getReview', {}, 'SAF-6');
  const sha = r.labels[0].sha;
  // a retry after the audit write failed reuses the version already taken
  const set = kvs.set;
  kvs.set = async (k, v, o) => { if (k.startsWith('log:SAF:')) throw new Error('storage unavailable'); return set(k, v, o); };
  try {
    await assert.rejects(call('approve', { name: 'carton', sha }, 'SAF-6'), /storage unavailable/);
  } finally {
    kvs.set = set;
  }
  const first = await getApproved('SAF', 'carton');
  const res = await call('approve', { name: 'carton', sha }, 'SAF-6');
  assert.equal(res.version, first.version, 'retry kept the same version');
  assert.equal((await getApproved('SAF', 'carton')).version, first.version);
  const again = await call('approve', { name: 'carton', sha }, 'SAF-6');
  assert.equal(again.repeated, true);
  assert.equal(again.version, first.version);

  // two clicks at the same moment
  issue('SAF-7');
  addAttachment('SAF-7', 'crate.zpl', SAMPLE_V1, eng);
  const r7 = await call('getReview', {}, 'SAF-7');
  const both = await Promise.allSettled([1, 2].map(() => call('approve', { name: 'crate', sha: r7.labels[0].sha }, 'SAF-7')));
  const ok = both.filter((x) => x.status === 'fulfilled');
  assert.ok(ok.length >= 1);
  assert.equal((await getApproved('SAF', 'crate')).version, 1);
});

test('registry and audit come in pages; exports are contiguous and verifiable', async () => {
  const { listApprovedPage, auditPage, auditRange, auditRecordHash } = await import('../src/lib/store.js');
  for (let i = 0; i < 30; i++) await setApproved('PAGE', { name: `label-${String(i).padStart(2, '0')}`, sha: `s${i}`, zpl: '' });
  await setApproved('PAGE', { name: 'label-00', sha: 'new', zpl: '' }); // a second version stays one row
  const seen = [];
  let cursor = null;
  do {
    const p = await listApprovedPage('PAGE', { cursor, limit: 12 });
    assert.ok(p.labels.length <= 50);
    seen.push(...p.labels.map((l) => l.name));
    cursor = p.cursor;
  } while (cursor);
  assert.equal(seen.length, 30);
  assert.equal(new Set(seen).size, 30);

  for (let i = 0; i < 120; i++) await audit('PAGE', { event: 'test', n: i });
  const p1 = await auditPage('PAGE', { limit: 50 });
  assert.equal(p1.records.length, 50);
  assert.equal(p1.records[0].seq, 120);
  const p3 = await auditPage('PAGE', { before: 21, limit: 50 });
  assert.deepEqual(p3.records.map((r) => r.seq), Array.from({ length: 20 }, (_, i) => 20 - i));
  assert.equal(p3.before, null);

  const all = [];
  let from = 1;
  while (from) {
    const page = await auditRange('PAGE', { from, limit: 50 });
    all.push(...page.records);
    from = page.next;
  }
  assert.deepEqual(all.map((r) => r.seq), Array.from({ length: 120 }, (_, i) => i + 1));
  let prev = '0'.repeat(64);
  for (const r of all) {
    assert.equal(r.prev, prev);
    assert.equal(auditRecordHash(r), r.hash);
    prev = r.hash;
  }
});

test('the engine runs once per label version while warm', async () => {
  const { engineStats } = await import('../src/lib/review.js');
  issue('SAF-8');
  addAttachment('SAF-8', 'jar.zpl', SAMPLE_V2, eng);
  await call('getReview', {}, 'SAF-8');
  const runs = engineStats.runs;
  await call('getReview', {}, 'SAF-8');
  await validate({ issue: { key: 'SAF-8' } });
  assert.equal(engineStats.runs, runs, 'no new engine runs for the same SHA');
  assert.ok(engineStats.hits > 0);
});



test('numeric date policy is regional, but a real named-AI mismatch always fails', async () => {
  const { dateFindings } = await import('../src/lib/rules.js');
  const facts = (gs1) => ({
    texts: ['USE BY 06/05/2027'],
    symbols: [{ symbology: 'GS1-128', gs1 }],
  });
  const codes = (gs1, policy) => dateFindings(facts(gs1), policy).map((f) => f.code);

  // The barcode is 6 May: global sees two meanings, US reads 5 June,
  // and day-first reads the matching 6 May.
  assert.deepEqual(codes('(17)270506', 'global'), ['ambiguous_date']);
  assert.deepEqual(codes('(17)270506', 'us'), ['date_mismatch']);
  assert.deepEqual(codes('(17)270506', 'dayfirst'), []);
  assert.deepEqual(codes('(17)270605', 'global'), ['ambiguous_date']);
  assert.deepEqual(codes('(17)270605', 'us'), []);
  assert.deepEqual(codes('(17)270605', 'dayfirst'), ['date_mismatch']);

  // Best-before (15) matches one reading, but USE BY names the mismatching
  // expiry (17), so every policy must compare against (17) and block it.
  for (const policy of ['global', 'us', 'dayfirst']) {
    assert.deepEqual(codes('(15)270506(17)270701', policy), ['date_mismatch']);
  }

  issue('POL-1', 'POL');
  const zpl = '^XA^PW812^LL609^FO40,30^A0N,30,30^FDUSE BY 06/05/2027^FS'
    + '^FO40,100^BY2^BCN,120,Y,N,N,D^FD(01)09506000134352(17)270506(10)A1^FS^XZ';
  addAttachment('POL-1', 'regional.zpl', zpl, eng);
  let review = await call('getReview', {}, 'POL-1');
  assert.equal(review.datePolicy, 'global');
  assert.ok(review.labels[0].findings.some((f) => f.code === 'ambiguous_date'));

  // A non-admin cannot change either part of the project policy.
  db.denied.add(`${db.me.accountId}:ADMINISTER_PROJECTS`); db.denied.add(`${db.me.accountId}:ADMINISTER`);
  try {
    await assert.rejects(R.setPolicy({ payload: { datePolicy: 'dayfirst' }, context: ctx('POL-1', 'POL') }), /administer projects/);
  } finally {
    db.denied.clear();
  }
  assert.equal((await getPolicy('POL')).datePolicy, 'global');

  await R.setPolicy({ payload: { approverGroups: [], datePolicy: 'dayfirst' }, context: ctx('POL-1', 'POL') });
  review = await call('getReview', {}, 'POL-1');
  assert.equal(review.datePolicy, 'dayfirst');
  assert.ok(!review.labels[0].findings.some((f) => ['ambiguous_date', 'date_mismatch'].includes(f.code)));

  await R.setPolicy({ payload: { approverGroups: [], datePolicy: 'us' }, context: ctx('POL-1', 'POL') });
  review = await call('getReview', {}, 'POL-1');
  assert.ok(review.labels[0].findings.some((f) => f.code === 'date_mismatch'));
  const events = (await auditLog('POL')).filter((r) => r.event === 'approver_policy_changed');
  assert.deepEqual(events[0].before, { approverGroups: [], datePolicy: 'global' });
  assert.deepEqual(events[0].after, { approverGroups: [], datePolicy: 'dayfirst' });
  assert.deepEqual(events[1].before, { approverGroups: [], datePolicy: 'dayfirst' });
  assert.deepEqual(events[1].after, { approverGroups: [], datePolicy: 'us' });
});

test('JSON, ZPL, dimensions, barcode and finding limits accept below and at, reject above', async () => {
  const limits = await import('../src/lib/limits.js');
  const {
    MAX_JSON_DEPTH, MAX_JSON_KEYS, MAX_ZPL_COMMANDS, MAX_LABEL_DIMENSION_MM, MAX_BARCODES, MAX_FINDINGS,
    assertJsonLimits, assertZplLimits, assertLabelSize, assertBarcodeCount, assertFindingCount,
  } = limits;

  const nested = (depth) => {
    let value = 0;
    for (let i = 0; i < depth; i++) value = { child: value };
    return value;
  };
  for (const what of ['template JSON', 'data JSON']) {
    assert.doesNotThrow(() => assertJsonLimits(nested(MAX_JSON_DEPTH - 1), what));
    assert.doesNotThrow(() => assertJsonLimits(nested(MAX_JSON_DEPTH), what));
    assert.throws(() => assertJsonLimits(nested(MAX_JSON_DEPTH + 1), what), /nested/);
    const keyed = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, i]));
    assert.doesNotThrow(() => assertJsonLimits(keyed(MAX_JSON_KEYS - 1), what));
    assert.doesNotThrow(() => assertJsonLimits(keyed(MAX_JSON_KEYS), what));
    assert.throws(() => assertJsonLimits(keyed(MAX_JSON_KEYS + 1), what), /keys/);
  }
  const { toZpl } = await import('../src/lib/review.js');
  const tooManyKeys = Object.fromEntries(Array.from({ length: MAX_JSON_KEYS + 1 }, (_, i) => [`k${i}`, i]));
  assert.throws(() => toZpl({ kind: 'template', filename: 'deep.json', content: JSON.stringify(nested(MAX_JSON_DEPTH + 1)) }), /nested/);
  assert.throws(() => toZpl({ kind: 'template', filename: 'keys.json', content: JSON.stringify(tooManyKeys) }), /keys/);
  assert.throws(() => toZpl({ kind: 'template', filename: 'shape.json', content: '{}', dataFile: 'shape.data.json', data: JSON.stringify(nested(MAX_JSON_DEPTH + 1)) }), /nested/);
  assert.throws(() => toZpl({ kind: 'template', filename: 'shape.json', content: '{}', dataFile: 'shape.data.json', data: JSON.stringify(tooManyKeys) }), /keys/);

  assert.doesNotThrow(() => assertZplLimits('^'.repeat(MAX_ZPL_COMMANDS - 1)));
  assert.doesNotThrow(() => assertZplLimits('^'.repeat(MAX_ZPL_COMMANDS)));
  assert.throws(() => assertZplLimits('^'.repeat(MAX_ZPL_COMMANDS + 1)), /commands/);

  assert.doesNotThrow(() => assertLabelSize([MAX_LABEL_DIMENSION_MM - 1, 1]));
  assert.doesNotThrow(() => assertLabelSize([MAX_LABEL_DIMENSION_MM, MAX_LABEL_DIMENSION_MM]));
  assert.throws(() => assertLabelSize([MAX_LABEL_DIMENSION_MM + 1, 1]), /larger/);

  assert.doesNotThrow(() => assertBarcodeCount(Array(MAX_BARCODES - 1)));
  assert.doesNotThrow(() => assertBarcodeCount(Array(MAX_BARCODES)));
  assert.throws(() => assertBarcodeCount(Array(MAX_BARCODES + 1)), /barcodes/);

  assert.doesNotThrow(() => assertFindingCount(Array(MAX_FINDINGS - 1)));
  assert.doesNotThrow(() => assertFindingCount(Array(MAX_FINDINGS)));
  assert.throws(() => assertFindingCount(Array(MAX_FINDINGS + 1)), /findings/);
});

test('attachment byte limits use Jira metadata and reject before downloading', async () => {
  const { labelFiles } = await import('../src/lib/jira.js');
  const { MAX_DATA_JSON_BYTES, MAX_LABEL_BYTES } = await import('../src/lib/limits.js');
  const jiraIssue = (key) => ({ fields: { attachment: db.issues[key].attachments.map((id) => db.attachments[id].meta) } });

  for (const delta of [-1, 0, 1]) {
    const key = `DATA-${delta + 2}`;
    issue(key, 'LIMIT');
    addAttachment(key, 'shape.json', '{}', eng);
    const data = addAttachment(key, 'shape.data.json', '{}', eng);
    data.size = MAX_DATA_JSON_BYTES + delta;
    if (delta > 0) {
      Object.defineProperty(db.attachments[data.id], 'content', { get() { throw new Error('oversized data was downloaded'); } });
    }
    const files = await labelFiles(jiraIssue(key));
    assert.equal(!!files[0].error, delta > 0);
    if (delta <= 0) assert.equal(files[0].data, '{}');
  }

  for (const delta of [-1, 0, 1]) {
    const key = `SOURCE-${delta + 2}`;
    issue(key, 'LIMIT');
    const source = addAttachment(key, 'case.zpl', '^XA^XZ', eng);
    source.size = MAX_LABEL_BYTES + delta;
    if (delta > 0) {
      Object.defineProperty(db.attachments[source.id], 'content', { get() { throw new Error('oversized label was downloaded'); } });
    }
    const files = await labelFiles(jiraIssue(key));
    assert.equal(!!files[0].error, delta > 0);
  }
});

test('the 21st current label and over-limit ZPL stay visible as invalid and lock the validator', async () => {
  const { MAX_CURRENT_LABELS, MAX_ZPL_COMMANDS } = await import('../src/lib/limits.js');
  for (const count of [MAX_CURRENT_LABELS - 1, MAX_CURRENT_LABELS, MAX_CURRENT_LABELS + 1]) {
    const key = `COUNT-${count}`;
    issue(key, 'LIMIT');
    for (let i = 0; i < count; i++) addAttachment(key, `label-${String(i).padStart(2, '0')}.zpl`, SAMPLE_V1, eng);
    const review = await call('getReview', {}, key);
    assert.equal(review.labels.length, count);
    assert.equal(review.labels.filter((l) => l.status === 'invalid').length, count > MAX_CURRENT_LABELS ? 1 : 0);
  }
  assert.equal((await validate({ issue: { key: `COUNT-${MAX_CURRENT_LABELS + 1}` } })).result, false);

  issue('LIMIT-ZPL', 'LIMIT');
  const tooMany = '^XA' + '^FX'.repeat(MAX_ZPL_COMMANDS - 1) + '^XZ'; // 5,001 command markers
  addAttachment('LIMIT-ZPL', 'commands.zpl', tooMany, eng);
  const review = await call('getReview', {}, 'LIMIT-ZPL');
  assert.equal(review.labels[0].status, 'invalid');
  assert.match(review.labels[0].error, /commands/);
  assert.equal((await validate({ issue: { key: 'LIMIT-ZPL' } })).result, false);
});

test('an extreme rendered dimension stays visible as invalid', async () => {
  issue('LIMIT-SIZE', 'LIMIT');
  addAttachment('LIMIT-SIZE', 'wide.zpl', '^XA^PW12000^LL100^FO10,10^A0N,20,20^FDWide^FS^XZ', eng);
  const review = await call('getReview', {}, 'LIMIT-SIZE');
  assert.equal(review.labels.length, 1);
  assert.equal(review.labels[0].status, 'invalid');
  assert.equal((await validate({ issue: { key: 'LIMIT-SIZE' } })).result, false);
});

test('label files come straight from the Jira API, never from outside it', async () => {
  const { labelFiles } = await import('../src/lib/jira.js');
  issue('EGR-1', 'EGR');
  addAttachment('EGR-1', 'pouch.zpl', SAMPLE_V1, eng);
  db.externalFetches.length = 0;
  const files = await labelFiles({ fields: { attachment: db.issues['EGR-1'].attachments.map((id) => db.attachments[id].meta) } });
  assert.equal(files.length, 1);
  assert.equal(files[0].error, undefined);
  assert.equal(db.externalFetches.length, 0);
  const r = await call('getReview', {}, 'EGR-1');
  assert.equal(r.labels.length, 1);
  assert.notEqual(r.labels[0].status, 'invalid');
  assert.equal(db.externalFetches.length, 0);
});

test('audit export recomputes every record hash on the server, not only the links', async () => {
  for (let i = 0; i < 5; i++) await audit('TAMP', { event: 'test', n: i, note: `n${i}` });
  const exp = (from = 1) => R.exportAudit({ payload: { from }, context: ctx('TAMP-1', 'TAMP') });
  let page = await exp();
  assert.equal(page.records.length, 5);
  assert.deepEqual([page.check.ok, page.verify.ok, page.verify.records], [true, true, 5]);
  // Change a record's content but keep its stored hash and links: a links-only check would still pass.
  const key = [...store.keys()].find((k) => k.includes('TAMP') && k.endsWith('00000003'));
  assert.ok(key, 'record 3 is stored');
  store.set(key, { ...store.get(key), note: 'edited later' });
  page = await exp();
  assert.equal(page.check.ok, false);
  assert.match(page.check.problem, /record 3 was changed/);
  assert.equal(page.verify.ok, false);
  const later = await exp(2); // later pages are checked too
  assert.match(later.check.problem, /record 3 was changed/);
});
