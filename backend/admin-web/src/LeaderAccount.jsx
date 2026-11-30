import { useState } from "react";

export default function LeaderAccount({ group, onSave }) {
  const [email, setEmail] = useState(group.leaderEmail || "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  async function save(value) {
    setBusy(true); setError(""); setMessage("");
    try {
      await onSave(group.id, value);
      if (!value) setEmail("");
      setMessage(value ? "Leader linked. SOS is available on the leader’s Home screen." : "Leader account unlinked.");
    } catch (failure) { setError(failure.message || "Could not update the leader account."); }
    finally { setBusy(false); }
  }
  return <details className="leader-account"><summary>Trail leader SOS setup</summary>
    <p>Link the app account of {group.leaderName} to let them request help for this group.</p>
    <form onSubmit={event => { event.preventDefault(); void save(email.trim()); }}>
      <label>Leader account email<input required type="email" maxLength={254} value={email} onChange={event => setEmail(event.target.value)} /></label>
      <button className="quiet-button" disabled={busy || !email.trim()}>{busy ? "Saving…" : "Link leader"}</button>
      {group.leaderEmail && <button type="button" className="text-button" disabled={busy} onClick={() => void save(null)}>Unlink</button>}
    </form>{message && <p role="status">{message}</p>}{error && <p role="alert">{error}</p>}
  </details>;
}
