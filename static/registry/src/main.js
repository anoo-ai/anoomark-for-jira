import { invoke, view } from '@forge/bridge';
import { h, svgImg, when, auditLine } from '../../shared/dom.js';

const app = document.getElementById('app');

function policyCard(data) {
  const groups = (data.policy && data.policy.approverGroups) || [];
  const datePolicy = (data.policy && data.policy.datePolicy) || 'global';
  const now = groups.length
    ? `Only members of ${groups.join(' or ')} who can transition the work item may approve or reject labels.`
    : 'Anyone who can transition the work item may approve or reject labels, except the person who attached the version.';
  const dateText = datePolicy === 'us'
    ? 'All-number dates are read as MM/DD for this US-only project.'
    : datePolicy === 'dayfirst'
      ? 'All-number dates are read as DD/MM for this day-first project.'
      : 'Global-safe: an all-number date that has two regional meanings is blocked.';
  if (!data.canAdmin) {
    return h('div', { class: 'card' }, h('h3', null, 'Who may approve'), h('p', { class: 'small' }, now), h('p', { class: 'small' }, dateText));
  }
  const input = h('input', { id: 'approver-groups', type: 'text', value: groups.join(', '), placeholder: 'For example: qa-approvers, regulatory', 'aria-describedby': 'approver-groups-help' });
  const dates = h('select', { id: 'date-policy', 'aria-describedby': 'date-policy-help' },
    h('option', { value: 'global', selected: datePolicy === 'global' }, 'Global-safe (block ambiguous numeric dates)'),
    h('option', { value: 'us', selected: datePolicy === 'us' }, 'US only (MM/DD)'),
    h('option', { value: 'dayfirst', selected: datePolicy === 'dayfirst' }, 'Day-first (DD/MM)'));
  const status = h('div', { role: 'status', class: 'small' });
  return h('div', { class: 'card' },
    h('h3', null, 'Who may approve'),
    h('p', { class: 'small' }, now),
    h('label', { for: 'approver-groups', class: 'small strong' }, 'Approver groups (Jira group names, comma separated)'),
    h('div', { id: 'approver-groups-help', class: 'small muted' }, 'Leave empty to allow anyone with permission to transition.'),
    input,
    h('label', { for: 'date-policy', class: 'small strong' }, 'How this project reads all-number dates'),
    h('div', { id: 'date-policy-help', class: 'small muted' }, 'A printed date that differs from its named GS1 barcode date is always an error. Use a regional policy only when labels stay in that market.'),
    dates,
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: async (e) => {
        e.target.disabled = true;
        status.textContent = 'Saving…';
        try {
          await invoke('setPolicy', { approverGroups: input.value.split(','), datePolicy: dates.value });
          load();
        } catch (err) {
          status.textContent = err.message || String(err);
          e.target.disabled = false;
        }
      } }, 'Save policy')),
    h('div', { class: 'small muted' }, 'Changes are written to the audit log.'),
    status);
}

// Page state: the registry and the audit log load a page at a time.
let data = null;
let pages = [null]; // label page cursors, so Previous works
let pageIndex = 0;
let auditRows = [];
let auditBefore = null;

function verifyBanner() {
  const v = data.verify;
  const status = h('div', { role: 'status', class: 'small' });
  const btn = h('button', { class: 'link', onclick: async () => {
    btn.disabled = true;
    status.textContent = 'Checking the audit log…';
    try {
      data.verify = await invoke('verifyAudit');
      render();
    } catch (e) {
      status.textContent = e.message || String(e);
      btn.disabled = false;
    }
  } }, v ? 'Check again' : 'Check audit log');
  if (!v) return h('div', { class: 'banner info' }, 'The audit log is tamper-evident. Each record stores the hash of the one before it. ', btn, status);
  return v.ok
    ? h('div', { class: 'banner success', role: 'status' }, `Audit log intact. ${v.records} record(s) checked ${when(v.at)}. `, btn, status)
    : h('div', { class: 'banner error', role: 'alert' }, `Audit log broken: ${v.problem}. `, btn, status);
}

