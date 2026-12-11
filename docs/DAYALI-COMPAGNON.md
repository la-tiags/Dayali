# DayaliCompagnon — conception de la synchronisation Supabase

**Statut :** tranche 1, phase 2 tranches 1 et 2, interface web phases 0+1
poussées sur `main` et PWA en ligne (GitHub Pages). **Chiffrement E2E
côté bureau implémenté localement le 2026-12-11** (§12.9) : crate
`dayali-crypto` reproduisant les vecteurs e2e-v1 à l'octet près, moteur de
synchro chiffré, refus d'échange verrouillé. **Modèle de clés refondu le
2026-12-11** (§12.12) : phrase de passe supprimée, appairage d'appareil
QR/code, phrase de secours en filet ; migration 0003 **appliquée et
vérifiée le 2026-12-11** avec l'accord de Tiago (matrice 32/32, voir
§12.12). **Préférences synchronisées décidées le 2026-12-11** (§12.13) :
migration 0004 **appliquée et vérifiée le 2026-12-11** avec l'accord
de Tiago (matrice 25/25, voir §12.13). **Le gel peut être levé** en
suivant la procédure §12.12 — mais il reste en vigueur tant que Tiago n'a
pas fait les vérifications de cette procédure (suite Rust complète sur son
Mac, test réel avec un compte jetable, puis seulement liaison du vrai
vault). Aucun vrai vault lié, aucun utilisateur invité à ce jour.
**Références :** audit du 2026-12-08 (`~/workspace/dayali-audit-2026-12-08.md`,
commit `f5f2fc8`) ; état actuel du dépôt : `HEAD 182c01a` (5 commits de Claude
depuis l'audit, voir §1).

---

## 1. Contexte et décisions (Tiago, 2026-12-11)

### 1.1 Décisions

1. **Opt-in strict.** La synchronisation Supabase est une fonctionnalité
   optionnelle. Sans elle, Dayali reste 100 % local-first : vault, pas de
   serveur, pas de compte. Aucun code réseau n'est exécuté tant qu'aucun vault
   n'est lié, et un vault non lié ne sait même pas que Supabase existe.
2. **La liaison est liée au vault, pas à la machine.** Les informations de
   liaison vivent dans le vault lui-même (`.dayali/sync.json`). Quand le vault
   est ouvert depuis un autre PC, ce PC-là aussi contacte la base et applique
   les modifications. Conséquence assumée : le vault stocke l'identifiant
   utilisateur, pas le jeton — sur l'autre machine, l'utilisateur se
   reconnecte (voir §3.3).
3. **Périmètre tranche 1 : rappels et agenda.** Les fichiers du vault
   (journal, notes, photos, projets…) sont hors périmètre pour le moment.
   Seules les données structurées — rappels, puis événements d'agenda — sont
   synchronisées.
4. **Le bureau est la passerelle ICS.** Le mobile ne parse pas d'ICS. Le
   bureau, qui parse déjà les flux en Rust (`services/feed_ics.rs`, ~1 100
   lignes), pousse les occurrences normalisées dans Supabase ; le mobile ne
   fait que les lire (phase 2).
5. **Notifications push : plus tard.** À essayer en phase 3 (web-push via Edge
   Function). Pas d'app iOS native : les 99 €/an Apple Developer sont refusés.
6. **Les trous de l'audit sont traités par Claude** (journal, gestion des
   listes, `dayStartHour`). La tranche 1 ne refait pas ce travail et s'appuie
   sur l'état actuel du code.
7. **DayaliCompagnon aura de vrais utilisateurs, pas seulement Tiago.**
   L'authentification des utilisateurs finaux fait partie de la conception :
   chaque utilisateur crée un compte via Supabase Auth, l'app utilise son JWT
   de session pour chaque requête, et RLS isole les données de chaque
   utilisateur (voir §6). La clé `anon` est publique par conception ; la clé
   `service_role` ne doit jamais se retrouver dans une app cliente ni dans
   le dépôt.

### 1.2 Ce que Claude a changé depuis l'audit (état des lieux, 2026-12-11)

- `docs/` existe maintenant : schémas JSON canoniques versionnés + exemples
  (`b5e87e9`, `c02a24d`). Le point 5 de l'audit est réglé.
- Config **v3**, machine **v2** (`c02a24d`) ; `dayStartHour` est exposé dans
  Réglages (`NotificationSettings.tsx`) — le point 3 est partiellement réglé.
- `bootstrap.ts` (code mort) supprimé, commandes de fichiers asynchrones, CI
  renforcée (`182c01a`) — le point 9 est partiellement réglé.
- **Toujours tel que décrit par l'audit :**
  - le journal n'existe pas ; la note de fin de journée reste en
    `localStorage` (`dayali:e3-draft:…`) — point 1 ouvert ;
  - la gestion des listes n'est pas exposée dans l'UI (le service
    `list_save` / `list_delete` existe, le store `saveReminderList` ne passe
    toujours pas `expected`, aucune UI renommer / recolorer / supprimer une
    liste) — point 2 ouvert côté UI ;
  - la section `sync` de `config.json` (`SyncSettings`) est toujours
    décorative : validée, jamais implémentée — point 4 ouvert. **La synchro
    Compagnon n'utilise pas cette section** (voir §3) : elle a son propre
    fichier `.dayali/sync.json`, pour ne pas mélanger un réglage fantôme et
    une fonctionnalité réelle.
- **Socle réutilisé par la tranche 1 :** un fichier par rappel
  (`reminders/<id>.json`), préconditions par hash SHA-256, copies
  `.conflict-*` en cas de refus, suppression = déplacement en corbeille,
  écritures atomiques (fsync + rename), `reqwest` 0.13 déjà présent dans
  `Cargo.toml` (aucune nouvelle dépendance HTTP), codes d'erreur `E_NETWORK`,
  `E_UNAUTHORIZED`, `E_RATE_LIMITED` déjà définis.

---

## 2. Architecture d'ensemble

```
┌────────────────────────────┐        Supabase (PostgREST + GoTrue)
│  Dayali bureau (Tauri)     │        ┌──────────────────────────┐
│  vault/                    │◄──────►│ reminders                │
│    reminders/<id>.json     │  REST  │ agenda_events            │
│    calendar/<id>.ics       │  + JWT │ RLS : auth.uid()=user_id │
│    .dayali/sync.json  ◄────┘        └──────────┬───────────────┘
│    (liaison liée au vault)                      │ REST + JWT
└────────────────────────────┘        ┌──────────▼───────────────┐
                                      │  DayaliCompagnon (PWA)   │
                                      │  lecture (ph. 1), puis   │
                                      │  écriture (ph. 2)        │
                                      └──────────────────────────┘
```

- **Une seule source de coordination : Supabase.** Le vault reste la source de
  vérité locale ; la base est le point de rendez-vous entre appareils.
- **Le moteur de synchro vit en Rust** (`services/sync.rs`), dans le bureau.
  Il ne parle qu'à deux choses : les fichiers du vault (via les services
  existants) et un `RemoteStore` abstrait derrière un trait (testable sans
  réseau). L'implémentation concrète (`SupabaseRemote`) parle à PostgREST et
  GoTrue avec `reqwest`, sans SDK.
- **La PWA ne parle qu'à Supabase** (client `supabase-js`, phase 2). Elle ne
  connaît pas le vault.

---

## 3. Liaison liée au vault

### 3.1 Fichier `.dayali/sync.json`

Modèle `SyncBinding` (`src-tauri/src/models/sync.rs`, schéma
`docs/schemas/sync.schema.json`) :

| Champ | Contenu |
|---|---|
| `schemaVersion` | `1` |
| `linked` | `true` / `false` (délié = session du trousseau effacée, curseurs conservés) |
| `supabaseUrl` | URL du projet, `https://<ref>.supabase.co` |
| `anonKey` | clé `anon` (publishable) du projet — jamais la `service_role` |
| `userId` | UUID Supabase Auth de l'utilisateur |
| `vaultId` | UUIDv7 stable de ce vault, généré à la liaison |
| `lastPushAt` / `lastPullAt` | curseurs `updated_at` (RFC 3339, `Z`) |
| `knownRemoteIds` | ids distants connus au dernier échange (pour détecter les suppressions locales) |
| `updatedAt` | dernière écriture du fichier |

- Écriture atomique avec précondition (même discipline que `config.json`).
- `vaultId` est recopié sur chaque ligne distante : deux vaults liés au même
  compte restent distinguables, et un vault retrouvé après perte de son
  `sync.json` ne se confond pas avec un autre.
- **La session n'est pas dans ce fichier** (voir §3.3) : le vault stocke
  l'identifiant utilisateur, pas le jeton. Sur une autre machine, le vault
  est lié mais sans session locale — l'utilisateur s'y reconnecte.
- **Délier n'efface pas les curseurs** : une re-liaison reprend là où la
  synchro s'était arrêtée au lieu de tout re-pousser / re-tirer. La session
  du trousseau, elle, est effacée à la déliaison.

### 3.2 Commandes IPC

| Commande | Entrée | Sortie |
|---|---|---|
| `sync_status` | — | `SyncStatus` (lié ?, url, userId, session présente sur cette machine ?, dernière synchro, compteurs) |
| `sync_link` | `{ supabaseUrl, anonKey, email, password }` | `SyncStatus` |
| `sync_unlink` | — | `SyncStatus` |
| `sync_now` | — | `SyncReport` (poussés, tirés, conflits, suppressions, avertissements) |

