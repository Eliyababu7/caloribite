import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import * as dates from "../../../utils/date";
import * as types from "../foodLogSyncTypes";
import * as coordination from "../foodLogCoordination";
import { createCompatibleFoodLogStorage, compatibleFoodLogKey, retirementMarker, queueMealIntent, FoodLogRecoveryRequiredError } from "../compatibleFoodLogStorage";
import { createFoodLogStorage, foodLogSyncKey, legacyFoodLogKey, visibleFoodLogs } from "../foodLogStorage";
import { mergeFoodLogChanges } from "../foodLogReconciliation";
import { synchronizeFoodLogs } from "../foodLogSync";
import { createFoodLogsRepository, mapFoodLogMutation, type FoodLogsRpcClient } from "../../supabase/foodLogsRepository";
import { createFoodLogBackupCoordinator, type BackupInput } from "../foodLogBackupCoordinator";
import { createBackupPreferenceStorage, backupPreferenceKey } from "../foodLogBackupPreferences";
import { owner, row, gate } from "./syncFixtures";
import { browserHarness, settle } from "./crossTabHarness";

const yes = () => true, food = () => types.serverFood(row());
function committedV1(adapter: ReturnType<typeof fixture>["adapter"], uuid = randomUUID) {
  const ts = createRequire(resolve("package.json"))("typescript");
  const source = readFileSync("src/services/foodLogs/__tests__/fixtures/v1FoodLogStorage.source.txt", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: any = {}; const deps: Record<string, unknown> = { "./foodLogSyncTypes": types, "../../utils/date": dates, "./foodLogCoordination": coordination };
  runInNewContext(code, { exports, require: (name: string) => { assert.ok(name in deps); return deps[name]; } });
  return exports.createFoodLogStorage(adapter, uuid) as ReturnType<typeof createFoodLogStorage>;
}
function fixture() {
  const data = new Map<string, string>();
  let write: (key: string, value: string) => Promise<void> = async () => {};
  let read: (key: string, value: string | null) => string | null = (_key, value) => value;
  const adapter = { async getItem(key: string) { return read(key, data.get(key) ?? null); },
    async setItem(key: string, value: string) { await write(key, value); data.set(key, value); } };
  const storage = createCompatibleFoodLogStorage(adapter, randomUUID);
  return { data, adapter, storage, old: createFoodLogStorage(adapter, randomUUID),
    onWrite(fn: typeof write) { write = fn; }, onRead(fn: typeof read) { read = fn; } };
}
function server(legacy = false) {
  let revision = 0;
  const rows = new Map<string, types.ServerFoodLog>(), receipts = new Map<string, { payload: string; outcome: string; revision: number | null }>();
  const calls: { name: string; args: any }[] = [];
  let hook = async (_name: string, _args: any) => {};
  const client: FoodLogsRpcClient = { async rpc(name, args: any) {
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) }); await hook(name, args);
    if (legacy && name.endsWith("_v2")) return { status: 404, data: null, error: { code: "PGRST202",
      message: "Could not find the function public.pull_food_log_changes_v2(p_after_revision, p_page_size) in the schema cache" } };
    if (name.startsWith("apply_")) {
      for (const op of args.p_mutations) {
        const saved = receipts.get(op.mutation_id);
        if (saved && saved.payload !== JSON.stringify(op)) return { status: 409, data: null, error: { code: "40001", message: "food_log_mutation_id_conflict" } };
        if (saved) continue;
        const old = rows.get(op.id);
        if (!old || (!old.deleted_at && op.kind === "delete")) {
          revision++;
          rows.set(op.id, { ...(old ?? row(op.id, revision, op.snapshot)), server_revision: revision,
            deleted_at: op.kind === "delete" ? "2026-01-01T00:00:00Z" : null, last_mutation_id: op.mutation_id });
        }
        receipts.set(op.mutation_id, { payload: JSON.stringify(op), outcome: "applied", revision });
      }
      return { status: 200, error: null, data: args.p_mutations.map((op: any) => rows.get(op.id)) };
    }
    if (name === "move_food_log_meal_v2") {
      const saved = receipts.get(args.p_mutation_id), old = rows.get(args.p_id);
      if (saved && saved.payload !== JSON.stringify(args)) return { status: 409, data: null, error: { code: "40001", message: "food_log_mutation_id_conflict" } };
      const outcome = saved?.outcome ?? (!old ? "missing" : old.deleted_at ? "deleted" : old.server_revision !== args.p_expected_revision ? "conflict" : old.meal_type === args.p_meal_type ? "noop" : "applied");
      if (!saved && outcome === "applied") rows.set(args.p_id, { ...old!, meal_type: args.p_meal_type, server_revision: ++revision, last_mutation_id: args.p_mutation_id });
      if (!saved) receipts.set(args.p_mutation_id, { payload: JSON.stringify(args), outcome, revision: rows.get(args.p_id)?.server_revision ?? null });
      return { status: 200, error: null, data: { mutation_id: args.p_mutation_id, outcome,
        applied_revision: receipts.get(args.p_mutation_id)!.revision, row: rows.get(args.p_id) ?? null } };
    }
    const watermark = args.p_watermark ?? revision;
    const all = [...rows.values()].filter(r => r.server_revision > args.p_after_revision && r.server_revision <= watermark).sort((a, b) => a.server_revision - b.server_revision);
    const changes = all.slice(0, args.p_page_size), more = all.length > changes.length;
    return { status: 200, error: null, data: { changes, watermark, next_cursor: more ? changes.at(-1)!.server_revision : watermark, has_more: more } };
  } };
  return { client, calls, rows, hook(fn: typeof hook) { hook = fn; },
    repository(current = () => owner as types.FoodLogOwner | null) { return createFoodLogsRepository(owner, "synthetic", () => client, current, { versioned: true }); },
    change(id: string, meal: string) { const old = rows.get(id)!; rows.set(id, { ...old, meal_type: meal, server_revision: ++revision }); } };
}
const sync = (f: ReturnType<typeof fixture>, s: ReturnType<typeof server>, extra = {}) => synchronizeFoodLogs({
  storage: f.storage, repository: s.repository(), owner, currentOwner: () => owner, ...extra });

