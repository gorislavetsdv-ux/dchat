-- ============================================================================
-- Закрытие анонимного чтения зеркала (рекомендуется для облачного Supabase).
-- Чат и читает, и пишет зеркалом service_role — он обходит RLS, поэтому
-- анониму не нужно ничего: ни чтения, ни записи.
-- Особенно важно: в dchat_names лежат токены имён, а в dchat_subs — endpoints
-- push-подписок. Выполни в SQL Editor дашборда (Query → Run):
-- ============================================================================

drop policy if exists "mirror read" on public.dchat_rooms;
drop policy if exists "mirror read" on public.dchat_names;
drop policy if exists "mirror read" on public.dchat_messages;
drop policy if exists "mirror read" on public.dchat_subs;

-- Проверка: эти запросы с publishable/anon-ключом должны вернуть 0 строк или ошибку:
-- select count(*) from public.dchat_names;      -- не должно быть видно
-- select count(*) from public.dchat_subs;       -- не должно быть видно