`sync_link` refuse de lier un vault déjà lié **sur cette machine** (session
présente au trousseau : délier d'abord) ; un vault lié mais sans session
locale accepte une reconnexion — mêmes URL/clé ou nouvelles, curseurs et
`vaultId` conservés. `sync_link` refuse une clé `service_role` (le rôle est
lu dans le payload JWT, sans vérifier la signature : une `service_role` ne
doit jamais être stockée dans le vault).
L'authentification utilise le **password grant GoTrue**
(`POST {url}/auth/v1/token?grant_type=password`) : pas de redirection
navigateur à gérer côté bureau. Le mot de passe n'est jamais stocké : les
jetons retournés vont dans le trousseau du système (§3.3). Le refresh utilise
`grant_type=refresh_token`. Le magic link et OAuth Google restent possibles
côté PWA (voir §6) ; le bureau pourra ensuite accepter une session obtenue
dans le navigateur (phase 2, pont par collage de session).

### 3.3 Où vit la session, et les limites de ce stockage — à lire avant de lier

- **La session (jeton d'accès + jeton de refresh) vit dans le trousseau du
  système d'exploitation de la machine** : Keychain sur macOS, Credential
  Manager sur Windows, Secret Service (libsecret) sur Linux — via la crate
  `keyring`, service `dayali-compagnon`, compte = `vaultId`. Elle n'est
  **jamais** écrite dans `.dayali/sync.json` ni ailleurs dans le vault.
- **Conséquence voulue : sur une autre machine, le vault est lié mais sans
  session.** L'utilisateur doit s'y reconnecter (email + mot de passe) ; le
  vault stocke l'identifiant utilisateur, pas le jeton. Le statut affiché
  dans Réglages distingue les deux cas : « lié, session présente sur cette
  machine » vs « lié, reconnectez-vous sur cette machine ».
- **Conséquence de sécurité :** une copie du vault seule ne donne pas accès
  à la base (il manque la session), et une session volée sur une machine ne
  donne accès qu'aux lignes de cet utilisateur (RLS, §6). Le jeton reste
  révocable côté Supabase (changement de mot de passe, déconnexion des
  sessions).
- **Délier efface la session du trousseau** (et la liaison du fichier), mais
  **ne révoque pas la session côté serveur** : pour révoquer, changer le mot
  de passe ou déconnecter les sessions depuis le tableau de bord Supabase.
- Le dépôt stocke déjà des secrets en clair (audit point 6 : URL de flux
  privés dans `feeds.json`, hors vault). La tranche 1 **n'aggrave pas** ce
  stockage : la session est le premier secret du projet à aller dans le
  trousseau, et les flux privés restent le seul cas en clair — à migrer
  ensuite vers le trousseau, pas l'inverse.

---

## 4. Tables Supabase

Migration : `supabase/migrations/0001_companion.sql` (Postgres standard,
compatible Supabase, sans secret).

### 4.1 `reminders`

| Colonne | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | = `Reminder.id` du vault |
| `user_id` | `uuid` NOT NULL | `auth.uid()`, RLS |
| `vault_id` | `uuid` NOT NULL | `SyncBinding.vaultId` |
| `title` | `text` NOT NULL | ≤ 200 caractères (même borne que le vault) |
| `done` | `boolean` NOT NULL DEFAULT `false` | `status = done` |
| `due_at` | `timestamptz` NULL | instant d'échéance, ou NULL |
| `list_id` | `uuid` NOT NULL | `Reminder.listId` (la **définition** de liste n'est pas synchronisée en tranche 1) |
| `sort_key` | `text` NULL | tri LexoRank, tel quel |
| `updated_at` | `timestamptz` NOT NULL DEFAULT `now()` | mis à jour par trigger `BEFORE UPDATE` |
| `deleted_at` | `timestamptz` NULL | suppression douce, jamais de `DELETE` physique |

Index : `(user_id, updated_at)`, `(user_id, vault_id)`.

### 4.2 `agenda_events`

| Colonne | Type | Notes |
|---|---|---|
| `id` | `uuid` PK | `LocalCalendarEvent.id` ou UID de série pour une occurrence de flux |
| `user_id` | `uuid` NOT NULL | RLS |
| `vault_id` | `uuid` NOT NULL | |
| `title` | `text` NOT NULL | |
| `start_at` / `end_at` | `timestamptz` NOT NULL | instant de début / fin (exclusif) |
| `source_feed` | `text` NULL | `NULL` = événement local, sinon id du flux d'origine |
| `updated_at` / `deleted_at` | `timestamptz` | comme `reminders` |

Index : `(user_id, updated_at)`, `(user_id, vault_id)`, `(user_id, start_at)`.

La table `agenda_events` est **créée dès la tranche 1 pour préparer la
suite**, mais le moteur de la tranche 1 ne la lit ni ne l'écrit (le moteur
agenda arrive en phase 2, voir §8).

### 4.3 RLS (indispensable, pas optionnel)

`ENABLE ROW LEVEL SECURITY` sur les deux tables, avec pour chaque table les
politiques `SELECT / INSERT / UPDATE / DELETE` limitées à
`(select auth.uid()) = user_id` et au rôle `authenticated` (`TO
authenticated`). Sans RLS, la clé `anon` exposerait toutes les lignes : la
migration échoue si les politiques sont absentes (elles sont dans le même
fichier, pas en option).

Règles de sécurité appliquées (skill officiel Supabase v0.1.2, checklist
§6 — à respecter pour chaque nouvelle table ou politique) :

- **`TO authenticated` + prédicat de propriété, jamais l'un sans l'autre.**
  `TO authenticated` seul ne restreint pas les lignes : c'est de
  l'authentification sans autorisation (BOLA / IDOR). Le prédicat est écrit
  `(select auth.uid()) = user_id` (sous-requête scalaire, forme canonique du
  skill).
- **UPDATE = USING + WITH CHECK avec le même prédicat.** Sans WITH CHECK, un
  utilisateur peut réassigner le `user_id` d'une ligne à quelqu'un d'autre
  (la ligne devient alors lisible par cet autre utilisateur).
- **UPDATE exige SELECT.** Sans politique SELECT, les mises à jour ne
  modifient silencieusement aucune ligne (PostgREST renvoie 0 ligne, sans
  erreur).
- **Jamais `auth.role()`** (déprécié ; casse silencieusement si les
  connexions anonymes sont activées, car un utilisateur anonyme porte alors
  le rôle `authenticated`) **ni `user_metadata`** (modifiable par
  l'utilisateur) pour une décision d'autorisation ; `app_metadata`
  seulement, si besoin.
- **Aucune fonction SECURITY DEFINER, aucune vue.** Les vues contournent RLS
  par défaut (Postgres ≥ 15 : `WITH (security_invoker = true)` si une vue
  est ajoutée un jour). La seule fonction, `dayali_touch_updated_at()`, est
  SECURITY INVOKER par défaut et ne fait que mettre `updated_at` à jour.
- **RLS sur chaque table du schéma exposé** (`public`), avec des politiques
  qui correspondent au vrai modèle d'accès — pas le même motif partout par
  défaut. Ici le motif est le même sur les deux tables parce que le modèle
  d'accès est le même (propriétaire uniquement) ; si une table future a un
  autre modèle (ex. lecture partagée), ses politiques doivent le refléter.
- **Vérification obligatoire après chaque changement de schéma** (voir
  ci-dessous) **et `get_advisors` via le MCP.** Un correctif sans
  vérification est incomplet.

#### Vérification RLS (requêtes de test, à rejouer après chaque changement)

Avec deux comptes de test A et B (créés via GoTrue, JWT réels) :

1. A insère un rappel avec `user_id = A` → accepté (201).
2. A insère un rappel avec `user_id = B` → refusé (WITH CHECK).
3. A lit ses rappels → il voit sa ligne.
4. B lit les rappels → vide (il ne voit pas la ligne de A).
5. A met à jour sa ligne en posant `user_id = B` → refusé (WITH CHECK).
6. B met à jour la ligne de A → 0 ligne modifiée (USING).
7. Sans JWT (clé `anon` seule) → vide.
8. B supprime la ligne de A → 0 ligne supprimée (USING).

Vérification du 2026-12-11 (migration 0001 appliquée au projet Dayali,
`nsorufubursdiuwvwcbd`, base vide avant application) : les 8 cas passent au
niveau SQL (rôle `authenticated` + JWT simulé via `request.jwt.claims`, deux
utilisateurs de test créés dans `auth.users` puis supprimés ; base revenue à
0 ligne, 0 utilisateur de test). Même résultat sur `agenda_events`
(insert propre accepté, lecture par l'autre vide, réassignation de
`user_id` refusée 42501). `get_advisors` sécurité : 1 alerte WARN
(`function_search_path_mutable` sur `dayali_touch_updated_at`) corrigée
(`SET search_path = ''` dans la migration et sur le projet), puis 0 alerte.
`get_advisors` performance : seulement des INFO « index inutilisé » sur les
3 index, attendus sur des tables vides (les index servent les requêtes de
synchro `user_id, updated_at`). Privilèges Data API vérifiés : `authenticated`
a SELECT/INSERT/UPDATE/DELETE sur les deux tables, `anon` a SELECT mais
aucune politique — donc 0 ligne sans JWT.

Vérification REST (faite le 2026-12-11 avec la clé publishable fournie par
Tiago) : 9/9 cas passent avec de vrais JWT — lectures anonymes vides sur les
deux tables, isolation A/B complète, insertion au nom d'autrui et
réassignation de `user_id` refusées (403/42501). Utilisateurs de test créés
et supprimés via SQL, aucun email envoyé, tables revenues à vide.

---

## 5. Protocole de synchronisation

Un échange `sync_now` fait **push puis pull**, dans cet ordre, et met à jour
les curseurs seulement sur ce qui a réussi.

### 5.1 Push (local → distant)

1. Lecture tolérante des rappels (`list_tolerant` : un fichier illisible est
   signalé, jamais bloquant).
2. Seuls les rappels `open` / `done` sont poussés, avec
   `updated_at > lastPushAt` (fenêtre de recouvrement de 5 min, voir §5.4).
   Les rappels `cancelled` / `abandoned` ne sont pas poussés tels quels :
   s'ils étaient connus à distance, ils sont marqués `deleted_at` (le fichier
   local garde son vrai statut ; le mobile ne voit plus qu'un rappel
   disparu, ce qui est le comportement attendu).
3. Suppressions locales : tout id de `knownRemoteIds` absent des fichiers
   locaux est marqué `deleted_at` à distance.
4. Upsert PostgREST (`POST …/reminders?on_conflict=id`,
   `Prefer: resolution=merge-duplicates`).
5. `lastPushAt` = max des `updated_at` poussés ; `knownRemoteIds` = union des
   ids vus.

### 5.2 Pull (distant → local)

1. `GET …/reminders?user_id=eq.…&updated_at=gt.<curseur - 5 min>` ordonné
   par `updated_at`.
2. Pour chaque ligne, comparaison des `updated_at` (instants, jamais des
   chaînes) :
   - `deleted_at` renseigné → suppression locale (déplacement en corbeille
     via le service existant, précondition = hash courant) si le local n'est
     pas plus récent ; sinon conflit (le local est repoussé, voir §5.3).
   - pas de fichier local → création via `save(expected=None)`. Si la
     `list_id` distante n'existe pas localement, repli sur la liste par
     défaut « À faire » (créée paresseusement par `list_defs`) + avertissement
     dans le rapport. La **définition** des listes n'est pas synchronisée en
     tranche 1.
   - fichier local existant et distant plus récent → `save` avec
     `expected = hash` courant. Si le hash a changé entre-temps (course),
     `save` refuse et écrit une copie `.conflict-*` : le conflit est
     consigné dans le rapport, rien n'est perdu.
   - local plus récent ou égal → ignoré (le push qui suit le remettra
     d'aplomb).
3. `lastPullAt` = max des `updated_at` traités ; `knownRemoteIds` mis à jour
   avec les ids vus.

### 5.3 Conflits : réutiliser, ne pas réinventer

- Le mécanisme existant (précondition par hash + copie `.conflict-*`) est le
  seul arbitre d'écriture locale. Le moteur de synchro ne contourne jamais
  `save` : il l'appelle avec le hash lu, et laisse le service trancher.
- Règle de priorité : **le plus récent gagne** (`updated_at` comparé en
  instants). En cas d'égalité stricte, le local gagne (idempotence : un
  second échange ne change rien).
- Aucune donnée n'est écrasée sans trace : la version perdante est conservée
  dans une copie `.conflict-*` (même convention de nommage que le reste du
  vault) et le conflit est compté + listé dans le `SyncReport`.
- Les suppressions ne détruisent rien : côté distant c'est `deleted_at`,
  côté local c'est la corbeille `.dayali/trash/`.
- **Écriture locale pendant un échange :** les commandes de synchro sont
  asynchrones et ne prennent pas le verrou d'écriture `AppState` (un
  `MutexGuard` standard ne peut pas traverser un `await` dans le futur
  `Send` de Tauri — comme `calendar_feed_refresh`). Une modification locale
  qui tombe pendant l'échange ne perd rien : l'application distante échoue
  sur la précondition et laisse une copie `.conflict-*` (comptée), et le
  recouvrement de curseur de 5 minutes (§5.4) fait re-pousser une
  modification locale manquée au prochain échange.

### 5.4 Horloges et curseurs

- Les `updated_at` locaux viennent de l'horloge de la machine, les distants
  de l'horloge Supabase (`now()` + trigger). Un décalage de quelques minutes
  entre deux machines ferait rater des lignes avec un curseur strict : les
  requêtes utilisent donc un **recouvrement de 5 minutes** (`curseur − 5 min`)
  et l'application est idempotente (comparaison d'instants, pas de réécriture
  si égal). Le prix est quelques lignes relues en trop à chaque échange,
  négligeable à cette échelle.
