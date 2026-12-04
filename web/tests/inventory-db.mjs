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
  truncate public.stock_transactions, public.parts;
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

  await reset(5);
  await query(`${role(user)} ${tx("OUT", 1, true)}`);
  assert.deepEqual(await snapshot(), { total: 4, entries: 1, b: -1, actors: 1 });
  console.log("Grade isolation gap: B-grade usage succeeds against positive total even with zero B-grade stock");
} finally {
  if (started) await pg("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
  await rm(root, { recursive: true, force: true });
}
