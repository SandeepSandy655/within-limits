const os = require('node:os');

async function main() {
  const addresses = Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
    (entries || []).filter((entry) => entry.family === 'IPv4' && !entry.internal &&
      !entry.address.startsWith('169.254.')).map((entry) => ({ name, address: entry.address })),
  );
  const physical = addresses.filter(({ name }) => !/vEthernet|WSL|Docker|VirtualBox|VMware|VPN|Tailscale|ZeroTier/i.test(name));
  const candidates = physical.length ? physical : addresses;
  candidates.sort((a, b) => Number(/Wi-Fi|WLAN|Wireless/i.test(b.name)) - Number(/Wi-Fi|WLAN|Wireless/i.test(a.name)));

  console.log('Keep both phones and this laptop on the same Wi-Fi or hotspot.');
  if (candidates.length) {
    console.log('Enter the matching address in the app\'s Connection settings:');
    for (const { name, address } of candidates) console.log(`  ${name}: http://${address}:5000`);
  } else {
    console.log('No Wi-Fi or Ethernet IPv4 address was found. Connect the laptop and run this command again.');
  }

  try {
    const response = await fetch('http://127.0.0.1:5000/health', { signal: AbortSignal.timeout(5000) });
    const health = await response.json();
    if (!response.ok || health.success !== true || health.database !== 'connected') {
      console.log('The local backend is reachable, but its database is not ready. Check Docker and run this command again.');
      return;
    }
    console.log(`Local backend: API v${health.apiVersion || 'unknown'}, database connected.`);
    if (!(health.apiVersion >= 4)) console.log('Rebuild the backend with npm run backend:start to activate the GPS and prediction update.');
    if (candidates.length) console.log('On each phone, open the matching address with /health in its browser before connecting the app.');
  } catch {
    console.log('The local backend is not reachable on port 5000. Start it manually with npm run backend:start, then run this command again.');
  }
}

main().catch(() => { console.error('Could not read the laptop network addresses. Check the network connection and try again.'); process.exitCode = 1; });
