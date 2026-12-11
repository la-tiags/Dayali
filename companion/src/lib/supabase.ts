import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Client Supabase de la PWA. La clé publishable (anon) est publique par
 * conception : elle identifie le projet, RLS protège les données, et le
 * contenu synchronisé est chiffré de bout en bout (voir lib/crypto.ts).
 * La clé `service_role` ne doit jamais apparaître ici.
 */
const url = import.meta.env.VITE_SUPABASE_URL;
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

export const isSupabaseConfigured = Boolean(url && publishableKey);

/** URL du projet (affichage du statut de synchro dans l'UI partagée). */
export const supabaseUrl: string | undefined = url;

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(url as string, publishableKey as string, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

/** Messages d'erreur Supabase Auth traduits pour l'interface. */
export function authErrorMessage(error: { message: string }): string {
  const message = error.message.toLowerCase();
  if (message.includes("invalid login credentials")) {
    return "Email ou mot de passe incorrect.";
  }
  if (message.includes("user already registered")) {
    return "Un compte existe déjà avec cet email. Connectez-vous.";
  }
  if (message.includes("password should be at least")) {
    return "Mot de passe trop court : 6 caractères minimum.";
  }
  if (message.includes("email rate limit") || message.includes("over_email_send_rate_limit")) {
    return "Trop d'emails envoyés récemment. Réessayez dans quelques minutes.";
  }
  if (message.includes("email not confirmed")) {
    return "Email pas encore confirmé : cliquez sur le lien reçu par email, puis connectez-vous.";
  }
  if (message.includes("failed to fetch") || message.includes("network")) {
    return "Connexion au serveur impossible. Vérifiez votre connexion internet.";
  }
  return error.message;
}
