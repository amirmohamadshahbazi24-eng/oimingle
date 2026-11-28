'use strict';

/* ============================================================
   oimingle — client
   1. camera / mic
   2. signalling socket
   3. WebRTC peer connection
   4. chat (data channel)
   5. UI
   ============================================================ */

const $ = (id) => document.getElementById(id);

const ui = {
  remoteVideo: $('remoteVideo'),
  remoteEmptyTitle: $('remoteEmptyTitle'),
  remoteEmptyHint: $('remoteEmptyHint'),
  remoteBadge: $('remoteBadge'),
  localTile: $('localTile'),
  localVideo: $('localVideo'),
  statusText: $('statusText'),
  welcomeForm: $('welcomeForm'),
  interests: $('interests'),
  start: $('start'),
  noCam: $('noCam'),
  welcomeError: $('welcomeError'),
  micBtn: $('micBtn'),
  camBtn: $('camBtn'),
  nextBtn: $('nextBtn'),
  stopBtn: $('stopBtn'),
  reportBtn: $('reportBtn'),
  chatLog: $('chatLog'),
  chatForm: $('chatForm'),
  chatInput: $('chatInput'),
  sendBtn: $('sendBtn'),
  partnerInterests: $('partnerInterests'),
  typing: $('typing'),
  reportDialog: $('reportDialog'),
  reportCancel: $('reportCancel'),
  reportConfirm: $('reportConfirm'),
  toast: $('toast'),
};

/* ---------------- state ---------------- */

const S = {
  phase: 'idle',            // idle | connecting | waiting | chatting
  everStarted: false,
  wantPartner: false,
  interests: '',

  ws: null,
  wsOpen: false,
  socketPromise: null,
  reconnects: 0,
  reconnectTimer: null,
  reconnectNoticeShown: false,

  localStream: null,
  micOn: false,
  camOn: false,

  pc: null,
  peerConnId: null,
  connected: false,
  isInitiator: false,
  polite: false,
  skipRequested: false,
  iceBuffer: [],
  sentTracks: new Set(),
  iceTimer: null,

  dc: null,
  dcOpen: false,
  themCamOff: false,

  typingSendTimer: null,
  typingClearTimer: null,
  toastTimer: null,
  reported: false,
};

const AUDIO_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const VIDEO_CONSTRAINTS = { width: { ideal: 720 }, height: { ideal: 405 }, frameRate: { ideal: 24, max: 30 }, facingMode: 'user' };
// STUN alone only works when at least one peer is on a friendly NAT. For
// two peers on symmetric/strict NATs (home + mobile data, corporate VPNs)
// the media path needs a relay. The entry below is Twilio's public TURN
// server (no signup) — replace it with your own for production:
// e.g. a free-tier TURN from openvpn.com / twilio.com, or a coturn box on a VPS.
const TURN_SERVERS = [
  {
    urls: ['turn:global.turn.twilio.com:3478?transport=udp', 'turn:global.turn.twilio.com:5349?transport=tcp'],
    username: 'MjAyMyAwMSAyMA==',
    credential: '34f3435679f01b8743ec458629383375',
  },
];

const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ...TURN_SERVERS,
  ],
};

/* ---------------- small helpers ---------------- */

function setIcon(btn, id) {
  const use = btn.querySelector('use');
  if (use) use.setAttribute('href', '#' + id);
}

function toast(text, ms = 3200) {
  ui.toast.textContent = text;
  ui.toast.hidden = false;
  requestAnimationFrame(() => ui.toast.classList.add('show'));
  clearTimeout(S.toastTimer);
  S.toastTimer = setTimeout(() => {
    ui.toast.classList.remove('show');
    setTimeout(() => { ui.toast.hidden = true; }, 280);
  }, ms);
}

function currentInterests() {
  return ui.interests.value.trim().replace(/\s+/g, ' ').slice(0, 120);
}

function pushMsg(kind, text) {
  const el = document.createElement('div');
  el.className = 'msg ' + kind;
  el.textContent = text;
  const log = ui.chatLog;
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.appendChild(el);
  if (nearBottom || kind !== 'sys') log.scrollTop = log.scrollHeight;
}

function clearChat() {
  ui.chatLog.replaceChildren();
}

function showTyping(on) {
  ui.typing.hidden = !on;
}

/* ---------------- UI rendering ---------------- */

