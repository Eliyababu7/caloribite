import type { Json } from "../../types/database";
import type { FoodLogEnvelope, SyncEntry } from "./foodLogStorage";
import { FoodLogSyncError, isUuid, validTimestamp, type ServerFoodLog } from "./foodLogSyncTypes";
import { parseLocalDateKey } from "../../utils/date";

type ReplayMutation = { operation: FoodLogEnvelope["outbox"][number]; entry: SyncEntry };
// Capture local bytes without applying server constraints: legacy diary entries
// remain usable even when a later explicit sync rejects their nutrition values.
export function captureFoodLogMutation({ operation, entry }: ReplayMutation): Json {
  const food = entry.food;
  return { id: food.id, mutation_id: operation.id, kind: operation.kind, snapshot: {
    food_name: food.foodName, calories: food.calories, protein: food.protein, carbs: food.carbs, fat: food.fat,
    meal_type: food.mealType, client_created_at: food.createdAt, logged_date: food.loggedDate,
    legacy_local_id: entry.legacyId ?? entry.server?.legacy_local_id ?? null,
    originating_device_id: entry.server?.originating_device_id ?? null,
  } };
}
export function mapFoodLogMutation({ operation, entry }: ReplayMutation): Json {
  if (operation.payload !== undefined) {
    const p = operation.payload as { id: string; mutation_id: string; kind: string; snapshot: Record<string, any> };
    if (!p || !p.snapshot || typeof p.snapshot !== "object" || Array.isArray(p.snapshot) ||
      p.id !== operation.entryId || p.mutation_id !== operation.id || p.kind !== operation.kind ||
      Object.keys(p).sort().join() !== "id,kind,mutation_id,snapshot") throw new FoodLogSyncError("validation");
    const s = p.snapshot;
    if (typeof s.food_name !== "string" || !(s.legacy_local_id === null || typeof s.legacy_local_id === "string") ||
        !(s.originating_device_id === null || isUuid(s.originating_device_id))) throw new FoodLogSyncError("validation");
    const mapped = mapFoodLogMutation({ operation: { id: operation.id, entryId: operation.entryId, kind: operation.kind },
      entry: { legacyId: s.legacy_local_id, server: { originating_device_id: s.originating_device_id } as ServerFoodLog,
        food: { id: p.id, foodName: s.food_name, calories: s.calories, protein: s.protein, carbs: s.carbs, fat: s.fat,
          mealType: s.meal_type, createdAt: s.client_created_at, loggedDate: s.logged_date } } });
    // Normalize keys for comparison while retaining the original frozen payload.
    if (JSON.stringify(Object.entries(s).sort()) !== JSON.stringify(Object.entries((mapped as any).snapshot).sort())) throw new FoodLogSyncError("validation");
    return JSON.parse(JSON.stringify(operation.payload));
  }
  const food = entry.food;
  if (!isUuid(food.id) || !isUuid(operation.id) || operation.entryId !== food.id ||
      !["create", "delete"].includes(operation.kind) || typeof food.foodName !== "string" || !food.foodName.trim() || [...food.foodName].length > 300 ||
      ![food.calories, food.protein, food.carbs, food.fat].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0) ||
      !["Breakfast", "Lunch", "Dinner", "Snack"].includes(food.mealType) ||
      parseLocalDateKey(food.loggedDate) === null || !validTimestamp(food.createdAt) ||
      (entry.server?.originating_device_id != null && !isUuid(entry.server.originating_device_id))) {
    throw new FoodLogSyncError("validation");
  }
  return captureFoodLogMutation({ operation, entry });
}