- `due_at` est un instant UTC. La conversion aller
  (`dueDate` + `dueTime` + `dueTimeZone` → instant) utilise le fuseau du
  rappel ; la conversion retour utilise le fuseau de la machine et conserve
  le `dueTimeZone` du fichier local quand il existe. Un rappel sans
  `dueDate` a `due_at = NULL`.

### 5.5 Ce qui n'est pas synchronisé en tranche 1 (et pourquoi)

- `notes` : pas de colonne distante. Le mobile n'édite que les champs
  synchronisés (`title`, `done`, `due_at`, `list_id`, `sort_key`) ; une note
  locale n'est ni envoyée ni écrasée. Colonne à ajouter en phase 2.
- `projectId`, `recurrence` (V2, non écrite), `completedAt` (dérivé de
  `done` + `updatedAt` à l'application : `done` ⇒ `completedAt = updatedAt`,
  rouvert ⇒ `completedAt = NULL`).
- Les définitions de listes (`reminders/lists/*.json`) : référencées par id,
  pas synchronisées. Phase 2.
- Les événements d'agenda : table créée, moteur en phase 2.

---

## 6. Authentification multi-utilisateur

DayaliCompagnon aura de **vrais utilisateurs** : l'authentification n'est pas
un détail de configuration, c'est une partie du produit.

### 6.1 Comptes

- Chaque utilisateur crée un compte via **Supabase Auth** : email + mot de
  passe et/ou magic link (lien de connexion par email). **OAuth Google** est
  une option à envisager (phase 2) : elle demande un client OAuth Google
  Cloud + l'activation du fournisseur dans le dashboard Supabase.
- Création de compte : depuis la PWA compagnon (phase 2, `supabase-js`,
  `signUp`) ou depuis le tableau de bord Supabase (Authentication → Add
  user). Le bureau ne crée pas de compte en tranche 1 : il ne fait que la
  connexion.
- **L'utilisateur ne touche jamais directement à la base.** Chaque requête
  (PostgREST, GoTrue) part avec le JWT de session de l'utilisateur
  (`Authorization: Bearer <access_token>`) ; c'est RLS qui décide ce qu'il
  voit. Il n'y a pas de requête anonyme sur les tables métier : la clé
  `anon` seule ne donne accès à rien sans JWT (les politiques exigent
  `auth.uid() = user_id`).

### 6.2 Connexion

- **Bureau (tranche 1) :** email + mot de passe dans le dialogue de liaison
  (password grant GoTrue, §3.2). Le mot de passe n'est jamais stocké.
- **PWA (phase 2) :** magic link (redirection navigateur naturelle côté web)
  et/ou email + mot de passe ; OAuth Google si activé.
- **Cible, phase 2 côté bureau :** connexion par fenêtre navigateur (magic
  link / OAuth) avec retour dans l'app. Elle demande un mécanisme de retour
  (schéma d'URL personnalisé ou page relais locale) : non implémentée en
  tranche 1, le pont est alors le collage d'une session obtenue dans le
  navigateur.
- **Refresh :** `grant_type=refresh_token` avant chaque échange si le jeton
  d'accès est expiré ; un refresh en échec (révoqué) rend `sync_now` en
  `E_UNAUTHORIZED` avec l'invitation à se reconnecter.

### 6.3 Discipline des clés — non négociable

| Clé | Statut | Où |
|---|---|---|
| `anon` (publishable) | **Publique par conception.** Elle identifie le projet, pas un utilisateur ; seule, elle ne donne accès à rien (RLS). | Dans l'app cliente (bureau + PWA) et dans `sync.json`. La commiter dans le dépôt reste déconseillée (elle révèle le projet), mais elle n'est pas un secret. |
| `service_role` | **Contourne RLS : accès total à la base.** | **Jamais** dans une app cliente, **jamais** dans le dépôt, **jamais** dans le vault. Côté serveur / admin uniquement (scripts de maintenance, Edge Functions avec précaution). L'app refuse de la stocker à la liaison. |
| JWT de session | Secret de l'utilisateur. | Trousseau du système (§3.3), jamais dans le vault ni dans les journaux. |
| Mot de passe | Secret de l'utilisateur. | Nulle part : transmis une fois à GoTrue, jamais stocké. |

### 6.4 RLS — la seule barrière entre utilisateurs

- Chaque table porte `user_id` (UUID Auth) avec une clé étrangère vers
  `auth.users (id) ON DELETE CASCADE` (suppression du compte ⇒ suppression
  des lignes, RGPD).
- Politiques `SELECT / INSERT / UPDATE / DELETE` limitées à
  `(select auth.uid()) = user_id` avec `TO authenticated` sur **toutes** les
  tables. Les règles de sécurité détaillées (UPDATE = USING + WITH CHECK,
  SELECT obligatoire pour UPDATE, jamais `auth.role()` ni `user_metadata`,
  aucune fonction SECURITY DEFINER ni vue sans protection) sont en §4.3 et
  dans l'en-tête de la migration.
- Vérification après application : les 8 requêtes de test de §4.3, puis
  `get_advisors` via le MCP. Un correctif sans vérification est incomplet.

---

## 7. Passerelle ICS (bureau → mobile)

- Les abonnements aux flux sont **propres à la machine, hors vault**
  (`FeedSubscription`, `services/feeds.rs`). Le mobile ne s'abonne à rien.
- Phase 2 : après chaque `calendar_feed_refresh`, le bureau normalise les
  occurrences (locales + flux, fenêtre glissante, par ex. −30 j / +180 j) et
  les upsert dans `agenda_events` avec `source_feed = feedId` (ou `NULL`
  pour un événement local). Les occurrences passées sortent de la fenêtre et
  sont marquées `deleted_at`.
- Les événements de flux sont en lecture seule côté mobile (`source_feed`
  non nul ⇒ pas d'édition). Les événements locaux sont éditables : l'édition
  mobile écrit dans `agenda_events`, le bureau la répercute dans
  `calendar/<id>.ics` via le service existant (précondition + conflit).
- **Piste future, non implémentée :** une Edge Function Supabase qui
  récupère les flux ICS directement (utile si le bureau est éteint). Elle
  exigerait de stocker les URL de flux — dont des URL privées — côté serveur :
  à peser contre le principe de minimisation, et à ne faire qu'avec le
  consentement explicite de l'utilisateur.

---

## 8. Plan par phases

| Phase | Contenu | État |
|---|---|---|
| **0** | Trous de l'audit (journal, listes, `dayStartHour`) | Claude, en cours |
| **1** | Cette tranche : migration SQL, liaison liée au vault, session dans le trousseau du système, moteur Rust rappels (push/pull, conflits, suppressions douces), IPC + Réglages (lier / délier / synchroniser maintenant), tests | En cours |
| **2** | PWA mobile en lecture (jour, tâches, agenda), puis écriture tâches (cocher, créer, renommer) ; moteur agenda côté bureau (passerelle ICS → `agenda_events`, application des éditions mobiles) ; synchro des définitions de listes ; colonne `notes` ; connexion bureau par fenêtre navigateur (magic link / OAuth) | Tranche 1 faite et en ligne : PWA + auth + E2E dès l'inscription + lecture des rappels (§12). Tranche 2 faite localement : vecteurs inter-langages + écriture PWA (§12.7). Agenda, listes, notes : tranches suivantes |
| **3** | Notifications push web (Edge Function + web-push), cache hors ligne PWA, synchro automatique (à l'ouverture du vault, puis périodique — sans jamais bloquer l'ouverture en cas d'erreur réseau), bouton « Supprimer mon compte » côté PWA | À faire |

La synchro **manuelle** est volontaire en tranche 1 : une synchro automatique
qui échoue ne doit jamais empêcher d'ouvrir le vault ni de travailler.

---

## 9. Limites honnêtes

- **Titres chiffrés de bout en bout, métadonnées en clair.** Décision
  Tiago (2026-12-11) : E2E dès l'inscription de la PWA (§12) et côté bureau
  (§12.9), parce qu'il ne veut pas pouvoir voir les données des utilisateurs
  en tant qu'opérateur. Restent en clair chez Supabase, par conception
  (§12.3) : identifiants, échéances, état fait/non fait, listes, curseurs —
  l'opérateur voit *quand* et *combien*, pas *quoi*. Le gel (aucun vrai
  vault, aucun invité) se lève selon la procédure §12.12.
- **RLS est la seule barrière entre utilisateurs.** Les politiques sont dans
  la migration et doivent être vérifiées après application (`SELECT` avec un
  autre `user_id` doit revenir vide). Une RLS mal posée = fuite. Avec de
  vrais utilisateurs, une fuite n'est plus un incident de test : c'est une
  violation de données personnelles.
- **Pas de temps réel en tranche 1.** Le mobile ne voit les changements du
  bureau qu'après un `sync_now` manuel côté bureau (ou un refresh côté PWA
  en phase 2). Supabase Realtime pourra pousser les changements en phase 2.
- **Un seul vault actif par échange.** `sync_now` synchronise le vault
  ouvert. Deux vaults liés au même compte sont distingués par `vault_id`,
  mais la PWA devra choisir quel vault afficher (phase 2).
- **Suppression définitive impossible à distance.** `deleted_at` ne supprime
  jamais la ligne. Le ménage (purge des lignes supprimées depuis longtemps)
  est manuel côté SQL.
- **Le mobile ne remplace pas le bureau.** Tant que la phase 2 n'est pas
  faite, le mobile ne fait rien ; la PWA est un second écran, pas un second
  Dayali.
- **Dernière écriture gagne, selon les horloges.** La résolution des
  conflits compare des `updated_at` venus d'horloges différentes (machine
  locale vs serveur). Une horloge très en retard peut faire perdre une
  modification plus récente. Le recouvrement de 5 minutes (§5.4) absorbe les
  petits décalages, pas une horloge déréglée.

