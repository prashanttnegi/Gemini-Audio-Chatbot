// High-performance client: mic capture -> downsample 48k->16k, batch into 20ms frames,
// send to server; receive 24k PCM chunks and schedule them back-to-back without overlap.

const els = {
  connect: document.getElementById('connect'),
  mic: document.getElementById('mic'),
  stop: document.getElementById('stop'),
  text: document.getElementById('text'),
  inLog: document.getElementById('inLog'),
  outLog: document.getElementById('outLog'),
  status: document.getElementById('status'),
  voice: document.getElementById('voice'),
  language: document.getElementById('language'),
  vu: document.getElementById('vu')
};

// Fill language options (fallback list)
const DEFAULT_LANGS = (window.LANGUAGE_CHOICES || 'en-US,hi-IN,es-ES,fr-FR').split(',');
for (const code of DEFAULT_LANGS) {
  const opt = document.createElement('option');
  opt.value = code.trim();
  opt.textContent = code.trim();
  els.language.appendChild(opt);
}
els.language.value = 'en-US';

let ws;
let audioCtx;
let mediaStream;
let workletNode;
let playingQueueTime = 0;
let speaking = false;

// Mic encode constants
const TARGET_RATE = 16000;
const FRAME_MS = 20;                      // 20ms per frame to upstream
const SAMPLES_PER_FRAME = Math.floor(TARGET_RATE * FRAME_MS / 1000); // 320 samples
let pcm16Accumulator = new Int16Array(0);

function addLog(el, line) {
  const div = document.createElement('div');
  div.textContent = line;
  el.appendChild(div);
  el.scrollTop = el.scrollHeight;
}

function setVU(p) {
  els.vu.style.width = Math.min(100, Math.max(0, p * 100)).toFixed(1) + '%';
}

// Downsample Float32Array from sourceRate to 16k with linear interpolation
function downsampleTo16k(float32Samples, sourceRate) {
  if (sourceRate === TARGET_RATE) {
    // Convert float32 [-1,1] to int16 directly
    const out = new Int16Array(float32Samples.length);
    for (let i = 0; i < float32Samples.length; i++) {
      const v = Math.max(-1, Math.min(1, float32Samples[i]));
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    return out;
  }
  const ratio = sourceRate / TARGET_RATE;
  const outLength = Math.floor(float32Samples.length / ratio);
  const pcm = new Int16Array(outLength);
  let o = 0;
  for (let i = 0; i < outLength; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const frac = idx - i0;
    const s0 = float32Samples[i0] || 0;
    const s1 = float32Samples[i0 + 1] || s0;
    const s = s0 + (s1 - s0) * frac;
    const v = Math.max(-1, Math.min(1, s));
    pcm[o++] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return pcm;
}

// Batch PCM16 into fixed 20ms frames and send
function sendPcm16InFrames(pcm16) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (pcm16Accumulator.length === 0) {
    pcm16Accumulator = pcm16;
  } else {
    const merged = new Int16Array(pcm16Accumulator.length + pcm16.length);
    merged.set(pcm16Accumulator, 0);
    merged.set(pcm16, pcm16Accumulator.length);
    pcm16Accumulator = merged;
  }
  const bytesPerSample = 2;
  while (pcm16Accumulator.length >= SAMPLES_PER_FRAME) {
    const frame = pcm16Accumulator.subarray(0, SAMPLES_PER_FRAME);
    pcm16Accumulator = pcm16Accumulator.subarray(SAMPLES_PER_FRAME);
    // Encode to base64 (little-endian)
    const buf = new ArrayBuffer(frame.length * bytesPerSample);
    const view = new DataView(buf);
    for (let i = 0; i < frame.length; i++) view.setInt16(i * 2, frame[i], true);
    const uint8 = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < uint8.length; i++) bin += String.fromCharCode(uint8[i]);
    const b64 = btoa(bin);
    ws.send(JSON.stringify({ type: 'audio', data: b64, rate: TARGET_RATE }));
  }
}

