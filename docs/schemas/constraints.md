# Contraintes clés et cas invalides obligatoires

Ce document liste les contraintes qui doivent être couvertes par un **test de non-régression par contrainte**, et pas seulement par une fixture valide. Chaque cas invalide vit dans `tests/contract/invalid/`, est exécuté par les trois couches (Ajv 2020-12, Zod généré, serde + raffinements Rust) et doit être rejeté avec le chemin JSON et le mot-clé attendus. Un cas valide correspondant est exigé pour éviter un schéma « toujours faux ».

Convention de nommage : `tests/contract/invalid/<schema>/<contrainte>.json`. Le manifeste `tests/contract/invalid/cases.json` associe chaque fichier à `schema`, `jsonPath`, `keyword` et `layer` (`schema` = Ajv/Zod structurel, `invariant` = Rust/TS). Voir `PLAN.md` §1.8 et §7.

## Structure et types

| # | Contrainte | Où | Cas invalide | Attendu |
|---|---|---|---|---|
| 1 | `additionalProperties: false` | tous les objets | `config/unknown-field.json` (clé `foo` à la racine) | rejet, chemin `/foo`, `additionalProperties` |
| 2 | `schemaVersion` const `1` | tous | `config/schema-version-2.json` (`schemaVersion: 2`) | rejet, `/schemaVersion`, `const` |
| 3 | `isOrigin` booléen | `file-link.machinePaths.*` | `file-link/is-origin-string.json` (`"isOrigin": "true"`) | rejet, `/machinePaths/<id>/isOrigin`, `type` |
| 4 | `provider` énuméré | `config.quotes.api` | `config/quotes-provider-unknown.json` (`provider: "zenquotes"`) | rejet, `/quotes/api/provider`, `enum` |
| 5 | mode/provider conditionnel | `config.quotes` | `config/quotes-bundled-with-wikiquote.json` (`mode: "bundled-only"`, `provider: "wikiquote"`) | rejet, `/quotes/api/provider`, `const` (via `if/then`) |
| 6 | `homeImage.unsplashQuery` conditionnel | `config.appearance.homeImage` | `config/home-image-unsplash-null.json` (`mode: "unsplash"`, `unsplashQuery: null`) | rejet, `/appearance/homeImage/unsplashQuery`, `type` |
| 7 | `retention` conditionnelle | `config.versioning.*.retention` | `config/retention-count-without-max.json` (`mode: "count"` sans `maxVersions`) | rejet, `/versioning/text/retention`, `required` |
| 8 | transfert complet cohérent | `machine.transfers[]` | `machine/complete-without-completed-at.json` (`state: "complete"`, `completedAt: null`) | rejet, `/transfers/0/completedAt`, `type` |
| 9 | transfert abandonné motivé | `machine.transfers[]` | `machine/abandoned-without-error.json` | rejet, `/transfers/0/error`, `required`/`minLength` |
| 10 | `branches[].note` requis-nullable | `file-link.branches[]` | `file-link/branch-without-note.json` (clé `note` absente) | rejet, `/branches/0`, `required` |
| 11 | clé `machinePaths` = UUID | `file-link.machinePaths` | `file-link/machine-path-key-not-uuid.json` (`"machine-1": {...}`) | rejet, `/machinePaths`, `propertyNames`/`pattern` |
| 12 | candidat vault = chemin relatif | `file-link.conflict.candidates[]` | `file-link/candidate-vault-absolute.json` (`side: "vault"`, `path: "/Users/..."`) | rejet, `/conflict/candidates/0/path`, `oneOf` |
| 13 | candidat mirror = chemin absolu | `file-link.conflict.candidates[]` | `file-link/candidate-mirror-relative.json` (`side: "mirror"`, `path: "budget.xlsx"`) | rejet, `/conflict/candidates/0/path`, `oneOf` |
| 14 | `candidates` ≥ 2 | `file-link.conflict` | `file-link/conflict-one-candidate.json` | rejet, `/conflict/candidates`, `minItems` |
| 15 | `calendar-event.allDay` cohérent | `calendar-event` | `calendar-event/all-day-with-time.json` (`allDay: true` + `start.dateTime`) | rejet, `/start`, `oneOf`/`then` |
| 16 | `calendar-event.uid` = `<uuid>@dayali.local` | `calendar-event` | `calendar-event/uid-free-format.json` (`uid: "abc@example.org"`) | rejet, `/uid`, `pattern` |
| 17 | rappel horaire complet | `reminder` | `reminder/due-time-without-zone.json` (`dueTime` sans `dueTimeZone`) | rejet, `/dueTimeZone`, `required` |
| 18 | `mode: custom-only` sans API | `config.quotes` | `config/quotes-custom-with-wikiquote.json` | rejet, `/quotes/api/provider`, `const` |

