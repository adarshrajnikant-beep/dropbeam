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
  elements.transferPanel.hidden = !connected && normalizedState !== 'peer-disconnected';
  elements.sendClipboardButton.disabled = !connected;
  elements.fileInput.disabled = !connected;
  elements.dropZone.setAttribute('aria-disabled', String(!connected));
  elements.dropZone.tabIndex = connected ? 0 : -1;
  elements.abortTransferButton.disabled = !connected || !hasActiveTransfer;
  return normalizedState;
}
