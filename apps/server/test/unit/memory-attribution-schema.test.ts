import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { SEMANTIC_KINDS } from '../../src/domain/memory-quality-service.js';

test('0065 permits every persisted memory kind and retains the previous taxonomy', () => {
  const sql = readFileSync(new URL('../../migrations/0065_memory_attribution_kinds.sql', import.meta.url), 'utf8');
  const list = /CHECK\s*\(semantic_kind IN\s*\(([^)]+)\)\)/i.exec(sql)?.[1] ?? '';
  const names = [...list.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
  expect(names.sort()).toEqual([...SEMANTIC_KINDS].sort());
  expect(names).toContain('user_experience');
  expect(names).toContain('third_party_report');
});
