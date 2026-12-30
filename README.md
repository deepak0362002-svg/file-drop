# File Drop

Two browsers, one direct WebRTC link. Pair with a 6-digit PIN (relayed through a tiny Cloudflare Worker) or with an offline QR code / pasted code. Text and files then travel straight from one browser to the other — they never touch a server. No account, no file upload.

**Live site:** <https://deepak0362002-svg.github.io/file-drop/>  
**Repository:** <https://github.com/deepak0362002-svg/file-drop>

PIN pairing on the live site uses the Cloudflare Worker in `worker/`, deployed at `https://file-drop-pairing.file-drop-worker.workers.dev` and set as `SERVER_URL` in `index.html`. If the Worker is unreachable, the PIN flow shows a clear "pairing server is down" message with Retry, and **Offline pairing** still works.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | The whole app (markup, styles, script). `SERVER_URL` near the top of the script points at the pairing Worker. |
| `manifest.json` | PWA manifest (name, colors, icons, standalone display). |
| `sw.js` | Service worker. Precaches the app shell and QR libraries so offline pairing works after the first load. |
| `vendor/qrcode.min.js` | qrcode-generator 1.4.4 (MIT) for drawing QR codes locally. |
| `vendor/jsQR.min.js` | jsQR 1.4.0 (Apache-2.0) for scanning QR codes from the camera. |
| `icon-192.png`, `icon-512.png`, `icon-maskable-512.png` | Home-screen / install icons. |
| `worker/relay.js` | Pure relay logic (PINs, expiry, rate limits, origin check, payload validation). |
| `worker/index.js` | Cloudflare Worker + `PairRelay` Durable Object wrapper. |
| `worker/wrangler.jsonc` | Wrangler config: Durable Object binding/migration (SQLite-backed, free plan) and `ALLOWED_ORIGINS`. |
| `worker/package.json` | Worker tooling (`wrangler`). |
| `tests/worker.test.js` | Relay tests: PIN format/uniqueness, one joiner, expiry, wrong-PIN limits, origin, payload validation. |
| `tests/pairing.test.js` | Browser tests for the `FD2.` codec, QR rendering and the offline QR/code WebRTC path. |
| `tests/pin.test.js` | Browser tests for PIN pairing, automatic answer delivery, the check-number gate, error states and Retry. |
| `tests/helpers/relay-server.js` | In-memory relay HTTP server and static app server used by the tests. |

No file is fetched from a CDN at runtime.

## How pairing works

1. Device A taps **Create connection**. It gathers local UDP host candidates (`iceServers: []`, no STUN/TURN), waits up to 2 seconds for ICE gathering, and packs the offer as a compact binary `FD2.` code (version, offer/answer flag, ICE ufrag/pwd, DTLS setup role, 32-byte SHA-256 fingerprint, up to three IPv4/IPv6/mDNS host candidates; base64url-encoded).
2. The app posts that offer to the pairing Worker (`POST /api/pins`) and shows a random 6-digit PIN with a 5-minute countdown. Leading zeros are preserved.
3. Device B taps **Join connection**, types the PIN (numeric keypad; it submits automatically after the 6th digit), and the app claims the PIN (`GET /api/pins/:pin/offer`), builds the `FD2.` answer, and posts it back (`POST /api/pins/:pin/answer`).
4. Device A polls for the answer and applies it automatically; no copy/paste is needed. The Worker deletes the offer and answer as soon as the answer is collected.
5. Once the WebRTC DataChannel opens, both screens show the same 4-digit check number, derived from both DTLS fingerprints. Nothing can be sent or received until **both** devices tap **Match**. **Doesn't match** disconnects both sides.
6. **Offline pairing** works without the Worker and without internet, on both devices on the same Wi-Fi or hotspot. Both screens show one numbered step at a time (1 → 2 → 3):
   - Device A opens **Offline pairing** and shows a large `FD2.` QR with **Copy code** and **Share code**, then taps **Next: scan their answer**.
   - Device B opens **Join connection → Offline pairing**, taps **Scan offer QR** (or **Paste offer code**, or types the offer code). A good scan/paste moves straight to step 2, which shows a large answer QR with **Copy code** and **Share code**.
   - Device A taps **Scan answer QR** (or **Paste code**). A good scan/paste moves straight to step 3 and connects.
   - The same check-number gate applies. If pairing fails or takes over 20 seconds, both screens explain why (same Wi-Fi or hotspot) and offer **Start again**. Old `FD1.` codes are rejected with a prompt to create fresh `FD2.` codes.

### Relay API (Worker)

