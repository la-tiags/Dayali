-- DayaliCompagnon — migration 0002 : clés de chiffrement de bout en bout (E2E).
--
-- À exécuter dans l'éditeur SQL du projet Supabase, ou via `apply_migration`
-- du MCP Supabase (nom : 0002_e2e_keys). Ne contient aucun secret.
--
-- Conception (docs/DAYALI-COMPAGNON.md, section E2E) : chaque utilisateur a
-- une clé de données aléatoire de 256 bits, générée côté client à
-- l'inscription. Elle n'existe en clair que dans la mémoire de l'appareil
-- déverrouillé. Le serveur ne stocke que deux enveloppes (wraps) de cette
-- clé, toutes deux en AES-256-GCM :
--   - `wrapped_key_passphrase` : clé de données chiffrée par une clé dérivée
--     de la phrase de passe de l'utilisateur (Argon2id, sel + paramètres
--     ci-dessous) ;
--   - `wrapped_key_recovery` : même clé de données chiffrée par une clé
--     dérivée de la phrase de secours (12 mots, affichée une seule fois à
--     l'inscription).
-- L'opérateur du projet ne peut donc pas lire le contenu synchronisé : les
-- titres de `reminders` / `agenda_events` stockent du texte chiffré
-- (format « e1. » + base64url(iv || ciphertext), voir la doc).
--
-- Règles de sécurité RLS (skill officiel Supabase v0.1.2, checklist §6,
-- mêmes règles que la migration 0001) :
--   - RLS activée, politiques `TO authenticated` + prédicat de propriété
--     `(select auth.uid()) = user_id` — jamais l'un sans l'autre.
--   - UPDATE avec USING et WITH CHECK (même prédicat) : sans WITH CHECK, un
--     utilisateur pourrait réassigner sa ligne de clés à quelqu'un d'autre.
--   - Politique SELECT présente (UPDATE en exige une, sinon 0 ligne
--     silencieuse).
--   - Jamais `auth.role()` ni `user_metadata` pour une décision
--     d'autorisation. Aucune fonction SECURITY DEFINER, aucune vue : le seul
--     trigger réutilise `dayali_touch_updated_at()` (SECURITY INVOKER,
--     search_path figé, migration 0001).
--   - Vérification après application : requêtes de test RLS + REST (voir
--     docs/DAYALI-COMPAGNON.md) puis `get_advisors` via le MCP.

-- ---------------------------------------------------------------------------
-- user_keys : une ligne par utilisateur, ses deux enveloppes de clé.
-- `kdf_params` décrit la dérivation Argon2id des deux enveloppes
-- ({"algo":"argon2id","memoryKiB":65536,"iterations":3,"parallelism":1,
--   "hashLength":32}) ; les sels sont propres à chaque enveloppe.
-- `version` versionne le format de l'enregistrement entier.
-- ---------------------------------------------------------------------------
create table if not exists public.user_keys (
  user_id uuid primary key references auth.users (id) on delete cascade,
  version integer not null default 1 check (version >= 1),
  wrapped_key_passphrase text not null,
  passphrase_salt text not null,
  wrapped_key_recovery text not null,
  recovery_salt text not null,
  kdf_params jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists user_keys_touch_updated_at on public.user_keys;
create trigger user_keys_touch_updated_at
  before update on public.user_keys
  for each row execute function public.dayali_touch_updated_at();

alter table public.user_keys enable row level security;

drop policy if exists user_keys_select_own on public.user_keys;
create policy user_keys_select_own on public.user_keys
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists user_keys_insert_own on public.user_keys;
create policy user_keys_insert_own on public.user_keys
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists user_keys_update_own on public.user_keys;
create policy user_keys_update_own on public.user_keys
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists user_keys_delete_own on public.user_keys;
create policy user_keys_delete_own on public.user_keys
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Titres chiffrés : un titre chiffré et encodé (préfixe « e1. », IV,
-- étiquette GCM, base64url) dépasse les bornes en clair de la migration 0001
-- (200 / 300 caractères). On supprime ces deux contraintes de longueur ; la
-- borne métier (200 / 300 caractères en clair) reste appliquée côté client
-- avant chiffrement, et le format chiffré est validé côté client au
-- déchiffrage. Aucune borne de remplacement n'est posée ici (un plafond
-- anti-abus généreux pourra être ajouté plus tard, voir la doc).
-- ---------------------------------------------------------------------------
alter table public.reminders drop constraint if exists reminders_title_check;
alter table public.agenda_events drop constraint if exists agenda_events_title_check;
