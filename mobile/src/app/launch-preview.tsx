import { router } from 'expo-router';
import LaunchScreen from '../components/LaunchScreen';

export default function LaunchPreview() {
  return <LaunchScreen message="Launch animation preview" onClose={() => {
    if (router.canGoBack()) router.back();
    else router.replace('/sign-in');
  }} />;
}
