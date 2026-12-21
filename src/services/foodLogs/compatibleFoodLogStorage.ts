import { isMealType } from "../../utils/meal";
import type { FoodLog } from "../../types/food";
import { createFoodLogStorage, foodLogSyncKey, legacyFoodLogKey, parseEnvelope,
  visibleFoodLogs, type FoodLogEnvelope } from "./foodLogStorage";
import { nativeFoodLogCoordination, type FoodLogCoordination } from "./foodLogCoordination";
import { FoodLogSyncError, isRevision, isUuid, parseServerFoodLog } from "./foodLogSyncTypes";
import { captureFoodLogMutation } from "./foodLogMutation";

type Storage = { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> };
const queues = new Map<string, Promise<unknown>>();
export const compatibleFoodLogKey = (user: string) => `caloribite_food_log_sync_v2:user:${user}`;
export const retirementMarker = (user: string) => JSON.stringify({ version: 2, userId: user, retiredTo: compatibleFoodLogKey(user) });
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
export type FoodLogRecoveryIssue = { code: "legacy-identity-ambiguous"; legacyKey: string; upgradedKey: string; action: string };
export class FoodLogRecoveryRequiredError extends Error {
  readonly recovery: FoodLogRecoveryIssue;
  constructor(user: string) {
    const action = "Close older CaloriBite tabs. Both diary copies are preserved. Export both copies and choose the authoritative import before resuming; retrying alone will not resolve this.";
    super(action); this.name = "FoodLogRecoveryRequiredError";
    this.recovery = { code: "legacy-identity-ambiguous", legacyKey: foodLogSyncKey(user), upgradedKey: compatibleFoodLogKey(user), action };
  }
}

// Identity proof is the exact source-byte sequence and its import occurrence
// ordinal, NOT matching meals by names/nutrients. Duplicate occurrences stay
// distinct. Only an untouched, never-published staged import may be superseded.
function adoptV1ArrayImport(staged: FoodLogEnvelope, latest: FoodLogEnvelope, legacy: string | null): boolean {
  const c = staged.compatibility!, original = c.recovery[0];
  if (c.retired || c.v2Confirmed || c.legacyForbidden || c.moves.length || c.conflicts.length ||
      c.recovery.length !== 1 || original.sync !== null || original.legacy === null || original.legacy !== legacy ||
      staged.tombstones.length || staged.acknowledgements?.length || staged.entries.some(e => e.server)) return false;
  let source: unknown;
  try { source = JSON.parse(original.legacy); } catch { return false; }
  if (!Array.isArray(source) || staged.entries.length !== source.length || staged.migration.importedCount !== source.length ||
      latest.migration.importedCount !== source.length || staged.outbox.length !== source.length) return false;
  const imports = latest.entries.filter(entry => entry.legacyId !== null);
  if (imports.length !== source.length) return false;
  return source.every((food, index) => {
    if (!food || typeof food !== "object" || typeof food.id !== "string") return false;
    const first = staged.entries[index], second = imports[index];
    return first.legacyId === food.id && second.legacyId === food.id &&
      JSON.stringify({ ...first.food, id: food.id }) === JSON.stringify(food) &&
      JSON.stringify({ ...second.food, id: food.id }) === JSON.stringify(food) &&
      staged.outbox[index].kind === "create" && staged.outbox[index].entryId === first.food.id;
  });
}

