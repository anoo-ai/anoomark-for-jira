// Label rules that sit on top of AnooMark's preflight check: they compare
// what people read on a label with what scanners read, and a change with
// the version that is approved today.

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

/** GS1 date AIs and what they mean on a label. */
export const DATE_AIS = {
  '11': 'production date',
  '12': 'due date',
  '13': 'packaging date',
  '15': 'best before date',
  '16': 'sell by date',
  '17': 'use by / expiry date',
};

const AI_TITLES = {
  '00': 'SSCC', '01': 'GTIN', '02': 'GTIN of contents', '10': 'batch / lot', '21': 'serial number',
  '30': 'count', '37': 'count of trade items', '400': 'order number',
  ...DATE_AIS,
};

export function aiTitle(ai) {
  return AI_TITLES[ai] || `AI (${ai})`;
}

/** Parse "(01)0950...(17)270605(10)L2715B" into [{ai, value}]. */
export function parseBracketed(s) {
  const out = [];
  const re = /\((\d{2,4})\)([^(]*)/g;
  let m;
  while ((m = re.exec(s || ''))) out.push({ ai: m[1], value: m[2] });
  return out;
}

function safeDecode(v) {
  try { return decodeURIComponent(v); } catch { return v; }
}

/** GS1 data a barcode carries: bracketed GS1, or a GS1 Digital Link URI. */
export function gs1Elements(sym) {
  if (typeof sym.gs1 === 'string') return parseBracketed(sym.gs1);
  const m = /^https?:\/\/[^/]+\/(.*)$/.exec(sym.expected || sym.data || '');
  if (!m) return [];
  const [path, query = ''] = m[1].split('?');
  const parts = path.split('/').filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (/^\d{2,4}$/.test(parts[i])) out.push({ ai: parts[i], value: safeDecode(parts[i + 1]) });
  }
  for (const kv of query.split('&')) {
    const [k, v] = kv.split('=');
    if (/^\d{2,4}$/.test(k || '') && v) out.push({ ai: k, value: safeDecode(v) });
  }
  return out;
}

/** YYMMDD (DD 00 = last day of the month) to {y, m, d}. */
export function gs1Date(v) {
  if (!/^\d{6}$/.test(v)) return null;
  const yy = +v.slice(0, 2);
  // GS1 General Specifications 7.12: the century is chosen so the year falls
  // within 49 years before and 50 years after the current year.
  const now = new Date().getUTCFullYear();
  let y = Math.floor(now / 100) * 100 + yy;
  if (y - now > 50) y -= 100;
  else if (now - y > 49) y += 100;
  const m = +v.slice(2, 4);
  let d = +v.slice(4, 6);
  if (m < 1 || m > 12) return null;
  if (d === 0) d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (!valid(y, m, d)) return null; // e.g. 31 February
  return { y, m, d };
}

export function fmtDate(t) {
  return `${t.d} ${MONTH_NAMES[t.m - 1]} ${t.y}`;
}