function renderUI(override) {
  const p = S.phase;
  document.body.dataset.phase = p;

  const waitingLabel = S.interests
    ? `Looking for someone into “${S.interests.length > 26 ? S.interests.slice(0, 26) + '…' : S.interests}”`
    : 'Looking for someone…';

  ui.statusText.textContent = override || {
    idle: 'Ready when you are',
    connecting: 'Getting you ready…',
    waiting: waitingLabel,
    chatting: 'Connected',
  }[p];

  ui.nextBtn.disabled = !(p === 'connecting' || p === 'chatting');
  ui.stopBtn.disabled = p === 'idle';

  ui.micBtn.setAttribute('aria-pressed', String(S.micOn));
  ui.micBtn.title = S.micOn ? 'Mute microphone' : 'Turn microphone on';
  ui.micBtn.setAttribute('aria-label', ui.micBtn.title);
  setIcon(ui.micBtn, S.micOn ? 'i-mic' : 'i-mic-off');

  ui.camBtn.setAttribute('aria-pressed', String(S.camOn));
  ui.camBtn.title = S.camOn ? 'Turn camera off' : 'Turn camera on';
  ui.camBtn.setAttribute('aria-label', ui.camBtn.title);
  setIcon(ui.camBtn, S.camOn ? 'i-video' : 'i-video-off');

  document.body.classList.toggle('cam-off', !S.camOn);

  const empty = {
    idle: ['No one here yet', 'Hit start to meet a stranger.'],
    connecting: ['Pairing you up…', 'Hooking up video and voice.'],
    waiting: [
      'Looking for someone…',
      S.interests ? `Searching for people into “${S.interests}”.` : 'Sit tight — you’ll be paired soon.',
    ],
    chatting: ['', ''],
  }[p];
  ui.remoteEmptyTitle.textContent = empty[0];
  ui.remoteEmptyHint.textContent = empty[1];

  const chatReady = p === 'chatting';
  ui.chatInput.disabled = !chatReady;
  ui.sendBtn.disabled = !chatReady;
  ui.chatInput.placeholder = chatReady ? 'Message the stranger…' : 'Chat opens when you’re connected';
}

function setPhase(phase, override) {
  S.phase = phase;
  renderUI(override);
}

/* ---------------- media ---------------- */

function mediaErrorMessage(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera and microphone access was blocked. Allow it from the address bar, then try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera or microphone was found on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your camera or microphone is busy in another app. Close it and try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'Your camera doesn’t support the video settings oimingle asked for.';
  }
  return 'Couldn’t start your camera or microphone.';
}

async function acquireMedia(wantVideo, wantAudio) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const err = new Error('unsupported');
    err.name = 'SecurityError';
    throw err;
  }
  if (!wantVideo && !wantAudio) return null;

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: wantVideo ? VIDEO_CONSTRAINTS : false,
      audio: wantAudio ? AUDIO_CONSTRAINTS : false,
    });
  } catch (err) {
    // Camera missing or busy: fall back to audio only so the call still works.
    if (wantVideo && wantAudio && (err.name === 'NotFoundError' || err.name === 'NotReadableError' || err.name === 'OverconstrainedError')) {
      const audioOnly = await navigator.mediaDevices
        .getUserMedia({ video: false, audio: AUDIO_CONSTRAINTS })
        .catch(() => null);
      if (audioOnly) {
        toast('Camera unavailable — joining with mic only.');
        return audioOnly;
      }
    }
    throw err;
  }
}

function applyLocalStream(stream) {
  S.localStream = stream;
  S.micOn = !!stream.getAudioTracks()[0] && stream.getAudioTracks()[0].enabled;
  S.camOn = !!stream.getVideoTracks()[0] && stream.getVideoTracks()[0].enabled;

  ui.localVideo.srcObject = stream;
  ui.localTile.hidden = false;

  for (const t of stream.getVideoTracks()) t.addEventListener('ended', () => {
    S.camOn = false;
    renderUI();
  });
  for (const t of stream.getAudioTracks()) t.addEventListener('ended', () => {
    S.micOn = false;
    renderUI();
  });
}

function stopLocalMedia() {
  if (S.localStream) {
    for (const t of S.localStream.getTracks()) {
      try { t.stop(); } catch {}
    }
  }
  S.localStream = null;
  S.micOn = false;
  S.camOn = false;
  ui.localVideo.srcObject = null;
  ui.localTile.hidden = true;
}

/** Grow the existing local stream with a newly captured track. */
function addTrackToLocal(track) {
  if (!S.localStream) S.localStream = new MediaStream();
  S.localStream.addTrack(track);
  ui.localVideo.srcObject = S.localStream;
  ui.localTile.hidden = false;
}

