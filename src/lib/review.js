// A label review: the AnooMark engine's preview and preflight check, the
// date rules, and what changed against the approved version.
import { engine } from '../engine/index.js';
import { dateFindings, compare } from './rules.js';
import { getIssue, labelFiles } from './jira.js';
import { getApproved, getPolicy, getPreview, getProposal, getReview, sha256 } from './store.js';
import { MAX_LABEL_BYTES, assertBarcodeCount, assertFindingCount, assertJsonLimits, assertLabelSize, assertZplLimits } from './limits.js';
import { placeFindings, annotateSvg, peopleVsScanner, verdict } from './explain.js';

const DPI = 203;

/** Parse JSON once for its shape limits before giving it to the engine. */
function boundedJson(text, file) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON`); }
  assertJsonLimits(value, file);
  return value;
}

/** Compile a file to ZPL: ZPL as is, or a template with its data. */
export function toZpl(file) {
  if (file.kind === 'zpl') return file.content;
  boundedJson(file.content, file.filename);
  const data = file.data ? boundedJson(file.data, file.dataFile) : {};
  return engine('compile', { template: file.content, data, dpi: DPI }).zpl;
}

// Results by SHA, kept while the Forge function stays warm: the same label
// is never run through the engine twice in a row.
const CACHE_MAX = 24;
const cache = new Map();
export const engineStats = { runs: 0, hits: 0 };

/** Preview and check one label's ZPL. */
export function analyse(zpl, { withSvg = true, datePolicy = 'global' } = {}) {
  assertZplLimits(zpl);
  const sha = sha256(zpl);
  const key = `${sha}:${datePolicy}`;
  const hit = cache.get(key);
  if (hit) {
    engineStats.hits += 1;
    cache.delete(key);
    cache.set(key, hit); // most recently used last
    const copy = structuredClone(hit);
    if (!withSvg) delete copy.svg;
    return copy;
  }
  engineStats.runs += 1;
  const a = analyseUncached(zpl, datePolicy);
  cache.set(key, a);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  const copy = structuredClone(a);
  if (!withSvg) delete copy.svg;
  return copy;
}

function analyseUncached(zpl, datePolicy) {
  const withSvg = true;
  const p = engine('preview', { zpl, dpi: DPI });
  assertLabelSize(p.size_mm);
  const c = engine('check', { zpl, dpi: DPI });
  assertBarcodeCount(c.symbols);
  const facts = { texts: p.texts, symbols: c.symbols, size_mm: p.size_mm };
  const findings = [
    ...c.findings.map((f) => ({ severity: f.severity, code: f.code, message: f.message, source: 'AnooMark check' })),
    ...dateFindings(facts, datePolicy).map((f) => ({ ...f, source: 'Date rule' })),
  ];
  assertFindingCount(findings);
  return {
    sha: sha256(zpl),
    size_mm: p.size_mm,
    dpi: DPI,
    barcodes: c.symbols.map((s) => ({
      symbology: s.symbology,
      gs1: typeof s.gs1 === 'string' ? s.gs1 : null,
      data: s.expected || null,
      readBack: s.read !== undefined && s.read === s.expected,
      xDimensionMm: s.x_dimension_mm,
    })),
    previewWarnings: p.warnings,
    checkFindings: c.findings,
    facts,
    findings,
    svg: withSvg ? p.svg : undefined,
    zpl,
  };
}

// An approval counts only once the approved version is in the registry
// (written before the review record), so a half-finished approval never
// unlocks the workflow.
function statusOf(errors, review, sha, approved) {
  if (review && review.sha === sha) {
    if (review.status === 'rejected') return 'rejected';
    if (review.status === 'approved' && approved && approved.sha === sha) return 'approved';
  }
  return errors ? 'blocked' : 'ready';
}

/** Review every label file on a work item. */
export async function reviewIssue(issueKey, { mode = 'user', withSvg = true } = {}) {
  const issue = await getIssue(issueKey, mode);
  const projectKey = issue.fields.project.key;
  const policy = await getPolicy(projectKey);
  const datePolicy = policy.datePolicy;
  const files = await labelFiles(issue, mode);
  const labels = [];
  for (const file of files) {
    let a;
    if (file.error) {
      labels.push({ name: file.name, file: file.filename, author: file.author, created: file.created, status: 'invalid', error: file.error, findings: [] });
      continue;
    }
    try {
      const zpl = toZpl(file);
      if (Buffer.byteLength(zpl, 'utf8') > MAX_LABEL_BYTES) throw new Error(`The compiled label is larger than ${MAX_LABEL_BYTES / 1024} KB.`);
      a = analyse(zpl, { withSvg, datePolicy });
    } catch (e) {
      labels.push({ name: file.name, file: file.filename, author: file.author, created: file.created, status: 'invalid', error: e.message, findings: [] });
      continue;
    }
    const approved = await getApproved(projectKey, file.name);
    let approvedView = null;
    if (approved) {
      let b;
      try {
        // Facts saved at approval time spare an engine run; older records
        // (and the preview) still go through the engine.
        if (approved.facts && !withSvg) b = { facts: approved.facts };
        else if (approved.facts) b = { facts: approved.facts, svg: (await getPreview(approved.sha)) || analyse(approved.zpl, { datePolicy }).svg };
        else b = analyse(approved.zpl, { withSvg, datePolicy });
      } catch (e) {
        labels.push({ name: file.name, file: file.filename, author: file.author, created: file.created, status: 'invalid', error: `The approved version ${approved.version} of ${file.name} could not be read (${e.message}). Ask an admin to check the label registry.`, findings: [] });
        continue;
      }
      const diff = compare(b.facts, a.facts);
      try {
        a.findings.push(...diff.findings.map((f) => ({ ...f, source: 'Change rule' })));
        assertFindingCount(a.findings);
      } catch (e) {
        labels.push({ name: file.name, file: file.filename, author: file.author, created: file.created, status: 'invalid', error: e.message, findings: [] });
        continue;
      }
      approvedView = {
        version: approved.version,
        sha: approved.sha,
        approvedBy: approved.approvedByName,
        approvedAt: approved.approvedAt,
        issueKey: approved.issueKey,
        sample: !!approved.sample,
        svg: b.svg,
        same: approved.sha === a.sha,
        changes: diff.changes,
      };
    }
    const errors = a.findings.filter((f) => f.severity === 'error').length;
    const warnings = a.findings.filter((f) => f.severity !== 'error').length;
    const review = await getReview(issueKey, file.name);
    const findings = a.findings.sort((x, y) => (x.severity === y.severity ? 0 : x.severity === 'error' ? -1 : 1));
    const markers = withSvg ? placeFindings(findings, a.svg, a.checkFindings) : (findings.forEach((f, i) => { f.n = i + 1; }), []);
    const status = statusOf(errors, review, a.sha, approved);
    const proposal = await getProposal(issueKey, a.sha);
    labels.push({
      name: file.name,
      file: file.filename,
      attachmentId: file.attachmentId,
      author: file.author,
      created: file.created,
      olderVersions: file.olderVersions,
      proposedBy: proposal ? { accountId: proposal.by, displayName: proposal.byName, at: proposal.at } : null,
      kind: file.kind,
      sha: a.sha,
      size_mm: a.size_mm,
      dpi: a.dpi,
      barcodes: a.barcodes,
      facts: a.facts,
      findings,
      verdict: verdict(status, findings),
      dates: peopleVsScanner(a.facts, datePolicy),
      errors,
      warnings,
      svg: a.svg,
      annotatedSvg: withSvg ? annotateSvg(a.svg, markers) : undefined,
      zpl: withSvg ? a.zpl : undefined,
      approved: approvedView,
      review: review && review.sha === a.sha ? review : null,
      staleReview: review && review.sha !== a.sha ? review : null,
      status,
    });
  }
  return { issueKey, projectKey, summary: issue.fields.summary, datePolicy, labels };
}
