# DropBeam project rules

## Project stack

- Build the signaling server with Node.js and the `ws` WebSocket library.
- Build the frontend with vanilla JavaScript, HTML, and CSS. Do not add a frontend framework without an explicit project decision.
- Do not depend on external paid services. Free STUN may be used; TURN must be optional and configurable.

## Tests

- Every behavior change must include relevant unit and integration tests using Node.js's built-in `node:test` runner.
- Keep tests runnable through documented Node.js commands and avoid introducing a test framework unless the project explicitly adopts one.
- Do not mark a task complete until its required tests pass, or clearly report why they could not be run.

## Task scope

- Follow the scope and acceptance criteria stated for the current task.
- Keep each change limited to that task. Do not add unrelated features, dependencies, refactors, or formatting churn.
- If implementation requires a change outside the stated scope, explain the need and update the task criteria before proceeding.

## Product and architecture

- DropBeam is a zero-login, phone-to-laptop transfer app. File and clipboard content must travel directly between peers over WebRTC DataChannels; the signaling server only coordinates connections.
- Keep payloads private from the signaling service. Do not add accounts or paid-service requirements without an explicit project decision.
- Follow `docs/SPEC.md` for v1 behavior. If implementation and the spec disagree, flag the mismatch rather than silently choosing a new protocol.
