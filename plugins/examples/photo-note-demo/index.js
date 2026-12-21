import { definePlugin } from './sdk/index.js';
import { processPhotoNote } from './lib/handler.js';

const plugin = definePlugin({
  initialize: () => ({ protocolVersion: 1, apiVersion: '1', pluginId: 'photo-note-demo', version: '1.0.0' }),
  configure: () => ({ ok: true }),
  health: () => ({ ok: true, details: { kind: 'input_processor', realSandboxRequiredForEnable: true } }),
  async process(params) {
    return processPhotoNote(params, plugin);
  },
  shutdown: () => ({ ok: true }),
});
void plugin;