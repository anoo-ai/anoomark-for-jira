import { invoke, view, events } from '@forge/bridge';
import { h, svgImg, when, STATUS_TEXT, auditLine } from '../../shared/dom.js';
import { fingerprint, keepMessage } from './status.js';

const app = document.getElementById('app');
let state = null;
let busy = false;
let message = null; // { kind, text, fp }: fp is the labels' state the message was written for

async function load() {
  try {
    state = await invoke('getReview');
    message = keepMessage(message, state);
  } catch (e) {
    state = null;
    message = { kind: 'error', text: e.message || String(e) };
  }
  render();
}

async function act(fn, payload, okText) {
  busy = true;
  message = null;
  render();
  try {
    const res = await invoke(fn, payload);
    const text = typeof okText === 'function' ? okText(res) : okText;
    await load();
    if (text && state) message = { kind: 'success', text, fp: fingerprint(state) };
  } catch (e) {
    message = { kind: 'error', text: (e.message || String(e)).replace(/^Error:\s*/, ''), fp: fingerprint(state) };
  } finally {
    busy = false;
    render();
  }
}

function findingsList(label) {
  if (!label.findings.length) {
    return h('div', { class: 'ok-line' }, 'No problems found. All barcodes scan and match their data.');
  }
  return h('ul', { class: 'findings' }, label.findings.map((f) =>
    h('li', { class: f.severity },
      f.area ? h('span', { class: `num ${f.severity}`, title: 'Marked with this number on the label', 'aria-label': `Marker ${f.n} on the label` }, String(f.n)) : h('span', { class: 'num none', 'aria-hidden': 'true' }),
      h('span', { class: 'sev' }, f.severity),
      h('div', { class: 'grow' }, f.message, h('div', { class: 'src' }, `${f.source} · ${f.code}`)))));
}

function verdictBanner(label) {
  const v = label.verdict;
  if (!v || label.review) return null;
  return h('div', { class: `verdict ${v.tone}` },
    h('div', { class: 'verdict-title', role: v.tone === 'danger' ? 'alert' : null }, v.title),
    v.points.length ? h('ul', null, v.points.map((p) => h('li', null, p))) : null,
    fixButton(label));
}

function fixButton(label) {
  if (label.status !== 'blocked' || label.kind !== 'zpl') return null;
  return h('div', { class: 'fix-row' },
    h('button', {
      class: 'fix',
      id: `fix-${label.name}`,
      disabled: busy,
      onclick: () => act('proposeFix', { name: label.name }, (r) =>
        `Attached ${r.file} with ${r.steps.length} change(s). ${r.passed ? 'The check passes.' : 'The check still finds problems.'} Someone else has to approve it.`),
    }, busy ? 'Working…' : 'Fix it for me'),
    h('span', { class: 'small muted' }, 'Attaches a corrected version and checks it. Someone else still has to approve it.'));
}

function datesCard(label) {
  const bad = (label.dates || []).filter((d) => !d.ok);
  const show = bad.length ? bad : (label.dates || []).slice(0, 1);
  if (!show.length) return null;
  return show.map((d) => h('div', { class: `dates ${d.ok ? 'ok' : 'bad'}` },
    h('div', { class: 'dates-col' },
      h('div', { class: 'dates-head' }, 'Printed date'),
      h('div', { class: 'dates-printed mono' }, d.printed),
      d.readings.map((r) => h('div', { class: `dates-reading ${r.matches ? 'match' : 'clash'}` },
        h('span', { class: 'who' }, r.who), h('strong', null, r.text)))),
    h('div', { class: 'dates-vs' }, d.ok ? '=' : '≠'),
    h('div', { class: 'dates-col' },
      h('div', { class: 'dates-head' }, 'Barcode date'),
      h('div', { class: 'dates-printed mono' }, `(${d.scanner.ai}) ${d.scanner.raw}`),
      h('div', { class: 'dates-reading match' }, h('span', { class: 'who' }, `Barcode ${d.scanner.title}`), h('strong', null, d.scanner.text))),
    h('div', { class: 'dates-foot small' }, d.ok
      ? 'Printed date matches the barcode.'
      : d.kind === 'ambiguous'
        ? 'This date can be read two ways. Print the month in letters.'
        : "The printed date doesn't match the barcode. Print the barcode's date.")));
}

function changesTable(approved) {
  if (!approved || approved.same || !approved.changes.length) return null;
  return [
    h('h3', null, `What changed since approved v${approved.version}`),
    h('table', null,
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, ''), h('th', { scope: 'col' }, 'Approved'), h('th', { scope: 'col' }, 'This change'))),
      h('tbody', null, approved.changes.map((c) => h('tr', null,
        h('td', null, c.what, c.risk === 'suspicious' ? h('div', { class: 'small strong', title: c.why }, 'Missing in this version. Check before approving.') : null),
        h('td', { class: 'before' }, c.before ?? '—'),
        h('td', { class: 'after' }, c.after ?? '—'))))),
  ];
}

