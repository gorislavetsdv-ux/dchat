-- «Пароль ника» (сборка 36): колонка phash в таблице имён.
-- Выполни ДО применения сборки 36 через updater.

-- 1) Локальная БД на VPS (одна команда в терминале):
-- docker exec supabase-db psql -U postgres -d postgres -c "ALTER TABLE public.dchat_names ADD COLUMN IF NOT EXISTS phash text; NOTIFY pgrst, 'reload schema';"

-- 2) Облачный Supabase: этот блок — в SQL Editor дашборда (Query → Run):
ALTER TABLE public.dchat_names ADD COLUMN IF NOT EXISTS phash text;
