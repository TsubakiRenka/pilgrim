import { z } from 'zod';
import type { CharacterPackManifest } from './character-pack.js';

// Cubism resolves every FileReferences entry relative to the model, never the ZIP root.
const path = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !/[\\:%?#\x00-\x1f]/.test(p) && p.split('/').every((s) => s && s !== '.' && s !== '..'));
const alias = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => !['__proto__', 'constructor', 'prototype'].includes(s));
const motion = z
  .object({
    File: path,
    FadeInTime: z.number().finite().optional(),
    FadeOutTime: z.number().finite().optional(),
  })
  .strict();
const spec = z.object({
  Version: z.literal(3),
  FileReferences: z
    .object({
      Moc: path,
      Textures: z.array(path).min(1).max(16),
      Physics: path.optional(),
      Pose: path.optional(),
      UserData: path.optional(),
      DisplayInfo: path.optional(),
      Expressions: z
        .array(z.object({ Name: alias, File: path }).strict())
        .max(64)
        .optional(),
      Motions: z.record(alias, z.array(motion).max(64)).optional(),
    })
    .strict(),
});

export function live2dAssets(
  manifest: CharacterPackManifest,
  files: ReadonlyMap<string, Uint8Array>,
): string[] {
  if (manifest.renderer !== 'live2d') return [];
  const model = path.parse(manifest.model);
  const root = model.slice(0, model.lastIndexOf('/') + 1);
  const bytes = files.get(model);
  if (!bytes || bytes.length > 512 * 1024) throw Error('模型清单缺失或超过 512 KiB');
  const parsed = spec.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  if (!parsed.success) throw Error('模型引用不合法。仅支持包内资源，请移除外部路径、声音和脚本');
  const refs = parsed.data.FileReferences;
  const paths = new Set([model]);
  function add(name: string, suffix: RegExp) {
    const full = root + name;
    if (full.length > 200 || !suffix.test(name) || !files.has(full))
      throw Error('缺少资源或格式不符：' + full);
    paths.add(full);
    return files.get(full)!;
  }
  const moc = add(refs.Moc, /\.moc3$/i);
  if (moc.length < 64 || String.fromCharCode(...moc.subarray(0, 4)) !== 'MOC3') throw Error('模型文件头无效');
  for (const name of refs.Textures) add(name, /\.png$/i);
  if (refs.Physics) add(refs.Physics, /\.physics3\.json$/i);
  if (refs.Pose) add(refs.Pose, /\.pose3\.json$/i);
  if (refs.UserData) add(refs.UserData, /\.userdata3\.json$/i);
  if (refs.DisplayInfo) add(refs.DisplayInfo, /\.cdi3\.json$/i);
  const names = new Set<string>();
  for (const entry of refs.Expressions ?? []) {
    if (names.has(entry.Name)) throw Error('模型表情别名重复');
    names.add(entry.Name);
    add(entry.File, /\.exp3\.json$/i);
  }
  for (const group of Object.values(refs.Motions ?? {})) {
    for (const m of group) add(m.File, /\.motion3\.json$/i);
  }
  for (const id of Object.values(manifest.live2d?.expressions ?? {}))
    if (id && !names.has(id)) throw Error('模型中没有表情：' + id);
  for (const id of Object.values(manifest.live2d?.motions ?? {}))
    if (id && !refs.Motions?.[id]?.length) throw Error('模型中没有动作组：' + id);
  return [...paths];
}

// Semantic keys are stable across models. Explicit pack aliases take precedence.
type Emotion = NonNullable<CharacterPackManifest['fallback']>;
const poses: Partial<Record<Emotion, string[]>> = {
  calm: ['Neutral', '日常'], smile: ['Happy'], excited: ['Happy'],
  thinking: ['Curious'], apologetic: ['Sad'], angry: ['Dark', 'BlackFace'],
};
const gestures: Partial<Record<Emotion, string[]>> = {
  happy: ['Nod'], excited: ['Lift', 'Nod'], thinking: ['Thinking', 'Ponder'],
  surprised: ['Startle'], apologetic: ['Bow'], shy: ['Embarrassed', 'LookAway'],
  cute: ['Wink', 'HeadTilt'], annoyed: ['Sigh'], angry: ['LookDown', 'ShakeHead'],
  sleepy: ['Sleepy'], curious: ['HeadTilt'], smug: ['LookAway'],
};

export function live2dCue(pack: CharacterPackManifest, emotion: Emotion,
  expressions: string[], motions: Record<string, number>) {
  const match = (values: string[], candidates: string[]) =>
    candidates.map(c => values.find(v => v.toLowerCase() === c.toLowerCase())).find(Boolean);
  const expression = pack.live2d?.expressions?.[emotion] ??
    match(expressions, [emotion, ...(poses[emotion] ?? [])]);
  const group = pack.live2d?.motions?.[emotion] ??
    match(Object.keys(motions).filter(g => motions[g] > 0), gestures[emotion] ?? []);
  return { expression, group };
}
