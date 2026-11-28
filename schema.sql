create table if not exists public.dchb_7f3a_user_vault (
  user_id uuid primary key references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint dchb_user_vault_object check (jsonb_typeof(data) = 'object'),
  constraint dchb_user_vault_size check (octet_length(data::text) <= 1048576)
);

alter table public.dchb_7f3a_user_vault enable row level security;

revoke all on public.dchb_7f3a_user_vault from anon, authenticated;
grant select, insert, update on public.dchb_7f3a_user_vault to authenticated;

drop policy if exists "Users read their own DomoChabb data" on public.dchb_7f3a_user_vault;
create policy "Users read their own DomoChabb data"
  on public.dchb_7f3a_user_vault for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users create their own DomoChabb data" on public.dchb_7f3a_user_vault;
create policy "Users create their own DomoChabb data"
  on public.dchb_7f3a_user_vault for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users update their own DomoChabb data" on public.dchb_7f3a_user_vault;
create policy "Users update their own DomoChabb data"
  on public.dchb_7f3a_user_vault for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create table if not exists public.dchb_user_roles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  role text not null default 'user' check (role in ('user', 'admin')),
  created_at timestamptz not null default now()
);

alter table public.dchb_user_roles enable row level security;
revoke all on public.dchb_user_roles from anon, authenticated;
grant select on public.dchb_user_roles to authenticated;

drop policy if exists "Users read their own DomoChabb role" on public.dchb_user_roles;
create policy "Users read their own DomoChabb role"
  on public.dchb_user_roles for select
  to authenticated
  using (auth.uid() = user_id);

create or replace function public.dchb_sync_user_role()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  assigned_role text := 'user';
begin
  if new.email_confirmed_at is not null
    and lower(new.email) = 'theochbrt@gmail.com' then
    assigned_role := 'admin';
  end if;

  insert into public.dchb_user_roles (user_id, email, role)
  values (new.id, lower(new.email), assigned_role)
  on conflict (user_id) do update
    set email = excluded.email, role = excluded.role;

  return new;
end;
$$;

drop trigger if exists dchb_auth_user_role_sync on auth.users;
create trigger dchb_auth_user_role_sync
  after insert or update of email, email_confirmed_at on auth.users
  for each row execute function public.dchb_sync_user_role();

insert into public.dchb_user_roles (user_id, email, role)
select id, lower(email),
  case
    when email_confirmed_at is not null and lower(email) = 'theochbrt@gmail.com' then 'admin'
    else 'user'
  end
from auth.users
where email is not null
on conflict (user_id) do update
  set email = excluded.email, role = excluded.role;
