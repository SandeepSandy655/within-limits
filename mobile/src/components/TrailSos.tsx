import { useCallback, useRef, useState } from 'react';
import { AppState, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { api } from '@/services/api';
import { Button, ErrorNotice, colors, ui } from './ui';

type TrailGroup = { id: string; name: string; routeName: string; sentAt: string | null; acknowledgedAt: string | null };
type Receipt = { createdAt: string; acknowledgedAt: string | null };

export default function TrailSos() {
  const [groups, setGroups] = useState<TrailGroup[]>([]);
  const [confirm, setConfirm] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const readVersion = useRef(0);
  const pending = useRef(new Map<string, { key: string; previousSentAt: string | null }>());
  const locked = useRef(false);
  const refresh = useCallback(async () => {
    if (locked.current) return;
    const version = ++readVersion.current;
    try {
      const result = await api<{ groups: TrailGroup[] }>('/api/notifications/trail-groups');
      if (version !== readVersion.current) return;
      for (const group of result.groups) {
        const attempt = pending.current.get(group.id);
        if (attempt && group.sentAt && group.sentAt !== attempt.previousSentAt) pending.current.delete(group.id);
      }
      setGroups(result.groups); setError('');
    } catch (failure) {
      if (version === readVersion.current) setError(failure instanceof Error ? failure.message : 'Trail SOS is unavailable.');
    }
  }, []);
  useFocusEffect(useCallback(() => {
    void refresh();
    return () => { readVersion.current++; };
  }, [refresh]));
  const awaitingAdmin = groups.some(group => group.sentAt && !group.acknowledgedAt);
  useFocusEffect(useCallback(() => {
    if (!awaitingAdmin) return;
    const timer = setInterval(() => { if (AppState.currentState === 'active') void refresh(); }, 20_000);
    return () => clearInterval(timer);
  }, [awaitingAdmin, refresh]));

  async function send(group: TrailGroup) {
    if (locked.current) return;
    locked.current = true;
    readVersion.current++;
    setSending(true); setError('');
    try {
      const requestKey = pending.current.get(group.id)?.key || randomUUID();
      pending.current.set(group.id, { key: requestKey, previousSentAt: group.sentAt });
      const result = await api<{ alert: Receipt }>(`/api/notifications/trail-groups/${group.id}/sos`, { requestKey });
      pending.current.delete(group.id);
      setGroups(items => items.map(item => item.id === group.id ? {
        ...item, sentAt: result.alert.createdAt, acknowledgedAt: result.alert.acknowledgedAt,
      } : item));
      setConfirm('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'SOS delivery could not be confirmed. Retry to check.'); }
    finally { locked.current = false; setSending(false); }
  }

  if (!groups.length && !error) return null;
  return <View style={[ui.card, { borderColor: '#E3BAB9' }]}>
    <Text style={[ui.heading, { color: colors.danger }]}>Trail SOS</Text>
    <ErrorNotice message={error}/>
    {groups.map(group => {
      const open = !!group.sentAt && !group.acknowledgedAt;
      return <View key={group.id} style={{ gap: 8 }}>
        <Text style={ui.body}>{group.name} · {group.routeName}</Text>
        {open ? <Text accessibilityLiveRegion="polite" style={ui.small}>SOS received by the server. Waiting for the route admin to acknowledge.</Text>
          : confirm === group.id ? <>
            <Text style={ui.body}>Request emergency assistance from the admin for this trail?</Text>
            <Button title="Send SOS to admin" icon="bell" busy={sending} onPress={() => void send(group)}/>
            <Button title="Cancel" secondary disabled={sending} onPress={() => setConfirm('')}/>
          </> : <>
            {group.acknowledgedAt && <Text accessibilityLiveRegion="polite" style={ui.small}>Admin acknowledged your last SOS at {new Date(group.acknowledgedAt).toLocaleTimeString()}.</Text>}
            <Button title="Request emergency help" secondary icon="bell" disabled={sending} onPress={() => setConfirm(group.id)}/>
          </>}
      </View>;
    })}
    {(!!error || awaitingAdmin) && <Button title="Refresh SOS status" secondary disabled={sending} onPress={() => void refresh()}/>}
  </View>;
}
