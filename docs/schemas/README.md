# Schémas du vault Dayali

Contrat **persisté** du vault : JSON Schema **draft 2020-12**. Les agents `frontend` et `vault-sync` ne doivent pas inventer de champs : tout ajout passe par un schéma + un exemple + une note dans `docs/PLAN.md`.

## Fichiers

| Schéma | Fichier du vault | Exemple(s) |
|---|---|---|
| `common.schema.json` | — (définitions partagées) | — |
| `machine-local.schema.json` | — (**hors vault** : `machine.json` du dossier de configuration) | `examples/machine-local.json` |
| `config.schema.json` | `.dayali/config.json` | `examples/config.json` |
| `machine.schema.json` | `.dayali/machines/<machineId>.json` | `examples/machine.json` |
| `file-link.schema.json` | `projects/<projectId>/links/<fileId>.json` | `examples/file-link.json`, `examples/file-link.conflict.json` |
| `version-manifest.schema.json` | `.dayali/versions/<fileId>/<versionId>.manifest.json` | `examples/version-manifest.json` |
| `reminder.schema.json` | `reminders/<reminderId>.json` | `examples/reminder.json` |
| `reminder-list.schema.json` | `reminders/lists/<listId>.json` | `examples/reminder-list.json` |
| `project-index.schema.json` | front-matter de `projects/<projectId>/index.md` | `examples/project-index.frontmatter.json`, `examples/project-index.md` |
| `journal.schema.json` | front-matter de `journal/<YYYY-MM-DD>--<machineId8>.md` | `examples/journal.frontmatter.json`, `examples/journal-2026-10-26--2e3f4a5b.md` |
| `quotes.schema.json` | `quotes/custom.json` | `examples/quotes.json` |
| `calendar-event.schema.json` | modèle interne / IPC (persisté en `.ics`) | `examples/calendar-event.json`, `examples/calendar-event.ics` |
| `sync.schema.json` | `.dayali/sync.json` (liaison DayaliCompagnon, liée au vault) | `examples/sync.json` |

Les fichiers `.frontmatter.json` sont la version JSON du front-matter YAML des fichiers `.md` correspondants (les deux valident le même schéma).

`machine-local.schema.json` ne décrit **aucun fichier du vault** : il décrit `machine.json` dans le dossier de configuration de l'application (`PLAN.md` §4.10), qui porte le `machineId` autoritaire, `lastVaultPath` et `recentVaults[]`. Il n'est jamais synchronisé et ne doit pas être confondu avec `.dayali/machines/<machineId>.json`.

`calendar-event.schema.json` ne décrit que les **événements locaux persistés** (`calendar/<eventId>.ics`, `id` UUID, `uid @dayali.local`). Une occurrence de flux externe est un `FeedOccurrence` **non persisté** (`PLAN.md` §4.7, §5.10) : elle n'est jamais validée par ce schéma.

## Conventions

- Clés et valeurs d'énumération en **anglais**, `camelCase` ; libellés français uniquement dans l'UI (voir `PLAN.md` §2.1).
- `schemaVersion` entier, actuellement `1`. Une version inconnue doit produire une erreur explicite, jamais une réécriture.
- Identifiants UUID en minuscules, UUIDv7 recommandé. `projectId` = `<slug>--<8 hex>`, **immuable** ; le slug ne contient jamais `--`, ni `-` initial/final, et il est tronqué à 48 caractères sur une frontière de mot. Le nom affiché est `name`, seul champ modifiable au renommage.
- Horodatages UTC RFC 3339 avec `Z`. Dates civiles `YYYY-MM-DD`, heures `HH:mm`, fuseaux **IANA canoniques** (`Europe/Paris`, `America/New_York`, `UTC`) ; `CET`/`GMT+1` sont refusés par le motif, et l'appartenance à la base IANA est vérifiée en Rust (`chrono-tz`).
- Hash SHA-256 hex minuscule.
- Chemins du vault relatifs, POSIX, NFC, sans `..` ni `\`.
- Chemins **absolus** uniquement dans les données strictement locales : `machine-local.lastVaultPath`, `machine-local.recentVaults[]`, `machinePaths[].path`, `sourcePath`, `vaultPath` du fichier machine, `localState.homeImageFolder`.
- `additionalProperties: false` partout : un champ inconnu est une erreur, pas un champ ignoré.
- Les `$id` (`https://schemas.dayali.app/...`) sont des **identifiants logiques**, pas des URLs à télécharger : aucun schéma n'est servi en HTTP. Si le domaine n'est pas acquis (SPEC §7), on basculera sur des URN (`urn:dayali:schema:...`) sans impact sur les fichiers du vault.

## Invariants non exprimables en JSON Schema

À vérifier en Rust (autorité) et en Zod (défense en profondeur) :

