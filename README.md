# Family Kiosk System

A secure, remotely managed video calling and digital photo frame solution designed for seniors. The system transforms a standard Android tablet into a dedicated, locked-down communication hub operated by family members via a companion Android app.

---

## Architecture Overview

The system is composed of six components:

1. **Kiosk APK** (`/kiosk-apk`) — Device Owner app that enforces kiosk mode (Lock Task), drives the kiosk UI via WebView, and bridges hardware (camera, mic, Bluetooth SCO, screen wake) to JavaScript.
2. **Family APK** (`/family-apk`) — Companion Android app for family members. Native screens for the home page, waiting room and family messages; calls run in the family PWA inside `CallWebViewActivity`. Receives FCM pushes (calls, messages, invitations) and downloads its own updates.
3. **Kiosk UI** (`/kiosk-app`) — React PWA served into the kiosk WebView. Handles the photo slideshow, contact grid, call screens, and remote admin commands.
4. **Family App** (`/family-app`) — React PWA hosted on Cloudflare Pages (auto-deploys on push to `master`). Provides the call screen inside the Family APK; also usable standalone in a browser as a backup/testing client, without the waiting room and family messages.
5. **Backend API** (`/backend/api`) — Node.js/Hono API backed by SQLite. Manages pairing, call signaling, the waiting room and family messages (`src/familyGroup.ts`), FCM/web-push dispatch, APK release management, photo storage, and device health reporting. Also sends tablet offline/low-battery alerts (Discord and email) and exposes Prometheus metrics.
6. **Admin UI** (`/admin-ui`) — React app on Cloudflare Pages for patients, contacts, photos, kiosk settings, family devices and APK releases. Sign-in is Authentik OIDC; a Pages Function relays the token exchange so the client secret never reaches the browser.

---

## Screenshots

All screenshots use made-up demo data (fictional patients, generated photos and avatars), not real users.

**Tablet**

| Photo frame and one-tap calls | Missed call | Group call |
|---|---|---|
| <img src="docs/screenshots/kiosk-home.webp" alt="Tablet: photo slideshow with clock and one-tap video call buttons" width="260"> | <img src="docs/screenshots/kiosk-missed-call.webp" alt="Tablet: missed call card with a Call back button" width="260"> | <img src="docs/screenshots/kiosk-group-call.webp" alt="Tablet: Your family is calling, with everyone's names and Not now / Answer buttons" width="260"> |

**Family app (Android)**

| Home | Waiting room | Family messages |
|---|---|---|
| <img src="docs/screenshots/family-home.webp" alt="Family app home: call button, waiting room, family messages and recent calls" width="220"> | <img src="docs/screenshots/family-waiting-room.webp" alt="Family app waiting room: who is here and the button that calls together" width="220"> | <img src="docs/screenshots/family-messages.webp" alt="Family app: group chat between the patient's contacts" width="220"> |

**Admin UI**

| Admin: patients | Admin: contacts |
|---|---|
| ![Admin patient list](docs/screenshots/admin-patients.webp) | ![Admin contacts for one patient](docs/screenshots/admin-contacts.webp) |
| **Admin: photo frame** | **Admin: tablet status** |
| ![Admin photo management](docs/screenshots/admin-photos.webp) | ![Admin tablet status](docs/screenshots/admin-status.webp) |
| **Admin: updates and family devices** | |
| ![Admin APK releases and family devices](docs/screenshots/admin-updates.webp) | |

---

## Infrastructure & Deployment

| Layer | Technology |
|---|---|
| Backend host | Linode VM `family-vps-01` (Ubuntu 24.04), Docker Compose (`stack/cloud/compose.yml`) |
| Edge / zero-trust tunnel | Cloudflare Tunnel `family-kiosk-api` (no open inbound ports; SSH from the home IP only) |
| Admin sign-in | Authentik OIDC (PKCE, RS256 tokens) for the Admin UI |
| Backups | Nightly age-encrypted SQLite backup to R2, weekly copy pulled home |
| Observability | Prometheus metrics (bearer token), logs shipped to Loki by Alloy, Kuma monitors |
| Object storage | Cloudflare R2 (photos, APK binaries) |
| WebRTC | LiveKit Cloud |
| Push notifications | FCM v1 (Android APK), Web Push / VAPID (PWA) |
| Family PWA hosting | Cloudflare Pages (auto-deploy on `master` push) |

**CORS note:** The backend handles all CORS headers itself. Any proxy in front of it (the LAN path still goes through Traefik) must not add its own `headers` middleware, which would override `Access-Control-Allow-Headers` and strip `x-device-token`.

---

## Key Features