test("retirement preserves exact recovery bytes, outbox, acknowledgements and tombstones without confirming server support", async () => {
  const f = fixture(), entry = food(); f.data.set(legacyFoodLogKey(owner.userId), "original recovery bytes");
  // Supply valid v1 directly: its historical recovery array need not be parseable.
  f.data.delete(legacyFoodLogKey(owner.userId));
  const created = await f.old.add(owner.userId, yes, entry);
  await f.old.update(owner.userId, yes, e => ({ ...e, entries: [{ ...e.entries[0], server: row(entry.id, 1, { ...((mapFoodLogMutation({ operation: e.outbox[0], entry: e.entries[0] }) as any).snapshot) }) }],
    acknowledgements: [{ operationId: created.outbox[0].id, entryId: entry.id }] }));
  await f.old.remove(owner.userId, yes, [entry.id]);
  f.data.set(legacyFoodLogKey(owner.userId), "original recovery bytes");
  const original = f.data.get(foodLogSyncKey(owner.userId))!;
  const e = await f.storage.update(owner.userId, yes);
  assert.equal(f.data.get(foodLogSyncKey(owner.userId)), retirementMarker(owner.userId));
  assert.equal(e.compatibility!.recovery[0].sync, original);
  assert.equal(e.compatibility!.recovery[0].legacy, "original recovery bytes");
  const old = JSON.parse(original); assert.deepEqual(e.entries, old.entries); assert.deepEqual(e.tombstones, old.tombstones);
  assert.deepEqual(e.acknowledgements, old.acknowledgements); assert.equal(e.outbox.length, old.outbox.length);
  assert.equal(e.compatibility!.v2Confirmed, false); assert.equal(e.compatibility!.legacyForbidden, false);
});

for (const failure of ["upgraded-write", "marker-write", "verification"]) test(`migration survives ${failure} failure and repeatable restart`, async () => {
  const f = fixture(), original = await f.old.add(owner.userId, yes, food());
  f.onWrite(async key => { if (key === (failure === "marker-write" ? foodLogSyncKey(owner.userId) : compatibleFoodLogKey(owner.userId)) && failure !== "verification") throw Error("quota"); });
  if (failure === "verification") f.onRead((key, value) => key === compatibleFoodLogKey(owner.userId) && value !== null ? "corrupt" : value);
  await assert.rejects(f.storage.update(owner.userId, yes));
  assert.notEqual(f.data.get(foodLogSyncKey(owner.userId)), retirementMarker(owner.userId));
  f.onWrite(async () => {}); f.onRead((_key, value) => value);
  const restarted = createCompatibleFoodLogStorage(f.adapter, () => { throw Error("must preserve IDs"); });
  const e = await restarted.update(owner.userId, yes);
  assert.deepEqual(e.entries, original.entries); assert.equal(e.outbox[0].id, original.outbox[0].id);
  assert.deepEqual(await restarted.update(owner.userId, yes), e);
});

test("interrupted migration incorporates intervening legacy additions/deletions and preserves both recovery snapshots", async () => {
  const f = fixture(), first = food(), second = food(); await f.old.add(owner.userId, yes, first);
  f.onWrite(async key => { if (key === foodLogSyncKey(owner.userId)) throw Error("marker quota"); });
  await assert.rejects(f.storage.update(owner.userId, yes)); f.onWrite(async () => {});
  await f.old.add(owner.userId, yes, second); await f.old.remove(owner.userId, yes, [first.id]);
  const e = await f.storage.update(owner.userId, yes);
  assert.deepEqual(visibleFoodLogs(e).map(f => f.id), [second.id]); assert.equal(e.compatibility!.recovery.length, 2);
  assert.equal(e.outbox.length, 3);
});

test("actual committed v1 client fails closed on marker and never overwrites or reimports it", async () => {
  const f = fixture(); const entry = food(); await f.old.add(owner.userId, yes, entry);
  f.data.set(legacyFoodLogKey(owner.userId),JSON.stringify([{...entry,id:"old-recovery-array"}]));await f.storage.update(owner.userId, yes);
  const old = committedV1(f.adapter, () => { throw Error("must not reimport"); });
  const before = [...f.data];
  await assert.rejects(old.update(owner.userId, yes), /unsupported/);
  await assert.rejects(old.add(owner.userId, yes, food()), /unsupported/);
  await assert.rejects(old.remove(owner.userId, yes, [entry.id]), /unsupported/);
  assert.deepEqual([...f.data], before);
});

test("independent tabs coordinate retirement and upgraded writes; old client cannot overwrite new key", async () => {
  const h = browserHarness(), a = h.tab(), b = h.tab();
  const make = (tab: typeof a) => tab.load("src/services/foodLogs/compatibleFoodLogStorage.ts").createCompatibleFoodLogStorage(tab.adapter, randomUUID, tab.coordination) as ReturnType<typeof createCompatibleFoodLogStorage>;
  const one = make(a), two = make(b), first = food(), second = food();
  await Promise.all([one.add(owner.userId, yes, first), two.add(owner.userId, yes, second)]);
  assert.equal((await one.update(owner.userId, yes)).entries.length, 2);
  await assert.rejects(a.storage.add(owner.userId, yes, food()), /unsupported/);
});

