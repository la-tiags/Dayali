# Vérification post-application — migration 0003 (appairage d'appareil)

À exécuter **après** l'application de `supabase/migrations/0003_pairing.sql`,
qui ne doit elle-même se faire qu'avec l'accord explicite de Tiago. Même
discipline que les vérifications 0001/0002 (docs/DAYALI-COMPAGNON.md §4.3
et §12.4) : deux utilisateurs jetables, vrais JWT côté REST, `get_advisors`
à 0 alerte, nettoyage complet, tables revenues à leur état d'avant test.
Un correctif sans vérification est incomplet.

Rappel du périmètre : table `pairing_sessions` (RLS propriétaire seul),
index unique partiel sur le code en attente, contraintes de format/durée,
et `user_keys.wrapped_key_passphrase` / `passphrase_salt` devenues
nullables (modèle appairage, enregistrement version 2).

## 0. Avant de commencer

- [ ] Accord de Tiago pour appliquer la migration (pas seulement pour la
      vérifier).
- [ ] Noter l'état d'avant : nombre de lignes `user_keys`,
      `pairing_sessions` inexistante, advisors sécurité à 0 alerte.
- [ ] Préparer deux utilisateurs jetables A et B (créés via SQL dans
      `auth.users` ou via GoTrue, aucun email envoyé), récupérer un JWT
      réel pour chacun, et la clé publishable/anon du projet. Ne jamais
      utiliser la clé `service_role` pour les tests REST : elle contourne
      RLS et ne prouverait rien.

Valeurs de test réutilisables (données publiques des vecteurs
`companion/test-vectors/pairing-v1.json`, aucune vraie clé) :

- `code_hash` : `58709aae45c0f95dacb3b20b0910dbb05a6712a6cc682d8ea7cc894253660ca6`
  (code `7K3M-9QX2`)
- `public_key` demandeur : `BExjNuO4s953G2E6HHoXNINM1pwaT1_-yyQMY7wN2xV09olsXRTKROADd5HCMAMzJZpxuQHlJYV10QfluKxItCQ`
- `public_key` approbateur : `BCYe-9NVDPBo7wE-1zZroy9db-VXtLKrzoreWMuhaKVeF4igsppWpqvsQITAyWvT3LymtQfzXb6p6YVwhHnYvck`
- `encrypted_payload` : `p1.cHFyc3R1dnd4eXp7KVbiF-TEXUV5AjpAQNuuD5tBtrp5nrJz8xETEmB3yyp9xbirYU0JehRMw3Lo01Re`

## 1. Contrôle SQL des politiques et contraintes

À lancer dans l'éditeur SQL (rôle postgres, lecture seule) juste après
l'application. Résultats attendus en commentaire.

```sql
-- RLS activée sur la nouvelle table (attendu : true).
select relname, relrowsecurity
from pg_class
where relname in ('pairing_sessions', 'user_keys');

-- Exactement 4 politiques sur pairing_sessions, toutes TO authenticated,
-- prédicat (select auth.uid()) = user_id, UPDATE avec USING et WITH CHECK.
select policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename = 'pairing_sessions'
order by cmd;

-- Aucune politique ne doit mentionner auth.role() ni user_metadata
-- (attendu : 0 ligne).
select policyname
from pg_policies
where schemaname = 'public'
  and (qual ilike '%auth.role%' or with_check ilike '%auth.role%'
       or qual ilike '%user_metadata%' or with_check ilike '%user_metadata%');

-- Index : PK, unique partiel sur le code en attente, (user_id, created_at).
select indexname, indexdef
from pg_indexes
where schemaname = 'public' and tablename = 'pairing_sessions';

-- Contraintes de pairing_sessions (formats, statut, cohérence
-- statut/payload, durée ≤ 10 min, attempts borné) et cohérence de
-- l'enveloppe phrase de passe sur user_keys.
select conrelid::regclass as table_name, conname, pg_get_constraintdef(oid)
from pg_constraint
where conrelid in ('public.pairing_sessions'::regclass,
                   'public.user_keys'::regclass)
  and contype = 'c'
order by table_name, conname;

-- wrapped_key_passphrase et passphrase_salt nullables, le reste inchangé
-- (wrapped_key_recovery / recovery_salt toujours NOT NULL).
select column_name, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'user_keys'
order by ordinal_position;

-- Aucune fonction SECURITY DEFINER ni vue ajoutée par la migration
-- (attendu : 0 ligne pour les deux requêtes).
select proname from pg_proc
where pronamespace = 'public'::regnamespace and prosecdef;
select viewname from pg_views where schemaname = 'public';
```

