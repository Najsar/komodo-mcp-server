/**
 * Server Tools
 *
 * Tools for listing, inspecting, applying (create-or-update), and deleting Komodo servers,
 * plus host-level operations (`komodo_server_action`) for batch container lifecycle,
 * Docker pruning, and resource deletion.
 *
 * @module tools/server
 */

import { defineTool, structured, z } from "mcp-server-framework";
import { Types } from "komodo_client";
import { PARAM_DESCRIPTIONS, ToolCategories, ToolScopes, config } from "../config/index.js";
import { AppErrorFactory } from "../errors/index.js";
import {
  serverApplyInputSchema,
  serverIdSchema,
  serverActionInputSchema,
  serverActionOutputSchema,
  serverListOutputSchema,
  serverInfoOutputSchema,
  serverStatsOutputSchema,
  applyResultSchema,
  deleteResultSchema,
  inlineFullInputSchema,
  paginationInputSchema,
} from "./schemas/index.js";
import {
  requireClient,
  requireKomodoPermission,
  requireKomodoCreatePermission,
  requireDestructiveConfirmation,
  wrapApiCall,
  paginate,
  LIST_ALL,
  wrapExecuteAndPoll,
  buildActionResult,
  extractUpdateId,
  renderServerList,
  renderServerInfo,
  renderServerStats,
  renderActionResult,
  buildApplyResult,
  buildDeleteResult,
  buildInfoResult,
  summarizeResource,
} from "../utils/index.js";

type ServerListItem = Types.ServerListItem;

// ============================================================================
// List
// ============================================================================

export const listServersTool = defineTool({
  name: "komodo_server_list",
  description:
    "List all servers registered in Komodo. Shows server name, ID, status (healthy/unhealthy/disabled), Periphery version, and region.",
  input: paginationInputSchema,
  output: serverListOutputSchema,
  annotations: { readOnlyHint: true },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.READ],
  handler: async (args, { abortSignal }) => {
    const komodo = requireClient();
    const servers = await wrapApiCall("listServers", () => komodo.client.read("ListServers", LIST_ALL), abortSignal);

    const allItems = servers.map((s: ServerListItem) => {
      const version = s.info.version && s.info.version.toLowerCase() !== "unknown" ? s.info.version : undefined;
      return {
        id: s.id,
        name: s.name,
        state: s.info.state,
        ...(version ? { version } : {}),
        ...(s.info.region ? { region: s.info.region } : {}),
      };
    });

    const { items, page } = paginate(allItems, args.cursor, args.page_size);
    const payload = { items: [...items], page };
    return structured(payload, { text: renderServerList(payload) });
  },
});

// ============================================================================
// Stats
// ============================================================================

export const getServerStatsTool = defineTool({
  name: "komodo_server_stats",
  description:
    "Get server health and cached system metrics: CPU, load average, memory, swap, disk usage and network counters. Check refresh_ts for freshness. Disabled or unhealthy servers return health only. Optionally include hardware and OS information.",
  input: z.object({
    server: serverIdSchema.describe(PARAM_DESCRIPTIONS.SERVER_ID_FOR_STATS),
    include_system: z.boolean().default(false).describe("Include hardware and OS information"),
  }),
  output: serverStatsOutputSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.READ],
  handler: async (args, { abortSignal }) => {
    const komodo = requireClient();
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Read);
    const state = await wrapApiCall(
      "getServerState",
      () => komodo.client.read("GetServerState", { server: args.server }),
      abortSignal,
    );
    const base = { server: args.server, status: state.status };
    if (state.status !== "Ok") {
      return structured(base, { text: renderServerStats(base) });
    }
    const metrics = await wrapApiCall(
      "getSystemStats",
      () => komodo.client.read("GetSystemStats", { server: args.server }),
      abortSignal,
    );
    const system = args.include_system
      ? await wrapApiCall(
          "getSystemInformation",
          () => komodo.client.read("GetSystemInformation", { server: args.server }),
          abortSignal,
        )
      : undefined;
    const payload = { ...base, metrics, ...(system ? { system } : {}) };
    return structured(payload, {
      text: renderServerStats(payload) + "\n\n" + JSON.stringify({ metrics, system }, null, 2),
    });
  },
});