function isoDate(t) {
  return `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;
}

const same = (a, b) => a && b && a.y === b.y && a.m === b.m && a.d === b.d;

function valid(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  return new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d;
}

const year4 = (y) => (y < 100 ? 2000 + y : y);

// Words printed before a date say which GS1 date it is.
const CAPTIONS = [
  ['17', /\b(USE[ -]?BY|EXP(IRY|IRES|\.)?|UBD|VERW\. BIS)\b/i],
  ['15', /\b(BEST[ -]?BEFORE|BEST[ -]?BY|BB|BBE|MHD)\b/i],
  ['16', /\bSELL[ -]?BY\b/i],
  ['13', /\b(PACK(ED|AGED)?|PKD)\b/i],
  ['11', /\b(PROD(UCED|UCTION)?|MFG|MFD|MANUFACTURED)\b/i],
];

function captionAi(before) {
  // The caption closest to the date wins.
  let best = null;
  for (const [ai, re] of CAPTIONS) {
    const all = [...before.matchAll(new RegExp(re.source, 'gi'))];
    if (all.length) {
      const at = all[all.length - 1].index;
      if (!best || at > best.at) best = { ai, at };
    }
  }
  return best ? best.ai : null;
}

/** Every GS1 date the label's barcodes carry. */
export function barcodeDatesOf(facts) {
  const out = [];
  for (const s of facts.symbols || []) {
    for (const e of gs1Elements(s)) {
      if (!DATE_AIS[e.ai]) continue;
      const t = gs1Date(e.value);
      if (t && !out.some((b) => b.ai === e.ai && b.raw === e.value)) out.push({ ai: e.ai, raw: e.value, date: t });
    }
  }
  return out;
}

/**
 * The barcode date a printed date should agree with: the one its caption
 * names (USE BY is (17), BEST BEFORE is (15)...), else the only one, else
 * the one it matches. Never "any date": with several dates that hides errors.
 */
export function scannerDateFor(td, barcodeDates) {
  if (!barcodeDates.length) return null;
  if (td.ai) {
    const named = barcodeDates.find((b) => b.ai === td.ai);
    if (named) return named;
  }
  if (barcodeDates.length === 1) return barcodeDates[0];
  return barcodeDates.find((b) => td.readings.some((r) => same(r, b.date))) || barcodeDates[0];
}

/**
 * Dates written on the label for people. Each has the text found and every
 * reading allowed by the project policy; global-safe keeps both valid regional
 * readings of an all-number date such as 06/05/2027.
 */
export function textDates(texts, datePolicy = 'global') {
  const found = [];
  for (const text of texts || []) {
    // GS1 human-readable interpretation under a barcode, e.g. (17)270605,
    // is the barcode itself, not a date for people.
    if (/^\(\d{2,4}\)/.test(text.trim())) continue;
    let m;
    const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
    while ((m = iso.exec(text))) {
      const t = { y: +m[1], m: +m[2], d: +m[3] };
      if (valid(t.y, t.m, t.d)) found.push({ text: m[0], ai: captionAi(text.slice(0, m.index)), readings: [{ ...t, order: 'ISO' }] });
    }
    const named = /\b(\d{1,2})[ \-.]?([A-Z]{3})[A-Z]*[ \-.,]*(\d{2,4})\b/gi;
    while ((m = named.exec(text))) {
      const mi = MONTHS.indexOf(m[2].toUpperCase());
      if (mi < 0) continue;
      const t = { y: year4(+m[3]), m: mi + 1, d: +m[1] };
      if (valid(t.y, t.m, t.d)) found.push({ text: m[0], ai: captionAi(text.slice(0, m.index)), readings: [{ ...t, order: 'month in letters' }] });
    }
    const num = /\b(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})\b/g;
    while ((m = num.exec(text))) {
      if (/^20\d{2}$/.test(m[1])) continue;
      const a = +m[1];
      const b = +m[2];
      const y = year4(+m[3]);
      const us = valid(y, a, b) ? { y, m: a, d: b, order: 'MM/DD (US)' } : null;
      const dayfirst = valid(y, b, a) ? { y, m: b, d: a, order: 'DD/MM (most other countries)' } : null;
      const readings = [];
      if (datePolicy === 'us') {
        if (us) readings.push(us);
      } else if (datePolicy === 'dayfirst') {
        if (dayfirst) readings.push(dayfirst);
      } else {
        if (us) readings.push(us);
        if (dayfirst && (!us || !same(us, dayfirst))) readings.push(dayfirst);
      }
      if (readings.length || ((datePolicy === 'us' || datePolicy === 'dayfirst') && (us || dayfirst))) {
        found.push({ text: m[0], ai: captionAi(text.slice(0, m.index)), readings });
      }
    }
  }
  return found;
}

/**
 * Compare the dates people read with the dates in the barcodes.
 * Returns findings in the same shape as AnooMark's check.
 */
export function dateFindings(preview, datePolicy = 'global') {
  const barcodeDates = [];
  const findings = [];
  const seen = new Map();
  for (const s of preview.symbols || []) {
    for (const e of gs1Elements(s)) {
      const prev = seen.get(e.ai);
      if (prev && prev.value !== e.value) {
        findings.push({
          severity: 'error',
          code: 'barcodes_disagree',
          message: `Two barcodes disagree on the ${aiTitle(e.ai)} (${e.ai}): the ${prev.symbology} holds ${showValue(e.ai, prev.value)} and the ${s.symbology} holds ${showValue(e.ai, e.value)}.`,
        });
      }
      if (!prev) seen.set(e.ai, { value: e.value, symbology: s.symbology });
      if (DATE_AIS[e.ai]) {
        const t = gs1Date(e.value);
        if (t) barcodeDates.push({ ai: e.ai, raw: e.value, date: t });
      }
    }
  }
  if (!barcodeDates.length) return findings;
  const dates = barcodeDatesOf(preview);
  for (const td of textDates(preview.texts, datePolicy)) {
    if (td.ai && dates.length && !dates.some((b) => b.ai === td.ai)) {
      findings.push({
        severity: 'warning',
        code: 'date_not_in_barcode',
        text: td.text,
        message: `The label prints a ${DATE_AIS[td.ai]} ("${td.text}"), but no barcode carries (${td.ai}). Scanners will not see this date.`,
      });
      continue;
    }
    const b = scannerDateFor(td, dates);
    const meant = td.readings.find((r) => same(r, b.date));
    if (!meant) {
      findings.push({
        severity: 'error',
        code: 'date_mismatch',
        text: td.text,
        ai: b.ai,
        message: `The label says "${td.text}" but the barcode's ${aiTitle(b.ai)} (${b.ai}) is ${fmtDate(b.date)}. These need to match.`,
      });
      continue;
    }
    if (td.readings.length > 1) {
      const other = td.readings.find((r) => !same(r, b.date));
      findings.push({
        severity: 'error',
        code: 'ambiguous_date',
        text: td.text,
        ai: b.ai,
        message: `"${td.text}" reads as ${fmtDate(other)} in ${other.order} order but as ${fmtDate(meant)} in ${meant.order} order. The barcode's ${aiTitle(b.ai)} is ${fmtDate(b.date)}. Write the month in letters (for example ${String(b.date.d).padStart(2, '0')} ${MONTHS[b.date.m - 1]} ${b.date.y}) or as ${isoDate(b.date)}.`,
      });
    }
  }
  return findings;
}