- [ ] RLS `true`, 4 politiques exactes, aucune mention interdite.
- [ ] Index unique partiel présent avec `WHERE status = 'pending'`.
- [ ] Colonnes phrase de passe nullables, enveloppe de secours toujours
      `NOT NULL`.
- [ ] `get_advisors` (MCP Supabase) sécurité : **0 alerte**.
      Performance : seuls des INFO « index inutilisé » sur table vide sont
      acceptables (comme en 0001).

## 2. Matrice REST — isolation RLS (deux utilisateurs jetables)

Requêtes PostgREST avec la clé publishable + JWT de A ou de B
(`Authorization: Bearer <jwt>`), ou clé publishable seule pour l'anonyme.
Session de test de A : `id` UUID frais, `user_id = A`, valeurs de test
ci-dessus, `device_label = 'Téléphone de test'`, `expires_at = now() +
5 minutes` (heure serveur approximative acceptée, borne 10 minutes).

| # | Cas | Attendu |
|---|---|---|
| 1 | Anonyme (sans JWT) `GET /pairing_sessions` | 0 ligne |
| 2 | A `POST /pairing_sessions` (sa session, `pending`) | 201, ligne créée, `attempts = 0` |
| 3 | A `GET /pairing_sessions` | voit sa session |
| 4 | B `GET /pairing_sessions` | 0 ligne (ne voit pas celle de A) |
| 5 | B `GET /pairing_sessions?id=eq.<id de A>` | 0 ligne |
| 6 | A `POST` une session avec `user_id = B` | refusé 403 / 42501 (WITH CHECK) |
| 7 | B `PATCH` la session de A (ex. `status = approved` + payload) | 0 ligne modifiée (USING) |
| 8 | A `PATCH` sa session en posant `user_id = B` | refusé 403 / 42501 (WITH CHECK) |
| 9 | B `DELETE` la session de A | 0 ligne supprimée (USING) |
| 10 | A `PATCH` sa session : `status = approved`, `public_key` = clé approbateur, `encrypted_payload` = payload de test | 1 ligne modifiée, `updated_at` avancé (trigger) |
| 11 | A `PATCH` : `status = claimed`, `encrypted_payload = null` | 1 ligne modifiée (effacement après récupération toléré) |
| 12 | A `DELETE` sa session | 1 ligne supprimée |

- [ ] Les 12 cas donnent le résultat attendu. Tout écart = arrêter,
      corriger la politique, re-vérifier depuis le cas 1.

## 3. Matrice REST/SQL — contraintes et protocole

Toujours en tant que A (JWT), sauf mention contraire. Chaque insertion
refusée doit l'être par la contrainte nommée (erreur 23514, ou 23505 pour
l'unicité), pas par RLS.