function barcodesTable(label) {
  if (!label.barcodes || !label.barcodes.length) return null;
  return h('details', null,
    h('summary', null, `Barcodes (${label.barcodes.length})`),
    h('table', null,
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Symbology'), h('th', { scope: 'col' }, 'Data'), h('th', { scope: 'col' }, 'Bar width'), h('th', { scope: 'col' }, 'Read back'))),
      h('tbody', null, label.barcodes.map((b) => h('tr', null,
        h('td', null, b.symbology),
        h('td', { class: 'mono' }, b.gs1 || b.data || ''),
        h('td', null, `${b.xDimensionMm} mm`),
        h('td', null, b.readBack ? h('span', { class: 'tick' }, 'Scans') : h('span', { class: 'cross' }, "Doesn't scan")))))));
}

function decision(label) {
  if (label.review) {
    const r = label.review;
    return h('div', { class: 'decision' },
      h('div', { class: `banner ${r.status === 'approved' ? 'success' : 'info'}` },
        `${r.status === 'approved' ? 'Approved' : 'Rejected'} by ${r.byName}, ${when(r.at)}`,
        r.override ? ' — approved despite errors' : '',
        r.note ? h('div', { class: 'small' }, `“${r.note}”`) : null));
  }
  const mine = label.author && state.me && label.author.accountId === state.me.accountId;
  if (mine) {
    return h('div', { class: 'decision muted small' },
      'You attached this version, so someone else has to approve it (four-eyes rule).');
  }
  const asked = label.proposedBy && state.me && label.proposedBy.accountId === state.me.accountId;
  if (asked) {
    return h('div', { class: 'decision muted small' },
      'You asked AnooMark for this fix, so someone else has to approve it (four-eyes rule).');
  }
  if (state.canDecide === false) {
    return h('div', { class: 'decision muted small', role: 'note' }, state.cannotDecide || 'You cannot approve or reject labels here.');
  }
  const noteId = `note-${label.name}`;
  const note = h('textarea', { id: noteId, maxlength: '1000', 'aria-describedby': `${noteId}-help`, placeholder: 'Why you approve or reject this version' });
  const override = h('input', { type: 'checkbox', id: `override-${label.name}` });
  const hasErrors = label.errors > 0;
  const approveBtn = h('button', {
    class: 'primary',
    disabled: busy || hasErrors,
    id: `approve-${label.name}`,
    onclick: () => act('approve', { name: label.name, sha: label.sha, note: note.value, override: override.checked }, (r) => `Approved ${label.name} as version ${r.version}.${r.warning ? ` ${r.warning}` : ''}`),
  }, hasErrors ? 'Approve despite errors' : 'Approve');
  if (hasErrors) {
    override.addEventListener('change', () => { approveBtn.disabled = busy || !override.checked; });
  }
  return h('div', { class: 'decision' },
    label.staleReview ? h('p', { class: 'small muted' }, `An earlier version was ${label.staleReview.status} by ${label.staleReview.byName}. This version needs its own review.`) : null,
    h('label', { for: noteId, class: 'small strong' }, 'Note for the audit log'),
    h('div', { id: `${noteId}-help`, class: 'small muted' }, hasErrors ? 'Required: at least 10 characters to approve despite errors, 3 to reject.' : 'Required to reject (at least 3 characters). Optional to approve.'),
    note,
    hasErrors ? h('label', { class: 'check', for: `override-${label.name}` }, override, `Approve despite ${label.errors} error(s). I've checked them and explained why in the note.`) : null,
    h('div', { class: 'row', style: null },
      approveBtn,
      h('button', { disabled: busy, onclick: () => act('reject', { name: label.name, sha: label.sha, note: note.value }, (r) => `Rejected ${label.name}.${r.warning ? ` ${r.warning}` : ''}`), id: `reject-${label.name}` }, 'Reject')));
}

