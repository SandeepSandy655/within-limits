import { Text, View } from 'react-native';
import type { SeparationPrediction } from '@/services/connectionService';
import { colors, ui } from './ui';
export default function EarlySeparationNotice({ prediction, memberName, now }: { prediction?: SeparationPrediction | null; memberName: string; now: number }) {
  const expiresAt = Date.parse(prediction?.expiresAt || '');
  if (prediction?.state !== 'risk' || !Number.isFinite(expiresAt) || expiresAt < now) return null;
  return <View accessibilityLiveRegion="polite" style={[ui.notice, { backgroundColor: colors.blue }]}>
    <Text style={[ui.body, { fontWeight: '700' }]}>{memberName === 'You' ? 'You may leave the group radius soon.' : `${memberName} may leave the group radius soon.`}</Text>
    <Text style={ui.small}>Current movement suggests a crossing within the next minute. {memberName === 'You' ? 'Stay close to your host.' : 'Check on your companion.'}</Text>
    <Text style={ui.small}>{prediction.source === 'model' ? 'Model prediction' : 'Movement forecast'} · {prediction.secondsToBoundary != null && prediction.secondsToBoundary <= 60 ? `about ${Math.max(1, prediction.secondsToBoundary)} seconds to the boundary` : 'early advisory'}</Text>
  </View>;
}