1. `dashboard.widgets[].layout.x + w <= 12`.
2. `widgets[].viewId` référence une entrée existante de `views[]`.
3. `projects/<projectId>/index.md` : `id` == nom du dossier et ne change jamais ; `name` peut changer librement.
4. `file-link.projectId` == dossier parent du lien ; `vaultPath` sous `projects/<projectId>/files/`.
5. `machine.transfers[].machineId` == `machineId` du fichier.
6. `calendar-event.id` == stem de `UID` == nom du fichier `.ics`.
7. `version-manifest.fileId` == dossier parent ; `storedPath` == `.dayali/versions/<fileId>/<versionId><ext>`.
8. `reminder.listId` référence une liste existante.
9. `journal.date` == date du nom de fichier ; le suffixe `machineId8` == 8 **derniers** caractères du `machineId` (partie aléatoire d'un UUIDv7 ; les 8 premiers encodent l'horodatage et collisionneraient entre machines).
10. `file-link.machinePaths` : plusieurs entrées peuvent avoir `isOrigin: true` ; un original n'est un miroir valide que si le fichier est présent, lisible, non placeholder et vérifié par hash. La baseline est **unique** (`link.hash`) ; `lastSyncedHash` n'est qu'une observation par machine (modifié vs en retard). `conflict.candidates` contient la copie du vault + **une entrée par hash distinct différent de `link.hash`** (dédupliqué par contenu, pas par machine).
11. `journal` : le fichier de la machine courante est seul éditable ; l'UI affiche une seule vue fusionnée.
12. `machine-local` : si `lastVaultPath != null`, il est égal à `recentVaults[0]` ; `recentVaults` est dédupliqué, au plus 10, plus récent d'abord ; un seul vault actif à la fois. Ces invariants sont vérifiés en Rust, pas exprimables en JSON Schema.
13. `FeedOccurrence` (occurrence de flux) n'est **jamais** validée par `calendar-event.schema.json` et n'est jamais persistée ; `calendar_save`/`calendar_delete` la refusent (`E_UNSUPPORTED`).

## Source de vérité et génération

- `docs/schemas/*.schema.json` est la **seule source canonique**.
- **Périmètre de l'étape (a)** : seuls `common`, `machine-local`, `config`, `machine` sont générés et commités. Les autres schémas restent provisoires : ni générés, ni commités avant leur étape (c/d/e). L'anti-dérive de (a) ne porte que sur ces quatre schémas ; la couverture complète et la parité Zod ↔ serde sont des critères de (b) (`PLAN.md` §1.8, §7.1).
- `scripts/bundle-schemas.mjs` résout les `$ref` inter-fichiers (bundling) vers `.cache/schemas/bundled/` (ignoré par git) **avant** toute génération. Sans bundling, `json-schema-to-zod` et `typify` ne résolvent pas les `$id` `https://schemas.dayali.app/...`.
- `scripts/generate-contracts.mjs` génère `src/lib/schemas/generated/` (Zod) et `src-tauri/src/models/generated.rs` (Rust/typify) depuis les schémas **bundlés**. Ces fichiers sont commités ; la CI les régénère et échoue si `git diff --exit-code` détecte une dérive.
- Ne jamais éditer un fichier généré à la main, ni maintenir un schéma Zod/Rust en double. Les contraintes que les générateurs n'expriment pas (`if/then`, `propertyNames`, `additionalProperties: false`, motifs) sont couvertes par des raffinements explicites listés dans `constraints.md`.

### Mapping `$id` → chemin local

| `$id` | Chemin local |
|---|---|
| `https://schemas.dayali.app/<nom>.schema.json` | `docs/schemas/<nom>.schema.json` |

Règles : préfixe unique, `<nom>` sans `/`, `\` ni `..`, fichier existant ; tout autre `$id`/`$ref` absolu est une erreur bloquante (aucun réseau). Les `$ref` internes `#/$defs/...` sont conservés.

### Contraintes à risque

Voir `constraints.md` pour la liste exhaustive et les cas invalides obligatoires. Résumé :

| Construction | Risque | Parade |
|---|---|---|
| `if/then` | non appliqué par certains générateurs | généré structurel + Ajv + raffinements explicites |
| `propertyNames` | clé non validée | validation UUID en Rust + `superRefine` Zod |
| `additionalProperties: false` | serde ignore l'inconnu, Zod peut laisser passer | `deny_unknown_fields` + `.strict()` |
| `$ref` inter-fichiers | `$id` non résolus | bundling obligatoire, échec CI si un `$ref` absolu subsiste |
| `pattern` | ECMA-262 ≠ crate `regex` | motifs sans lookaround ; validateurs Rust explicites |
| `oneOf` nullable | branche ambiguë | cas valides et invalides par branche |

## Validation

- **Exemples valides** : `docs/examples/*.json` + markdown à front-matter + ICS = **15 fichiers** (12 JSON, 2 markdown, 1 ICS), dont `machine-local.json` ; `docs/examples/day-cases.json` est une fixture séparée, pas un document du vault.
- **Cas invalides par contrainte** : `tests/contract/invalid/` (voir `constraints.md`), un fichier par contrainte clé, exécuté par Ajv, le Zod généré et Rust. Un test de non-régression par contrainte ne se remplace pas par une simple fixture valide.
- **Fixture de test** : `docs/examples/day-cases.json` (jour logique TS/Rust). Ce n'est pas un document du vault ; il est vérifié par calcul indépendant, pas par un schéma.
- En CI : `pnpm validate:schemas` (Ajv 2020-12 + `ajv-formats` en `devDependencies`) et `pnpm test:contract`.
- Les 12 schémas, 15 exemples (JSON + front-matters YAML + ICS) et 11 cas `day-cases.json` ont été re-validés le 28/10/2026 dans un environnement temporaire hors projet (Ajv 8.20 + `ajv-formats` 3, `yaml` 2, `ical.js` 2 ; aucune dépendance ajoutée au dépôt) ; les cas invalides clés de `constraints.md` ont aussi été vérifiés. Détail dans le rapport de mise à jour.

Note CI : garder `strictRequired` désactivé (défaut d'Ajv 8). Plusieurs `if/then` déclarent `required: [x]` pour une propriété définie dans le schéma parent : c'est valide en 2020-12 et accepté par les validateurs, mais `strictRequired: true` le signale comme une erreur de style.

## Évolution

1. Incrémenter `schemaVersion` pour tout changement incompatible.
2. Ajouter/mettre à jour le schéma **et** un exemple valide.
3. Mettre à jour `docs/PLAN.md` (§4 et §10) et `PROGRESS.md`.
4. Ne jamais rendre un champ obligatoire sans migration des vaults existants.
