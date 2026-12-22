import { mapFoodLogMutation } from "../foodLogs/foodLogMutation";
export { mapFoodLogMutation } from "../foodLogs/foodLogMutation";
import type { Database } from "../../types/database";
import type { SyncEntry, FoodLogEnvelope } from "../foodLogs/foodLogStorage";
import { FoodLogSyncError, MAX_BATCH_BYTES, MAX_BATCH_SIZE, isRevision, isUuid, jsonBytes,
  ownerMatches, parseServerFoodLog, sameFood, sameImmutableFood, serverFood, type FoodLogOwner, type ServerFoodLog } from "../foodLogs/foodLogSyncTypes";
import type { PendingMealMove } from "../foodLogs/foodLogStorage";

type RpcNames = "apply_food_log_mutations" | "pull_food_log_changes" | "apply_food_log_mutations_v2" | "pull_food_log_changes_v2" | "move_food_log_meal_v2";
type RpcArgs = Database["public"]["Functions"][RpcNames]["Args"];
export type FoodLogsRpcClient = {
  rpc(name: RpcNames, args: RpcArgs): PromiseLike<{
    data: unknown; error: { code?: string; message?: string } | null; status: number;
  }>;
};
export type ReplayMutation = { operation: FoodLogEnvelope["outbox"][number]; entry: SyncEntry };
export type FoodLogPullPage = { changes: ServerFoodLog[]; watermark: number; nextCursor: number; hasMore: boolean };
export type FoodLogDispatchGuard = <T>(legacy: boolean, dispatch: () => Promise<T>) => Promise<T>;
export type FoodLogsRepository = {
  owner: FoodLogOwner;
  apply(batch: readonly ReplayMutation[]): Promise<ServerFoodLog[]>;
  pull(cursor: number, pageSize: number, watermark: number | null): Promise<FoodLogPullPage>;
  detectProtocol?: () => Promise<"legacy" | "v2">;
  selectProtocol?: (protocol: "legacy" | "v2") => void;
  setDispatchGuard?: (guard: FoodLogDispatchGuard) => void;
  startAuthorized?: <T>(dispatch: () => Promise<T>) => Promise<{ response: Promise<T> }>;
  move?: (intent: PendingMealMove) => Promise<{ outcome: NonNullable<PendingMealMove["outcome"]>; appliedRevision: number | null; row: ServerFoodLog | null }>;
};
function failure(code: string | undefined, status: number, message?: string): FoodLogSyncError {
  if (code === "42501" && message === "food_log_client_upgrade_required") return new FoodLogSyncError("upgrade-required");
  if (status === 401 || (code === "42501" && message === "authentication_required") || code === "PGRST301" || code === "PGRST302") return new FoodLogSyncError("authentication");
  if (code === "40001" || code === "23505") return new FoodLogSyncError("conflict");
  if (code?.startsWith("22") || code === "23514") return new FoodLogSyncError("validation");
  if (status === 0 || status === 408 || status === 429 || [502,503,504].includes(status) ||
      code === "PGRST000" || code === "57014" || code?.startsWith("08")) return new FoodLogSyncError("transport");
  return new FoodLogSyncError("database");
}
// No default client, environment reads, singleton or import of supabaseClient.
// A future explicit caller must supply the existing fixed-token client factory.
export function createFoodLogsRepository(
  owner: FoodLogOwner,
  accessToken: string,
  makeClient: (token: string) => FoodLogsRpcClient,
  currentOwner: () => FoodLogOwner | null,
  options: { versioned?: boolean } = {},
): FoodLogsRepository {
  if (!accessToken.trim() || !isUuid(owner.userId) || !Number.isSafeInteger(owner.generation) || owner.generation < 0) {
    throw new FoodLogSyncError("authentication");
  }
  const boundOwner = Object.freeze({ ...owner });
  const client = makeClient(accessToken);
  let protocol: "legacy" | "v2" = "legacy";
  let dispatchGuard: FoodLogDispatchGuard = (_legacy, dispatch) => dispatch();
  const guard = () => { if (!ownerMatches(currentOwner(), boundOwner)) throw new FoodLogSyncError("stale"); };
  async function rpc(name: RpcNames, args: RpcArgs): Promise<unknown> {
    guard();
    let response;
    try { response = await dispatchGuard(name === "apply_food_log_mutations" || name === "pull_food_log_changes", () => {
      guard(); return Promise.resolve(client.rpc(name, args));
    }); }
    catch (error) { guard(); if (error instanceof FoodLogSyncError) throw error; throw new FoodLogSyncError(error instanceof SyntaxError ? "malformed" : "transport"); }
    guard();
    if (!response || typeof response !== "object" || !Object.hasOwn(response, "data") ||
        !Object.hasOwn(response, "error") || !Number.isInteger(response.status) || response.status < 0 || response.status > 599 ||
        (response.error !== null && (typeof response.error !== "object" || Array.isArray(response.error) ||
          typeof response.error.code !== "string" || typeof response.error.message !== "string"))) {
      throw new FoodLogSyncError("malformed");
    }
    if (response.error || response.status < 200 || response.status >= 300) throw failure(response.error?.code, response.status, response.error?.message);
    return response.data;
  }
  const repository: FoodLogsRepository = {
    owner: boundOwner,
    async apply(batch) {
      guard();
      if (batch.length < 1 || batch.length > MAX_BATCH_SIZE) throw new FoodLogSyncError("validation");
      const mutations = batch.map(mapFoodLogMutation);
      if (jsonBytes(mutations) > MAX_BATCH_BYTES || new Set(batch.map(b => b.operation.id)).size !== batch.length) throw new FoodLogSyncError("validation");
      const data = await rpc(protocol === "v2" ? "apply_food_log_mutations_v2" : "apply_food_log_mutations", { p_mutations: mutations });
      guard();
      if (!Array.isArray(data) || data.length !== batch.length) throw new FoodLogSyncError("malformed");
      const rows = data.map(row => parseServerFoodLog(row, boundOwner.userId));
      const revisions = new Map<number, string>();
      const canonical = new Map<string, string>();
      rows.forEach((row, index) => {
        const request = batch[index];
        if (row.id !== request.entry.food.id || (request.operation.kind === "delete" && row.deleted_at === null) ||
            (!row.deleted_at && (!(protocol === "v2" ? sameImmutableFood : sameFood)(
              request.operation.payload ? serverFood({ ...(request.operation.payload as any).snapshot,
                id: request.operation.entryId, client_created_at: (request.operation.payload as any).snapshot.client_created_at } as ServerFoodLog) : request.entry.food, serverFood(row)) ||
              row.legacy_local_id !== ((mutations[index] as any).snapshot.legacy_local_id) ||
              row.originating_device_id !== ((mutations[index] as any).snapshot.originating_device_id))) ||
            (revisions.has(row.server_revision) && revisions.get(row.server_revision) !== row.id)) throw new FoodLogSyncError("malformed");
        if (canonical.has(row.id) && canonical.get(row.id) !== JSON.stringify(row)) throw new FoodLogSyncError("malformed");
        canonical.set(row.id, JSON.stringify(row));
        revisions.set(row.server_revision, row.id);
      });
      return rows;
    },
    async pull(cursor, pageSize, watermark) {
      guard();
      if (!isRevision(cursor) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_BATCH_SIZE ||
          (watermark !== null && (!isRevision(watermark) || watermark < cursor))) throw new FoodLogSyncError("validation");
      const data = await rpc(protocol === "v2" ? "pull_food_log_changes_v2" : "pull_food_log_changes", { p_after_revision: cursor, p_page_size: pageSize,
        ...(watermark === null ? {} : { p_watermark: watermark }) });
      guard();
      const page = data as Record<string, unknown> | null;
      if (!page || typeof page !== "object" || Array.isArray(page) ||
          Object.keys(page).sort().join() !== "changes,has_more,next_cursor,watermark" ||
          !Array.isArray(page.changes) || page.changes.length > pageSize ||
          !isRevision(page.watermark) || page.watermark < cursor ||
          (watermark !== null && page.watermark !== watermark) || typeof page.has_more !== "boolean" ||
          !isRevision(page.next_cursor)) throw new FoodLogSyncError("malformed");
      const rows = page.changes.map(row => parseServerFoodLog(row, boundOwner.userId));
      const ids = new Set<string>(); let last = cursor;
      for (const row of rows) {
        if (ids.has(row.id) || row.server_revision <= last || row.server_revision > page.watermark) throw new FoodLogSyncError("malformed");
        ids.add(row.id); last = row.server_revision;
      }
      if (page.has_more ? rows.length !== pageSize || page.next_cursor !== last || last <= cursor || last >= page.watermark
        : page.next_cursor !== page.watermark) throw new FoodLogSyncError("malformed");
      return { changes: rows, watermark: page.watermark, nextCursor: page.next_cursor, hasMore: page.has_more };
    },
  };
  if (options.versioned) {
    repository.setDispatchGuard = guard => { dispatchGuard = guard; };
    repository.selectProtocol = selected => { protocol = selected; };
    repository.detectProtocol = async () => {
      guard();
      let response;
      try { response = await dispatchGuard(false, () => { guard(); return Promise.resolve(client.rpc("pull_food_log_changes_v2", { p_after_revision: 0, p_page_size: 1 })); }); }
      catch (error) { guard(); if (error instanceof FoodLogSyncError) throw error; throw new FoodLogSyncError("transport"); }
      guard();
      if (response?.status === 404 && response.error?.code === "PGRST202" &&
          /^Could not find the function public\.pull_food_log_changes_v2\(/.test(response.error.message ?? "")) return "legacy";
      if (response?.error) throw failure(response.error.code, response.status, response.error.message);
      // Validate the probe through the same strict page validator without a
      // second dispatch. Invalid success responses never confirm support.
      const probe = createFoodLogsRepository(boundOwner, accessToken, () => ({ rpc: async () => response }), currentOwner);
      await probe.pull(0, 1, null);
      return "v2";
    };
    repository.move = async intent => {
      if (protocol !== "v2") throw new FoodLogSyncError("unsupported");
      if (intent.expectedRevision === null) throw new FoodLogSyncError("validation");
      const result = await rpc("move_food_log_meal_v2", { p_id: intent.entryId, p_mutation_id: intent.id,
        p_expected_revision: intent.expectedRevision, p_meal_type: intent.mealType }) as Record<string, unknown>;
      if (!result || Object.keys(result).sort().join() !== "applied_revision,mutation_id,outcome,row" ||
        result.mutation_id !== intent.id || !["applied", "noop", "conflict", "missing", "deleted"].includes(result.outcome as string) ||
        !(result.applied_revision === null || (isRevision(result.applied_revision) && result.applied_revision > 0))) throw new FoodLogSyncError("malformed");
      const row = result.row === null ? null : parseServerFoodLog(result.row, boundOwner.userId);
      if ((row && row.id !== intent.entryId) || ((result.outcome === "applied" || result.outcome === "noop" || result.outcome === "deleted") && !row) ||
          (row && result.applied_revision !== null && row.server_revision < (result.applied_revision as number)) ||
          (result.outcome === "deleted" && !row?.deleted_at) ||
          (result.outcome === "applied" && (result.applied_revision === null || (result.applied_revision as number) <= intent.expectedRevision)) ||
          (result.outcome === "noop" && result.applied_revision !== intent.expectedRevision)) throw new FoodLogSyncError("malformed");
      return { outcome: result.outcome as NonNullable<PendingMealMove["outcome"]>, appliedRevision: result.applied_revision as number | null, row };
    };
  }
  return repository;
}
