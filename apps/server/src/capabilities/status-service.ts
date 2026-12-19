import { query } from '../db/pool.js';
import type { CapabilityDescriptorDTO, CapabilityKey } from '@companion/contracts';
import { listCapabilityDescriptors } from './registry.js';
import { adapterSupportsCapability } from '../connections/connection-service.js';
import { listOperationDescriptors } from '../operations/operation-service.js';

interface RouteSummaryRow {
  id: string;
  route_name: string;
  capability_key: string;
  task_type: string | null;
  primary_connection_id: string;
  primary_model: string | null;
  is_default: boolean;
  enabled: boolean;
  connection_key: string | null;
  connection_display_name: string | null;
  connection_adapter: string | null;
  connection_enabled: boolean | null;
  connection_deleted_at: Date | null;
  declared_capabilities: unknown;
}

/** GET /api/capabilities：返回首版 5 个能力描述符、默认路由摘要与可用状态。 */
export async function listCapabilityStatuses(tenantId: string): Promise<CapabilityDescriptorDTO[]> {
  const { rows } = await query<RouteSummaryRow>(
    `SELECT r.id, r.route_name, r.capability_key, r.task_type, r.primary_connection_id,
            r.primary_model, r.is_default, r.enabled,
            c.connection_key, c.display_name AS connection_display_name, c.adapter AS connection_adapter,
            c.enabled AS connection_enabled, c.deleted_at AS connection_deleted_at,
            c.declared_capabilities
     FROM capability_routes r
     LEFT JOIN connections c ON c.id = r.primary_connection_id
     WHERE r.tenant_id=$1 AND r.deleted_at IS NULL
     ORDER BY r.capability_key, r.is_default DESC, r.updated_at DESC`,
    [tenantId],
  );
  const core = listCapabilityDescriptors().map((desc) => {
    const routes = rows.filter((r) => r.capability_key === desc.capabilityKey);
    const defaults = routes.filter((r) => r.is_default && r.enabled);
    const chosen =
      defaults.find((r) => r.task_type === 'conversation') ??
      defaults.find((r) => r.task_type === null) ??
      defaults[0] ??
      null;
    const connUsable = (r: RouteSummaryRow | null): boolean => {
      if (!r || !r.connection_key || !r.connection_adapter) return false;
      const caps = Array.isArray(r.declared_capabilities) ? (r.declared_capabilities as string[]) : [];
      return (
        r.enabled === true &&
        r.connection_enabled === true &&
        r.connection_deleted_at === null &&
        caps.includes(desc.capabilityKey) &&
        adapterSupportsCapability(r.connection_adapter, desc.capabilityKey)
      );
    };
    const available = defaults.some((r) => connUsable(r));
    let defaultRoute: CapabilityDescriptorDTO['defaultRoute'] = null;
    if (chosen && chosen.connection_key && chosen.connection_adapter) {
      defaultRoute = {
        id: chosen.id,
        routeName: chosen.route_name,
        taskType: chosen.task_type,
        connectionId: chosen.primary_connection_id,
        connectionKey: chosen.connection_key,
        connectionDisplayName: chosen.connection_display_name ?? chosen.connection_key,
        adapter: chosen.connection_adapter,
        model: chosen.primary_model,
        enabled: connUsable(chosen),
      };
    }
    return {
      capabilityKey: desc.capabilityKey as CapabilityKey,
      schemaVersion: desc.schemaVersion,
      title: desc.title,
      description: desc.description,
      inputSchema: desc.inputSchema,
      outputSchema: desc.outputSchema,
      streaming: desc.streaming,
      consentScope: desc.consentScope,
      dataCategories: desc.dataCategories,
      allowedAdapters: desc.allowedAdapters,
      timeoutMs: desc.timeoutMs,
      costUnit: desc.costUnit,
      trustLevel: desc.trustLevel,
      configured: routes.length > 0,
      available,
      defaultRoute,
    };
  });
  const ops = await listOperationDescriptors(tenantId);
  return [...core, ...ops];
}