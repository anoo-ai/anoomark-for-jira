// Builds the two Custom UI pages into static/*/build.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';

for (const page of ['panel', 'registry']) {
  const dir = `static/${page}`;
  rmSync(`${dir}/build`, { recursive: true, force: true });
  mkdirSync(`${dir}/build`, { recursive: true });
  await build({
    entryPoints: [`${dir}/src/main.js`],
    bundle: true,
    minify: true,
    format: 'iife',
    target: 'es2020',
    outfile: `${dir}/build/main.js`,
  });
  cpSync(`${dir}/src/index.html`, `${dir}/build/index.html`);
  cpSync('static/shared/style.css', `${dir}/build/style.css`);
  cpSync('static/shared/icon.svg', `${dir}/build/icon.svg`);
}
console.log('built panel and registry');
