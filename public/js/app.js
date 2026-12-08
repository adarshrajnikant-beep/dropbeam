import {
  ChunkedReceiver,
  MAX_IN_MEMORY_TRANSFER_SIZE,
  MESSAGE_TYPES,
} from './protocol.js';
import { trimHistory } from './history.js';
import { encodeQrMatrix } from './qr.js';
import { applyConnectionState } from './ui-state.js';
import { WebRtcClient } from './webrtc.js';

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

const elements = Object.fromEntries([
  'connectionStatus', 'connectionStatusText', 'errorBanner', 'errorMessage', 'dismissError',
  'createRoomButton', 'createRoomPinInput', 'joinRoomPinInput', 'joinForm', 'joinRoomButton', 'roomCodeInput', 'sharePanel', 'leaveRoomButton',
  'roomCodeDisplay', 'copyCodeButton', 'shareUrlInput', 'copyLinkButton', 'waitingHint', 'qrCode',
  'transferPanel', 'transferConnectionStatus', 'transferConnectionStatusText', 'dropZone', 'fileInput', 'fileTransfer', 'fileName', 'fileMeta',
  'abortTransferButton', 'pauseTransferButton', 'progressBar', 'transferStatus', 'transferSpeed', 'fileNotice',
  'receivedFiles', 'clipboardInput', 'sendClipboardButton', 'receivedClipboard',
  'burnAfterReadingToggle', 'folderInput', 'selectFolderButton', 'scratchpadInput', 'copyScratchpadButton', 'clearScratchpadButton',
  'shareScreenButton', 'screenShareCard', 'screenPreview', 'stopScreenShareButton',
  'themeToggle', 'soundToggle', 'scanQrButton', 'stopScanButton', 'qrVideo',
  'fileQueue', 'fileQueueList', 'selectedFilesSummary', 'sendSelectedFilesButton', 'clearSelectedFilesButton',
  'saveToDiskButton', 'saveToDiskHint', 'transferHistory', 'toastRegion',
  'infoDialog', 'infoDialogTitle', 'infoDialogContent', 'closeInfoDialog',
].map((id) => [id, document.getElementById(id)]));

let client;
let receiver;
let activeTransferDirection;
let transferStartedAt;
let currentReceiveMetadata;
let sendQueue = [];
let queueRunning = false;
let nextQueueId = 1;
let pendingDiskWriter;
let pendingIncomingMetadata;
let dialogTrigger;
let scannerStream;
let scannerFrame;
let soundEnabled = false;
let audioContext;
let lastConnectionState = 'waiting';
try { soundEnabled = localStorage.getItem('dropbeam-sound') === 'on'; } catch { /* Storage may be disabled. */ }

function initTheme() {
  let savedTheme;
  try { savedTheme = localStorage.getItem('dropbeam-theme'); } catch { /* Storage may be disabled. */ }
  const theme = ['light', 'dark'].includes(savedTheme)
    ? savedTheme
    : (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme;
  updateThemeButton();
}

function updateThemeButton() {
  const dark = document.documentElement.dataset.theme === 'dark';
  elements.themeToggle.textContent = dark ? '☼' : '◐';
  elements.themeToggle.setAttribute('aria-label', `Switch to ${dark ? 'light' : 'dark'} mode`);
  elements.themeToggle.setAttribute('aria-pressed', String(dark));
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#121b26' : '#f3f7fb');
}

function setSoundButton() {
  elements.soundToggle.setAttribute('aria-pressed', String(soundEnabled));
  elements.soundToggle.setAttribute('aria-label', soundEnabled ? 'Mute notification sounds' : 'Enable notification sounds');
  elements.soundToggle.textContent = soundEnabled ? '♪' : '♪̸';
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  elements.toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), 3200);
}

function playChime() {
  if (!soundEnabled) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    audioContext ||= new AudioContextClass();
    if (audioContext.state === 'suspended') void audioContext.resume();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = 660;
    gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.035, audioContext.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.16);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + 0.17);
  } catch { /* Audio is optional and may be blocked by browser policy. */ }
}

function notify(message, { chime = false } = {}) {
  showToast(message);
  if (chime) playChime();
}

