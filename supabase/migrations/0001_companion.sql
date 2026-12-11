-- DayaliCompagnon — migration 0001 : tables de synchronisation.
--
-- À exécuter dans l'éditeur SQL du projet Supabase (gratuit), ou via
-- `apply_migration` du MCP Supabase (nom : 0001_companion).
-- Ne contient aucun secret : l'URL du projet et la clé `anon` sont à
-- récupérer dans Settings → API du projet. Ne JAMAIS utiliser la clé
-- `service_role` dans l'application : elle est refusée à la liaison.
--
-- Règles de sécurité RLS (skill officiel Supabase v0.1.2, checklist §6) :
--   - RLS activée sur chaque table du schéma exposé (`public`).
--   - Politiques `TO authenticated` + prédicat de propriété
--     `(select auth.uid()) = user_id` : `TO authenticated` seul ne restreint
--     pas les lignes (authentification sans autorisation, BOLA/IDOR).
--   - Chaque politique UPDATE a USING et WITH CHECK avec le même prédicat :
--     sans WITH CHECK, un utilisateur peut réassigner le `user_id` d'une
--     ligne à quelqu'un d'autre.
--   - Une politique UPDATE exige une politique SELECT : sans elle, les mises
--     à jour ne modifient silencieusement aucune ligne.
--   - Jamais `auth.role()` (déprécié, casse silencieusement avec les
--     connexions anonymes) ni `user_metadata` (modifiable par l'utilisateur)
--     pour une décision d'autorisation ; `app_metadata` seulement si besoin.
--   - Aucune fonction SECURITY DEFINER, aucune vue : la seule fonction est
--     le trigger `dayali_touch_updated_at()`, SECURITY INVOKER par défaut,
--     qui ne fait que mettre `updated_at` à jour.
--   - Vérification après application : requêtes de test RLS (voir
--     docs/DAYALI-COMPAGNON.md §4.3) puis `get_advisors` via le MCP.
--
-- Chaque table porte `user_id` (UUID Supabase Auth) et une clé étrangère
-- vers `auth.users` avec `ON DELETE CASCADE` : supprimer un compte Auth
-- (RGPD) supprime ses lignes. Sans cette cascade, la suppression du compte
-- laisserait des données orphelines.
--
-- Conception : docs/DAYALI-COMPAGNON.md (§4). La table `agenda_events` est
-- créée dès maintenant pour préparer la phase 2 ; le moteur de la tranche 1
-- ne la lit ni ne l'écrit.

-- ---------------------------------------------------------------------------
-- Fonction utilitaire : maintient `updated_at` à jour à chaque UPDATE.
-- SECURITY INVOKER par défaut (jamais SECURITY DEFINER) et `search_path`
-- figé (vide : `now()` est dans pg_catalog, toujours résolu) — sinon
-- l'advisor Supabase signale `function_search_path_mutable`.
-- ---------------------------------------------------------------------------
create or replace function public.dayali_touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- reminders : un rappel du vault = une ligne.
-- `done` = status done ; `due_at` = instant d'échéance (NULL si aucune) ;
-- `deleted_at` = suppression douce (jamais de DELETE physique).
-- Les notes, le projectId et la récurrence ne sont PAS synchronisés en
-- tranche 1 (voir docs/DAYALI-COMPAGNON.md §5.5).
-- ---------------------------------------------------------------------------
create table if not exists public.reminders (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vault_id uuid not null,
  title text not null check (char_length(title) between 1 and 200),
  done boolean not null default false,
  due_at timestamptz null,
  list_id uuid not null,
  sort_key text null,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz null
);

create index if not exists reminders_user_updated_idx
  on public.reminders (user_id, updated_at);
create index if not exists reminders_user_vault_idx
  on public.reminders (user_id, vault_id);

drop trigger if exists reminders_touch_updated_at on public.reminders;
create trigger reminders_touch_updated_at
  before update on public.reminders
  for each row execute function public.dayali_touch_updated_at();

alter table public.reminders enable row level security;

drop policy if exists reminders_select_own on public.reminders;
create policy reminders_select_own on public.reminders
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists reminders_insert_own on public.reminders;
create policy reminders_insert_own on public.reminders
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists reminders_update_own on public.reminders;
create policy reminders_update_own on public.reminders
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists reminders_delete_own on public.reminders;
create policy reminders_delete_own on public.reminders
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- agenda_events : un événement d'agenda normalisé = une ligne.
-- `source_feed` NULL = événement local ; sinon id du flux ICS d'origine
-- (événement de flux = lecture seule côté mobile).
-- Table créée en tranche 1, moteur en phase 2.
-- ---------------------------------------------------------------------------
create table if not exists public.agenda_events (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  vault_id uuid not null,
  title text not null check (char_length(title) between 1 and 300),
  start_at timestamptz not null,
  end_at timestamptz not null,
  source_feed text null,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz null,
  check (end_at > start_at)
);

create index if not exists agenda_events_user_updated_idx
  on public.agenda_events (user_id, updated_at);
create index if not exists agenda_events_user_vault_idx
  on public.agenda_events (user_id, vault_id);
create index if not exists agenda_events_user_start_idx
  on public.agenda_events (user_id, start_at);

drop trigger if exists agenda_events_touch_updated_at on public.agenda_events;
create trigger agenda_events_touch_updated_at
  before update on public.agenda_events
  for each row execute function public.dayali_touch_updated_at();

alter table public.agenda_events enable row level security;

drop policy if exists agenda_events_select_own on public.agenda_events;
create policy agenda_events_select_own on public.agenda_events
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists agenda_events_insert_own on public.agenda_events;
create policy agenda_events_insert_own on public.agenda_events
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists agenda_events_update_own on public.agenda_events;
create policy agenda_events_update_own on public.agenda_events
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists agenda_events_delete_own on public.agenda_events;
create policy agenda_events_delete_own on public.agenda_events
  for delete to authenticated using ((select auth.uid()) = user_id);
