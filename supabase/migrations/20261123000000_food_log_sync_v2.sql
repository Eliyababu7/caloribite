-- Local prerequisite only: legacy remains enabled, moves remain disabled.
-- Cutover is an explicit privileged transaction, never a client capability claim.
--
-- Contract:
-- * apply_v2 accepts the existing create/delete JSON shape. Each outbox payload
--   must be frozen when queued; mutation_id and every payload field are stable.
--   A create is insertion-only: an existing row's meal is never overwritten.
-- * move_v2 accepts {id, mutation_id, expected_revision, meal_type}; no client
--   timestamp or replacement snapshot. Missing/deleted rows are never inserted.
-- * Moves return {mutation_id, outcome, applied_revision, row}. Outcomes are
--   applied/noop/conflict/missing/deleted. A retry returns the ORIGINAL recorded
--   outcome/revision with the CURRENT owner-scoped canonical row (possibly a
--   tombstone), not a stale receipt snapshot. Clients must reconcile that row.
-- * All outcomes consume the mutation ID. Conflict resolution requires explicit
--   user intent and a NEW mutation ID + current revision; never silent rebasing.
-- * Revisions are server ordered. A stale same-meal request is still a conflict;
--   a current same-meal request records noop without advancing the revision.
-- * Every public sync path locks protocol -> auth.users account -> sync state.
--   The account row exists before first sync, unlike the optional state row.
--   Account locks are held to transaction end, including reads and no-op moves.
--   Privileged cutover updates the singleton under its conflicting row lock:
--   legacy_enabled=false, moves_enabled=true. No client may alter that row.
--   Retirement cannot be reversed. Further moves can be paused independently.
-- * Deploy compatible reconciliation/storage clients on phone AND browser before
--   any future hosted cutover. Close/reload old browser tabs; build-time flags or
--   a new-client capability check do not block old clients. Before that cutover
--   this migration leaves all legacy behavior intact and rejects all moves.
-- * After the first move, do not restore legacy endpoints or immutable clients.
--   This migration performs NO cutover and requires no existing envelope changes.
-- * Pull watermark is a committed revision upper bound, NOT a historical row
--   snapshot across pages. Only current canonical rows are stored. If a row
--   moves beyond the bound between pages, finish the pass at that watermark;
--   its latest revision is returned by a subsequent pass starting there. A row
--   already returned may appear again at its newer revision. Intermediate meal
--   assignments are not an event history; latest-state convergence is promised.
create schema food_log_private;
revoke all on schema food_log_private from public, anon, authenticated, service_role;

create table food_log_private.protocol (
  singleton boolean primary key default true check (singleton),
  legacy_enabled boolean not null default true,
  moves_enabled boolean not null default false,
  check (not (legacy_enabled and moves_enabled))
);
insert into food_log_private.protocol default values;
alter table food_log_private.protocol enable row level security;

-- Payloads and outcomes are insert-only. Rejected moves also consume their ID:
-- retrying a conflict cannot turn it into an accepted move later.
create table food_log_private.receipts (
  user_id uuid not null references auth.users(id) on delete cascade,
  mutation_id uuid not null,
  payload jsonb not null,
  outcome text not null check (outcome in ('applied', 'noop', 'conflict', 'missing', 'deleted')),
  applied_revision bigint,
  primary key (user_id, mutation_id)
);
alter table food_log_private.receipts enable row level security;
revoke all on all tables in schema food_log_private from public, anon, authenticated, service_role;

create function food_log_private.prevent_legacy_reopen() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not old.legacy_enabled and new.legacy_enabled then
    raise exception 'food_log_legacy_retirement_is_permanent' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger prevent_legacy_reopen before update on food_log_private.protocol
for each row execute function food_log_private.prevent_legacy_reopen();

create function food_log_private.prevent_receipt_update() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'food_log_receipt_is_immutable' using errcode = '23514';
end;
$$;
create trigger prevent_receipt_update before update on food_log_private.receipts
for each row execute function food_log_private.prevent_receipt_update();

