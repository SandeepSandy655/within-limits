import { useRef, useState } from "react";
import { getApps, initializeApp } from "firebase/app";
import { getAuth, inMemoryPersistence, sendPasswordResetEmail, setPersistence, signInWithEmailAndPassword, signOut } from "firebase/auth";
import Dashboard, { adminRequest } from "./Dashboard";
import Brand from "./Brand";
import { backendUrl } from "./backendUrl.js";
import { adminErrorMessage } from "./adminFeedback.js";

async function createAuth() {
  const response = await fetch(backendUrl("/api/auth/config"), { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(data.message || "Login is unavailable. Please try again shortly.");
  const name = `within-limits-admin-${data.firebase.projectId}`;
  const app = getApps().find((item) => item.name === name) || initializeApp(data.firebase, name);
  const auth = getAuth(app);
  await setPersistence(auth, inMemoryPersistence);
  return auth;
}
export default function App() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const action = useRef(false);
  async function login(event) {
    event.preventDefault();
    if (action.current) return;
    action.current = true; setError(""); setMessage(""); setBusy(true);
    let auth;
    try {
      auth = await createAuth();
      const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
      const data = await adminRequest(credential.user);
      setPassword(""); setShowPassword(false); setSession({ auth, user: credential.user, data });
    } catch (failure) {
      if (auth) await signOut(auth).catch(() => {});
      setError(adminErrorMessage(failure));
    } finally { action.current = false; setBusy(false); }
  }
  async function resetPassword() {
    if (action.current) return;
    if (!email.trim()) { setError("Enter your email address first."); return; }
    action.current = true; setResetting(true); setBusy(true); setError(""); setMessage("");
    try { const auth = await createAuth(); await sendPasswordResetEmail(auth, email.trim()); setMessage("If that admin account exists, a password reset email has been sent."); }
    catch (failure) {
      if (["auth/user-not-found", "auth/invalid-credential"].includes(failure.code)) setMessage("If that admin account exists, a password reset email has been sent.");
      else setError(adminErrorMessage(failure, "Could not send the reset email. Please try again."));
    } finally { action.current = false; setResetting(false); setBusy(false); }
  }
  if (session) return <Dashboard user={session.user} initialData={session.data} onSignOut={() => { void signOut(session.auth); setSession(null); setPassword(""); }}/>;
  return <main className="access-shell"><section className="access-card"><Brand/><h1>Admin log in</h1><p className="muted">Manage routes, groups, and checkpoint activity.</p><form onSubmit={login} aria-busy={busy}><fieldset disabled={busy}>
    <label>Email<input autoComplete="username" type="email" required value={email} onChange={(e) => setEmail(e.target.value)}/></label>
    <label>Password<input autoComplete="current-password" type={showPassword ? "text" : "password"} required value={password} onChange={(e) => setPassword(e.target.value)}/></label>
    <button className="text-button password-toggle" type="button" aria-pressed={showPassword} onClick={() => setShowPassword(!showPassword)}>{showPassword ? "Hide password" : "Show password"}</button>
    <button className="primary-button">{busy && !resetting ? "Logging in…" : "Log in"}</button><button className="text-button" type="button" onClick={() => void resetPassword()}>{resetting ? "Sending email…" : "Reset password"}</button>
  </fieldset><p className="error-message" role="alert">{error}</p><p className="success-message" role="status">{message}</p></form><p className="access-footnote">Use the admin account assigned to you.</p></section></main>;
}
