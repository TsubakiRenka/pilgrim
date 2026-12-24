import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const bundle = await build({
  absWorkingDir: process.cwd(),
  entryPoints: ['main.tsx'],
  write: false,
  outfile: 'demo.js',
  minify: true,
  bundle: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'inline',
});
const contents = (ext) => bundle.outputFiles.find((f) => f.path.endsWith(ext)).text;
const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob: data:; connect-src 'none'; form-action 'none'; base-uri 'none'"><title>pilgrim · M15.5.2 离线预览</title><style>body{margin:0}.pui .toast{position:fixed;bottom:82px;left:50%;transform:translateX(-50%);background:var(--text);color:var(--surface);border-radius:12px;padding:8px 16px;z-index:15;white-space:nowrap}.pui .mobile button:has(.glyph){display:flex;align-items:center}${contents('.css')}</style><div id="app"></div><script>${contents('.js').replace(/<\/script/gi, '<\\/script')}</script></html>`;
writeFileSync('index.html', html);
