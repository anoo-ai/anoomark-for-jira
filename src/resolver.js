// Backend for the Label review panel and the Label registry page.
import Resolver from '@forge/resolver';
import { reviewIssue, analyse } from './lib/review.js';
import { attach, comment, me, myPermissions, groupsOf } from './lib/jira.js';
import { audit, auditPage, auditRange, checkRecords, claimDecision, decisionId, getApproved, getPolicy, getPreview, getProposal, lastVerification, listApprovedPage, saveVerification, savePreview, setApproved, setPolicy, setReview, updateDecision, verifyAudit } from './lib/store.js';
import { proposeFixOnIssue } from './lib/fix.js';
import { SAMPLE_NAME, SAMPLE_V1, SAMPLE_V2, SAMPLE_V3 } from './lib/samples.js';

const resolver = new Resolver();

function issueKeyOf(payload, context) {
  const key = context?.extension?.issue?.key || payload?.issueKey;
  if (!key) throw new Error('Open this from a Jira work item.');
  return key;
}

function projectKeyOf(payload, context) {
  const key = context?.extension?.project?.key;
  if (!key) throw new Error('Open this from a Jira project.');
  return key;
}

const MAX_NOTE = 1000;

/** The signed-in person, or an error: approvals never run as "unknown". */
async function who() {
  const user = await me();
  if (!user || !user.accountId) throw new Error('AnooMark could not confirm who you are, so nothing was changed. Reload and try again.');
  return user;
}

/** Throw unless the user has every one of these Jira permissions. */
async function need(where, keys, what) {
  const have = await myPermissions(where, keys);
  const missing = keys.filter((x) => !have.has(x));
  if (missing.length) {
    throw new Error(`You need the Jira permission${missing.length > 1 ? 's' : ''} ${missing.map((m) => m.toLowerCase().replace(/_/g, ' ')).join(' and ')} to ${what}.`);
  }
}

/** Project admins and Jira admins may change the project's label policy. */
async function isAdmin(projectKey) {
  const have = await myPermissions({ projectKey }, ['ADMINISTER_PROJECTS', 'ADMINISTER']);
  return have.has('ADMINISTER_PROJECTS') || have.has('ADMINISTER');
}

/** Can this person approve or reject labels in this project? */
async function mayDecide(issueKey, projectKey, user) {
  await need({ issueKey }, ['TRANSITION_ISSUES'], 'approve or reject labels on this work item');
  const policy = await getPolicy(projectKey);
  if (policy.approverGroups && policy.approverGroups.length) {
    const groups = await groupsOf(user.accountId);
    if (!policy.approverGroups.some((g) => groups.includes(g))) {
      throw new Error(`Only members of ${policy.approverGroups.join(' or ')} may approve or reject labels in ${projectKey}.`);
    }
  }
}

resolver.define('getReview', async ({ payload, context }) => {
  const issueKey = issueKeyOf(payload, context);
  const result = await reviewIssue(issueKey);
  const user = await me();
  const recent = await auditPage(result.projectKey, { limit: 200 });
  const log = recent.records.filter((r) => r.issueKey === issueKey).slice(0, 30).reverse();
  let canDecide = true;
  let cannotDecide = null;
  try {
    if (!user) throw new Error('AnooMark could not confirm who you are.');
    await mayDecide(issueKey, result.projectKey, user);
  } catch (e) {
    canDecide = false;
    cannotDecide = e.message;
  }
  return { ...result, me: user, accountId: context.accountId, audit: log.reverse(), canDecide, cannotDecide };
});

async function decide({ payload, context }, decision) {
  const issueKey = issueKeyOf(payload, context);
  const { name, sha } = payload;
  const note = String(payload.note || '').trim();
  if (note.length > MAX_NOTE) throw new Error(`Keep the note under ${MAX_NOTE} characters.`);
  const user = await who();
  const result = await reviewIssue(issueKey);
  const label = result.labels.find((l) => l.name === name);
  if (!label) throw new Error(`No label called ${name} on ${issueKey}.`);
  if (label.sha !== sha) throw new Error('This label changed while you were looking at it. Reload to see the new version.');
  const did = decisionId(issueKey, name, label.sha, decision, user.accountId);
  const claim = await claimDecision(did, { issueKey, name, sha: label.sha, decision, by: user.accountId });
  let prior = claim.record;
  if (prior && prior.stage === 'done') return { ...prior.result, repeated: true };
  if (prior && Date.now() - Date.parse(prior.startedAt) < 60 * 1000 && !prior.failed) {
    throw new Error('This decision is already being saved. Reload in a moment.');
  }
  try {
    return await decideClaimed({ issueKey, name, note, user, result, label, decision, payload, did, prior });
  } catch (e) {
    await updateDecision(did, { failed: true, error: e.message, startedAt: new Date(0).toISOString() });
    throw e;
  }
}

