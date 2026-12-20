// The AnooMark engine, compiled to WebAssembly, running inside the Forge
// function: no label data leaves Atlassian.
import b64 from './wasm-b64.js';
import { webcrypto as crypto } from 'node:crypto';

const OPS = { preview: 1, check: 2, compile: 3, import: 4, gs1: 5 };
let x = null;

function wasi(mem) {
  const view = () => new DataView(mem().buffer);
  return {
    random_get(p, n) {
      crypto.getRandomValues(new Uint8Array(mem().buffer, p, n));
      return 0;
    },
    environ_get() { return 0; },
    environ_sizes_get(c, s) { view().setUint32(c, 0, true); view().setUint32(s, 0, true); return 0; },
    clock_time_get(_id, _prec, out) { view().setBigUint64(out, BigInt(Date.now()) * 1000000n, true); return 0; },
    fd_write(_fd, iovs, n, nw) {
      let t = 0;
      for (let i = 0; i < n; i++) t += view().getUint32(iovs + i * 8 + 4, true);
      view().setUint32(nw, t, true);
      return 0;
    },
    proc_exit(c) { throw new Error(`AnooMark engine exited ${c}`); },
  };
}

function load() {
  if (x) return;
  const bytes = Buffer.from(b64, 'base64');
  const mod = new WebAssembly.Module(bytes);
  let inst;
  inst = new WebAssembly.Instance(mod, { wasi_snapshot_preview1: wasi(() => inst.exports.memory) });
  x = inst.exports;
  x._initialize();
  x.am_init();
}

function readBuf(r) {
  const len = new DataView(x.memory.buffer).getUint32(r, true);
  const s = new TextDecoder().decode(new Uint8Array(x.memory.buffer, r + 4, len));
  x.am_free(r, len + 4);
  return s;
}

/** Call the engine: op is preview, check, compile, import or gs1. */
export function engine(op, args) {
  load();
  const enc = new TextEncoder().encode(JSON.stringify(args));
  const p = x.am_alloc(enc.length);
  new Uint8Array(x.memory.buffer, p, enc.length).set(enc);
  let r;
  try {
    r = x.am_call(OPS[op], p, enc.length);
  } catch (e) {
    const msg = readBuf(x.am_last_panic());
    x = null; // a trapped instance is not reused
    throw new Error(`AnooMark engine failed: ${msg || e.message}`);
  }
  x.am_free(p, enc.length);
  const out = JSON.parse(readBuf(r));
  if (!out.ok) throw new Error(out.error);
  return out.result;
}