// Evidence export: the whole chain, fetched page by page; the server recomputes
// every record hash, the browser checks the links. CSV for auditors, JSON to re-check.
const CSV_COLS = ['seq', 'at', 'event', 'issueKey', 'label', 'version', 'sha', 'by', 'byId', 'override', 'note', 'prev', 'hash'];
const csvCell = (v) => {
  const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function exportCard() {
  const status = h('div', { role: 'status', class: 'small' });
  const out = h('div');
  const run = async (format, btn) => {
    btn.disabled = true;
    out.replaceChildren();
    try {
      const records = [];
      let from = 1;
      let verify = null;
      let broken = null;
      while (from) {
        status.textContent = `Fetching and checking audit records from #${from}…`;
        const page = await invoke('exportAudit', { from });
        if (page.verify) verify = page.verify;
        if (!broken && page.check && !page.check.ok) broken = page.check.problem;
        records.push(...page.records);
        from = page.next;
      }
      let prev = '0'.repeat(64);
      for (const r of records) {
        if (!broken && r.prev !== prev) broken = `record ${r.seq} does not follow record ${r.seq - 1}`;
        prev = r.hash;
      }
      if (!broken && verify && !verify.ok) broken = verify.problem;
      if (verify) data.verify = verify;
      const meta = { project: data.projectKey, generatedAt: new Date().toISOString(), records: records.length, head: prev, verified: !broken, hashesRecomputed: true, problem: broken, serverVerification: verify, note: 'Tamper-evident: each record holds the SHA-256 hash of the one before it, and its own hash of its canonical JSON (keys sorted, without "hash"). AnooMark recomputed every record hash on the server for this export. Recompute to verify independently.' };
      const stamp = meta.generatedAt.slice(0, 10);
      const name = `anoomark-audit-${data.projectKey}-${stamp}`;
      const text = format === 'csv'
        ? [`# AnooMark audit evidence, project ${meta.project}, ${meta.generatedAt}, ${meta.records} records, head ${meta.head}, ${broken ? `CHAIN BROKEN: ${broken}` : 'every record hash recomputed, chain intact'}`,
          CSV_COLS.join(','), ...records.map((r) => CSV_COLS.map((c) => csvCell(r[c])).join(','))].join('\r\n')
        : JSON.stringify({ ...meta, records }, null, 2);
      status.textContent = broken
        ? `Exported ${records.length} records. The audit log is broken: ${broken}.`
        : `Exported ${records.length} records. All hashes checked; the log is intact.`;
      try { download(`${name}.${format}`, text, format === 'csv' ? 'text/csv' : 'application/json'); } catch { /* shown below */ }
      out.append(h('details', null, h('summary', { class: 'small' }, 'Show the export (if your browser blocked the download)'),
        h('textarea', { class: 'export', readonly: true, 'aria-label': `Audit export as ${format.toUpperCase()}` }, text)));
    } catch (e) {
      status.textContent = e.message || String(e);
    } finally {
      btn.disabled = false;
    }
  };
  const csv = h('button', { onclick: (e) => run('csv', e.target) }, 'Export CSV');
  const json = h('button', { onclick: (e) => run('json', e.target) }, 'Export JSON');
  return h('div', { class: 'card' },
    h('h3', null, 'Audit evidence'),
    h('p', { class: 'small muted' }, 'Every approval, rejection, fix request and policy change: who, when, which label version (SHA-256), and the record hashes.'),
    h('div', { class: 'row' }, csv, json), status, out);
}

function labelCards() {
  if (!data.labels.length) {
    return h('div', { class: 'empty' }, h('p', null, 'No approved labels yet.'), h('p', { class: 'muted small' }, 'Attach a label to a work item and approve it in the Label review panel.'));
  }
  return h('div', { class: 'registry-grid' }, data.labels.map((l) => h('div', { class: 'card approved' },
    h('div', { class: 'row spread' }, h('h2', null, l.name), h('span', { class: 'lozenge approved' }, `v${l.version}`)),
    h('div', { class: 'small muted' },
      `${l.file} · approved by ${l.approvedByName}, ${when(l.approvedAt)}`,
      l.issueKey ? ` · ${l.issueKey}` : ''),
    l.override ? h('div', { class: 'banner error small' }, `Approved despite ${l.errors} error(s): “${l.note}”`) : null,
    l.svg ? h('div', { class: 'preview', style: null }, svgImg(l.svg, `Approved version ${l.version} of ${l.name}`)) : h('p', { class: 'small muted' }, 'No preview available.'),
    h('div', { class: 'mono muted' }, `SHA-256 ${l.sha.slice(0, 16)}…`))));
}

function pager() {
  if (pageIndex === 0 && !data.cursor) return null;
  return h('nav', { class: 'row', 'aria-label': 'Label pages' },
    h('button', { class: 'link', id: 'prev-page', disabled: pageIndex === 0, onclick: () => go(pageIndex - 1) }, '← Previous'),
    h('span', { class: 'small muted' }, `Page ${pageIndex + 1}`),
    h('button', { class: 'link', id: 'next-page', disabled: !data.cursor, onclick: () => { pages[pageIndex + 1] = data.cursor; go(pageIndex + 1); } }, 'Next →'));
}

function auditTable() {
  if (!auditRows.length) return h('p', { class: 'muted small' }, 'Nothing yet.');
  return [
    h('table', null,
      h('caption', { class: 'small muted' }, `Newest first · ${auditRows.length} of ${data.auditTotal} record(s) shown`),
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, '#'), h('th', { scope: 'col' }, 'Event'), h('th', { scope: 'col' }, 'Work item'), h('th', { scope: 'col' }, 'When'), h('th', { scope: 'col' }, 'Hash'))),
      h('tbody', null, auditRows.map((r) => h('tr', null,
        h('td', null, r.seq),
        h('td', null, auditLine(r), r.note ? h('div', { class: 'muted small' }, `“${r.note}”`) : null),
        h('td', null, r.issueKey || ''),
        h('td', { class: 'small muted' }, when(r.at)),
        h('td', { class: 'mono muted' }, r.hash.slice(0, 12)))))),
    auditBefore ? h('button', { class: 'link', id: 'more-audit', onclick: async (e) => {
      e.target.disabled = true;
      try {
        const p = await invoke('getAuditPage', { before: auditBefore });
        auditRows = auditRows.concat(p.records);
        auditBefore = p.before;
        render();
      } catch (err) {
        e.target.disabled = false;
        e.target.textContent = `Could not load more: ${err.message || err}. Try again`;
      }
    } }, 'Show older records') : null,
  ];
}

