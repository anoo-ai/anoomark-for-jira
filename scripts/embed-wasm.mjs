// Embeds the engine's WebAssembly as base64 so the Forge bundler ships it.
import { readFileSync, writeFileSync } from 'node:fs';
const wasm = readFileSync(new URL('../engine/target/wasm32-wasip1/release/anoomark_wasm.wasm', import.meta.url));
writeFileSync(new URL('../src/engine/wasm-b64.js', import.meta.url),
  `// Generated from engine/ (AnooMark 368fda5). Do not edit.\nexport default "${wasm.toString('base64')}";\n`);
console.log(`embedded ${wasm.length} bytes`);
