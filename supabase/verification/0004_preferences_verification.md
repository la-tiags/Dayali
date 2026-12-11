# Vérification post-application — migration 0004 (préférences synchronisées)

À exécuter **après** l'application de
`supabase/migrations/0004_preferences.sql`, qui ne doit elle-même se faire
qu'avec l'accord explicite de Tiago. Même discipline que les vérifications
0001 à 0003 (docs/DAYALI-COMPAGNON.md §4.3, §12.4 et §12.12) : deux
utilisateurs jetables, vrais JWT côté REST, `get_advisors` à 0 alerte,
nettoyage complet, tables revenues à leur état d'avant test. Un correctif
sans vérification est incomplet.

Rappel du périmètre : table `user_preferences` (une ligne par compte,
`user_id` en clé primaire, RLS propriétaire seul), payload chiffré `e1.`
borné à 16 384 caractères, `updated_at` serveur arbitre du dernier
écrivain gagne. Aucune autre table touchée, aucune donnée existante
modifiée.

## 0. Avant de commencer

- [ ] Accord de Tiago pour appliquer la migration (pas seulement pour la
      vérifier).
- [ ] Noter l'état d'avant : `user_preferences` inexistante, nombre de
      lignes des autres tables (`user_keys`, `reminders`,
      `agenda_events`, `pairing_sessions`), advisors sécurité à 0 alerte
      (hors WARN préexistant `auth_leaked_password_protection`, réglage
      Auth du dashboard indépendant du schéma, voir §12.12).
- [ ] Préparer deux utilisateurs jetables A et B (créés via SQL dans
      `auth.users` ou via GoTrue, aucun email envoyé), récupérer un JWT
      réel pour chacun, et la clé publishable/anon du projet. Ne jamais
      utiliser la clé `service_role` pour les tests REST : elle contourne
      RLS et ne prouverait rien.

Valeurs de test réutilisables (payloads de **format** valide seulement :
ils ne se déchiffrent sous aucune vraie clé, RLS et contraintes ne
regardent que la forme ; le vrai vecteur chiffré vit dans
`companion/test-vectors/preferences-v1.json`) :

- Payload A1 : `e1.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`
- Payload A2 (remplacement, doit différer de A1) :
  `e1.ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8`
- Payload B1 : `e1.QkNERUZHSElKS0xNTk9QUVJTVFVWV1hZWltcXV5fYGFi`

## 1. Contrôle SQL des politiques et contraintes

À lancer dans l'éditeur SQL (rôle postgres, lecture seule) juste après
l'application. Résultats attendus en commentaire.

```sql
-- RLS activée sur la nouvelle table (attendu : true), les autres tables
-- inchangées.
select relname, relrowsecurity
from pg_class
where relname in ('user_preferences', 'user_keys', 'pairing_sessions');

-- Exactement 4 politiques sur user_preferences, toutes TO authenticated,
-- prédicat (select auth.uid()) = user_id, UPDATE avec USING et WITH CHECK.
select policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename = 'user_preferences'
order by cmd;

-- Aucune politique ne doit mentionner auth.role() ni user_metadata
-- (attendu : 0 ligne).
select policyname
from pg_policies
where schemaname = 'public'
  and (qual ilike '%auth.role%' or with_check ilike '%auth.role%'
       or qual ilike '%user_metadata%' or with_check ilike '%user_metadata%');

-- Colonnes : user_id uuid PK, encrypted_payload text NOT NULL,
-- created_at/updated_at timestamptz NOT NULL avec défaut now().
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'user_preferences'
order by ordinal_position;

-- Contraintes : PK sur user_id, FK vers auth.users ON DELETE CASCADE,
-- CHECK format e1. + longueur ≤ 16384.
select conname, contype, pg_get_constraintdef(oid)
from pg_constraint
where conrelid = 'public.user_preferences'::regclass
order by contype, conname;

-- Index : la PK seule, aucun index secondaire (attendu : 1 ligne).
select indexname, indexdef
from pg_indexes
where schemaname = 'public' and tablename = 'user_preferences';

-- Trigger updated_at présent, réutilisant dayali_touch_updated_at().
select tgname, pg_get_triggerdef(oid)
from pg_trigger
where tgrelid = 'public.user_preferences'::regclass and not tgisinternal;

-- Aucune fonction SECURITY DEFINER ni vue ajoutée par la migration
-- (attendu : 0 ligne pour les deux requêtes).
select proname from pg_proc
where pronamespace = 'public'::regnamespace and prosecdef;
select viewname from pg_views where schemaname = 'public';
```

- [ ] RLS `true`, 4 politiques exactes, aucune mention interdite.
- [ ] PK = `user_id`, FK `ON DELETE CASCADE`, CHECK `e1.` + 16 384.
- [ ] Un seul index (la PK), trigger `user_preferences_touch_updated_at`.
- [ ] `get_advisors` (MCP Supabase) sécurité : **0 alerte** (hors WARN
      préexistant ci-dessus). Performance : seuls des INFO « index
      inutilisé » sur table vide sont acceptables (comme en 0001).

## 2. Matrice REST — isolation RLS et cycle de vie (deux utilisateurs jetables)

