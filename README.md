# oimingle

An Omegle-style random video chat, built with plain **HTML, CSS and JS**. Two
strangers are paired at random, talk over WebRTC video + audio + text chat,
and can skip to the next person any time.

## Run

```bash
node server.js
# → http://localhost:3000
```

Then open **http://localhost:3000 in two different browser tabs** (one per
"person") and hit **Start** in each. Allow the camera/mic on first launch.

`node server.js 8080` serves on a custom port. `PORT=8080 node server.js`
also works.

## What's in the box

| File | Purpose |
| --- | --- |
| `index.html` | Markup |
| `styles.css` | Styling (dark, responsive) |
| `app.js` | Camera, WebRTC, signalling, chat, UI |
| `server.js` | Static server + WebSocket signalling + interest matching. No dependencies — Node's `http` and `crypto` only. |

No `package.json`, no build step, no frameworks.

## How pairing works

1. You click **Start**. The browser captures your camera + mic locally.
2. A WebSocket opens to the server. You send `next` (with optional interests).
3. The server pairs you with the next waiting stranger — first by shared
   interests, then randomly.
4. One side (deterministic) sends the WebRTC **offer**; the server just relays
   SDP + ICE between you. Video, audio and chat go **peer to peer** over
   WebRTC — the server never sees any media.
5. **Next** (or `Esc`) ends the call and queues you again. **Stop** tears
   everything down.

STUN comes from Google's public servers, so a normal home connection is
enough to test. For real internet-to-internet use across NATs you'd add a
TURN server to `RTC_CONFIG` in `app.js`.

## Notes

- The server is a single file with a minimal RFC 6455 WebSocket
  implementation; it only carries small signalling/chat messages.
- Interests are plain text, matched on shared words.
- A **Report** button logs to the server console and skips.

## Deploy (free)

Everything runs from one Node process: the static files *and* the WebSocket
signalling. So you deploy it to a free Node PaaS — no separate static host,
no database, no dependencies to install.

1. Push this folder to a GitHub repo.
2. On any of these, "create a new app" and pick the repo:
   - [Render](https://render.com) — free web service, auto-detects `node server.js`
   - [Railway](https://railway.app) — free hobby allowance
   - [Fly.io](https://fly.io) — free shared VM
   - [Koyu](https://koyu.app) — free Node apps
3. It builds and starts. You get a `https://…` URL.

> **One catch:** free tiers put the app to sleep when idle (Render's free
> instances pause after inactivity; Fly needs a `fly.toml` region). On first
> hit after sleep there's a cold start, and Render's free instances only keep
> *web* URLs — a raw WebSocket upgrade can time out while the instance is
> paused. For a reliably-always-on free option, a free VPS (Hetzner/Oracle
> Cloud) running `node server.js` behind a reverse proxy avoids that.

### Camera permission (HTTPS)

`getUserMedia` only works on a **secure origin**: `localhost` (any port) or
any `https://` host. The free PaaS URLs above are all HTTPS, so the camera
just works — you'll get the browser's normal allow/deny prompt on first Start.

## Testing two people at once

- Open the same URL in **two different browser tabs** (two windows, or a
  regular + an incognito tab) and hit Start in both.
- The repo includes a signalling smoke test:
  start the server, then run `node test/ws-test.mjs`.
