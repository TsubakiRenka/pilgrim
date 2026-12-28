// 从已构建的项目根目录运行。仅使用本机全新测试库，保留合成数据供核对。
// 示例：DATABASE_URL=postgresql://localhost/pilgrim_review_01 node pilgrim-regression.mjs
import {randomBytes,randomUUID as id} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const url = new URL(process.env.DATABASE_URL || 'about:blank');
if(!['localhost','127.0.0.1','[::1]'].includes(url.hostname) || !/^\/pilgrim_review_[a-z0-9_]+$/.test(url.pathname) || url.search)
  throw Error('需要本机空库 pilgrim_review_加后缀，连接串不能带附加参数');
process.env.NODE_ENV='test';
process.env.APP_MASTER_KEY=randomBytes(32).toString('base64');
const load = path => import(pathToFileURL(resolve('apps/server/dist',path+'.js')).href);
const {query:q,closePool}=await load('db/pool');
const {runMigrations}=await load('db/migrate');
const {createProposal,approveProposal}=await load('domain/proposal-service');
const {runWorldExtractJob}=await load('autonomy/autonomy-service');
const {ensureCanonicalConversation,addUserMessage}=await load('domain/chat-service');
const {buildConversationContext:build,ensureIdentity}=await load('context/builder');
const {createUserMemory}=await load('domain/memory-service');
const {submitMessageFeedback,applyMessageFeedback}=await load('domain/message-feedback-service');
const t=id(),a=id(),u=id(),g=id(),args=[t,a,u];
const errors=[];
async function check(name,fn){
  try {await fn();console.log('PASS',name)}
  catch(e){errors.push(name);console.log('FAIL',name,e.message)}
}
try {
  const r=await q("select current_database() db, (select count(*) from pg_tables where schemaname='public') n");
  assert.equal(r.rows[0].db,url.pathname.slice(1));
  assert.equal(+r.rows[0].n,0,'需要全新的空测试库');
  await runMigrations();
  await q("insert into tenants(id,name) values($1,'demo')",[t]);
  await q("insert into users(id,tenant_id,username,password_hash) values($1,$2,'fixture','unused')",[u,t]);
  await q("insert into agents(id,tenant_id,name) values($1,$2,'青禾')",[a,t]);
  await q("insert into relationship_states(id,tenant_id,agent_id,user_id) values($1,$2,$3,$4)",[id(),...args]);
  await q("insert into goals(id,tenant_id,agent_id,user_id,origin,title) values($1,$2,$3,$4,'user_request','看展')",[g,...args]);
  await ensureIdentity(t,a);
  const c=(await ensureCanonicalConversation(...args)).id;
  const ctx={tenantId:t,agentId:a,userId:u,conversationId:c};
  const first=(await addUserMessage(...args,c,{content:'我最近在练习拍夜景'})).message.id;
  const second=(await addUserMessage(...args,c,{content:'明天再谈镜头'})).message.id;
  await check('M15.6 表情只属于当前伙伴，时间游标不重复播放', async () => {
    const { listRecentExpressionEffects } = await load('actions/gateway');
    const other = id();
    await q("INSERT INTO agents(id,tenant_id,name) VALUES ($1,$2,'表情隔离测试')",[other,t]);
    for (const [partner,expression] of [[a,'thinking'],[other,'smile']]) {
      const action = id();
      await q("INSERT INTO action_requests(id,tenant_id,agent_id,user_id,tool_name,arguments,args_hash,impact_level,idempotency_key,state) VALUES($1,$2,$3,$4,'expression.play','{}','fixture','local_reversible',$5,'succeeded')",
        [action,t,partner,u,action]);
      await q("INSERT INTO action_results(id,tenant_id,action_request_id,status,output_summary,created_at) VALUES($1,$2,$3,'succeeded',$4,date_trunc('milliseconds', now()))",
        [id(),t,action,{expression}]);
    }
    const current = await listRecentExpressionEffects(t,u,a);
    assert.deepEqual(current.map(r=>r.outputSummary.expression),['thinking']);
    assert.deepEqual((await listRecentExpressionEffects(t,u,other)).map(r=>r.outputSummary.expression),['smile']);
    assert.deepEqual(await listRecentExpressionEffects(t,u,a,new Date(current[0].createdAt).toISOString()),[]);
  });
  await check('主对话复用',async()=>assert.equal((await ensureCanonicalConversation(...args)).id,c));
  await check('按触发 ID 回答第一条消息',async()=>{
    const last=(await build({...ctx,triggerMessageId:first})).messages.at(-1).content;
    assert.ok(last.includes(first)&&!last.includes(second),'最后一条取到了 '+(last.includes(second)?'第二条消息':'非预期内容'));
  });
  await check('低权重但直接相关的记忆',async()=>{
    for(let i=0;i<16;i++) await createUserMemory(...args,{content:'色卡样本 '+i,memoryType:'episodic',confidence:1,importance:0.9});
    const key='蓝色背带的相机';
    const m=await createUserMemory(...args,{content:key,memoryType:'episodic',confidence:1,importance:0.1});
    const trigger=(await addUserMessage(...args,c,{content:key})).message.id;
    const result=await build({...ctx,triggerMessageId:trigger});
    assert.ok(result.selectedMemoryRefs.includes(m.id),'17 张卡片中精确同名的第 17 张未入选');
  });
  const response=id();
  await q("insert into messages(id,tenant_id,conversation_id,role,content) values($1,$2,$3,'assistant','合成回复')",[response,t,c]);
  await check('无备注负反馈不推断候选（M13）',async()=>{
    const res=await submitMessageFeedback(t,{userId:u,agentId:a},response,{signal:'negative'});
    const fb=res.feedback;
    assert.equal(fb.status,'applied');
    await applyMessageFeedback(t,fb.id,a,u);
    const row=(await q("select content,status from memory_records where source_refs @> $1::jsonb",[JSON.stringify(['message_feedback:'+fb.id])])).rows[0];
    assert.ok(!row,'无说明负反馈不应生成候选记忆');
  });
  await check('带备注负反馈保留原意',async()=>{
    const res=await submitMessageFeedback(t,{userId:u,agentId:a},response,{signal:'negative',note:'回复太长了'});
    const fb=res.feedback;
    await applyMessageFeedback(t,fb.id,a,u);
    const row=(await q("select content,status from memory_records where source_refs @> $1::jsonb",[JSON.stringify(['message_feedback:'+fb.id])])).rows[0];
    assert.ok(row);
    assert.ok(!row.content.includes('表示认可'),row.status+' '+row.content);
  });
  const relMem=await createUserMemory(...args,{content:'双方明确约定先放慢沟通节奏，待彼此确认关系边界',memoryType:'relationship',confidence:1,importance:0.8});
  const cases=[
    ['identity','modify',{background:'摄影笔记'},[first]],
    ['memory','add',{content:'喜欢晨光',memoryType:'preference'},[first]],
    ['interest','add',{topicKey:'photo',displayName:'摄影'},[first]],
    ['goal_strategy','modify',{goalId:g,toState:'evaluating'},[first]],
    ['world_state','add',{facts:['展览周六开幕']},[first]],
    ['relationship','modify',{toState:'repair_pending'},['memory:'+relMem.id]],
  ];
  await check('关系提案缺少已确认关系记忆被拒绝（FIX-054）',async()=>{
    const unconfirmed=await createProposal(...args,{targetType:'relationship',operation:'modify',proposedPatch:{toState:'repair_pending'},evidenceRefs:[first]});
    let rejected=false;
    try { await approveProposal(...args,unconfirmed.id); } catch(e){ rejected=String(e?.code||e?.message||'').includes('RELATIONSHIP_EVIDENCE_UNCONFIRMED')||String(e?.message||'').includes('关系状态提案'); }
    assert.ok(rejected,'仅引用普通消息 ID 的关系提案应被拒绝');
  });
  for(const [targetType,operation,proposedPatch,evidenceRefs] of cases){
    await check('审批 '+targetType,async()=>{
      const proposal=await createProposal(...args,{targetType,operation,proposedPatch,evidenceRefs});
      const applied=await approveProposal(...args,proposal.id);
      assert.equal(applied.state,'applied');
      assert.ok(applied.resultRef);
    });
  }
  await check('自动抽取 → 审批',async()=>{
    const stats=await runWorldExtractJob({...ctx,messageId:first});
    assert.equal(stats.inserted,1);
    const p=(await q("select id,proposed_patch from reflection_proposals where target_type='world_state' and evidence_refs @> $1::jsonb",[JSON.stringify(['message:'+first])])).rows[0];
    assert.ok(p);
    console.log('自动提案字段',Object.keys(p.proposed_patch));
    assert.equal((await approveProposal(...args,p.id)).state,'applied');
  });
  await check('直接暂停关系',async()=>{
    const {transitionRelationship}=await load('domain/goal-relationship-service');
    const v=(await q('select version from relationship_states where user_id=$1',[u])).rows[0].version;
    await transitionRelationship(...args,'paused_by_user',v);
    assert.equal((await q('select status from relationship_states where user_id=$1',[u])).rows[0].status,'paused_by_user');
  });
  const {retrieveKnowledge}=await load('knowledge/retrieval-service');
  const k=id(),src=id();
  await q("insert into external_sources(id,tenant_id,agent_id,owner_user_id,initiated_by,source_type,title) values ($1,$2,$3,$4,'user','document','示例手册')",[src,...args]);
  await q("insert into knowledge_items(id,tenant_id,agent_id,owner_user_id,knowledge_type,statement,epistemic_status) values ($1,$2,$3,$4,'concept','aperture influences exposure','supported')",[k,...args]);
  await q("insert into knowledge_evidence(id,tenant_id,knowledge_item_id,external_source_id,evidence_role,excerpt_hash) values($1,$2,$3,$4,'supports','fixture')",[id(),t,k,src]);
  const search=async text=>(await retrieveKnowledge({...ctx,taskType:'conversation',query:text})).items;
  await check('相关知识命中',async()=>assert.equal((await search('aperture'))[0]?.id,k));
  await check('无关查询允许零命中',async()=>{
    const hit=await search('volcanology');
    assert.equal(hit.length,0,'完全无关知识仍返回，分数 '+hit[0]?.score);
  });
  console.log('审批汇总',(await q('select state,count(*)::int n from reflection_proposals group by state order by state')).rows);
  console.log('失败项目数',errors.length);
  if(errors.length)process.exitCode=1;
} finally {await closePool()}
