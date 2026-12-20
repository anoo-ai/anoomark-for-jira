// Makes a review easy to read for people who don't know labels: where each
// problem is on the label, what people read against what scanners read, and
// a verdict in plain words.
import { textDates, gs1Elements, gs1Date, fmtDate, DATE_AIS, aiTitle, barcodeDatesOf, scannerDateFor } from './rules.js';

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const num = (attrs, name) => {
  const m = new RegExp(`\\b${name}="([-\\d.]+)"`).exec(attrs);
  return m ? +m[1] : null;
};

/** Text runs drawn in the preview SVG, with their position in label dots. */
export function svgTexts(svg) {
  const out = [];
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(svg || ''))) {
    const text = unescape(m[2].replace(/<[^>]+>/g, ''));
    const size = num(m[1], 'font-size') || 20;
    const x = num(m[1], 'x') || 0;
    const y = num(m[1], 'y') || 0;
    const width = num(m[1], 'textLength');
    out.push({ text, x, y, size, width });
  }
  return out;
}

// Approximate glyph widths (em) of a bold sans-serif, enough to place a box.
function glyph(ch) {
  if (/[0-9]/.test(ch)) return 0.556;
  if ('()[]'.includes(ch)) return 0.333;
  if (' /.,:;|!'.includes(ch)) return 0.278;
  if ('MW'.includes(ch)) return 0.833;
  if (/[A-Z]/.test(ch)) return 0.667;
  if ('ijl'.includes(ch)) return 0.278;
  if ('mw'.includes(ch)) return 0.833;
  return 0.556;
}
const span = (s) => [...s].reduce((w, ch) => w + glyph(ch), 0);

/** The box, in label dots, around `needle` where the preview draws it. */
export function locate(svg, needle) {
  if (!needle) return null;
  for (const t of svgTexts(svg)) {
    const i = t.text.indexOf(needle);
    if (i < 0) continue;
    const full = span(t.text) || 1;
    // textLength, when the preview gives one, is the real drawn width.
    const scale = t.width && t.text.length ? t.width / full : t.size;
    const x0 = t.x + span(t.text.slice(0, i)) * scale;
    const w = span(needle) * scale;
    return [Math.round(x0) - 5, Math.round(t.y - t.size * 0.86) - 5, Math.round(w) + 10, Math.round(t.size) + 10];
  }
  return null;
}

/**
 * Give each finding a number and a box on the label. Findings on the same
 * spot share one marker.
 */
export function placeFindings(findings, svg, checkFindings = []) {
  const markers = [];
  findings.forEach((f, i) => {
    f.n = i + 1;
    let area = f.area || null;
    if (!area && f.source === 'AnooMark check') {
      const c = checkFindings.find((x) => x.code === f.code && x.message === f.message);
      if (c && c.area) area = c.area;
    }
    if (!area && f.text) area = locate(svg, f.text);
    if (!area) return;
    f.area = area;
    const same = markers.find((m) => m.area.join() === area.join());
    if (same) same.ns.push(f.n);
    else markers.push({ area, ns: [f.n], severity: f.severity, code: f.code });
  });
  return markers;
}

function viewBox(svg) {
  const m = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg || '');
  return m ? [+m[1], +m[2]] : [812, 609];
}

