import { z } from 'zod';

export const CHARACTER_EXPRESSIONS = [
  'calm',
  'happy',
  'smile',
  'thinking',
  'surprised',
  'sad',
  'apologetic',
  'excited',
  'shy',
  'cute',
  'annoyed',
  'angry',
  'sleepy',
  'curious',
  'smug',
] as const;

const relativeAssetPathSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((p) => !p.includes('\\') && !p.includes('\0') && !p.startsWith('/') && !/^[A-Za-z]:/.test(p), '必须是包内规范相对路径')
  .refine((p) => !p.split('/').some((seg) => seg === '..' || seg === '.' || seg === ''), '路径不能包含越界或空段')
  .refine((p) => /\.(png|webp)$/i.test(p), '形象图片仅接受 PNG 或 WebP');

const optionalAssetPathSchema = z
  .string()
  .max(200)
  .refine((p) => !p.includes('\\') && !p.startsWith('/') && !p.includes('://') && !p.split('/').some((seg) => seg === '..'), '必须是包内相对路径');

export const characterPackManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/, '包 ID 不合法'),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, '必须为 semver 版本'),
    name: z.string().trim().min(1).max(120),
    renderer: z.enum(['static', 'sprite', 'live2d']),
    preview: optionalAssetPathSchema.optional(),
    avatar: optionalAssetPathSchema.optional(),
    base: relativeAssetPathSchema,
    canvas: z
      .object({
        width: z.number().int().min(1).max(4096),
        height: z.number().int().min(1).max(4096),
        anchorX: z.number().min(0).max(1),
        anchorY: z.number().min(0).max(1),
      })
      .strict(),
    expressions: z
      .object({
        calm: relativeAssetPathSchema.optional(),
        happy: relativeAssetPathSchema.optional(),
        smile: relativeAssetPathSchema.optional(),
        thinking: relativeAssetPathSchema.optional(),
        surprised: relativeAssetPathSchema.optional(),
        sad: relativeAssetPathSchema.optional(),
        apologetic: relativeAssetPathSchema.optional(),
        excited: relativeAssetPathSchema.optional(),
        shy: relativeAssetPathSchema.optional(),
        cute: relativeAssetPathSchema.optional(),
        annoyed: relativeAssetPathSchema.optional(),
        angry: relativeAssetPathSchema.optional(),
        sleepy: relativeAssetPathSchema.optional(),
        curious: relativeAssetPathSchema.optional(),
        smug: relativeAssetPathSchema.optional(),

      })
      .strict()
      .optional(),
    speaking: z.object({ active: relativeAssetPathSchema.optional() }).strict().optional(),
    fallback: z.enum(CHARACTER_EXPRESSIONS).optional(),
    license: optionalAssetPathSchema.optional(),
    mappingFile: optionalAssetPathSchema.optional(),
    voiceFile: optionalAssetPathSchema.optional(),
    voiceAlias: z.string().max(60).optional(),
    motions: optionalAssetPathSchema.optional(),
    model: optionalAssetPathSchema.optional(),
    live2d: z.object({
      expressions: z.record(z.enum(CHARACTER_EXPRESSIONS), z.string().min(1).max(100)).optional(),
      motions: z.record(z.enum(CHARACTER_EXPRESSIONS), z.string().min(1).max(100)).optional(),
    }).strict().optional(),
  })
  .strict()
  .refine(m => m.renderer === 'live2d' ? !!m.model?.endsWith('.model3.json') : !m.live2d,
    { path: ['model'], message: 'Live2D 形象需要包内 .model3.json 模型清单' });

export type CharacterPackManifest = z.infer<typeof characterPackManifestSchema>;

export const characterPackSummarySchema = z.object({
  id: z.string().uuid(),
  packKey: z.string(),
  version: z.string(),
  name: z.string(),
  renderer: z.enum(['static', 'sprite', 'live2d']),
  manifest: characterPackManifestSchema,
  zipSha256: z.string(),
  assetPaths: z.array(z.string()),
  referenceCount: z.number().int(),
  createdAt: z.string().optional(),
});

export const characterBindingSchema = z.object({
  agentId: z.string().uuid(),
  packId: z.string().uuid(),
  previousPackId: z.string().uuid().nullable(),
  visible: z.boolean(),
  updatedBy: z.string().uuid().nullable(),
  updatedAt: z.string(),
  assets: z.record(z.string(), z.object({ url: z.string(), mime: z.string(), width: z.number().nullable(), height: z.number().nullable() })).optional(),
});

export const characterDisplayPrefsSchema = z.object({
  hidden: z.boolean().default(false),
  scale: z.number().min(0.5).max(2).default(1),
});

export const importCharacterPackRequestSchema = z.object({
  packId: z.string().uuid().optional(),
});

export const createCharacterBindingRequestSchema = z.object({
  packId: z.string().uuid(),
  visible: z.boolean().default(true),
});