| Request | Result |
| --- | --- |
| `POST /api/pins` with `{ "offer": "FD2..." }` | `201 { pin, hostToken, expiresAt, expiresIn }` |
| `GET /api/pins/:pin/offer` | `200 { offer, joinToken, expiresAt, expiresIn }` — first joiner only; `404` wrong PIN, `410` expired, `409` already joined, `429` rate limited |
| `POST /api/pins/:pin/answer` with `Authorization: Bearer <joinToken>` and `{ "answer": "FD2..." }` | `200 { ok: true }` |
| `GET /api/pins/:pin/answer` with `Authorization: Bearer <hostToken>` | `204` while waiting, `200 { answer }` once (then the record is deleted) |

### Safety rules in the Worker

- PINs are cryptographically random 6 digits, unique among active PINs, expire after 5 minutes (a Durable Object alarm cleans them up), and accept only one joiner.
- Wrong PIN guesses are limited to 5 per IP and 100 globally per 10-minute window; over the limit returns `429` with `Retry-After`.
- Only requests whose `Origin` header exactly matches an entry in `ALLOWED_ORIGINS` (comma-separated) are served, including CORS preflight.
- Bodies are capped at 4 KB and `offer`/`answer` must match the `FD2.` code pattern.
- The Worker code does not log PINs, offers, answers or client IPs. The relay only ever sees `FD2.` signaling codes (ICE candidates and the DTLS fingerprint); file bytes and notes go directly between browsers over the encrypted DataChannel and never reach the Worker. Expired PINs leave a 5-minute tombstone (no offer/answer/token) only so the app can say "expired" instead of "wrong PIN".
- Pairing is protected against a middleman by the 4-digit check number both users compare after the direct link is up.

## Deploy the pairing Worker (Windows PowerShell)

Free Cloudflare plan is enough (the Durable Object uses the SQLite storage backend, as configured in `wrangler.jsonc`).

```powershell
# 1. Install Worker tooling (once)
cd C:\Users\deepa\OneDrive\Desktop\new\worker
npm install

# 2. Log in to Cloudflare (opens the browser; create a free account if needed)
npx wrangler login

# 3. ALLOWED_ORIGINS in wrangler.jsonc is already set to https://deepak0362002-svg.github.io
#    Exact scheme + host + port only, no path, no trailing slash.
#    Add ,http://localhost:8080 only if you also want PIN pairing from a local app server.
notepad .\wrangler.jsonc

# 4. Validate the bundle without uploading (optional), then deploy
npx wrangler deploy --dry-run --outdir dist
npx wrangler deploy
Remove-Item .\dist -Recurse -Force
```

This repo is already deployed at `https://file-drop-pairing.file-drop-worker.workers.dev`, and `SERVER_URL` in `index.html` points at it (with the `window.FILE_DROP_SERVER_URL || ...` override kept so tests can inject a local relay). `wrangler deploy` prints the live URL; if you ever deploy under a different URL, update `SERVER_URL` in `index.html` and push:

```powershell
cd C:\Users\deepa\OneDrive\Desktop\new
npm test
git add index.html README.md
git commit -m "Point app at the deployed pairing Worker"
git push
```

The service worker cache is `filedrop-v4`, so installed devices pick up the new version on the next online visit; reopen the app twice if needed. If you change `ALLOWED_ORIGINS` later, run `npx wrangler deploy` again in `worker\`.

Local Worker test (optional): run `npx wrangler dev` in `worker\` (serves `http://localhost:8787`) and either temporarily set `SERVER_URL` to that URL or add `http://localhost:8080` to `ALLOWED_ORIGINS` and use the deployed Worker from a local app server.

## Try it locally

Camera scanning, service workers and the pairing Worker need HTTPS or `localhost`. Opening `index.html` by double-click still works for offline copy/paste pairing, but not for camera, offline mode or PIN pairing (the Worker only accepts configured origins).

```powershell
# from the folder that contains index.html
npx http-server -p 8080 -c-1
# or
python -m http.server 8080
```

Then open http://localhost:8080/ in two browsers on the same Wi-Fi. For PIN pairing locally, add `http://localhost:8080` to `ALLOWED_ORIGINS` (and redeploy or use `wrangler dev` as above); offline pairing works without any server.

## GitHub Pages (live site)

The app is live at <https://deepak0362002-svg.github.io/file-drop/> from the `main` branch root of <https://github.com/deepak0362002-svg/file-drop>, with GitHub Pages set to **Deploy from a branch → `main` → `/ (root)`**. `worker\wrangler.jsonc` already lists `https://deepak0362002-svg.github.io` as the allowed origin.

To publish app changes:

```powershell
cd C:\Users\deepa\OneDrive\Desktop\new
npm test
git add -A
git commit -m "Describe the change"
git push
```

GitHub Pages rebuilds automatically; allow about a minute. All app paths are relative (`./`), so the site also works from any subfolder. If you ever host it under a different origin, add that origin to `ALLOWED_ORIGINS` in `worker\wrangler.jsonc`, redeploy the Worker, and update the GitHub Pages source location.