function freezeOperations(e: FoodLogEnvelope) {
  return { ...e, outbox: e.outbox.map(operation => operation.payload !== undefined ? operation : {
    ...operation, payload: captureFoodLogMutation({ operation, entry: e.entries.find(entry => entry.food.id === operation.entryId)! }),
  }) };
}
export function parseCompatibleEnvelope(raw: string, user: string): FoodLogEnvelope {
  const wrapper = JSON.parse(raw);
  if (wrapper?.version !== 2) throw Error("Unsupported upgraded diary");
  const e = parseEnvelope(JSON.stringify(wrapper.diary), user);
  const c = e.compatibility;
  if (!c || typeof c.retired !== "boolean" || typeof c.v2Confirmed !== "boolean" || typeof c.legacyForbidden !== "boolean" ||
      !Array.isArray(c.recovery) || !c.recovery.length || !Array.isArray(c.moves) || !Array.isArray(c.conflicts) ||
      c.recovery.some(r => !r || !(r.sync === null || typeof r.sync === "string") || !(r.legacy === null || typeof r.legacy === "string") ||
        (r.staged !== undefined && typeof r.staged !== "string"))) throw Error("Invalid diary compatibility state");
  const ids = new Set(e.outbox.map(op => op.id));
  for (const m of c.moves) {
    if (!isUuid(m.id) || ids.has(m.id) || !e.entries.some(entry => entry.food.id === m.entryId) ||
        !["Breakfast", "Lunch", "Dinner", "Snack"].includes(m.mealType) ||
        (m.expectedRevision === null ? !isUuid(m.creationMutationId) || !["Breakfast", "Lunch", "Dinner", "Snack"].includes(m.baseMeal!) : !isRevision(m.expectedRevision) || m.expectedRevision < 1) ||
        (m.outcome !== undefined && !["applied", "noop", "conflict", "missing", "deleted"].includes(m.outcome))) throw Error("Invalid meal intent");
    ids.add(m.id);
  }
  if (c.canonicalConflicts !== undefined && !Array.isArray(c.canonicalConflicts)) throw Error("Invalid canonical conflicts");
  const canonicalIds = new Set<string>();
  for (const item of c.canonicalConflicts ?? []) {
    const canonical = parseServerFoodLog(item.row, user), op = item.localOperation;
    if (canonicalIds.has(item.entryId) || canonical.id !== item.entryId || !e.entries.some(entry => entry.food.id === item.entryId) ||
      !op || !isUuid(op.id) || op.kind !== "create" || op.entryId !== item.entryId || !op.payload ||
      typeof op.payload !== "object" || Array.isArray(op.payload) || op.payload.id !== item.entryId || op.payload.mutation_id !== op.id) throw Error("Invalid canonical conflict snapshot");
    canonicalIds.add(item.entryId);
  }
  for (const conflict of c.conflicts) if ((!ids.has(conflict.operationId) && !c.canonicalConflicts?.some(item => item.localOperation.id === conflict.operationId)) ||
    !e.entries.some(entry => entry.food.id === conflict.entryId) || !["revision", "mutation", "validation", "identity"].includes(conflict.kind)) throw Error("Invalid diary conflict");
  for (const op of e.outbox) {
    if (!op.payload || typeof op.payload !== "object" || Array.isArray(op.payload) ||
        op.payload.id !== op.entryId || op.payload.mutation_id !== op.id || op.payload.kind !== op.kind) throw Error("Invalid frozen operation");
  }
  return e;
}

