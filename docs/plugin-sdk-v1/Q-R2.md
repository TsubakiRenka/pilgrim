# QQ 空间接入指南

从「插件中心 → QQ插件 → 权限 → QQ 空间」开始。真实账号默认关闭。旧的 `pilgrim-qzone` 仍是模拟插件，原有授权和草稿不会转成真实操作。无需安装该模拟插件。

**验证范围**　已使用本机 HTTP 模拟服务、隔离数据库和浏览器测试。真实 QQ 登录、平台回执和实际可见性仍待账号所有者验证。上游依赖非官方接口，可能随平台变动失效。

## 1　准备专用桥接

复用 [Gu-Heping/onebot-qzone](https://github.com/Gu-Heping/onebot-qzone/tree/e2c6da0ffea8937adac690352647bb023c312759) 的扫码登录、会话、动态解析、评论和图片上传。沿用 QQ 插件绑定的机器人号码与伙伴，空间会话须单独登录，不能使用聊天网关令牌代替。仅使用本人有权使用的账号。

在 pilgrim 仓库根目录执行以下命令。请使用新的独立目录，脚本会核对四个源文件的版本并就地修改。使用 Node.js 22。许可证见 [LICENSE.upstream](../../plugins/optional/qzone/onebot/LICENSE.upstream)。

```bash
git clone https://github.com/Gu-Heping/onebot-qzone.git ../qzone-bridge
git -C ../qzone-bridge checkout --detach e2c6da0ffea8937adac690352647bb023c312759
node plugins/optional/qzone/onebot/apply.mjs ../qzone-bridge
cd ../qzone-bridge
npm ci
npx playwright install chromium
npm run build
```

桥接目录的私有 `.env` 可按下表配置。用独立的随机令牌，例如在本机运行 `openssl rand -hex 32`。桥接可能把登录凭据写回本地文件，目录和日志仅限服务账号读取，不要提交、分享或粘贴到聊天中。

| 桥接环境变量 | 建议初始值 |
| --- | --- |
| ONEBOT_HOST | 127.0.0.1 |
| ONEBOT_PORT | 5700 |
| ONEBOT_ACCESS_TOKEN | 新生成的专用令牌 |
| QZONE_ENABLE_QR | 1 |
| PILGRIM_QZONE_WRITES | 0 |
| PILGRIM_PUBLIC_POSTS | 0 |

在桥接目录启动 `node dist/main.js`，按提示扫码。专用模式禁用启动发帖测试、后台轮询和反向推送。仅开放版本、会话检查、动态、评论、能力查询和受控写入这六类动作。切勿将端口暴露到公网或让其他程序共用令牌。

## 2　先验证只读

1. 在 QQ 插件中填写机器人 QQ 号（`selfId`），启用实例、绑定当前伙伴并同步好友。在「QQ 空间」展开实例编号。
2. 配置 pilgrim 服务端环境。使用仓库自带 Compose 时写入 `deploy/.env`，更新应用容器使新环境生效，保留原数据库和密钥。
3. 将「普通好友」或「主人」中的目标好友设为允许阅读 QQ 空间。全局拒绝优先于局部允许。回到「QQ 空间」，选择好友，点「读取动态」。若账号不匹配，先核对扫码账号和机器人号码。系统不会自动把内容交给模型、写入记忆或自主探索。

| pilgrim 环境变量 | 初始值 |
| --- | --- |
| PILGRIM_QZONE_INSTANCE_ID | 上一步复制的实例编号 |
| PILGRIM_QZONE_ORIGIN | 同机同网络命名空间可用 http://127.0.0.1:5700 |
| PILGRIM_QZONE_TOKEN | 与 ONEBOT_ACCESS_TOKEN 相同 |
| PILGRIM_QZONE_WRITES | 0 |

容器内的 127.0.0.1 指向容器自己。若用两个容器，可将两者加入同一受限网络，给桥接使用服务名 `qzone-bridge`，桥接监听容器内 `0.0.0.0`，不映射宿主端口。此时填 `http://qzone-bridge:5700`。跨机器使用受信的内网 HTTPS 地址。地址中不能包含账号、额外路径或查询参数。

每次读取一页。翻页位置绑定主人、伙伴、实例、账号及好友，15 分钟后过期。动态只显示文本及图片数量，评论仅展示平台本次可提供的部分。缺少明确点赞状态时，不提供点赞。回复评论需同时具备对动态作者和回复对象的授权。

## 3　按需开启写入

两端分别设置 `PILGRIM_QZONE_WRITES=1` 并重启对应服务。按好友开启评论和回复权限，点赞在空间策略中设为逐次确认。仅当确实希望公开发布时，另在桥接端设置 `PILGRIM_PUBLIC_POSTS=1`，并在空间策略中将发布设为逐次确认。没有私密或仅好友发布选项。上游使用公开参数，平台实际展示还受账号设置影响。

图片需先授予图片上传权限（`media.image`），每次最多 4 张 PNG/JPEG，每张不超过 4 MiB。核对原图和可能包含的拍摄位置。提交申请只在本地暂存，取消不会把图片发送给 QQ。

在「待确认中心」核对真实账号、目标、正文和图片后逐次确认。审批时会复查会话、好友权限、图片授权、内容摘要和平台能力。若提示结果不确定，请直接查看空间，避免重复提交。图片可能已上传而动态未发布。关闭写入时将两端写入开关改回 0 并重启，彻底停用时移除宿主令牌并停止桥接。

## 维护与回归

私有命令前缀是 `live.qzone.`，动作包括 `read`、`read_comments`、`like`、`comment`、`reply`、`publish`。仅主人 Web 私聊可调用。宿主使用 PostgreSQL 记录审批、幂等编号和回执，桥接信任持有专用令牌的宿主。禁止给写请求配置反向代理自动重试。

构建 pilgrim 后，使用回环地址上的独立 PostgreSQL 16 + pgvector 测试库，并安装 Playwright Chromium。执行 `node scripts/m15.4.2-isolated-run.mjs --script scripts/qzone-isolated.mjs`。需要创建和删除临时测试库的权限，全程使用模拟空间服务。