-- All entry points call this AFTER their protocol gate, BEFORE touching state.
-- FOR NO KEY UPDATE conflicts with itself, while remaining compatible with FK
-- key-share checks. Never lock a missing state row as the first-sync boundary.
create function food_log_private.serialize_account() returns void
language plpgsql set search_path = '' as $$
begin
  perform 1 from auth.users where id = auth.uid() for no key update;
end;
$$;

-- Keep historical implementations intact, behind guarded public entry points.
alter function public.apply_food_log_mutations(jsonb) set schema food_log_private;
alter function public.pull_food_log_changes(bigint, integer, bigint) set schema food_log_private;
revoke all on all functions in schema food_log_private from public, anon, authenticated, service_role;

create function public.apply_food_log_mutations(p_mutations jsonb)
returns setof public.food_logs language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'authentication_required' using errcode = '42501'; end if;
  perform 1 from food_log_private.protocol where legacy_enabled for share;
  if not found then raise exception 'food_log_client_upgrade_required' using errcode = '42501'; end if;
  perform food_log_private.serialize_account();
  return query select * from food_log_private.apply_food_log_mutations(p_mutations);
end;
$$;

create function public.pull_food_log_changes(p_after_revision bigint default 0, p_page_size integer default 100, p_watermark bigint default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'authentication_required' using errcode = '42501'; end if;
  perform 1 from food_log_private.protocol where legacy_enabled for share;
  if not found then raise exception 'food_log_client_upgrade_required' using errcode = '42501'; end if;
  perform food_log_private.serialize_account();
  return food_log_private.pull_food_log_changes(p_after_revision, p_page_size, p_watermark);
end;
$$;

-- V2 create/delete payloads are immutable per mutation ID, not reconstructed
-- from the current row. A retry returns current canonical state without replay.
create function public.apply_food_log_mutations_v2(p_mutations jsonb)
returns setof public.food_logs language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid(); item jsonb; saved food_log_private.receipts%rowtype;
  r public.food_logs%rowtype; mid uuid; eid uuid; validated_item jsonb;
begin
  if u is null then raise exception 'authentication_required' using errcode = '42501'; end if;
  perform 1 from food_log_private.protocol for share;
  if p_mutations is null or jsonb_typeof(p_mutations) <> 'array' then
    raise exception 'invalid_food_log_batch' using errcode = '22023';
  end if;
  if jsonb_array_length(p_mutations) not between 1 and 100 or octet_length(p_mutations::text) > 1048576 then
    raise exception 'invalid_food_log_batch' using errcode = '22023';
  end if;
  if (select count(distinct value->>'mutation_id') from jsonb_array_elements(p_mutations)) <> jsonb_array_length(p_mutations) then
    raise exception 'invalid_food_log_batch' using errcode = '22023';
  end if;
  perform food_log_private.serialize_account();
  insert into public.food_log_sync_state(user_id) values(u) on conflict do nothing;
  perform 1 from public.food_log_sync_state where user_id = u for update;
  for item in select value from jsonb_array_elements(p_mutations) loop
    mid := (item->>'mutation_id')::uuid; eid := (item->>'id')::uuid;
    select * into saved from food_log_private.receipts where user_id = u and mutation_id = mid;
    if found then
      if saved.payload <> item then raise exception 'food_log_mutation_id_conflict' using errcode = '40001'; end if;
    else
      validated_item := item;
      -- A legacy creation may have reached the server before the client upgraded.
      -- Its immutable creation payload remains valid after a subsequent move.
      -- Validate the supplied meal before normalizing ONLY that initial meal;
      -- the original validator still checks every other field and shape.
      if item->>'kind' = 'create' and item->'snapshot'->>'meal_type' in ('Breakfast','Lunch','Dinner','Snack') then
        select * into r from public.food_logs where user_id = u and id = eid;
        if found and r.deleted_at is null then
          validated_item := jsonb_set(item, '{snapshot,meal_type}', to_jsonb(r.meal_type));
        end if;
      end if;
      select * into r from food_log_private.apply_food_log_mutations(jsonb_build_array(validated_item));
      insert into food_log_private.receipts values(u, mid, item, 'applied', r.server_revision);
    end if;
  end loop;
  -- Final canonical row per input, preserving existing batch response semantics.
  for item in select value from jsonb_array_elements(p_mutations) loop
    return query select * from public.food_logs where user_id = u and id = (item->>'id')::uuid;
  end loop;
end;
$$;

create function public.pull_food_log_changes_v2(p_after_revision bigint default 0, p_page_size integer default 100, p_watermark bigint default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'authentication_required' using errcode = '42501'; end if;
  perform 1 from food_log_private.protocol for share;
  perform food_log_private.serialize_account();
  return food_log_private.pull_food_log_changes(p_after_revision, p_page_size, p_watermark);
end;
$$;

create function public.move_food_log_meal_v2(p_id uuid, p_mutation_id uuid, p_expected_revision bigint, p_meal_type text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid(); payload jsonb; saved food_log_private.receipts%rowtype;
  r public.food_logs%rowtype; next_revision bigint; result text;
begin
  if u is null then raise exception 'authentication_required' using errcode = '42501'; end if;
  perform 1 from food_log_private.protocol where moves_enabled and not legacy_enabled for share;
  if not found then raise exception 'food_log_moves_disabled' using errcode = '42501'; end if;
  if p_id is null or p_mutation_id is null or p_expected_revision is null or
     p_expected_revision not between 1 and 9007199254740991 or p_meal_type is null or
     p_meal_type not in ('Breakfast', 'Lunch', 'Dinner', 'Snack') then
    raise exception 'invalid_food_log_move' using errcode = '22023';
  end if;
  payload := jsonb_build_object('kind', 'move_meal', 'id', p_id, 'mutation_id', p_mutation_id,
    'expected_revision', p_expected_revision, 'meal_type', p_meal_type);
  -- Same first-sync boundary as create/delete/pull; no state is created here.
  perform food_log_private.serialize_account();
  perform 1 from public.food_log_sync_state where user_id = u for update;
  select * into r from public.food_logs where user_id = u and id = p_id;
  select * into saved from food_log_private.receipts where user_id = u and mutation_id = p_mutation_id;
  if found then
    if saved.payload <> payload then raise exception 'food_log_mutation_id_conflict' using errcode = '40001'; end if;
    return jsonb_build_object('mutation_id', p_mutation_id, 'outcome', saved.outcome,
      'applied_revision', saved.applied_revision, 'row', case when r.id is null then null else to_jsonb(r) end);
  end if;
  if r.id is null then result := 'missing';
  elsif r.deleted_at is not null then result := 'deleted';
  elsif r.server_revision <> p_expected_revision then result := 'conflict';
  elsif r.meal_type = p_meal_type then result := 'noop';
  else
    select revision into next_revision from public.food_log_sync_state where user_id = u;
    if next_revision = 9007199254740991 then raise exception 'food_log_revision_exhausted' using errcode = '22003'; end if;
    next_revision := next_revision + 1;
    update public.food_logs set meal_type = p_meal_type, server_revision = next_revision,
      updated_at = clock_timestamp(), last_mutation_id = p_mutation_id
      where user_id = u and id = p_id returning * into r;
    update public.food_log_sync_state set revision = next_revision where user_id = u;
    result := 'applied';
  end if;
  insert into food_log_private.receipts values(u, p_mutation_id, payload, result, r.server_revision);
  return jsonb_build_object('mutation_id', p_mutation_id, 'outcome', result,
    'applied_revision', r.server_revision, 'row', case when r.id is null then null else to_jsonb(r) end);
end;
$$;

-- No PUBLIC/anon/service_role execution, including inherited hosted defaults.
revoke all on function public.apply_food_log_mutations(jsonb),
  public.pull_food_log_changes(bigint,integer,bigint), public.apply_food_log_mutations_v2(jsonb),
  public.pull_food_log_changes_v2(bigint,integer,bigint), public.move_food_log_meal_v2(uuid,uuid,bigint,text)
  from public, anon, authenticated, service_role;
grant execute on function public.apply_food_log_mutations(jsonb),
  public.pull_food_log_changes(bigint,integer,bigint), public.apply_food_log_mutations_v2(jsonb),
  public.pull_food_log_changes_v2(bigint,integer,bigint), public.move_food_log_meal_v2(uuid,uuid,bigint,text)
  to authenticated;
