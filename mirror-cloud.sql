-- ============================================================================
-- Зеркало чата dchat в облачный Supabase
-- Проект: https://ywgwbtddufsxfmhbarng.supabase.co
-- Выполнить: Supabase Dashboard → SQL Editor → New query → вставить весь файл → Run
-- ============================================================================

create table if not exists public.dchat_rooms (
  slug  text primary key,
  title text not null default ''
);

create table if not exists public.dchat_names (
  name_norm text primary key,
  token     text not null
);

create table if not exists public.dchat_messages (
  id     text primary key,
  room   text    not null default 'general',
  name   text    not null default '',
  text   text    not null default '',
  ts     bigint  not null default 0,
  token  text    not null default '',
  edited boolean not null default false
);

create table if not exists public.dchat_subs (
  endpoint text primary key,
  p256dh   text not null default '',
  auth     text not null default '',
  name     text not null default ''
);

-- RLS: аноним (publishable key) может только читать, писать никто.
-- Записи в зеркало делает сам чат-сервер сервисным ключом (service_role) —
-- он обходит RLS, поэтому отдельных политик записи не нужно.
alter table public.dchat_rooms    enable row level security;
alter table public.dchat_names    enable row level security;
alter table public.dchat_messages enable row level security;
alter table public.dchat_subs     enable row level security;

drop policy if exists "mirror read" on public.dchat_rooms;
drop policy if exists "mirror read" on public.dchat_names;
drop policy if exists "mirror read" on public.dchat_messages;
drop policy if exists "mirror read" on public.dchat_subs;

create policy "mirror read" on public.dchat_rooms    for select to anon using (true);
create policy "mirror read" on public.dchat_names    for select to anon using (true);
create policy "mirror read" on public.dchat_messages for select to anon using (true);
create policy "mirror read" on public.dchat_subs     for select to anon using (true);
