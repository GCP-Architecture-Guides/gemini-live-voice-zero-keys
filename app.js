// Copyright 2023 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// This code is for PoC environment only.
// This demo code is not built for production workload.

/**
 * Gemini Live Voice — Google AI + OAuth (no API keys).
 *
 * Real-time voice assistant using gemini-3.1-flash-live-preview.
 * Uses the Google AI endpoint (generativelanguage.googleapis.com) with
 * an OAuth2 access token via service account impersonation.
 * Backend (server.py) provides fresh tokens via /api/token.
 */

// ── Constants ─────────────────────────────────────────────────────────
const MODEL         = 'gemini-3.1-flash-live-preview';
const CAPTURE_RATE  = 16_000;
const PLAYBACK_RATE = 24_000;

// ── State ─────────────────────────────────────────────────────────────
const state = {
  ws: null,
  connected: false,
  recording: false,

  // GCP config (fetched from backend)
  project: null,
  location: null,
  token: null,
  systemInstruction: 'You are a helpful live voice assistant. Respond concisely.',

  // Audio capture
  captureCtx: null,
  captureWorklet: null,
  mediaStream: null,

  // Audio playback
  playbackCtx: null,
  playbackWorklet: null,
  gainNode: null,
  playbackReady: false,
};

// ── DOM refs ──────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

const dom = {};
function initDOM() {
  ['micBtn', 'micLabel',
   'connectionBadge', 'connectionStatus',
   'inputTranscript', 'outputTranscript',
   'connectBtn', 'projectId', 'regionId',
   'headerProject', 'footerProject'].forEach(id => {
    dom[id] = $(id);
  });
}

// ── Helpers ───────────────────────────────────────────────────────────

/** Float32 → Int16 PCM → base64 */
function float32ToBase64PCM(float32) {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** base64 PCM16 LE → Float32 */
function base64PCMToFloat32(b64) {
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;
  return float32;
}

// ── Connection badge ──────────────────────────────────────────────────
function setBadge(status, text) {
  dom.connectionBadge.className = 'connection-badge ' + status;
  dom.connectionStatus.textContent = text;
}

// ── Transcript rendering ──────────────────────────────────────────────
function appendTranscript(panel, text) {
  const el = dom[panel];
  const ph = el.querySelector('.transcript-placeholder');
  if (ph) ph.remove();

  const last = el.querySelector('.transcript-line:last-child');
  if (last && !last.classList.contains('lang-tag')) {
    last.textContent += text;
  } else {
    const line = document.createElement('p');
    line.className = 'transcript-line';
    line.textContent = text;
    el.appendChild(line);
  }
  el.scrollTop = el.scrollHeight;
}

function finishTranscript(panel, langCode) {
  const el = dom[panel];
  if (langCode) {
    const tag = document.createElement('p');
    tag.className = 'transcript-line lang-tag';
    tag.textContent = langCode;
    el.appendChild(tag);
  }
}

function clearTranscripts() {
  ['inputTranscript', 'outputTranscript'].forEach(id => {
    dom[id].innerHTML = '<p class="transcript-placeholder">' +
      (id === 'inputTranscript' ? 'Speak to see your words here…' : "Gemini's response will appear here…") +
      '</p>';
  });
}

// ── Token management ──────────────────────────────────────────────────
async function fetchToken() {
  const resp = await fetch('/api/token');
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: resp.statusText }));
    throw new Error(err.error || 'Failed to get token');
  }
  const data = await resp.json();
  state.token = data.token;
  state.project = data.project;
  state.location = data.location;
  if (data.systemInstruction) state.systemInstruction = data.systemInstruction;

  // Update UI with project info
  if (dom.projectId) dom.projectId.textContent = state.project;
  if (dom.regionId) dom.regionId.textContent = state.location;

  return data;
}

