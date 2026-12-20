// Input boundaries keep one work item or pasted label from using the whole
// Forge invocation. Keep the numbers here so every entry point agrees.
export const MAX_LABEL_BYTES = 200 * 1024;
export const MAX_DATA_JSON_BYTES = 200 * 1024;
export const MAX_JSON_DEPTH = 8;
export const MAX_JSON_KEYS = 500;
export const MAX_CURRENT_LABELS = 20;
export const MAX_ZPL_COMMANDS = 5000;
export const MAX_LABEL_DIMENSION_MM = 1500;
export const MAX_BARCODES = 50;
export const MAX_FINDINGS = 200;

/** Reject JSON whose object/array nesting or total object-key count is too large. */
export function assertJsonLimits(value, what = 'JSON') {
  let keys = 0;
  const visit = (v, depth) => {
    if (!v || typeof v !== 'object') return;
    if (depth > MAX_JSON_DEPTH) throw new Error(`${what} is nested more than ${MAX_JSON_DEPTH} levels deep.`);
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    const names = Object.keys(v);
    keys += names.length;
    if (keys > MAX_JSON_KEYS) throw new Error(`${what} has more than ${MAX_JSON_KEYS} keys.`);
    for (const name of names) visit(v[name], depth + 1);
  };
  visit(value, 1);
}

/** ZPL commands begin with "^"; bound them before invoking the engine. */
export function assertZplLimits(zpl) {
  let commands = 0;
  for (const ch of zpl) if (ch === '^') commands += 1;
  if (commands > MAX_ZPL_COMMANDS) throw new Error(`The label has more than ${MAX_ZPL_COMMANDS.toLocaleString('en-US')} ZPL commands.`);
}

/** Bound the physical canvas before the more expensive preflight check. */
export function assertLabelSize(sizeMm) {
  if (Array.isArray(sizeMm) && sizeMm.some((n) => Number(n) > MAX_LABEL_DIMENSION_MM)) {
    throw new Error(`The label is larger than ${MAX_LABEL_DIMENSION_MM} x ${MAX_LABEL_DIMENSION_MM} mm.`);
  }
}

export function assertBarcodeCount(barcodes) {
  if ((barcodes || []).length > MAX_BARCODES) throw new Error(`The label has more than ${MAX_BARCODES} barcodes.`);
}

export function assertFindingCount(findings) {
  if ((findings || []).length > MAX_FINDINGS) throw new Error(`The label produces more than ${MAX_FINDINGS} findings.`);
}