/** The preview with a numbered box drawn around every problem. */
export function annotateSvg(svg, markers) {
  if (!svg || !markers.length) return svg;
  const [W, H] = viewBox(svg);
  const parts = [];
  for (const mk of markers) {
    const colour = mk.severity === 'error' ? '#E5484D' : '#D97008';
    let [x, y, w, h] = mk.area;
    const overflow = x + w > W;
    x = Math.max(2, x); y = Math.max(2, y);
    w = Math.min(w, W - x - 2); h = Math.min(h, H - y - 2);
    parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${colour}" fill-opacity="0.08" stroke="${colour}" stroke-width="4"/>`);
    if (overflow) {
      parts.push(`<line x1="${W - 3}" y1="${y - 14}" x2="${W - 3}" y2="${y + h + 14}" stroke="${colour}" stroke-width="5" stroke-dasharray="10 7"/>`);
      parts.push(`<text x="${W - 14}" y="${y - 10}" text-anchor="end" font-family="Arial, sans-serif" font-weight="bold" font-size="20" fill="${colour}">label edge: barcode cut off</text>`);
    }
    const label = mk.ns.join(',');
    const bw = 22 + label.length * 13;
    const bx = Math.min(Math.max(x - 10, 2), W - bw - 2);
    const by = Math.max(y - 16, 2);
    parts.push(`<rect x="${bx}" y="${by}" width="${bw}" height="30" rx="15" fill="${colour}"/>`);
    parts.push(`<text x="${bx + bw / 2}" y="${by + 22}" text-anchor="middle" font-family="Arial, sans-serif" font-weight="bold" font-size="20" fill="#fff">${label}</text>`);
  }
  const overlay = `<g class="anoomark-findings" shape-rendering="geometricPrecision">${parts.join('')}</g>`;
  const end = svg.lastIndexOf('</svg>');
  return end < 0 ? svg : svg.slice(0, end) + overlay + svg.slice(end);
}

const REGION = {
  'MM/DD (US)': 'United States (MM/DD)',
  'DD/MM (most other countries)': 'India, UK, Europe (DD/MM)',
  ISO: 'Everyone (year-month-day)',
  'month in letters': 'Everyone (month in letters)',
};

/**
 * Each date printed for people, next to the date the barcode gives scanners.
 */
export function peopleVsScanner(facts, datePolicy = 'global') {
  const dates = barcodeDatesOf(facts);
  if (!dates.length) return [];
  const sameDate = (a, b) => a.y === b.y && a.m === b.m && a.d === b.d;
  const out = [];
  for (const td of textDates(facts.texts, datePolicy)) {
    if (td.ai && !dates.some((b) => b.ai === td.ai)) continue; // reported as date_not_in_barcode
    const scanner = scannerDateFor(td, dates);
    const readings = td.readings.map((r) => ({ who: REGION[r.order] || r.order, text: fmtDate(r), matches: sameDate(r, scanner.date) }));
    const ok = readings.length === 1 && readings[0].matches;
    const kind = ok ? 'same' : readings.some((r) => r.matches) ? 'ambiguous' : 'different';
    out.push({ printed: td.text, readings, kind, scanner: { title: aiTitle(scanner.ai), ai: scanner.ai, raw: scanner.raw, text: fmtDate(scanner.date) }, ok });
  }
  return out;
}

const WHY = {
  off_label: 'The barcode runs off the edge of the label.',
  unreadable: "The barcode doesn't scan.",
  ambiguous_date: 'The printed date can be read as two different dates.',
  date_mismatch: "The printed date doesn't match the barcode.",
  barcodes_disagree: 'Two barcodes on the same label carry different data.',
  date_changed_same_lot: 'The expiry date changed, but the lot is the same.',
  quiet_zone: 'The blank margin around the barcode is too small.',
};

/** The result in plain words, for someone who doesn't know labels. */
export function verdict(status, findings) {
  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity !== 'error');
  if (status === 'approved') return { tone: 'safe', title: 'Approved for print', points: [] };
  if (status === 'rejected') return { tone: 'neutral', title: "Rejected. Don't print this version.", points: [] };
  if (status === 'invalid') return { tone: 'danger', title: "AnooMark can't read this file", points: [] };
  if (!errors.length) {
    return {
      tone: warnings.length ? 'caution' : 'safe',
      title: warnings.length ? 'OK to print once approved. Check the print-quality warnings.' : 'No problems found. Ready for approval.',
      points: warnings.length ? [] : ['All barcodes scan and match their data.', 'Printed dates match the barcode.'],
    };
  }
  const seen = new Set();
  const points = [];
  for (const f of errors) {
    const why = WHY[f.code] || f.message;
    if (seen.has(why)) continue;
    seen.add(why);
    points.push(why);
  }
  return { tone: 'danger', title: `Don't print yet: ${errors.length} problem${errors.length === 1 ? '' : 's'} found`, points };
}
