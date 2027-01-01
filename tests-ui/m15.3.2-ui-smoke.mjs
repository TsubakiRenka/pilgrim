/** Run from repo root after dependencies, build:contracts and build:web.
 * Requires Playwright + Chromium; set CHROMIUM_PATH for a system browser.
 * Fully mocked HTTP API, actual built Web UI; no external platforms or models. */
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.SCREENSHOT_DIR ?? 'ui-smoke-output';
fs.mkdirSync(dir, {recursive: true});
const manifest = JSON.parse(fs.readFileSync('plugins/first-party/qq-onebot/plugin.json','utf8'));
const id = '11111111-1111-4111-8111-111111111111';
const insId = '22222222-2222-4222-8222-222222222222';
const agent = {id:'33333333-3333-4333-8333-333333333333',name:'久远彼方',displayName:'久远彼方'};
const user = {id:'44444444-4444-4444-8444-444444444444',username:'椿',role:'owner'};
const connection = {id:'55555555-5555-4555-8555-555555555555',connectionKey:'model-demo',displayName:'示例模型服务',kind:'model_api',adapter:'openai_compatible',baseUrl:'https://example.invalid/v1',authType:'bearer',authConfig:{},hasSecret:true,secretHint:'••••',declaredCapabilities:['llm.chat'],config:{chatModel:'demo-model'},dataPolicy:{processingLocation:'approved_cloud',allowPrivateNetwork:false},enabled:true,version:1};
let inst={id,installationId:insId,instanceKey:'qq-onebot-main',displayName:'QQ插件',enabled:false,health:{status:'unknown'},version:1,running:false,config:{accountKey:'main',listenHost:'127.0.0.1',listenPort:8090,wsPath:'/onebot/v11/ws',selfId:''},platformBinding:{}};
let connections=[connection], routes=[], bindings=[], identities=[], groups=[];
const received = [];
const errors = [];
const browser = await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {}),args:['--no-sandbox']});
const page=await browser.newPage({viewport:{width:1440,height:960},deviceScaleFactor:1,serviceWorkers:'block'});
page.setDefaultTimeout(12000);
page.on('pageerror',e=>errors.push(e.message));
page.on('dialog',d=>d.accept());
if (!process.env.UI_URL) {
  const root = path.resolve('apps/web/dist');
  await page.route('http://pilgrim-ui.test/**', async route => {
    const url = new URL(route.request().url());
    const file = path.resolve(root, '.' + url.pathname);
    if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      await route.fulfill({path:file}); return;
    }
    await route.fulfill({path:path.join(root,'index.html'),contentType:'text/html'});
  });
}
await page.route('**/api/**',async route=>{
  const req=route.request(), url=new URL(req.url()), p=url.pathname.replace(/^\/api/,'');
  const method=req.method(); let body; try{body=req.postDataJSON()}catch{}
  if(method!=='GET') received.push({p,method,body});
  let result={items:[]};
  if(p==='/auth/me') result={user,tenantId:'tenant-demo',agent,csrfToken:'mock-csrf'};
  else if(p==='/agents') result={items:[agent],activeAgentId:agent.id};
  else if(p==='/proactive/latest') result={latest:null};
  else if(p.includes('/appearance')) result={appearance:null};
  else if(p===`/agents/${agent.id}/conversation`) result={conversation:{id:'chat-demo',title:'主对话'},messages:[
    {id:'user-1',role:'user',content:'今天去拍了晚霞，你想看看吗？',createdAt:'2026-12-22T11:10:00Z'},
    {id:'01a29dc2-1234-4567-8910-abcdeffedcba',role:'assistant',content:'[来源：AI生成 | 消息:01a29dc2-1234-4567-8910-abcdeffedcba]\n\n当然。\n\n……上次你说过那座铁塔，我还记得。今天的风大吗？',createdAt:'2026-12-22T11:11:00Z'},
    {id:'user-2',role:'user',content:'有点大。下次一起去吧。',createdAt:'2026-12-22T11:12:00Z'},
    {id:'01a29dc3-1234-4567-8910-abcdeffedcba',role:'assistant',content:'嗯。那就约好了。',createdAt:'2026-12-22T11:13:00Z'}],hasMoreOlder:false};
  else if(p==='/mcp') result={prior:false,inputs:[],services:[],sources:[]};
  else if(p==='/plugins') result={installations:[{id:insId,pluginId:'qq-onebot',version:'1.1.0',approved:true,state:'approved',manifest,source:'builtin',trustLevel:'first_party',approvedPermissions:{capabilities:[]}}],instances:[inst],bindings:[],sandbox:{thirdPartyRunnable:false,mode:'none',reason:null}};
  else if(p==='/channels/overview') result={instances:[{id,instance_key:inst.instanceKey,display_name:inst.displayName,enabled:inst.enabled,manifest,trust_level:'first_party',health:{},platform_binding:inst.platformBinding}],bindings,identities,references:[],receipts:[]};
  else if(p==='/connections' && method==='POST') {const c={...body,id:body.kind==='model_api'?'77777777-7777-4777-8777-777777777777':'66666666-6666-4666-8666-666666666666',version:1,hasSecret:!!body.secret,secretHint:'••••',authConfig:{}};delete c.secret;connections.push(c);result=c;}
  else if(p==='/connections') result={items:connections};
  else if(p===`/plugins/instances/${id}` && method==='PUT'){assert.equal(body.expectedVersion,inst.version);inst={...inst,...body,version:inst.version+1};result=inst;}
  else if(p===`/plugins/instances/${id}/qq/status`) result={enabled:false,account:{connectionBound:false,selfId:inst.config.selfId||null},health:{connectionState:'disconnected'},connection:{configured:false,listenHost:inst.config.listenHost,listenPort:inst.config.listenPort,wsPath:inst.config.wsPath,candidates:[]},connectionGuide:{listenHost:inst.config.listenHost,listenPort:inst.config.listenPort,wsPath:inst.config.wsPath,candidates:[{label:'仅本机',url:`ws://${inst.config.listenHost}:${inst.config.listenPort}${inst.config.wsPath}`,scope:'loopback'}],publicUrl:null,tls:{direct:'none',reverseProxyWss:true,note:''},tokenRequired:true,tokenConfigured:false,note:''}};
  else if(p===`/plugins/instances/${id}/qq/groups`) result={items:groups};
  else if(p===`/plugins/instances/${id}/qq/blocks`) result={items:[]};
  else if(p===`/plugins/instances/${id}/qq/onebot/test` && method==='POST') result={ok:true,status:'success',bot:{userId:'87654321',nickname:'测试机器人'},configuredSelfId:inst.config.selfId||'',selfIdMatches:!inst.config.selfId||inst.config.selfId==='87654321'};
  else if(p===`/plugins/instances/${id}/qq/onebot/friends`) result={ok:true,status:'success',items:[{userId:'12345678',nickname:'主人',remark:''}]};
  else if(p===`/plugins/instances/${id}/qq/onebot/groups`) result={ok:true,status:'success',items:[{groupId:'987654321',groupName:'测试群',memberCount:10,maxMemberCount:200}]};
  else if(p===`/plugins/instances/${id}/qq/groups/987654321` && method==='PUT'){groups.push({group_id:'987654321',display_name:body.displayName,enabled:true,mode:body.mode});result={ok:true};}
  else if(p==='/channels/bindings' && method==='PUT'){bindings=[{id:'binding',plugin_instance_id:id,channel_key:body.channelKey,agent_id:body.agentId,enabled:true}];result={id:'binding'};}
  else if(p==='/channels/identities' && method==='POST'){identities=[{id:'identity',plugin_instance_id:id,external_user_id:body.externalUserId,user_id:user.id,user_name:user.username}];result={id:'identity'};}
  else if(p==='/capability-routes' && method==='POST'){routes.push({...body,id:'route-demo',taskType:null,version:1,primaryModel:null,fallbackChain:[],constraints:{},primaryParams:{}});result=routes.at(-1);}
  else if(p==='/capability-routes')result={items:routes};
  else if(p==='/capabilities')result={items:[]};
  else if(p==='/settings/active-provider')result={activeProviderId:null};
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(result)});
});
const base=process.env.UI_URL ?? 'http://pilgrim-ui.test';
const go=async p=>{await page.goto(base+p);await page.waitForTimeout(350);};
const screenshot= async name=>page.screenshot({path:`${dir}/${name}.png`,fullPage:true});
const overflow=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),'horizontal overflow');
await go('/chat');
console.log('Initial page:', (await page.locator('body').innerText()).slice(0,600), errors);
await page.getByText('今天去拍了晚霞，你想看看吗？').waitFor();
assert.equal(await page.getByText('[来源：AI生成', {exact:false}).filter({visible:true}).count(),0);
await screenshot('desktop-chat'); await overflow();
const menu=page.locator('[data-message-id="01a29dc2-1234-4567-8910-abcdeffedcba"]').getByLabel('消息操作');
await menu.hover();await menu.click();
await page.locator('[data-message-id="01a29dc2-1234-4567-8910-abcdeffedcba"]').getByText('消息详情',{exact:true}).click();
assert.ok(await page.getByText('消息 ID：01a29dc2-1234-4567-8910-abcdeffedcba').isVisible());
await go('/plugins');
await page.locator('.feature-card').filter({hasText:'QQ插件'}).first().getByRole('button',{name:'打开',exact:true}).click();
await page.getByRole('dialog').getByText('QQ插件',{exact:true}).first().waitFor();
await page.getByTestId('qq-connection-wizard').waitFor();
await page.getByRole('button',{name:'连接账号',exact:true}).click();
await screenshot('desktop-qq-connection');
await page.getByLabel('OneBot HTTP 地址').fill('http://127.0.0.1:3000');
await page.getByLabel('Access Token').fill('FAKE-MOCK-TOKEN');
await page.getByRole('button',{name:'保存并测试'}).click();
await page.getByText('连接已保存并验证到 OneBot 机器人账号',{exact:false}).waitFor();
assert.ok(received.some(x=>x.p==='/connections'&&x.body.secret==='FAKE-MOCK-TOKEN'));
assert.ok(received.some(x=>x.p===`/plugins/instances/${id}`&&x.body.platformBinding?.connectionId));
assert.equal(JSON.stringify(inst.config).includes('FAKE-MOCK-TOKEN'),false);
assert.equal(JSON.stringify(inst.platformBinding).includes('FAKE-MOCK-TOKEN'),false);
await page.getByRole('button',{name:'去绑定',exact:true}).click();
await page.getByRole('button',{name:'保存伙伴绑定'}).click();
await page.getByText('伙伴绑定已保存。',{exact:true}).waitFor();
assert.equal(bindings[0].channel_key,'qq:main');
await page.getByLabel('主人 QQ 号').fill('12345678');
await page.getByRole('button',{name:'绑定主人 QQ'}).click();
await page.getByText('主人 QQ 已绑定',{exact:false}).waitFor();
assert.equal(identities[0].external_user_id,'12345678');
await page.getByRole('tab', { name: '高级设置', exact: true }).click();
await page.getByLabel('机器人 QQ 号').fill('87654321');
await page.getByRole('button',{name:'保存监听设置'}).click();
await page.getByText('监听地址与机器人 QQ 号已保存',{exact:false}).waitFor();
assert.equal(inst.config.selfId,'87654321');
assert.equal(inst.enabled,false);
await screenshot('desktop-qq');await overflow();
await page.getByTestId('modal-close').click();
await page.waitForTimeout(200);
await go('/settings');
await page.getByText('模型服务商',{exact:true}).waitFor();await screenshot('desktop-models');await overflow();
await page.getByLabel('选择服务商').selectOption(connection.id);
await page.getByRole('button',{name:'保存默认服务'}).click();
await page.getByText('默认模型用途已保存',{exact:true}).waitFor();
assert.equal(routes[0].primaryConnectionId,connection.id);assert.equal(routes[0].isDefault,true);
await page.getByRole('button',{name:'添加服务商'}).click();
await page.getByLabel('显示名称',{exact:false}).first().fill('新模型服务');
await page.getByLabel('Base URL').fill('https://example.invalid/v1');
await page.getByLabel('API Key / Secret').fill('MOCK');
await page.getByLabel('对话模型名').fill('chat-demo');
await page.getByRole('button',{name:'创建连接',exact:true}).click();
await page.getByText('服务商已添加。请在「模型用途」中选择它作为默认服务。').waitFor();
assert.ok(received.some(x=>x.p==='/connections'&&x.body.displayName==='新模型服务'&&/^model-/.test(x.body.connectionKey)));
await page.setViewportSize({width:390,height:844});
for(const [p,n] of [['/chat','mobile-chat'],['/settings','mobile-models'],['/plugins','mobile-plugins']]){
  await go(p); await overflow(); await screenshot(n);
}
await page.locator('.feature-card').filter({hasText:'QQ插件'}).first().getByRole('button',{name:'打开',exact:true}).click();
await page.getByRole('dialog').getByRole('button',{name:/^(连接账号|修改)$/}).first().click();
await page.getByLabel('OneBot HTTP 地址').waitFor();await overflow();await screenshot('mobile-qq');
assert.deepEqual(errors,[]);
console.log('PASS: mock chat metadata/menu, QQ credential + binding + config persistence, model default and auto-ID, desktop/mobile overflow, no page errors');
await browser.close();