---

## 10. Hors périmètre (explicite)

- Journal, notes, photos d'accueil, projets, citations, fichiers du vault :
  pas de synchronisation, pas de lecture distante.
- App iOS / Android native.
- Synchro automatique, temps réel, résolution de conflits interactive.
- Collaboration / partage entre utilisateurs : un compte Supabase = un
  utilisateur = ses vaults. Pas de partage.
- Connexion bureau par fenêtre navigateur (magic link / OAuth) : phase 2
  (§6.2).

---

## 11. Mise en route (pour Tiago)

### 11.1 Projet et base

1. Créer un projet **gratuit** sur https://supabase.com (tier gratuit
   suffisant : 500 Mo de base, largement assez pour des rappels).
2. Dans l'éditeur SQL du projet, exécuter `supabase/migrations/0001_companion.sql`.
3. Récupérer **Project URL** et **clé `anon`** (Settings → API). Ne jamais
   utiliser la clé `service_role` : elle est refusée par l'app.
4. Vérifier RLS : les 8 requêtes de test de §4.3 (deux comptes de test),
   puis `get_advisors` via le MCP Supabase. Un correctif sans vérification
   est incomplet.

### 11.2 Authentification côté dashboard Supabase

- **Fournisseurs activés** (Authentication → Providers) : Email (mot de
  passe + magic link) en tranche 1 ; Google OAuth en option (phase 2 — exige
  un client OAuth Google Cloud, avec ses identifiants côté Supabase).
- **Confirmation d'email à l'inscription** : activée (par défaut chez
  Supabase). Un compte non confirmé ne peut pas se connecter : c'est le
  premier filtre anti-comptes jetables.
- **SMTP personnalisé** (Authentication → SMTP Settings) : l'envoi d'email
  intégré de Supabase (magic links, confirmations, réinitialisations) est
  limité en volume et en délivrabilité — pour de vrais utilisateurs, brancher
  un SMTP dédié (ex. Resend, SendGrid, ou le SMTP d'Infomaniak) avec un
  domaine vérifié. Sans ça, les emails d'inscription atterrissent en spam ou
  ne partent pas.
- **URLs de redirection** (Authentication → URL Configuration) : déclarer le
  domaine de la PWA (et `http://localhost` pour le développement) avant
  d'activer le magic link — sinon les liens de connexion sont rejetés.
- **Suppression de compte (RGPD)** : la suppression d'un utilisateur Auth
  (dashboard, ou `supabase.auth.admin.deleteUser` côté serveur) supprime ses
  lignes en cascade (FK `ON DELETE CASCADE`, §4). Prévoir aussi, côté PWA
  (phase 2), un bouton « Supprimer mon compte » qui appelle une Edge
  Function admin — un utilisateur ne peut pas supprimer son propre compte
  Auth avec sa seule clé `anon`. Conserver une trace de la demande (date,
  compte) hors de la base métier.

### 11.3 Premier lien

> ⚠️ **Levée du gel** : le bureau chiffre/déchiffre (§12.9) et le modèle
> de clés est l'appairage sans phrase de passe (§12.12, migration 0003 à
> appliquer avec accord). Suivre la procédure §12.12 dans l'ordre —
> vérifications d'abord, liaison du vrai vault ensuite, invitations en
> dernier.

5. Créer un compte : en tranche 1, l'inscription se fait depuis le tableau
   de bord Supabase (Authentication → Add user) ou depuis la future PWA ;
   le bureau ne fait que la connexion.
6. Dans Dayali → Réglages → Synchronisation (DayaliCompagnon) : coller
   l'URL + la clé `anon`, saisir email + mot de passe, **Lier le vault**,
   puis activer le chiffrement (premier appareil) ou appairer cette
   machine depuis un appareil déjà déverrouillé (§12.12), puis
   **Synchroniser maintenant**. La session et la clé de chiffrement
   vivent dans le trousseau de la machine (§3.3, §12.12).
7. Vérifier dans Supabase (Table Editor) que les lignes `reminders`
   apparaissent, avec le bon `user_id` et des titres au format `e1.…`
   (jamais en clair).
8. Sur une deuxième machine : ouvrir le même vault, constater que la
   liaison est connue mais que la session est absente, se reconnecter avec
   le même compte, synchroniser.

---

## 12. Phase 2 tranche 1 — PWA + chiffrement de bout en bout (E2E)

Décisions Tiago (2026-12-11, fermes) : E2E **dès l'inscription** de la PWA ;
il ne veut pas pouvoir voir les données des utilisateurs en tant
qu'opérateur ; utilisateurs possiblement 100 % web (la clé naît côté
client) ; hébergement GitHub Pages pour commencer (app statique, Supabase =
backend). **Gel** en attendant que le bureau chiffre — levable depuis
l'implémentation bureau du 2026-12-11, selon la procédure §12.9.

### 12.1 PWA `companion/`

- Package pnpm workspace `dayali-companion` (Vite + React 19 + TypeScript,
  mêmes versions que le bureau), UI mobile-first en français, tokens de
  design repris du bureau (thème sombre, accent par défaut figé).
- Installable : manifest (URL relatives, base `/Dayali/` sur Pages) +
  service worker écrit à la main — cache de l'app shell uniquement, aucune
  donnée utilisateur en cache, requêtes Supabase jamais interceptées.
- Auth email + mot de passe (`supabase-js` épinglé, session persistée,
  déconnexion). Magic link et Google : hors périmètre de cette tranche.
- Lecture des rappels, titres déchiffrés côté client, tri local. Écriture
  (créer, cocher, renommer, supprimer) ajoutée en tranche 2 (§12.7).
- Configuration par variables d'environnement (`VITE_SUPABASE_URL`,
  `VITE_SUPABASE_PUBLISHABLE_KEY`, `.env.example` versionné — clé
  publishable publique par conception). Workflow GitHub Pages
  (`.github/workflows/companion-pages.yml`) en **déclenchement manuel
  uniquement** : l'activation Pages est le clic de Tiago, rien ne se déploie
  tout seul pendant le gel.
- La chaîne bureau `pnpm verify` lint aussi `companion/src` (Biome) ;
  `pnpm verify:companion` enchaîne tests + typecheck + build PWA. Le
  workflow CI `verify.yml` n'a pas été modifié dans cette tranche.

### 12.2 Modèle de clés — **remplacé par §12.12 (2026-12-11)**

> Historique : modèle initial à phrase de passe. Le modèle courant est
> l'appairage d'appareil sans phrase de passe (§12.12) ; ce qui suit ne
> vaut plus que pour la transition des comptes existants.

- **Clé de données par utilisateur** : 256 bits aléatoires générés côté
  client (WebCrypto) à la configuration du chiffrement — première session
  sans enregistrement de clés, ce qui couvre la confirmation d'email
  activée (pas de session à l'inscription) comme les comptes créés depuis
  le dashboard. Elle ne quitte jamais l'appareil en clair.
- **Deux enveloppes** (table `user_keys`, migration
  `0002_e2e_keys.sql`) : la clé de données chiffrée en AES-256-GCM par une
  clé dérivée de la **phrase de passe** de l'utilisateur, et par une clé
  dérivée de l'entropie de sa **phrase de secours** (12 mots BIP39 français,
  128 bits, affichée une seule fois avec confirmation explicite).
- **Dérivation Argon2id** (hash-wasm, choisi contre libsodium-wrappers pour
  le poids du bundle : Argon2 seul tree-shaké, AES-GCM natif WebCrypto) :
  64 Mio, 3 itérations, parallélisme 1, sortie 32 octets, sel aléatoire de
  16 octets par enveloppe. Paramètres stockés (`kdf_params`) pour évoluer.
  Phrase de passe normalisée NFKC avant dérivation ; l'entropie de secours
  (octets bruts) est l'entrée de dérivation, pas la phrase elle-même.
- **Déverrouillage** : phrase de passe, ou phrase de secours suivie d'une
  proposition de nouvelle phrase de passe (ré-enveloppement, enveloppe de
  secours inchangée). Clé déverrouillée **en mémoire seulement** par
  défaut ; l'opt-in « Rester déverrouillé sur cet appareil » (§12.11)
  peut la mémoriser dans IndexedDB sous forme non extractible. Le cache
  appareil pour le déchiffrage par le service worker (notifications push
  avec titre) viendra en phase 3.
- Perte phrase de passe + phrase de secours = copie synchronisée
  illisible, pour tout le monde, opérateur compris. Le vault bureau reste
  lisible en local ; les utilisateurs 100 % web jouent tout ou rien.

### 12.3 Format chiffré et ce qui reste en clair

Format de stockage (titres et enveloppes) :
`e1.` + base64url(iv 12 octets || ciphertext || étiquette GCM), IV aléatoire
par enregistrement, données associées (AAD) par usage
(`dayali-companion:reminder-title:v1`, `…:agenda-title:v1`,
`…:wrap:passphrase:v1`, `…:wrap:recovery:v1`). Le préfixe versionne le
format et distingue le chiffré du clair hérité : la lecture PWA tolère les
titres en clair écrits par le bureau (badge « non chiffré »), l'écriture
chiffrera.

| En clair (serveur) | Pourquoi |
|---|---|
| `id`, `user_id`, `vault_id` | identité, RLS, distinction des vaults |
| `due_at`, `done`, `list_id`, `sort_key` | tri, déclenchement push à l'heure (contenu générique, titre déchiffré sur l'appareil en phase 3) |
| `updated_at`, `deleted_at` | curseurs de synchro, suppressions douces |
| `agenda_events.start_at` / `end_at` | **décision ouverte** (voir §12.6) : en clair = emploi du temps lisible même titres chiffrés |
| enveloppes + sels + `kdf_params` (`user_keys`) | inutilisables sans phrase de passe ni phrase de secours |

Chiffré : `reminders.title`, `agenda_events.title` (et `notes` quand la
colonne existera). La migration 0002 supprime les contraintes de longueur
200/300 sur les titres (un titre chiffré encodé les dépasse) ; la borne
métier en clair reste appliquée côté client avant chiffrement. Aucun
plafond de remplacement n'est posé pour l'instant (anti-abus à envisager).

### 12.4 Table `user_keys` et vérification

Migration `0002_e2e_keys.sql` appliquée au projet réel le 2026-12-11 :
`user_id` PK FK `auth.users` ON DELETE CASCADE, `version`, deux enveloppes
+ sels, `kdf_params` jsonb, timestamps + trigger `updated_at`. RLS mêmes
règles que §4.3 (TO authenticated + prédicat, UPDATE USING + WITH CHECK,
aucune fonction SECURITY DEFINER, aucune vue).

