# DropBeam engineering challenge evidence pack

DropBeam is a zero-login phone-to-laptop app for direct peer-to-peer file and text transfer. This pack records the project across the eight lifecycle stages.

## 1. Understand

- The user problem is moving files and clipboard text between a phone and laptop without accounts, cloud uploads, or a paid service.
- The signaling server exchanges room setup, WebRTC offers, answers, and ICE candidates. File and clipboard payloads use the peer-to-peer DataChannel.
- The v1 requirements and edge cases are documented in [`../SPEC.md`](../SPEC.md): six-character room codes, 64 KiB file chunks, DataChannel backpressure, SHA-256 verification, disconnect handling, and a bounded large-file limit.

## 2. Plan

- [`../../AGENTS.md`](../../AGENTS.md) sets the stack and scope: Node.js with `ws`, vanilla browser code, no paid services, `node:test`, and task-specific changes.
- [`../SPEC.md`](../SPEC.md) is the implementation contract for the room protocol, transfer behavior, failure cases, and four-week milestone plan.
- The project separates signaling (`server/`) from transfer protocol and browser connection logic (`public/js/`).

## 3. Build

- Implemented a Node.js HTTP and WebSocket server with health endpoint, secure static file serving, fixed-length room validation, one-to-one peer rooms, payload limits, origin checks, room-action throttling, and a WebSocket heartbeat.
- Implemented a responsive, dependency-free browser interface for room creation/joining, QR sharing, file transfer, and clipboard text.
- Implemented WebRTC offer/answer/ICE negotiation and ordered DataChannel transfer. Files use 64 KiB chunks, backpressure, a 128 MiB in-memory fallback cap, and SHA-256 verification; direct-to-disk transfers support up to 50 GiB on a best-effort basis. Text and files do not pass through server storage.
- Added mobile-friendly product information, privacy and security highlights, and author/repository attribution to the page.
- Added optional four-digit room PIN protection, timed burn-after-reading text, a debounced live scratchpad, pause/resume file controls, folder queueing with relative paths, and WebRTC desktop screen sharing.

## 4. Test

- Automated unit and integration coverage uses Node.js `node:test` for signaling, rooms, WebRTC state, protocol chunking and integrity, history cleanup, QR output, and UI status transitions.
- Regression cases include oversized WebSocket payloads, cross-origin signaling, rate limits, mid-transfer cleanup, disconnect state synchronization, and the heartbeat timeout.
- Added regressions for room PIN matching, reserved-room resume, pause/resume with SHA-256 continuity, and burn/scratchpad framing.
- Run locally with `npm test`; JavaScript syntax can be checked with `find server public/js test -type f -name '*.js' -print0 | xargs -0 -n1 node --check`.

## 5. Debug

- **Transfer status mismatch:** a disconnect could leave the `02 / TRANSFER` badge showing connected. The app now routes connection-state changes through one status update path so both badges and send controls stay synchronized. A UI state regression test covers the states.
- **Render idle timeout:** an idle signaling WebSocket could be dropped by a reverse proxy after about a minute. The server now sends a ping every 25 seconds, expects pong replies, terminates unresponsive sockets, and clears the timer when the server closes.
- **Signaling loss after connection:** closing signaling previously tore down an already-open DataChannel. Signaling loss now leaves an open peer connection and connected UI intact; DataChannel close/error or failed/closed ICE state marks the peer disconnected. A WebRTC regression test covers signaling closure while a channel remains open.
- **Mobile network traversal:** default ICE configuration now includes three free public STUN endpoints; optional TURN configuration remains supported.

## 6. Review

- A repository security and edge-case review is recorded in [`review.md`](review.md).
- Review improvements include bounded transfer allocations, clean abort/disconnect handling, WebSocket payload and origin checks, room action limits, safe text rendering, history/object URL cleanup, and callback error handling.
- Limitations are explicit: WebRTC behavior varies by network/browser, in-memory downloads are limited to 128 MiB, direct-to-disk transfers are best-effort up to 50 GiB, origin checks are not authentication, and real multi-network device testing is a deployment check.

## 7. Deploy

- **Live app:** [https://dropbeam-0nd0.onrender.com](https://dropbeam-0nd0.onrender.com)
- The service serves the frontend and signaling endpoint from one Node.js process and listens on the platform-provided `PORT`.
- Production deployment should use HTTPS/WSS. Optional settings include `DROPBEAM_ALLOWED_ORIGIN` for the canonical site origin and `DROPBEAM_TRUST_PROXY=true` only when the hosting proxy supplies a trusted `X-Forwarded-For` header.
- **Author:** Adarsh Raj. Source: [github.com/adarshrajnikant-beep/dropbeam](https://github.com/adarshrajnikant-beep/dropbeam).

## 8. Automate

- [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs on every push and pull request.
- The workflow checks out the repo, installs the lockfile with `npm ci`, runs `node --check` on server/browser/test JavaScript, and runs the full `npm test` suite.
- Dependency installation and test commands are also documented in [`../../README.md`](../../README.md).
