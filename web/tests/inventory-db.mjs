import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const bin = process.env.PG_BIN;
if (!bin?.startsWith("/")) throw new Error("Set PG_BIN to the absolute PostgreSQL bin directory.");
const root = await mkdtemp("/tmp/inventory-pg-");
const data = join(root, "data");
const pg = (name, args) => run(join(bin, name), args, {
  env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: root },
});
const sql = (...args) => pg("psql", [
  "-X", "-h", root, "-p", "5432", "-U", "fixture_owner", "-d", "postgres",
  "-v", "ON_ERROR_STOP=1", "-Atq", ...args,
]).then(({ stdout }) => stdout.trim());
const query = (statement) => sql("-c", statement);
const script = (name) => sql("-f", fileURLToPath(new URL(`../../supabase/${name}`, import.meta.url)));
const user = "00000000-0000-0000-0000-000000000001";
const admin = "00000000-0000-0000-0000-000000000002";
const part = "00000000-0000-0000-0000-000000000003";
const role = (id) => `set role authenticated; set "request.jwt.claim.sub" = '${id}';`;
const tx = (type, qty, grade = false) =>
  `select current_stock from public.apply_stock_transaction_by_part('${part}', '${type}', ${qty}, null, null, ${grade});`;
const reset = (stock) => query(`
  truncate public.stock_transactions, public.parts cascade;
  insert into public.parts(id,item_number,designation,current_stock)
  values ('${part}','FIXTURE','Fixture part',${stock});`);
const snapshot = () => query(`select json_build_object(
  'total', current_stock,
  'entries', (select count(*) from stock_transactions),
  'b', (select coalesce(sum(case when tx_type='IN' then qty else -qty end),0)
        from stock_transactions where is_b_grade),
  'actors', (select count(distinct created_by) from stock_transactions)
) from parts where id='${part}';`).then(JSON.parse);

