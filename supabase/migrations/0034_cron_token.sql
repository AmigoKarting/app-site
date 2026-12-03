-- 0034 — Minuterie dans la base (remplace le cron GitHub Actions aux 10 min)
--
-- But : pouvoir rendre le dépôt privé sans consommer les minutes GitHub
-- Actions. La base appelle elle-même /api/cron/run-schedules avec un jeton
-- qu'elle a créé et qui ne sort jamais du Vault.
--
-- Appliqué à la main sur le projet app-notification le 2026-12-03.
-- Le jeton lui-même n'est PAS dans ce fichier : il est créé une seule fois,
-- au hasard, directement dans le Vault (nom : cron_token).

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;

-- Jeton créé une seule fois, jamais affiché.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'cron_token') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'cron_token',
      'Key the database timer uses to call the app (run-schedules).');
  end if;
end $$;

-- L'app (service role) demande à la base si le jeton reçu est le bon.
create or replace function public.verify_cron_token(p_token text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from vault.decrypted_secrets s
    where s.name = 'cron_token' and s.decrypted_secret = p_token
  );
$$;

revoke all on function public.verify_cron_token(text) from public, anon, authenticated;
grant execute on function public.verify_cron_token(text) to service_role;

-- La minuterie (même horaire que .github/workflows/cron.yml) est créée
-- séparément, une fois le déploiement vérifié :
--
--   select cron.schedule('run-schedules-day',   '*/10 11-23 * * *', $job$ ... $job$);
--   select cron.schedule('run-schedules-night', '*/10 0-3 * * *',   $job$ ... $job$);
--
-- où le corps appelle net.http_post vers /api/cron/run-schedules avec
-- l'en-tête Authorization: Bearer <cron_token lu dans le Vault>.
-- Pour l'arrêter : select cron.unschedule('run-schedules-day'); (idem night)
