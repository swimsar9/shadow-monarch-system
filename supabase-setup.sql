-- THE SYSTEM · Private Hunter Cloud Save · Supabase SQL Editor
-- Run this inside YOUR Supabase project's SQL Editor before using cloud sync.
-- Table access is restricted to the signed-in owner of each row.
create table if not exists public.hunter_cloud_saves (
  user_id uuid primary key references auth.users(id) on delete cascade,
  progress jsonb not null default '{}'::jsonb,
  revision bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.hunter_cloud_saves enable row level security;
revoke all on public.hunter_cloud_saves from anon;
grant select, insert, update on public.hunter_cloud_saves to authenticated;

drop policy if exists "hunter_cloud_select_owner" on public.hunter_cloud_saves;
create policy "hunter_cloud_select_owner" on public.hunter_cloud_saves
 for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "hunter_cloud_insert_owner" on public.hunter_cloud_saves;
create policy "hunter_cloud_insert_owner" on public.hunter_cloud_saves
 for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists "hunter_cloud_update_owner" on public.hunter_cloud_saves;
create policy "hunter_cloud_update_owner" on public.hunter_cloud_saves
 for update to authenticated
 using ((select auth.uid()) = user_id)
 with check ((select auth.uid()) = user_id);

-- Optimistic revision counter: every successful update increments the server revision.
-- The client updates only if the revision it last read still matches,
-- so simultaneous updates are retried and merged instead of blindly overwritten.
create or replace function public.bump_hunter_cloud_revision()
returns trigger language plpgsql
set search_path = ''
as $$
begin
  new.revision := old.revision + 1;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists bump_hunter_cloud_revision on public.hunter_cloud_saves;
create trigger bump_hunter_cloud_revision
before update on public.hunter_cloud_saves
for each row execute function public.bump_hunter_cloud_revision();
