import { z } from 'zod';

const key = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const moduleInfo = z.object({
  moduleId: key,
  name: z.string().min(1).max(80),
  storage: z.enum(['item', 'special']),
  schemaVersion: z.number().int(),
  operations: z.array(key).max(40),
});
export const workbenchCapabilities = z.object({
  apiVersion: z.literal('v1'),
  schemaVersion: z.literal(1),
  serverVersion: z.string().max(60),
  restoreDeleted: z.boolean().optional(),
  capabilityRevision: z.string().min(1).max(160),
  modules: z.array(moduleInfo).max(64),
});
export const workbenchSchema = moduleInfo.extend({
  fields: z
    .array(
      z.object({
        key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
        label: z.string().min(1).max(80),
        type: z.enum(['string', 'text', 'number', 'date', 'time', 'enum', 'boolean']),
        location: z.enum(['top', 'data']),
        nullable: z.boolean(),
        requiredOnCreate: z.boolean(),
        enum: z.array(z.string().max(100)).max(100).optional(),
        min: z.number().optional(),
        max: z.number().optional(),
        maxLength: z.number().int().min(1).max(100000).optional(),
      }),
    )
    .max(80),
  filters: z.array(key).max(40),
});
export type WorkbenchModule = z.infer<typeof moduleInfo>;
export type WorkbenchSchema = z.infer<typeof workbenchSchema>;
export const workbenchActions = ['create', 'update', 'delete', 'undo'] as const;
export const workbenchSpecial: Record<string, readonly string[]> = {
  film: ['list', 'get'],
  books: ['list', 'chapter'],
  files: ['list', 'text'],
};
export function supportedWorkbenchModules(input: WorkbenchModule[]) {
  return (
    input
      // Workbench 0.12.0 uses schema v2 for its linked camera and batch fields only.
      .filter(
        (m) =>
          m.schemaVersion === 1 ||
          (m.moduleId === 'filmcam' && m.storage === 'item' && m.schemaVersion === 2),
      )
      .map((m) => ({
        ...m,
        operations: m.operations.filter((op) =>
          m.storage === 'item'
            ? ['query', 'get', ...workbenchActions.map((a) => 'propose_' + a)].includes(op)
            : Object.hasOwn(workbenchSpecial, m.moduleId) && workbenchSpecial[m.moduleId].includes(op),
        ),
      }))
      .filter((m) => m.operations.length > 0)
  );
}
export function workbenchGrants(modules: WorkbenchModule[]) {
  return modules.flatMap((m) => {
    const grants: string[] = [];
    if (m.operations.some((x) => !x.startsWith('propose_'))) grants.push(m.moduleId + ':read');
    for (const action of workbenchActions)
      if (m.operations.includes('propose_' + action)) grants.push(m.moduleId + ':' + action);
    return grants;
  });
}
export type WorkbenchStatus = {
  version: number;
  connected: boolean;
  stored: boolean;
  origin: string | null;
  grants: string[];
};
export type WorkbenchProposal = {
  pendingId: string;
  moduleId: string;
  action: string;
  status: string;
  title: string;
  expiresAt: string;
  summary: string;
  diff: { label: string; before: unknown; after: unknown }[];
  result?: { itemId: string; recordVersion: number } | null;
};
export type WorkbenchItem = {
  id: string;
  module: string;
  title: string;
  recordVersion: number;
  data: Record<string, unknown>;
  [key: string]: unknown;
};
