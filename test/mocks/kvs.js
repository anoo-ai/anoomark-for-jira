export const store = new Map();
const rev = (v) => (Array.isArray(v) ? v.map(rev) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([a, b]) => [a, rev(b)])) : v);
export const WhereConditions = { beginsWith: (p) => ({ beginsWith: p }) };
function query() {
  let prefix = ''; let lim = 100; let cur = 0;
  const q = {
    where(_f, c) { prefix = c.beginsWith; return q; }, limit(n) { lim = n; return q; }, cursor(c) { cur = +c; return q; },
    async getMany() { const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort(); const page = keys.slice(cur, cur + lim); return { results: page.map((key) => ({ key, value: rev(structuredClone(store.get(key))) })), nextCursor: cur + lim < keys.length ? String(cur + lim) : undefined }; },
  };
  return q;
}
export const kvs = { async get(k) { return store.has(k) ? structuredClone(store.get(k)) : undefined; }, async set(k, v, o) { if (o && o.keyPolicy === 'FAIL_IF_EXISTS' && store.has(k)) { const e = new Error('key exists'); e.code = 'KEY_ALREADY_EXISTS'; throw e; } store.set(k, structuredClone(v)); }, query };
// Real Forge storage does not keep key order: return objects with keys reversed.
const origGet = kvs.get;
kvs.get = async (k) => rev(await origGet(k));
