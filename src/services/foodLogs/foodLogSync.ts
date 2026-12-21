import type { createFoodLogStorage, FoodLogEnvelope } from "./foodLogStorage";
import { mergeFoodLogChanges } from "./foodLogReconciliation";
import { FoodLogSyncError, MAX_BATCH_BYTES, MAX_BATCH_SIZE, isRevision, jsonBytes,
  ownerMatches, type FoodLogOwner, type FoodLogSyncFailureKind } from "./foodLogSyncTypes";
import { mapFoodLogMutation, type FoodLogsRepository, type ReplayMutation } from "../supabase/foodLogsRepository";
import type { createCompatibleFoodLogStorage } from "./compatibleFoodLogStorage";

type Store = Pick<ReturnType<typeof createFoodLogStorage>, "update"> & Partial<Pick<ReturnType<typeof createCompatibleFoodLogStorage>, "dispatchRpc">>;
export type FoodLogSyncResult =
  | { status: "complete" | "bounded" | "stale" }
  | { status: "paused"; kind: FoodLogSyncFailureKind; operationIds: string[] };

function replayBatch(envelope: FoodLogEnvelope, size: number): ReplayMutation[] {
  const entries = new Map(envelope.entries.map(entry => [entry.food.id, entry]));
  const batch: ReplayMutation[] = [];
  let bytes = 2; // JSON array brackets.
  const blocked = new Set(envelope.compatibility?.conflicts.map(c => c.entryId));
  const rejected = new Set(envelope.compatibility?.conflicts.map(c => c.operationId));
  // A local delete must never target a different canonical food with the same ID.
  const collisions = new Set(envelope.compatibility?.canonicalConflicts?.map(item => item.entryId));
  // A rejected creation may indicate an ID collision before the next pull.
  for (const op of envelope.outbox) {
    if (op.kind === "create" && rejected.has(op.id)) collisions.add(op.entryId);
  }
  const eligible = envelope.outbox.filter(op => !collisions.has(op.entryId) && !rejected.has(op.id) && (op.kind === "delete" || !blocked.has(op.entryId)));
  if (envelope.compatibility) return eligible.slice(0, 1)
    .map(operation => ({ operation, entry: entries.get(operation.entryId)! }));
  for (const operation of eligible.slice(0, size)) {
    const entry = entries.get(operation.entryId);
    if (!entry) throw new FoodLogSyncError("storage");
    const candidate = { operation, entry };
    const candidateBytes = jsonBytes(mapFoodLogMutation(candidate)) + (batch.length ? 1 : 0);
    if (bytes + candidateBytes > MAX_BATCH_BYTES) {
      if (batch.length === 0) throw new FoodLogSyncError("validation");
      break;
    }
    batch.push(candidate);
    bytes += candidateBytes;
  }
  return batch;
}
function pullPosition(envelope: FoodLogEnvelope) {
  const raw = envelope.pull.cursor;
  const cursor = raw === null ? 0 : /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN;
  const watermark = envelope.pull.watermark ?? null;
  if (!isRevision(cursor) || (watermark !== null && (!isRevision(watermark) || watermark < cursor))) throw new FoodLogSyncError("storage");
  return { cursor, watermark };
}
// Explicit, bounded invocation only: no singleton, timers, subscriptions or UI.
export async function synchronizeFoodLogs(options: {
  repository: FoodLogsRepository;
  storage: Store;
  owner: FoodLogOwner;
  currentOwner: () => FoodLogOwner | null;
  batchSize?: number;
  maxReplayBatches?: number;
  maxPullPages?: number;
}): Promise<FoodLogSyncResult> {
  const { repository, storage, currentOwner } = options;
  const owner = { ...options.owner };
  const isCurrent = () => ownerMatches(currentOwner(), owner) && ownerMatches(repository.owner, owner);
  const guard = () => { if (!isCurrent()) throw new FoodLogSyncError("stale"); };
  const batchSize = options.batchSize ?? MAX_BATCH_SIZE;
  const replayLimit = options.maxReplayBatches ?? 10;
  const pageLimit = options.maxPullPages ?? 10;
  let operationIds: string[] = [];
  async function update(transform?: (latest: FoodLogEnvelope) => FoodLogEnvelope) {
    guard();
    let transformError: unknown;
    try {
      const envelope = await storage.update(owner.userId, isCurrent, latest => {
        guard();
        try { return transform ? transform(latest) : latest; }
        catch (error) { transformError = error; throw error; }
      });
      guard(); return envelope;
    } catch (error) {
      guard();
      if (error === transformError && error instanceof FoodLogSyncError) throw error;
      throw new FoodLogSyncError("storage");
    }
  }
  async function finalizeAcknowledgements() {
    return update(latest => {
      if (!latest.acknowledgements?.length) return latest;
      const ids = new Set(latest.acknowledgements.map(ack => ack.operationId));
      return { ...latest, outbox: latest.outbox.filter(op => !ids.has(op.id)), acknowledgements: [] };
    });
  }
  try {
    guard();
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE ||
        !Number.isInteger(replayLimit) || replayLimit < 0 || replayLimit > 100 ||
        !Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 100) throw new FoodLogSyncError("validation");
    let envelope = await finalizeAcknowledgements();
    guard();
    if (envelope.compatibility) {
      if (!storage.dispatchRpc || !repository.setDispatchGuard) throw new FoodLogSyncError("unsupported");
      repository.setDispatchGuard((legacy, dispatch) => storage.dispatchRpc!(owner.userId, isCurrent, legacy,
        () => repository.startAuthorized ? repository.startAuthorized(dispatch) : Promise.resolve({ response: dispatch() })));
      const c = envelope.compatibility;
      const protocol = c.v2Confirmed ? "v2" : await repository.detectProtocol?.();
      guard();
      envelope = await update(latest => protocol === "v2" ? { ...latest,
        compatibility: { ...latest.compatibility!, v2Confirmed: true, legacyForbidden: true } } : latest);
      const selected = envelope.compatibility!.v2Confirmed ? "v2" : protocol;
      if (!selected || (selected === "legacy" && envelope.compatibility!.legacyForbidden)) throw new FoodLogSyncError("unsupported");
      repository.selectProtocol?.(selected);
    }
    for (let i = 0; i < replayLimit && envelope.outbox.length; i++) {
      operationIds = envelope.outbox.slice(0, batchSize).map(op => op.id);
      const batch = replayBatch(envelope, envelope.compatibility ? 1 : batchSize);
      if (!batch.length) break;
      operationIds = batch.map(item => item.operation.id);
      guard();
      let rows;
      try { rows = await repository.apply(batch); }
      catch (error) {
        if (!envelope.compatibility || !(error instanceof FoodLogSyncError) || !["conflict", "validation"].includes(error.kind)) throw error;
        // Retry neither ambiguous batches nor rejected IDs automatically. Keep
        // unrelated entries moving by sending singleton batches in upgraded mode.
        envelope = await update(latest => ({ ...latest, compatibility: { ...latest.compatibility!,
          conflicts: [...latest.compatibility!.conflicts, ...batch.map(item => ({ operationId: item.operation.id,
            entryId: item.operation.entryId, kind: error.kind === "validation" ? "validation" as const : "mutation" as const }))] } }));
        continue;
      }
      guard();
      // First durably record receipts + canonical rows while retaining outbox.
      // A separate queued write can then remove only those acknowledged IDs.
      await update(latest => {
        const merged = mergeFoodLogChanges(latest, rows);
        const pending = new Set(latest.outbox.map(op => op.id));
        const receipts = new Map((latest.acknowledgements ?? []).map(ack => [ack.operationId, ack]));
        for (const item of batch) if (pending.has(item.operation.id)) {
          receipts.set(item.operation.id, { operationId: item.operation.id, entryId: item.operation.entryId });
        }
        return { ...merged, acknowledgements: [...receipts.values()] };
      });
      guard();
      envelope = await finalizeAcknowledgements();
      guard();
    }
    if (envelope.compatibility && repository.move) {
      // Snapshot IDs only. Each dispatch re-reads immutable intent and current
      // tombstones under storage coordination; newer intent is never rebased.
      const blockedEntries = new Set(envelope.compatibility.conflicts.map(c => c.entryId));
      const canonicalIds = new Set(envelope.entries.filter(entry => entry.server).map(entry => entry.food.id));
      const eligibleMoves = envelope.compatibility.moves.filter(move => {
        if (envelope.tombstones.includes(move.entryId)) return false;
        if (move.outcome) {
          if (move.outcome === "conflict" || move.outcome === "missing") blockedEntries.add(move.entryId);
          return false;
        }
        if (blockedEntries.has(move.entryId)) return false;
        blockedEntries.add(move.entryId); // Only the first unresolved intent per entry.
        return move.expectedRevision !== null || canonicalIds.has(move.entryId);
      });
      for (const captured of eligibleMoves.slice(0, replayLimit)) {
        envelope = await update();
        const pending = envelope.compatibility!.moves.find(move => move.id === captured.id);
        if (!pending || pending.outcome || envelope.tombstones.includes(pending.entryId) ||
            envelope.compatibility!.conflicts.some(c => c.entryId === pending.entryId) ||
            envelope.compatibility!.moves.some(move => move.entryId === pending.entryId && move.id !== pending.id &&
              envelope.compatibility!.moves.indexOf(move) < envelope.compatibility!.moves.indexOf(pending) &&
              (!move.outcome || move.outcome === "conflict" || move.outcome === "missing"))) continue;
        let intent = pending;
        if (intent.expectedRevision === null) {
          const intentId = intent.id;
          envelope = await update(latest => {
            const pending = latest.compatibility!.moves.find(move => move.id === intentId)!;
            const canonical = latest.entries.find(entry => entry.food.id === pending.entryId)?.server;
            if (pending.outcome || latest.tombstones.includes(pending.entryId) || !canonical) return latest;
            const ownCreation = canonical.last_mutation_id === pending.creationMutationId && canonical.meal_type === pending.baseMeal;
            return { ...latest, compatibility: { ...latest.compatibility!,
              moves: latest.compatibility!.moves.map(move => move.id === intentId ? ownCreation ?
                { ...move, expectedRevision: canonical.server_revision } : { ...move, outcome: "conflict" as const } : move),
              conflicts: ownCreation ? latest.compatibility!.conflicts : [...latest.compatibility!.conflicts,
                { operationId: intentId, entryId: pending.entryId, kind: "revision" as const }],
            } };
          });
          intent = envelope.compatibility!.moves.find(move => move.id === intentId)!;
          if (intent.outcome || intent.expectedRevision === null || envelope.tombstones.includes(intent.entryId)) continue;
        }
        let result;
        try { result = await repository.move(intent); }
        catch (error) {
          if (!(error instanceof FoodLogSyncError) || !["conflict", "validation"].includes(error.kind)) throw error;
          result = { outcome: "conflict" as const, row: null };
        }
        guard();
        envelope = await update(latest => {
          const merged = result.row ? mergeFoodLogChanges(latest, [result.row]) : latest;
          const outcome = merged.tombstones.includes(intent.entryId) ? "deleted" : result.outcome;
          return { ...merged, compatibility: { ...merged.compatibility!,
            moves: merged.compatibility!.moves.map(move => move.id === intent.id && move.outcome !== "deleted" ? { ...move, outcome } : move),
            conflicts: outcome === "conflict" || outcome === "missing" ? [...merged.compatibility!.conflicts.filter(c => c.operationId !== intent.id),
              { operationId: intent.id, entryId: intent.entryId, kind: "revision" }] : merged.compatibility!.conflicts,
          } };
        });
      }
    }
    operationIds = [];
    // Pulls remain useful even if a bounded replay leaves new operations queued.
    for (let i = 0; i < pageLimit; i++) {
      const position = pullPosition(envelope);
      guard();
      const page = await repository.pull(position.cursor, batchSize, position.watermark);
      guard();
      envelope = await update(latest => {
        const latestPosition = pullPosition(latest);
        // Another invocation may have advanced this cursor while RPC was pending.
        // Never overwrite its progress with a captured page; restart next run.
        if (latestPosition.cursor !== position.cursor || latestPosition.watermark !== position.watermark) throw new FoodLogSyncError("conflict");
        const merged = mergeFoodLogChanges(latest, page.changes);
        return { ...merged, pull: { ...latest.pull, cursor: String(page.nextCursor),
          watermark: page.hasMore ? page.watermark : null } };
      });
      guard();
      if (!page.hasMore) return { status: envelope.outbox.length || envelope.compatibility?.conflicts.length ||
        envelope.compatibility?.moves.some(move => !move.outcome || move.outcome === "conflict" || move.outcome === "missing") ? "bounded" : "complete" };
    }
    return { status: "bounded" };
  } catch (error) {
    if (isCurrent() && error instanceof FoodLogSyncError && error.kind === "upgrade-required") {
      await update(latest => latest.compatibility ? { ...latest, compatibility: { ...latest.compatibility, legacyForbidden: true } } : latest);
    }
    if (!isCurrent() || (error instanceof FoodLogSyncError && error.kind === "stale")) return { status: "stale" };
    return { status: "paused", kind: error instanceof FoodLogSyncError ? error.kind : "transport", operationIds };
  }
}