for (const legacy of [true, false]) test(`compatible sync preserves create/delete on ${legacy ? "legacy-only" : "v2"} server`, async () => {
  const f = fixture(), s = server(legacy), entry = food(); await f.storage.add(owner.userId, yes, entry);
  assert.equal((await sync(f, s)).status, "complete"); assert.equal(s.rows.size, 1);
  await f.storage.remove(owner.userId, yes, [entry.id]); assert.equal((await sync(f, s)).status, "complete");
  assert.ok(s.rows.get(entry.id)!.deleted_at); assert.equal((await f.storage.update(owner.userId, yes)).compatibility!.v2Confirmed, !legacy);
});

for (const response of [
  { status: 401, error: { code: "PGRST301", message: "auth" }, data: null },
  { status: 503, error: { code: "PGRST000", message: "network" }, data: null },
  { status: 404, error: { code: "PGRST202", message: "Could not find the function public.other()" }, data: null },
  { status: 200, error: null, data: {} },
]) test(`protocol detection never guesses legacy from ${JSON.stringify(response)}`, async () => {
  const f = fixture(); await f.storage.add(owner.userId, yes, food()); const calls: string[] = [];
  const repo = createFoodLogsRepository(owner, "synthetic", () => ({ async rpc(name) { calls.push(name); return response; } }), () => owner, { versioned: true });
  assert.equal((await synchronizeFoodLogs({ storage: f.storage, repository: repo, owner, currentOwner: () => owner })).status, "paused");
  assert.deepEqual(calls, ["pull_food_log_changes_v2"]);
  assert.equal((await f.storage.update(owner.userId, yes)).compatibility!.v2Confirmed, false);
});

test("confirmed v2 cannot downgrade after restart even if its endpoint disappears", async () => {
  const f = fixture(), s = server(); await f.storage.update(owner.userId, yes); await sync(f, s);
  const legacy = server(true); await f.storage.add(owner.userId, yes, food()); await sync(f, legacy);
  assert.ok(legacy.calls.every(c => c.name.endsWith("_v2")));
});

test("legacy upgrade-required persists a prohibition without claiming confirmed support", async () => {
  const f = fixture(); await f.storage.add(owner.userId, yes, food());
  const calls: string[] = [];
  const client: FoodLogsRpcClient = { async rpc(name) {
    calls.push(name);
    return name === "pull_food_log_changes_v2" ? { status: 404, data: null, error: { code: "PGRST202", message: "Could not find the function public.pull_food_log_changes_v2(p_after_revision, p_page_size)" } } :
      { status: 403, data: null, error: { code: "42501", message: "food_log_client_upgrade_required" } };
  } };
  const run = () => synchronizeFoodLogs({ storage: f.storage, repository: createFoodLogsRepository(owner,"synthetic",()=>client,()=>owner,{versioned:true}), owner, currentOwner:()=>owner });
  await run(); const c=(await f.storage.update(owner.userId,yes)).compatibility!;
  assert.equal(c.legacyForbidden,true); assert.equal(c.v2Confirmed,false);
  calls.length=0; await run(); assert.deepEqual(calls,["pull_food_log_changes_v2"]);
});

test("a queued v2-only intent forbids legacy fallback before dispatch", async () => {
  const f=fixture(), s=server(); const entry=food(); await f.storage.add(owner.userId,yes,entry); await sync(f,s);
  await f.storage.update(owner.userId,yes,e=>queueMealIntent(e,entry.id,"Dinner",randomUUID()));
  const legacy=server(true); await sync(f,legacy);
  assert.ok(legacy.calls.every(call=>call.name.endsWith("_v2")));
  assert.equal((await f.storage.update(owner.userId,yes)).compatibility!.moves[0].outcome,undefined);
});

test("invalid legacy nutrition remains local and becomes a nonretrying per-entry conflict", async () => {
  const f=fixture(), s=server(); const bad={...food(),calories:-1}, good=food();
  await f.old.add(owner.userId,yes,bad); await f.storage.add(owner.userId,yes,good);
  await sync(f,s); const e=await f.storage.update(owner.userId,yes);
  assert.equal(e.entries.length,2); assert.equal(e.compatibility!.conflicts[0].kind,"validation");
  assert.ok(s.rows.has(good.id)); assert.ok(!s.rows.has(bad.id));
  const before=s.calls.filter(c=>c.name.startsWith("apply_")).length; await sync(f,s);
  assert.equal(s.calls.filter(c=>c.name.startsWith("apply_")).length,before);
});

test("corrupt or lost upgraded recovery never treats the retirement marker as empty", async () => {
  const f=fixture(); await f.storage.add(owner.userId,yes,food());
  f.data.delete(compatibleFoodLogKey(owner.userId)); const before=[...f.data];
  await assert.rejects(f.storage.update(owner.userId,yes),/recovery is missing/); assert.deepEqual([...f.data],before);
});

test("failed local mutation after retirement retains verified migration and original recovery", async () => {
  const f=fixture(), original=await f.old.add(owner.userId,yes,food()); let writes=0;
  f.onWrite(async key=>{if(key===compatibleFoodLogKey(owner.userId)&&++writes===2)throw Error("quota");});
  await assert.rejects(f.storage.add(owner.userId,yes,food())); f.onWrite(async()=>{});
  const e=await f.storage.update(owner.userId,yes); assert.deepEqual(e.entries,original.entries);
  assert.equal(e.compatibility!.recovery.length,1); assert.equal(f.data.get(foodLogSyncKey(owner.userId)),retirementMarker(owner.userId));
});