async function decideClaimed({ issueKey, name, note, user, result, label, decision, payload, did, prior }) {
  if (label.status === 'approved' || label.status === 'rejected') {
    throw new Error(`This version is already ${label.status}. Reload to see the decision.`);
  }
  await mayDecide(issueKey, result.projectKey, user);
  if (!label.author || !label.author.accountId) {
    throw new Error('Jira does not say who attached this version, so the four-eyes rule cannot be checked. Attach it again.');
  }
  if (label.author.accountId === user.accountId) {
    throw new Error('You attached this version, so someone else has to review it (four-eyes rule).');
  }
  const proposal = await getProposal(issueKey, label.sha);
  if (decision === 'approved' && proposal && proposal.by === user.accountId) {
    throw new Error('You asked AnooMark for this fix, so someone else has to approve it (four-eyes rule).');
  }
  if (decision === 'approved' && label.errors > 0 && (!payload.override || note.length < 10)) {
    throw new Error(`This label has ${label.errors} error(s). To approve it anyway, tick "Approve despite errors" and write at least 10 characters saying why.`);
  }
  if (decision === 'rejected' && note.length < 3) throw new Error('Say why you are rejecting it, so the author can fix it.');
  const at = new Date().toISOString();
  const override = decision === 'approved' && label.errors > 0;

  // Order matters: registry, then audit, then the review record. The label
  // only counts as approved when all three exist, so a failure part-way
  // leaves it unapproved and the workflow stays locked.
  let version = prior && prior.version ? prior.version : null;
  if (decision === 'approved' && !version) {
    const rec = await setApproved(result.projectKey, {
      decisionId: did,
      facts: label.facts || null,
      name,
      sha: label.sha,
      zpl: label.zpl,
      file: label.file,
      attachmentId: label.attachmentId || null,
      issueKey,
      authorName: label.author.displayName,
      authorId: label.author.accountId,
      approvedBy: user.accountId,
      approvedByName: user.displayName,
      approvedAt: at,
      note,
      override,
      errors: label.errors,
      warnings: label.warnings,
    });
    version = rec.version;
    await updateDecision(did, { stage: 'registry', version });
    try { await savePreview(label.sha, label.svg); } catch { /* the registry renders it on demand */ }
  }
  const entry = prior && prior.auditSeq ? { seq: prior.auditSeq } : await audit(result.projectKey, {
    event: decision === 'approved' ? 'label_approved' : 'label_rejected',
    issueKey,
    label: name,
    version,
    sha: label.sha,
    by: user.displayName,
    byId: user.accountId,
    errors: label.errors,
    warnings: label.warnings,
    override,
    note,
    decisionId: did,
  });
  await updateDecision(did, { stage: 'audit', version, auditSeq: entry.seq });
  await setReview(issueKey, name, {
    status: decision,
    sha: label.sha,
    by: user.accountId,
    byName: user.displayName,
    at,
    note,
    override,
    errors: label.errors,
    warnings: label.warnings,
    file: label.file,
    version,
    audit: entry.seq,
  });
  const verb = decision === 'approved' ? `approved as version ${version}` : 'rejected';
  const commented = await comment(issueKey, [
    `AnooMark: label "${name}" (${label.file}) ${verb} by ${user.displayName}.`,
    `Check: ${label.errors} error(s), ${label.warnings} warning(s)${override ? ', approved despite errors' : ''}. SHA-256 ${label.sha.slice(0, 16)}…, audit record #${entry.seq}.`,
    ...(note ? [`Note: ${note}`] : []),
  ]);
  const out = {
    ok: true,
    version,
    audit: entry.seq,
    warning: commented ? null : 'The decision is saved and audited, but Jira did not accept the comment on the work item.',
  };
  await updateDecision(did, { stage: 'done', failed: false, result: out });
  return out;
}

resolver.define('approve', (req) => decide(req, 'approved'));
resolver.define('reject', (req) => decide(req, 'rejected'));

resolver.define('proposeFix', async ({ payload, context }) => {
  const issueKey = issueKeyOf(payload, context);
  await need({ issueKey }, ['CREATE_ATTACHMENTS'], 'ask AnooMark for a fix');
  const user = await who();
  return proposeFixOnIssue(issueKey, payload?.name, user);
});

