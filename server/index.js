import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import cors from 'cors';
import WebSocket, { WebSocketServer } from 'ws';
import fs from 'fs';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
if (!GOOGLE_API_KEY) {
  console.error('Missing GOOGLE_API_KEY in environment.');
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, '..', 'web')));

const server = http.createServer(app);

// --- Simple in-memory client state ---
function makeInitialPrefs() {
  return {
    languageCode: process.env.LANGUAGE_CODE || 'en-US',
    // If you use a half-cascade model, keep a short voice name (e.g., 'Aoede').
    // If you use a native-audio model, Chirp3-HD names work (e.g., 'en-US-Chirp3-HD-Aoede').
    voiceName: process.env.VOICE_NAME || 'Aoede',
    model: process.env.LIVE_MODEL || 'models/gemini-2.5-flash-preview-native-audio-dialog'
  };
}

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (client) => {
  console.log('Client connected');
  const prefs = makeInitialPrefs();
  const systemPrompt = fs.readFileSync(path.join(__dirname, 'system_prompt.txt'), 'utf8');

  const upstreamUrl =
    `wss://generativelanguage.googleapis.com/ws/` +
    `google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(GOOGLE_API_KEY)}`;

  let upstream;
  let upstreamReady = false;

  function connectUpstream() {
    upstream = new WebSocket(upstreamUrl, { perMessageDeflate: false });

    upstream.on('open', () => {
      // Configure the Live session
      const setupMessage = {
        setup: {
          model: prefs.model,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: prefs.voiceName
                ? { prebuiltVoiceConfig: { voiceName: prefs.voiceName } }
                : undefined,
              languageCode: prefs.languageCode
            }
          },
          systemInstruction: { parts: [{ text: systemPrompt }] },
          inputAudioTranscription: {},    // ask for input transcripts
          outputAudioTranscription: {},   // ask for output transcripts
          realtimeInputConfig: {
            automaticActivityDetection: {},
            activityHandling: 'START_OF_ACTIVITY_INTERRUPTS'
          }
        }
      };
      upstream.send(JSON.stringify(setupMessage));
    });

    upstream.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));

        if (msg.error) {
          console.error('Upstream error message:', msg.error);
          try { client.send(JSON.stringify({ type: 'error', error: msg.error })); } catch {}
          return;
        }

        if (msg.setupComplete) {
          upstreamReady = true;
          client.send(JSON.stringify({ type: 'upstream-ready' }));
          return;
        }

        const sc = msg.serverContent;
        if (sc) {
          if (sc.interrupted) client.send(JSON.stringify({ type: 'interrupted' }));
          if (sc.inputTranscription?.text) client.send(JSON.stringify({ type: 'input_transcript', text: sc.inputTranscription.text }));
          if (sc.outputTranscription?.text) client.send(JSON.stringify({ type: 'output_transcript', text: sc.outputTranscription.text }));

          // Stream audio chunks
          const mt = sc.modelTurn;
          if (mt?.parts?.length) {
            for (const part of mt.parts) {
              const inline = part.inlineData || part.inline_data;
              if (inline?.data) {
                client.send(JSON.stringify({
                  type: 'audio_chunk',
                  mimeType: inline.mimeType || inline.mime_type || 'audio/pcm;rate=24000',
                  data: inline.data
                }));
              }
            }
          }
          if (sc.generationComplete) client.send(JSON.stringify({ type: 'generation_complete' }));
          if (sc.turnComplete) client.send(JSON.stringify({ type: 'turn_complete' }));
        }
      } catch (e) {
        console.error('Parse upstream message failed:', e);
      }
    });

    upstream.on('close', (code, reason) => {
      console.log('Upstream closed', code, reason?.toString());
      upstreamReady = false;
      // Notify client but don't drop immediately, so UI can show the error
      try { client.send(JSON.stringify({ type: 'error', error: `upstream_closed ${code} ${reason}` })); } catch {}
    });

    upstream.on('error', (err) => {
      console.error('Upstream error', err);
      try { client.send(JSON.stringify({ type: 'error', error: 'upstream_error' })); } catch {}
    });
  }

  connectUpstream();

  // Messages from the browser client
  client.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return;

    switch (msg.type) {
      case 'config': {
        // Recreate upstream with new prefs
        prefs.languageCode = msg.languageCode || prefs.languageCode;
        prefs.voiceName = msg.voiceName ?? prefs.voiceName;
        prefs.model = msg.model || prefs.model;
        try { upstream.close(); } catch {}
        setTimeout(connectUpstream, 80);
        break;
      }
      case 'text': {
        upstream.send(JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: String(msg.text || '') }]}],
            turnComplete: true
          }
        }));
        break;
      }
      case 'audio': {
        // msg.data = base64 PCM16LE @ 16kHz (or msg.rate specified)
        upstream.send(JSON.stringify({
          realtimeInput: {
            audio: { data: msg.data, mimeType: `audio/pcm;rate=${msg.rate || 16000}` }
          }
        }));
        break;
      }
      case 'audio_end': {
        upstream.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        break;
      }
      default:
        break;
    }
  });

  client.on('close', () => {
    try { upstream?.close(); } catch {}
    console.log('Client disconnected');
  });

  client.on('error', (err) => {
    console.error('Client WS error', err);
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