function addHistoryEntry({ direction, filename, size, shaStatus }) {
  elements.transferHistory.querySelector('.history-empty')?.remove();
  const item = document.createElement('li');
  item.className = 'history-item';
  item.dataset.status = shaStatus;
  const detail = document.createElement('strong');
  detail.textContent = `${direction} · ${filename}`;
  const status = document.createElement('span');
  status.textContent = `${bytesLabel(size)} · ${shaStatus}`;
  item.append(detail, status);
  elements.transferHistory.prepend(item);
  while (elements.transferHistory.children.length > 50) elements.transferHistory.lastElementChild.remove();
}

initTheme();
setSoundButton();
setStatus('waiting');
if (
  'serviceWorker' in navigator
  && (location.protocol === 'https:' || location.hostname === 'localhost')
) {
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}
elements.saveToDiskButton.hidden = typeof window.showSaveFilePicker !== 'function';
elements.saveToDiskHint.hidden = elements.saveToDiskButton.hidden;

function showError(error) {
  elements.errorMessage.textContent = error?.message || String(error || 'Something went wrong.');
  elements.errorBanner.hidden = false;
}

function clearError() {
  elements.errorBanner.hidden = true;
  elements.errorMessage.textContent = '';
}

function setStatus(state) {
  const previousState = lastConnectionState;
  state = applyConnectionState(state, elements, { hasActiveTransfer: Boolean(activeTransferDirection) });
  lastConnectionState = state;
  renderQueue();

  if (state === 'connected') {
    elements.waitingHint.textContent = 'Connected. Your devices can now send files and text directly.';
    if (previousState !== 'connected') notify('Peer connected.', { chime: true });
    void processSendQueue();
  } else if (state === 'peer-disconnected') {
    elements.waitingHint.textContent = 'The other device disconnected. Create or join a room to connect again.';
    receiver?.disconnect();
    if (pendingDiskWriter) void Promise.resolve(pendingDiskWriter.abort?.()).catch(() => {});
    pendingDiskWriter = undefined;
    pendingIncomingMetadata = undefined;
    elements.saveToDiskButton.textContent = 'Save next incoming file to disk';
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
    onRemoteStream: (stream) => {
      elements.screenPreview.srcObject = stream;
      elements.screenShareCard.hidden = false;
    },
    onDataChannel: () => {
      elements.transferPanel.hidden = false;
      setStatus('connected');
    },
    onData: handlePeerData,
  });
  return client;
}

async function joinOrCreate(action, roomCode, pin) {
  clearError();
  const current = createClient();
  elements.createRoomButton.disabled = true;
  elements.joinRoomButton.disabled = true;
  try {
    if (action === 'create') await current.createRoom(roomCode, pin);
    else await current.joinRoom(roomCode, pin);
  } catch (error) {
    setStatus('waiting');
    showError(error);
    current.close();
  } finally {
    elements.createRoomButton.disabled = false;
    elements.joinRoomButton.disabled = false;
  }
}