Vérification du 2026-12-11 : `get_advisors` sécurité **0 alerte** ;
politiques relues dans `pg_policies` (4 politiques, prédicats exacts) ;
contraintes de longueur titre confirmées supprimées ; matrice REST avec
deux utilisateurs jetables (créés/supprimés via SQL, aucun email) :
**10/10** — lecture anonyme `user_keys` = 0 ligne, insertion/lecture/
mise à jour propres OK, l'autre utilisateur ne voit rien (0 ligne),
insertion au nom d'autrui et réassignation refusées (403/42501),
suppression croisée 0 ligne, titre chiffré simulé de 423 caractères
accepté. Nettoyage complet, tables revenues à vide.

### 12.5 Contrat bureau — réalisé le 2026-12-11 (voir §12.9)

Le contrat était : déverrouiller la clé de données au bureau, chiffrer les
titres au push et déchiffrer au pull dans le format `e1.…` et les mêmes
AAD, en reproduisant à l'octet près les vecteurs
`companion/test-vectors/e2e-v1.json` (§12.7), et gérer la configuration
des clés si le compte n'en a pas encore. **Fait** : détail et procédure de
levée du gel en §12.9.

### 12.6 Décisions ouvertes

- **Horaires d'agenda** : `start_at`/`end_at` en clair (tri et push
  simples, emploi du temps lisible par l'opérateur) ou chiffrés (tri local,
  push agenda générique ou impossible à l'heure) ? À trancher avant le
  moteur agenda (phase 2, tranche agenda).
- **E2E par défaut ou en option** : dans cette tranche, le chiffrement est
  **obligatoire** à l'inscription PWA, sans opt-out. À confirmer comme
  posture produit (recommandé : défaut, vu la motivation opérateur).
- Plafond anti-abus sur la longueur des titres stockés (voir §12.3).
- Cache appareil de la clé pour le service worker (phase 3, push) :
  compromis sécurité/confort à documenter le moment venu. (L'opt-in
  « rester déverrouillé » par appareil, lui, est tranché en §12.11.)

### 12.7 Phase 2 tranche 2 — vecteurs inter-langages + écriture PWA

**Vecteurs de test (le contrat figé avant l'implémentation Rust).**
`companion/test-vectors/e2e-v1.json` contient des entrées fixes (clé de
données, phrase de passe, sels, IV, entropie de secours, paramètres Argon2
de production) et les sorties attendues : octets de la phrase de passe
normalisée NFKC, sorties Argon2id des deux enveloppes, phrase de secours
BIP39 française, enregistrement `user_keys` complet, titres chiffrés pour
les deux AAD de contenu (`reminder-title`, `agenda-title`). Les vecteurs
sont générés par `companion/scripts/generate-test-vectors.mjs`, une
réimplémentation indépendante depuis cette spécification (node:crypto +
hash-wasm + @scure/bip39, sans importer le code PWA) ; le test
`companion/src/lib/crypto.vectors.test.ts` vérifie que la PWA (WebCrypto)
les reproduit à l'octet près. **Toute future implémentation — bureau Rust
en premier — doit passer ces vecteurs avant de toucher à de vraies
données.** Ne régénérer les vecteurs que lors d'un changement de version
de format (`e2.…`) : les modifier à format constant casserait le contrat
avec les données déjà stockées. Les points d'injection déterministes de
`crypto.ts` (sels/IV optionnels, longueurs validées) n'existent que pour
ces tests ; en production, sels et IV sont toujours aléatoires.

**Écriture PWA.** Créer (titre + échéance optionnelle), cocher/décocher,
renommer, supprimer, dans `companion/src/lib/reminders.ts` et
`features/RemindersList.tsx`. Titre toujours chiffré à l'écriture (format
`e1.`, borne métier 200 caractères en clair avant chiffrement) ; renommer
une ligne héritée en clair la fait passer en chiffré (le badge « non
chiffré » disparaît). Suppression douce (`deleted_at`), jamais de DELETE
physique. Chaque écriture attend la confirmation du serveur et vérifie
qu'exactement une ligne a changé — un UPDATE bloqué par RLS renvoie 0
ligne en silence, ce contrôle transforme la perte silencieuse en erreur
visible ; en cas d'échec, l'affichage et la saisie ne bougent pas. Clé de
données en mémoire seulement : aucune écriture possible verrouillé.
Aucune migration nécessaire : les politiques RLS de 0001 couvrent déjà
INSERT/UPDATE propres, et 0002 a supprimé les contraintes de longueur.

**Conventions d'écriture (utilisateur web-only).**

- **`vault_id`** : UUIDv5 (RFC 4122, SHA-1) du `user_id` dans l'espace de
  noms fixe `99922975-4742-48f4-8945-fbdafbd86598` — le « vault web » de
  l'utilisateur. Déterministe : stable sur tous les appareils sans rien
  stocker (un UUID aléatoire en localStorage changerait par appareil et
  fragmenterait les lignes). Distinct de tout vrai `vaultId` bureau
  (UUIDv7 aléatoire). Le moteur bureau ne filtre pas par `vault_id` au
  pull (il tire toutes les lignes de l'utilisateur, §5.2) : un rappel créé
  sur le web entre donc dans le vault lié, et le bureau réécrira son
  propre `vault_id` au prochain push modifié de cette ligne — adoption
  silencieuse, sans perte. Si un jour la PWA doit distinguer les vaults,
  le vault web reste identifiable par cette dérivation.
- **`list_id`** : `0199a1b2-7ff0-7a01-8a01-000000000001`, la liste par
  défaut « À faire » dont l'identifiant est une constante stable côté
  bureau (`DEFAULT_LIST_ID`, `src-tauri/src/services/reminders.rs`), créée
  paresseusement par `list_defs`. Le rappel web y atterrit sans passer par
  le repli « liste inconnue » du pull (§5.2). Toute autre valeur
  déclencherait ce repli + un avertissement à chaque premier pull.
- **`sort_key`** : `NULL`, comme les rappels créés au bureau
  (`RemindersScreen.tsx` crée avec `sortKey: null`). Le tri effectif
  bureau retombe alors sur l'échéance puis la date de création
  (`effectiveSortKey`, `src/lib/reminders.ts`) : rien à casser. Inventer
  une clé LexoRank côté PWA sans connaître les voisines risquerait au
  contraire de figer le rappel à une place arbitraire.
- **`id`** : UUIDv4 (`crypto.randomUUID()`), accepté tel quel par le
  bureau (fichier `reminders/<id>.json`).

**Vérification (2026-12-11, local, rien poussé ni écrit dans Supabase).**
`pnpm verify:companion` : 26 tests verts (10 crypto existants + 8 vecteurs
+ 8 écriture/conventions sur faux client Supabase), typecheck propre,
build OK (520,57 ko, gzip 156,21 ko). `pnpm lint` : 174 fichiers, propre.
Bureau non touché (hors ce document) ; Rust inchangé. Reste : push sur
`main` avec l'accord de Tiago, puis redéploiement Pages par le workflow
manuel, puis test d'inscription + écriture avec un compte jetable.

### 12.8 Interface web phases 0 + 1 — coquille + rappels réels (2026-12-11)

Décision de Tiago (2026-12-11) : **la même interface que le bureau dans le
navigateur**, pas une UI mobile appauvrie. L'ancienne liste minimale du
compagnon est supprimée.

**Architecture.** `companion/` reste la coquille web (authentification,
`KeySetup`, `Unlock`, manifest, service worker) ; `src/` est l'UI unique
partagée, importée via l'alias Vite/tsconfig `@` → `../src` (pas de
package `packages/ui`). Au déverrouillage, la coquille appelle
`configureIpc(createWebIpc({ supabase, userId, dataKey }))`, active la
capacité web, puis monte l'`App` bureau. Verrouiller ou se déconnecter
démonte l'UI, retire l'IPC, éteint la capacité et vide le store bureau :
aucun rappel déchiffré ne survit au verrouillage. **La clé de données ne
vit que dans la closure de l'IPC web** (`companion/src/lib/web-ipc.ts`).
Les modules `@tauri-apps/*` importés par l'UI partagée sont aliasés vers
un stub navigateur (`companion/src/stubs/tauri.ts`) : tous leurs appels
sont gardés par `isTauriRuntime()`, aucun paquet Tauri n'est embarqué.
Dépendances companion ajoutées aux versions bureau exactes :
`react-router` 8.5.0, `zustand` 5.0.16, `zod` 4.6.7.

**Capacité web.** Un drapeau unique (`src/lib/capabilities.ts`,
`setWebShell`/`isWebShell`, défaut `false` = comportement bureau
strictement inchangé), consulté aux seuls endroits nécessaires : écran de
choix de vault contourné, sections Réglages incompatibles masquées
(vault, calendriers en ligne/flux ICS, synchronisation, notifications,
mises à jour), planificateur de notifications et vérification de mise à
jour désactivés, bouton « Nouvel événement » masqué.

