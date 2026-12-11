/**
 * Conventions d'écriture web des rappels synchronisés
 * (docs/DAYALI-COMPAGNON.md §12.7), partagées par l'IPC web
 * (`web-ipc.ts`) qui a remplacé l'ancienne UI minimale du compagnon :
 *
 * - `vault_id` : un utilisateur web-only n'a pas de vault bureau. On dérive
 *   un identifiant de « vault web » déterministe, UUIDv5(espace de noms
 *   ci-dessous, user_id) : stable sur tous les appareils sans rien stocker,
 *   distinct de tout vrai vaultId bureau (UUIDv7 aléatoire). Le moteur
 *   bureau ne filtre pas par vault_id au pull (il tire toutes les lignes de
 *   l'utilisateur) : un rappel créé sur le web entre donc dans le vault lié,
 *   et le bureau réécrira son propre vault_id au prochain push modifié.
 * - `list_id` : la liste par défaut « À faire », dont l'identifiant est une
 *   constante stable partagée avec le bureau (DEFAULT_LIST_ID dans
 *   src-tauri/src/services/reminders.rs). Le bureau la crée paresseusement :
 *   le rappel web y atterrit sans repli ni avertissement.
 * - `sort_key` : NULL à la création web, comme les rappels créés au bureau
 *   (le tri effectif bureau retombe alors sur l'échéance, puis la date de
 *   création). Une ligne bureau éditée sur le web conserve son sort_key.
 * - Titre toujours chiffré à l'écriture (format e1.), borne métier de 200
 *   caractères en clair appliquée avant chiffrement (la migration 0002 a
 *   supprimé la contrainte SQL). Renommer une ligne héritée en clair la
 *   fait passer en chiffré.
 * - Suppression douce (`deleted_at`), jamais de DELETE physique, comme le
 *   moteur bureau.
 */

/** Liste par défaut « À faire » — même constante que le bureau (voir ci-dessus). */
export const DEFAULT_LIST_ID = "0199a1b2-7ff0-7a01-8a01-000000000001";

/** Espace de noms UUIDv5 du vault web (fixe, public, ne jamais changer). */
const WEB_VAULT_NAMESPACE = "99922975-4742-48f4-8945-fbdafbd86598";

/** Borne métier du titre en clair (même borne que le vault bureau). */
export const TITLE_MAX_LENGTH = 200;

function uuidToBytes(uuid: string): Uint8Array<ArrayBuffer> {
  const hex = uuid.replaceAll("-", "");
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Identifiant du « vault web » de l'utilisateur : UUIDv5 (RFC 4122, SHA-1)
 * de son user_id dans l'espace de noms DayaliCompagnon. Déterministe :
 * même résultat sur chaque appareil, rien à stocker ni synchroniser.
 */
export async function webVaultId(userId: string): Promise<string> {
  const namespace = uuidToBytes(WEB_VAULT_NAMESPACE);
  const name = new TextEncoder().encode(userId);
  const input = new Uint8Array(namespace.length + name.length);
  input.set(namespace, 0);
  input.set(name, namespace.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
  const bytes = hash.slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50; // version 5
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // variante RFC 4122
  return bytesToUuid(bytes);
}

/** Valide et normalise un titre saisi : trim, 1 à 200 caractères (points de code). */
export function validateTitle(raw: string): string {
  const title = raw.trim();
  if (title.length === 0) throw new Error("Le titre ne peut pas être vide.");
  if ([...title].length > TITLE_MAX_LENGTH) {
    throw new Error(`Titre trop long : ${TITLE_MAX_LENGTH} caractères maximum.`);
  }
  return title;
}