async function toggleMic() {
  if (S.phase === 'idle') return;
  const tracks = S.localStream ? S.localStream.getAudioTracks() : [];
  if (tracks.length) {
    const on = !tracks[0].enabled;
    for (const t of tracks) t.enabled = on;
    S.micOn = on;
    renderUI();
    sendState();
    return;
  }
  try {
    const stream = await acquireMedia(false, true);
    const track = stream && stream.getAudioTracks()[0];
    if (!track) return;
    addTrackToLocal(track);
    if (S.pc) S.pc.addTrack(track, S.localStream);
    S.micOn = true;
    renderUI();
    sendState();
  } catch (err) {
    toast(mediaErrorMessage(err));
  }
}

async function toggleCam() {
  if (S.phase === 'idle') return;
  const tracks = S.localStream ? S.localStream.getVideoTracks() : [];
  if (tracks.length) {
    const on = !tracks[0].enabled;
    for (const t of tracks) t.enabled = on;
    S.camOn = on;
    renderUI();
    sendState();
    return;
  }
  try {
    const stream = await acquireMedia(true, false);
    const track = stream && stream.getVideoTracks()[0];
    if (!track) return;
    addTrackToLocal(track);
    if (S.pc) S.pc.addTrack(track, S.localStream);
    S.camOn = true;
    renderUI();
    sendState();
  } catch (err) {
    toast(mediaErrorMessage(err));
  }
}

/* ---------------- socket ---------------- */

function serverUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
}

function sendSocket(obj) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) {
    try { S.ws.send(JSON.stringify(obj)); } catch {}
  }
}

function connectSocket() {
  if (S.wsOpen) return Promise.resolve();
  if (S.socketPromise) return S.socketPromise;

  S.socketPromise = new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(serverUrl());
    } catch (err) {
      S.socketPromise = null;
      reject(err);
      return;
    }

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      S.socketPromise = null;
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('timeout')), 8000);

    S.ws = ws;

    ws.onopen = () => {
      S.wsOpen = true;
      S.reconnects = 0;
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'welcome') {
        onWelcome(msg);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          S.socketPromise = null;
          resolve();
        }
        return;
      }
      onServerMessage(msg);
    };

    ws.onclose = () => {
      if (settled === false) fail(new Error('closed'));
      if (S.ws === ws) {
        S.ws = null;
        S.wsOpen = false;
        S.socketPromise = null;
        onSocketLost();
      }
    };

    ws.onerror = () => {
      if (!S.wsOpen) fail(new Error('socket error'));
    };
  });

  return S.socketPromise;
}

function onWelcome(msg) {
  // The initial `next` is sent by start(); a reconnect re-queues from here.
  if (S.wantPartner && S.reconnects > 0) {
    sendSocket({ type: 'next', interests: currentInterests() });
  }
}

function onSocketLost() {
  if (!S.everStarted || !S.wantPartner) return;

  if (!S.reconnectNoticeShown) {
    S.reconnectNoticeShown = true;
    toast('Lost the server — reconnecting…', 6000);
  }

  // A live call runs over WebRTC and survives; only tear down if it
  // hadn't connected yet.
  if (!S.connected) {
    resetPeer();
    if (S.phase !== 'idle') setPhase('waiting');
  }

  clearTimeout(S.reconnectTimer);
  const delay = Math.min(8000, 600 * 2 ** S.reconnects++);
  S.reconnectTimer = setTimeout(() => {
    connectSocket()
      .then(() => { S.reconnectNoticeShown = false; })
      .catch(() => {});
  }, delay);
}

function onServerMessage(msg) {
  switch (msg.type) {
    case 'waiting':
      if (S.wantPartner && !S.pc) setPhase('waiting');
      break;
    case 'matched':
      onMatched(msg);
      break;
    case 'signal':
      onSignal(msg);
      break;
    case 'peer-left':
      onPeerLeft(msg);
      break;
    case 'error':
      toast(msg.message || 'Something went wrong.');
      break;
    default:
      break;
  }
}

/* ---------------- peer connection ---------------- */