Requêtes PostgREST avec la clé publishable + JWT de A ou de B
(`Authorization: Bearer <jwt>`), ou clé publishable seule pour l'anonyme.
Ligne de A : `user_id = A`, `encrypted_payload` = A1, **sans**
`created_at`/`updated_at` (le serveur les pose ; le client ne doit jamais
les fournir, `updated_at` est l'arbitre du dernier écrivain gagne).
L'upsert client = `POST /user_preferences` avec
`Prefer: resolution=merge-duplicates` (conflit sur la PK `user_id`).

| # | Cas | Attendu |
|---|---|---|
| 1 | Anonyme (sans JWT) `GET /user_preferences` | 0 ligne |
| 2 | A `POST /user_preferences` (sa ligne, payload A1) | 201, `created_at = updated_at` ≈ heure serveur |
| 3 | A `GET /user_preferences` | voit sa ligne, payload A1 |
| 4 | B `GET /user_preferences` | 0 ligne (ne voit pas celle de A) |
| 5 | B `GET /user_preferences?user_id=eq.<A>` | 0 ligne |
| 6 | B `POST` sa propre ligne (payload B1) | 201 ; A et B coexistent, chacun ne voit que la sienne |
| 7 | A `POST` une ligne avec `user_id = B` (payload A1) | refusé 403 / 42501 (WITH CHECK), ligne de B inchangée |
| 8 | A `POST` plain (sans `resolution=merge-duplicates`) une 2e ligne pour lui-même | refusé 409 / 23505 (PK : une seule ligne par compte) |
| 9 | A upsert (`resolution=merge-duplicates`) payload A2 | 1 ligne, payload devenu A2, `created_at` inchangé, `updated_at` avancé (trigger) |
| 10 | B upsert avec `user_id = A`, payload B1 | refusé 403 / 42501 (WITH CHECK de l'INSERT ou de l'UPDATE), ligne de A inchangée |
| 11 | B `PATCH /user_preferences?user_id=eq.<A>` (payload B1) | 0 ligne modifiée (USING), ligne de A inchangée |
| 12 | A `PATCH` sa ligne en posant `user_id = B` | refusé 403 / 42501 (WITH CHECK) |
| 13 | B `DELETE /user_preferences?user_id=eq.<A>` | 0 ligne supprimée (USING) |
| 14 | A `PATCH` sa ligne avec un `updated_at` explicite dans le passé | 1 ligne modifiée mais `updated_at` = heure serveur (le trigger écrase la valeur fournie) |
| 15 | A `DELETE` sa ligne | 1 ligne supprimée ; `GET` A ensuite : 0 ligne (le prochain déverrouillage réamorcera depuis les préférences locales, §12.13) |
| 16 | A ré-`POST` sa ligne (payload A1) après suppression | 201 (réamorçage possible, nouvelle ligne) |

- [ ] Les 16 cas donnent le résultat attendu. Tout écart = arrêter,
      corriger la politique, re-vérifier depuis le cas 1.

## 3. Matrice REST — format et longueur du payload

Toujours en tant que A (JWT), en upsert ou en `PATCH` sur sa ligne, sauf
mention contraire. Chaque écriture refusée doit l'être par la contrainte
(23514, ou 23502 pour le NOT NULL), pas par RLS, et la ligne de A doit
rester inchangée après chaque refus.

| # | Cas | Attendu |
|---|---|---|
| 17 | Payload sans préfixe (`AAECAwQFBgcICQoLDA0ODw`) | refusé 23514 |
| 18 | Payload `p1.…` (format appairage, pas préférences) | refusé 23514 |
| 19 | Payload `e1.` seul (rien après le préfixe) | refusé 23514 |
| 20 | Payload `e1.` + caractères hors base64url (`+`, `/`, `=`, espace) | refusé 23514 |
| 21 | Payload `null` | refusé 23502 (NOT NULL) |
| 22 | Payload de 16 385 caractères (`e1.` + 16 382 caractères base64url) | refusé 23514 (longueur) |
| 23 | Payload de exactement 16 384 caractères (`e1.` + 16 381 caractères base64url) | accepté (borne incluse) ; restaurer ensuite le payload A1 |
| 24 | Payload réaliste ~850 caractères (`e1.` + base64url aléatoire) | accepté |
| 25 | Insertion avec `created_at`/`updated_at` explicites par le client | acceptée par SQL (défauts seulement, pas de contrainte) — **règle client** : ne jamais les fournir, un `updated_at` futur fausserait le dernier écrivain gagne de son propre compte. Vérifier dans le code client qu'ils ne sont jamais envoyés ; ce n'est pas RLS qui l'impose |

- [ ] Cas 17 à 25 conformes. Noter tout écart avant de passer au nettoyage.

## 4. Cascade, nettoyage et état final

- [ ] Supprimer l'utilisateur jetable A : sa ligne `user_preferences`
      doit disparaître en cascade (FK `ON DELETE CASCADE`) — le vérifier
      par un `count(*)` à 0 pour son `user_id`. Idem pour B.
- [ ] Aucun utilisateur de test résiduel dans `auth.users`,
      `user_preferences` revenue à vide, autres tables revenues à leur
      nombre de lignes d'avant test, aucune donnée de test résiduelle.
- [ ] `get_advisors` sécurité : toujours 0 alerte après nettoyage (hors
      WARN préexistant).
- [ ] Consigner le résultat (date, matrice passée x/25, advisors) dans
      docs/DAYALI-COMPAGNON.md §12.13, comme pour 0001 à 0003.

## Retour arrière (si la vérification échoue)

La migration ne touche à aucune donnée existante : le retour arrière est
`drop table public.user_preferences;`. Si des clients ont déjà déposé des
préférences synchronisées, les perdre n'est pas destructif : chaque
appareil garde ses préférences locales et réamorcera la ligne au prochain
déverrouillage une fois la table recréée (§12.13). Aucune autre table
n'est concernée.
