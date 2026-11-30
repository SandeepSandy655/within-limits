import { useCallback, useEffect, useRef, useState } from "react";
import "./recording-controls.css";

const dateTime = value => new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(value));

export default function RecordingControls({ route, monitors = [], request, kind }) {
  const ble = kind === "ble-proximity";
  const [expanded, setExpanded] = useState(false);
  const [data, setData] = useState(null);
  const [selectedMonitor, setSelectedMonitor] = useState("");
  const [label, setLabel] = useState("near");
  const [notes, setNotes] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const alive = useRef(false), pending = useRef(null), action = useRef(false);
  const refresh = useCallback(() => {
    if (pending.current) return pending.current;
    const current = request(`/learning/recordings?routeId=${encodeURIComponent(route.id)}&kind=${kind}`).then(next => {
      if (alive.current) { setData(next); setError(""); }
    }).catch(failure => { if (alive.current) setError(failure.message || "Could not load recording status."); })
      .finally(() => { pending.current = null; });
    pending.current = current;
    return current;
  }, [request, route.id, kind]);
  useEffect(() => {
    if (!expanded) return;
    alive.current = true; void refresh();
    const refreshVisible = () => { if (!document.hidden) void refresh(); };
    const timer = setInterval(refreshVisible, 15000);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => { alive.current = false; clearInterval(timer); document.removeEventListener("visibilitychange", refreshVisible); };
  }, [refresh, expanded]);
  useEffect(() => { setSelectedMonitor(""); setConfirmed(false); setNotes(""); setNotice(""); }, [route?.id, kind]);
  const boards = monitors.filter(monitor => monitor.routeId === route?.id && !monitor.revokedAt);
  const monitorId = boards.some(board => board.id === selectedMonitor) ? selectedMonitor : boards[0]?.id || "";
  const recordings = (data?.recordings || []).filter(recording => recording.routeId === route?.id && recording.kind === kind
    && (!ble || recording.monitorId === monitorId));
  const currentRecording = recordings.find(recording => !recording.endedAt);
  const lastRecording = recordings.find(recording => recording.endedAt);

  async function mutate(path, body, message) {
    if (action.current) return;
    action.current = true; setBusy(true); setError(""); setNotice("");
    try {
      await request(path, { method: "POST", ...(body ? { body: JSON.stringify(body) } : {}) });
      if (pending.current) await pending.current;
      await refresh();
      if (alive.current) { setNotice(message); setConfirmed(false); }
    } catch (failure) { if (alive.current) setError(failure.message || "Could not update the recording."); }
    finally { action.current = false; setBusy(false); }
  }
  function start(event) {
    event.preventDefault();
    if (!confirmed || !route || (ble && !monitorId)) return;
    void mutate("/learning/recordings", { kind, routeId: route.id, notes: notes.trim(), realData: true,
      ...(ble ? { monitorId, label } : {}) }, "Recording started. Stop when this test or journey is finished.");
  }

  return <details className="recording-controls" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{ble ? "Record a BLE signal test" : "Record a checkpoint journey"}</summary>
    {expanded && <div className="recording-body">
      <p>{ble ? "Choose near or far from the device’s physical position. Finish the recording before moving between positions." : "Start before the first checkpoint scan and finish after the final scan. These journeys improve arrival estimates."}</p>
      {error && <p className="recording-error" role="alert">{error}</p>}
      {notice && <p className="recording-notice" role="status">{notice}</p>}
      {!data && !error && <p role="status">Loading recording status…</p>}
      <form onSubmit={start}><fieldset disabled={busy || !data || !route}>
        {ble && <>
          <label>BLE monitor<select value={monitorId} disabled={!boards.length} onChange={event => { setSelectedMonitor(event.target.value); setConfirmed(false); }}>{!boards.length && <option value="">No enabled BLE monitors</option>}{boards.map(board => <option key={board.id} value={board.id}>{board.name}</option>)}</select></label>
          <label>Observed position<select value={label} disabled={!!currentRecording} onChange={event => { setLabel(event.target.value); setConfirmed(false); }}><option value="near">Near the reference device</option><option value="far">Far from the reference device</option></select></label>
        </>}
        <label className="recording-wide">Test notes (optional)<input maxLength={160} value={notes} disabled={!!currentRecording} placeholder={ble ? "e.g. Outdoors, phone in pocket" : "e.g. Garden trail, walking pace"} onChange={event => setNotes(event.target.value)}/></label>
        {!currentRecording && <><label className="recording-confirm recording-wide"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)}/><span>This is a real device test or journey.</span></label>
          <button className="quiet-button recording-wide" disabled={!confirmed || (ble && !monitorId)}>{busy ? "Saving…" : "Start recording"}</button></>}
        {currentRecording && <div className="recording-current recording-wide"><span>Recording{currentRecording.label && ` · ${currentRecording.label}`} since {dateTime(currentRecording.startedAt)}</span><button type="button" className="quiet-button" disabled={busy} onClick={() => void mutate(`/learning/recordings/${encodeURIComponent(currentRecording.id)}/stop`, null, "Recording finished. Its usable measurements can now be exported for training.")}>Stop recording</button></div>}
      </fieldset></form>
      {!currentRecording && lastRecording && <small>Last recording finished {dateTime(lastRecording.endedAt)}.</small>}
    </div>}
  </details>;
}
