#!/usr/bin/env node
// M15.5.2 收尾：Mihomo 可选部署配置静态安全审计；真实 Docker/真实订阅不可用时明确记录 BLOCKED。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const composePath = path.join(root, 'deploy/mihomo/docker-compose.yml');
const configPath = path.join(root, 'deploy/mihomo/config.example.yaml');
const readmePath = path.join(root, 'deploy/mihomo/README.md');
const compose = fs.existsSync(composePath) ? fs.readFileSync(composePath, 'utf8') : '';
const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';

const checks = [];
function check(name, pass, detail) {
  checks.push({ name, status: pass ? 'PASS' : 'FAIL', detail });
}

check('files-exist', Boolean(compose && config && readme), { compose: Boolean(compose), config: Boolean(config), readme: Boolean(readme) });
check('no-privileged', !/^\s*privileged\s*:/m.test(compose) && !/\bprivileged\s*:\s*true\b/.test(compose), 'compose 不得启用 privileged');
check('no-docker-socket', !compose.includes('/var/run/docker.sock') && !compose.includes('/run/docker.sock') && !compose.includes('docker.sock'), 'compose 不得挂载 Docker socket');
check('read-only-rootfs', /^\s*read_only\s*:\s*true\s*$/m.test(compose), '根文件系统必须只读');
check('cap-drop-all', /cap_drop:\s*\n\s*-\s*ALL\b/.test(compose), '必须 drop ALL capabilities');
check('no-new-privileges', /no-new-privileges:true/.test(compose), '必须启用 no-new-privileges');
check('loopback-controller-port', /"127\.0\.0\.1:\$\{MIHOMO_CONTROLLER_PORT:-9090\}:9090"/.test(compose), '控制器端口仅发布到宿主机回环');
check('no-host-network', !/network_mode\s*:\s*host/.test(compose), '不得使用 host 网络');
check('config-fail-closed', /allow-lan:\s*false/.test(config) && /bind-address:\s*127\.0\.0\.1/.test(config) && /MATCH\s*,\s*REJECT/.test(config), '示例配置关闭 allow-lan、混合端口仅本机、未知流量 REJECT');
check('config-secret-placeholder', /secret:\s*"__REPLACE_WITH_A_LONG_RANDOM_SECRET__"/.test(config) && !/secret:\s*"(?!__REPLACE_WITH_A_LONG_RANDOM_SECRET__)[^"]{8,}"/.test(config), 'secret 必须是占位符而非真实密钥');
check('config-provider-example', /proxy-providers:/.test(config) && /subscription\.example\.invalid/.test(config), '示例订阅必须为不可路由示例域名');
check('docs-blocked-notice', /BLOCKED/.test(readme), '部署说明必须明确真实环境 BLOCKED 记录方式');

let dockerAvailable = false;
let dockerDetail = '';
try {
  execFileSync('docker', ['info'], { stdio: 'pipe', timeout: 5000 });
  dockerAvailable = true;
  dockerDetail = 'docker info 成功';
} catch (err) {
  dockerDetail = String(err?.stderr?.toString?.() || err?.message || 'docker unavailable').split('\n')[0].slice(0, 200);
}
const realConfigPath = path.join(root, 'deploy/mihomo/config.yaml');
const hasRealConfig = fs.existsSync(realConfigPath) && !fs.readFileSync(realConfigPath, 'utf8').includes('__REPLACE_WITH_A_LONG_RANDOM_SECRET__');
const runtimeChecks = [
  {
    name: 'real-docker-container', status: dockerAvailable ? (process.env.MIHOMO_REAL_VERIFY === '1' && hasRealConfig ? 'BLOCKED' : 'BLOCKED') : 'BLOCKED',
    detail: dockerAvailable ? '检测到 Docker，但当前阶段无真实订阅授权，未启动容器' : `Docker 不可用：${dockerDetail}`,
  },
  {
    name: 'real-subscription-pull', status: 'BLOCKED',
    detail: '无真实兼容订阅授权；客户端解析/管理能力由本地受控控制器夹具验证，不代表真实订阅验收',
  },
  {
    name: 'real-node-switch-and-failover', status: 'BLOCKED',
    detail: '无真实 Mihomo 容器与真实节点凭据；由本地 mock 控制器验证协议与故障状态，不代表真实网络切换验收',
  },
];

const staticPass = checks.every((c) => c.status === 'PASS');
const result = {
  timestamp: new Date().toISOString(),
  staticPass,
  checks,
  runtimeChecks,
  status: staticPass ? 'PASS_STATIC_BLOCKED_REAL_ENV' : 'FAIL',
  note: '静态配置审计通过；真实 Docker/Mihomo 容器、真实订阅授权均未提供，已明确记录 BLOCKED，不伪造真实通过结果。',
};
const outDir = path.join(root, 'docs/progress');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'm15.5.2-mihomo-deployment-verify.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(staticPass ? 0 : 1);
