#!/usr/bin/env node
// Generate a local overlay from a user-supplied Workbench 0.12.0 installation.
// Neither the input tree nor any database is modified. Both known layouts were tested.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { compileFunction } from 'node:vm';

const [source, destination] = process.argv.slice(2);
if (!source || !destination)
  throw Error('用法 node scripts/workbench-undo-compat.mjs 工作台源码目录 新建的补丁输出目录');
const dir = resolve(destination);
const rel = relative(resolve(source), dir);
if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')) {
  throw Error('请把输出目录放在原工作台目录之外');
}
function known(name, digests) {
  const buf = readFileSync(join(source, 'agent', name));
  const hash = createHash('sha256').update(buf).digest('hex');
  if (!digests.includes(hash)) throw Error(name + ' 与已核对的 0.12.0 版本不同，未输出文件');
  return buf.toString('utf8');
}
function replaceOnce(content, find, replacement) {
  if (content.split(find).length !== 2) throw Error('找不到唯一修改位置');
  return content.replace(find, () => replacement);
}
const pending = known('pending.js', ['10c6004d57d8468ada514af87138957c734f460a73cf2cf4b9fbbf2e469c5c16']);
const routes = known('routes.js', [
  '1d14e86acb6ec1b6d90aecf5b1066bd6573a6a2624299c404894ec5202ec0851',
  '075822ed83d1db2466b9d4cdc079cfc5ffd206f18f26785701c71a3a338ff872',
]);

// Keep the normal optimistic version check, transaction, owner approval, expiry,
// grant and payload checks. A tombstone is eligible only for its own last delete.
const editedPending =
  replaceOnce(
    pending,
    'const curVersion = cur && !cur.deleted_at ?',
    [
      'const restoreTarget = cur && cur.deleted_at && row.action === "undo" &&',
      '      payload && payload.id === row.resource_id && payload.expectedVersion === row.expected_version &&',
      '      cur.module === row.module_id && db.prepare(',
      '        "SELECT 1 FROM agent_pending WHERE (\'pending:\' || id)=? AND client_id=? AND module_id=? " +',
      "        \"AND resource_id=? AND status='confirmed' AND action='delete' AND expected_version + 1=?\"",
      '      ).get(payload.undoRequestId, row.client_id, row.module_id, row.resource_id, row.expected_version);',
      '    const curVersion = cur && (!cur.deleted_at || restoreTarget) ?',
    ].join('\n'),
  ) + '\nmodule.exports.pilgrimRestoreDeleted = true;\n';
const editedRoutes = replaceOnce(
  routes,
  'schemaVersion: reg.SCHEMA_VERSION,',
  'schemaVersion: reg.SCHEMA_VERSION,\n        restoreDeleted: pendingSvc.pilgrimRestoreDeleted === true,',
);
for (const text of [editedPending, editedRoutes])
  compileFunction(text, ['exports', 'require', 'module', '__filename', '__dirname']);
mkdirSync(dir);
mkdirSync(join(dir, 'agent'));
writeFileSync(join(dir, 'agent', 'pending.js'), editedPending, { flag: 'wx' });
writeFileSync(join(dir, 'agent', 'routes.js'), editedRoutes, { flag: 'wx' });
console.log('已生成兼容补丁。原工作台没有变化。请只在对应的工作台副本上试用。');