If you later change the app files and want installed devices to pick up the new version promptly, bump `CACHE` in `sw.js` (currently `filedrop-v4`). The fetch handler is network-first, so online visits refresh the cache anyway.

## Install it as an app (PWA)

- **Android Chrome**: open the site, tap the three-dot menu, then **Add to Home screen / Install app**.
- **Desktop Chrome / Edge**: click the install icon in the address bar, or menu → **Cast, save and share → Install page as app**.
- **iPhone/iPad (Safari)**: Share → **Add to Home Screen** (untested, see limits below).

Once installed it opens without a network connection. Offline pairing then needs both devices on the same Wi-Fi, because the connection itself is device-to-device.

## Icons

The three PNGs are already in the folder (`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`). To replace them with your own artwork:

- Supply square PNGs at exactly 192×192 and 512×512 for `purpose: "any"`.
- Supply a 512×512 PNG for `purpose: "maskable"` with the important artwork inside the centre 80% circle (the outer edge may be cropped by the launcher).
- Keep the same filenames (or update the paths in `manifest.json` and the `ASSETS` list in `sw.js`), and also update `icon-192.png` references in `index.html` (`<link rel="icon">`, `<link rel="apple-touch-icon">`).

## Limits and troubleshooting

- **Same network required for the transfer.** With no STUN/TURN servers, the two devices must be able to reach each other directly (typically the same Wi-Fi/LAN, or a phone hotspot that both join). It will not traverse carrier-grade NAT or guest-isolated Wi-Fi. The pairing Worker only relays the offer/answer; it does not carry files.
- **PIN pairing needs internet** on both devices while pairing (to reach the Worker) and needs the Worker's `ALLOWED_ORIGINS` to include the app's origin. If the network or Worker is down, the app explains the problem and offers **Retry**; **Offline pairing** still works if the two devices can reach each other.
- **Wrong or expired PIN**: a wrong PIN says so and clears the field; an expired PIN (after 5 minutes) asks Device A to create a new one. Too many wrong guesses from one IP (5 in 10 minutes) or globally (100) pauses PIN attempts for that window. A shared Wi-Fi NAT counts as one IP.
- **Check number**: sending stays disabled until both devices tap **Match**; if the numbers differ, tap **Doesn't match** and start over.
- **HTTPS required for camera and offline.** Camera permission and service workers are blocked on plain `http://` except on `localhost`.
- **Camera denied or missing**: the scanner shows why and you can always paste the code instead.
- **Large files** are sent in 16 KB chunks with backpressure and kept in memory on the receiving device until downloaded, so a 500 MB transfer needs roughly that much free RAM on the receiver. Download or clear received items afterward.
- **Interrupted connection**: unsent files stay in the sender's list and can be sent after starting a new connection. Files partially received when the link drops are discarded.
- **Tested on**: desktop Chrome (Windows) and Chrome's Android device emulation, with a local run of the Worker (`wrangler dev`). The real Cloudflare deployment, a physical handset, Safari/iOS and Firefox were not tested.

## Tests

The Playwright suite needs Google Chrome installed and the root dev dependencies installed once:

```powershell
# from the repo root
npm install
npm test
```

`npm test` runs every `tests/*.test.js` file:

- **Codec/QR/offline** (`tests/pairing.test.js`): `FD2.` encode → decode → rebuilt SDP for IPv4, IPv6 and mDNS candidates; binary layout and limits; candidate filtering and the three-candidate cap; old `FD1.` and malformed-code errors; check-number derivation; QR size/level/border/content; the numbered offline wizard (one pane per step, scan auto-advance, Copy/Share/Paste); 20-second timeout, clear reason and **Start again** on both host and guest; a real WebRTC connection plus two-way text/file transfer via offline codes between a laptop Chrome process and a Pixel 7 phone-emulated Chrome process, including the Match gate.
- **PIN pairing in the browser** (`tests/pin.test.js`): two-browser PIN pairing with automatic answer delivery, transfer gated on both sides tapping Match, text and file transfer; **Doesn't match** disconnect; wrong PIN, already-used PIN, expired PIN and recovery via Retry; Worker-down recovery that keeps the same PIN; offline guest error and Retry. A local Node relay (same `RelayCore` as the Worker) stands in for Cloudflare.
- **Relay logic** (`tests/worker.test.js`): PIN randomness/format/leading zeros/uniqueness, one joiner, one-time answer collection and deletion, 5-minute expiry plus alarm cleanup, per-IP and global guess limits with reset, origin allowlist/CORS, payload validation.

To also check the Worker bundle locally:

```powershell
cd worker
npm install
npx wrangler deploy --dry-run --outdir dist
Remove-Item .\dist -Recurse -Force
```
