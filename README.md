# Within Limits

Within Limits helps group leaders keep track of people during a trip. Participants can share their phone location, send an SOS, and check in at RFID checkpoints. The admin dashboard brings checkpoint arrivals, last-known locations, and separation alerts together so a leader can see who may need attention.

## Project layout

- [backend](backend/) contains the Node.js API, PostgreSQL schema, Socket.IO updates, React admin dashboard, and tools for training proximity and arrival models.
- [mobile](mobile/) contains the Expo app for joining a group, sharing location, viewing the group map, chatting, and sending alerts.
- [firmware](firmware/) contains the ESP32 sketches for RFID checkpoints, BLE tags, and the Wi-Fi proximity receiver.

## Run locally

Install Node.js 24, npm, and Docker with Compose. From the repository root, install the app dependencies and create a local environment file. These commands use PowerShell.

```powershell
npm run setup
Copy-Item .env.example .env
```

Set a strong PostgreSQL password in `.env`. For sign-in, supply the Firebase settings and service account for your project. The Android client configuration in `mobile/src/google-services.json` must belong to the same Firebase project.

```powershell
npm run backend:start
npm run backend:address
npm run mobile:dev
```

Docker starts PostgreSQL and the API and serves the admin dashboard at `http://localhost:5000/admin/`. The health endpoint is `http://localhost:5000/health`. Connect the phone and computer to the same Wi-Fi and use the address printed by `backend:address` in the app’s connection settings.

For push notifications and background GPS on Android, install a signed APK. The `npm run apk:check` command validates the build configuration, and `npm run apk:build` submits the build to Expo using your configured EAS account. For a physical checkpoint or receiver, copy the sketch’s `config.example.h` to `config.h` and enter the device’s Wi-Fi and backend settings before flashing it.

## Check changes

Run `npm run check` for the backend, admin, and mobile tests, builds, and static checks. With local PostgreSQL running through Compose, `npm run test:integration` also exercises the database-backed workflows. GitHub Actions runs project checks on pushes to `main`.
