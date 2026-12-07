import { ChunkedReceiver, MESSAGE_TYPES } from './protocol.js';
import { trimHistory } from './history.js';
import { encodeQrMatrix } from './qr.js';
import { applyConnectionState } from './ui-state.js';
import { WebRtcClient } from './webrtc.js';

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

const elements = Object.fromEntries([
  'connectionStatus', 'connectionStatusText', 'errorBanner', 'errorMessage', 'dismissError',
  'createRoomButton', 'joinForm', 'joinRoomButton', 'roomCodeInput', 'sharePanel',
  'roomCodeDisplay', 'copyCodeButton', 'shareUrlInput', 'copyLinkButton', 'waitingHint', 'qrCode',
  'transferPanel', 'transferConnectionStatus', 'transferConnectionStatusText', 'dropZone', 'fileInput', 'fileTransfer', 'fileName', 'fileMeta',
  'abortTransferButton', 'progressBar', 'transferStatus', 'transferSpeed', 'fileNotice',
  'receivedFiles', 'clipboardInput', 'sendClipboardButton', 'receivedClipboard',
].map((id) => [id, document.getElementById(id)]));

let client;
let receiver;
let activeTransferDirection;
let transferStartedAt;
let currentReceiveMetadata;

function showError(error) {
  elements.errorMessage.textContent = error?.message || String(error || 'Something went wrong.');
  elements.errorBanner.hidden = false;
}

function clearError() {
  elements.errorBanner.hidden = true;
  elements.errorMessage.textContent = '';
}

function setStatus(state) {
  state = applyConnectionState(state, elements, { hasActiveTransfer: Boolean(activeTransferDirection) });

  if (state === 'connected') {
    elements.waitingHint.textContent = 'Connected. Your devices can now send files and text directly.';
  } else if (state === 'peer-disconnected') {
    elements.waitingHint.textContent = 'The other device disconnected. Create or join a room to connect again.';
    receiver?.disconnect();
    currentReceiveMetadata = undefined;
    activeTransferDirection = undefined;
    elements.fileTransfer.hidden = true;
    elements.fileNotice.textContent = 'The peer disconnected. Any partial file data was discarded.';
  } else if (state === 'connecting') {
    elements.waitingHint.textContent = 'Connecting to the other device…';
  } else if (elements.sharePanel.hidden === false) {
    elements.waitingHint.textContent = 'Room is ready. Keep this page open while your other device joins.';
  }
}

function makeRoomCode() {
  const random = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(random, (byte) => ROOM_ALPHABET[byte % ROOM_ALPHABET.length]).join('');
}

function makeJoinUrl(roomCode) {
  const url = new URL('/', window.location.href);
  url.searchParams.set('room', roomCode);
  return url.toString();
}

function displayQr(text) {
  elements.qrCode.replaceChildren();
  try {
    const matrix = encodeQrMatrix(text);
    const quietZone = 4;
    const size = matrix.length + quietZone * 2;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Scan this QR code to join the DropBeam room');
    svg.setAttribute('shape-rendering', 'crispEdges');
    const background = document.createElementNS(svg.namespaceURI, 'rect');
    background.setAttribute('width', String(size));
    background.setAttribute('height', String(size));
    background.setAttribute('fill', '#ffffff');
    svg.append(background);

    const path = document.createElementNS(svg.namespaceURI, 'path');
    const darkModules = [];
    matrix.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) darkModules.push(`M${x + quietZone} ${y + quietZone}h1v1h-1z`);
    }));
    path.setAttribute('d', darkModules.join(''));
    path.setAttribute('fill', '#17283a');
    svg.append(path);
    elements.qrCode.append(svg);
  } catch (error) {
    elements.qrCode.textContent = 'QR unavailable for this link';
    showError(error);
  }
}

function showRoomDetails(roomCode) {
  const joinUrl = makeJoinUrl(roomCode);
  elements.roomCodeDisplay.textContent = roomCode;
  elements.shareUrlInput.value = joinUrl;
  elements.sharePanel.hidden = false;
  displayQr(joinUrl);
}

async function copyText(text, inputToSelect, button) {
  try {
    await navigator.clipboard.writeText(text);
    if (button) showTemporaryLabel(button, 'Copied');
    return true;
  } catch {
    if (inputToSelect) {
      inputToSelect.focus();
      inputToSelect.select();
    }
    showError(new Error('Automatic copying is unavailable. The text is selected so you can copy it manually.'));
    return false;
  }
}

function showTemporaryLabel(button, label) {
  const original = button.textContent;
  button.textContent = label;
  window.setTimeout(() => { button.textContent = original; }, 1300);
}

function createClient() {
  client?.close();
  receiver?.disconnect();
  activeTransferDirection = undefined;
  receiver = new ChunkedReceiver({ onProgress: updateReceiveProgress });
  client = new WebRtcClient({
    onStatus: setStatus,
    onError: showError,
    onRoom: showRoomDetails,
    onDataChannel: () => {
      elements.transferPanel.hidden = false;
      setStatus('connected');
    },
    onData: handlePeerData,
  });
  return client;
}

