# Gemini Live Voice — Real-Time Server-to-Server Voice App

A production-ready, low-latency **voice assistant web app** that:

- captures mic audio in the browser,
- downsamples and frames it into **PCM16 @16 kHz**,
- proxies it through a Node/Express server to **Google Gemini Live (Generative Language) API** over **WebSocket**,
- and plays back streamed **PCM16 @24 kHz** audio smoothly with **barge-in**/interrupt handling and live transcripts.

This README explains **setup**, **configuration**, **how it works**, **diagnostics**, and **performance tuning** so you can run and extend it confidently.

---

## ✨ Features

- **Server-to-server Live API** (your API key never reaches the browser)  
- **Real-time streaming** (audio in + audio out)  
- **Barge-in** / interruptions supported  
- **Queue-based audio playback** (no chipmunking or overlaps)  
- **20 ms uplink frames** for low latency and stability  
- **Model/voice flexibility** (native-audio & half-cascade families)  
- Minimal **UI**: VU meter + live input/output transcripts

---

## 🚀 Quick Start

**Prereqs**

- Node.js **18+**
- A **Gemini API key** with the **Generative Language API** enabled in the **same** Google Cloud project (billing on)
- Network allows `wss://generativelanguage.googleapis.com`

**Install & run**

```bash

npm install
npm start
# open http://localhost:3000 (allow microphone)
