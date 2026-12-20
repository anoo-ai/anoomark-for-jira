// Tiny DOM helpers: every value goes in as text, never as HTML.
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function svgImg(svg, alt) {
  const b64 = btoa(unescape(encodeURIComponent(svg)));
  return h('img', { src: `data:image/svg+xml;base64,${b64}`, alt });
}

export function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export const STATUS_TEXT = {
  blocked: 'Blocked',
  ready: 'Ready for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  invalid: "Can't read",
};

const EVENT_TEXT = {
  label_approved: 'approved',
  label_rejected: 'rejected',
  sample_approved_version_added: 'added the sample approved version of',
  sample_change_attached: 'attached the sample change to',
  sample_fix_attached: 'attached the corrected sample of',
  fix_proposed: 'asked AnooMark for a fix of',
  approver_policy_changed: 'changed the project label policy',
};

export function auditLine(r) {
  const what = EVENT_TEXT[r.event] || r.event;
  const v = r.version ? ` as v${r.version}` : '';
  const extra = r.override ? ' despite errors' : '';
  const file = r.event === 'fix_proposed' && r.file ? ` (${r.file}${r.passed ? ', check passes' : ''})` : '';
  let policy = '';
  if (r.event === 'approver_policy_changed') {
    const after = Array.isArray(r.after) ? { approverGroups: r.after, datePolicy: 'global' } : (r.after || {});
    const groups = after.approverGroups && after.approverGroups.length ? after.approverGroups.join(', ') : 'anyone with permission to transition';
    const dates = after.datePolicy === 'us' ? 'US MM/DD' : after.datePolicy === 'dayfirst' ? 'day-first DD/MM' : 'global-safe dates';
    policy = `: ${groups}; ${dates}`;
  }
  return `${r.by || 'someone'} ${what} ${r.label || ''}${v}${extra}${file}${policy}`.replace(/\s+:/, ':');
}