function resetPeer() {
  if (S.dc) {
    try { S.dc.close(); } catch {}
    S.dc.onmessage = S.dc.onopen = S.dc.onclose = null;
    S.dc = null;
  }
  S.dcOpen = false;

  if (S.pc) {
    try { S.pc.close(); } catch {}
    S.pc = null;
  }

  S.peerConnId = null;
  S.connected = false;
  S.isInitiator = false;
  S.polite = false;
  S.iceBuffer = [];
  S.sentTracks = new Set();
  S.themCamOff = false;

  ui.remoteVideo.srcObject = null;
  ui.remoteVideo.classList.remove('has-stream');
  ui.remoteBadge.hidden = true;
  ui.reportBtn.hidden = true;

  ui.partnerInterests.textContent = 'No stranger yet';
  ui.partnerInterests.dataset.match = 'false';
  showTyping(false);
  clearTimeout(S.typingSendTimer);
  clearTimeout(S.typingClearTimer);
  clearTimeout(S.iceTimer);
  renderUI();
}

function onMatched(msg) {
  resetPeer();

  S.peerConnId = msg.connId;
  S.skipRequested = false;
  S.reported = false;
  S.interests = (msg.interests && msg.interests.self) || currentInterests();

  const partner = msg.partner || {};
  if (partner.interests) {
    ui.partnerInterests.textContent =
      (msg.shared && msg.shared.length ? 'Also into: ' : 'Into: ') + partner.interests;
    ui.partnerInterests.dataset.match = String(!!(msg.shared && msg.shared.length));
  } else {
    ui.partnerInterests.textContent = 'No interests listed';
    ui.partnerInterests.dataset.match = 'false';
  }

  ui.reportBtn.hidden = false;
  clearChat();
  pushMsg('sys', 'You’re connected. Say hi.');

  setPhase('connecting', 'Connecting…');
  createPeer(!!msg.initiator);

  // If the media path (video/audio) never comes up within 25s — the usual
  // symptom of two peers behind NATs that STUN can't bridge — skip rather
  // than sit on "Connecting…" forever.
  clearTimeout(S.iceTimer);
  S.iceTimer = setTimeout(() => {
    if (S.phase === 'connecting') {
      toast('Video won’t connect to this person — moving on.');
      requestNext();
    }
  }, 25000);
}

function createPeer(isInitiator) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  S.pc = pc;
  S.isInitiator = isInitiator;
  S.polite = !isInitiator; // the higher-id peer is "polite"

  const remoteStream = new MediaStream();
  ui.remoteVideo.srcObject = remoteStream;

  pc.ontrack = (ev) => {
    if (ev.streams && ev.streams[0] && ev.streams[0] !== remoteStream) {
      ui.remoteVideo.srcObject = ev.streams[0];
    } else if (!remoteStream.getTracks().some((t) => t === ev.track)) {
      remoteStream.addTrack(ev.track);
    }
    ev.track.onunmute = () => ui.remoteVideo.classList.add('has-stream');
    ev.track.onmute = () => ui.remoteVideo.classList.remove('has-stream');
    ui.remoteVideo.play().catch(() => {});
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate && S.pc === pc) {
      sendSocket({
        type: 'signal',
        data: {
          candidate: {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
          },
        },
      });
    }
  };

  pc.onconnectionstatechange = () => {
    if (S.pc !== pc) return;
    if (pc.connectionState === 'connected') onCallReady();
    if (pc.connectionState === 'failed') {
      if (S.connected) toast('The call dropped — finding someone new.');
      requestNext();
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (S.pc !== pc) return;
    if (pc.iceConnectionState === 'failed') requestNext();
  };

  // Standard "polite peer" negotiation: both sides offer whenever
  // onnegotiationneeded fires, and the polite (higher-id) side rolls back
  // when two offers compete, so mid-call renegotiations (e.g. turning a
  // camera on) can never dead-lock.
  pc.onnegotiationneeded = () => {
    if (S.pc !== pc) return;
    sendOffer(pc);
  };

  // Exactly one chat channel: the initiator creates it; the peer receives it.
  pc.ondatachannel = (ev) => attachDataChannel(ev.channel, pc);
  if (isInitiator) {
    attachDataChannel(pc.createDataChannel('oimingle', { ordered: true }), pc);
  }

  if (S.localStream) {
    for (const track of S.localStream.getTracks()) {
      if (!S.sentTracks.has(track)) {
        S.sentTracks.add(track);
        pc.addTrack(track, S.localStream);
      }
    }
  }

  // Kick off the handshake. The initiator's first offer carries its media
  // tracks and the chat channel, so everything establishes in one round
  // trip; the peer just answers it.
  if (isInitiator) sendOffer(pc);
}

