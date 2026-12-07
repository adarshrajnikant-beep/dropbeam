# Security and compliance review

**Date:** 2026-12-07  
**Scope:** `server/`, `public/`, `test/`, package configuration, `AGENTS.md`, and `docs/SPEC.md`.

## Findings and fixes

### Medium — peer-controlled file sizes could exhaust browser memory

The receiver previously accepted any safe-integer size, retained a copy of every chunk, built a `Blob`, and copied that entire blob into an `ArrayBuffer` for SHA-256. A connected peer could declare an extremely large file or trigger several full-size copies, risking a tab or browser crash.

The sender now hashes each 64 KiB slice as it sends it, so the file is read once. With a receiver-selected streaming sink, the receiver hashes chunks as it writes them and does not retain file bytes in memory; the per-chunk acknowledgement window is capped at 1 MiB. The direct-to-disk limit is 100 GiB, while the in-memory Blob fallback remains capped at 128 MiB. If a DataChannel send fails after metadata has been sent, the sender sends `file-abort` when possible so the peer can discard partial state. Tests cover large streaming metadata, sink writes without Blob assembly, one-pass Blob slicing, and cleanup after a send failure.

### Medium — signaling accepted cross-origin WebSocket pages and unlimited room probes

The signaling server previously accepted browser WebSocket requests from any origin, and create/join actions had no rate limit. It now checks the WebSocket `Origin` against the request scheme and host, or against the exact `DROPBEAM_ALLOWED_ORIGIN` deployment setting. It limits room creation and joining to 20 actions per client address per minute. `DROPBEAM_TRUST_PROXY=true` opts into the last `X-Forwarded-For` address when the deployment uses a trusted proxy that supplies that header.

Tests cover cross-origin and cross-scheme rejection, excessive create/join attempts, and the existing 64 KiB WebSocket payload limit. Requests without an `Origin` header remain allowed for non-browser clients; the address rate limit still applies.

### Medium — WebSocket and ICE event errors could escape event callbacks

Server-side WebSocket connections did not have an `error` listener, which could turn a socket error into an unhandled EventEmitter error. A late ICE candidate could also throw if signaling had closed. The server now handles socket errors and logs only the error code; the browser client catches late ICE send failures and reports them through its error callback. Tests exercise both paths.

The review also caught a callback parameter name mismatch in the new room-action limiter integration. A valid create/join request could raise a `ReferenceError` before the server sent a response. The handler parameter now matches the limiter call, and integration tests verify room creation, joining, and rate limiting.

### Low — received history and download URLs had incomplete cleanup

Received file and clipboard entries could grow without a bound. File download object URLs were revoked after a minute while their visible links stayed active. Both histories now retain at most 20 entries, removing old file entries revokes their URLs, and expired links visibly indicate that the link expired. A unit test covers history trimming and resource cleanup callbacks.

## Additional checks

- Static serving resolves and realpaths requested files under `public/`; encoded traversal is covered by an integration test.
- Filenames, clipboard text, and error messages enter the DOM through `textContent`, form control `.value`, or DOM properties. No `innerHTML` rendering of peer-controlled data was found.
- `ws` is the only runtime dependency. The frontend remains vanilla HTML, CSS, and JavaScript; tests use `node:test`; no paid service or frontend framework was added.
- CI runs `npm ci`, `node --check` over server/browser/test JavaScript, and `npm test` on pushes and pull requests.

## Remaining limits

- The 100 GiB direct-to-disk ceiling and 128 MiB in-memory fallback, plus browser-dependent hashing/storage behavior, are intentional v1 limits. Lower-end devices may fail below these ceilings; the UI reports failures and does not mark incomplete data as verified.
- WebSocket origin checks are a browser-origin defense, not authentication. Room codes remain short-lived bearer capabilities; deployments should keep HTTPS enabled and configure the canonical origin and trusted proxy settings where applicable.
- Automated WebRTC tests use mocks. A real phone-to-laptop session across different networks and browsers remains a manual deployment check.
