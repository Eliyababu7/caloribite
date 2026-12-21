import type { FoodLogEnvelope } from "./foodLogStorage";
import { FoodLogSyncError, parseServerFoodLog, sameFood, sameImmutableFood, serverFood, type ServerFoodLog } from "./foodLogSyncTypes";

// Merge individual immutable records into the latest envelope. Existing order,
// pending additions and terminal local deletion overlays are retained.
export function mergeFoodLogChanges(latest: FoodLogEnvelope, rows: readonly ServerFoodLog[]): FoodLogEnvelope {
  const entries = [...latest.entries];
  const byId = new Map(entries.map((entry, index) => [entry.food.id, index]));
  const deleted = new Set(latest.tombstones);
  const canonicalConflicts = new Map(latest.compatibility?.canonicalConflicts?.map(item => [item.entryId, item]));
  let conflicts = latest.compatibility?.conflicts ?? [];
  for (const row of rows) {
    if (row.deleted_at !== null) deleted.add(row.id);
    const index = byId.get(row.id);
    if (index !== undefined) {
      const entry = entries[index];
      const priorConflict = canonicalConflicts.get(row.id);
      if (priorConflict && priorConflict.row.server_revision >= row.server_revision) continue;
      if (entry.server && entry.server.server_revision >= row.server_revision) continue;
      if (priorConflict || !(latest.compatibility ? sameImmutableFood : sameFood)(entry.food, serverFood(row))) {
        const localOperation = priorConflict?.localOperation ?? latest.outbox.find(op => op.entryId === row.id && op.kind === "create");
        // Only the explicitly rejected local creation is an identity conflict.
        // Illegal changes to an established canonical snapshot still fail closed.
        if (!latest.compatibility || !localOperation || entry.server) throw new FoodLogSyncError(latest.compatibility ? "malformed" : "conflict");
        canonicalConflicts.set(row.id, { entryId: row.id, row: parseServerFoodLog(row, latest.userId), localOperation });
        conflicts = [...conflicts.filter(c => c.operationId !== localOperation.id),
          { entryId: row.id, operationId: localOperation.id, kind: "identity" }];
        continue;
      }
      // Preserve local snapshot spellings and migration metadata exactly.
      entries[index] = { ...entry, food: latest.compatibility ? { ...entry.food, mealType: row.meal_type as typeof entry.food.mealType } : entry.food, server: row };
    } else {
      byId.set(row.id, entries.length);
      entries.push({ food: serverFood(row), legacyId: null, server: row });
    }
    if (row.deleted_at !== null) deleted.add(row.id);
  }
  return { ...latest, entries, tombstones: [...deleted], ...(latest.compatibility ? {
    compatibility: { ...latest.compatibility, canonicalConflicts: [...canonicalConflicts.values()], conflicts: conflicts.filter(c =>
      c.kind === "identity" || !deleted.has(c.entryId) ||
      latest.outbox.some(op => op.id === c.operationId && op.kind === "create")), moves: latest.compatibility.moves.map(move =>
      deleted.has(move.entryId) ? { ...move, outcome: "deleted" as const } : move) },
  } : {}) };
}
