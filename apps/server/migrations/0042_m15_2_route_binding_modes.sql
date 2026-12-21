-- 0042：M15.2 A4 插件能力路由三态（deny / default / fixed）与旧空绑定待确认。
-- 只新增/放宽约束，不改写既有迁移；幂等可重跑。

ALTER TABLE plugin_route_bindings
  ALTER COLUMN route_id DROP NOT NULL;

ALTER TABLE plugin_route_bindings
  ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'fixed';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plugin_route_bindings_mode_check'
      AND conrelid = 'plugin_route_bindings'::regclass
  ) THEN
    ALTER TABLE plugin_route_bindings
      ADD CONSTRAINT plugin_route_bindings_mode_check
      CHECK (mode IN ('deny', 'default', 'fixed', 'pending_confirmation'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plugin_route_bindings_mode_route_check'
      AND conrelid = 'plugin_route_bindings'::regclass
  ) THEN
    ALTER TABLE plugin_route_bindings
      ADD CONSTRAINT plugin_route_bindings_mode_route_check
      CHECK (
        (mode = 'fixed' AND route_id IS NOT NULL)
        OR (mode IN ('deny', 'default', 'pending_confirmation') AND route_id IS NULL)
      );
  END IF;
END $$;

-- 旧绑定有明确 route_id 时，默认值 'fixed' 已覆盖。
-- 旧实例缺少某声明能力的绑定行：
--   * 第三方：标记 pending_confirmation，暂停调用直到所有者选择；
--   * 第一方内置：标记 default，保留可证明的既有默认语义。
INSERT INTO plugin_route_bindings(id, tenant_id, plugin_instance_id, capability_key, route_id, mode)
SELECT DISTINCT ON (pi.id, cap.value->>'key')
       gen_random_uuid(),
       pi.tenant_id,
       pi.id,
       cap.value->>'key',
       NULL,
       CASE WHEN inst.trust_level = 'first_party' THEN 'default' ELSE 'pending_confirmation' END
FROM plugin_instances pi
JOIN plugin_installations inst
  ON inst.id = pi.installation_id
 AND inst.tenant_id = pi.tenant_id
CROSS JOIN LATERAL jsonb_array_elements(
  CASE
    WHEN jsonb_typeof(inst.manifest->'requires'->'capabilities') = 'array'
      THEN inst.manifest->'requires'->'capabilities'
    ELSE '[]'::jsonb
  END
) AS cap(value)
WHERE cap.value->>'key' IS NOT NULL
  AND cap.value->>'key' <> ''
  AND NOT EXISTS (
    SELECT 1 FROM plugin_route_bindings b
    WHERE b.plugin_instance_id = pi.id
      AND b.capability_key = cap.value->>'key'
  )
ORDER BY pi.id, cap.value->>'key';

CREATE INDEX IF NOT EXISTS plugin_route_bindings_tenant_idx
  ON plugin_route_bindings (tenant_id, plugin_instance_id);