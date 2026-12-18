-- 0010：兴趣/世界状态按用户隔离；记忆去重唯一化（B1/B2）
-- 部署前建议备份：pg_dump；本迁移会检查记忆去重键的存量重复并显式失败。

-- 0) 存量重复检查（记忆去重键；唯一索引创建前给出可读报错）
DO $$
DECLARE dup_count integer;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT tenant_id, agent_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid) AS uid,
           dedupe_key
      FROM memory_records
     WHERE deleted_at IS NULL AND dedupe_key IS NOT NULL AND status <> 'tombstoned'
     GROUP BY 1,2,3,4
    HAVING count(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'memory_records 存在 % 组重复 dedupe_key，请先清理后再执行 0010 迁移', dup_count;
  END IF;
END $$;

-- 1) 新增 user_id（NULL 表示 Agent 级公共数据）
ALTER TABLE interest_profiles ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);
ALTER TABLE world_states     ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id);

-- 单用户租户回填给该用户；多用户租户保留 NULL（Agent 级公共数据）
UPDATE interest_profiles i
   SET user_id = u.id
  FROM (
    SELECT tenant_id, (array_agg(id))[1] AS id
      FROM users GROUP BY tenant_id HAVING count(*) = 1
  ) u
 WHERE i.tenant_id = u.tenant_id AND i.user_id IS NULL;

UPDATE world_states w
   SET user_id = u.id
  FROM (
    SELECT tenant_id, (array_agg(id))[1] AS id
      FROM users GROUP BY tenant_id HAVING count(*) = 1
  ) u
 WHERE w.tenant_id = u.tenant_id AND w.user_id IS NULL;

-- 2) 替换旧的全局唯一约束（按定义匹配，避免依赖自动命名）
DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'interest_profiles'::regclass AND contype = 'u'
       AND pg_get_constraintdef(oid) = 'UNIQUE (tenant_id, agent_id, topic_key)'
  LOOP
    EXECUTE format('ALTER TABLE interest_profiles DROP CONSTRAINT %I', c);
  END LOOP;

  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'world_states'::regclass AND contype = 'u'
       AND pg_get_constraintdef(oid) = 'UNIQUE (tenant_id, agent_id, scope_key)'
  LOOP
    EXECUTE format('ALTER TABLE world_states DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS interest_profiles_scope_uq
  ON interest_profiles (
    tenant_id, agent_id,
    COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    topic_key
  );

CREATE UNIQUE INDEX IF NOT EXISTS world_states_scope_uq
  ON world_states (
    tenant_id, agent_id,
    COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    scope_key
  );

-- 3) 记忆去重唯一部分索引（配合 advisory lock 兜底并发提取）
CREATE UNIQUE INDEX IF NOT EXISTS memory_dedupe_uq
  ON memory_records (
    tenant_id, agent_id,
    COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
    dedupe_key
  )
  WHERE deleted_at IS NULL AND dedupe_key IS NOT NULL AND status <> 'tombstoned';