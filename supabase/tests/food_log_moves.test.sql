begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions, pg_catalog;
select no_plan();
insert into auth.users(id) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
create function pg_temp.batch(n integer, kind text default 'create') returns jsonb language sql as $$
 select jsonb_build_array(jsonb_build_object('id', ('10000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid,
 'mutation_id', ('20000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid, 'kind', kind,
 'snapshot', jsonb_build_object('food_name','Exact meal','calories',123.456,'protein',1.25,'carbs',2.75,'fat',0,
 'meal_type','Breakfast','client_created_at','2024-01-01T23:30:00.000Z','logged_date','2023-12-31',
 'legacy_local_id','000123','originating_device_id','dddddddd-dddd-4ddd-8ddd-dddddddddddd')))
$$;
create function pg_temp.move(mid integer, rev bigint, meal text, eid integer default 1) returns jsonb language sql as $$
 select public.move_food_log_meal_v2(('10000000-0000-4000-8000-' || lpad(eid::text,12,'0'))::uuid,
 ('30000000-0000-4000-8000-' || lpad(mid::text,12,'0'))::uuid, rev, meal)
$$;
select ok((select legacy_enabled and not moves_enabled from food_log_private.protocol), 'legacy on, moves off by default');
select ok((select relrowsecurity from pg_class where oid='food_log_private.receipts'::regclass), 'receipts have RLS');
select is((select count(*)::integer from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
 where p.pronamespace='food_log_private'::regnamespace and a.grantee<>p.proowner),0,'private implementations have no client execution grants');
select is((select count(*)::integer from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
 where p.pronamespace='public'::regnamespace and p.proname in ('apply_food_log_mutations_v2','pull_food_log_changes_v2','move_food_log_meal_v2')
 and a.privilege_type='EXECUTE' and a.grantee<>p.proowner and a.grantee<>'authenticated'::regrole),0,'only authenticated gets public v2 execution');
select ok((select bool_and(prosecdef and proconfig=array['search_path=""']) from pg_proc
 where pronamespace='public'::regnamespace and proname in ('apply_food_log_mutations_v2','pull_food_log_changes_v2','move_food_log_meal_v2')), 'v2 definer functions have empty search path');
set local role anon;
select throws_ok($q$select public.move_food_log_meal_v2(gen_random_uuid(),gen_random_uuid(),1,'Lunch')$q$,'42501',null,'anonymous move denied');
select throws_ok($q$select public.pull_food_log_changes_v2()$q$,'42501',null,'anonymous v2 pull denied');
select throws_ok($q$select public.apply_food_log_mutations_v2('[]')$q$,'42501',null,'anonymous v2 apply denied');
reset role;
set local role service_role;
select throws_ok($q$select public.move_food_log_meal_v2(gen_random_uuid(),gen_random_uuid(),1,'Lunch')$q$,'42501',null,'service role move denied');
reset role;
set local role authenticated;
select throws_ok($q$select pg_temp.move(1,1,'Lunch')$q$,'42501','authentication_required','missing subject denied');
set local request.jwt.claim.sub='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
select lives_ok('select public.apply_food_log_mutations(pg_temp.batch(1))','legacy create unchanged before cutover');
select lives_ok('select public.apply_food_log_mutations_v2(pg_temp.batch(1))','v2 creates receipt for identical legacy creation');
select lives_ok('select public.pull_food_log_changes()','legacy pull available before cutover');
select throws_ok($q$select pg_temp.move(1,1,'Lunch')$q$,'42501','food_log_moves_disabled','moves disabled');
select throws_ok('select * from food_log_private.receipts','42501',null,'receipt reads denied');
select throws_ok('update food_log_private.protocol set moves_enabled=true','42501',null,'client cannot cut over');
reset role;
select throws_ok('update food_log_private.protocol set moves_enabled=true','23514',null,'legacy and moves cannot overlap');
update food_log_private.protocol set legacy_enabled=false, moves_enabled=true;
create temporary table original as select to_jsonb(f) as row from public.food_logs f;
set local role authenticated;
select throws_ok('select public.pull_food_log_changes()','42501','food_log_client_upgrade_required','legacy pull blocked after local cutover');
select throws_ok('select public.apply_food_log_mutations(pg_temp.batch(2))','42501','food_log_client_upgrade_required','legacy apply blocked after local cutover');
select is(pg_temp.move(1,1,'Lunch')->>'outcome','applied','move succeeds');
select is((select meal_type from public.food_logs),'Lunch','meal changed');
select is((select server_revision from public.food_logs),2::bigint,'move advances revision');
reset role;
select is((select to_jsonb(f)-array['meal_type','server_revision','updated_at','last_mutation_id'] from public.food_logs f),
 (select row-array['meal_type','server_revision','updated_at','last_mutation_id'] from original),'all immutable fields preserved exactly');
set local role authenticated;
select is(pg_temp.move(2,2,'Lunch')->>'outcome','noop','same meal is no-op');
select is((select server_revision from public.food_logs),2::bigint,'no-op does not advance revision');
select is(pg_temp.move(3,2,'Dinner')->>'outcome','applied','later move succeeds');
select is(pg_temp.move(1,1,'Lunch')->>'outcome','applied','duplicate returns original outcome');
select is(pg_temp.move(1,1,'Lunch')->'row'->>'meal_type','Dinner','old duplicate returns current canonical row');
select is((select server_revision from public.food_logs),3::bigint,'old duplicate cannot reapply');
select lives_ok($q$select public.apply_food_log_mutations_v2(jsonb_set(pg_temp.batch(1),'{0,mutation_id}','"50000000-0000-4000-8000-000000000001"'))$q$,'legacy creation without v2 receipt can replay original meal after move');
select is((select meal_type from public.food_logs),'Dinner','initial meal in a creation is never a meal update');
select is(pg_temp.move(2,2,'Lunch')->>'outcome','noop','old no-op receipt also cannot reapply');
select is(pg_temp.move(4,2,'Snack')->>'outcome','conflict','stale revision is explicit conflict');
select is(pg_temp.move(4,2,'Snack')->>'outcome','conflict','conflict retry remains rejected');
select throws_ok($q$select pg_temp.move(1,3,'Snack')$q$,'40001','food_log_mutation_id_conflict','move ID reuse with different payload rejected');
select throws_ok($q$select pg_temp.move(5,3,'Snacks')$q$,'22023','invalid_food_log_move','invalid stored meal rejected');
select throws_ok($q$select pg_temp.move(5,0,'Snack')$q$,'22023','invalid_food_log_move','invalid revision rejected');
select is(pg_temp.move(6,1,'Lunch',99)->>'outcome','missing','missing move never creates');
select is((select count(*)::integer from public.food_logs),1,'missing update inserted no row');
select lives_ok('select public.apply_food_log_mutations_v2(pg_temp.batch(99))','later independent creation can use formerly missing ID');
select is(pg_temp.move(6,1,'Lunch',99)->>'outcome','missing','missing receipt cannot later turn into a move');
select is((select meal_type from public.food_logs where id='10000000-0000-4000-8000-000000000099'),'Breakfast','missing retry leaves later creation untouched');
-- Remove the independent fixture through the owner RPC, not a direct write.
select lives_ok($q$select public.apply_food_log_mutations_v2(jsonb_set(pg_temp.batch(99,'delete'),'{0,mutation_id}','"40000000-0000-4000-8000-000000000099"'))$q$,'fixture cleanup remains terminal');
select lives_ok('select public.apply_food_log_mutations_v2(pg_temp.batch(1))','old immutable create retry remains safe after move');
select is((select meal_type from public.food_logs where id='10000000-0000-4000-8000-000000000001'),'Dinner','create duplicate cannot undo move');
select throws_ok($q$select public.apply_food_log_mutations_v2(jsonb_set(pg_temp.batch(1),'{0,snapshot,meal_type}','"Snack"'))$q$,
 '40001','food_log_mutation_id_conflict','create receipt payload is immutable');
set local request.jwt.claim.sub='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
select is(jsonb_array_length(public.pull_food_log_changes_v2()->'changes'),0,'B cannot pull A');
select is(pg_temp.move(1,3,'Lunch')->>'outcome','missing','B cannot move A entry');
select is((select count(*)::integer from public.food_logs),0,'B cannot read A');
select lives_ok('select public.apply_food_log_mutations_v2(pg_temp.batch(1))','same entry/mutation IDs allowed in B account');
set local request.jwt.claim.sub='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
select lives_ok($q$select public.apply_food_log_mutations_v2(jsonb_set(pg_temp.batch(1,'delete'),'{0,mutation_id}','"40000000-0000-4000-8000-000000000001"'))$q$,'delete after move succeeds with original snapshot');
select is(pg_temp.move(7,3,'Lunch')->>'outcome','deleted','stale move after deletion rejected');
select ok((pg_temp.move(1,1,'Lunch')->'row'->>'deleted_at') is not null,'duplicate prior move returns tombstone');
select is((select count(*)::integer from public.food_logs where deleted_at is null),0,'no resurrection');
reset role;
select throws_ok('update food_log_private.protocol set moves_enabled=false,legacy_enabled=true','23514','food_log_legacy_retirement_is_permanent','legacy cannot reopen after cutover');
select throws_ok('update food_log_private.receipts set outcome=''noop''','23514','food_log_receipt_is_immutable','receipt outcomes immutable even to accidental owner updates');
select is((select meal_type from public.food_logs where user_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),'Breakfast','A operations never change B');

-- Revision-bounded latest-state pagination, not a historical snapshot. Test both
-- seen and unseen entries crossing the bound, including an empty final page.
insert into auth.users(id) values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
set local role authenticated;
set local request.jwt.claim.sub='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
select lives_ok('select public.apply_food_log_mutations_v2(pg_temp.batch(201)||pg_temp.batch(202)||pg_temp.batch(203))','create pagination fixtures');
create temporary table move_pages (n integer primary key, page jsonb);
insert into move_pages values (1,public.pull_food_log_changes_v2(0,1));
select is((select page->>'watermark' from move_pages where n=1),'3','first pass captures revision three');
select is((select page->>'next_cursor' from move_pages where n=1),'1','first cursor advances to returned revision');
select is((select page->>'has_more' from move_pages where n=1),'true','first pass has more');
select is(pg_temp.move(201,1,'Lunch',201)->>'applied_revision','4','already-returned entry moves beyond watermark');
select is(pg_temp.move(202,2,'Dinner',202)->>'applied_revision','5','unseen entry moves beyond watermark');
insert into move_pages values (2,public.pull_food_log_changes_v2(1,1,3));
select is((select page->'changes'->0->>'id' from move_pages where n=2),'10000000-0000-4000-8000-000000000203','current pass skips superseded unseen revision and returns remaining row');
select is((select page->>'watermark' from move_pages where n=2),'3','pass retains original bound');
select is((select page->>'next_cursor' from move_pages where n=2),'3','completed cursor advances across revision gap');
select is((select page->>'has_more' from move_pages where n=2),'false','first pass completes');
insert into move_pages values (3,public.pull_food_log_changes_v2(3,1));
select is((select page->>'watermark' from move_pages where n=3),'5','next pass captures newer head');
select is((select page->'changes'->0->>'meal_type' from move_pages where n=3),'Lunch','seen entry returns with newer meal');
select is((select page->>'next_cursor' from move_pages where n=3),'4','next cursor follows newer revision');
select is((select page->>'has_more' from move_pages where n=3),'true','unseen changed entry remains');
select is(public.pull_food_log_changes_v2(3,1,5),(select page from move_pages where n=3),'same page can be retried without writes');
select is(pg_temp.move(203,5,'Snack',202)->>'applied_revision','6','unseen entry changes again during second pass');
insert into move_pages values (4,public.pull_food_log_changes_v2(4,1,5));
select is((select jsonb_array_length(page->'changes') from move_pages where n=4),0,'superseded last row yields empty final page');
select is((select page->>'next_cursor' from move_pages where n=4),'5','empty final page still advances to watermark');
select is((select page->>'has_more' from move_pages where n=4),'false','empty pass is complete');
insert into move_pages values (5,public.pull_food_log_changes_v2(5,1));
select is((select page->'changes'->0->>'id' from move_pages where n=5),'10000000-0000-4000-8000-000000000202','unseen row is not permanently skipped');
select is((select page->'changes'->0->>'meal_type' from move_pages where n=5),'Snack','latest meal arrives, intermediate states are not promised');
select is((select page->>'next_cursor' from move_pages where n=5),'6','last cursor reaches committed head');
select is(jsonb_array_length(public.pull_food_log_changes_v2(6,1)->'changes'),0,'subsequent pull has no remaining changes');
select is((select array_agg(server_revision order by server_revision) from public.food_logs),array[3,4,6]::bigint[],'canonical revisions remain unique and ordered after moves');
select * from finish();
rollback;