**IPC web (39 commandes).** Rappels réels adossés à Supabase : lecture
avec déchiffrement des titres (clair hérité lu tel quel, illisible =
placeholder « Titre illisible » dont le chiffré d'origine est préservé si
l'utilisateur modifie un autre champ), écriture toujours chiffrée `e1.`
et conventions §12.7 à la création ; l'édition d'une ligne bureau
préserve `vault_id`, `list_id` et `sort_key`. Suppression douce,
reports de fin de journée appliqués (abandon = `deleted_at`,
restauration possible dans la session). Préconditions : le hash de
révision est dérivé de l'`updated_at` distant et chaque UPDATE est
conditionné à cette valeur exacte côté serveur ; 0 ligne touchée
(conflit, RLS) = erreur visible, jamais de perte silencieuse.
`createdAt` n'existe pas côté distant : première version vue dans la
session, sinon `updated_at` (comme le moteur bureau) ; l'objet renvoyé
par une écriture est identique à l'objet relu, comme l'exige le store.
Shims locaux en `localStorage` par utilisateur : config (défauts bureau
+ préférences par appareil, non synchronisées), état du jour et
journal de reports local (l'historique synchronisé arrive avec les
listes/notes), photo d'accueil sans Unsplash (repli embarqué), statut de
synchro = session présente, `syncNow` = relecture.

**Honnêteté UI.** Champs non synchronisés (§5.5 : notes, priorité,
liste) masqués dans l'éditeur web uniquement, avec mention explicite —
c'est le risque de perte silencieuse n°1, traité en premier ; le bureau
est inchangé. Définitions de listes : shim de la seule liste par défaut
« À faire », création/renommage/suppression refusés explicitement
(`E_UNSUPPORTED`, boutons masqués) plutôt que simulés ; les rappels
d'autres listes bureau restent visibles et leur `list_id` est préservé.
Agenda : état vide honnête (« pas encore synchronisé »), aucune donnée
simulée, écritures refusées explicitement. Bouton KeySetup renommé
« Activer le chiffrement » (la clé est automatique, l'utilisateur choisit
sa phrase de passe). Service worker : cache `…-v2`, coquille précachée
(index, manifest, icônes, `appearance-boot.js`) et assets hashés en
stale-while-revalidate après la première visite ; jamais de données
utilisateur en cache, Supabase jamais intercepté. Sourcemaps de
production coupées ; base `/Dayali/` et routeur hash inchangés.

**Vérification (2026-12-11, local, rien poussé ni écrit dans
Supabase).** Companion : 42 tests verts (dont 22 nouveaux sur l'IPC web
avec faux client Supabase : mapping, chiffrement à l'écriture,
préconditions/conflits, titre illisible préservé, reports, shims),
typecheck propre (UI bureau incluse), build Pages OK — JS 895,74 ko /
gzip 265,21 ko, CSS 114,41 ko / gzip 18,81 ko (le mock IPC bureau est
embarqué via `src/lib/ipc/index.ts` ; découpage en chunks à envisager).
Bureau : 377 tests verts, typecheck et build propres (JS 592,18 ko /
gzip 176,44 ko). Lint biome propre, 176 fichiers. Rust inchangé. Gel E2E
inchangé : le web n'écrit que du chiffré. Reste : push sur `main` avec
l'accord de Tiago, redéploiement Pages par le workflow manuel, test réel
avec son compte (vérifier notamment l'UPDATE conditionné à `updated_at`
contre PostgREST réel, que le faux client ne prouve pas).

### 12.9 Chiffrement E2E côté bureau (Rust) — réalisé le 2026-12-11, modèle de clés remplacé par §12.12

Le bureau chiffre et déchiffre dans le même format que la PWA. C'est
l'étape qui rend le gel levable (procédure ci-dessous).

**Crate `src-tauri/crates/dayali-crypto`** (workspace Cargo, testable sans
les bibliothèques système Tauri : `cargo test -p dayali-crypto`). Miroir de
`companion/src/lib/crypto.ts` : Argon2id (64 Mio, 3 itérations,
parallélisme 1, sortie 32 octets), AES-256-GCM avec AAD par usage
(`wrap:passphrase`, `wrap:recovery`, `reminder-title`, `agenda-title`),
format `e1.` + base64url sans padding de `iv(12) ‖ chiffré ‖ tag`,
normalisation NFKC de la phrase de passe, phrase de secours BIP39
française (12 mots, entropie brute de 16 octets en entrée Argon2).
**Vecteurs e2e-v1 reproduits à l'octet près** (test
`crates/dayali-crypto/tests/vectors.rs`, lit
`companion/test-vectors/e2e-v1.json` : KEK des deux enveloppes, phrase
BIP39, enregistrement de clés complet, titres rappel et agenda). Les
paramètres KDF lus depuis `user_keys` sont validés avec des bornes
anti-DoS avant toute dérivation. Crates (versions exactes épinglées) :
`argon2` 0.6.0 et `aes-gcm` 0.11.1 (RustCrypto), `base64` 0.23.1,
`unicode-normalization` 0.1.26, `bip39` 3.0.0 (wordlist française seule),
`getrandom` 0.4.4, `zeroize` 1.9.2, `serde` 1.

**Cycle de vie des clés au bureau** (Réglages → Synchronisation, après
liaison) : état lu dans `user_keys` — *non configuré* (premier appareil =
bureau : choix de la phrase de passe ≥ 10 caractères, génération clé +
phrase de secours affichée une fois avec confirmation, insertion de
l'enregistrement ; refus explicite si un enregistrement existe déjà),
*verrouillé* (déverrouillage par phrase de passe, ou par phrase de
secours avec nouvelle phrase de passe optionnelle qui ré-enveloppe
l'enveloppe phrase de passe), *déverrouillé* (verrouillage explicite
possible). Erreurs distinctes : mauvaise phrase (`E_UNAUTHORIZED`,
message dédié) ≠ erreur réseau (`E_NETWORK`).

**Stockage de la clé de données : mémoire seule par défaut, jamais
persistée** (ni disque, ni trousseau) sans l'opt-in explicite de §12.11.
Choix assumé : la session au trousseau donne déjà accès aux chiffrés ; y
mettre aussi la clé ferait qu'une compromission du trousseau = données
en clair, sans phrase de passe. Prix du défaut strict : phrase de passe
redemandée à chaque lancement, synchronisation manuelle tant que
verrouillé (cohérent avec la PWA). La clé mémoire est effacée à la
déliaison, à la reconnexion, au changement et à la fermeture du vault,
et ne vaut que pour le couple (vault, compte) déverrouillé ; §12.11
décrit l'exception opt-in par appareil et ses suppressions.

**Moteur de synchro** : `sync_once` exige la clé déverrouillée — il
n'existe pas de chemin d'échange en clair ; la commande `sync_now` refuse
avant tout appel réseau si verrouillé (« aucun envoi en clair »). Titres
chiffrés à l'envoi (y compris suppressions douces `cancelled`/`abandoned` ;
seule la ligne de suppression d'un fichier absent porte un titre vide),
déchiffrés à la réception. Clair hérité lu tel quel et re-chiffré au
prochain envoi modifié (migration douce). Titre illisible (mauvaise clé,
corruption) : placeholder « Titre illisible (clé de chiffrement
différente) », chiffré d'origine préservé si on modifie un autre champ,
remplacé si on renomme ; si un fichier local lisible existe, la ligne
distante illisible ne l'écrase pas (avertissement). Comparaison des
titres sémantique (clair local vs distant déchiffré) pour ne pas
ré-émettre ce qui vient d'être tiré. Correctif au passage : les lignes
PostgREST sont en snake_case — le mapping camelCase de la tranche 1,
jamais éprouvé contre le vrai backend à cause du gel, aurait échoué.
Agenda : la crypto prévoit l'AAD `agenda-title` (vecteurs), le moteur
agenda n'existe pas encore et n'a pas été inventé ici.

**Procédure de levée du gel (Tiago, dans l'ordre) :**

1. **Pousser et redéployer** : push de ce commit sur `main` (accord
   explicite), relancer le workflow Pages à la main, vérifier la PWA en
   ligne.
2. **Suite Rust complète sur le Mac** (la VM de Muse ne peut pas lier le
   binaire Tauri) : `cd src-tauri && cargo test --workspace` — les tests
   du moteur de synchro chiffré doivent passer, en plus des vecteurs.
3. **Test réel avec un compte jetable** (pas le vrai vault) : créer un
   compte de test, lier un vault de test au bureau, activer le
   chiffrement, noter la phrase de secours, créer des rappels,
   synchroniser ; vérifier dans Supabase (Table Editor) que les titres
   sont en `e1.…` et illisibles ; se connecter à la PWA avec le même
   compte, déverrouiller avec la même phrase de passe, vérifier que les
   titres s'affichent en clair ; modifier côté web, resynchroniser au
   bureau ; tester mauvaise phrase (erreur explicite), verrouillage
   (synchro refusée), phrase de secours (déverrouillage + nouvelle phrase
   de passe). Supprimer le compte et les données de test ensuite.
4. **Vérifications avant d'inviter qui que ce soit** : Site URL et
   Redirect URLs Supabase pointent sur la PWA (§11.2) ; Confirm email
   activé ; SMTP custom en place si invitations par email (l'expéditeur
   intégré est limité à l'équipe, 2/h) ; hCaptcha seulement avec le widget
   PWA correspondant ; advisors Supabase à 0 alerte ; tables `reminders`,
   `agenda_events`, `user_keys` sans données de test résiduelles.
5. **Lier le vrai vault** : Réglages → Synchronisation, lier, activer le
   chiffrement (ou déverrouiller si les clés existent déjà côté web),
   noter la phrase de secours sur papier, synchroniser, vérifier les
   titres `e1.…` dans Supabase et la lecture dans la PWA.
6. **Inviter** seulement après les étapes 1 à 5. Rappeler à chaque invité
   : phrase de passe + phrase de secours perdues = copie synchronisée
   illisible, personne ne peut la récupérer.

### 12.10 Tranche responsive mobile — navigation basse + dashboard téléphone (2026-12-11)

Choix de Tiago : rendre l'interface partagée vraiment utilisable au
téléphone, sans UI séparée. Principe : **breakpoints CSS d'abord** (ils
bénéficient aussi aux fenêtres bureau étroites), drapeau de capacité web
uniquement pour ce qui est web-only.

**Breakpoint téléphone : ≤ 48 rem (768 px)**, sous la tablette portrait,
aligné sur l'effondrement existant de la grille d'accueil. Au-dessus, rien
ne change : rail d'icônes 72 px jusqu'à 900 px, sidebar complète au-delà.

- **Navigation basse** (`AppShell`) : sous 48 rem, le rail devient une
  barre basse fixe, 6 entrées icône + libellé (Aujourd'hui, Dashboard,
  Agenda, Rappels, Fin de journée, Réglages), cibles ≥ 44 px, état actif
  accent + filet supérieur, `safe-area-inset-bottom` respectée, contenu
  dégagé d'autant. Libellé court « Aujourd'hui » + icône soleil en
  téléphone, « Démarrage de journée » + flèche au-dessus. Nom/changement
  de vault hors barre (Réglages sur bureau, sans objet sur le web).
  Aujourd'hui et Fin de journée restent des écrans plein cadre hors
  coquille, sans barre — rituels immersifs assumés.
- **Verrouiller / Se déconnecter** : la barre flottante de la coquille
  (§12.8) est supprimée. La coquille enregistre ses actions de session
  (`setWebShellActions`, `src/lib/capabilities.ts`) et l'écran Réglages
  les expose dans une section « Session », web uniquement.
- **Cibles tactiles** : un seul levier dans les jetons — sous 48 rem,
  `--control-h` passe à 2,75 rem (44 px) et `--control-h-sm` à 2,5 rem ;
  boutons, champs et navigation suivent. Corrections ciblées en plus :
  lignes de rappels et case à cocher, ⓘ, flèches et jours de l'agenda,
  commutateurs Réglages, lignes de widgets, liens de la coquille
  (auth/déverrouillage). Champs de saisie à 16 px en téléphone (en
  dessous, iOS zoome au focus).
- **Dashboard** : colonne unique déjà acquise à 56,25 rem ; en téléphone
  les cartes perdent leur hauteur minimale forcée (12 rem), les listes de
  widgets plafonnent à 16 rem avec défilement interne, paddings réduits.
- **Agenda** : gouttière horaire de la vue jour réduite (56 → 44 px,
  couche d'événements alignée), vue mois compacte (semaines ≥ 5,5 rem au
  lieu de 8), vue année en colonne unique, jours tactiles. La vue
  multi-jours garde sa gouttière de 56 px (fixée en style inline) et son
  défilement horizontal propre.
- **Playwright** : projet `webkit-mobile` 390×844 ajouté à la suite de
  captures (mêmes écrans, suffixe `-390x844`, contrôles axe inclus). Non
  exécuté dans la VM de développement (navigateurs absents) : à lancer
  sur le Mac (`pnpm screenshots`) pour produire les captures et valider
  l'accessibilité mobile en vrai navigateur.

### 12.11 « Rester déverrouillé sur cet appareil » — opt-in par appareil (2026-12-11), remplacé par §12.12

> Historique : la clé vit désormais toujours sur l'appareil (§12.12),
> l'opt-in n'existe plus.

Décision de Tiago (2026-12-11) : taper la phrase de passe à chaque
lancement est trop contraignant au quotidien. Il choisit une option
**par appareil, décochée par défaut**, plutôt que le strict actuel
partout ou la passkey biométrique (toujours possible en phase 3).
Sans cocher la case, le comportement strict historique est
**strictement inchangé** : clé en mémoire seule, phrase redemandée à
chaque chargement/lancement, rien de nouveau stocké.

**Case et avertissement.** « Rester déverrouillé sur cet appareil »,
décochée par défaut, sur l'écran de déverrouillage web (phrase de passe,
phrase de secours, nouvelle phrase après récupération), à la création
des clés web, et dans Réglages → Synchronisation au bureau
(configuration, déverrouillage, récupération). Avertissement toujours
visible, en mots simples : *toute personne ayant accès à cet appareil
déverrouillé pourra lire les données, sans phrase de passe* — à ne
cocher que sur un appareil personnel protégé.

**Mécanisme web (PWA).** La clé de données elle-même, convertie en
`CryptoKey` AES-256-GCM **non extractible**, stockée telle quelle dans
IndexedDB (structured clone, `companion/src/lib/device-key.ts`). Pas
d'enveloppe par clé d'appareil : elle vivrait dans la même IndexedDB,
accessible au même code de la même origine — indirection sans gain,
forme directe plus simple et plus honnête. Entrée indexée par `userId`
(un autre compte sur le même navigateur ne bénéficie jamais du
déverrouillage du premier), liée à l'empreinte SHA-256 des enveloppes
`user_keys` courantes et protégée par une valeur de contrôle chiffrée.
Au chargement : session valide + entrée valide = entrée directe sans
phrase de passe. **Verrouiller supprime l'entrée ; se déconnecter aussi**
(y compris déconnexion depuis un autre onglet). Changement de phrase
de passe ou récupération : l'entrée est réécrite avec la nouvelle
empreinte si la case est cochée, supprimée sinon. Phrase changée sur un
autre appareil, clés recréées, enregistrement disparu, entrée corrompue
ou altérée : empreinte/contrôle incohérents = entrée supprimée et
phrase redemandée, jamais de déverrouillage périmé silencieux. Un échec
de stockage IndexedDB est une erreur explicite (décocher et continuer
reste possible), jamais un faux « mémorisé ».

**Mécanisme bureau (Rust).** Clé de données dans le **trousseau système**,
même service que la session (`dayali-compagnon`) mais **entrée séparée**
liée au couple **vault + compte** ; jamais de clé sur disque hors
trousseau, jamais dans le vault ni `sync.json`. Charge utile : clé,
empreinte des enveloppes, valeur de contrôle chiffrée. Déverrouillage
automatique au lancement (au premier statut de synchronisation du vault
ouvert) si l'entrée existe **et** que la session de ce compte est
présente sur la machine — la clé seule, sans session du bon compte, ne
déverrouille rien. **Verrouiller supprime l'entrée ; délier aussi ;
reconnexion à un autre compte supprime l'entrée de l'ancien** (même
compte : l'opt-in survit) ; **changer ou fermer explicitement le vault
supprime l'entrée du vault quitté** (quitter l'app sans fermer le vault
conserve l'opt-in pour le prochain lancement ; rouvrir le même vault ne
supprime rien). Avant tout échange, l'empreinte des enveloppes courantes
est revérifiée : phrase changée ailleurs ou clés recréées = entrée
invalidée, mémoire effacée, refus explicite de synchroniser.

**Compromis de sécurité, noir sur blanc.**

- Ce qui reste protégé : **le serveur reste aveugle, le E2E est intact.**
  Supabase ne voit toujours que du `e1.…` et des enveloppes ; l'opérateur
  ne peut toujours pas lire les données ; la phrase de passe et la
  phrase de secours gardent exactement le même rôle pour tout nouvel
  appareil. Sur le web, la non-extractibilité empêche un script de la
  page d'**exfiltrer la clé brute** (`exportKey` refusé par le
  navigateur) pour l'utiliser ailleurs ou plus tard.
