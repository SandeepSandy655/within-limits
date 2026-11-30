import { Text, View } from 'react-native';
import { router } from 'expo-router';
import { AppIcon, type IconName } from '@/components/AppIcon';
import { Button, Page, colors, ui } from '@/components/ui';
const steps: { icon: IconName; title: string; text: string }[] = [
  { icon: 'wifi', title: '1. Get connected', text: 'Keep internet and your phone’s location services on. Each phone needs its own account.' },
  { icon: 'pair', title: '2. Find your people', text: 'The host opens Pair → Host a group and saves one group radius before sharing the QR or code. Companions must be within 100 m with both apps open to request a join.' },
  { icon: 'shield', title: '3. Make it your circle', text: 'The host opens Group → Requests and approves nearby members using the radius already saved for the whole group. Four devices total: one host and three companions. Members cannot host other devices.' },
  { icon: 'location', title: '4. Keep sharing', text: 'Turn on location sharing from Home, allow location access, and open Map. Keep the app in the foreground on each phone.' },
];
export default function GuideScreen() {
  return <Page><Text style={ui.title}>Your first trip,{"\n"}in four steps.</Text>{steps.map((step) => <View key={step.title} style={[ui.card, ui.row, { alignItems: 'flex-start' }]}><View style={ui.avatar}><AppIcon name={step.icon} color={colors.green} /></View><View style={{ flex: 1, gap: 7 }}><Text style={[ui.heading, { fontSize: 17 }]}>{step.title}</Text><Text style={ui.subtitle}>{step.text}</Text></View></View>)}<View style={ui.notice}><Text style={[ui.body, { fontWeight: '800' }]}>Stay within reach</Text><Text style={ui.small}>Map and Nearby keep showing shared positions outside the group radius. Old fixes are labelled as last known locations. The host gets an alert when a member goes out of reach. Use Group to contact them, and the bell to read saved notifications.</Text></View><Button title="Let’s pair your group" icon="arrow" onPress={() => router.navigate('/invite')} /><Button title="Preview launch screen" secondary icon="compass" onPress={() => router.push('/launch-preview')} /></Page>;
}
