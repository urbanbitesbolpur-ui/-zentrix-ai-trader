create table if not exists public.chat_conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New chat' check (char_length(title) between 1 and 120),
  symbol text not null default 'XAUUSD',
  active_timeframe text not null default '1m' check (active_timeframe in ('1m','5m','15m','30m','1h','4h','1d')),
  chart_state jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_message_at timestamptz not null default now()
);

create table if not exists public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.chat_conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  client_message_id uuid not null,
  role text not null check (role in ('user','assistant')),
  title text not null default 'ZENTRIX',
  content text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (conversation_id, client_message_id)
);

create index if not exists chat_conversations_user_last_message_idx
  on public.chat_conversations(user_id, last_message_at desc);
create index if not exists chat_messages_conversation_created_idx
  on public.chat_messages(conversation_id, created_at);

alter table public.chat_conversations enable row level security;
alter table public.chat_messages enable row level security;

drop policy if exists chat_conversations_owner_select on public.chat_conversations;
create policy chat_conversations_owner_select on public.chat_conversations
  for select to authenticated
  using (user_id = (select auth.uid()) and (select private.is_zentrix_owner()));

drop policy if exists chat_conversations_owner_insert on public.chat_conversations;
create policy chat_conversations_owner_insert on public.chat_conversations
  for insert to authenticated
  with check (user_id = (select auth.uid()) and (select private.is_zentrix_owner()));

drop policy if exists chat_conversations_owner_update on public.chat_conversations;
create policy chat_conversations_owner_update on public.chat_conversations
  for update to authenticated
  using (user_id = (select auth.uid()) and (select private.is_zentrix_owner()))
  with check (user_id = (select auth.uid()) and (select private.is_zentrix_owner()));

drop policy if exists chat_conversations_owner_delete on public.chat_conversations;
create policy chat_conversations_owner_delete on public.chat_conversations
  for delete to authenticated
  using (user_id = (select auth.uid()) and (select private.is_zentrix_owner()));

drop policy if exists chat_messages_owner_select on public.chat_messages;
create policy chat_messages_owner_select on public.chat_messages
  for select to authenticated
  using (
    user_id = (select auth.uid())
    and (select private.is_zentrix_owner())
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  );

drop policy if exists chat_messages_owner_insert on public.chat_messages;
create policy chat_messages_owner_insert on public.chat_messages
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (select private.is_zentrix_owner())
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  );

drop policy if exists chat_messages_owner_update on public.chat_messages;
create policy chat_messages_owner_update on public.chat_messages
  for update to authenticated
  using (
    user_id = (select auth.uid())
    and (select private.is_zentrix_owner())
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  )
  with check (
    user_id = (select auth.uid())
    and (select private.is_zentrix_owner())
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  );

drop policy if exists chat_messages_owner_delete on public.chat_messages;
create policy chat_messages_owner_delete on public.chat_messages
  for delete to authenticated
  using (
    user_id = (select auth.uid())
    and (select private.is_zentrix_owner())
    and exists (
      select 1 from public.chat_conversations c
      where c.id = conversation_id and c.user_id = (select auth.uid())
    )
  );

grant select, insert, update, delete on public.chat_conversations to authenticated;
grant select, insert, update, delete on public.chat_messages to authenticated;