- Ce qui ne l'est plus, sur les seuls appareils où l'utilisateur a coché
  la case : **un appareil déverrouillé compromis donne accès aux données
  synchronisées sans phrase de passe.** Personne ayant l'appareil
  déverrouillé en main, session du navigateur ouverte, ou — sur le web —
  script malveillant exécuté dans la page (XSS, extension compromise) :
  la non-extractibilité n'empêche pas l'**usage** de la clé sur place
  pour déchiffrer, seulement son exfiltration. Au bureau, qui peut lire
  le trousseau de la session déverrouillée peut aussi lire la clé
  mémorisée : c'est exactement le risque que le mémoire-seule de §12.9
  refusait, désormais accepté **par appareil et en connaissance de
  cause**, révocable par Verrouiller/déconnexion/déliaison.
- La procédure de levée du gel §12.9 est **inchangée dans son principe**
  (test jetable, titres `e1.…` vérifiés, vrai vault ensuite) ; tester
  aussi, pendant le test jetable, cocher la case sur un appareil,
  recharger/relancer sans phrase, puis Verrouiller et vérifier que la
  phrase est redemandée. Vecteurs `e2e-v1` et format crypto inchangés
  (la valeur de contrôle locale utilise une AAD dédiée, jamais stockée
  côté serveur).

### 12.12 Suppression de la phrase de passe — appairage d'appareil (2026-12-11)

**Décision de Tiago (2026-12-11, ferme)** : « Appairage par QR code, plus
de phrase du tout » + « QR code + phrase de secours sur papier en filet ».
L'ancien modèle à phrase de passe (§12.2, §12.9, opt-in §12.11) est
**remplacé** ; il ne subsiste que comme chemin de transition pour les
comptes existants. La passkey biométrique, envisagée, n'est pas retenue
pour l'instant.

**Nouveau modèle.**

- **Premier appareil** : connexion au compte, clé de données créée
  automatiquement côté client, stockée **uniquement sur l'appareil**
  (web : IndexedDB, clé enveloppée par une clé d'appareil non
  extractible ; bureau : trousseau système lié vault + compte). Aucune
  enveloppe phrase de passe. Seule enveloppe serveur : la **phrase de
  secours** (12 mots BIP39 français, Argon2id, AAD `wrap:recovery`
  inchangée), affichée une fois avec case de confirmation, jamais
  demandée au quotidien. Enregistrement `user_keys` **version 2**
  (`wrapped_key_passphrase`/`passphrase_salt` à `null`).
- **Nouvel appareil** (connecté au compte, sans clé locale) : écran
  d'appairage — QR code + code court `XXXX-XXXX` de repli + empreinte de
  confirmation. Paire éphémère **ECDH P-256** générée localement
  (WebCrypto universel dans les navigateurs réels, Firefox/Safari
  compris ; X25519 y est encore partiel). Un appareil déjà déverrouillé
  approuve explicitement (écran de confirmation : appareil demandeur +
  empreinte à comparer), chiffre la clé de données pour la clé publique
  éphémère du demandeur et dépose le paquet sur le relais ; le nouvel
  appareil déchiffre et stocke localement. **Le serveur ne voit que du
  chiffré**, et le code court seul ne donne jamais la clé : sans
  approbation d'un appareil déverrouillé, rien n'est déposé.
- **Crypto d'appairage (format versionné `p1.`)** : secret partagé =
  coordonnée X ECDH ; HKDF-SHA256 (`salt` = sessionId, `info` =
  `dayali-companion:pairing:v1`) ; AES-256-GCM, IV aléatoire, AAD
  `dayali-companion:pairing-payload:v1:<sessionId>:<userId>` ; payload =
  `p1.` + base64url(iv ‖ chiffré ‖ tag), clair = clé de données. Code
  court : 8 caractères Crockford, seul son SHA-256 hex est stocké.
  Empreinte : 4 premiers octets de SHA-256(clé publique), `XXXX-XXXX`.
  Chaîne QR : `dayali-pair:v1:<sessionId>:<code8>:<pubkey>`. Vecteurs
  inter-langages `companion/test-vectors/pairing-v1.json` (générés par
  réimplémentation indépendante `node:crypto`), reproduits à l'octet
  près par la PWA et par Rust (`dayali_crypto::pairing`, crates
  RustCrypto épinglées `p256`/`hkdf`/`sha2`). L'approbateur génère sa
  propre paire éphémère pour sceller : la colonne `public_key` du relais
  porte la clé du demandeur en `pending`, puis celle de l'approbateur en
  `approved` (le demandeur en a besoin pour ouvrir).
- **Relais** : migration `supabase/migrations/0003_pairing.sql` —
  table `pairing_sessions` (TTL 5 min côté client, 10 min maximum en
  contrainte, usage unique `pending → approved → claimed`, payload
  chiffré seul, plafond de tentatives), RLS lignes propres identique à
  0001/0002, plus `drop not null` sur l'enveloppe phrase de `user_keys`
  (transition) et contrainte de cohérence (les deux colonnes nulles ou
  les deux présentes). **Appliquée le 2026-12-11 avec l'accord de
  Tiago** (enregistrée `20261211152959`, succès au premier essai) et
  vérifiée le même jour : matrice
  `supabase/verification/0003_pairing_verification.md` **32/32** (deux
  utilisateurs jetables, vrais JWT REST, isolation RLS, contraintes,
  `user_keys` v2, nettoyage complet prouvé, compte réel intact).
  Advisors sécurité : aucune alerte schéma/RLS ; seul un WARN
  préexistant `auth_leaked_password_protection` (réglage Auth du
  dashboard, indépendant du schéma, présent avant et après). Limite honnête : expiration, statut et
  tentatives sont des règles du protocole client, RLS ne les impose pas.
- **Approbation** : web = scan caméra (`BarcodeDetector` si disponible,
  sinon `jsqr` sur flux vidéo, sinon saisie du code ou collage de la
  chaîne QR) ; bureau = saisie du code ou collage de la chaîne QR (pas
  de scan webcam Tauri). Côté demande, le bureau génère aussi l'image
  QR de sa session d'appairage (décision de Tiago le 2026-12-11 :
  compte créé sur téléphone puis ajout du Mac, le téléphone scanne
  l'écran du bureau ; mêmes paramètres que le companion, code +
  empreinte + chaîne copiable conservés en repli). Dépendances QR
  épinglées exactes, validées par Tiago le 2026-12-11 : companion
  `qrcode` 1.5.4 (génération), `jsqr` 1.4.0 (scan de repli),
  `@types/qrcode` 1.5.5 (dev) ; bureau racine `qrcode` 1.5.4 +
  `@types/qrcode` 1.5.5 (dev) — chargées en chunks paresseux,
  seulement à l'appairage.