test("cross-tab pause rejects a queued protocol authorization before dispatch", async () => {
  const h=browserHarness(), a=h.tab(), b=h.tab();
  const make=(tab:typeof a)=>tab.load("src/services/foodLogs/compatibleFoodLogStorage.ts").createCompatibleFoodLogStorage(tab.adapter,randomUUID,tab.coordination) as ReturnType<typeof createCompatibleFoodLogStorage>;
  const storage=make(b), s=server(); await storage.add(owner.userId,yes,food());
  await a.preferences.setEnabled(owner.userId,true,yes);
  const input:BackupInput={rollout:true,owner,token:"synthetic",normal:true,hydrated:true};
  const c=createFoodLogBackupCoordinator({input:()=>input,storage,preferences:b.preferences,confirm:async()=>true,changed(){},repository:(_o,_t,current)=>s.repository(current)});
  c.configure(); await settle();
  const g=gate(); const held=h.locks.request(`caloribite:storage:${backupPreferenceKey(owner.userId)}`,{mode:"exclusive",signal:new AbortController().signal},()=>g.wait());
  await g.started; const pause=a.preferences.setEnabled(owner.userId,false,yes); await settle(); c.setNetwork(true); await settle();
  g.release(); await held; await pause; await settle(); await c.trigger();
  assert.equal(s.calls.length,0); assert.equal(s.rows.size,0); assert.equal(c.snapshot().enabled,false); c.dispose();
});

test("client resumes bounded watermarks and receives seen/unseen meal changes in subsequent pulls",async()=>{
  const f=fixture(),s=server(); for(let i=0;i<3;i++)await f.storage.add(owner.userId,yes,food());
  await sync(f,s,{batchSize:1,maxPullPages:1}); let e=await f.storage.update(owner.userId,yes);
  assert.deepEqual(e.pull,{cursor:"1",watermark:3});
  const ordered=[...s.rows.values()].sort((a,b)=>a.server_revision-b.server_revision);
  s.change(ordered[1].id,"Dinner");s.change(ordered[0].id,"Lunch");
  await sync(f,s,{batchSize:1,maxPullPages:1,maxReplayBatches:0});e=await f.storage.update(owner.userId,yes);
  assert.deepEqual(e.pull,{cursor:"3",watermark:null});
  await sync(f,s,{batchSize:1,maxPullPages:1});await sync(f,s,{batchSize:1,maxPullPages:1});e=await f.storage.update(owner.userId,yes);
  assert.deepEqual(e.pull,{cursor:"5",watermark:null});
  assert.equal(e.entries.find(entry=>entry.food.id===ordered[1].id)!.food.mealType,"Dinner");
  assert.equal(e.entries.find(entry=>entry.food.id===ordered[0].id)!.food.mealType,"Lunch");
});

test("local deletion racing an in-flight move and stale response never resurrects",async()=>{
  const f=fixture(),s=server(),entry=food();await f.storage.add(owner.userId,yes,entry);await sync(f,s);
  await f.storage.update(owner.userId,yes,e=>queueMealIntent(e,entry.id,"Dinner",randomUUID()));
  const g=gate();s.hook(async name=>{if(name==="move_food_log_meal_v2"){s.hook(async()=>{});await g.wait();}});
  const running=sync(f,s);await g.started;await f.storage.remove(owner.userId,yes,[entry.id]);g.release();await running;
  assert.equal(visibleFoodLogs(await f.storage.update(owner.userId,yes)).length,0);
  await sync(f,s);const e=await f.storage.update(owner.userId,yes);
  assert.ok(s.rows.get(entry.id)!.deleted_at);assert.equal(e.compatibility!.moves[0].outcome,"deleted");
  assert.equal(visibleFoodLogs(e).length,0);
});

test("unsynced entry keeps frozen creation and binds meal intent only to its own creation acknowledgement",async()=>{
  const f=fixture(),s=server(),entry=food();const initial=await f.storage.add(owner.userId,yes,entry);
  const original=JSON.stringify(initial.outbox[0].payload);
  await f.storage.update(owner.userId,yes,e=>queueMealIntent(e,entry.id,"Dinner",randomUUID()));
  assert.equal(visibleFoodLogs(await f.storage.update(owner.userId,yes))[0].mealType,"Dinner");
  await sync(f,s);const e=await f.storage.update(owner.userId,yes);
  assert.equal(s.rows.get(entry.id)!.meal_type,"Dinner");assert.equal(e.compatibility!.moves[0].expectedRevision,1);
  assert.equal(e.compatibility!.moves[0].outcome,"applied");
  assert.equal(JSON.stringify(s.calls.find(c=>c.name.startsWith("apply_"))!.args.p_mutations[0]),original);
});

test("a remote meal arriving before first-create acknowledgement conflicts rather than binding new intent",async()=>{
  const f=fixture(),s=server(),entry=food();await f.storage.add(owner.userId,yes,entry);
  await f.storage.update(owner.userId,yes,e=>queueMealIntent(e,entry.id,"Lunch",randomUUID()));
  let lost=true;
  const repository=()=>createFoodLogsRepository(owner,"synthetic",()=>({async rpc(name,args){
    const response=await s.client.rpc(name,args);if(name.startsWith("apply_")&&lost){lost=false;throw Error("lost");}return response;
  }}),()=>owner,{versioned:true});
  await synchronizeFoodLogs({storage:f.storage,repository:repository(),owner,currentOwner:()=>owner});
  s.change(entry.id,"Dinner");
  await synchronizeFoodLogs({storage:f.storage,repository:repository(),owner,currentOwner:()=>owner});
  const e=await f.storage.update(owner.userId,yes);
  assert.equal(e.compatibility!.moves[0].outcome,"conflict");assert.equal(e.compatibility!.moves[0].expectedRevision,null);
  assert.equal(visibleFoodLogs(e)[0].mealType,"Lunch");assert.equal(s.rows.get(entry.id)!.meal_type,"Dinner");
  assert.equal(s.calls.filter(c=>c.name==="move_food_log_meal_v2").length,0);
});