### Kiosk Experience
- **Zero-Touch Operation:** Incoming calls wake the screen, bypass the keyguard, and can be answered with a single tap.
- **Hardened Kiosk Mode:** Lock Task Mode via Device Policy Manager prevents users from exiting the app or accessing system settings.
- **Remote Management:** Admins can remotely adjust volume, brightness, font scale, orientation, Wi-Fi networks, clear the cache, run an update check, and trigger restarts via the Admin UI.
- **Fast incoming calls:** The kiosk long-polls for incoming calls (web UI and native call service), so a call rings as soon as it is placed instead of on the next poll.
- **Group calls:** When several relatives call together from the waiting room, the tablet rings once, shows everyone's names, and the patient chooses Answer or Not now.
- **Missed calls:** Calls the patient didn't answer show on the kiosk with a one-tap call back; the family side sees missed calls too.
- **Photo frame:** Slideshow with captions, photos cached on the tablet and refetched only when the list changes.
- **OTA Updates:** Both APKs update through a presigned R2 URL pipeline. The backend exposes `/kiosk/apk/latest` and `/family/apk/latest` (version + SHA-256) and matching `/download` routes (302 redirect to a presigned R2 URL, bypassing Cloudflare Tunnel for large binary transfers). Each APK verifies the SHA-256 before installing. The tablet installs silently as Device Owner; family phones ask the user to confirm.
- **Bluetooth SCO Audio:** Explicit SCO lifecycle management for compatibility with hearing aids and senior headsets.
- **Proactive Maintenance:** Scheduled nightly restart, and synchronous last-gasp error reporting (uncaught exceptions flushed to backend before process termination).

### Family Features
- **Secure Pairing:** QR code or deep-link pairing associates a family device with a specific patient contact.
- **Native Android App (primary) / PWA (backup):** Home screen with the patient's status, call buttons, family messages and recent calls.
- **Video Calls:** One-tap outbound calls with ringback tone, self-view, and audio output routing (handset, speaker, Bluetooth). Back or Home shrinks a running call to a small floating window instead of ending it.
- **Waiting Room (v33+):** Relatives gather first while the tablet stays quiet. Anyone there can invite the others by notification, and one button calls the patient for everyone. If one person leaves, the call goes on; when the patient leaves, it ends for all.
- **Family Messages (v33+):** One group chat for the patient's contacts, with notifications. It is never shown on the patient's tablet.
- **Patient stays in control:** Calls always go to the patient. There are no contact-to-contact calls, and only the patient can add someone to a running call.
- **One call alert at a time:** A banner when the phone is in use, full screen when it is locked. Swiping the call away or pressing Back silences it without declining; an unanswered call becomes a missed call.
- **Call Declined Feedback:** Declining on either side deletes the LiveKit room server-side; the remote party receives immediate feedback via `RoomEvent.Disconnected`.
- **Callback Requests:** Family can send "Thinking of you" pings that appear as "Call Me" prompts on the kiosk.
- **Recent Call History:** Recent calls in both directions with duration and answered / declined / missed status, plus who the patient is on a call with right now.
- **Push Notifications:** FCM (APK) and Web Push/VAPID (PWA), with answer and decline on the call notification.
- **OTA Self-Update:** The Family APK checks `/family/apk/latest` on launch and when the Admin UI pushes an update, downloads the new version, then asks the user to tap Install. From v29 the app reports each update step, so the Admin UI shows who is still waiting to tap.

### Admin and Operations
- **Admin roles:** Site admins see everything; patient admins see only their own patient. Each admin can be linked to their contact entry.
- **Family devices view:** Version, last seen, device model, notification status and the last push result (sent/failed) per phone.
- **Tablet alerts:** Per-patient offline and low-battery alerts to Discord and/or email (SMTP).
- **Call telemetry:** Call quality adapts to the connection; LiveKit events record who joined and for how long.
- **Metrics:** Prometheus endpoint (`METRICS_PORT`, optional bearer token) covering API latency, calls, pushes, tablet health and tablet log volume.

---

## Getting Started

### Backend Deployment

The backend moved off the home Docker Swarm to a cloud VM on 2026-12-16. To deploy, copy
`backend/api/` to `/opt/family-kiosk/src/api` on the VM, then in `/opt/family-kiosk` run
`docker build -t family-kiosk-api:latest src/api` and `docker compose up -d family-api`, and check
the API's `/health` endpoint.
Tag the running image first so it can be rolled back. `deploy-backend.ps1` still targets the
old swarm service, which is kept at 0 replicas for rollback only.

### Kiosk APK Provisioning