| # | Cas | Attendu |
|---|---|---|
| 13 | Deux sessions `pending` de A avec le même `code_hash` | la 2e refusée 23505 (index unique partiel) |
| 14 | Même `code_hash` en `pending` chez A et chez B | accepté des deux côtés (unicité par compte) |
| 15 | Session `pending` de A avec le `code_hash` d'une session `claimed` de A | accepté (l'index ne couvre que `pending`) |
| 16 | `code_hash` en majuscules, ou 63 caractères, ou non hexadécimal | refusé 23514 |
| 17 | `public_key` de 86 ou 88 caractères, ou avec `+`/`/`/`=` | refusé 23514 |
| 18 | `device_label` de 81 caractères | refusé 23514 ; 80 caractères accepté ; `null` accepté |
| 19 | `status = 'expired'` (ou toute autre valeur) | refusé 23514 |
| 20 | `pending` avec `encrypted_payload` non nul | refusé 23514 (cohérence) |
| 21 | `approved` sans `encrypted_payload` | refusé 23514 (cohérence) |
| 22 | Payload sans préfixe `p1.`, ou > 512 caractères | refusé 23514 |
| 23 | `attempts = 11` ou `-1` | refusé 23514 ; `attempts = 10` accepté |
| 24 | `expires_at = created_at + 11 minutes` | refusé 23514 (durée de vie) |
| 25 | `expires_at <= created_at` | refusé 23514 |
| 26 | Session déjà expirée (`created_at = now() - 9 min`, `expires_at = now() - 4 min`, insérée en SQL ou via REST avec `created_at` explicite) | insertion acceptée par SQL, **mais** le client doit la refuser : la requête d'approbation filtrant `status = 'pending' and expires_at > now()` renvoie 0 ligne. RLS ne fait pas respecter l'expiration, c'est une règle du protocole client — vérifier ici que le filtre donne bien 0, et dans le code client qu'il est appliqué avant tout scellement |
| 27 | Incrément de tentatives : `PATCH attempts = attempts + 1` répété | accepté jusqu'à 10, refusé au-delà ; le client abandonne la session avant le plafond SQL |

### `user_keys` — modèle appairage (version 2)

| # | Cas | Attendu |
|---|---|---|
| 28 | A `POST /user_keys` version 2 : `wrapped_key_passphrase = null`, `passphrase_salt = null`, enveloppe de secours présente | 201 |
| 29 | B `GET /user_keys` | 0 ligne ; anonyme : 0 ligne |
| 30 | A `PATCH` son enregistrement en ne nullant qu'une des deux colonnes phrase | refusé 23514 (cohérence) |
| 31 | A `PATCH` version 1 → version 2 (les deux colonnes à `null` d'un coup) sur un enregistrement de test version 1 | 1 ligne modifiée |
| 32 | Insertion avec `wrapped_key_recovery = null` | refusé (NOT NULL inchangé) |

- [ ] Cas 13 à 32 conformes. Noter tout écart avant de passer au nettoyage.

## 4. Nettoyage et état final

- [ ] Supprimer les sessions de test restantes (ou laisser la cascade le
      faire à l'étape suivante).
- [ ] Supprimer les utilisateurs jetables A et B : leurs lignes
      `pairing_sessions` et `user_keys` doivent disparaître en cascade
      (FK `ON DELETE CASCADE`) — le vérifier par un `count(*)` à 0 pour
      leurs `user_id`, et aucun utilisateur de test résiduel dans
      `auth.users`.
- [ ] `pairing_sessions` revenue à vide, `user_keys` revenue à son nombre
      de lignes d'avant test, aucune donnée de test résiduelle.
- [ ] `get_advisors` sécurité : toujours 0 alerte après nettoyage.
- [ ] Consigner le résultat (date, matrice passée x/32, advisors) dans
      docs/DAYALI-COMPAGNON.md, comme pour 0001/0002.

## Retour arrière (si la vérification échoue)

La migration ne touche à aucune donnée existante : le retour arrière est
`drop table public.pairing_sessions;` plus, **seulement si aucun
enregistrement version 2 n'a encore été écrit** (aucune colonne phrase à
NULL), `alter table public.user_keys alter column wrapped_key_passphrase
set not null;` et idem pour `passphrase_salt`, après suppression de la
contrainte `user_keys_passphrase_envelope_coherent`. Si des
enregistrements version 2 existent, ne pas forcer le NOT NULL : corriger
en avant.
