-- 0060：M15.5.2 追加开发（FIX-057～065）
-- 仅扩展：统一权限所需对象级表/列、QQ 逐好友权限、群媒体与主动频率/预算、日记审批内容摘要。
-- 不修改既有迁移，不删除历史消息/记忆/关系；权限默认关闭，撤销状态持久保留。

-- 1) QQ 逐好友权限（FIX-058）：主人与第三方明确区分；仅保存权限配置与平台目录元数据，不保存凭据。
CREATE TABLE IF NOT EXISTS qq_friend_permissions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plugin_instance_id uuid NOT NULL REFERENCES plugin_instances(id) ON DELETE CASCADE,
  external_user_id text NOT NULL,
  display_name text,
  relationship text NOT NULL DEFAULT 'third_party' CHECK (relationship IN ('owner','third_party')),
  is_friend boolean NOT NULL DEFAULT true,
  -- 三态：NULL=继承全局/系统默认；true=局部允许；false=局部拒绝（局部允许不得突破全局禁止/隐私限制）。
  receive_private boolean,
  reply_private boolean,
  initiate_private boolean,
  read_qzone boolean,
  comment_qzone boolean,
  reply_qzone_comment boolean,
  version integer NOT NULL DEFAULT 1,
  synced_at timestamptz,
  updated_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, plugin_instance_id, external_user_id)
);
CREATE INDEX IF NOT EXISTS qq_friend_permissions_scope_idx
  ON qq_friend_permissions (tenant_id, plugin_instance_id, relationship, updated_at DESC);

-- 2) QQ 逐群参与策略（FIX-059）：媒体感知权限、主动发言频率与资源预算；既有列语义不变。
ALTER TABLE social_group_settings
  ADD COLUMN IF NOT EXISTS allow_text boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allow_image boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS allow_audio boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS proactive_max_per_hour integer NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS proactive_max_per_day integer NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS proactive_cooldown_seconds integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS daily_token_budget integer;

ALTER TABLE social_group_settings DROP CONSTRAINT IF EXISTS social_group_settings_proactive_rate_check;
ALTER TABLE social_group_settings ADD CONSTRAINT social_group_settings_proactive_rate_check
  CHECK (
    proactive_max_per_hour >= 0 AND proactive_max_per_hour <= 120
    AND proactive_max_per_day >= 0 AND proactive_max_per_day <= 1000
    AND proactive_cooldown_seconds >= 0 AND proactive_cooldown_seconds <= 86400
    AND (daily_token_budget IS NULL OR (daily_token_budget >= 0 AND daily_token_budget <= 100000000))
  );

-- 3) 日记发布审批内容摘要（额外集成阻塞项）：绑定请求时内容摘要；批准时原子校验最新版本+摘要。
ALTER TABLE growth_day_journal_publish_approvals
  ADD COLUMN IF NOT EXISTS content_hash text;