export const getServerStatsHistoryTool = defineTool({
  name: "komodo_server_stats_history",
  description:
    "Read one page of historical system metrics. Page 0 is newest; follow next_page for older data. Timestamps are Unix milliseconds. Granularity is sample aggregation interval, not total time range.",
  input: z.object({
    server: serverIdSchema,
    granularity: z.nativeEnum(Types.Timelength).default(Types.Timelength.FiveMinutes),
    page: z.number().int().min(0).max(10000).default(0),
  }),
  output: z.object({
    server: z.string(),
    stats: z.array(z.unknown()),
    next_page: z.number().int().nullable().optional(),
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.READ],
  handler: async (args, { abortSignal }) => {
    const komodo = requireClient();
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Read);
    const result = await wrapApiCall(
      "getHistoricalServerStats",
      () =>
        komodo.client.read("GetHistoricalServerStats", {
          server: args.server,
          granularity: args.granularity,
          page: args.page,
        }),
      abortSignal,
    );
    const payload = { server: args.server, stats: result.stats, next_page: result.next_page };
    return structured(payload, { text: JSON.stringify(payload) });
  },
});

export const getServerProcessesTool = defineTool({
  name: "komodo_server_processes",
  description:
    "List top host processes by CPU or memory, including PID, name, CPU percent (100% per core), memory MB and disk read/write KB/s. Command arguments and executable paths are intentionally excluded.",
  input: z.object({
    server: serverIdSchema,
    sort_by: z.enum(["cpu", "memory"]).default("cpu"),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  output: z.object({
    server: z.string(),
    total: z.number().int(),
    processes: z.array(
      z.object({
        pid: z.number(),
        name: z.string(),
        cpu_perc: z.number(),
        mem_mb: z.number(),
        disk_read_kb: z.number(),
        disk_write_kb: z.number(),
      }),
    ),
  }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.READ],
  handler: async (args, { abortSignal }) => {
    const komodo = requireClient();
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Read);
    const result = await wrapApiCall(
      "listSystemProcesses",
      () => komodo.client.read("ListSystemProcesses", { server: args.server }),
      abortSignal,
    );
    const processes = [...result]
      .sort((a, b) => (args.sort_by === "memory" ? b.mem_mb - a.mem_mb : b.cpu_perc - a.cpu_perc))
      .slice(0, args.limit)
      .map(({ pid, name, cpu_perc, mem_mb, disk_read_kb, disk_write_kb }) => ({
        pid,
        name,
        cpu_perc,
        mem_mb,
        disk_read_kb,
        disk_write_kb,
      }));
    const payload = { server: args.server, total: result.length, processes };
    return structured(payload, { text: JSON.stringify(payload) });
  },
});

// ============================================================================
// Info / CRUD
// ============================================================================

export const getServerInfoTool = defineTool({
  name: "komodo_server_info",
  description: "Get Komodo server resource configuration. For system metrics and hardware, use komodo_server_stats.",
  input: z
    .object({
      server: serverIdSchema.describe(PARAM_DESCRIPTIONS.SERVER_ID),
    })
    .merge(inlineFullInputSchema),
  output: serverInfoOutputSchema,
  annotations: { readOnlyHint: true },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.READ],
  handler: async (args, { abortSignal, sessionId }) => {
    const komodo = requireClient();
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Read);
    const result = await wrapApiCall(
      "getServerInfo",
      () => komodo.client.read("GetServer", { server: args.server }),
      abortSignal,
    );
    const summary = { id: args.server, ...summarizeResource(result, args.server) };
    return buildInfoResult({
      result,
      summary,
      register: {
        ctx: { sessionId },
        name: `${args.server} (server info)`,
        ttlMs: config.MCP_RESOURCE_TTL_INFO,
        inlineFull: args.inline_full,
        description: `Full server resource for ${args.server}`,
      },
      render: (payload) => renderServerInfo(payload),
    });
  },
});

export const applyServerTool = defineTool({
  name: "komodo_server_apply",
  description: [
    "Create or update a Komodo Server (PATCH-style; safe to call repeatedly).",
    'action="create": new server. Required: name. Periphery agent must be reachable at config.address.',
    'action="update": existing server (`server` required). Only fields in `config` change.',
  ].join("\n"),
  input: serverApplyInputSchema,
  output: applyResultSchema,
  annotations: { idempotentHint: false },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.ADMIN],
  handler: async (args, { abortSignal }) => {
    const komodo = requireClient();
    if (args.action === "create") {
      requireKomodoCreatePermission("Server");
      if (!args.name) throw AppErrorFactory.validation.fieldRequired("name");
      const name = args.name;
      const result = await wrapApiCall(
        "createServer",
        // @type-variance — Zod-inferred optional fields (`T | undefined`) → SDK `Partial<ServerConfig>` (`T`).
        () =>
          komodo.client.write("CreateServer", {
            name,
            config: (args.config ?? {}) as Types._PartialServerConfig,
          }),
        abortSignal,
      );
      const built = buildApplyResult("create", "server", name, result);
      return structured(built.payload, { text: built.text });
    }
    if (!args.server) throw AppErrorFactory.validation.fieldRequired("server");
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Write);
    const server = args.server;
    const result = await wrapApiCall(
      "updateServer",
      // @type-variance — Zod-inferred optional fields (`T | undefined`) → SDK `Partial<ServerConfig>` (`T`).
      () =>
        komodo.client.write("UpdateServer", {
          id: server,
          config: args.config as Types._PartialServerConfig,
        }),
      abortSignal,
    );
    const built = buildApplyResult("update", "server", server, result);
    return structured(built.payload, { text: built.text });
  },
});

