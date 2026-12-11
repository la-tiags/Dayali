-- DayaliCompagnon — migration 0003 : appairage d'appareil (suppression de
-- la phrase de passe).
--
-- ⚠️ À appliquer seulement avec l'accord explicite de Tiago, comme les
-- migrations précédentes. Ce fichier est livré NON appliqué : rien n'a été
-- écrit dans Supabase au moment de sa rédaction. Application, le moment
-- venu : éditeur SQL du projet Supabase, ou `apply_migration` du MCP
-- Supabase (nom : 0003_pairing). Ne contient aucun secret.
-- Vérification post-application obligatoire :
-- supabase/verification/0003_pairing_verification.md.
--
-- Refonte du modèle de clés (décision Tiago, 2026-12-11) : la phrase de
-- passe disparaît. Un nouvel appareil (demandeur) génère une paire
-- éphémère ECDH P-256, crée une session d'appairage ci-dessous et affiche
-- un QR (ou un code court à saisir sur l'autre appareil) ; un appareil
-- déjà déverrouillé (approbateur) scelle la clé de données pour la clé
-- publique du demandeur (ECDH + HKDF-SHA256 + AES-256-GCM, protocole p1,
-- voir companion/src/lib/pairing-crypto.ts et les vecteurs
-- companion/test-vectors/pairing-v1.json) et dépose le payload chiffré
-- dans la session. Le demandeur le récupère, l'ouvre avec sa clé privée
-- éphémère, puis marque la session `claimed`. Le serveur ne voit jamais la
-- clé de données en clair, ni le code court (seul son hash est stocké), ni
-- aucune clé privée. La phrase de secours 12 mots reste le filet si tous
-- les appareils sont perdus : son enveloppe (`wrapped_key_recovery`) est
-- inchangée.
--
-- P-256 plutôt que X25519 : WebCrypto le prend en charge dans tous les
-- navigateurs réels (Firefox et Safari compris), X25519 y est encore
-- partiel.
--
-- Règles de sécurité RLS (skill officiel Supabase v0.1.2, checklist §6,
-- mêmes règles que les migrations 0001/0002) :
--   - RLS activée, politiques `TO authenticated` + prédicat de propriété
--     `(select auth.uid()) = user_id` — jamais l'un sans l'autre. Une
--     session d'appairage n'est visible que par le compte qui l'a créée :
--     demandeur et approbateur sont connectés au même compte, c'est
--     l'appairage (QR/code + empreinte comparée) qui prouve la possession
--     physique des deux appareils, pas RLS.
--   - UPDATE avec USING et WITH CHECK (même prédicat) : sans WITH CHECK, un
--     utilisateur pourrait réassigner sa session à quelqu'un d'autre.
--   - Politique SELECT présente (UPDATE en exige une, sinon 0 ligne
--     silencieuse).
--   - Jamais `auth.role()` ni `user_metadata` pour une décision
--     d'autorisation. Aucune fonction SECURITY DEFINER, aucune vue : le
--     seul trigger réutilise `dayali_touch_updated_at()` (SECURITY
--     INVOKER, search_path figé, migration 0001).
--   - Vérification après application : matrice RLS/REST à deux utilisateurs
--     jetables + `get_advisors` (voir le fichier de vérification ci-dessus).
--
-- Limites honnêtes : RLS ne fait pas respecter l'expiration, le statut ni
-- le compteur de tentatives — ce sont des règles du protocole client
-- (refuser une session expirée ou non `pending`, incrémenter `attempts` à
-- chaque code faux, abandonner au-delà du plafond). Les contraintes
-- ci-dessous bornent les dégâts (durée de vie ≤ 10 minutes, formats
-- stricts, payload borné) mais un client du même compte, session volée à
-- l'appui, reste dans son périmètre RLS : la protection réelle est
-- l'expiration courte, le code de 40 bits jamais stocké en clair,
-- l'empreinte comparée entre écrans, et la révocation de session.

-- ---------------------------------------------------------------------------
-- pairing_sessions : une demande d'appairage éphémère = une ligne.
--
-- Cycle de vie : `pending` (créée par le demandeur, QR/code affichés) →
-- `approved` (l'approbateur a déposé `encrypted_payload`) → `claimed` (le
-- demandeur a récupéré la clé ; il peut alors effacer le payload ou
-- supprimer la ligne). Une session expirée ou abandonnée se supprime ;
-- aucun ménage automatique n'est posé ici.
--
-- `id` est généré côté client (UUID) : il entre dans le sel HKDF et l'AAD
-- du payload, le demandeur doit le connaître avant l'insertion.
-- `public_key` porte la clé publique éphémère du demandeur tant que la
-- session est `pending`, puis celle de l'approbateur une fois `approved` :
-- le demandeur en a besoin pour ouvrir le payload, et n'a plus besoin de
-- la sienne côté serveur (il détient la clé privée). Format dans les deux
-- cas : point P-256 non compressé (65 octets), base64url sans padding,
-- soit exactement 87 caractères.
-- `code_hash` : hex minuscule de SHA256(code normalisé, 8 caractères
-- Crockford) — le code en clair ne quitte jamais les appareils.
-- `encrypted_payload` : "p1." + base64url(iv || ciphertext || étiquette
-- GCM), 83 caractères en pratique ; borné à 512 par prudence anti-abus.
-- `expires_at` : au plus 10 minutes après `created_at` (contrainte
-- ci-dessous). Le client vise ~5 minutes pour absorber l'écart entre son
-- horloge et celle du serveur, qui pose `created_at`.
-- `attempts` : codes courts faux présentés contre cette session, borné à
-- 10 ; le client abandonne la session bien avant (le plafond SQL n'est
-- qu'un garde-fou).
-- ---------------------------------------------------------------------------
create table if not exists public.pairing_sessions (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  code_hash text not null
    check (code_hash ~ '^[0-9a-f]{64}$'),
  public_key text not null
    check (char_length(public_key) = 87 and public_key ~ '^[A-Za-z0-9_-]{87}$'),
  device_label text null
    check (device_label is null or char_length(device_label) between 1 and 80),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'claimed')),
  encrypted_payload text null
    check (
      encrypted_payload is null
      or (
        char_length(encrypted_payload) <= 512
        and encrypted_payload ~ '^p1\.[A-Za-z0-9_-]+$'
      )
    ),
  attempts integer not null default 0
    check (attempts between 0 and 10),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Cohérence statut/payload : rien à récupérer tant que c'est `pending`,
  -- payload obligatoire dès `approved` ; `claimed` tolère l'effacement du
  -- payload après récupération.
  check (
    (status = 'pending' and encrypted_payload is null)
    or (status = 'approved' and encrypted_payload is not null)
    or status = 'claimed'
  ),
  -- Durée de vie bornée : une session d'appairage est un secret éphémère,
  -- pas un enregistrement durable.
  check (
    expires_at > created_at
    and expires_at - created_at <= interval '10 minutes'
  )
);

