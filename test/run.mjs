// Bundles the tests with the Forge packages swapped for in-memory mocks.
import { build } from 'esbuild';
await build({
  entryPoints: ['test/flow.test.js', 'test/safety.test.js'], bundle: true, platform: 'node', format: 'esm', outdir: 'test/.out', outExtension: { '.js': '.mjs' },
  alias: { '@forge/api': './test/mocks/api.js', '@forge/kvs': './test/mocks/kvs.js', '@forge/resolver': './test/mocks/resolver.js' },
  logLevel: 'error',
});