test("move accepted before a lost response retries exact arguments and cannot reverse a newer server meal",async()=>{
  const f=fixture(),s=server(),entry=food();await f.storage.add(owner.userId,yes,entry);await sync(f,s);
  await f.storage.update(owner.userId,yes,e=>queueMealIntent(e,entry.id,"Dinner",randomUUID()));let lost=true;
  const repository=()=>createFoodLogsRepository(owner,"synthetic",()=>({async rpc(name,args){
    const response=await s.client.rpc(name,args);if(name==="move_food_log_meal_v2"&&lost){lost=false;throw Error("lost");}return response;
  }}),()=>owner,{versioned:true});
  await synchronizeFoodLogs({storage:f.storage,repository:repository(),owner,currentOwner:()=>owner});s.change(entry.id,"Snack");
  await synchronizeFoodLogs({storage:f.storage,repository:repository(),owner,currentOwner:()=>owner});
  const calls=s.calls.filter(c=>c.name==="move_food_log_meal_v2");assert.equal(calls.length,2);assert.deepEqual(calls[0].args,calls[1].args);
  assert.equal(visibleFoodLogs(await f.storage.update(owner.userId,yes))[0].mealType,"Snack");
});

test("legacy source changes during verification abort retirement and are incorporated on retry",async()=>{
  const f=fixture(),first=food(),second=food();await f.old.add(owner.userId,yes,first);let once=true;
  f.onWrite(async key=>{if(key===compatibleFoodLogKey(owner.userId)&&once){once=false;
    const old=JSON.parse(f.data.get(foodLogSyncKey(owner.userId))!);old.entries.push({food:second,legacyId:null});old.outbox.push({id:randomUUID(),entryId:second.id,kind:"create"});
    f.data.set(foodLogSyncKey(owner.userId),JSON.stringify(old));
  }});
  await assert.rejects(f.storage.update(owner.userId,yes),/changed during migration/);
  assert.notEqual(f.data.get(foodLogSyncKey(owner.userId)),retirementMarker(owner.userId));
  const e=await f.storage.update(owner.userId,yes);assert.equal(e.entries.length,2);assert.equal(e.compatibility!.recovery.length,2);
});

test("original array import preserves duplicate occurrences and stable IDs through marker failure",async()=>{
  const f=fixture(),entry={...food(),id:"legacy-id"};const bytes=JSON.stringify([entry,entry]);f.data.set(legacyFoodLogKey(owner.userId),bytes);
  f.onWrite(async key=>{if(key===foodLogSyncKey(owner.userId))throw Error("quota");});await assert.rejects(f.storage.update(owner.userId,yes));
  const before=f.data.get(compatibleFoodLogKey(owner.userId));f.onWrite(async()=>{});
  const e=await createCompatibleFoodLogStorage(f.adapter,()=>{throw Error("must not reimport");}).update(owner.userId,yes);
  assert.equal(e.entries.length,2);assert.equal(new Set(e.entries.map(entry=>entry.food.id)).size,2);
  assert.equal(e.compatibility!.recovery[0].legacy,bytes);assert.equal(f.data.get(legacyFoodLogKey(owner.userId)),bytes);
  assert.deepEqual(JSON.parse(f.data.get(compatibleFoodLogKey(owner.userId))!).diary.entries,JSON.parse(before!).diary.entries);
});

test("unexpected legacy writes after completed retirement fail closed without downgrading upgraded data",async()=>{
  const f=fixture(),entry=food();await f.old.add(owner.userId,yes,entry);const original=f.data.get(foodLogSyncKey(owner.userId))!;
  await f.storage.update(owner.userId,yes);const upgraded=f.data.get(compatibleFoodLogKey(owner.userId));
  f.data.set(foodLogSyncKey(owner.userId),original);await assert.rejects(f.storage.update(owner.userId,yes),/was rewritten/);
  assert.equal(f.data.get(compatibleFoodLogKey(owner.userId)),upgraded);assert.equal(f.data.get(foodLogSyncKey(owner.userId)),original);
});

test("immutable retries retain original payload across lost response and later canonical meal", async () => {
  const f = fixture(), s = server(), entry = food(); await f.storage.add(owner.userId, yes, entry);
  let fail = true;
  const repo = () => createFoodLogsRepository(owner, "synthetic", () => ({ async rpc(name, args) {
    const response = await s.client.rpc(name, args); if (name.startsWith("apply_") && fail) { fail = false; throw Error("lost response"); } return response;
  } }), () => owner, { versioned: true });
  await synchronizeFoodLogs({ storage: f.storage, repository: repo(), owner, currentOwner: () => owner });
  s.change(entry.id, "Dinner");
  await synchronizeFoodLogs({ storage: f.storage, repository: repo(), owner, currentOwner: () => owner });
  const writes = s.calls.filter(c => c.name.startsWith("apply_")); assert.equal(writes.length, 2); assert.deepEqual(writes[0].args, writes[1].args);
  assert.equal(visibleFoodLogs(await f.storage.update(owner.userId, yes))[0].mealType, "Dinner");
});