function render() {
  const focusedId = document.activeElement && document.activeElement.id;
  app.replaceChildren(...[
    h('h2', null, `Label registry · ${data.projectKey}`),
    h('p', { class: 'muted small' }, 'The approved version of each label in this project. Print only these. Approvals, rejections and policy changes are in the audit log below.'),
    verifyBanner(),
    policyCard(data),
    labelCards(),
    pager(),
    exportCard(),
    h('h3', null, 'Audit log'),
    auditTable()].flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false));
  if (focusedId) { const el = document.getElementById(focusedId); if (el) el.focus(); }
}

view.theme.enable().catch(() => {});

function fail(e, retry) {
  app.setAttribute('aria-busy', 'false');
  app.replaceChildren(h('div', { class: 'banner error', role: 'alert' }, e.message || String(e),
    h('div', null, h('button', { class: 'link', onclick: retry }, 'Try again'))));
}

function go(i) {
  app.setAttribute('aria-busy', 'true');
  invoke('getRegistry', { cursor: pages[i] })
    .then((d) => {
      pageIndex = i;
      data = d;
      if (i === 0 || !auditRows.length) { auditRows = d.audit; auditBefore = d.auditBefore; }
      render();
      app.setAttribute('aria-busy', 'false');
    })
    .catch((e) => fail(e, () => go(i)));
}

function load() {
  pages = [null];
  auditRows = [];
  go(0);
}
load();
