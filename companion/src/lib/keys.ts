import type { SupabaseClient } from "@supabase/supabase-js";
import type { KdfParams, KeyRecord } from "./crypto";

/** Ligne `user_keys` telle que stockée (snake_case, migration 0002). */
interface UserKeysRow {
  user_id: string;
  version: number;
  wrapped_key_passphrase: string;
  passphrase_salt: string;
  wrapped_key_recovery: string;
  recovery_salt: string;
  kdf_params: KdfParams;
  created_at: string;
  updated_at: string;
}

function rowToRecord(row: UserKeysRow): KeyRecord {
  if (row.version !== 1) {
    throw new Error(`Version d'enregistrement de clés non prise en charge : ${row.version}.`);
  }
  return {
    version: 1,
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

/** Crée l'enregistrement de clés (première configuration du chiffrement). */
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
        "Des clés existent déjà pour ce compte (configurées sur un autre appareil ?). " +
          "Déconnectez-vous puis reconnectez-vous pour les déverrouiller.",
      );
    }
    throw new Error(`Enregistrement des clés impossible : ${error.message}`);
  }
}

/** Met à jour l'enveloppe phrase de passe (après récupération ou changement). */
export async function updatePassphraseWrap(
  supabase: SupabaseClient,
  userId: string,
  record: KeyRecord,
): Promise<void> {
  const { data, error } = await supabase
    .from("user_keys")
    .update({
      wrapped_key_passphrase: record.wrappedKeyPassphrase,
      passphrase_salt: record.passphraseSalt,
    })
    .eq("user_id", userId)
    .select("user_id");
  if (error) throw new Error(`Mise à jour des clés impossible : ${error.message}`);
  if (!data || data.length === 0) {
    throw new Error("Mise à jour des clés impossible : ligne introuvable.");
  }
}
