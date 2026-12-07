# DropBeam v1 specification

DropBeam is a zero-login web app for transferring files and text clipboard content between a phone and a laptop. The signaling service helps peers connect; transfer payloads move directly between peers.

## Architecture

### Signaling server

- Run a Node.js server using `ws` for WebSocket signaling.
- Peers join a one-to-one room using a fixed-length, six-character uppercase room code from an unambiguous alphabet (`A-Z`, `2-9`, excluding `I`, `O`, `0`, and `1`). Reject malformed codes and unknown rooms with a clear client-visible error.
- Use the signaling socket only to create/join rooms and exchange WebRTC session descriptions (offer/answer) and ICE candidates. Do not send file or clipboard payloads through the server.
- A room has at most two connected peers. Reject an additional peer with a clear “room full” error; do not replace either current peer.
- Limit each client address to 20 room create/join actions per minute to slow room-code guessing and room spam. Behind a trusted proxy, configure the server to use its forwarded client address.
- On peer or signaling disconnect, notify the other peer when possible and remove the disconnected peer and room state. No account or persistent room data is required.

### WebRTC connection and payloads

- Use WebRTC ICE with STUN and optional, operator-configured TURN. No paid service is required by the architecture; without a reachable TURN relay, some restrictive networks may fail to connect.
- Once connected, exchange files and text clipboard payloads over an ordered, reliable `RTCDataChannel`. The signaling server must not relay these payloads.
- Clipboard scope is plain text. Use browser clipboard APIs when permission and platform support allow; provide a manual copy/paste fallback.
- The browser UI must show connection and transfer states, progress, completion, and actionable errors.

## File transfer protocol

### Start and framing

1. The sender creates a unique transfer ID and sends a JSON `file-meta` control message before its binary data. The message includes `transferId`, `filename`, `mimeType`, `size` (total bytes), `chunkSize`, `chunkCount`, and `sha256` (lowercase hexadecimal digest of the complete file).
2. The v1 chunk size is 64 KiB (65,536 bytes). Send file bytes as binary DataChannel messages in order. Every chunk except the final chunk is exactly 64 KiB; the final chunk contains the remaining bytes. A zero-byte file has zero chunks.
3. The receiver validates the metadata and expected byte/chunk counts, then associates binary messages with the active transfer. Because the channel is ordered and reliable, no per-chunk sequence header is needed in v1. Send a JSON `file-complete` control message with the transfer ID after all chunks.
4. The receiver verifies the received length and SHA-256 digest before reporting success or exposing the completed file. A mismatch fails the transfer and reports an integrity error.
5. Use JSON control messages for `file-meta`, `file-complete`, `file-abort`, and `clipboard-text`; use binary messages only for file chunks. A `file-abort` contains the transfer ID and an optional reason. A `clipboard-text` message contains a `text` string. Ignore or reject malformed, out-of-order, or unexpected messages with a transfer error and clean up that transfer.

### Backpressure and memory

- Set the DataChannel `bufferedAmountLowThreshold` to 256 KiB. The sender must pause adding chunks when `bufferedAmount` reaches or exceeds 1 MiB, and resume after the low-buffer event brings it below the low threshold.
- Process chunks incrementally and avoid building an additional full-size concatenated copy of a file where browser APIs allow. Keep progress based on bytes sent/received.
- Files larger than 100 MB are supported on a best-effort basis up to the v1 hard limit of 128 MiB (134,217,728 bytes). Reject larger files before hashing or buffering them and report the limit clearly. Browser storage or memory limits can still prevent completion below the cap; do not promise resumability or universal completion for very large files.

## Failures and edge cases

- **Disconnect mid-transfer:** Mark the active transfer failed, discard partial received data, release resources, and allow the user to restart from the beginning. V1 does not resume transfers.
- **Files over 100 MB:** Continue using chunks and backpressure up to 128 MiB. Reject larger transfers before allocation. If the browser cannot safely buffer, hash, or save an allowed file, stop cleanly, release partial buffers, report the limit, and leave no partial file presented as complete.
- **Invalid room code:** Reject codes that do not match the six-character alphabet and show a useful validation message. A well-formed code with no active room must also produce a clear not-found/expired-room result.
- **Duplicate peers:** Permit only two peers per room. Reject a third peer without disconnecting or replacing either existing peer.
- **Peer connection failure:** Surface a connection error and let users retry or create/join a room again. Do not report a transfer as started until the DataChannel is open.
- **Malformed or inconsistent transfer data:** Reject invalid metadata, data exceeding the declared size, incorrect chunk counts, hash mismatch, or unexpected control messages. Clean up the affected transfer and show an error.
- **Clipboard unavailable or denied:** Keep manual copy/paste available and explain that automatic clipboard access was unavailable.

## Four-week challenge plan

| Week | Lifecycle stages | Milestone and acceptance checkpoint |
|---|---|---|
| 1 | **Understand**, **Plan** | Confirm phone/laptop browser targets, user flow, protocol, and threat boundaries. Produce the agreed spec and task breakdown. Checkpoint: team can describe which service handles signaling and where payloads travel. |
| 2 | **Build** | Implement the signaling-room flow, WebRTC connection, basic UI, and single-file plus text clipboard transfers. Checkpoint: two supported browsers can connect and exchange a small file and text over the DataChannel. |
| 3 | **Test**, **Debug**, **Review** | Add `node:test` unit and integration coverage; exercise room validation, duplicate peers, protocol framing, backpressure, integrity, disconnect cleanup, and large-file failure handling. Fix findings and review scope, privacy, and error messages. Checkpoint: required tests pass and known browser/network limits are documented. |
| 4 | **Deploy**, **Automate** | Deploy the signaling service and static frontend using non-paid infrastructure, configure optional TURN if available, and automate checks/deployment steps. Checkpoint: a clean deployment supports the documented flow, health and failure behavior are checked, and a repeatable release procedure is recorded. |

## Verification expectations

Use Node.js's built-in `node:test` runner for mandatory unit and integration tests. At minimum, cover room-code validation and room capacity; signaling offer/answer and ICE exchange; metadata and chunk validation; sender backpressure pause/resume; successful and failed SHA-256 checks; disconnect cleanup; and clear large-file/browser-limit failures. Add a browser-level manual check for phone-to-laptop file and text clipboard transfer, since `node:test` alone cannot validate browser permission and device behavior.