function labelCard(label) {
  if (label.status === 'invalid') {
    return h('div', { class: 'card rejected' },
      h('div', { class: 'row spread' }, h('h2', null, label.name), h('span', { class: 'lozenge invalid' }, STATUS_TEXT.invalid)),
      h('p', { class: 'small muted' }, label.file),
      h('div', { class: 'banner error' }, label.error));
  }
  const ap = label.approved;
  const previews = [];
  if (ap && !ap.same) {
    previews.push(h('div', { class: 'preview' },
      h('div', { class: 'cap' }, h('span', null, `Approved v${ap.version}`), h('span', null, ap.sample ? 'sample' : ap.approvedBy)),
      svgImg(ap.svg, `Approved version ${ap.version} of ${label.name}`)));
  }
  previews.push(h('div', { class: 'preview' },
    h('div', { class: 'cap' }, h('span', null, ap && ap.same ? `This is approved v${ap.version}` : 'This change'), h('span', null, `${label.size_mm[0]} × ${label.size_mm[1]} mm · ${label.dpi} dpi`)),
    svgImg(label.annotatedSvg || label.svg, `Preview of ${label.file}, with each problem marked`)));

  return h('div', { class: `card ${label.status}` },
    h('div', { class: 'row spread' },
      h('h2', null, label.name),
      h('span', { class: `lozenge ${label.status}` }, STATUS_TEXT[label.status])),
    h('div', { class: 'small muted' },
      label.proposedBy
        ? `${label.file} · fix proposed by AnooMark for ${label.proposedBy.displayName} · ${when(label.created)}`
        : `${label.file} · attached by ${label.author ? label.author.displayName : 'unknown'} · ${when(label.created)}`,
      label.olderVersions ? ` · ${label.olderVersions} older file(s)` : '',
      ap ? ` · approved version: v${ap.version}` : ' · new label, no approved version yet'),
    verdictBanner(label),
    h('div', { class: 'previews' }, previews),
    datesCard(label),
    h('h3', null, `Check: ${label.errors} error(s), ${label.warnings} warning(s)`),
    findingsList(label),
    changesTable(ap),
    barcodesTable(label),
    h('div', { class: 'small muted', style: null }, h('span', { class: 'mono' }, `SHA-256 ${label.sha.slice(0, 16)}…`)),
    decision(label));
}

function sampleTools() {
  const labels = state.labels;
  if (!labels.length) {
    return h('div', { class: 'empty' },
      h('p', null, h('strong', null, 'No labels on this work item yet.')),
      h('p', { class: 'muted small' }, 'Attach a label as ZPL (.zpl), or as an AnooMark template (.json) with a .data.json file of field values. AnooMark previews and checks it before anyone approves it.'),
      h('button', { class: 'primary', disabled: busy, onclick: () => act('addSample', { which: 'change' }, 'Added a sample label.') }, 'Try a sample label'));
  }
  return null;
}

function auditTrail() {
  if (!state.audit || !state.audit.length) return null;
  return h('details', null,
    h('summary', null, `Audit trail for this work item (${state.audit.length})`),
    h('table', null, h('tbody', null, state.audit.map((r) => h('tr', null,
      h('td', { class: 'small muted' }, `#${r.seq}`),
      h('td', { class: 'small' }, auditLine(r), r.note ? h('div', { class: 'muted' }, `“${r.note}”`) : null),
      h('td', { class: 'small muted' }, when(r.at)),
      h('td', { class: 'mono muted' }, r.hash.slice(0, 10)))))));
}

// Re-rendering replaces the DOM: put keyboard focus back where it was.
function restoreFocus(id) {
  if (!id) return;
  queueMicrotask(() => { const el = document.getElementById(id); if (el) el.focus(); });
}

function render() {
  const focusedId = document.activeElement && document.activeElement.id;
  app.replaceChildren();
  app.setAttribute('aria-busy', busy || !state ? 'true' : 'false');
  if (message) {
    app.append(h('div', { class: `banner ${message.kind}`, role: message.kind === 'error' ? 'alert' : 'status' },
      message.text,
      !state && message.kind === 'error' ? h('div', null, h('button', { class: 'link', onclick: () => { message = null; render(); load(); } }, 'Try again')) : null));
  }
  if (!state) {
    if (!message) app.append(h('p', { class: 'muted', role: 'status' }, 'Loading labels…'));
    return;
  }
  restoreFocus(focusedId);
  const blocked = state.labels.filter((l) => l.status === 'blocked').length;
  const waiting = state.labels.filter((l) => l.status === 'ready').length;
  if (state.labels.length) {
    app.append(h('div', { class: 'row spread' },
      h('div', { class: 'small muted' },
        `${state.labels.length} label(s)`,
        blocked ? ` · ${blocked} blocked` : '',
        waiting ? ` · ${waiting} waiting for approval` : ''),
      h('button', { class: 'link', disabled: busy, onclick: () => { message = null; load(); } }, busy ? 'Working…' : 'Refresh')));
  }
  state.labels.forEach((l) => app.append(labelCard(l)));
  const tools = sampleTools();
  if (tools) app.append(tools);
  const trail = auditTrail();
  if (trail) app.append(trail);
}

view.theme.enable().catch(() => {});
try { events.on('JIRA_ISSUE_CHANGED', () => load()); } catch { /* older hosts */ }
load();
