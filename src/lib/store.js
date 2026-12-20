// Approved label versions, review decisions and a tamper-evident audit log,
// all in Forge storage: nothing is stored outside Atlassian.
import { kvs, WhereConditions } from '@forge/kvs';
import { createHash } from 'node:crypto';

export const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// Key parts: plain names stay readable; any other name is encoded
// reversibly (base64url after "~"), so two names never share a key.
const part = (p) => {
  const s = String(p);
  return /^[A-Za-z0-9_.\-]+$/.test(s) ? s : `~${Buffer.from(s, 'utf8').toString('base64url')}`;
};
const k = (...parts) => parts.map(part).join(':');

// Write a key only if it does not exist yet. Returns false when it already
// exists, so callers can take the next free slot (append-only, no lost
// updates when two people act at the same moment).
async function create(key, value) {
  try {
    await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    return true;
  } catch (e) {
    if ((await kvs.get(key)) !== undefined) return false;
    throw e;
  }
}

// The immutable version records are the truth; the "current" pointer is a
// shortcut that two simultaneous approvals could leave behind. Reading walks
// forward from the pointer, so the newest version always wins.
async function newest(projectKey, name, pointer) {
  let cur = pointer || null;
  let v = cur ? cur.version + 1 : 1;
  for (let i = 0; i < 1000; i++) {
    const next = await kvs.get(k('approved', projectKey, name, `v${v}`));
    if (!next) break;
    cur = next;
    v += 1;
  }
  return cur;
}

/** The approved version of a label in a project, or null. */
export async function getApproved(projectKey, name) {
  const pointer = (await kvs.get(k('approved', projectKey, name))) || null;
  return newest(projectKey, name, pointer);
}

/** A specific approved version of a label. */
export async function getApprovedVersion(projectKey, name, version) {
  return (await kvs.get(k('approved', projectKey, name, `v${version}`))) || null;
}

/** One page of current approved labels: {labels, cursor}. */
export async function listApprovedPage(projectKey, { cursor, limit = 20 } = {}) {
  const out = [];
  let next = cursor || undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(k('approved', projectKey) + ':')).limit(50);
    if (next) q = q.cursor(next);
    const page = await q.getMany();
    for (const r of page.results) {
      if (/:v\d+$/.test(r.key)) continue;
      out.push(await newest(projectKey, r.value.name, r.value));
    }
    next = page.nextCursor;
  } while (next && out.length < limit);
  return { labels: out, cursor: next || null };
}

export async function listApproved(projectKey) {
  const out = [];
  let cursor = null;
  do {
    const page = await listApprovedPage(projectKey, { cursor, limit: 100 });
    out.push(...page.labels);
    cursor = page.cursor;
  } while (cursor);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Store a newly approved version; the previous one is kept as history. */
export async function setApproved(projectKey, record) {
  const prev = await getApproved(projectKey, record.name);
  if (prev && prev.sha === record.sha && record.decisionId && prev.decisionId === record.decisionId) return prev;
  let version = prev ? prev.version + 1 : 1;
  let value;
  for (let tries = 0; ; tries++) {
    if (tries > 20) throw new Error('Too many approvals at once. Try again.');
    value = { ...record, version, supersedes: version > 1 ? version - 1 : null };
    if (await create(k('approved', projectKey, record.name, `v${version}`), value)) break;
    version += 1; // someone else took this version number first
  }
  const pointer = await kvs.get(k('approved', projectKey, record.name));
  if (!pointer || pointer.version < version) await kvs.set(k('approved', projectKey, record.name), value);
  return value;
}

export async function getReview(issueKey, name) {
  return (await kvs.get(k('review', issueKey, name))) || null;
}

export async function setReview(issueKey, name, review) {
  await kvs.set(k('review', issueKey, name), review);
}

// Audit log: one hash-chained record per event, per project, as in the
// AnooMark agent's audit.jsonl. Each record holds the hash of the one before,
// so editing or removing a record breaks the chain.

const pad = (n) => String(n).padStart(8, '0');

// Canonical JSON (keys sorted, at every level): storage does not keep key
// order, so the hash must not depend on it.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function recordHash(r) {
  const { hash, ...rest } = r;
  return sha256(canonical(rest));
}

export const AUDIT_SCHEMA = 2;

export async function audit(projectKey, event) {
  const headKey = k('loghead', projectKey);
  const head = (await kvs.get(headKey)) || { seq: 0, hash: '0'.repeat(64) };
  let seq = head.seq + 1;
  let prev = head.hash;
  // The head can lag behind when two events are written at once: walk to the
  // first free sequence number, chaining from the record before it.
  for (let tries = 0; ; tries++) {
    if (tries > 50) throw new Error('The audit log is busy. Try again.');
    const r = { seq, at: new Date().toISOString(), prev, schema: AUDIT_SCHEMA, ...event };
    r.hash = recordHash(r);
    if (await create(k('log', projectKey, pad(seq)), r)) {
      const now = await kvs.get(headKey);
      if (!now || now.seq < seq) await kvs.set(headKey, { seq, hash: r.hash });
      return r;
    }
    const taken = await kvs.get(k('log', projectKey, pad(seq)));
    prev = taken.hash;
    seq += 1;
  }
}

export async function auditLog(projectKey, { issueKey, limit = 500 } = {}) {
  const out = [];
  let cursor;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(k('log', projectKey) + ':')).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    out.push(...page.results.map((x) => x.value));
    cursor = page.nextCursor;
  } while (cursor);
  out.sort((a, b) => a.seq - b.seq);
  const filtered = issueKey ? out.filter((r) => r.issueKey === issueKey) : out;
  return filtered.slice(-limit);
}

