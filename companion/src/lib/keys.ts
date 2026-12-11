import type { SupabaseClient } from "@supabase/supabase-js";
import type { KdfParams, KeyRecord } from "./crypto";

/**
 * Accès à la table `user_keys` (enveloppes de la clé de données).
 *
 * Modèle actuel (version 2) : seule l'enveloppe de la phrase de secours
 * vit côté serveur, les champs phrase de passe sont `null`. Les anciens
 * enregistrements (version 1) portent encore l'enveloppe phrase de passe :
 * la transition la supprime (`removePassphraseWrap`) après une dernière
 * saisie réussie. Chaque écriture vérifie qu'exactement une ligne a changé
 * — un UPDATE bloqué par RLS renvoie 0 ligne en silence, ce contrôle
 * transforme la perte silencieuse en erreur visible.
 */

/** Ligne `user_keys` telle que stockée (snake_case, migrations 0002/0003). */
interface UserKeysRow {
  user_id: string;
  version: number;
  wrapped_key_passphrase: string | null;
  passphrase_salt: string | null;
  wrapped_key_recovery: string;
  recovery_salt: string;
  kdf_params: KdfParams;
  created_at: string;
  updated_at: string;
}

function rowToRecord(row: UserKeysRow): KeyRecord {
  if (row.version !== 1 && row.version !== 2) {
    throw new Error(`Version d'enregistrement de clés non prise en charge : ${row.version}.`);
  }
  const hasPassphrase = row.wrapped_key_passphrase !== null || row.passphrase_salt !== null;
  if (row.version === 2 && hasPassphrase) {
    throw new Error(
      "Enregistrement de clés incohérent : version 2 avec une enveloppe phrase de passe.",
    );
  }
  if (row.version === 1 && (row.wrapped_key_passphrase === null || row.passphrase_salt === null)) {
    throw new Error(
      "Enregistrement de clés incohérent : version 1 sans enveloppe phrase de passe complète.",
    );
  }
  if (!row.wrapped_key_recovery || !row.recovery_salt) {
    throw new Error("Enregistrement de clés incohérent : enveloppe de secours absente.");
  }
  return {
    version: row.version,
    wrappedKeyPassphrase: row.wrapped_key_passphrase,
    passphraseSalt: row.passphrase_salt,
    wrappedKeyRecovery: row.wrapped_key_recovery,
    recoverySalt: row.recovery_salt,
    kdfParams: row.kdf_params,
  };
}

/** Récupère l'enregistrement de clés de l'utilisateur, ou null s'il n'existe pas encore. */
export async function fetchKeyRecord(
  supabase: SupabaseClient,
  userId: string,
): Promise<KeyRecord | null> {
  const { data, error } = await supabase
    .from("user_keys")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Lecture des clés impossible : ${error.message}`);
  return data ? rowToRecord(data as UserKeysRow) : null;
}

/**
 * Crée l'enregistrement de clés du premier appareil (version 2, enveloppe
 * de secours seule). Un doublon signifie qu'un autre appareil a déjà créé
 * les clés : ce n'est pas un premier appareil, il faut appairer.
 */
export async function insertKeyRecord(
  supabase: SupabaseClient,
  userId: string,
  record: KeyRecord,
): Promise<void> {
  const { error } = await supabase.from("user_keys").insert({
    user_id: userId,
    version: record.version,
    wrapped_key_passphrase: record.wrappedKeyPassphrase,
    passphrase_salt: record.passphraseSalt,
    wrapped_key_recovery: record.wrappedKeyRecovery,
    recovery_salt: record.recoverySalt,
    kdf_params: record.kdfParams,
  });
  if (error) {
    if (error.code === "23505") {
      throw new Error(
        "Des clés existent déjà pour ce compte (créées sur un autre appareil). " +
          "Reconnectez-vous : cet appareil devra être appairé depuis un appareil " +
          "déjà déverrouillé, ou récupéré avec la phrase de secours.",
      );
    }
    throw new Error(`Enregistrement des clés impossible : ${error.message}`);
  }
}

/**
 * Transition vers le nouveau modèle : supprime l'enveloppe phrase de passe
 * du serveur (champs à `null`, version 2), en une seule écriture vérifiée.
 * Rend l'enregistrement à jour, dont l'empreinte servira à lier la clé
 * d'appareil. En cas d'échec, l'appelant déverrouille quand même (la clé
 * est déjà récupérée et stockée localement) et proposera de réessayer :
 * jamais d'enfermement pour une suppression ratée.
 */
export async function removePassphraseWrap(
  supabase: SupabaseClient,
  userId: string,
  record: KeyRecord,
): Promise<KeyRecord> {
  const { data, error } = await supabase
    .from("user_keys")
    .update({
      wrapped_key_passphrase: null,
      passphrase_salt: null,
      version: 2,
    })
    .eq("user_id", userId)
    .select("user_id");
  if (error) {
    throw new Error(`Suppression de l'enveloppe phrase de passe impossible : ${error.message}`);
  }
  if (data?.length !== 1) {
    throw new Error("Suppression de l'enveloppe phrase de passe impossible : ligne introuvable.");
  }
  return { ...record, version: 2, wrappedKeyPassphrase: null, passphraseSalt: null };
}

/**
 * Met à jour l'enveloppe de secours (régénération de la phrase de secours
 * après récupération). Écriture vérifiée : exactement une ligne.
 */
export async function updateRecoveryWrap(
  supabase: SupabaseClient,
  userId: string,
  record: KeyRecord,
): Promise<void> {
  const { data, error } = await supabase
    .from("user_keys")
    .update({
      wrapped_key_recovery: record.wrappedKeyRecovery,
      recovery_salt: record.recoverySalt,
    })
    .eq("user_id", userId)
    .select("user_id");
  if (error) throw new Error(`Mise à jour de la phrase de secours impossible : ${error.message}`);
  if (data?.length !== 1) {
    throw new Error("Mise à jour de la phrase de secours impossible : ligne introuvable.");
  }
}
