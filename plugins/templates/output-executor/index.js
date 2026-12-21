import { definePlugin } from './sdk/index.js';

const EXPRESSIONS = new Set(['happy', 'smile', 'sad', 'thinking', 'surprised', 'apologetic', 'calm', 'excited']);
const plugin = definePlugin({
  initialize: () => ({ protocolVersion: 1, apiVersion: '1', pluginId: 'template-output-executor', version: '1.0.0' }),
  configure: () => ({ ok: true }),
  health: () => ({ ok: true }),
  async execute(params) {
    const action = params?.action ?? params?.actionKind;
    if (action !== 'expression.play') return { status: 'failed', errorCode: 'POLICY_DENIED', outputSummary: { reason: '未声明动作' } };
    const payload = params?.payload ?? {};
    const expression = String(payload.expression ?? 'calm');
    if (!EXPRESSIONS.has(expression)) return { status: 'failed', errorCode: 'VALIDATION_ERROR', outputSummary: { reason: '未知表情' } };
    const intensity = Math.min(1, Math.max(0, Number(payload.intensity ?? 1)));
    const durationMs = Math.min(30000, Math.max(500, Number(payload.durationMs ?? 2000)));
    // 动作仍由宿主策略与执行网关决定；此处只给出本地模拟结果，不返回任何可执行 UI 描述。
    return { status: 'succeeded', outputSummary: { expression, intensity, durationMs, simulated: true } };
  },
  shutdown: () => ({ ok: true }),
});
void plugin;