/**
 * Check a run of consecutive records: recompute each record's SHA-256 from
 * its canonical JSON and check it follows the one before. For exports.
 */
export function checkRecords(records, prev = null) {
  for (const r of records) {
    if (recordHash(r) !== r.hash) return { ok: false, problem: `record ${r.seq} was changed after it was written` };
    if (prev !== null && r.prev !== prev) return { ok: false, problem: `record ${r.seq} does not follow record ${r.seq - 1}` };
    prev = r.hash;
  }
  return { ok: true, checked: records.length };
}

/** Check every link of a project's audit chain. */
export async function verifyAudit(projectKey) {
  const all = await auditLog(projectKey, { limit: 100000 });
  const head = await kvs.get(k('loghead', projectKey));
  let prev = '0'.repeat(64);
  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (r.seq !== i + 1) return { ok: false, records: all.length, problem: `record ${i + 1} is missing` };
    if (r.prev !== prev) return { ok: false, records: all.length, problem: `record ${r.seq} does not follow record ${r.seq - 1}` };
    if (recordHash(r) !== r.hash) return { ok: false, records: all.length, problem: `record ${r.seq} was changed after it was written` };
    prev = r.hash;
  }
  // The head is only ever ahead of the records if records were removed (it may lag briefly while events are written).
  if (head && head.seq > all.length) return { ok: false, records: all.length, problem: `records after ${all.length} were removed` };
  return { ok: true, records: all.length, head: prev };
}

// Who asked the app for a proposed fix: the app attaches the file, so the
// person who asked counts as its author for the four-eyes rule.
export async function getProposal(issueKey, sha) {
  return (await kvs.get(k('proposal', issueKey, sha.slice(0, 32)))) || null;
}

export async function setProposal(issueKey, sha, proposal) {
  await kvs.set(k('proposal', issueKey, sha.slice(0, 32)), proposal);
}

// Project policy: who may approve and how numeric printed dates are read.
const DATE_POLICIES = new Set(['global', 'us', 'dayfirst']);

export async function getPolicy(projectKey) {
  const stored = (await kvs.get(k('policy', projectKey))) || {};
  return {
    ...stored,
    approverGroups: Array.isArray(stored.approverGroups) ? stored.approverGroups : [],
    datePolicy: DATE_POLICIES.has(stored.datePolicy) ? stored.datePolicy : 'global',
  };
}

export async function setPolicy(projectKey, policy) {
  await kvs.set(k('policy', projectKey), {
    ...policy,
    approverGroups: Array.isArray(policy.approverGroups) ? policy.approverGroups : [],
    datePolicy: DATE_POLICIES.has(policy.datePolicy) ? policy.datePolicy : 'global',
  });
}

// Decisions are idempotent: the same person deciding the same version of a
// label twice (a double click, a retry after a timeout) gets the first
// result back instead of a second approved version or audit record.
export function decisionId(issueKey, name, sha, decision, accountId) {
  return sha256([issueKey, name, sha, decision, accountId].join('\u0000')).slice(0, 40);
}

/** Claim a decision. Returns {claimed: true} or the existing record. */
export async function claimDecision(id, record) {
  const key = k('decision', id);
  if (await create(key, { ...record, stage: 'started', startedAt: new Date().toISOString() })) return { claimed: true, record: null };
  return { claimed: false, record: await kvs.get(key) };
}

export async function updateDecision(id, patch) {
  const key = k('decision', id);
  const cur = (await kvs.get(key)) || {};
  await kvs.set(key, { ...cur, ...patch });
}

// Previews of approved versions, saved at approval time so the registry
// never has to run the engine to show them.
export async function savePreview(sha, svg) {
  if (svg && Buffer.byteLength(svg, 'utf8') < 200 * 1024) await kvs.set(k('preview', sha.slice(0, 40)), svg);
}

export async function getPreview(sha) {
  return (await kvs.get(k('preview', sha.slice(0, 40)))) || null;
}

/** Newest audit records first, one page at a time, without loading the log. */
export async function auditPage(projectKey, { before, limit = 50 } = {}) {
  let top = before ? before - 1 : null;
  if (top === null) {
    const head = (await kvs.get(k('loghead', projectKey))) || { seq: 0 };
    top = head.seq;
    while (await kvs.get(k('log', projectKey, pad(top + 1)))) top += 1; // head can lag
  }
  const seqs = [];
  for (let n = top; n >= 1 && seqs.length < limit; n--) seqs.push(n);
  const records = (await Promise.all(seqs.map((n) => kvs.get(k('log', projectKey, pad(n)))))).filter(Boolean);
  const last = seqs.length ? seqs[seqs.length - 1] : 1;
  return { records, before: last > 1 ? last : null, total: top };
}

/** Oldest first, from a sequence number: for exports. */
export async function auditRange(projectKey, { from = 1, limit = 200 } = {}) {
  const seqs = Array.from({ length: limit }, (_, i) => from + i);
  const got = await Promise.all(seqs.map((n) => kvs.get(k('log', projectKey, pad(n)))));
  const records = [];
  for (const r of got) { if (!r) break; records.push(r); }
  return { records, next: records.length === limit ? from + limit : null };
}

/** The result of the last full verification, kept so pages load fast. */
export async function saveVerification(projectKey, result) {
  await kvs.set(k('verified', projectKey), { ...result, at: new Date().toISOString() });
}

export async function lastVerification(projectKey) {
  return (await kvs.get(k('verified', projectKey))) || null;
}

export { recordHash as auditRecordHash, canonical as canonicalJson };
