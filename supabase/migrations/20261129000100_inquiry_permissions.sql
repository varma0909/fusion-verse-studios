-- Upgrade the existing studio schema. All changes roll back together on drift.
begin;
do $$
declare
  relation regclass;
begin
  foreach relation in array array[
    'public.inquiries'::regclass, 'public.projects'::regclass, 'public.brands'::regclass,
    'public.team_members'::regclass, 'public.site_settings'::regclass, 'storage.objects'::regclass
  ] loop
    if not (select relrowsecurity from pg_class where oid = relation) then
      raise exception 'Expected row-level security on %', relation;
    end if;
  end loop;
end $$;

-- RLS policies filter rows after PostgreSQL checks table privileges.
grant usage on schema public to anon, authenticated, service_role;
grant select on public.projects, public.brands, public.team_members, public.site_settings to anon, authenticated;
grant insert (name, email, phone, company, project_type, message, submission_token)
  on public.inquiries to anon, authenticated;
grant select, update, delete on public.inquiries to authenticated;
grant select on public.inquiries to service_role;
grant insert, update, delete on public.projects, public.brands, public.team_members, public.site_settings to authenticated;

alter policy "Admins manage projects" on public.projects to authenticated;
alter policy "Admins manage brands" on public.brands to authenticated;
alter policy "Admins manage team" on public.team_members to authenticated;
alter policy "Admins manage inquiries" on public.inquiries to authenticated;
alter policy "Admins update inquiries" on public.inquiries to authenticated;
alter policy "Admins delete inquiries" on public.inquiries to authenticated;
alter policy "Admins manage settings" on public.site_settings to authenticated;
alter policy "Admin media upload" on storage.objects to authenticated;
alter policy "Admin media update" on storage.objects to authenticated;
alter policy "Admin media delete" on storage.objects to authenticated;
commit;