function leaveRoom() {
  client?.close();
  client = undefined;
  receiver?.disconnect();
  receiver = undefined;
  currentReceiveMetadata = undefined;
  pendingIncomingMetadata = undefined;
  activeTransferDirection = undefined;
  elements.sharePanel.hidden = true;
  elements.fileTransfer.hidden = true;
  elements.abortTransferButton.hidden = false;
  elements.pauseTransferButton.hidden = true;
  elements.roomCodeInput.value = '';
  try { history.replaceState(null, '', window.location.pathname); } catch { /* The explicit leave still succeeds. */ }
  setStatus('waiting');
  showToast('You left the room.');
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

function speedEtaLabel(bytes, total, startedAt) {
  const seconds = Math.max((performance.now() - startedAt) / 1000, 0.1);
  const rate = bytes / seconds;
  const speed = rate >= 1024 * 1024
    ? `${(rate / (1024 * 1024)).toFixed(1)} MB/s`
    : `${Math.max(1, rate / 1024).toFixed(0)} KB/s`;
  const remainingSeconds = rate > 0 ? Math.ceil(Math.max(0, total - bytes) / rate) : 0;
  const eta = remainingSeconds >= 3600
    ? `${Math.floor(remainingSeconds / 3600)}h ${Math.floor((remainingSeconds % 3600) / 60)}m left`
    : remainingSeconds >= 60
      ? `${Math.floor(remainingSeconds / 60)}m ${remainingSeconds % 60}s left`
      : `${remainingSeconds}s left`;
  return `${speed} · ${eta}`;
}

function showProgress({ bytes, total, direction }) {
  const percentage = total === 0 ? 100 : Math.min(100, Math.round((bytes / total) * 100));
  elements.fileTransfer.hidden = false;
  elements.progressBar.style.width = `${percentage}%`;
  elements.progressBar.parentElement.setAttribute('aria-valuenow', String(percentage));
  elements.transferStatus.textContent = `${direction === 'send' ? 'Sending' : 'Receiving'} · ${bytesLabel(bytes)} of ${bytesLabel(total)}`;
  elements.transferSpeed.textContent = speedEtaLabel(bytes, total, transferStartedAt);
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
  addHistoryEntry({ direction: 'Received', filename, size: blob.size, shaStatus: 'Verified' });
  notify(`${filename} received. SHA-256 verified.`, { chime: true });
  elements.fileTransfer.hidden = true;
  activeTransferDirection = undefined;
  currentReceiveMetadata = undefined;
  void processSendQueue();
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
    if (await copyText(message.text, textArea, copy)) notify('Clipboard text copied.', { chime: true });
  });
  footer.append(status, copy);
  if (message.burnAfterSeconds === 15) {
    const wipe = document.createElement('button');
    wipe.type = 'button';
    wipe.className = 'button button-small button-secondary';
    wipe.textContent = 'Wipe now';
    const deadline = Date.now() + 15_000;
    const updateCountdown = () => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      status.textContent = seconds ? `Self-destructs in ${seconds}s…` : 'Wiped';
      if (!seconds) {
        textArea.value = '';
        message.text = '';
        wipe.disabled = true;
        clearInterval(timer);
      }
    };
    const timer = setInterval(updateCountdown, 250);
    wipe.addEventListener('click', () => {
      clearInterval(timer);
      textArea.value = '';
      message.text = '';
      status.textContent = 'Wiped';
      wipe.disabled = true;
    });
    footer.append(wipe);
    updateCountdown();
  }
  item.append(textArea, footer);
  elements.receivedClipboard.prepend(item);
  trimHistory(elements.receivedClipboard, 20);
  notify('Text received from your peer.');
}