function attachDataChannel(dc, pc) {
  if (S.pc !== pc) { try { dc.close(); } catch {} return; }
  S.dc = dc;

  dc.onopen = () => {
    if (S.dc !== dc) return;
    S.dcOpen = true;
    sendState();
    onCallReady();
  };
  dc.onclose = () => {
    if (S.dc === dc) S.dcOpen = false;
  };
  dc.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'msg' && typeof m.text === 'string') {
      pushMsg('them', m.text.slice(0, 2000).trim() || '(empty message)');
      showTyping(false);
    } else if (m.t === 'state') {
      S.themCamOff = !!m.camOff;
      ui.remoteBadge.hidden = !(S.themCamOff && S.phase === 'chatting');
      ui.remoteBadge.textContent = 'Camera off';
    } else if (m.t === 'typing') {
      showTyping(!!m.on && S.phase === 'chatting');
    }
  };
}

async function onSignal(msg) {
  if (!S.pc || !msg.data) return;
  if (S.peerConnId && msg.connId !== S.peerConnId) return;

  const pc = S.pc;
  const data = msg.data;

  try {
    if (data.type === 'offer' && data.sdp) {
      // Polite peer: when our own offer competes with this one, roll back
      // and accept the remote offer so both sides stay in agreement.
      if (S.polite && pc.signalingState === 'have-local-offer') {
        await pc.setLocalDescription(null);
      }
      if (pc.signalingState !== 'stable') return;
      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      await flushIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (S.pc !== pc) return;
      sendSocket({ type: 'signal', data: { type: 'answer', sdp: pc.localDescription.sdp } });
    } else if (data.type === 'answer' && data.sdp) {
      if (pc.signalingState !== 'have-local-offer') return;
      await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      await flushIce();
    } else if (data.candidate) {
      if (pc.remoteDescription) {
        await pc.addIceCandidate(data.candidate).catch(() => {});
      } else {
        S.iceBuffer.push(data.candidate);
      }
    }
  } catch (err) {
    console.warn('Signal error', err);
  }
}

async function sendOffer(pc) {
  if (S.pc !== pc) return;
  // The answerer must wait for the initiator's first offer; a competing
  // first offer from both sides would dead-lock the handshake.
  if (!S.isInitiator && !pc.remoteDescription) return;
  if (pc.signalingState !== 'stable') return;
  try {
    const offer = await pc.createOffer();
    if (S.pc !== pc) return;
    await pc.setLocalDescription(offer);
    sendSocket({ type: 'signal', data: { type: 'offer', sdp: pc.localDescription.sdp } });
  } catch (err) {
    console.warn('Offer failed', err);
  }
}

async function flushIce() {
  if (!S.pc) return;
  const buffered = S.iceBuffer;
  S.iceBuffer = [];
  for (const c of buffered) {
    await S.pc.addIceCandidate(c).catch(() => {});
  }
}

function onCallReady() {
  if (S.connected) return;
  S.connected = true;
  clearTimeout(S.iceTimer);
  setPhase('chatting');
  ui.remoteBadge.hidden = !S.themCamOff;
  sendState();
  ui.chatInput.focus({ preventScroll: true });
}

function sendState() {
  if (S.dc && S.dc.readyState === 'open') {
    try { S.dc.send(JSON.stringify({ t: 'state', camOff: !S.camOn })); } catch {}
  }
}

function onPeerLeft(msg) {
  if (msg.connId && S.peerConnId && msg.connId !== S.peerConnId) return;
  if (S.phase === 'idle') { resetPeer(); return; }

  const hadPeer = !!S.peerConnId;
  resetPeer();

  if (S.skipRequested) {
    S.skipRequested = false;
    setPhase('waiting');
    return;
  }

  S.wantPartner = true;
  sendSocket({ type: 'next', interests: currentInterests() });
  setPhase('waiting');

  if (hadPeer) {
    pushMsg('sys', 'The stranger disconnected.');
    toast('Stranger left — finding someone new.');
  }
}

/* ---------------- actions ---------------- */

async function start(withVideo = true) {
  if (S.phase !== 'idle') return;

  hideWelcomeError();
  ui.start.disabled = true;
  S.interests = currentInterests();
  S.everStarted = true;
  S.wantPartner = true;
  S.skipRequested = false;

  setPhase('connecting', withVideo ? 'Starting your camera…' : 'Starting…');

  if (withVideo) {
    try {
      const stream = await acquireMedia(true, true);
      if (stream) applyLocalStream(stream);
      renderUI();
    } catch (err) {
      S.everStarted = true;
      S.wantPartner = false;
      setPhase('idle');
      ui.start.disabled = false;
      showWelcomeError(mediaErrorMessage(err));
      ui.noCam.hidden = false;
      return;
    }
  }

  try {
    await connectSocket();
  } catch {
    S.wantPartner = false;
    setPhase('idle');
    ui.start.disabled = false;
    showWelcomeError('Couldn’t reach the oimingle server. Make sure it’s running, then try again.');
    return;
  }

  ui.start.disabled = false;
  setPhase('waiting');
  sendSocket({ type: 'next', interests: S.interests });
}