async function joinOrCreate(action, roomCode) {
  clearError();
  const current = createClient();
  elements.createRoomButton.disabled = true;
  elements.joinRoomButton.disabled = true;
  try {
    if (action === 'create') await current.createRoom(roomCode);
    else await current.joinRoom(roomCode);
  } catch (error) {
    setStatus('waiting');
    showError(error);
    current.close();
  } finally {
    elements.createRoomButton.disabled = false;
    elements.joinRoomButton.disabled = false;
  }
}

function normalizeRoomCode(value) {
  return value.trim().toUpperCase();
}

function bytesLabel(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function speedLabel(bytes, startedAt) {
  const seconds = Math.max((performance.now() - startedAt) / 1000, 0.1);
  const rate = bytes / seconds;
  return `${bytesLabel(rate)}/s`;
}

function showProgress({ bytes, total, direction }) {
  const percentage = total === 0 ? 100 : Math.min(100, Math.round((bytes / total) * 100));
  elements.fileTransfer.hidden = false;
  elements.progressBar.style.width = `${percentage}%`;
  elements.progressBar.parentElement.setAttribute('aria-valuenow', String(percentage));
  elements.transferStatus.textContent = `${direction === 'send' ? 'Sending' : 'Receiving'} · ${bytesLabel(bytes)} of ${bytesLabel(total)}`;
  elements.transferSpeed.textContent = speedLabel(bytes, transferStartedAt);
}

function updateReceiveProgress(progress) {
  if (!currentReceiveMetadata || !progress || activeTransferDirection === 'send') return;
  activeTransferDirection = 'receive';
  if (progress.receivedBytes === 0) transferStartedAt = performance.now();
  elements.fileName.textContent = currentReceiveMetadata.filename;
  elements.fileMeta.textContent = `${bytesLabel(progress.totalSize)} · incoming`;
  elements.abortTransferButton.hidden = true;
  showProgress({ bytes: progress.receivedBytes, total: progress.totalSize, direction: 'receive' });
}

function addReceivedFile({ filename, blob }) {
  const objectUrl = URL.createObjectURL(blob);
  const card = document.createElement('div');
  card.className = 'received-file';
  card.dataset.objectUrl = objectUrl;
  const main = document.createElement('div');
  main.className = 'received-file-main';
  const name = document.createElement('strong');
  name.textContent = filename;
  const description = document.createElement('span');
  description.textContent = `${bytesLabel(blob.size)} · downloaded`;
  main.append(name, description);
  const verified = document.createElement('span');
  verified.className = 'verified-badge';
  verified.textContent = '✓ SHA-256 verified';
  const download = document.createElement('a');
  download.className = 'button button-small button-secondary';
  download.href = objectUrl;
  download.download = filename || 'dropbeam-file';
  download.textContent = 'Download';
  card.append(main, verified, download);
  elements.receivedFiles.prepend(card);
  trimHistory(elements.receivedFiles, 20, (oldest) => {
    if (oldest.dataset.objectUrl) URL.revokeObjectURL(oldest.dataset.objectUrl);
  });

  const automaticDownload = document.createElement('a');
  automaticDownload.href = objectUrl;
  automaticDownload.download = filename || 'dropbeam-file';
  automaticDownload.className = 'download-trigger';
  document.body.append(automaticDownload);
  automaticDownload.click();
  automaticDownload.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
    if (download.isConnected) {
      download.removeAttribute('href');
      download.removeAttribute('download');
      download.textContent = 'Download link expired';
      download.classList.add('download-expired');
      download.setAttribute('aria-disabled', 'true');
    }
  }, 60_000);
  elements.fileNotice.textContent = `${filename} received and verified. Use Download if your browser did not start it automatically.`;
  elements.fileTransfer.hidden = true;
  activeTransferDirection = undefined;
  currentReceiveMetadata = undefined;
}

function addReceivedClipboard(message) {
  elements.receivedClipboard.querySelector('.empty-state')?.remove();
  const item = document.createElement('article');
  item.className = 'clipboard-item';
  const textArea = document.createElement('textarea');
  textArea.readOnly = true;
  textArea.value = message.text;
  textArea.setAttribute('aria-label', 'Text received from the other device');
  const footer = document.createElement('div');
  footer.className = 'clipboard-item-footer';
  const status = document.createElement('span');
  status.textContent = 'Received text';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'button button-small button-secondary';
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    await copyText(message.text, textArea, copy);
  });
  footer.append(status, copy);
  item.append(textArea, footer);
  elements.receivedClipboard.prepend(item);
  trimHistory(elements.receivedClipboard, 20);
}