comment on table public.pairing_sessions is
  'Sessions éphémères d''appairage d''appareil (protocole p1) : le serveur ne voit ni la clé de données, ni le code court en clair, ni aucune clé privée.';
comment on column public.pairing_sessions.public_key is
  'Clé publique éphémère P-256 (65 octets, base64url) : celle du demandeur en pending, remplacée par celle de l''approbateur en approved (nécessaire au demandeur pour ouvrir le payload).';
comment on column public.pairing_sessions.code_hash is
  'Hex minuscule de SHA256(code court normalisé) ; le code en clair ne quitte jamais les appareils.';
comment on column public.pairing_sessions.encrypted_payload is
  'Clé de données scellée pour le demandeur, format p1. (ECDH P-256 + HKDF-SHA256 + AES-256-GCM).';

-- Un même code ne peut pas désigner deux sessions en attente du même
-- compte : la saisie manuelle du code doit lever une session unique.
-- (Collision entre comptes différents : sans objet, RLS isole déjà.)
create unique index if not exists pairing_sessions_pending_code_idx
  on public.pairing_sessions (user_id, code_hash)
  where status = 'pending';

-- Lecture des sessions récentes du compte (approbateur qui cherche la
-- demande, ménage des expirées).
create index if not exists pairing_sessions_user_created_idx
  on public.pairing_sessions (user_id, created_at);

drop trigger if exists pairing_sessions_touch_updated_at on public.pairing_sessions;
create trigger pairing_sessions_touch_updated_at
  before update on public.pairing_sessions
  for each row execute function public.dayali_touch_updated_at();

alter table public.pairing_sessions enable row level security;

drop policy if exists pairing_sessions_select_own on public.pairing_sessions;
create policy pairing_sessions_select_own on public.pairing_sessions
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists pairing_sessions_insert_own on public.pairing_sessions;
create policy pairing_sessions_insert_own on public.pairing_sessions
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists pairing_sessions_update_own on public.pairing_sessions;
create policy pairing_sessions_update_own on public.pairing_sessions
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
drop policy if exists pairing_sessions_delete_own on public.pairing_sessions;
create policy pairing_sessions_delete_own on public.pairing_sessions
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- user_keys : l'enveloppe phrase de passe devient nullable.
--
-- Modèle appairage (enregistrement version 2) : il n'y a plus de phrase de
-- passe, donc plus d'enveloppe à stocker — `wrapped_key_passphrase` et
-- `passphrase_salt` passent à NULL lors de la transition, et un nouvel
-- utilisateur crée directement un enregistrement version 2 avec ces deux
-- colonnes NULL. L'enveloppe de secours (`wrapped_key_recovery`,
-- `recovery_salt`, Argon2id, AAD wrap:recovery) est inchangée : c'est le
-- filet si tous les appareils sont perdus. Les enregistrements version 1
-- existants gardent leurs valeurs tant que la transition n'a pas eu lieu
-- côté client ; cette migration ne touche à aucune donnée.
--
-- La contrainte de cohérence impose les deux colonnes ensemble (toutes
-- deux présentes = version 1, toutes deux NULL = modèle appairage) : un
-- état à moitié migré serait illisible des deux côtés.
-- ---------------------------------------------------------------------------
alter table public.user_keys alter column wrapped_key_passphrase drop not null;
alter table public.user_keys alter column passphrase_salt drop not null;

alter table public.user_keys
  drop constraint if exists user_keys_passphrase_envelope_coherent;
alter table public.user_keys
  add constraint user_keys_passphrase_envelope_coherent
  check ((wrapped_key_passphrase is null) = (passphrase_salt is null));
