"""Real independent PostgreSQL sessions; only an explicitly labelled synthetic DB.

Usage: python supabase/tests/run_move_meal_concurrency.py --container NAME --database meal_NAME
Requires Docker and the already-running approved local database image. Never pulls,
resets, links, or discovers database credentials. Fixtures are synthetic and committed
only in the explicitly supplied disposable database; run once per fresh database.
"""
import argparse
import json
import subprocess
import time
import uuid


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--container", required=True)
    parser.add_argument("--database", required=True)
    args = parser.parse_args()
    info = json.loads(subprocess.check_output(["docker", "inspect", args.container], text=True))[0]
    assert info["Config"]["Labels"].get("caloribite.purpose") == "move-meal-synthetic"
    assert args.database.startswith("meal_") and args.database.replace("_", "").isalnum()
    command = ["docker", "exec", "-i", args.container, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
               "-U", "supabase_admin", "-d", args.database]

    def sql(query):
        result = subprocess.run(command, input=query, text=True, capture_output=True, timeout=30)
        if result.returncode:
            raise AssertionError(result.stderr)
        return result.stdout.strip()

    user = str(uuid.uuid4())
    prefix = f"set role authenticated; set request.jwt.claim.sub='{user}'; "

    def create(entry, legacy=False):
        payload = [{"id": entry, "mutation_id": str(uuid.uuid4()), "kind": "create", "snapshot": {
            "food_name": "Synthetic concurrency fixture", "calories": 1.234, "protein": 0,
            "carbs": 2.5, "fat": 0, "meal_type": "Breakfast", "logged_date": "2024-01-01",
            "client_created_at": "2024-01-01T00:00:00Z"}}]
        rpc = "apply_food_log_mutations" if legacy else "apply_food_log_mutations_v2"
        return f"select server_revision from public.{rpc}('{json.dumps(payload)}');"

    def move(entry, mutation, revision, meal):
        return f"select public.move_food_log_meal_v2('{entry}','{mutation}',{revision},'{meal}');"

    def delete(entry):
        payload = [{"id": entry, "mutation_id": str(uuid.uuid4()), "kind": "delete", "snapshot": {
            "food_name": "Synthetic concurrency fixture", "calories": 1.234, "protein": 0,
            "carbs": 2.5, "fat": 0, "meal_type": "Breakfast", "logged_date": "2024-01-01",
            "client_created_at": "2024-01-01T00:00:00Z"}}]
        return f"select server_revision from public.apply_food_log_mutations_v2('{json.dumps(payload)}');"

    def start(name, query, hold=False, authenticated=True):
        proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        proc.stdin.write(f"set application_name='{name}'; begin; " + (prefix if authenticated else "") + query + "\n")
        if hold:
            # Keep the real transaction open until the competing session has
            # demonstrably blocked. No sleeps or modified RPC instrumentation.
            proc.stdin.flush()
        else:
            proc.stdin.write("commit;\n")
            proc.stdin.close()
        return proc

    def finish(proc):
        if not proc.stdin.closed:
            proc.stdin.write("commit;\n")
            proc.stdin.close()
        proc.wait(timeout=30)
        out, error = proc.stdout.read().strip(), proc.stderr.read()
        assert proc.returncode == 0, error
        return out

    def wait_for(name, condition):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if sql(f"select count(*) from pg_stat_activity where application_name='{name}' and {condition};") == "1":
                return
            time.sleep(0.05)
        raise AssertionError(f"session {name} did not reach {condition}")

    def race(first_query, second_query):
        holder = start("meal_holder", first_query, hold=True)
        try:
            wait_for("meal_holder", "state='idle in transaction'")
            waiter = start("meal_waiter", second_query)
            try:
                wait_for("meal_waiter", "wait_event_type='Lock'")
                return finish(holder), finish(waiter)
            finally:
                if waiter.poll() is None:
                    waiter.kill()
        finally:
            if holder.poll() is None:
                holder.kill()

    def new_account():
        nonlocal user, prefix
        user = str(uuid.uuid4())
        prefix = f"set role authenticated; set request.jwt.claim.sub='{user}'; "
        sql(f"insert into auth.users(id) values('{user}');")

    def revisions(expected):
        actual = json.loads(sql(prefix + "select coalesce(jsonb_agg(server_revision order by server_revision),'[]') from public.food_logs;"))
        assert actual == expected, (actual, expected)
        assert len(actual) == len(set(actual))
        head = sql(prefix + "select revision from public.food_log_sync_state;")
        assert head == (str(max(expected)) if expected else ""), head

    assert sql("select legacy_enabled and not moves_enabled from food_log_private.protocol;") == "t", "fresh pre-cutover DB required"
    for legacy_first, legacy_second in [(False, False), (True, False), (False, True), (True, True)]:
        new_account()
        a, b = str(uuid.uuid4()), str(uuid.uuid4())
        one, two = race(create(a, legacy_first), create(b, legacy_second))
        assert (int(one), int(two)) == (1, 2)
        revisions([1, 2])
        print(f"PASS: concurrent first creates ({'legacy' if legacy_first else 'v2'}/{'legacy' if legacy_second else 'v2'}) allocate revisions 1,2")

    new_account()
    legacy = start("meal_legacy_holder", "select public.pull_food_log_changes();", hold=True)
    wait_for("meal_legacy_holder", "state='idle in transaction'")
    cutover = start("meal_cutover", "update food_log_private.protocol set legacy_enabled=false,moves_enabled=true;", authenticated=False)
    wait_for("meal_cutover", "wait_event_type='Lock'")
    finish(legacy)
    finish(cutover)
    assert sql("select not legacy_enabled and moves_enabled from food_log_private.protocol;") == "t"
    print("PASS: local cutover waits for in-flight legacy sync transaction")

    for move_first in [True, False]:
        new_account()
        entry, mid = str(uuid.uuid4()), str(uuid.uuid4())
        revisions([])
        moving, creating = move(entry, mid, 1, "Lunch"), create(entry)
        first, second = race(moving if move_first else creating, creating if move_first else moving)
        if move_first:
            assert json.loads(first)["outcome"] == "missing"
            assert int(second) == 1
            revisions([1])
            assert json.loads(sql(prefix + moving))["outcome"] == "missing"
        else:
            assert int(first) == 1
            assert json.loads(second)["outcome"] == "applied"
            assert json.loads(second)["applied_revision"] == 2
            revisions([2])
        # A further allocation must follow the committed head without collision.
        expected = 2 if move_first else 3
        assert int(sql(prefix + create(str(uuid.uuid4())))) == expected
        revisions([1, 2] if move_first else [2, 3])
        print(f"PASS: absent-state {'move/create' if move_first else 'create/move'} serializes without revision collision")

    new_account()
    entry = str(uuid.uuid4())
    revision = int(sql(prefix + create(entry)))
    first_id, second_id = str(uuid.uuid4()), str(uuid.uuid4())
    first, second = race(move(entry, first_id, revision, "Lunch"), move(entry, second_id, revision, "Dinner"))
    assert json.loads(first)["outcome"] == "applied"
    assert json.loads(second)["outcome"] == "conflict"
    assert sql(prefix + f"select meal_type from public.food_logs where id='{entry}';") == "Lunch"
    revisions([2])
    print("PASS: concurrent devices serialize; stale loser receives explicit conflict")
    current_revision = json.loads(first)["applied_revision"]
    sql(prefix + move(entry, str(uuid.uuid4()), current_revision, "Snack"))
    retry = json.loads(sql(prefix + move(entry, first_id, revision, "Lunch")))
    assert retry["row"]["meal_type"] == "Snack"
    assert json.loads(sql(prefix + move(entry, second_id, revision, "Dinner")))["outcome"] == "conflict"
    revisions([3])
    print("PASS: old successful/rejected retries never overwrite later intent")

    for delete_first in [False, True]:
        new_account()
        entry = str(uuid.uuid4())
        revision = int(sql(prefix + create(entry)))
        mid = str(uuid.uuid4())
        moving, deleting = move(entry, mid, revision, "Lunch"), delete(entry)
        first, second = race(deleting if delete_first else moving, moving if delete_first else deleting)
        if delete_first:
            assert json.loads(second)["outcome"] == "deleted"
            revisions([2])
        else:
            assert json.loads(first)["applied_revision"] == 2
            assert int(second) == 3
            revisions([3])
        assert sql(prefix + f"select deleted_at is not null from public.food_logs where id='{entry}';") == "t"
        assert json.loads(sql(prefix + moving))["row"]["deleted_at"] is not None
        print(f"PASS: {'delete then move' if delete_first else 'move then delete'} stays terminal")

    # Newest version of both an already-seen and an unseen row crosses a
    # committed watermark in separate sessions; no historical row is promised.
    new_account()
    entries = [str(uuid.uuid4()) for _ in range(3)]
    for revision, entry in enumerate(entries, 1):
        assert int(sql(prefix + create(entry))) == revision
    page = json.loads(sql(prefix + "select public.pull_food_log_changes_v2(0,1);"))
    assert (page['watermark'], page['next_cursor'], page['has_more']) == (3, 1, True)
    assert page['changes'][0]['id'] == entries[0]
    for entry, revision, expected in [(entries[0], 1, 4), (entries[1], 2, 5)]:
        moved = json.loads(sql(prefix + move(entry, str(uuid.uuid4()), revision, 'Lunch')))
        assert moved['applied_revision'] == expected
    page = json.loads(sql(prefix + "select public.pull_food_log_changes_v2(1,1,3);"))
    assert (page['watermark'], page['next_cursor'], page['has_more']) == (3, 3, False)
    assert [row['id'] for row in page['changes']] == [entries[2]]
    first = json.loads(sql(prefix + "select public.pull_food_log_changes_v2(3,1);"))
    assert (first['watermark'], first['next_cursor'], first['has_more']) == (5, 4, True)
    assert first['changes'][0]['id'] == entries[0] and first['changes'][0]['meal_type'] == 'Lunch'
    last = json.loads(sql(prefix + "select public.pull_food_log_changes_v2(4,1,5);"))
    assert (last['watermark'], last['next_cursor'], last['has_more']) == (5, 5, False)
    assert last['changes'][0]['id'] == entries[1] and last['changes'][0]['meal_type'] == 'Lunch'
    assert json.loads(sql(prefix + "select public.pull_food_log_changes_v2(5,1);"))['changes'] == []
    revisions([3, 4, 5])
    print('PASS: committed between-page moves reappear in the subsequent watermarked pull; cursors converge')


if __name__ == "__main__":
    main()
