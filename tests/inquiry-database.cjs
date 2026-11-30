const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

test('studio inquiry under explicit grants and row policies', async t => {
  const db = new PGlite();
  t.after(()=>db.close());
  // Only Supabase platform-owned schemas, roles and auth.uid are emulated.
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as
    $$select nullif(current_setting('test.uid',true),'')::uuid$$;
    create schema storage; create table storage.buckets(id text primary key,name text,public boolean);
    create table storage.objects(bucket_id text); alter table storage.objects enable row level security;`);
  const schema = fs.readFileSync('supabase/schema.sql','utf8').replace('create extension if not exists pgcrypto;', '');
  await db.exec(schema);
  await db.exec(fs.readFileSync("supabase/migrations/20261130000100_inquiry_email_queue.sql","utf8"));
  const id = '12345678-1234-4234-8234-123456789abc';
  await db.exec(`insert into auth.users values ('${id}'); insert into public.admin_users(user_id) values ('${id}'); set role anon`);
  const settings = await db.query('select id from public.site_settings');
  assert.equal(settings.rows.length,1);
  await db.query('insert into public.inquiries(name,email,phone,company,project_type,message,submission_token) values ($1,$2,$3,$4,$5,$6,$7)',
    ['Private visitor','visitor@example.invalid',null,'','Other','Test message',id]);
  await assert.rejects(db.query('select * from public.claim_inquiry_email_copies()'), {code:'42501'});
  await assert.rejects(db.query('select * from inquiry_private.email_queue'), {code:'42501'});
  await db.exec('reset role; set role authenticated');
  assert.equal((await db.query('select id from public.inquiries')).rows.length,0);
  await db.exec(`set test.uid='${id}'`);
  const inbox=await db.query('select message,is_read from public.inquiries order by created_at desc');
  assert.deepEqual(inbox.rows,[{message:'Test message',is_read:false}]);
  await assert.rejects(db.query('select * from public.claim_inquiry_email_copies()'), {code:'42501'});
  await db.exec('reset role; set role service_role');
  assert.equal((await db.query('select email from public.inquiries where submission_token=$1',[id])).rows[0].email,'visitor@example.invalid');
  const { rows: [job] } = await db.query('select * from public.claim_inquiry_email_copies()');
  assert.equal(job.message,'Test message');
  assert.equal((await db.query('select * from public.claim_inquiry_email_copies()')).rows.length,0);
  assert.equal((await db.query("select public.finish_inquiry_email_copy($1,'sent') as done", [job.inquiry_id])).rows[0].done,true);
  assert.equal((await db.query("select public.finish_inquiry_email_copy($1,'sent') as done", [job.inquiry_id])).rows[0].done,false);
  assert.equal((await db.query('select * from public.claim_inquiry_email_copies()')).rows.length,0);
});
