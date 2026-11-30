import { useEffect, useState } from "react";

export function useSosInbox(request, initialAlerts) {
  const [alerts, setAlerts] = useState(initialAlerts || []);
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let cursor = "", failures = 0, retry;
    async function listen() {
      try {
        while (!controller.signal.aborted) {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
          const next = await request(`/sos/inbox?cursor=${encodeURIComponent(cursor)}`, { signal });
          if (controller.signal.aborted) return;
          if (!next.cursor) throw new Error("SOS inbox unavailable");
          if (next.alerts) setAlerts(next.alerts);
          cursor = next.cursor;
          failures = 0;
          setReconnecting(false);
        }
      } catch {
        if (controller.signal.aborted) return;
        setReconnecting(true);
        retry = setTimeout(listen, Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)));
      }
    }
    void listen();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [request]);
  return { alerts, reconnecting, remove: id => setAlerts(items => items.filter(item => item.id !== id)) };
}