let started = false;
try {
  await pg("initdb", ["-D", data, "-U", "fixture_owner", "-A", "trust", "--no-locale"]);
  await pg("pg_ctl", ["-D", data, "-l", join(root, "postgres.log"), "-o",
    `-c listen_addresses='' -c unix_socket_directories=${root} -c unix_socket_permissions=0700`,
    "-w", "start"]);
  started = true;
  assert.equal(await query("select (inet_server_addr() is null)::text || ':' || current_setting('data_directory');"), `true:${data}`);
  await query(`
    create role anon;
    create role authenticated;
    create schema auth;
    create schema storage;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create table storage.buckets(id text primary key, name text, public boolean);
    create table storage.objects(bucket_id text);
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to anon, authenticated;
    alter default privileges in schema public grant select, insert, update, delete on tables to anon, authenticated;
  `);
  await script("schema.sql");
  await script("auth_roles.sql");
  await query(`insert into auth.users values ('${user}','worker@example.invalid','{}'), ('${admin}','admin@example.invalid','{}');
    update public.profiles set role='admin' where id='${admin}';`);

  await reset(5);
  assert.equal(await query(`${role(user)} select count(*) from parts;`), "1");
  assert.equal(await query(`${role(user)} with changed as (update parts set designation='DENIED' returning id) select count(*) from changed;`), "0");
  assert.equal(await query(`${role(admin)} with changed as (update parts set designation='ADMIN' returning id) select count(*) from changed;`), "1");
  assert.equal(await query("select has_function_privilege('anon','public.apply_stock_transaction_by_part(uuid,text,numeric,text,timestamptz,boolean)','EXECUTE');"), "t");
  console.log("Fixture RLS: reads and admin-only part update verified; anonymous RPC execution grant present");

  async function concurrent(label, initial, first, second, expected, rejects = false) {
    await reset(initial);
    const calls = await Promise.allSettled([
      query(`begin; ${role(user)} ${first} select pg_sleep(0.25); commit;`),
      query(`${role(admin)} ${second}`),
    ]);
    const failures = calls.filter((call) => call.status === "rejected");
    assert.equal(failures.length, Number(rejects), label);
    if (rejects) assert.match(failures[0].reason.stderr, /Insufficient stock/);
    const actual = await snapshot();
    assert.deepEqual(actual, expected, label);
    console.log(label, { initial, actual });
  }

  await concurrent("Concurrent inbound 2 + 3", 5, tx("IN", 2), tx("IN", 3), { total: 10, entries: 2, b: 0, actors: 2 });
  await concurrent("Concurrent usage 2 + 3", 8, tx("OUT", 2), tx("OUT", 3), { total: 3, entries: 2, b: 0, actors: 2 });
  await concurrent("Concurrent inbound 3 and usage 2", 5, tx("IN", 3), tx("OUT", 2), { total: 6, entries: 2, b: 0, actors: 2 });
  await concurrent("Concurrent normal/B inbound 2 + 3", 5, tx("IN", 2), tx("IN", 3, true), { total: 10, entries: 2, b: 3, actors: 2 });
  await concurrent("Concurrent usage 4 + 4 with insufficient stock", 5, tx("OUT", 4), tx("OUT", 4), { total: 1, entries: 1, b: 0, actors: 1 }, true);

  await reset(5);
  assert.equal(await query(`${role(user)} select current_stock from parts;`), "5.00");
  await query(`${role(admin)} ${tx("OUT", 4)}`);
  await assert.rejects(query(`${role(user)} ${tx("OUT", 2)}`), /Insufficient stock/);
  assert.deepEqual(await snapshot(), { total: 1, entries: 1, b: 0, actors: 1 });

  await reset(5);
  await query(`begin; ${role(user)} ${tx("IN", 2)} rollback;`);
  assert.deepEqual(await snapshot(), { total: 5, entries: 0, b: 0, actors: 0 });
  console.log("Rolled-back write leaves stock and history untouched");

  await reset(5);
  const repeat = `${role(user)} ${tx("IN", 2)}`;
  await query(repeat);
  await query(repeat);
  assert.deepEqual(await snapshot(), { total: 9, entries: 2, b: 0, actors: 1 });
  console.log("Discarded first response + identical retry: both operations committed");

  await reset(5);
  await assert.rejects(query(`${role(user)} ${tx("OUT", 6)}`), /Insufficient stock/);
  assert.deepEqual(await snapshot(), { total: 5, entries: 0, b: 0, actors: 0 });
  await query(`${role(user)} ${tx("OUT", 2)}`);
  await query(`
    create function public.fixture_reject_entry() returns trigger language plpgsql as $$
    begin
      if current_setting('fixture.reject_entry', true) = 'on' then
        raise exception 'Fixture ledger write rejected';
      end if;
      return new;
    end; $$;
    create trigger fixture_reject_entry before insert on stock_transactions
    for each row execute function fixture_reject_entry();
  `);
  const rejectEntry = `${role(user)} set fixture.reject_entry = 'on';`;
  await assert.rejects(query(`${rejectEntry} ${tx("IN", 2, true)}`), /Fixture ledger write rejected/);
  await assert.rejects(query(`${rejectEntry} ${tx("IN", 2)}`), /Fixture ledger write rejected/);
  assert.deepEqual(await snapshot(), { total: 3, entries: 1, b: 0, actors: 1 });
  await query(`${role(admin)} ${tx("OUT", 1)}`);
  await query(`${role(user)} ${tx("OUT", 2)} ${tx("IN", 2, true)}`);
  assert.deepEqual(await snapshot(), { total: 2, entries: 4, b: 2, actors: 2 });
  console.log("Split reclassification: first failure, failed second step/compensation, intervening usage and retry verified at RPC level");

  await reset(5);
  await query(`${role(user)} ${tx("OUT", 2)}`);
  await assert.rejects(query(`${rejectEntry} ${tx("IN", 2, true)}`), /Fixture ledger write rejected/);
  await query(`${role(user)} ${tx("IN", 2)}`);
  assert.deepEqual(await snapshot(), { total: 5, entries: 2, b: 0, actors: 1 });
  console.log("Successful compensation restores stock and leaves two ledger entries");

  await script("stock_atomic_v2.sql");
  const id = (n) => `00000000-0000-0000-0001-${String(n).padStart(12, "0")}`;
  const save = (n, type, qty, b = false, convert = false, date = "null") =>
    `select public.save_stock_operation('${id(n)}','${part}','${type}',${qty},null,${date},${b},${convert});`;
  await reset(5);
  await assert.rejects(query(`set role anon; ${save(1,"IN",1)}`), /permission denied/);
  await assert.rejects(query(`${role(user)} ${tx("IN",1)}`), /permission denied/);
  await assert.rejects(query(`${role(user)} ${save(1,"OUT",1,true)}`), /Insufficient stock: B_GRADE/);
  await assert.rejects(query(`${role(user)} ${save(1,"OUT",6)}`), /Insufficient stock: NORMAL/);
  const request = `${role(user)} ${save(1,"OUT",2,false,true)}`;
  const [first, second] = await Promise.all([query(request), query(request)]);
  assert.deepEqual(JSON.parse(first), JSON.parse(second));
  assert.deepEqual(await snapshot(), { total: 5, entries: 2, b: 2, actors: 1 });
  await assert.rejects(query(`${role(user)} ${save(1,"OUT",1,false,true)}`), /Stock request conflict/);
  await assert.rejects(query(`${role(admin)} ${save(1,"OUT",2,false,true)}`), /Stock request conflict/);
  assert.equal(await query(`${role(admin)} select public.stock_operation_result('${id(1)}');`), "");
  const savedDate = JSON.parse(first).workDate;
  assert.equal(await query("select (((clock_timestamp() at time zone 'Asia/Seoul')-interval '7 hours')::date)::text;"), savedDate);
  assert.equal(await query(`select count(*) from stock_transactions where (created_at at time zone 'Asia/Seoul')::date='${savedDate}';`), "2");
  const boundaries = [
    ["2026-12-04 06:59+09", "2026-12-03"], ["2026-12-04 07:00+09", "2026-12-04"],
    ["2026-12-04 23:59+09", "2026-12-04"], ["2026-12-05 00:00+09", "2026-12-04"],
    ["2027-01-01 06:59+09", "2026-12-31"], ["2027-01-01 07:00+09", "2027-01-01"],
    ["2024-03-01 06:59+09", "2024-02-29"],
  ];
  for (const [instant, date] of boundaries) {
    assert.equal(await query(`set time zone 'America/Los_Angeles'; select public.stock_work_date('${instant}');`), date);
  }
  await query(`${role(admin)} ${save(2,"IN",2,true,false,"'2024-02-29'")}`);
  assert.deepEqual(await snapshot(), { total: 7, entries: 3, b: 4, actors: 2 });
  await query(`create function public.fixture_reject_b() returns trigger language plpgsql as $$
    begin if new.is_b_grade then raise exception 'B grade ledger failure'; end if; return new; end $$;
    create trigger fixture_reject_b before insert on stock_transactions
      for each row execute function fixture_reject_b();`);
  await assert.rejects(query(`${role(user)} ${save(3,"OUT",1,false,true)}`), /B grade ledger failure/);
  assert.deepEqual(await snapshot(), { total: 7, entries: 3, b: 4, actors: 2 });
  assert.equal(await query(`select count(*) from stock_operation_requests where request_id='${id(3)}';`), "0");
  await query("drop trigger fixture_reject_b on stock_transactions;");
  await reset(5);
  await query(`insert into stock_transactions(part_id,tx_type,qty,is_b_grade) values ('${part}','OUT',2,true);`);
  await assert.rejects(query(`${role(user)} ${save(4,"OUT",1,true)}`), /Insufficient stock: B_GRADE/);
  await query(`${role(user)} ${save(5,"IN",1,true)}`);
  assert.deepEqual(await snapshot(), { total: 6, entries: 2, b: -1, actors: 1 });
  await concurrent("New RPC independent inbound and usage", 5,
    save(10,"IN",2,true), save(11,"OUT",3), { total: 4, entries: 2, b: 2, actors: 2 });
  await concurrent("New RPC grade shortage race", 5,
    save(12,"OUT",4), save(13,"OUT",4), { total: 1, entries: 1, b: 0, actors: 1 }, true);
  console.log("Atomic RPC: grade shortage, authenticated access, duplicate/concurrent replay, actor isolation, work date and rollback verified");
  await script("stock_corrections_v3.sql");
  await reset(5);
  await query(`${role(user)} ${save(20,"IN",3,true)}`);
  const entry = await query("select id from stock_transactions;");
  const edit = `select public.correct_stock_entry('${id(21)}','${entry}',false,'IN',4,null,'2026-12-04T00:00:00+09',true);`;
  await assert.rejects(query(`${role(user)} ${edit}`), /Admin required/);
  await Promise.all([query(`${role(admin)} ${edit}`), query(`${role(admin)} ${edit}`), query(`${role(user)} ${save(22,"OUT",1,true)}`)]);
  assert.deepEqual(await snapshot(), { total: 8, entries: 2, b: 3, actors: 1 });
  assert.equal(await query("select count(*) from stock_correction_log where before_entry->>'qty'='3.00' and after_entry->>'qty'='4.00';"), "1");
  const remove = (request, target) =>
    `select public.correct_stock_entry('${id(request)}','${target}',true,null,null,null,null,null);`;
  await assert.rejects(query(`${role(admin)} ${remove(23,entry)}`), /Correction would reduce insufficient stock/);
  const usage = await query("select id from stock_transactions where tx_type='OUT';");
  await query(`${role(admin)} ${remove(24,usage)}`);
  await query(`${role(admin)} ${remove(24,usage)}`);
  await query(`${role(admin)} ${remove(25,entry)}`);
  assert.deepEqual(await snapshot(), { total: 5, entries: 0, b: 0, actors: 0 });
  await query(`${role(user)} ${save(26,"OUT",2,false,true)}`);
  for (const linked of (await query("select id from stock_transactions;")).split("\n")) {
    await assert.rejects(query(`${role(admin)} ${remove(27,linked)}`), /Linked reclassification/);
  }
  await query(`${role(user)} ${save(28,"IN",2)}`);
  const normal = await query("select id from stock_transactions where tx_type='IN' and not is_b_grade;");
  await query(`create function public.fixture_reject_delete() returns trigger language plpgsql as $$
    begin raise exception 'Fixture correction failure'; end $$;
    create trigger fixture_reject_delete before delete on stock_transactions
      for each row execute function fixture_reject_delete();`);
  await assert.rejects(query(`${role(admin)} ${remove(29,normal)}`), /Fixture correction failure/);
  assert.deepEqual(await snapshot(), { total: 7, entries: 3, b: 2, actors: 1 });
  assert.equal(await query(`select count(*) from stock_correction_log where request_id='${id(29)}';`), "0");
  console.log("Admin correction: role, concurrency, audit, duplicate edit/delete, grade guard, linked history and rollback verified");
  await query("drop trigger fixture_reject_delete on stock_transactions;");
  await script("stock_recovery_v4.sql");
  const correctionResult = `select public.stock_correction_result('${id(24)}');`;
  assert.deepEqual(JSON.parse(await query(`${role(admin)} ${correctionResult}`)), { ok: true });
  await assert.rejects(query(`${role(user)} ${correctionResult}`), /Admin required/);
  await assert.rejects(query(`set role anon; ${correctionResult}`), /permission denied/);
  assert.equal(await query(`${role(admin)} select public.stock_correction_result('${id(29)}');`), "");
  await reset(5);
  const classify = `${role(user)} ${save(30,"OUT",2,false,true)}`;
  const [one, two] = await Promise.all([query(classify), query(classify)]);
  assert.equal(one, two);
  assert.equal(await query(`select string_agg(direction,',' order by direction)
    from stock_reclassification_entries where request_id='${id(30)}';`), "IN,OUT");
  assert.deepEqual(await snapshot(), { total: 5, entries: 2, b: 2, actors: 1 });
  await query(`${role(user)} ${save(31,"IN",1,true)}`);
  assert.equal(await query("select count(*) from stock_reclassification_entries;"), "2");
  await query("create trigger fixture_reject_b before insert on stock_transactions for each row execute function fixture_reject_b();");
  await assert.rejects(query(`${role(user)} ${save(32,"OUT",1,false,true)}`), /B grade ledger failure/);
  assert.equal(await query(`select count(*) from stock_reclassification_entries where request_id='${id(32)}';`), "0");
  assert.deepEqual(await snapshot(), { total: 6, entries: 3, b: 3, actors: 1 });
  console.log("Recovery result permissions and exact reclassification pair verified");
} finally {
  if (started) await pg("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
  await rm(root, { recursive: true, force: true });
}