test("rapid moves preserve later intent across stale ack and expose revision conflict without retrying", async () => {
  const f = fixture(), s = server(), entry = food(); await f.storage.add(owner.userId, yes, entry); await sync(f, s);
  const firstId = randomUUID(), secondId = randomUUID();
  await f.storage.update(owner.userId, yes, e => queueMealIntent(e, entry.id, "Lunch", firstId));
  const g = gate(); s.hook(async name => { if (name === "move_food_log_meal_v2") { s.hook(async () => {}); await g.wait(); } });
  const running = sync(f, s); await g.started;
  await f.storage.update(owner.userId, yes, e => queueMealIntent(e, entry.id, "Dinner", secondId));
  g.release(); await running;
  assert.equal(visibleFoodLogs(await f.storage.update(owner.userId, yes))[0].mealType, "Dinner");
  await sync(f, s);
  const e = await f.storage.update(owner.userId, yes);
  assert.equal(e.compatibility!.moves.find(m => m.id === secondId)!.outcome, "conflict");
  assert.equal(e.compatibility!.conflicts[0].operationId, secondId);
  const calls = s.calls.filter(c => c.name === "move_food_log_meal_v2").length; await sync(f, s);
  assert.equal(s.calls.filter(c => c.name === "move_food_log_meal_v2").length, calls);
  await f.storage.add(owner.userId, yes, food()); await sync(f, s); assert.equal(s.rows.size, 2);
});

test("stale canonical pages cannot erase pending meal intent or terminal deletion", async () => {
  const f = fixture(), s = server(), entry = food(); await f.storage.add(owner.userId, yes, entry); await sync(f, s);
  await f.storage.update(owner.userId, yes, e => queueMealIntent(e, entry.id, "Dinner", randomUUID()));
  const stale = s.rows.get(entry.id)!;
  await f.storage.update(owner.userId, yes, e => mergeFoodLogChanges(e, [{ ...stale, server_revision: stale.server_revision + 1 }]));
  assert.equal(visibleFoodLogs(await f.storage.update(owner.userId, yes))[0].mealType, "Dinner");
  await f.storage.remove(owner.userId, yes, [entry.id]);
  await f.storage.update(owner.userId, yes, e => mergeFoodLogChanges(e, [stale]));
  await sync(f, s); assert.equal(visibleFoodLogs(await f.storage.update(owner.userId, yes)).length, 0);
  assert.ok(s.rows.get(entry.id)!.deleted_at);
});

test("account generation change during detection cannot dispatch writes or confirm support", async () => {
  const f = fixture(), s = server(), g = gate(); await f.storage.add(owner.userId, yes, food());
  let current: types.FoodLogOwner | null = owner; s.hook(async () => { await g.wait(); });
  const running = synchronizeFoodLogs({ storage: f.storage, repository: s.repository(() => current), owner, currentOwner: () => current });
  await g.started; current = null; g.release(); assert.equal((await running).status, "stale");
  assert.equal(s.calls.length, 1); assert.equal((await f.storage.update(owner.userId, yes)).compatibility!.v2Confirmed, false);
});

test("consent gates detection and pause cancels work; explicit resume syncs preserved entries", async () => {
  const f = fixture(), s = server(); await f.storage.add(owner.userId, yes, food());
  const prefs = new Map<string, string>(); const preferences = createBackupPreferenceStorage({ getItem: async k => prefs.get(k) ?? null, setItem: async (k, v) => { prefs.set(k, v); } });
  const input: BackupInput = { rollout: true, owner, token: "synthetic", normal: true, hydrated: true };
  const c = createFoodLogBackupCoordinator({ input: () => input, storage: f.storage, preferences, confirm: async () => true,
    changed() {}, repository: (_o, _t, current) => s.repository(current) });
  const off = f.storage.subscribe(owner.userId, c.observe); c.configure(); c.setNetwork(true); await settle();
  await c.trigger(); assert.equal(s.calls.length, 0);
  const g = gate(); s.hook(async name => { if (name === "pull_food_log_changes_v2") { s.hook(async () => {}); await g.wait(); } });
  await preferences.setEnabled(owner.userId, true, yes); await g.started;
  await c.disable(); g.release(); await settle(); await c.trigger(); assert.equal(s.rows.size, 0);
  await c.enable(); await c.trigger(); await settle(); assert.equal(s.rows.size, 1);
  assert.equal(JSON.parse(prefs.get(backupPreferenceKey(owner.userId))!).enabled, true); off(); c.dispose();
});

test("sibling confirmation during a pending legacy probe selects durable v2 instead of legacy", async () => {
  const f = fixture(), s = server(), g = gate(); await f.storage.add(owner.userId, yes, food());
  const client: FoodLogsRpcClient = { async rpc(name, args) {
    if (name === "pull_food_log_changes_v2") { await g.wait(); return { status:404,data:null,error:{code:"PGRST202",message:"Could not find the function public.pull_food_log_changes_v2(p_after_revision, p_page_size)"} }; }
    return s.client.rpc(name,args);
  } };
  const running = synchronizeFoodLogs({ storage:f.storage, repository:createFoodLogsRepository(owner,"synthetic",()=>client,()=>owner,{versioned:true}),owner,currentOwner:()=>owner });
  await g.started; await f.storage.update(owner.userId,yes,e=>({...e,compatibility:{...e.compatibility!,v2Confirmed:true,legacyForbidden:true}}));
  g.release(); await running;
  assert.ok(s.calls.length>0); assert.ok(s.calls.every(call=>call.name.endsWith("_v2")));
});

test("dispatch and latch writes linearize across actual independent tab locks, without waiting for the network",async()=>{
  const h=browserHarness(), a=h.tab(), b=h.tab();
  const make=(tab:typeof a)=>tab.load("src/services/foodLogs/compatibleFoodLogStorage.ts").createCompatibleFoodLogStorage(tab.adapter,randomUUID,tab.coordination) as ReturnType<typeof createCompatibleFoodLogStorage>;
  const first=make(a),second=make(b);await first.update(owner.userId,yes);
  const response=gate();let started=0;
  const inFlight=first.dispatchRpc(owner.userId,yes,true,async()=>{
    started++;const pending=response.wait().then(()=>"accepted");return {response:pending};
  });await response.started;
  // This completes while the old request's response is still deliberately held.
  await second.update(owner.userId,yes,e=>({...e,compatibility:{...e.compatibility!,v2Confirmed:true,legacyForbidden:true}}));
  await assert.rejects(first.dispatchRpc(owner.userId,yes,true,async()=>{started++;return {response:Promise.resolve("unsafe")};}),/upgrade-required/);
  assert.equal(started,1);response.release();assert.equal(await inFlight,"accepted");
});

