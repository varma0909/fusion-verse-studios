begin;

create schema if not exists inquiry_private;
revoke all on schema inquiry_private from public, anon, authenticated, service_role;

create table inquiry_private.email_queue (
  inquiry_id uuid primary key references public.inquiries(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'uncertain')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  touched_at timestamptz not null default now()
);
create index inquiry_email_pending_idx on inquiry_private.email_queue(next_attempt_at) where status = 'pending';
alter table inquiry_private.email_queue enable row level security;
revoke all on inquiry_private.email_queue from public, anon, authenticated, service_role;

create function inquiry_private.enqueue_email() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into inquiry_private.email_queue(inquiry_id) values (new.id);
  return new;
end;
$$;
revoke all on function inquiry_private.enqueue_email() from public, anon, authenticated, service_role;
create trigger queue_inquiry_email after insert on public.inquiries
for each row execute function inquiry_private.enqueue_email();

create function public.claim_inquiry_email_copies() returns table (
  inquiry_id uuid, name text, email text, phone text, company text,
  project_type text, message text, created_at timestamptz
) language sql security definer set search_path = '' as $$
  -- A dead worker may have sent the message. Do not replay automatically.
  update inquiry_private.email_queue set status = 'uncertain', touched_at = now()
  where status = 'sending' and touched_at < now() - interval '5 minutes';

  with candidates as (
    select q.inquiry_id from inquiry_private.email_queue q
    where q.status = 'pending' and q.next_attempt_at <= now()
    order by q.next_attempt_at, q.inquiry_id limit 5 for update skip locked
  ), claimed as (
    update inquiry_private.email_queue q
    set status = 'sending', attempts = q.attempts + 1, touched_at = now()
    from candidates c where c.inquiry_id = q.inquiry_id returning q.inquiry_id
  )
  select i.id, i.name, i.email, i.phone, i.company, i.project_type, i.message, i.created_at
  from claimed join public.inquiries i on i.id = claimed.inquiry_id;
$$;

create function public.finish_inquiry_email_copy(p_id uuid, p_outcome text) returns boolean
language sql security definer set search_path = '' as $$
  with finished as (
    update inquiry_private.email_queue q
    set status = case
        when p_outcome = 'retry' and q.attempts < 5 then 'pending'
        when p_outcome = 'retry' then 'failed'
        else p_outcome end,
      next_attempt_at = now() + make_interval(mins => (1 << least(q.attempts, 5))),
      touched_at = now()
    where q.inquiry_id = p_id and q.status = 'sending'
      and p_outcome in ('sent', 'failed', 'retry', 'uncertain')
    returning 1
  ) select exists(select 1 from finished);
$$;

revoke all on function public.claim_inquiry_email_copies() from public, anon, authenticated;
revoke all on function public.finish_inquiry_email_copy(uuid, text) from public, anon, authenticated;
grant execute on function public.claim_inquiry_email_copies() to service_role;
grant execute on function public.finish_inquiry_email_copy(uuid, text) to service_role;
commit;
