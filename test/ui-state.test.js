import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyConnectionState } from '../public/js/ui-state.js';

function fakeElements() {
  const badge = () => ({ dataset: {}, textContent: '' });
  return {
    connectionStatus: badge(),
    connectionStatusText: { textContent: '' },
    transferConnectionStatus: badge(),
    transferConnectionStatusText: { textContent: '' },
    transferPanel: { hidden: true },
    sendClipboardButton: { disabled: false },
    fileInput: { disabled: false },
    dropZone: {
      tabIndex: 0,
      attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
    },
    abortTransferButton: { disabled: false },
  };
}

test('both status badges stay synced while files can be staged in every connection state', () => {
  const elements = fakeElements();
  const cases = [
    ['waiting', 'Waiting', true],
    ['connecting', 'Connecting', true],
    ['connected', 'Connected', false],
    ['peer-disconnected', 'Peer Disconnected', true],
  ];

  for (const [state, label, disabled] of cases) {
    assert.equal(applyConnectionState(state, elements, { hasActiveTransfer: true }), state);
    assert.equal(elements.connectionStatus.dataset.state, state);
    assert.equal(elements.transferConnectionStatus.dataset.state, state);
    assert.equal(elements.connectionStatusText.textContent, label);
    assert.equal(elements.transferConnectionStatusText.textContent, label);
    assert.equal(elements.sendClipboardButton.disabled, disabled);
    assert.equal(elements.transferPanel.hidden, false);
    assert.equal(elements.fileInput.disabled, false);
    assert.equal(elements.dropZone.attributes['aria-disabled'], 'false');
    assert.equal(elements.dropZone.tabIndex, 0);
    assert.equal(elements.abortTransferButton.disabled, disabled);
  }
});

test('unknown UI states fall back to waiting and leave file staging available', () => {
  const elements = fakeElements();
  assert.equal(applyConnectionState('unexpected', elements), 'waiting');
  assert.equal(elements.connectionStatus.dataset.state, 'waiting');
  assert.equal(elements.transferConnectionStatus.dataset.state, 'waiting');
  assert.equal(elements.sendClipboardButton.disabled, true);
  assert.equal(elements.fileInput.disabled, false);
  assert.equal(elements.transferPanel.hidden, false);
});