test("late latch transition after repository selection rejects legacy at the raw RPC boundary",async()=>{
  const f=fixture(),s=server(true);await f.storage.add(owner.userId,yes,food());
  const repo=s.repository();const original=repo.selectProtocol!;
  let transition:Promise<unknown>=Promise.resolve();
  repo.selectProtocol=protocol=>{original(protocol);if(protocol==="legacy")transition=f.storage.update(owner.userId,yes,e=>({...e,compatibility:{...e.compatibility!,legacyForbidden:true}}));};
  await synchronizeFoodLogs({storage:f.storage,repository:repo,owner,currentOwner:()=>owner});await transition;
  assert.deepEqual(s.calls.map(call=>call.name),["pull_food_log_changes_v2"]);
});

test("marker failure then actual v1 first import safely adopts occurrence IDs and archives all unused staged operations",async()=>{
  const f=fixture(),entry={...food(),id:"repeated-legacy-id"};const bytes=JSON.stringify([entry,entry]);
  f.data.set(legacyFoodLogKey(owner.userId),bytes);
  f.onWrite(async key=>{if(key===foodLogSyncKey(owner.userId))throw Error("quota");});await assert.rejects(f.storage.update(owner.userId,yes));
  const staged=f.data.get(compatibleFoodLogKey(owner.userId))!;const stagedIds=JSON.parse(staged).diary.entries.map((e:any)=>e.food.id);
  f.onWrite(async()=>{});const old=committedV1(f.adapter);const imported=await old.update(owner.userId,yes);
  await old.remove(owner.userId,yes,[imported.entries[0].food.id]);const extra=food();await old.add(owner.userId,yes,extra);
  const activeBytes=f.data.get(foodLogSyncKey(owner.userId))!;
  const e=await f.storage.update(owner.userId,yes);assert.equal(e.entries.length,3);
  assert.deepEqual(e.entries.map(entry=>entry.food.id),JSON.parse(activeBytes).entries.map((entry:any)=>entry.food.id));
  assert.ok(e.entries.every(entry=>!stagedIds.includes(entry.food.id)));assert.deepEqual(e.tombstones,[imported.entries[0].food.id]);
  assert.equal(e.compatibility!.recovery[0].legacy,bytes);assert.equal(e.compatibility!.recovery[1].sync,activeBytes);
  assert.equal(e.compatibility!.recovery[1].staged,staged);assert.equal(JSON.parse(staged).diary.outbox.length,2);
  assert.deepEqual(await f.storage.update(owner.userId,yes),e);
});

test("ambiguous import states retain both copies and return an actionable recovery issue instead of guessing duplicates",async()=>{
  const f=fixture(),entry={...food(),id:"legacy"};f.data.set(legacyFoodLogKey(owner.userId),JSON.stringify([entry]));
  f.onWrite(async key=>{if(key===foodLogSyncKey(owner.userId))throw Error("quota");});await assert.rejects(f.storage.update(owner.userId,yes));
  const staged=f.data.get(compatibleFoodLogKey(owner.userId))!;f.onWrite(async()=>{});
  f.data.set(legacyFoodLogKey(owner.userId),JSON.stringify([entry,entry]));await committedV1(f.adapter).update(owner.userId,yes);
  const active=f.data.get(foodLogSyncKey(owner.userId));
  await assert.rejects(f.storage.update(owner.userId,yes),(error:unknown)=>{
    assert.ok(error instanceof FoodLogRecoveryRequiredError);assert.equal(error.recovery.code,"legacy-identity-ambiguous");
    assert.match(error.recovery.action,/Export both/);return true;
  });assert.equal(f.data.get(compatibleFoodLogKey(owner.userId)),staged);assert.equal(f.data.get(foodLogSyncKey(owner.userId)),active);
});

test("more blocked followers than the move limit cannot starve unrelated eligible entries",async()=>{
  const f=fixture(),s=server(),a=food(),b=food();await f.storage.add(owner.userId,yes,a);await f.storage.add(owner.userId,yes,b);await sync(f,s);
  await f.storage.update(owner.userId,yes,e=>{
    e=queueMealIntent(e,a.id,"Lunch",randomUUID());e.compatibility!.moves[0].outcome="conflict";
    e.compatibility!.conflicts.push({operationId:e.compatibility!.moves[0].id,entryId:a.id,kind:"revision"});
    for(let i=0;i<12;i++)e=queueMealIntent(e,a.id,i%2===0?"Dinner":"Lunch",randomUUID());
    return queueMealIntent(e,b.id,"Dinner",randomUUID());
  });await sync(f,s,{maxReplayBatches:2});
  assert.deepEqual(s.calls.filter(call=>call.name==="move_food_log_meal_v2").map(call=>call.args.p_id),[b.id]);
  assert.equal(s.rows.get(b.id)!.meal_type,"Dinner");
  assert.equal((await f.storage.update(owner.userId,yes)).compatibility!.moves.filter(move=>move.entryId===a.id&&!move.outcome).length,12);
});