function gs1Map(preview) {
  const map = new Map();
  for (const s of preview.symbols || []) {
    for (const e of gs1Elements(s)) if (!map.has(e.ai)) map.set(e.ai, e.value);
  }
  return map;
}

function showValue(ai, v) {
  if (DATE_AIS[ai]) {
    const t = gs1Date(v);
    if (t) return `${fmtDate(t)} (${v})`;
  }
  return v;
}

/**
 * What changed between the approved version and this one: barcode data by
 * GS1 AI, other barcodes, and printed text. Plus findings for risky changes.
 */
export function compare(approved, draft) {
  const changes = [];
  const findings = [];
  if (!approved) return { changes, findings };
  const a = gs1Map(approved);
  const b = gs1Map(draft);
  for (const ai of new Set([...a.keys(), ...b.keys()])) {
    const before = a.get(ai);
    const after = b.get(ai);
    if (before === after) continue;
    changes.push({
      kind: 'barcode',
      what: `${aiTitle(ai)} (${ai})`,
      before: before === undefined ? null : showValue(ai, before),
      after: after === undefined ? null : showValue(ai, after),
      // Data the approved label carried and this one lost is never assumed intended.
      ...(after === undefined ? { risk: 'suspicious', why: 'In the approved version but missing here. Probably a template error; check before approving.' } : {}),
    });
    if (DATE_AIS[ai] && before && after && a.get('10') && a.get('10') === b.get('10')) {
      findings.push({
        severity: 'error',
        code: 'date_changed_same_lot',
        text: `(${ai})${after}`,
        message: `The ${aiTitle(ai)} moved from ${showValue(ai, before)} to ${showValue(ai, after)} while the lot stays ${a.get('10')}. A lot's dates shouldn't change with a template change. Check the ERP date format before approving.`,
      });
    }
  }
  const plain = (p) => (p.symbols || []).map((s) => (typeof s.gs1 === 'string' ? `${s.symbology} with GS1 data` : `${s.symbology}: ${s.expected}`));
  const pa = plain(approved);
  const pb = plain(draft);
  for (const s of pb) if (!pa.includes(s)) changes.push({ kind: 'barcode', what: 'New barcode', before: null, after: s });
  for (const s of pa) if (!pb.includes(s)) changes.push({ kind: 'barcode', what: 'Removed barcode', before: s, after: null, risk: 'suspicious', why: 'In the approved version but missing here. Probably a template error; check before approving.' });
  const isHri = (t) => /^\(\d{2,4}\)/.test(t.trim());
  const ta = (approved.texts || []).filter((t) => !isHri(t));
  const tb = (draft.texts || []).filter((t) => !isHri(t));
  for (const t of tb) if (!ta.includes(t)) {
    const was = ta.find((x) => !tb.includes(x) && x.split(/\s+/)[0] === t.split(/\s+/)[0]);
    changes.push({ kind: 'text', what: 'Printed text', before: was || null, after: t });
  }
  for (const t of ta) if (!tb.includes(t) && !changes.some((c) => c.before === t)) {
    changes.push({ kind: 'text', what: 'Printed text', before: t, after: null });
  }
  if (approved.size_mm && draft.size_mm && (approved.size_mm[0] !== draft.size_mm[0] || approved.size_mm[1] !== draft.size_mm[1])) {
    changes.push({ kind: 'size', what: 'Label size', before: `${approved.size_mm.join(' x ')} mm`, after: `${draft.size_mm.join(' x ')} mm` });
  }
  return { changes, findings };
}