To enable full kiosk restrictions, the app must be set as the **Device Owner**.

1. Build the release APK from `kiosk-apk/` using the `build.gradle.kts` configuration.
2. Factory reset the target Android tablet.
3. On the "Welcome" screen, tap the same spot 6 times to trigger QR-code provisioning, **or** install via ADB and run:
   ```bash
   adb shell dpm set-device-owner <applicationId>/.DeviceAdminReceiver
   ```
   `applicationId` is set in `kiosk-apk/app/build.gradle.kts`.

### Family APK Distribution

1. Build the release APK from `family-apk/`.
2. Upload via the Admin UI (Updates tab, or `/webhook/admin/family-apk/upload-url` + `/release` from a script) to publish to R2 and record the release. Releases whose package id or SHA-256 don't match are refused.
3. Trigger a push update from the Admin UI or `POST /webhook/admin/family-apk/push-update` — sends an FCM data message to all paired family devices to prompt an OTA check.
4. Phones on an older `versionCode` download the update and ask the user to tap Install.

### Family PWA

Hosted on Cloudflare Pages. Auto-deploys on every push to `master`. No manual build step required.

---

## Technical Details

### Hardware Bridge (JS Interface)

The Kiosk UI communicates with Android hardware via `KioskJsInterface`:

- **Offline-first asset serving:** The Kotlin layer intercepts WebView requests via `shouldInterceptRequest` and serves locally cached R2 assets, ensuring the photo slideshow works without network.
- **Permission bypass:** Camera and microphone permissions are granted via `DevicePolicyManager` — no user prompts.
- **Audio routing:** Explicit `AudioManager` SCO lifecycle (`startBluetoothSco` / `stopBluetoothSco`) for hearing-aid compatibility.

The Family APK exposes a `FamilyBridge` JS interface into the call WebView: `updateStatus`, `closeCall`, `enableSpeakerphone` and `switchAudioOutput` (`handset`, `speaker` or `bluetooth`).

### Backend Architecture

