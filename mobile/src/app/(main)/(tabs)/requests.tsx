import { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { router } from 'expo-router';
import { SectionSwitch, groupSections } from '@/components/AppNavigation';
import { Button, EmptyState, ErrorNotice, Page, colors, ui } from '@/components/ui';
import { useDevice } from '@/providers/DeviceProvider';
import { acceptConnection, rejectConnection } from '@/services/connectionService';
import { isActiveConnection } from '@/services/pairing';
import { useNow } from '@/hooks/use-now';

export default function RequestsScreen() {
  const device = useDevice(); const [busy, setBusy] = useState<string | null>(null); const lock = useRef(false);
  const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const now = useNow(device);
  const requests = device.connections.filter((c) => c.receiverId === device.profile?.deviceId && c.status === 'pending' && isActiveConnection(c, now));
  const joined = device.connections.filter((c) => c.receiverId === device.profile?.deviceId && c.status === 'accepted').length;
  async function decide(id: string, accept: boolean) {
    if (!device.profile || lock.current) return;
    lock.current = true; setBusy(id); setError(''); setNotice('');
    try {
      if (accept) { await device.prepareNearbyJoin(); await acceptConnection(id, device.profile.deviceId); }
      else await rejectConnection(id, device.profile.deviceId);
      await device.refresh();
      setNotice(accept ? 'Member added with your group radius. You’ll be alerted if they leave that radius, and their location stays visible.' : 'Request declined. The reserved space is available again.');
    }
    catch (e) { setError(e instanceof Error ? e.message : 'Unable to respond.'); await device.refresh(); }
    finally { setBusy(null); lock.current = false; }
  }
  return <Page><SectionSwitch selected="requests" items={groupSections} /><View style={{ gap: 5 }}><Text style={ui.title}>A place in your circle.</Text><Text style={ui.subtitle}>Approve people you recognise. Requests reserve a space for up to 10 minutes.</Text></View>
    <View style={ui.notice}><Text style={ui.body}>{joined + 1}/4 devices joined · {requests.length} waiting</Text><Text style={ui.small}>The host counts as one device. You can invite up to three companions.</Text></View>
    <ErrorNotice message={error || device.error} />{notice ? <Text accessibilityLiveRegion="polite" style={ui.body}>{notice}</Text> : null}
    {requests.length ? requests.map((request) => <View key={request._id} style={[ui.card, { borderColor: '#DCDCF0' }]}>
      <View style={ui.row}><View style={[ui.avatar, { backgroundColor: colors.blue }]}><Text style={[ui.heading, { color: colors.purple }]}>{(request.requesterName || '?').slice(0, 1).toUpperCase()}</Text></View><View style={{ flex: 1 }}><Text style={ui.heading}>{request.requesterName || 'New member'}</Text><Text style={ui.small}>Would like to join your group</Text></View></View>
      <Text style={ui.body}>Group radius · {request.rangeMeters / 1000} km from you</Text>
      <Text style={ui.small}>Keep both apps open within 100 m until approval. The radius already set in Pair applies to this member too.</Text>
      <View style={ui.row}><View style={{ flex: 1 }}><Button title="Decline" secondary disabled={!!busy} onPress={() => void decide(request._id, false)} /></View><View style={{ flex: 1 }}><Button title="Approve nearby member" icon="check" busy={busy === request._id} disabled={!!busy || joined >= 3} onPress={() => void decide(request._id, true)} /></View></View>
    </View>) : <EmptyState icon="bell" title="You’re all caught up" description="Share your invitation from Pair. New join requests will appear here automatically."><Button title="Open your invitation" icon="pair" onPress={() => router.navigate('/invite')} /></EmptyState>}
    <Button title="Refresh requests" secondary disabled={!!busy} onPress={() => void device.refresh()} />
  </Page>;
}