- **Récupération** : nouvel appareil sans approbateur → 12 mots →
  déballage de l'enveloppe secours → stockage local. Mauvaise phrase =
  erreur explicite. Après récupération, régénération d'une nouvelle
  phrase de secours proposée (nouvelle enveloppe, ancienne morte) ;
  conséquence assumée et affichée : l'empreinte des enveloppes change,
  les autres appareils doivent être réappairés ou récupérés avec la
  nouvelle phrase.
- **Transition des comptes existants** (dont celui de Tiago) : au
  prochain accès avec enveloppe phrase encore présente, écran explicatif
  + phrase de passe une dernière fois → clé stockée sur l'appareil →
  enveloppe phrase supprimée du serveur (`null` + version 2). Jamais de
  suppression silencieuse, jamais d'enfermement : si la suppression
  serveur échoue, l'appareil est déverrouillé quand même, avertissement
  clair, réessai proposé (bannière). Même transition au bureau.
- **Verrouillage redéfini honnêtement** : la clé vivant sur l'appareil,
  « Verrouiller » est un écran de confidentialité temporaire (mémoire
  effacée, UI démontée, redéverrouillage sans secret sur le même
  appareil). Action distincte « Retirer cet appareil » = suppression de
  la clé locale avec avertissement (retour par appairage ou phrase de
  secours). **Déconnexion web = suppression de la clé locale** :
  ordinateur partagé oblige, sinon mot de passe du compte + navigateur
  partagé rendraient les données lisibles, contraire au modèle. Bureau :
  synchro déverrouillée automatiquement si la clé trousseau est présente
  pour vault + compte ; états non connecté / non configuré /
  appairage requis / transition legacy / prêt ; déliaison, reconnexion
  autre compte, changement/fermeture de vault suppriment la clé (règles
  §12.11 conservées — fermer le vault vaut retrait pour ce vault).
- **Stockage web v2** : clé de données enveloppée par une clé d'appareil
  non extractible dans IndexedDB, afin de récupérer les octets bruts
  transitoirement pour approuver un appairage. Limite écrite noir sur
  blanc : un script dans la page peut déballer et exfiltrer la clé brute
  (même origine) — un appareil approbateur peut par construction
  exporter la clé ; l'enveloppe ne protège que contre la lecture passive
  du stockage. Le serveur reste aveugle.

**Compromis, noir sur blanc.**

- **Plus fort** : le mot de passe du compte seul ne donne plus jamais
  accès aux données — il faut un appareil déjà appairé qui approuve, ou
  la phrase de secours papier. Vol de mot de passe = données illisibles.
- **Le prix** : perte de tous les appareils appairés **et** de la phrase
  de secours = copie synchronisée illisible pour toujours, opérateur
  compris. Le vault bureau local reste lisible (fichiers en clair sur la
  machine) ; un utilisateur 100 % web joue tout ou rien — à dire aux
  invités avant l'inscription.
- Appareil déverrouillé compromis = données lisibles (comme §12.11,
  désormais par construction et non plus en opt-in).

**Procédure de levée du gel mise à jour** (remplace celle de §12.9) :

1. ~~Accord de Tiago, appliquer la migration 0003, matrice de
   vérification~~ **fait le 2026-12-11** (32/32, voir ci-dessus) ;
   pousser sur `main`, relancer le workflow Pages.
2. **Suite Rust complète sur le Mac** : `cd src-tauri && cargo test
   --workspace` (tests moteur/appairage/transition).
3. **Test réel compte + vault jetables** : premier appareil web (phrase
   de secours notée), appairer le bureau par code, synchroniser,
   vérifier titres `e1.…` illisibles dans Supabase, lecture PWA,
   modification web → resynchro bureau, appairage refusé/expiré,
   récupération par 12 mots sur un navigateur vierge, retrait
   d'appareil, transition d'un compte legacy de test. Nettoyer ensuite.
4. ~~Préférences synchronisées (§12.13) : appliquer la migration 0004,
   matrice de vérification~~ **fait le 2026-12-11** (25/25, voir
   §12.13).
5. Vérifications avant invitation (§12.9 étape 4 inchangée : Site URL,
   Confirm email, SMTP, hCaptcha seulement avec widget, advisors,
   tables sans résidus).
6. Lier le vrai vault, transition du compte de Tiago (phrase de passe
   une dernière fois), phrase de secours sur papier, synchroniser,
   vérifier `e1.…` + lecture PWA.
7. Inviter seulement après, avec l'avertissement : perte de tous les
   appareils + phrase de secours = copie synchronisée illisible.

**Vérification (2026-12-11, local, rien poussé ni écrit dans
Supabase).** Vecteurs appairage reproduits à l'octet près web + Rust ;
companion **105/105 tests** (premier appareil, appairage complet simulé
code + QR, expiré/réutilisé/substitution refusés, récupération,
transition succès + échec sans enfermement, retrait, déconnexion,
verrouillage), typecheck propre, build JS 952,77 ko / gzip 280,93 ko +
chunks paresseux qrcode 23,45/8,85 et jsQR 129,97/47,49 ; bureau front
**386/386**, typecheck + build 614,54 ko / gzip 182,04 ko ; biome propre
190 fichiers ; `cargo test -p dayali-crypto` **18/18** (vecteurs e2e-v1
inchangés + pairing), fmt/clippy workspace propres. Non prouvé ici :
suite Rust complète (libs Tauri absentes), migration 0003 contre le vrai
projet, scan caméra et IndexedDB/trousseau réels, interop appairage
bureau↔web de bout en bout.

### 12.13 Préférences synchronisées (2026-12-11)

**Décision de Tiago (2026-12-11)** : les préférences utilisateur suivent
le compte d'un appareil à l'autre (bureau ↔ PWA), chiffrées de bout en
bout comme le reste — le serveur ne voit aucun réglage en clair, et le
mot de passe du compte seul ne donne toujours accès à rien (§12.12).

**Table et format.** Migration
`supabase/migrations/0004_preferences.sql` — table `user_preferences`,
**une ligne par compte** (`user_id` clé primaire et FK vers `auth.users`,
`ON DELETE CASCADE`), un unique `encrypted_payload` au format `e1.`
(AES-256-GCM sous la clé de données, AAD
`dayali-companion:preferences:v1`), contrainte de format
`^e1\.[A-Za-z0-9_-]+$` et longueur ≤ 16 384 caractères (le JSON clair
fait ~600 octets en pratique, la borne est une marge anti-abus).
`created_at`/`updated_at` posés par le serveur, trigger
`dayali_touch_updated_at()` existant, RLS lignes propres identique à
0001–0003 (4 politiques `TO authenticated`, prédicat
`(select auth.uid()) = user_id`, UPDATE USING + WITH CHECK, aucune
SECURITY DEFINER ni vue). Vecteurs inter-langages
`companion/test-vectors/preferences-v1.json` (clé `000102…1f`, IV
`505152535455565758595a5b`, AAD ci-dessus), à reproduire à l'octet près
par la PWA et par Rust comme e2e-v1 et pairing-v1.

**Payload JSON versionné (`v: 1`), chiffré côté client.** Champs
retenus — préférences utilisateur scalaires uniquement :

- `dayStartHour`, `openDashboardOnLaunch`, `locale`, `weekStartsOn` ;
- `appearance` : `theme`, `accentColor`, `homeImageMode`,
  `homeImageQuery`, `homeImageDim`, `greetingVariants` ;
- `notifications` : `lateNightEnabled`, `lateNightAfterHour`,
  `dueRemindersEnabled`, `dayStartEnabled`, `dayStartHour`,
  `eventsEnabled`, `eventsMinutesBefore`, `remindersEnabled`,
  `remindersDigestHour` ;
- `endOfDay` : `enabled`, `proposeCarryOver` ;
- `quotes` : `mode`, `provider`, `refreshHour`, `includeCustom`.

**Exclus, avec raisons** (ne pas les rajouter sans redécider) :

- widgets/vues du dashboard et `rowHeight` : déjà partagés entre bureaux
  via le `config.json` du vault, références à des entités non
  synchronisées, payload lourd — **le dashboard n'est donc pas
  synchronisé** par ce mécanisme ;
- `versioning` et `limits` : politique du vault, pas préférence de
  compte ;
- section `sync` de `config.json` : décorative et propre à la machine ;
- `quotes.pinnedIds` : référence du contenu du vault, non synchronisé ;
- `homeImage.showCredit` : littéral `true` obligatoire, rien à régler ;
- état machine/local : dernier démarrage, chemin du vault, liaison,
  session ;
- permission de notification réelle : propre à l'appareil (accordée par
  l'OS/le navigateur) — seule l'**intention** (`notifications.*Enabled`)
  est synchronisée, chaque appareil demande sa permission localement.

**Conflits, amorçage, hors ligne.**

- **Dernier écrivain gagne** : un payload entier remplace l'autre,
  arbitré par `updated_at` **serveur** (jamais l'horloge du client),
  sans fusion champ à champ. Deux appareils modifiant des réglages
  différents quasi simultanément : la dernière écriture arrivée gagne
  en bloc — compromis assumé pour des réglages rarement touchés.
- **Amorçage** : si aucune ligne n'existe pour le compte, le premier
  appareil déverrouillé dépose ses préférences locales ; les autres
  appareils adoptent ensuite la ligne distante.
- **Hors ligne ou verrouillé** : les changements attendent dans une file
  locale « dirty » et partent au prochain déverrouillage/connexion ;
  jamais de clair, ni dans la file ni sur le réseau. Un payload distant
  illisible ou d'une version inconnue est refusé sans écraser les
  préférences locales.

**Limites honnêtes.**

- Migration 0004 **appliquée le 2026-12-11 avec l'accord de Tiago**
  (enregistrée `20261211160408`, succès au premier essai) et vérifiée
  le même jour : matrice
  `supabase/verification/0004_preferences_verification.md` **25/25**
  (deux utilisateurs jetables, vrais JWT REST, isolation RLS, upsert,
  contraintes format/longueur, nettoyage complet prouvé, compte réel
  intact). Advisors : aucune alerte nouvelle, seul le WARN
  préexistant `auth_leaked_password_protection`.
- Le dashboard (widgets, vues, `rowHeight`) n'est pas synchronisé : il
  continue de vivre dans le `config.json` du vault, partagé entre
  bureaux seulement.
- RLS et les contraintes bornent qui écrit et la forme du payload, pas
  son contenu : la validation du JSON déchiffré est une règle client.