- **Lean dependencies:** FCM v1 and Google OAuth2 are implemented directly against the REST APIs using Node's built-in `crypto` (JWT signing), avoiding the Firebase Admin SDK.
- **Synchronous SQLite:** Better-SQLite3 in WAL mode with `foreign_keys = ON`. Single-threaded, no connection pool — suitable for the low-concurrency embedded use case.
- **Rate limiting:** Patient-started calls have a 45-second cooldown per patient, family messages are limited to 30 a minute, and waiting room invitations to one a minute per pair. All are enforced in-process.
- **Secrets:** Loaded from files (`/run/secrets/<name>`, mounted by Compose from the VM's secrets directory), falling back to environment variables for local development.

### CORS

CORS is handled entirely by the application (`applyCors()` in `index.ts`). Only the project's own web apps (kiosk, family and admin) are allowed; the list is `ALLOWED_ORIGINS` in the same file.

Allowed headers: `Content-Type`, `Authorization`, `x-api-key`, `x-device-id`, `x-device-token`.

---

## Call Flow Reference

All calls use LiveKit for WebRTC. The family side always runs inside `CallWebViewActivity` — a WebView hosting the family PWA's `CallScreen.jsx`. Credentials (`deviceId` + `deviceToken`) are embedded in the WebView URL at launch so `CallScreen` can authenticate `/call/join` immediately on mount, before `onPageFinished` fires.

### Scenario A — Family APK initiates call to kiosk

```
Family APK
  └─ POST /family/device/:id/call  (x-device-token auth)
        Backend creates LiveKit room + incoming_calls record
        Returns { roomName, joinUrl, ... }
  └─ launchCallWebView(joinUrl)
        Appends deviceId + deviceToken from EncryptedSharedPrefs to URL
        Starts CallWebViewActivity → PWA CallScreen
          └─ POST /call/join → gets LiveKit token → joins room
          └─ connected, starts 45s no-answer timeout

Kiosk (long-polls /kiosk/patient/:id/incoming-call; 3s polling as fallback)
  └─ Returns unanswered incoming_calls row
  └─ Shows IncomingCallOverlay + plays ringtone

  On ANSWER:
    └─ POST /kiosk/incoming-call/:callId/answer  (marks answered in DB)
    └─ KioskCallScreen → POST /call/kiosk-join → joins LiveKit room
    └─ Family CallScreen: RoomEvent.ParticipantConnected → phase = connected

  On DECLINE (kiosk side):
    └─ POST /kiosk/incoming-call/:callId/decline
          Backend deletes LiveKit room + clears active_rooms
          Family CallScreen: RoomEvent.Disconnected before the patient ever joined
          → shows "Call declined" for 2s → hangs up
```

### Scenario B — Kiosk initiates call to family

```
Kiosk
  └─ POST /webhook/call/initiate  (tablet token)
        Backend creates LiveKit room, records call,
        sends FCM data message to all contact's paired devices
        Returns { roomName, token, wsUrl }
  └─ KioskCallScreen joins room immediately → phase = ringing + ringback tone

Family APK receives FCM  { roomName, patientName, contactName, joinUrl }
  Always posts the call notification, which carries the ringtone
  ├─ App on screen → IncomingCallActivity opens, no banner
  ├─ Phone in use  → banner with Answer / Decline
  └─ Phone locked  → full-screen notification intent → IncomingCallActivity

  IncomingCallActivity:
    └─ 60s auto-dismiss timeout; Back silences the ring, the call stays in the shade
    On ANSWER:
      └─ launchCallWebView builds URL with roomName + credentials from
         EncryptedSharedPrefs → CallWebViewActivity → CallScreen
         → POST /call/join → joins LiveKit room
         → Kiosk: RoomEvent.ParticipantConnected → phase = connected
    On DECLINE:
      └─ POST /family/device/:id/call/decline { roomName }  (x-device-token auth)
            Backend deletes LiveKit room + clears active_rooms,
            stops this person's other phones (call_cancelled push, app v30+)
         → Kiosk: RoomEvent.Disconnected → hangUp()
    Not answered:
      └─ call_cancelled push → ringing stops, missed call notification

Note: The joinUrl in the FCM payload is not used by the APK (the activity builds
its own authenticated URL). It is reserved for the PWA web-push path.
```

### Scenario C — Kiosk invites a third party (multi-party)

```
Kiosk (during active call)
  └─ POST /webhook/call/invite { patientId, contactId, roomName }  (tablet token)
        Backend records room_invite, sends FCM to target contact's devices
  └─ Target family device: same IncomingCallActivity flow as Scenario B
  └─ Multiple family participants shown in a tile grid on both sides
```

### Scenario D — Family calls together from the waiting room

```
Family APK (v33+, WaitingRoomActivity)
  └─ POST /family/device/:id/waiting-room          join, then heartbeat (gone after 20s of silence)
  └─ POST /family/device/:id/waiting-room/invite   FCM to another contact → "Tap to join the waiting room"
  └─ POST /family/device/:id/waiting-room/call     anyone there presses the call button
        Backend creates ONE incoming_calls record for the group (group_ids)
        Everyone else gets the same call from their next heartbeat (offered for 45s)
  └─ Each phone opens CallWebViewActivity; they see each other while the tablet rings

Kiosk
  └─ incoming-call reply lists the people → "Your family is calling" with all names
  On ANSWER  → same as Scenario A, with everyone in one room
  On NOT NOW → room deleted, every phone shows "Call declined"

One relative hanging up while it rings does not stop the ring for the others.
```

### Family PWA CallScreen state machine

| Phase | Condition |
|---|---|
| Connecting | `/call/join` + LiveKit room connect in flight |
| Waiting for patient | Connected, patient not in the room yet, within the 45s timeout (other relatives may already be visible) |
| In call | The patient's participant (`patient-…`) joins |
| No answer | 45s elapsed without the patient |
| Call declined | `RoomEvent.Disconnected` before the patient ever joined |
| Ended | Hangup, or the patient leaves |

### Credential flow (APK → WebView)

Every way into a call ends in `CallWebViewActivity`. `device_id` and `device_token` are read from encrypted preferences and added to the URL as parameters (`openCall()` in `Group.kt` does this for joining from the waiting room or home screen). `CallScreen` reads them from the URL on mount. `onPageFinished` also writes them to `localStorage` as a fallback, but URL params take precedence — there is no mount-time race condition.

---

## Database Schema

SQLite (Better-SQLite3), WAL mode, foreign keys enforced.

| Table | Purpose |
|---|---|
| `patients`, `contacts` | Patients and the family members linked to them |
| `family_devices`, `pairing_tokens` | Paired family phones (device token, FCM token, push subscription, last seen, update status) and one-time pairing codes |
| `photos`, `pending_uploads` | Photo frame entries and uploads awaiting confirmation |
| `incoming_calls`, `call_requests`, `call_events` | Family→tablet calls (answered/declined/missed/cancelled, group members), "call me" requests, LiveKit call events |
| `waiting_room` | Who is in the waiting room right now |
| `family_messages`, `family_message_reads` | Family group chat and how far each contact has read |
| `active_rooms`, `room_invites` | Live LiveKit sessions and who is invited to them |
| `tablet_commands`, `kiosk_settings`, `tablet_last_sync` | Remote commands, per-patient kiosk settings, sync state |
| `kiosk_tokens`, `kiosk_enroll_codes` | Per-tablet API tokens (hashed) and one-time enrollment codes |
| `device_storage`, `device_logs` | Tablet health reports and uploaded log lines |
| `patient_alerts`, `alert_state` | Alert channels per patient and current alert state |
| `apk_releases`, `family_apk_releases` | Kiosk and family APK version registry (versionCode, SHA-256, R2 key) |
| `admins` | Admin accounts and roles (site / patient) |

---

## Automated Testing

`test_endpoints.ps1` runs a full suite against the live backend (about 230 checks):

- **Connectivity** — every endpoint returns a reachable status code.
- **Auth enforcement** — bad API keys, missing device tokens, and unknown devices all return `401`. Needs the admin key in `$env:FAMILY_ADMIN_KEY`.
- **CORS** — preflight checks for each allowed origin, including verification that `x-device-token` is present in `Access-Control-Allow-Headers` for the `family-call` origin. Unknown origins receive no `Access-Control-Allow-Origin` header.
- **E2E logic** — full lifecycle: patient/contact creation, photo management, pairing, call initiation, answer, decline, PWA decline, callback request, OTA release management, and cascading deletes.
- **Input validation** — missing/invalid fields return `400`.

```powershell
.\test_endpoints.ps1
# Optional: .\test_endpoints.ps1 -ThrottleMs 200  (slower, avoids rate limits on VPN)
```

---

## Environment Variables / Secrets

| Name | Source | Description |
|---|---|---|
| `family_admin_key` | Secret file | Admin key for scripts (APK publishing, tests) on `/webhook/admin/*`. People sign in through Authentik instead |
| `family_kiosk_key` | Secret file | Only lets `/tablet-enroll` mint a per-tablet token |
| `livekit_api_key` / `livekit_api_secret` | Secret file | LiveKit credentials |
| `fcm_service_account` | Secret file | Firebase service account JSON for FCM v1 |
| `vapid_public_key` / `vapid_private_key` | Secret file | Web Push keys |
| `r2_access_key_id` / `r2_secret_access_key` | Secret file | Cloudflare R2 credentials |
| `brevo_smtp_key` | Secret file | SMTP password for alert email (via `SMTP_PASS_FILE`) |
| `family_metrics_token` | Secret file | Bearer token for the metrics endpoint |
| `LIVEKIT_WS_URL` | Environment | LiveKit signaling server WebSocket URL |
| `DB_PATH` | Environment | SQLite database file path (default: `/data/family-kiosk.db`) |
| `PORT` | Environment | HTTP listen port (default: `3000`) |
| `R2_BUCKET_NAME` | Environment | R2 bucket name |
| `R2_PUBLIC_URL` | Environment | Public base URL for R2 assets (e.g. `https://photos.example.com`) |
| `FAMILY_APP_URL` | Environment | Family PWA origin (used in FCM payloads) |
| `R2_ACCOUNT_ID` | Environment | Cloudflare account for the R2 endpoint |
| `METRICS_PORT` | Environment | Prometheus endpoint port (e.g. `9464`) |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_FROM` | Environment | Alert email settings |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` | Environment | Authentik issuer and client for admin token checks |
| `SITE_ADMIN_EMAILS` | Environment | Emails seeded as site admins |
| `OUTBOUND_DISABLED` | Environment | `1` turns off every push, alert and email (for test copies on a real DB) |

---

## Security

- **Device token auth:** Each paired family device receives a unique `device_token` at pairing time. All family-side API calls require it via `x-device-token`.
- **Per-tablet tokens:** Tablets enroll once with a one-time code and then use their own token, limited to their own patient. No shared key ships in any browser bundle.
- **Timing-safe comparisons:** Device token verification uses `crypto.timingSafeEqual` to prevent timing side-channel attacks.
- **Scoped access:** Device logs and storage health reports are restricted to admin-authenticated requests only.
- **No open ports:** All inbound traffic is routed through a Cloudflare Tunnel. The VM firewall drops everything except SSH from one home IP.
- **Admin sign-in:** The Admin UI signs in through Authentik (OIDC with PKCE, MFA). Admin routes accept Authentik-signed RS256 tokens, or the server-side admin key used by scripts.
- **Presigned URLs for binary downloads:** APK downloads redirect to time-limited presigned R2 URLs, bypassing Cloudflare Tunnel (which aborts large streaming responses) and avoiding direct exposure of R2 credentials.

---

## License

Proprietary — Looknet Infrastructure.