export const deleteServerTool = defineTool({
  name: "komodo_server_delete",
  description: "Delete (unregister) a server",
  input: z.object({
    server: serverIdSchema.describe(PARAM_DESCRIPTIONS.SERVER_ID),
  }),
  output: deleteResultSchema,
  annotations: { destructiveHint: true },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.ADMIN],
  handler: async (args, { abortSignal }) => {
    const komodo = requireClient();
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Write);
    await requireDestructiveConfirmation({ action: "delete", resourceType: "server", resourceId: args.server });
    const result = await wrapApiCall(
      "deleteServer",
      () => komodo.client.write("DeleteServer", { id: args.server }),
      abortSignal,
    );
    const built = buildDeleteResult("server", args.server, result);
    return structured(built.payload, { text: built.text });
  },
});

// ============================================================================
// Prune (host-level resource cleanup)
// ============================================================================

/**
 * Maps the `komodo_server_action` discriminator to the Komodo execute API name.
 * All targeted endpoints are host-scoped (single `{ server }` param), the
 * `delete_*` variants additionally require a `{ name }` param (validated at runtime).
 */
const SERVER_ACTION_API_MAP = {
  start_all_containers: "StartAllContainers",
  restart_all_containers: "RestartAllContainers",
  pause_all_containers: "PauseAllContainers",
  unpause_all_containers: "UnpauseAllContainers",
  stop_all_containers: "StopAllContainers",
  prune_containers: "PruneContainers",
  prune_images: "PruneImages",
  prune_volumes: "PruneVolumes",
  prune_networks: "PruneNetworks",
  prune_system: "PruneSystem",
  prune_docker_builders: "PruneDockerBuilders",
  prune_buildx: "PruneBuildx",
  delete_network: "DeleteNetwork",
  delete_image: "DeleteImage",
  delete_volume: "DeleteVolume",
} as const;

export const serverActionTool = defineTool({
  name: "komodo_server_action",
  description:
    "Host-level operations on a Komodo server: batch container lifecycle (start/restart/pause/unpause/stop all), Docker resource pruning (containers, images, volumes, networks, system, builders, buildx), or deletion of named networks/images/volumes. Destructive — frees disk space or stops workloads.",
  input: serverActionInputSchema,
  output: serverActionOutputSchema,
  annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
  _meta: { category: ToolCategories.SERVER },
  requiredScopes: [ToolScopes.ADMIN],
  handler: async (args, { abortSignal, reportProgress }) => {
    const komodo = requireClient();
    await requireKomodoPermission({ type: "Server", id: args.server }, Types.PermissionLevel.Execute);
    const apiAction = SERVER_ACTION_API_MAP[args.action];

    let params: Record<string, unknown>;
    if (args.action === "delete_network" || args.action === "delete_image" || args.action === "delete_volume") {
      if (!args.name) throw AppErrorFactory.validation.fieldRequired("name");
      params = { server: args.server, name: args.name };
    } else {
      params = { server: args.server };
    }

    // start/restart/pause/unpause_all are recoverable; stop-all, prune and delete are not.
    if (
      args.action === "stop_all_containers" ||
      args.action.startsWith("prune_") ||
      args.action.startsWith("delete_")
    ) {
      await requireDestructiveConfirmation({
        action: args.action.replace(/_/g, " "),
        resourceType: "server",
        resourceId: args.server,
        ...(args.name && { detail: `Target: "${args.name}"` }),
      });
    }

    const update = await wrapExecuteAndPoll(
      `${args.action} on server '${args.server}'`,
      // @sdk-constraint — SDK execute() type uses literal-keyed unions; runtime accepts mapped string
      () => komodo.client.execute(apiAction as "PruneContainers", params as unknown as Types.PruneContainers),
      abortSignal,
      reportProgress,
    );
    const payload = buildActionResult(update, args.action, "server", args.server, args.server);
    return structured(payload, {
      text: renderActionResult(payload, { updateId: extractUpdateId(update), logs: update.logs }),
    });
  },
});
