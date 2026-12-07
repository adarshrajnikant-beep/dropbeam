const CONNECTION_LABELS = Object.freeze({
  waiting: 'Waiting',
  connecting: 'Connecting',
  connected: 'Connected',
  'peer-disconnected': 'Peer Disconnected',
});

export function applyConnectionState(state, elements, { hasActiveTransfer = false } = {}) {
  const label = CONNECTION_LABELS[state] ?? CONNECTION_LABELS.waiting;
  const normalizedState = CONNECTION_LABELS[state] ? state : 'waiting';
  for (const badge of [elements.connectionStatus, elements.transferConnectionStatus]) {
    badge.dataset.state = normalizedState;
  }
  elements.connectionStatusText.textContent = label;
  elements.transferConnectionStatusText.textContent = label;

  const connected = normalizedState === 'connected';
  // Keep file staging available before a peer connects. Actual sends remain
  // gated by the connection state in the queue controls.
  elements.transferPanel.hidden = false;
  elements.sendClipboardButton.disabled = !connected;
  elements.fileInput.disabled = false;
  elements.dropZone.setAttribute('aria-disabled', 'false');
  elements.dropZone.tabIndex = 0;
  elements.abortTransferButton.disabled = !connected || !hasActiveTransfer;
  return normalizedState;
}