// Every operation, including recovery, takes legacy-key -> upgraded-key locks.
// New bytes are verified BEFORE retiring the old key, and retained on any error.
export function createCompatibleFoodLogStorage(storage: Storage, uuid: () => string,
  coordination: FoodLogCoordination = nativeFoodLogCoordination) {
  const source = Symbol("compatible-diary");
  const listeners = new Map<string, Set<(e: FoodLogEnvelope) => void>>();
  function update(user: string, current: () => boolean, transform: (e: FoodLogEnvelope) => FoodLogEnvelope = e => e,
    afterCommit?: (e: FoodLogEnvelope) => Promise<void>): Promise<FoodLogEnvelope> {
    const key = compatibleFoodLogKey(user), oldKey = foodLogSyncKey(user);
    const work = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(() =>
      coordination.exclusive(oldKey, () => coordination.exclusive(key, async () => {
        const guard = () => { if (!current()) throw new FoodLogSyncError("stale"); };
        guard();
        const old = await storage.getItem(oldKey), legacy = await storage.getItem(legacyFoodLogKey(user));
        const raw = await storage.getItem(key); guard();
        let e: FoodLogEnvelope;
        if (raw !== null) e = parseCompatibleEnvelope(raw, user);
        else {
          if (old === retirementMarker(user)) throw Error("Retired diary recovery is missing; original bytes were not overwritten");
          if (old !== null) e = parseEnvelope(old, user);
          else {
            // Reuse the exact legacy importer against an isolated in-memory adapter.
            // Its writes never touch device storage or acquire another browser lock.
            const bytes = new Map<string, string>();
            if (legacy !== null) bytes.set(legacyFoodLogKey(user), legacy);
            e = await createFoodLogStorage({ getItem: async k => bytes.get(k) ?? null,
              setItem: async (k, v) => { bytes.set(k, v); } }, uuid).update(user, current);
          }
          e = freezeOperations({ ...e, compatibility: { recovery: [{ sync: old, legacy }],
            retired: false, v2Confirmed: false, legacyForbidden: false, moves: [], conflicts: [] } });
        }
        if (old !== retirementMarker(user)) {
          if (e.compatibility!.retired) throw Error("Retired legacy storage was rewritten; reload older clients before recovery");
          const prior = e.compatibility!.recovery.at(-1)!;
          if (prior.sync !== old || prior.legacy !== legacy) {
            // A crash left v1 writable. Preserve every observed byte version before
            // proceeding. No upgraded writes are allowed until retirement succeeds.
            if (old === null) throw new FoodLogRecoveryRequiredError(user);
            const latest = parseEnvelope(old, user);
            if (e.entries.some(entry => !latest.entries.some(candidate => candidate.food.id === entry.food.id))) {
              if (!adoptV1ArrayImport(e, latest, legacy)) throw new FoodLogRecoveryRequiredError(user);
              // v1 IDs may already be acknowledged by the server. Preserve them,
              // all v1 work/tombstones, and the ENTIRE unused staged envelope.
              e = freezeOperations({ ...latest, compatibility: { ...e.compatibility!,
                recovery: [...e.compatibility!.recovery, { sync: old, legacy, staged: raw! }] } });
            } else {
            const originals = new Map(e.entries.map(entry => [entry.food.id, entry]));
            for (const entry of latest.entries) {
              const priorEntry = originals.get(entry.food.id);
              if (priorEntry && JSON.stringify(priorEntry.food) !== JSON.stringify(entry.food)) throw Error("Legacy diary changed ambiguously; recovery retained");
              originals.set(entry.food.id, entry);
            }
            const outbox = new Map(e.outbox.map(op => [op.id, op]));
            for (const op of freezeOperations(latest).outbox) {
              if (outbox.has(op.id) && JSON.stringify(outbox.get(op.id)!.payload) !== JSON.stringify(op.payload)) throw Error("Legacy operation changed; recovery retained");
              outbox.set(op.id, op);
            }
            e = { ...e, entries: [...originals.values()], outbox: [...outbox.values()],
              tombstones: [...new Set([...e.tombstones, ...latest.tombstones])],
              acknowledgements: [...new Map([...(e.acknowledgements ?? []), ...(latest.acknowledgements ?? [])].map(a => [a.operationId, a])).values()],
              migration: { ...e.migration, importedCount: [...originals.values()].filter(entry => entry.legacyId !== null).length },
              compatibility: { ...e.compatibility!, recovery: [...e.compatibility!.recovery, { sync: old, legacy }] } };
            }
          }
          const encoded = JSON.stringify({ version: 2, diary: e });
          parseCompatibleEnvelope(encoded, user); guard();
          await storage.setItem(key, encoded);
          const verified = await storage.getItem(key); guard();
          if (verified !== encoded) throw Error("Upgraded diary verification failed");
          parseCompatibleEnvelope(verified, user);
          // Compare again while still holding the legacy lock. Older corrected
          // clients cannot write between this check and retirement.
          if (await storage.getItem(oldKey) !== old || await storage.getItem(legacyFoodLogKey(user)) !== legacy) throw Error("Legacy diary changed during migration; retry safely");
          guard(); await storage.setItem(oldKey, retirementMarker(user));
          if (await storage.getItem(oldKey) !== retirementMarker(user)) throw Error("Diary retirement verification failed");
          coordination.publish(oldKey, source);
        }
        guard();
        e = { ...e, compatibility: { ...e.compatibility!, retired: true } };
        const before = clone(e);
        const next = freezeOperations(transform(clone(e)));
        if (before.tombstones.some(id => !next.tombstones.includes(id)) ||
          before.outbox.some(op => next.outbox.some(n => n.id === op.id && JSON.stringify(n.payload) !== JSON.stringify(op.payload))) ||
          before.compatibility!.moves.some(move => !next.compatibility!.moves.some(n => n.id === move.id &&
            n.entryId === move.entryId && n.mealType === move.mealType && n.creationMutationId === move.creationMutationId && n.baseMeal === move.baseMeal &&
            (n.expectedRevision === move.expectedRevision || (move.expectedRevision === null && (() => {
              const canonical = before.entries.find(entry => entry.food.id === move.entryId)?.server;
              return canonical?.last_mutation_id === move.creationMutationId && canonical?.meal_type === move.baseMeal && n.expectedRevision === canonical?.server_revision;
            })())) &&
            (move.outcome !== "deleted" || n.outcome === "deleted"))) ||
          before.compatibility!.canonicalConflicts?.some(item => !next.compatibility!.canonicalConflicts?.some(n =>
            n.entryId === item.entryId && JSON.stringify(n.localOperation) === JSON.stringify(item.localOperation) &&
            n.row.server_revision >= item.row.server_revision && (!item.row.deleted_at || n.row.deleted_at !== null))) ||
          (before.compatibility!.v2Confirmed && !next.compatibility!.v2Confirmed) ||
          (before.compatibility!.legacyForbidden && !next.compatibility!.legacyForbidden) ||
          !next.compatibility!.retired ||
          JSON.stringify(before.compatibility!.recovery) !== JSON.stringify(next.compatibility!.recovery)) throw Error("Durable diary invariants cannot be reversed");
        const encoded = JSON.stringify({ version: 2, diary: next });
        parseCompatibleEnvelope(encoded, user); guard();
        if (encoded !== await storage.getItem(key)) {
          guard();
          await storage.setItem(key, encoded);
          if (await storage.getItem(key) !== encoded) throw Error("Diary commit verification failed");
        }
        guard();
        await afterCommit?.(next);
        for (const listener of listeners.get(user) ?? []) { try { listener(next); } catch { /* Durable writes survive observers. */ } }
        if (encoded !== raw) coordination.publish(key, source);
        return next;
      })));
    queues.set(key, work);
    const cleanup = () => { if (queues.get(key) === work) queues.delete(key); };
    void work.then(cleanup, cleanup); return work;
  }
  return {
    update,
    async dispatchRpc<T>(user: string, current: () => boolean, legacy: boolean,
      start: () => Promise<{ response: Promise<T> }>): Promise<T> {
      let started: { response: Promise<T> } | undefined;
      await update(user, current, e => e, async e => {
        if (legacy && (e.compatibility!.legacyForbidden || e.compatibility!.v2Confirmed)) throw new FoodLogSyncError("upgrade-required");
        // Linearization point: raw RPC invocation is inside the same locks as
        // latch writes. Consent is checked LAST (legacy -> upgraded -> consent).
        // Box the response: release every lock after START, not network completion.
        // A latch transition may follow an already-started request; it cannot undo
        // that request, but no later legacy request can pass this gate.
        started = await start();
      });
      return started!.response;
    },
    subscribe(user: string, listener: (e: FoodLogEnvelope) => void) {
      const scoped = listeners.get(user) ?? new Set(); scoped.add(listener); listeners.set(user, scoped);
      let live = true;
      const off = coordination.subscribe(compatibleFoodLogKey(user), by => {
        if (by !== source) void update(user, () => live).catch(() => {});
      });
      return () => { live = false; off(); scoped.delete(listener); if (!scoped.size) listeners.delete(user); };
    },
    add(user: string, current: () => boolean, food: FoodLog) {
      return update(user, current, e => ({ ...e, entries: [{ food, legacyId: null }, ...e.entries],
        outbox: [...e.outbox, { id: uuid(), entryId: food.id, kind: "create" }] }));
    },
    move(user: string, current: () => boolean, entryId: string, revision: number, destination: FoodLog["mealType"]) {
      return update(user, current, e => {
        const c = e.compatibility!;
        const entry = e.entries.find(item => item.food.id === entryId);
        if (!isMealType(destination) || !c.v2Confirmed || !entry?.server ||
            entry.server.server_revision !== revision || e.tombstones.includes(entryId) ||
            c.conflicts.some(item => item.entryId === entryId) ||
            c.canonicalConflicts?.some(item => item.entryId === entryId) ||
            c.moves.some(m => m.entryId === entryId && (!m.outcome || m.outcome === "conflict" || m.outcome === "missing"))) {
          throw new FoodLogSyncError("conflict");
        }
        return entry.food.mealType === destination ? e : queueMealIntent(e, entryId, destination, uuid());
      });
    },
    remove(user: string, current: () => boolean, captured: readonly string[]) {
      return update(user, current, e => {
        const ids = visibleFoodLogs(e).filter(f => captured.includes(f.id)).map(f => f.id);
        return { ...e, tombstones: [...e.tombstones, ...ids],
          outbox: [...e.outbox, ...ids.map(entryId => ({ id: uuid(), entryId, kind: "delete" as const }))],
          compatibility: { ...e.compatibility!, conflicts: e.compatibility!.conflicts.filter(c =>
            c.kind === "identity" || !ids.includes(c.entryId) ||
            e.outbox.some(op => op.id === c.operationId && op.kind === "create")),
            moves: e.compatibility!.moves.map(m => ids.includes(m.entryId) ? { ...m, outcome: "deleted" as const } : m) } };
      });
    },
  };
}

// Low-level intent construction. The picker requires a confirmed canonical revision.
export function queueMealIntent(e: FoodLogEnvelope, id: string, mealType: FoodLog["mealType"], mutationId: string): FoodLogEnvelope {
  if (!e.compatibility) throw Error("Upgraded storage required");
  const entry = e.entries.find(entry => entry.food.id === id);
  if (!entry || e.tombstones.includes(id) || visibleFoodLogs(e).find(f => f.id === id)?.mealType === mealType) return e;
  const creation = e.outbox.find(op => op.entryId === id && op.kind === "create");
  if (!entry.server && !creation) throw Error("A canonical revision or pending creation is required");
  return { ...e, compatibility: { ...e.compatibility, legacyForbidden: true,
    moves: [...e.compatibility.moves, { id: mutationId, entryId: id, expectedRevision: entry.server?.server_revision ?? null, mealType,
      ...(!entry.server ? { creationMutationId: creation!.id, baseMeal: entry.food.mealType } : {}) }] } };
}
