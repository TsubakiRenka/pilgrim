#!/usr/bin/env node
// Use exactly the same ZIP reader and validator as the HTTP API, even before a server build.
import { tsImport } from 'tsx/esm/api';
const { validateCharacterPackZip } = await tsImport('../apps/server/src/characters/character-pack-service.ts', import.meta.url);
const args = process.argv.slice(2);
const path = args.find(a => !a.startsWith('--'));
if (!path) {
  console.error('用法：node scripts/validate-character-pack.mjs <pack.zip> [--json]');
  process.exit(2);
}
const result = await validateCharacterPackZip(path);
const { ok, manifest, errors, warnings, assets, zipSha256 } = result;
const report = {
  ok, sha256: zipSha256, packId: manifest?.id, version: manifest?.version,
  files: assets.map(a => a.path).sort(), warnings, errors,
};
if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(ok ? '通过 ' + manifest.id + '@' + manifest.version : '验证失败');
  for (const item of [...errors, ...warnings]) console.log(item.field, item.file ?? '', item.reason, item.fix ?? '');
}
process.exitCode = ok ? 0 : 1;