## Chemins, identifiants, fuseaux

| # | Contrainte | Où | Cas invalide | Attendu |
|---|---|---|---|---|
| 19 | chemin relatif sans absolu | `common.relativePath` (utilisé partout) | `common/relative-path-absolute.json` (`/Users/alice/x`) | rejet, `pattern` |
| 20 | chemin relatif sans `..` | `common.relativePath` | `common/relative-path-dotdot.json` (`a/../b`) | rejet, `pattern` |
| 21 | chemin relatif sans `\` | `common.relativePath` | `common/relative-path-backslash.json` (`a\\b`) | rejet, `pattern` |
| 22 | `projectId` sans `--` interne | `common.projectId` | `common/project-id-double-dash.json` (`refonte--site--3fa9c2d1`) | rejet, `pattern` |
| 23 | `projectId` sans `-` final | `common.projectId` | `common/project-id-trailing-dash.json` (`refonte---3fa9c2d1`) | rejet, `pattern` |
| 24 | `projectId` ≤ 58 caractères | `common.projectId` | `common/project-id-too-long.json` (slug 49 caractères) | rejet, `maxLength` |
| 25 | fuseau IANA canonique | `common.timeZone` | `common/time-zone-cet.json` (`CET`) | rejet, `pattern` |
| 26 | fuseau sans décalage | `common.timeZone` | `common/time-zone-offset.json` (`GMT+1`) | rejet, `pattern` |
| 27 | `lastVaultPath` absolu non vide | `machine-local` | `machine-local/last-vault-empty.json` (`""`) | rejet, `minLength` |
| 28 | `recentVaults` ≤ 10 | `machine-local` | `machine-local/recent-11.json` | rejet, `/recentVaults`, `maxItems` |
| 29 | `recentVaults` dédupliqué | `machine-local` | `machine-local/recent-duplicate.json` | rejet, `/recentVaults`, `uniqueItems` |
| 30 | `lastVaultPath` en tête des récents | invariant Rust | `machine-local/last-vault-not-first.json` | rejet `E_SCHEMA_INVALID` avec `/recentVaults/0` (non exprimable en JSON Schema) |

## Invariants non exprimables (Rust autorité, TS défense)

| # | Contrainte | Cas invalide | Attendu |
|---|---|---|---|
| 31 | `dashboard.widgets[].layout.x + w <= 12` | `config/widget-overflow.json` (`x: 8`, `w: 8`) | rejet, `/dashboard/widgets/0/layout`, `invariant` |
| 32 | `widgets[].viewId` existe dans `views[]` | `config/widget-view-orphan.json` | rejet, `/dashboard/widgets/0/viewId`, `invariant` |
| 33 | `file-link.projectId` == dossier parent | `file-link/project-id-mismatch.json` | rejet, `/projectId`, `invariant` |
| 34 | `machine.transfers[].machineId` == machineId du fichier | `machine/transfer-other-machine.json` | rejet, `/transfers/0/machineId`, `invariant` |
| 35 | `calendar-event.id` == stem du fichier / de l'UID | `calendar-event/id-stem-mismatch.json` | rejet, `/id`, `invariant` |
| 36 | `journal.date` == date du nom de fichier | `journal/date-mismatch.json` | rejet, `/date`, `invariant` |
| 37 | `machineId8` = 8 **derniers** caractères | `journal/machine-suffix-mismatch.json` | rejet, nom de fichier, `invariant` |

## Notes

- Ajv ne peut pas vérifier `x + w <= 12` ni les références croisées : ces cas sont exécutés par le test de parité Rust/TS, mais le **même fichier** sert de fixture aux trois couches pour éviter deux jeux de tests divergents.
- Les motifs JSON Schema sont écrits en ECMA-262 **sans lookaround** pour rester compatibles avec les générateurs et les validateurs Rust ; les règles plus riches (appartenance à la base IANA, `projectId` réparé) sont des raffinements explicites.
- `absolutePath` exige un préfixe absolu (`/`, `X:\`/`X:/`, UNC `\\serveur\`) : un chemin relatif, `~/...` ou une URL est rejeté (couvre `lastVaultPath`, `recentVaults[]`, `machinePaths[].path` et `path` d'un candidat mirror). Ce n'est pas un simple `minLength`.
- Un cas invalide doit échouer **pour la bonne raison** : le manifeste vérifie le chemin JSON et le mot-clé, pas seulement le rejet global.
