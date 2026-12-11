-- DayaliCompagnon — migration 0004 : préférences utilisateur synchronisées.
--
-- ⚠️ À appliquer seulement avec l'accord explicite de Tiago, comme les
-- migrations précédentes. Ce fichier est livré NON appliqué : rien n'a été
-- écrit dans Supabase au moment de sa rédaction. Application, le moment
-- venu : éditeur SQL du projet Supabase, ou `apply_migration` du MCP
-- Supabase (nom : 0004_preferences). Ne contient aucun secret.
-- Vérification post-application obligatoire :
-- supabase/verification/0004_preferences_verification.md.
--
-- Préférences synchronisées (décision Tiago, 2026-12-11) : les réglages
-- utilisateur scalaires (heure de début de journée, apparence,
-- notifications, fin de journée, citations — liste figée dans
-- docs/DAYALI-COMPAGNON.md §12.13) suivent le compte d'un appareil à
-- l'autre, bureau et PWA compris. Une seule ligne par compte, portant un
-- unique payload JSON versionné (`v: 1`) chiffré côté client avec la clé
-- de données (AES-256-GCM, format `e1.`, AAD
-- `dayali-companion:preferences:v1` ; vecteurs inter-langages
-- companion/test-vectors/preferences-v1.json). Le serveur ne voit que du
-- chiffré : aucun champ de préférence n'existe en clair côté Supabase, et
-- le mot de passe du compte seul ne donne toujours accès à rien (§12.12).
--
-- Conflits : dernier écrivain gagne, arbitré par `updated_at` (posé par le
-- serveur via le trigger, jamais par l'horloge du client), sans fusion
-- champ à champ — un payload entier remplace l'autre. Amorçage : si
-- aucune ligne n'existe, le premier appareil déverrouillé dépose ses
-- préférences locales. Hors ligne ou verrouillé : les changements
-- attendent dans une file locale « dirty » et partent au prochain
-- déverrouillage ; jamais de clair, ni en file ni sur le réseau.
--
-- Périmètre volontairement étroit (§12.13) : les widgets/vues du
-- dashboard, le versioning, les limites, la section sync de config.json,
-- les citations épinglées et tout état propre à la machine restent hors
-- synchronisation. Cette table ne porte que le payload ci-dessus.
--
-- Règles de sécurité RLS (skill officiel Supabase v0.1.2, checklist §6,
-- mêmes règles que les migrations 0001 à 0003) :
--   - RLS activée, politiques `TO authenticated` + prédicat de propriété
--     `(select auth.uid()) = user_id` — jamais l'un sans l'autre. La ligne
--     de préférences n'est visible que par le compte qui l'a créée.
--   - UPDATE avec USING et WITH CHECK (même prédicat) : sans WITH CHECK, un
--     utilisateur pourrait réassigner sa ligne à quelqu'un d'autre.
--   - Politique SELECT présente (UPDATE en exige une, sinon 0 ligne
--     silencieuse ; l'upsert client en a aussi besoin).
--   - Jamais `auth.role()` ni `user_metadata` pour une décision
--     d'autorisation. Aucune fonction SECURITY DEFINER, aucune vue : le
--     seul trigger réutilise `dayali_touch_updated_at()` (SECURITY
--     INVOKER, search_path figé, migration 0001).
--   - Vérification après application : matrice RLS/REST à deux utilisateurs
--     jetables + `get_advisors` (voir le fichier de vérification ci-dessus).
--
-- Limites honnêtes : RLS et les contraintes bornent qui écrit et la forme
-- du payload, pas son contenu — un client du même compte peut déposer un
-- payload chiffré quelconque (JSON invalide, version future) ; c'est le
-- client lecteur qui valide après déchiffrement et refuse ce qu'il ne
-- comprend pas, sans écraser ses préférences locales. Le dernier écrivain
-- gagne suppose des horloges serveur cohérentes, ce que `now()` garantit
-- sur une seule base ; deux écritures quasi simultanées se départagent à
-- la précision de `timestamptz`, la perdante est simplement remplacée.

-- ---------------------------------------------------------------------------
-- user_preferences : un compte = une ligne = un payload chiffré.
--
-- `user_id` est à la fois clé primaire et clé étrangère vers `auth.users`
-- (ON DELETE CASCADE : supprimer le compte supprime ses préférences,
-- comme les autres tables). Pas d'`id` séparé : l'identité de la ligne
-- EST le compte, ce qui rend l'upsert client trivial
-- (`on conflict (user_id) do update`) et interdit structurellement deux
-- lignes concurrentes pour le même compte.
-- `encrypted_payload` : "e1." + base64url(iv || ciphertext || étiquette
-- GCM), AES-256-GCM sous la clé de données, AAD
-- `dayali-companion:preferences:v1`. Le JSON clair fait ~600 octets en
-- pratique (payload `v: 1`, §12.13), soit ~850 caractères encodés ;
-- borné à 16 384 caractères par prudence anti-abus, avec de la marge
-- pour des champs futurs sans nouvelle migration.
-- `created_at` / `updated_at` : posés par le serveur ; `updated_at`
-- (maintenu par le trigger à chaque UPDATE) est l'arbitre du dernier
-- écrivain gagne, il ne doit jamais venir du client.
-- ---------------------------------------------------------------------------
create table if not exists public.user_preferences (
  user_id uuid primary key references auth.users (id) on delete cascade,
  encrypted_payload text not null
    check (
      char_length(encrypted_payload) <= 16384
      and encrypted_payload ~ '^e1\.[A-Za-z0-9_-]+$'
    ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.user_preferences is
  'Préférences utilisateur synchronisées : une ligne par compte, payload JSON v1 chiffré côté client (e1., AES-256-GCM, AAD dayali-companion:preferences:v1) ; le serveur ne voit aucun réglage en clair.';
comment on column public.user_preferences.encrypted_payload is
  'Payload de préférences chiffré, format e1. (AES-256-GCM sous la clé de données, AAD dayali-companion:preferences:v1) ; dernier écrivain gagne via updated_at, sans fusion.';
comment on column public.user_preferences.updated_at is
  'Posé par le serveur (trigger) : arbitre du dernier écrivain gagne, jamais fourni par le client.';

-- Aucun index secondaire : la clé primaire sur `user_id` couvre le seul
-- accès (lecture/upsert de sa propre ligne). Un index sur `updated_at`
-- serait mort dès la création, la table ne se parcourt jamais par date.

drop trigger if exists user_preferences_touch_updated_at on public.user_preferences;
create trigger user_preferences_touch_updated_at
  before update on public.user_preferences
  for each row execute function public.dayali_touch_updated_at();

alter table public.user_preferences enable row level security;

drop policy if exists user_preferences_select_own on public.user_preferences;
create policy user_preferences_select_own on public.user_preferences
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_preferences_insert_own on public.user_preferences;
create policy user_preferences_insert_own on public.user_preferences
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_preferences_update_own on public.user_preferences;
create policy user_preferences_update_own on public.user_preferences
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists user_preferences_delete_own on public.user_preferences;
create policy user_preferences_delete_own on public.user_preferences
  for delete to authenticated using ((select auth.uid()) = user_id);
