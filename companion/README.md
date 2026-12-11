# DayaliCompagnon — PWA

Compagnon web/mobile de Dayali : rappels synchronisés via Supabase,
**chiffrés de bout en bout dès l'inscription**. Conception complète :
[`docs/DAYALI-COMPAGNON.md`](../docs/DAYALI-COMPAGNON.md) (section E2E).

> **Gel en cours (décision Tiago, 2026-12-11)** : aucun vrai vault lié,
> aucun utilisateur invité tant que le bureau ne chiffre pas lui aussi.
> Tests avec des utilisateurs jetables uniquement.

## Développement

Depuis la racine du dépôt (workspace pnpm) :

```bash
pnpm install
cp companion/.env.example companion/.env   # clé publishable publique par conception
pnpm --filter dayali-companion dev         # http://localhost:5173
pnpm --filter dayali-companion test        # tests unitaires crypto
pnpm --filter dayali-companion build       # build de production (dist/)
```

La chaîne bureau reste `pnpm verify` à la racine (elle lint aussi
`companion/src` via Biome) ; `pnpm verify:companion` enchaîne tests,
typecheck et build de la PWA.

## Ce que fait cette tranche (phase 2, tranche 1)

- Scaffold PWA installable (manifest + service worker, cache app shell,
  aucune donnée utilisateur en cache).
- Inscription / connexion email + mot de passe (Supabase Auth).
- Configuration du chiffrement à l'inscription : clé de données par
  utilisateur générée côté client, phrase de passe (Argon2id), phrase de
  secours 12 mots affichée une seule fois, enveloppes dans `user_keys`.
- Déverrouillage par phrase de passe ou phrase de secours (clé en mémoire
  seulement, pas d'IndexedDB dans cette tranche).
- Lecture des rappels, titres déchiffrés côté client, tri local.
  Pas d'écriture PWA pour l'instant.

## Déploiement GitHub Pages (à activer par Tiago)

1. GitHub → dépôt Dayali → **Settings → Pages → Source : GitHub Actions**.
2. **Actions → DayaliCompagnon (GitHub Pages) → Run workflow**
   (déclenchement manuel uniquement, rien ne part tout seul).
3. L'app est servie sous `https://la-tiags.github.io/Dayali/`
   (base path `/Dayali/` géré par le workflow).
4. Dans Supabase (Authentication → URL Configuration) : déclarer cette URL
   comme Site URL + redirection, sinon les emails de confirmation pointent
   au mauvais endroit.

L'URL et la clé publishable du build viennent des variables de dépôt
`VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` si définies, sinon des
valeurs par défaut du workflow (clé publishable publique par conception —
jamais la clé `service_role`).