// Playback queue
function playPcm(int16, sampleRate) {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  // Int16 -> Float32 [-1,1]
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768;
  // Buffer at the chunk's native rate; browser will resample to output
  const buf = audioCtx.createBuffer(1, float32.length, sampleRate);
  buf.copyToChannel(float32, 0);
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  src.connect(audioCtx.destination);
  const now = audioCtx.currentTime;
  // maintain a minimal preroll to avoid underruns
  const preroll = 0.04; // 40ms
  if (playingQueueTime < now + preroll) playingQueueTime = now + preroll;
  src.start(playingQueueTime);
  const duration = float32.length / sampleRate;
  playingQueueTime += duration;
}

function flushPlayback() {
  // reset queue so next chunk starts promptly
  playingQueueTime = 0;
}

// AudioWorklet: capture mic frames
const workletCode = `
class CaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    let peak = 0;
    for (let i = 0; i < ch.length; i++) {
      const v = Math.abs(ch[i]);
      if (v > peak) peak = v;
    }
    this.port.postMessage({ type: 'audio', samples: ch, peak });
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
`;

async function ensureAudioGraph() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  if (!mediaStream) {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });
  }
  const blob = new Blob([workletCode], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  await audioCtx.audioWorklet.addModule(url);
  const src = audioCtx.createMediaStreamSource(mediaStream);
  workletNode = new AudioWorkletNode(audioCtx, 'capture-processor', { numberOfInputs: 1, numberOfOutputs: 0 });
  src.connect(workletNode);
  workletNode.port.onmessage = (ev) => {
    const { type, samples, peak } = ev.data || {};
    if (type !== 'audio') return;
    setVU(peak);
    if (speaking && ws?.readyState === WebSocket.OPEN) {
      const pcm16 = downsampleTo16k(samples, audioCtx.sampleRate);
      sendPcm16InFrames(pcm16);
    }
  };
}

els.connect.onclick = () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.close();
    return;
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => {
    els.status.textContent = 'Connected';
    els.connect.textContent = 'Disconnect';
    els.mic.disabled = false;
    // initial config (optional voice/model can be added here if you expose controls)
    ws.send(JSON.stringify({ type: 'config', languageCode: els.language.value, voiceName: els.voice.value }));
  };
  ws.onclose = () => {
    els.status.textContent = 'Disconnected';
    els.connect.textContent = 'Connect';
    els.mic.disabled = true;
    els.stop.disabled = true;
  };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'upstream-ready':
        addLog(els.outLog, 'Upstream ready. Say hi!');
        break;
      case 'audio_chunk': {
        // Decode base64 -> Int16 (little-endian)
        const mime = msg.mimeType || 'audio/pcm;rate=24000';
        const match = /rate=(\\d+)/.exec(mime);
        const rate = match ? parseInt(match[1], 10) : 24000;
        const bin = atob(msg.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
        // DO NOT flush here; queue sequentially
        playPcm(int16, rate);
        break;
      }
      case 'input_transcript':
        addLog(els.inLog, msg.text);
        break;
      case 'output_transcript':
        addLog(els.outLog, msg.text);
        break;
      case 'interrupted':
        // Only flush on true interrupt to prevent overlap
        flushPlayback();
        break;
      case 'error':
        addLog(els.outLog, `Error: ${msg.error}`);
        break;
    }
  };
};

els.mic.onclick = async () => {
  els.mic.disabled = true;
  await ensureAudioGraph();
  speaking = true;
  pcm16Accumulator = new Int16Array(0);
  ws?.send(JSON.stringify({ type: 'audio' }));
  els.stop.disabled = false;
  els.mic.disabled = true;
};

els.stop.onclick = () => {
  speaking = false;
  ws?.send(JSON.stringify({ type: 'audio_end' }));
  els.stop.disabled = true;
  els.mic.disabled = false;
};

els.text.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && els.text.value.trim()) {
    ws?.send(JSON.stringify({ type: 'text', text: els.text.value.trim() }));
    els.text.value = '';
  }
});