// ── WebSocket ─────────────────────────────────────────────────────────
async function connectWS() {
  setBadge('connecting', 'Fetching token…');
  clearTranscripts();

  try {
    await fetchToken();
  } catch (err) {
    setBadge('', 'Auth failed');
    alert('Could not get access token. Run:\n  gcloud auth login\n\nError: ' + err.message);
    return;
  }

  setBadge('connecting', 'Connecting…');

  // Google AI endpoint with OAuth token (no API key)
  const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent?access_token=${state.token}`;
  console.log('WS URL:', wsUrl.replace(state.token, '<redacted>'));
  console.log('Model:', MODEL);

  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.onopen = () => {
    console.log('WS open — sending setup');

    const setup = {
      setup: {
        model: `models/${MODEL}`,
        generationConfig: {
          responseModalities: ['AUDIO'],
        },
        systemInstruction: {
          parts: [{ text: state.systemInstruction }],
        },
      },
    };

    console.log('Setup:', JSON.stringify(setup, null, 2));
    ws.send(JSON.stringify(setup));
  };

  ws.onmessage = async (evt) => {
    let data;
    if (evt.data instanceof Blob) {
      data = JSON.parse(await evt.data.text());
    } else {
      data = JSON.parse(evt.data);
    }

    // Setup complete
    if (data.setupComplete) {
      console.log('✅ Setup complete');
      state.connected = true;
      setBadge('connected', `Connected · ${MODEL}`);
      dom.micBtn.disabled = false;
      dom.connectBtn.textContent = 'Disconnect';
      dom.connectBtn.classList.add('connected');
      dom.micLabel.textContent = 'Tap the mic to speak';
      return;
    }

    const sc = data.serverContent;
    if (!sc) return;

    // Audio chunks
    if (sc.modelTurn?.parts) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData?.data) {
          await playAudioChunk(part.inlineData.data);
        }
      }
    }

    // Input transcription
    if (sc.inputTranscription) {
      const t = sc.inputTranscription;
      if (t.text) appendTranscript('inputTranscript', t.text);
      if (t.finished) finishTranscript('inputTranscript', t.languageCode);
    }

    // Output transcription
    if (sc.outputTranscription) {
      const t = sc.outputTranscription;
      if (t.text) appendTranscript('outputTranscript', t.text);
      if (t.finished) finishTranscript('outputTranscript', t.languageCode);
    }

    // Interrupted
    if (sc.interrupted) {
      console.log('Interrupted');
      interruptPlayback();
    }
  };

  ws.onerror = (err) => {
    console.error('WS error', err);
    setBadge('', 'Error');
    disconnectAll();
  };

  ws.onclose = (evt) => {
    console.log('WS closed', evt.code, evt.reason);
    state.connected = false;
    setBadge('', 'Disconnected');
    stopRecording();
    dom.micBtn.disabled = true;
    dom.connectBtn.textContent = 'Connect';
    dom.connectBtn.classList.remove('connected');
    dom.micLabel.textContent = 'Click Connect to start speaking';
  };
}

function disconnectAll() {
  stopRecording();
  if (state.ws) { state.ws.close(); state.ws = null; }
  state.connected = false;
  setBadge('', 'Disconnected');
  dom.micBtn.disabled = true;
  dom.connectBtn.textContent = 'Connect';
  dom.connectBtn.classList.remove('connected');
  dom.micLabel.textContent = 'Click Connect to start speaking';
}

// ── Audio capture ─────────────────────────────────────────────────────
async function startRecording() {
  if (state.recording) return;

  try {
    state.mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { sampleRate: CAPTURE_RATE, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });

    state.captureCtx = new AudioContext({ sampleRate: CAPTURE_RATE });
    await state.captureCtx.audioWorklet.addModule('audio-processors/capture.worklet.js');

    state.captureWorklet = new AudioWorkletNode(state.captureCtx, 'audio-capture-processor');
    state.captureWorklet.port.onmessage = (evt) => {
      if (!state.recording || !state.connected) return;
      if (evt.data.type === 'audio') {
        const b64 = float32ToBase64PCM(evt.data.data);
        state.ws.send(JSON.stringify({
          realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } }
        }));
      }
    };

    const source = state.captureCtx.createMediaStreamSource(state.mediaStream);
    source.connect(state.captureWorklet);

    state.recording = true;
    dom.micBtn.classList.add('recording');
    dom.micLabel.textContent = 'Listening — speak now…';
    dom.micLabel.classList.add('active');
    console.log('🎤 Recording started');
  } catch (err) {
    console.error('Mic error:', err);
    alert('Could not access microphone: ' + err.message);
  }
}

function stopRecording() {
  state.recording = false;
  dom.micBtn.classList.remove('recording');
  dom.micLabel.classList.remove('active');
  if (state.connected) dom.micLabel.textContent = 'Tap the mic to speak';

  if (state.captureWorklet) { state.captureWorklet.disconnect(); state.captureWorklet.port.close(); state.captureWorklet = null; }
  if (state.captureCtx) { state.captureCtx.close(); state.captureCtx = null; }
  if (state.mediaStream) { state.mediaStream.getTracks().forEach(t => t.stop()); state.mediaStream = null; }
  console.log('🛑 Recording stopped');
}

// ── Audio playback ────────────────────────────────────────────────────
async function initPlayback() {
  if (state.playbackReady) return;
  state.playbackCtx = new AudioContext({ sampleRate: PLAYBACK_RATE });
  await state.playbackCtx.audioWorklet.addModule('audio-processors/playback.worklet.js');

  state.playbackWorklet = new AudioWorkletNode(state.playbackCtx, 'pcm-playback-processor');
  state.gainNode = state.playbackCtx.createGain();
  state.gainNode.gain.value = 1.0;
  state.playbackWorklet.connect(state.gainNode).connect(state.playbackCtx.destination);
  state.playbackReady = true;
  console.log('🔊 Playback ready');
}

async function playAudioChunk(b64) {
  await initPlayback();
  if (state.playbackCtx.state === 'suspended') await state.playbackCtx.resume();
  const float32 = base64PCMToFloat32(b64);
  state.playbackWorklet.port.postMessage(float32);
}

function interruptPlayback() {
  if (state.playbackWorklet) state.playbackWorklet.port.postMessage('interrupt');
}

// ── Event wiring ──────────────────────────────────────────────────────
function initEvents() {
  // Connect / Disconnect button
  dom.connectBtn.addEventListener('click', () => {
    if (state.connected) {
      disconnectAll();
    } else {
      connectWS();
    }
  });

  // Mic button
  dom.micBtn.addEventListener('click', () => {
    if (!state.connected) return;
    if (state.recording) stopRecording();
    else startRecording();
  });
}

// ── Init ──────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  initDOM();
  initEvents();

  // Pre-fetch config to show project info
  try {
    const resp = await fetch('/api/config');
    if (resp.ok) {
      const cfg = await resp.json();
      if (dom.projectId) dom.projectId.textContent = cfg.project;
      if (dom.regionId) dom.regionId.textContent = cfg.location;
      if (dom.headerProject) dom.headerProject.textContent = cfg.project;
      if (dom.footerProject) dom.footerProject.textContent = cfg.project;
      if (cfg.systemInstruction) state.systemInstruction = cfg.systemInstruction;
    }
  } catch (e) {
    console.warn('Could not fetch config:', e);
  }

  console.log(`Gemini Live Voice initialized — model: ${MODEL}`);
});
