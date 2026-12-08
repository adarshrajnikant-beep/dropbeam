# DropBeam

DropBeam moves files and plain text between a phone and a laptop with no account or login. Devices connect peer to peer through WebRTC; the signaling server coordinates the connection but does not receive file or clipboard contents.

**Built by Adarsh Raj** · [Live app](https://dropbeam-0nd0.onrender.com) · [GitHub repository](https://github.com/adarshrajnikant-beep/dropbeam)

**Contact:** [adarshrajnikant@gmail.com](mailto:adarshrajnikant@gmail.com)

## How it works

- A six-character room code pairs two devices. The Node.js `ws` server exchanges WebRTC offers, answers, and ICE candidates.
- Files and clipboard text travel on an ordered, reliable WebRTC DataChannel. Files are streamed in 64 KiB chunks with bounded receiver acknowledgements, DataChannel backpressure, and incremental SHA-256 verification.
- With a receiver-selected save-to-disk destination, transfers up to 50 GiB (53.7 GB) are supported on a best-effort basis without retaining the file in memory. The Blob download fallback is limited to 128 MiB; larger files need a browser with the File System Access API.
- Power features include sequential multi-file queues, live speed and ETA, per-session transfer history, light/dark theme, camera QR scanning where supported, toast alerts, and optional chimes.
- Connected peers exchange a small DataChannel keepalive every 15 seconds. If signaling briefly drops, DropBeam reconnects and resumes the same temporary room session; either device can end it with **Disconnect / Leave Room**.
- Standout tools include optional four-digit room PINs, 15-second burn-after-reading text, a live shared scratchpad, pause/resume file sending, folder selection with relative paths, and desktop screen sharing.
- STUN helps peers connect directly. If a network requires relay, optional TURN can be configured; TURN may carry the transfer traffic.

## Run locally

Use Node.js 22 or newer.

```sh
npm install
npm start
```

Open `http://localhost:3000` on both devices, create a room on one, and join with its code or QR link on the other. The server listens on `PORT` when set and otherwise uses port 3000. `http://localhost` works for development; deploy behind HTTPS so browsers can use secure clipboard access and `wss` signaling.

Run the unit and integration tests with:

```sh
npm test
```

The checks use Node.js's built-in `node:test` runner.

## Optional TURN and deployment

The default ICE configuration uses free public Google STUN servers. To add TURN, configure `globalThis.DROPBEAM_TURN_CONFIG` in `public/js/turn-config.js` with an array of standard WebRTC ICE server objects. TURN credentials are delivered to browsers, so use short-lived credentials and avoid committing long-lived secrets.

The app is a single Node.js service that serves `public/` and handles WebSocket signaling. It can run on Render, Railway, Fly.io, or another Node host that supports WebSockets. Set `PORT` from the platform, enable HTTPS/WSS at the platform proxy, and set `DROPBEAM_ALLOWED_ORIGIN` to the exact canonical public origin (for example, `https://dropbeam.example`) when the host supports custom environment variables. Serve the frontend and signaling endpoint from the same public origin. The server limits room creation and joining to 20 actions per client address per minute. If deployed behind a trusted proxy that sets `X-Forwarded-For`, set `DROPBEAM_TRUST_PROXY=true` so this limit uses client addresses instead of the proxy address.

CI runs on pushes and pull requests. It installs the lockfile dependencies with `npm ci`, checks JavaScript syntax, and runs `npm test`.