function requestNext() {
  if (S.phase === 'idle') return;
  S.wantPartner = true;
  S.skipRequested = true;
  resetPeer();
  setPhase('waiting');
  sendSocket({ type: 'next', interests: currentInterests() });
}

function stop() {
  S.wantPartner = false;
  S.everStarted = false;
  S.skipRequested = false;
  S.reconnects = 0;
  S.reconnectNoticeShown = false;
  clearTimeout(S.reconnectTimer);

  sendSocket({ type: 'leave' });
  resetPeer();
  stopLocalMedia();

  if (S.ws) {
    try { S.ws.close(); } catch {}
    S.ws = null;
    S.wsOpen = false;
    S.socketPromise = null;
  }

  clearChat();
  pushMsg('sys', 'You stopped. Hit start whenever you want to meet someone.');
  setPhase('idle');
}

function report() {
  if (!S.peerConnId || S.reported) return;
  sendSocket({ type: 'report' });
  S.reported = true;
  toast('Reported. Thanks — finding someone new.');
  requestNext();
}

/* ---------------- chat ---------------- */

function sendChatMessage() {
  const text = ui.chatInput.value.trim();
  if (!text || S.phase !== 'chatting') return;
  if (!S.dc || S.dc.readyState !== 'open') {
    toast('Chat isn’t ready yet.');
    return;
  }
  try {
    S.dc.send(JSON.stringify({ t: 'msg', text: text.slice(0, 2000) }));
    pushMsg('me', text);
    ui.chatInput.value = '';
    sendTyping(false);
  } catch {
    toast('Message didn’t send. Try again.');
  }
}

function sendTyping(on) {
  if (!S.dc || S.dc.readyState !== 'open') return;
  try { S.dc.send(JSON.stringify({ t: 'typing', on })); } catch {}
}

function onChatInput() {
  if (S.phase !== 'chatting') return;
  sendTyping(true);
  clearTimeout(S.typingSendTimer);
  S.typingSendTimer = setTimeout(() => sendTyping(false), 1400);
}

/* ---------------- welcome error ---------------- */

function showWelcomeError(text) {
  ui.welcomeError.textContent = text;
  ui.welcomeError.hidden = false;
  ui.noCam.hidden = false;
}

function hideWelcomeError() {
  ui.welcomeError.hidden = true;
  ui.welcomeError.textContent = '';
}

/* ---------------- wiring ---------------- */

ui.welcomeForm.addEventListener('submit', (e) => {
  e.preventDefault();
  hideWelcomeError();
  ui.noCam.hidden = true;
  start(true);
});

ui.noCam.addEventListener('click', (e) => {
  e.preventDefault();
  hideWelcomeError();
  ui.noCam.hidden = true;
  start(false);
});

ui.interests.addEventListener('input', () => {
  S.interests = currentInterests();
  if (S.phase === 'waiting') renderUI();
});

ui.micBtn.addEventListener('click', toggleMic);
ui.camBtn.addEventListener('click', toggleCam);
ui.nextBtn.addEventListener('click', requestNext);
ui.stopBtn.addEventListener('click', stop);

ui.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sendChatMessage();
});
ui.chatInput.addEventListener('input', onChatInput);

ui.reportBtn.addEventListener('click', () => {
  if (!S.peerConnId) return;
  if (typeof ui.reportDialog.showModal === 'function') ui.reportDialog.showModal();
  else report();
});
ui.reportCancel.addEventListener('click', () => ui.reportDialog.close());
ui.reportConfirm.addEventListener('click', () => {
  ui.reportDialog.close();
  report();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && S.phase !== 'idle' && !ui.reportDialog.open) {
    requestNext();
  }
});

window.addEventListener('pagehide', () => {
  sendSocket({ type: 'leave' });
});

window.addEventListener('beforeunload', () => {
  stopLocalMedia();
});

clearChat();
pushMsg('sys', 'Hit start to be paired with a stranger.');
renderUI();