async function handlePeerData(data) {
  let parsedControl;
  if (typeof data === 'string') {
    try { parsedControl = JSON.parse(data); } catch { parsedControl = undefined; }
  }
  if (parsedControl?.type === MESSAGE_TYPES.FILE_META) {
    currentReceiveMetadata = parsedControl;
    elements.fileNotice.textContent = '';
    elements.fileName.textContent = parsedControl.filename;
    elements.fileMeta.textContent = `${bytesLabel(parsedControl.size)} · incoming`;
    elements.abortTransferButton.hidden = true;
  }
  let result;
  try {
    result = await receiver.handle(data);
  } catch (error) {
    if (activeTransferDirection === 'receive' || parsedControl?.type === MESSAGE_TYPES.FILE_META) {
      currentReceiveMetadata = undefined;
      activeTransferDirection = undefined;
      elements.fileTransfer.hidden = true;
      elements.fileNotice.textContent = `Transfer failed: ${error.message}`;
    }
    throw error;
  }
  if (result?.blob instanceof Blob) {
    addReceivedFile(result);
  } else if (result?.type === MESSAGE_TYPES.CLIPBOARD_TEXT) {
    addReceivedClipboard(result);
  } else if (parsedControl?.type === MESSAGE_TYPES.FILE_ABORT) {
    currentReceiveMetadata = undefined;
    activeTransferDirection = undefined;
    elements.fileTransfer.hidden = true;
    elements.fileNotice.textContent = parsedControl.reason || 'The sender cancelled this transfer.';
  }
}

async function sendSelectedFile(file) {
  if (!file || !client?.isConnected || activeTransferDirection) return;
  clearError();
  activeTransferDirection = 'send';
  transferStartedAt = performance.now();
  elements.fileNotice.textContent = '';
  elements.fileTransfer.hidden = false;
  elements.abortTransferButton.hidden = false;
  elements.fileName.textContent = file.name;
  elements.fileMeta.textContent = `${bytesLabel(file.size)} · preparing SHA-256`;
  elements.progressBar.style.width = '0%';
  elements.progressBar.parentElement.setAttribute('aria-valuenow', '0');
  elements.abortTransferButton.disabled = false;
  try {
    await client.sendFile(file, {
      onProgress: ({ sentBytes, totalSize }) => {
        if (activeTransferDirection !== 'send') return;
        showProgress({ bytes: sentBytes, total: totalSize, direction: 'send' });
      },
    });
    elements.progressBar.style.width = '100%';
    elements.progressBar.parentElement.setAttribute('aria-valuenow', '100');
    elements.transferStatus.textContent = 'Sent · SHA-256 included';
    elements.transferSpeed.textContent = '';
    elements.fileNotice.textContent = `${file.name} sent. The receiver verifies its SHA-256 digest before download.`;
  } catch (error) {
    if (error.message !== 'Transfer cancelled by sender.') showError(error);
    elements.transferStatus.textContent = 'Transfer stopped';
  } finally {
    activeTransferDirection = undefined;
    elements.abortTransferButton.disabled = true;
    elements.fileInput.value = '';
  }
}

elements.dismissError.addEventListener('click', clearError);
elements.createRoomButton.addEventListener('click', () => {
  const roomCode = makeRoomCode();
  elements.roomCodeInput.value = roomCode;
  void joinOrCreate('create', roomCode);
});
elements.roomCodeInput.addEventListener('input', () => {
  elements.roomCodeInput.value = normalizeRoomCode(elements.roomCodeInput.value).replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 6);
});
elements.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const roomCode = normalizeRoomCode(elements.roomCodeInput.value);
  if (!ROOM_CODE_PATTERN.test(roomCode)) {
    showError(new Error('Enter a valid six-character room code.'));
    return;
  }
  elements.roomCodeInput.value = roomCode;
  void joinOrCreate('join', roomCode);
});
elements.copyCodeButton.addEventListener('click', () => {
  void copyText(elements.roomCodeDisplay.textContent, elements.roomCodeInput, elements.copyCodeButton);
});
elements.copyLinkButton.addEventListener('click', () => {
  void copyText(elements.shareUrlInput.value, elements.shareUrlInput, elements.copyLinkButton);
});
elements.fileInput.addEventListener('change', () => void sendSelectedFile(elements.fileInput.files?.[0]));
elements.dropZone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    elements.fileInput.click();
  }
});
for (const eventName of ['dragenter', 'dragover']) {
  elements.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    elements.dropZone.classList.add('dragging');
  });
}
for (const eventName of ['dragleave', 'drop']) {
  elements.dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    elements.dropZone.classList.remove('dragging');
  });
}
elements.dropZone.addEventListener('drop', (event) => void sendSelectedFile(event.dataTransfer?.files?.[0]));
elements.abortTransferButton.addEventListener('click', () => {
  if (activeTransferDirection === 'send') client?.abortFileTransfer('Transfer cancelled by sender.');
});
elements.sendClipboardButton.addEventListener('click', () => {
  clearError();
  try {
    client?.sendClipboardText(elements.clipboardInput.value);
    elements.clipboardInput.value = '';
  } catch (error) {
    showError(error);
  }
});

const requestedRoom = new URLSearchParams(window.location.search).get('room');
if (requestedRoom) {
  const roomCode = normalizeRoomCode(requestedRoom);
  elements.roomCodeInput.value = roomCode;
  if (ROOM_CODE_PATTERN.test(roomCode)) void joinOrCreate('join', roomCode);
  else showError(new Error('This link has an invalid room code.'));
}