async function handlePeerData(data) {
  let parsedControl;
  if (typeof data === 'string') {
    try { parsedControl = JSON.parse(data); } catch { parsedControl = undefined; }
  }
  if ([MESSAGE_TYPES.FILE_READY, MESSAGE_TYPES.FILE_CHUNK_ACK].includes(parsedControl?.type)) {
    client?.handleFileControl(parsedControl);
    return;
  }
  if ([MESSAGE_TYPES.FILE_PAUSE, MESSAGE_TYPES.FILE_RESUME].includes(parsedControl?.type)) {
    client?.handleFileControl(parsedControl);
    return;
  }
  if (parsedControl?.type === MESSAGE_TYPES.FILE_ABORT && client?.handleFileControl(parsedControl)) return;

  if (parsedControl?.type === MESSAGE_TYPES.FILE_META) {
    const writer = pendingDiskWriter;
    pendingDiskWriter = undefined;
    if (parsedControl.size > MAX_IN_MEMORY_TRANSFER_SIZE && !writer) {
      if (typeof window.showSaveFilePicker !== 'function') {
        const reason = 'This file is larger than 128 MiB. This browser does not support direct-to-disk saving.';
        client?.sendFileControl({ type: MESSAGE_TYPES.FILE_ABORT, transferId: parsedControl.transferId, reason });
        showError(new Error(reason));
        return;
      }
      pendingIncomingMetadata = parsedControl;
      currentReceiveMetadata = parsedControl;
      activeTransferDirection = 'receive';
      elements.fileTransfer.hidden = false;
      elements.fileName.textContent = parsedControl.filename;
      elements.fileMeta.textContent = `${bytesLabel(parsedControl.size)} · incoming · disk save required`;
      elements.transferStatus.textContent = 'Waiting for save destination';
      elements.transferSpeed.textContent = '';
      elements.progressBar.style.width = '0%';
      elements.progressBar.parentElement.setAttribute('aria-valuenow', '0');
      elements.abortTransferButton.hidden = false;
      elements.abortTransferButton.disabled = false;
      elements.saveToDiskButton.textContent = 'Choose destination for incoming file';
      notify('Choose where to save this large incoming file to continue.');
      return;
    }
    startIncomingFile(parsedControl, writer);
    return;
  }

  let result;
  try {
    result = await receiver.handle(data);
  } catch (error) {
    if (activeTransferDirection === 'receive' || parsedControl?.type === MESSAGE_TYPES.FILE_META) {
      const transferId = currentReceiveMetadata?.transferId;
      if (transferId) {
        client?.sendFileControl({ type: MESSAGE_TYPES.FILE_ABORT, transferId, reason: error.message });
      }
      currentReceiveMetadata = undefined;
      pendingIncomingMetadata = undefined;
      activeTransferDirection = undefined;
      elements.fileTransfer.hidden = true;
      elements.fileNotice.textContent = `Transfer failed: ${error.message}`;
      elements.saveToDiskButton.textContent = pendingDiskWriter
        ? 'Destination ready for next incoming file'
        : 'Save next incoming file to disk';
      void processSendQueue();
    }
    throw error;
  }
  if (result?.type === MESSAGE_TYPES.FILE_CHUNK_ACK) {
    client?.sendFileControl({ type: result.type, transferId: result.transferId, chunkIndex: result.chunkIndex });
    return;
  }
  if (result?.blob instanceof Blob) {
    addReceivedFile(result);
  } else if (result?.savedToDisk) {
    elements.fileNotice.textContent = `${result.filename} saved to disk and SHA-256 verified.`;
    elements.fileTransfer.hidden = true;
    elements.saveToDiskButton.textContent = pendingDiskWriter
      ? 'Destination ready for next incoming file'
      : 'Save next incoming file to disk';
    addHistoryEntry({ direction: 'Received', filename: result.filename, size: result.size, shaStatus: 'Verified' });
    notify(`${result.filename} saved and verified.`, { chime: true });
    activeTransferDirection = undefined;
    currentReceiveMetadata = undefined;
    void processSendQueue();
  } else if (result?.type === MESSAGE_TYPES.CLIPBOARD_TEXT) {
    addReceivedClipboard(result);
  } else if (result?.type === MESSAGE_TYPES.SCRATCHPAD_UPDATE) {
    elements.scratchpadInput.value = result.text;
  } else if (parsedControl?.type === MESSAGE_TYPES.FILE_ABORT) {
    currentReceiveMetadata = undefined;
    pendingIncomingMetadata = undefined;
    activeTransferDirection = undefined;
    elements.fileTransfer.hidden = true;
    elements.abortTransferButton.hidden = true;
    elements.abortTransferButton.disabled = true;
    elements.fileNotice.textContent = parsedControl.reason || 'The sender cancelled this transfer.';
    void processSendQueue();
  }
}

function startIncomingFile(metadata, writer) {
  currentReceiveMetadata = metadata;
  pendingIncomingMetadata = undefined;
  elements.fileNotice.textContent = '';
  elements.fileName.textContent = metadata.filename;
  elements.fileMeta.textContent = `${bytesLabel(metadata.size)} · incoming`;
  elements.abortTransferButton.hidden = true;
  elements.pauseTransferButton.hidden = true;
  elements.fileTransfer.hidden = false;
  activeTransferDirection = 'receive';
  transferStartedAt = performance.now();
  try {
    receiver.start(metadata, { writable: writer });
    client?.sendFileControl({ type: MESSAGE_TYPES.FILE_READY, transferId: metadata.transferId });
    if (writer) {
      elements.saveToDiskButton.textContent = 'Save to disk enabled for this file';
      notify('Incoming file will stream directly to disk.');
    }
  } catch (error) {
    receiver.disconnect();
    currentReceiveMetadata = undefined;
    activeTransferDirection = undefined;
    if (writer) void Promise.resolve(writer.abort?.()).catch(() => {});
    elements.saveToDiskButton.textContent = pendingDiskWriter
      ? 'Destination ready for next incoming file'
      : 'Save next incoming file to disk';
    client?.sendFileControl({ type: MESSAGE_TYPES.FILE_ABORT, transferId: metadata.transferId, reason: error.message });
    showError(error);
  }
}

