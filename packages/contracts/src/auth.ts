import { z } from 'zod';

export const usernameSchema = z
  .string()
  .trim()
  .min(3, '用户名至少 3 个字符')
  .max(64, '用户名最多 64 个字符')
  .regex(/^[A-Za-z0-9_.-]+$/, '仅支持字母、数字、下划线、点和连字符');

export const passwordSchema = z
  .string()
  .min(10, '密码至少 10 个字符')
  .max(128, '密码最多 128 个字符');

export const agentNameSchema = z.string().trim().min(1, '请填写 Agent 名称').max(64);

/** 初始化只创建所有者账号；伙伴改由「创建伙伴」流程单独创建（P/D-01）。 */
export const setupRequestSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
});

export const loginRequestSchema = z.object({
  username: z.string().trim().min(1, '请输入用户名').max(64),
  password: z.string().min(1, '请输入密码').max(128),
});

export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: passwordSchema,
});

export const publicUserSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  role: z.string(),
});

export const agentBriefSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
});

export const authStatusSchema = z.object({ initialized: z.boolean() });

export const authPayloadSchema = z.object({
  user: publicUserSchema,
  tenantId: z.string().uuid(),
  agent: agentBriefSchema.nullable(),
  csrfToken: z.string(),
});

export const meResponseSchema = authPayloadSchema;

export type SetupRequest = z.infer<typeof setupRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type AuthPayload = z.infer<typeof authPayloadSchema>;
export type AuthStatus = z.infer<typeof authStatusSchema>;