test("create-ID conflict stores canonical and frozen local intent durably while importing unrelated rows and advancing cursor",async()=>{
  const f=fixture(),s=server(),local=food();await f.storage.add(owner.userId,yes,local);
  const initial=await f.storage.update(owner.userId,yes);const payload=initial.outbox[0].payload;
  const remote={...local,foodName:"Different canonical name"};
  await s.client.rpc("apply_food_log_mutations_v2",{p_mutations:[{id:remote.id,mutation_id:randomUUID(),kind:"create",snapshot:(mapFoodLogMutation({operation:{id:randomUUID(),entryId:remote.id,kind:"create"},entry:{food:remote,legacyId:null}}) as any).snapshot}]});
  const unrelated=food();await s.client.rpc("apply_food_log_mutations_v2",{p_mutations:[{id:unrelated.id,mutation_id:randomUUID(),kind:"create",snapshot:(mapFoodLogMutation({operation:{id:randomUUID(),entryId:unrelated.id,kind:"create"},entry:{food:unrelated,legacyId:null}}) as any).snapshot}]});
  const client:FoodLogsRpcClient={async rpc(name,args:any){if(name.startsWith("apply_")&&args.p_mutations[0].id===local.id)return {status:409,data:null,error:{code:"40001",message:"food_log_id_conflict"}};return s.client.rpc(name,args);}};
  const run=()=>synchronizeFoodLogs({storage:f.storage,repository:createFoodLogsRepository(owner,"synthetic",()=>client,()=>owner,{versioned:true}),owner,currentOwner:()=>owner});
  f.onWrite(async (key, value) => {
    if (key === compatibleFoodLogKey(owner.userId) && JSON.parse(value).diary.pull.cursor === "2") throw Error("quota");
  });
  assert.equal((await run()).status, "paused");
  const beforeRetry = await f.storage.update(owner.userId, yes);
  assert.equal(beforeRetry.pull.cursor, initial.pull.cursor);
  assert.deepEqual(beforeRetry.outbox[0].payload, payload);
  assert.equal(beforeRetry.entries.length, 1);
  f.onWrite(async () => {});
  assert.equal((await run()).status,"bounded");const e=await f.storage.update(owner.userId,yes);
  assert.equal(e.pull.cursor,"2");assert.ok(e.entries.some(entry=>entry.food.id===unrelated.id));
  assert.equal(e.entries.find(entry=>entry.food.id===local.id)!.food.foodName,local.foodName);
  assert.equal(e.compatibility!.canonicalConflicts![0].row.food_name,remote.foodName);
  assert.deepEqual(e.compatibility!.canonicalConflicts![0].localOperation.payload,payload);
  assert.equal(e.compatibility!.conflicts[0].kind,"identity");
  assert.deepEqual(await createCompatibleFoodLogStorage(f.adapter,randomUUID).update(owner.userId,yes),e);
  await f.storage.remove(owner.userId, yes, [local.id]);
  const count = s.calls.length;
  await run();
  assert.ok(!s.calls.slice(count).some(call => call.name.startsWith("apply_")));
  const afterDelete = await f.storage.update(owner.userId, yes);
  assert.equal(afterDelete.pull.cursor, "2");
  assert.deepEqual(afterDelete.compatibility!.canonicalConflicts, e.compatibility!.canonicalConflicts);
  assert.equal(afterDelete.compatibility!.conflicts[0].kind, "identity");
});

test("a move awaiting a creation outside the replay budget leaves room for a ready move", async () => {
  const f = fixture(), s = server(), ready = food(), waiting = food();
  await f.storage.add(owner.userId, yes, ready);
  await sync(f, s);
  await f.storage.add(owner.userId, yes, food());
  await f.storage.add(owner.userId, yes, waiting);
  await f.storage.update(owner.userId, yes, e =>
    queueMealIntent(queueMealIntent(e, waiting.id, "Lunch", randomUUID()), ready.id, "Dinner", randomUUID()));
  await sync(f, s, { maxReplayBatches: 1 });
  assert.equal(s.rows.has(waiting.id), false);
  assert.equal(s.rows.get(ready.id)?.meal_type, "Dinner");
  assert.equal((await f.storage.update(owner.userId, yes)).compatibility!.moves[0].expectedRevision, null);
});

test("a queued delete cannot follow a rejected creation before the canonical pull", async () => {
  const f = fixture(), s = server(), local = food();
  await f.storage.add(owner.userId, yes, local);
  await f.storage.remove(owner.userId, yes, [local.id]);
  const attempted: string[] = [];
  const repository = s.repository();
  repository.apply = async batch => {
    attempted.push(batch[0].operation.kind);
    throw new types.FoodLogSyncError("conflict");
  };
  for (let i = 0; i < 2; i++) await sync(f, s, { repository });
  assert.deepEqual(attempted, ["create"]);
  assert.equal((await f.storage.update(owner.userId, yes)).outbox.length, 2);
});

test("picker requires confirmed revisions and blocks stale, invalid, duplicate and deleted moves", async () => {
  const f = fixture(), s = server(), local = food();
  await f.storage.add(owner.userId, yes, local);
  const move = (revision: number, meal: typeof local.mealType) =>
    f.storage.move(owner.userId, yes, local.id, revision, meal);
  await assert.rejects(move(1, "Lunch"));
  await sync(f, s);
  assert.equal((await move(1, local.mealType)).compatibility!.moves.length, 0);
  await assert.rejects(move(1, "Brunch" as typeof local.mealType));
  await assert.rejects(f.storage.move(owner.userId, () => false, local.id, 1, "Dinner"));
  const attempts = await Promise.allSettled([move(1, "Lunch"), move(1, "Dinner")]);
  assert.deepEqual(attempts.map(a => a.status), ["fulfilled", "rejected"]);
  await sync(f, s);
  await assert.rejects(move(1, "Snack"));
  assert.equal(s.rows.get(local.id)?.meal_type, "Lunch");
  await f.storage.remove(owner.userId, yes, [local.id]);
  await assert.rejects(move(2, "Snack"));
  assert.equal((await f.storage.update(owner.userId, yes)).compatibility!.moves.length, 1);
});