function renderQueue() {
  elements.fileQueue.hidden = sendQueue.length === 0;
  elements.fileQueueList.replaceChildren();
  const readyJobs = sendQueue.filter((job) => job.status === 'Ready');
  const readyBytes = readyJobs.reduce((sum, job) => sum + job.size, 0);
  elements.selectedFilesSummary.textContent = `${readyJobs.length} ${readyJobs.length === 1 ? 'file' : 'files'} · ${bytesLabel(readyBytes)} ready`;
  elements.sendSelectedFilesButton.disabled = readyJobs.length === 0 || !client?.isConnected || queueRunning;
  elements.clearSelectedFilesButton.disabled = readyJobs.length === 0;
  for (const job of sendQueue.slice(-50)) {
    const item = document.createElement('li');
    item.className = 'queue-item';
    item.dataset.status = job.status;
    const name = document.createElement('strong');
    name.textContent = job.filename;
    const status = document.createElement('span');
    status.textContent = `${bytesLabel(job.size)} · ${job.status}`;
    item.append(name, status);
    if (job.status === 'Ready') {
      const remove = document.createElement('button');
      remove.className = 'queue-remove';
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Remove ${job.filename} from ready list`);
      remove.addEventListener('click', () => {
        sendQueue = sendQueue.filter((candidate) => candidate.id !== job.id);
        renderQueue();
      });
      item.append(remove);
    }
    elements.fileQueueList.append(item);
  }
}

function queueFiles(files) {
  const chosen = Array.from(files ?? []).filter((file) => file instanceof Blob);
  if (!chosen.length) return;
  if (sendQueue.filter((job) => ['Ready', 'Queued', 'Sending'].includes(job.status)).length + chosen.length > 100) {
    showError(new Error('The send queue is limited to 100 pending files.'));
    return;
  }
  sendQueue.push(...chosen.map((file) => ({ id: nextQueueId++, file, filename: file.webkitRelativePath || file.name, size: file.size, status: 'Ready' })));
  const completedJobs = sendQueue.filter((job) => job.status === 'Done' || job.status === 'Failed');
  while (completedJobs.length > 200) {
    const expired = completedJobs.shift();
    sendQueue.splice(sendQueue.indexOf(expired), 1);
  }
  renderQueue();
  showToast(client?.isConnected
    ? 'Files staged. Review the list, then tap Send Selected Files.'
    : 'Files staged. Connect to a peer, review the list, then tap Send Selected Files.');
}

async function processSendQueue() {
  if (queueRunning || !client?.isConnected || activeTransferDirection) return;
  queueRunning = true;
  try {
    for (const job of sendQueue) {
      if (job.status !== 'Queued') continue;
      if (!client?.isConnected) break;
      if (activeTransferDirection) break;
      job.status = 'Sending';
      renderQueue();
      await sendSelectedFile(job.file, job);
      job.file = undefined;
      renderQueue();
    }
  } finally {
    queueRunning = false;
    renderQueue();
  }
}

async function sendSelectedFile(file, job) {
  if (!file || !client?.isConnected || activeTransferDirection) return;
  clearError();
  activeTransferDirection = 'send';
  transferStartedAt = performance.now();
  elements.fileNotice.textContent = '';
  elements.fileTransfer.hidden = false;
  elements.abortTransferButton.hidden = false;
  elements.fileName.textContent = job?.filename ?? file.name;
  elements.fileMeta.textContent = `${bytesLabel(file.size)} · streaming SHA-256`;
  elements.transferStatus.textContent = 'Waiting for receiver…';
  elements.progressBar.style.width = '0%';
  elements.progressBar.parentElement.setAttribute('aria-valuenow', '0');
  elements.abortTransferButton.disabled = false;
  elements.pauseTransferButton.hidden = false;
  elements.pauseTransferButton.dataset.paused = 'false';
  try {
    const sentMetadata = await client.sendFile(file, {
      filename: job?.filename ?? file.name,
      onProgress: ({ sentBytes, totalSize }) => {
        if (activeTransferDirection !== 'send') return;
        showProgress({ bytes: sentBytes, total: totalSize, direction: 'send' });
      },
    });
    elements.progressBar.style.width = '100%';
    elements.progressBar.parentElement.setAttribute('aria-valuenow', '100');
    elements.transferStatus.textContent = 'Sent · SHA-256 included';
    elements.transferSpeed.textContent = '';
    elements.fileNotice.textContent = `${job?.filename ?? file.name} sent. The receiver verifies its SHA-256 digest before download.`;
    addHistoryEntry({ direction: 'Sent', filename: job?.filename ?? file.name, size: file.size, shaStatus: `SHA-256 ${sentMetadata.sha256.slice(0, 12)}…` });
    if (job) job.status = 'Done';
  } catch (error) {
    if (error.message !== 'Transfer cancelled by sender.') showError(error);
    elements.transferStatus.textContent = 'Transfer stopped';
    if (job) job.status = 'Failed';
  } finally {
    activeTransferDirection = undefined;
    elements.abortTransferButton.disabled = true;
    elements.pauseTransferButton.hidden = true;
  }
}

async function armDiskWriter() {
  if (!window.showSaveFilePicker) {
    showToast('Direct-to-disk saving is not available in this browser.');
    return;
  }
  try {
    const handle = await window.showSaveFilePicker({ suggestedName: 'dropbeam-file' });
    if (pendingDiskWriter) void Promise.resolve(pendingDiskWriter.abort?.()).catch(() => {});
    const writer = await handle.createWritable();
    if (pendingIncomingMetadata) {
      const metadata = pendingIncomingMetadata;
      startIncomingFile(metadata, writer);
    } else {
      pendingDiskWriter = writer;
      elements.saveToDiskButton.textContent = 'Destination ready for next incoming file';
      showToast('Next incoming file will stream directly to disk.');
    }
  } catch (error) {
    if (error.name !== 'AbortError') showError(error);
  }
}

function stopQrScanner() {
  if (scannerFrame) cancelAnimationFrame(scannerFrame);
  scannerFrame = undefined;
  scannerStream?.getTracks().forEach((track) => track.stop());
  scannerStream = undefined;
  elements.qrVideo.srcObject = null;
  elements.qrVideo.hidden = true;
  elements.stopScanButton.hidden = true;
  elements.scanQrButton.hidden = false;
}

async function startQrScanner() {
  if (!window.BarcodeDetector) {
    showToast('QR scanning is unavailable here. Enter the six-character room code instead.');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    showToast('Camera access is unavailable. Enter the six-character room code instead.');
    return;
  }
  try {
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    scannerStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    elements.qrVideo.srcObject = scannerStream;
    elements.qrVideo.hidden = false;
    elements.scanQrButton.hidden = true;
    elements.stopScanButton.hidden = false;
    await elements.qrVideo.play();

    const scan = async () => {
      if (!scannerStream) return;
      try {
        const codes = await detector.detect(elements.qrVideo);
        if (codes.length) {
          const raw = codes[0].rawValue;
          let roomCode = raw;
          try { roomCode = new URL(raw).searchParams.get('room') || raw; } catch { /* A raw room code is valid input. */ }
          roomCode = normalizeRoomCode(roomCode);
          if (ROOM_CODE_PATTERN.test(roomCode)) {
            stopQrScanner();
            elements.roomCodeInput.value = roomCode;
            elements.joinForm.requestSubmit();
            return;
          }
          stopQrScanner();
          showToast('That QR code is not a DropBeam room link.');
          return;
        }
      } catch (error) {
        stopQrScanner();
        showToast(`Could not scan QR code: ${error.message}`);
        return;
      }
      scannerFrame = requestAnimationFrame(scan);
    };
    scannerFrame = requestAnimationFrame(scan);
  } catch (error) {
    stopQrScanner();
    if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') showToast(`Camera unavailable: ${error.message}`);
    else showToast('Camera permission was not granted. Enter the room code instead.');
  }
}

elements.dismissError.addEventListener('click', clearError);
elements.themeToggle.addEventListener('click', () => {
  const nextTheme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = nextTheme;
  try { localStorage.setItem('dropbeam-theme', nextTheme); } catch { /* Theme still applies for this page. */ }
  updateThemeButton();
});
elements.soundToggle.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  try { localStorage.setItem('dropbeam-sound', soundEnabled ? 'on' : 'off'); } catch { /* Setting remains active for this page. */ }
  setSoundButton();
  if (soundEnabled) {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass) {
        audioContext ||= new AudioContextClass();
        void audioContext.resume();
      }
    } catch { /* Sound remains optional. */ }
    showToast('Notification sounds enabled.');
  } else showToast('Notification sounds muted.');
});
elements.createRoomButton.addEventListener('click', () => {
  const roomCode = makeRoomCode();
  elements.roomCodeInput.value = roomCode;
  const pin = elements.createRoomPinInput.value.trim();
  if (pin && !/^\d{4}$/.test(pin)) return showError(new Error('Room PIN must contain exactly four digits.'));
  void joinOrCreate('create', roomCode, pin || undefined);
});
elements.roomCodeInput.addEventListener('input', () => {
  elements.roomCodeInput.value = normalizeRoomCode(elements.roomCodeInput.value).replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 6);
});
for (const pinInput of [elements.createRoomPinInput, elements.joinRoomPinInput]) {
  pinInput.addEventListener('input', () => { pinInput.value = pinInput.value.replace(/\D/g, '').slice(0, 4); });
}
elements.joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const roomCode = normalizeRoomCode(elements.roomCodeInput.value);
  if (!ROOM_CODE_PATTERN.test(roomCode)) {
    showError(new Error('Enter a valid six-character room code.'));
    return;
  }
  elements.roomCodeInput.value = roomCode;
  const pin = elements.joinRoomPinInput.value.trim();
  if (pin && !/^\d{4}$/.test(pin)) return showError(new Error('Room PIN must contain exactly four digits.'));
  void joinOrCreate('join', roomCode, pin || undefined);
});
elements.copyCodeButton.addEventListener('click', () => {
  void copyText(elements.roomCodeDisplay.textContent, elements.roomCodeInput, elements.copyCodeButton);
});
elements.copyLinkButton.addEventListener('click', () => {
  void copyText(elements.shareUrlInput.value, elements.shareUrlInput, elements.copyLinkButton);
});
elements.fileInput.addEventListener('change', () => {
  queueFiles(elements.fileInput.files);
  elements.fileInput.value = '';
});
elements.selectFolderButton.addEventListener('click', () => elements.folderInput.click());
elements.folderInput.addEventListener('change', () => {
  queueFiles(elements.folderInput.files);
  elements.folderInput.value = '';
});
elements.sendSelectedFilesButton.addEventListener('click', () => {
  for (const job of sendQueue) {
    if (job.status === 'Ready') job.status = 'Queued';
  }
  renderQueue();
  void processSendQueue();
});
elements.clearSelectedFilesButton.addEventListener('click', () => {
  sendQueue = sendQueue.filter((job) => job.status !== 'Ready');
  renderQueue();
});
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
elements.dropZone.addEventListener('drop', (event) => queueFiles(event.dataTransfer?.files));
elements.saveToDiskButton.addEventListener('click', () => void armDiskWriter());
elements.scanQrButton.addEventListener('click', () => void startQrScanner());
elements.stopScanButton.addEventListener('click', stopQrScanner);
elements.pauseTransferButton.addEventListener('click', () => {
  if (elements.pauseTransferButton.dataset.paused === 'true') {
    client?.resumeFileTransfer();
    elements.pauseTransferButton.dataset.paused = 'false';
    elements.pauseTransferButton.textContent = 'Pause';
    elements.transferStatus.textContent = 'Sending';
  } else if (client?.pauseFileTransfer()) {
    elements.pauseTransferButton.dataset.paused = 'true';
    elements.pauseTransferButton.textContent = 'Resume';
    elements.transferStatus.textContent = 'Paused';
  }
});
elements.leaveRoomButton.addEventListener('click', leaveRoom);
window.addEventListener('online', () => client?.recover());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') client?.recover();
});
window.addEventListener('pagehide', () => {
  stopQrScanner();
  client?.close();
  if (pendingDiskWriter) void Promise.resolve(pendingDiskWriter.abort?.()).catch(() => {});
  if (audioContext) void audioContext.close().catch(() => {});
});
elements.abortTransferButton.addEventListener('click', () => {
  if (activeTransferDirection === 'send') client?.abortFileTransfer('Transfer cancelled by sender.');
  else if (activeTransferDirection === 'receive' && pendingIncomingMetadata) {
    const metadata = pendingIncomingMetadata;
    pendingIncomingMetadata = undefined;
    currentReceiveMetadata = undefined;
    activeTransferDirection = undefined;
    elements.fileTransfer.hidden = true;
    elements.fileNotice.textContent = 'Incoming transfer declined.';
    elements.abortTransferButton.disabled = true;
    client?.sendFileControl({ type: MESSAGE_TYPES.FILE_ABORT, transferId: metadata.transferId, reason: 'Recipient declined the transfer.' });
    void processSendQueue();
  }
});
elements.sendClipboardButton.addEventListener('click', () => {
  clearError();
  try {
    client?.sendClipboardText(elements.clipboardInput.value, elements.burnAfterReadingToggle.checked ? { burnAfterSeconds: 15 } : undefined);
    elements.clipboardInput.value = '';
    notify('Text sent to your peer.');
  } catch (error) {
    showError(error);
  }
});
let scratchpadDebounce;
elements.scratchpadInput.addEventListener('input', () => {
  clearTimeout(scratchpadDebounce);
  scratchpadDebounce = setTimeout(() => {
    if (!client?.isConnected) return;
    try { client.sendFileControl({ type: MESSAGE_TYPES.SCRATCHPAD_UPDATE, text: elements.scratchpadInput.value }); } catch (error) { showError(error); }
  }, 120);
});
elements.clearScratchpadButton.addEventListener('click', () => {
  elements.scratchpadInput.value = '';
  elements.scratchpadInput.dispatchEvent(new Event('input'));
});
elements.copyScratchpadButton.addEventListener('click', async () => {
  if (await copyText(elements.scratchpadInput.value, elements.scratchpadInput, elements.copyScratchpadButton)) notify('Scratchpad copied.', { chime: true });
});
elements.shareScreenButton.addEventListener('click', async () => {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    showToast('Screen sharing requires a desktop browser that supports display capture.');
    return;
  }
  try {
    const stream = await client?.shareScreen();
    if (stream) {
      elements.screenPreview.srcObject = stream;
      elements.screenShareCard.hidden = false;
      elements.stopScreenShareButton.hidden = false;
    }
  } catch (error) { showToast(error.message); }
});
elements.stopScreenShareButton.addEventListener('click', async () => {
  await client?.stopScreenShare();
  elements.screenShareCard.hidden = true;
  elements.stopScreenShareButton.hidden = true;
  elements.screenPreview.srcObject = null;
});

function openInfoDialog(sectionName, trigger) {
  const panels = [...elements.infoDialogContent.querySelectorAll('[data-info-panel]')];
  const selected = panels.find((panel) => panel.dataset.infoPanel === sectionName);
  if (!selected) return;
  for (const panel of panels) panel.hidden = panel !== selected;
  elements.infoDialogTitle.textContent = selected.dataset.infoTitle;
  dialogTrigger = trigger;
  if (!elements.infoDialog.open) elements.infoDialog.showModal();
}

document.querySelectorAll('[data-info-modal]').forEach((link) => {
  link.addEventListener('click', (event) => {
    event.preventDefault();
    openInfoDialog(link.dataset.infoModal, link);
  });
});
elements.closeInfoDialog.addEventListener('click', () => elements.infoDialog.close());
elements.infoDialog.addEventListener('click', (event) => {
  if (event.target === elements.infoDialog) elements.infoDialog.close();
});
elements.infoDialog.addEventListener('close', () => {
  dialogTrigger?.focus();
  dialogTrigger = undefined;
});

const requestedRoom = new URLSearchParams(window.location.search).get('room');
if (requestedRoom) {
  const roomCode = normalizeRoomCode(requestedRoom);
  elements.roomCodeInput.value = roomCode;
  if (ROOM_CODE_PATTERN.test(roomCode)) void joinOrCreate('join', roomCode);
  else showError(new Error('This link has an invalid room code.'));
}
