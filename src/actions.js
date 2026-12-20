// Rovo agent actions (also exposed as MCP tools): the AnooMark Label
// Engineer reads label reviews and checks labels; it never approves.
import { reviewIssue, analyse } from './lib/review.js';
import { engine } from './engine/index.js';
import { aiTitle } from './lib/rules.js';
import { proposeFixOnIssue } from './lib/fix.js';
import { me, myPermissions } from './lib/jira.js';
import { MAX_LABEL_BYTES } from './lib/limits.js';

function issueKeyOf(payload) {
  return String(payload?.issueKey || payload?.context?.jira?.issueKey || '').trim().toUpperCase();
}

const ALSO = ' They also need permission to transition the work item, and must be in the project\'s approver groups if any are set.';

function whoMayApprove(l) {
  return whoMayApproveBase(l) + ALSO;
}

function whoMayApproveBase(l) {
  if (l.proposedBy) {
    return `Any person with access to the work item except ${l.proposedBy.displayName}, who asked AnooMark for this fix (four-eyes rule).`;
  }
  if (l.author && l.author.accountType !== 'app') {
    return `Any person with access to the work item except ${l.author.displayName}, who attached this version (four-eyes rule).`;
  }
  return 'Any person with access to the work item. The app attached this file, so no person is excluded.';
}

const brief = (l) => ({
  label: l.name,
  file: l.file,
  status: l.status,
  attachedBy: l.author ? l.author.displayName : null,
  attachedByApp: !!(l.author && l.author.accountType === 'app'),
  proposedBy: l.proposedBy ? l.proposedBy.displayName : null,
  whoMayApprove: whoMayApprove(l),
  verdict: l.verdict,
  peopleVsScanner: l.dates,
  sizeMm: l.size_mm,
  barcodes: l.barcodes,
  errors: l.errors,
  warnings: l.warnings,
  findings: l.findings,
  approvedVersion: l.approved
    ? { version: l.approved.version, approvedBy: l.approved.approvedBy, approvedAt: l.approved.approvedAt, sample: l.approved.sample, identical: l.approved.same, changes: l.approved.changes }
    : null,
  decision: l.review ? { status: l.review.status, by: l.review.byName, at: l.review.at, note: l.review.note, override: l.review.override } : null,
  error: l.error,
});

export async function reviewLabels(payload) {
  const issueKey = issueKeyOf(payload);
  if (!issueKey) return { error: 'Give a Jira work item key, for example LAB-12.' };
  try {
    const r = await reviewIssue(issueKey, { withSvg: false });
    if (!r.labels.length) {
      return { issueKey, datePolicy: r.datePolicy, labels: [], note: 'No label files (.zpl, or a template .json with a .data.json) are attached to this work item.' };
    }
    return {
      issueKey,
      summary: r.summary,
      datePolicy: r.datePolicy,
      labels: r.labels.map(brief),
      howToDecide: 'A person reviews and approves or rejects each label in the "Label review" panel on the work item. See whoMayApprove on each label.',
    };
  } catch (e) {
    return { error: e.message };
  }
}

export async function checkZpl(payload) {
  const zpl = String(payload?.zpl || '');
  if (!zpl.includes('^XA')) return { error: 'Give the label as ZPL (it starts with ^XA).' };
  if (Buffer.byteLength(zpl, 'utf8') > MAX_LABEL_BYTES) return { error: `That label is larger than ${MAX_LABEL_BYTES / 1024} KB.` };
  try {
    const a = analyse(zpl, { withSvg: false });
    return {
      sizeMm: a.size_mm,
      dpi: a.dpi,
      barcodes: a.barcodes,
      passed: !a.findings.some((f) => f.severity === 'error'),
      findings: a.findings,
      textOnLabel: a.facts.texts,
    };
  } catch (e) {
    return { error: e.message };
  }
}

export async function decodeGs1(payload) {
  try {
    const input = String(payload?.data || '');
    if (!input.trim()) return { error: 'Give the GS1 data, for example (01)09506000134352(17)270605(10)L2715B.' };
    if (input.length > 2048) return { error: 'GS1 data is at most a few hundred characters; that input is too long.' };
    const r = engine('gs1', { input });
    return { ...r, elements: r.elements.map((e) => ({ ...e, meaning: e.title || aiTitle(e.ai) })) };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * Propose a corrected version of a blocked label and attach it to the work
 * item. It never approves: a person other than the one who asked must.
 */
export async function proposeFix(payload) {
  const issueKey = issueKeyOf(payload);
  if (!issueKey) return { error: 'Give a Jira work item key, for example LAB-12.' };
  try {
    const user = await me();
    if (!user) return { error: 'I could not tell who is asking, so I did not propose a fix.' };
    if (!(await myPermissions({ issueKey }, ['CREATE_ATTACHMENTS'])).has('CREATE_ATTACHMENTS')) {
      return { error: `You need permission to add attachments to ${issueKey} to ask for a fix.` };
    }
    const r = await proposeFixOnIssue(issueKey, String(payload?.label || '').trim() || null, user);
    return {
      ...r,
      whoMayApprove: `Any person with access to ${issueKey} except ${user.displayName}, who asked for this fix (four-eyes rule).`,
      next: 'Open the "Label review" panel to see the new version and its check; a second person approves or rejects it there.',
    };
  } catch (e) {
    return { error: e.message };
  }
}
