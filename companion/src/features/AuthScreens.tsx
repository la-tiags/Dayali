import type { SupabaseClient } from "@supabase/supabase-js";
import { type FormEvent, useState } from "react";
import { authErrorMessage } from "../lib/supabase";

interface AuthScreensProps {
  supabase: SupabaseClient;
}

/**
 * Inscription et connexion email + mot de passe (magic link et Google hors
 * périmètre de cette tranche). Le mot de passe du compte ne déchiffre rien :
 * dès qu'une session existe, la coquille résout l'appareil — création
 * automatique des clés au premier appareil, entrée directe si la clé est
 * déjà ici, appairage sinon. Cela couvre aussi la confirmation d'email :
 * pas de session à l'inscription, clés créées à la première connexion.
 */
export function AuthScreens({ supabase }: AuthScreensProps) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setInfo(null);

    if (mode === "signup" && password !== confirmPassword) {
      setError("Les deux mots de passe ne correspondent pas.");
      return;
    }

    setBusy(true);
    try {
      if (mode === "signup") {
        const { data, error: signUpError } = await supabase.auth.signUp({ email, password });
        if (signUpError) {
          setError(authErrorMessage(signUpError));
          return;
        }
        if (!data.session) {
          // Confirmation d'email activée : pas de session tant que le lien
          // reçu par email n'est pas cliqué.
          setInfo(
            "Compte créé. Cliquez sur le lien de confirmation reçu par email, " +
              "puis connectez-vous : votre clé de chiffrement sera créée sur cet appareil.",
          );
          setMode("signin");
        }
        // Avec session : App bascule seul vers la configuration des clés.
      } else {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (signInError) setError(authErrorMessage(signInError));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="auth-title">
      <h2 id="auth-title">{mode === "signup" ? "Créer un compte" : "Se connecter"}</h2>
      <p>
        {mode === "signup"
          ? "Votre compte DayaliCompagnon. Vos données seront chiffrées de bout en bout : même l'opérateur du service ne pourra pas les lire."
          : "Retrouvez vos rappels Dayali, chiffrés de bout en bout."}
      </p>

      {error && (
        <div className="form-error" role="alert">
          {error}
        </div>
      )}
      {info && <div className="form-info">{info}</div>}

      <form onSubmit={handleSubmit}>
        <label className="field">
          <span className="field-label">Email</span>
          <input
            className="input"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">Mot de passe du compte</span>
          <input
            className="input"
            type="password"
            autoComplete={mode === "signup" ? "new-password" : "current-password"}
            required
            minLength={6}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {mode === "signup" && (
            <span className="field-hint">
              Il sert à vous connecter, pas à déchiffrer : votre clé de chiffrement sera créée
              automatiquement sur cet appareil, sans phrase de passe.
            </span>
          )}
        </label>
        {mode === "signup" && (
          <label className="field">
            <span className="field-label">Confirmer le mot de passe</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              required
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
            />
          </label>
        )}
        <button className="button button-primary" type="submit" disabled={busy}>
          {busy ? "Un instant…" : mode === "signup" ? "Créer mon compte" : "Se connecter"}
        </button>
      </form>

      <p className="switch-line">
        {mode === "signup" ? (
          <>
            Déjà un compte ?{" "}
            <button type="button" className="link-button" onClick={() => setMode("signin")}>
              Se connecter
            </button>
          </>
        ) : (
          <>
            Pas encore de compte ?{" "}
            <button type="button" className="link-button" onClick={() => setMode("signup")}>
              Créer un compte
            </button>
          </>
        )}
      </p>
    </section>
  );
}