resolver.define('addSample', async ({ payload, context }) => {
  const issueKey = issueKeyOf(payload, context);
  await need({ issueKey }, ['CREATE_ATTACHMENTS'], 'add sample labels');
  const result = await reviewIssue(issueKey, { withSvg: false });
  const user = await who();
  if (!(await getApproved(result.projectKey, SAMPLE_NAME))) {
    const a = analyse(SAMPLE_V1, { withSvg: false });
    await setApproved(result.projectKey, {
      name: SAMPLE_NAME,
      sha: a.sha,
      zpl: SAMPLE_V1,
      file: 'formula-case.zpl',
      issueKey: null,
      sample: true,
      authorName: 'Sample data',
      approvedBy: null,
      approvedByName: 'Sample data (QA lead)',
      approvedAt: new Date().toISOString(),
      note: 'Sample approved version, added by AnooMark so the change has something to compare with.',
      errors: a.findings.filter((f) => f.severity === 'error').length,
      warnings: a.findings.filter((f) => f.severity !== 'error').length,
    });
    await audit(result.projectKey, { event: 'sample_approved_version_added', issueKey, label: SAMPLE_NAME, version: 1, sha: a.sha, by: user.displayName, byId: user.accountId });
  }
  const fix = payload?.which === 'fix';
  await attach(issueKey, fix ? 'formula-case-v3.zpl' : 'formula-case-v2.zpl', fix ? SAMPLE_V3 : SAMPLE_V2);
  await audit(result.projectKey, { event: fix ? 'sample_fix_attached' : 'sample_change_attached', issueKey, label: SAMPLE_NAME, by: user.displayName, byId: user.accountId });
  return { ok: true };
});

async function previewOf(projectKey, r) {
  const saved = await getPreview(r.sha);
  if (saved) return saved;
  try {
    const svg = analyse(r.zpl).svg;
    await savePreview(r.sha, svg);
    return svg;
  } catch {
    return null; // shown without preview
  }
}

resolver.define('getRegistry', async ({ payload, context }) => {
  const projectKey = projectKeyOf(payload, context);
  const page = await listApprovedPage(projectKey, { cursor: payload?.cursor || null, limit: 12 });
  const labels = [];
  for (const r of page.labels) {
    const { zpl, facts, ...rest } = r;
    labels.push({ ...rest, svg: await previewOf(projectKey, r) });
  }
  const policy = await getPolicy(projectKey);
  let canAdmin = false;
  try { canAdmin = await isAdmin(projectKey); } catch { /* read-only */ }
  const log = await auditPage(projectKey, { limit: 50 });
  return {
    projectKey,
    labels,
    cursor: page.cursor,
    audit: log.records,
    auditBefore: log.before,
    auditTotal: log.total,
    verify: await lastVerification(projectKey),
    policy,
    canAdmin,
  };
});

resolver.define('getAuditPage', async ({ payload, context }) => {
  const projectKey = projectKeyOf(payload, context);
  return auditPage(projectKey, { before: Number(payload?.before) || null, limit: 50 });
});

resolver.define('exportAudit', async ({ payload, context }) => {
  const projectKey = projectKeyOf(payload, context);
  const from = Math.max(1, Number(payload?.from) || 1);
  const page = await auditRange(projectKey, { from, limit: 200 });
  // Every record's hash is recomputed here, on the server, from canonical JSON.
  const check = checkRecords(page.records, from === 1 ? '0'.repeat(64) : null);
  if (from !== 1) return { ...page, check };
  // The first page also carries a full check of the whole chain, as "Check the audit chain" runs it.
  const verify = await verifyAudit(projectKey);
  await saveVerification(projectKey, verify);
  return { ...page, check, verify: { ...verify, at: new Date().toISOString() } };
});

resolver.define('setPolicy', async ({ payload, context }) => {
  const projectKey = projectKeyOf(payload, context);
  if (!(await isAdmin(projectKey))) {
    throw new Error('You need the Jira permission administer projects (or Jira admin) to change the project label policy.');
  }
  const user = await who();
  const before = await getPolicy(projectKey);
  const groups = payload?.approverGroups === undefined
    ? before.approverGroups
    : [...new Set((payload.approverGroups || []).map((g) => String(g).trim()).filter(Boolean))].slice(0, 10);
  if (groups.some((g) => g.length > 255)) throw new Error('A group name is too long.');
  const datePolicy = payload?.datePolicy === undefined ? before.datePolicy : String(payload.datePolicy);
  if (!['global', 'us', 'dayfirst'].includes(datePolicy)) throw new Error('Choose global, US (MM/DD), or day-first (DD/MM) date policy.');
  const after = { approverGroups: groups, datePolicy };
  await setPolicy(projectKey, { ...after, setBy: user.displayName, setById: user.accountId, at: new Date().toISOString() });
  await audit(projectKey, {
    event: 'approver_policy_changed',
    by: user.displayName,
    byId: user.accountId,
    before: { approverGroups: before.approverGroups, datePolicy: before.datePolicy },
    after,
  });
  return { ok: true, ...after };
});

resolver.define('verifyAudit', async ({ payload, context }) => {
  const projectKey = projectKeyOf(payload, context);
  const result = await verifyAudit(projectKey);
  await saveVerification(projectKey, result);
  return { ...result, at: new Date().toISOString() };
});

export const handler = resolver.getDefinitions();
