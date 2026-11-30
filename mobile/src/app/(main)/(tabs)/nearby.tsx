import { Text, View } from 'react-native';
import { router } from 'expo-router';
import { useDevice } from '@/providers/DeviceProvider';
import { useNow } from '@/hooks/use-now';
import { rangeLabel, updatedLabel, visibleGroupDevices } from '@/services/locationFormat';
import { AppIcon } from '@/components/AppIcon';
import { Button, EmptyState, Page, colors, ui } from '@/components/ui';

export default function NearbyScreen() {
  const device = useDevice(); const now = useNow(device);
  const nearby = visibleGroupDevices(device.devices, device.location, device.online, now);
  return <Page><Text style={ui.title}>Your people, wherever they are.</Text><Text style={ui.subtitle}>Shared positions stay visible outside the group radius. Distance needs fresh, accurate GPS on both phones.</Text>
    {nearby.length ? nearby.map((peer) => <View key={peer.deviceId} style={[ui.card, ui.row]}><View style={ui.avatar}><AppIcon name="compass" color={peer.rangeState === 'out-of-range' ? colors.danger : colors.green} /></View><View style={{ flex: 1 }}><Text style={ui.heading}>{peer.deviceName}</Text><Text style={[ui.body, { color: peer.rangeState === 'out-of-range' ? colors.danger : colors.ink }]}>{rangeLabel(peer)}</Text><Text style={ui.small}>{peer.distance == null ? peer.stale ? 'Last known location' : 'Distance unavailable' : `About ${peer.distance < 1000 ? `${Math.round(peer.distance)} m` : `${(peer.distance / 1000).toFixed(1)} km`} away`}</Text><Text style={ui.small}>{updatedLabel(peer.locationUpdatedAt, now)}</Text></View></View>) : <EmptyState icon="compass" title="No shared positions yet" description="Keep your group’s apps open with location access enabled. Positions appear here automatically." />}
    <Button title="Open group map" icon="map" onPress={() => router.navigate('/locations')} />
  </Page>;
}
