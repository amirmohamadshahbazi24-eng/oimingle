// Two fake clients meet through the signalling server.
const WS_URL = 'ws://localhost:3000';

function client(name) {
  const ws = new WebSocket(WS_URL);
  const inbox = [];
  const waiters = [];
  const seen = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    seen.push(m);
    const w = waiters.shift();
    if (w) w(m); else inbox.push(m);
  };
  const next = (ms = 3000) =>
    new Promise((resolve, reject) => {
      if (inbox.length) return resolve(inbox.shift());
      const waiter = (m) => { clearTimeout(t); resolve(m); };
      const t = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i !== -1) waiters.splice(i, 1); // a timed-out waiter must not eat later messages
        reject(new Error(`${name}: timeout (seen ${JSON.stringify(seen.map((m) => m.type))})`));
      }, ms);
      waiters.push(waiter);
    });
  const send = (o) => ws.send(JSON.stringify(o));
  const open = new Promise((res) => (ws.onopen = res));
  return { name, ws, next, send, open, seen };
}

const results = [];
function check(label, ok, extra = '') {
  results.push({ label, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  — ' + extra : ''}`);
}

const A = client('A');
const B = client('B');
const C = client('C');
await Promise.all([A.open, B.open, C.open]);

// drain the welcomes
const [wa, wb, wc] = await Promise.all([A.next(), B.next(), C.next()]);
check('every client gets welcome', [wa, wb, wc].every((m) => m.type === 'welcome'));

// --- first pairing ---
A.send({ type: 'next', interests: 'music, gaming' });
const aw = await A.next();
check('A alone is queued', aw.type === 'waiting', aw.type);

B.send({ type: 'next', interests: 'gaming, chess' });
const [am, bm] = await Promise.all([A.next(), B.next()]);
check('both matched', am.type === 'matched' && bm.type === 'matched');
check('same connection id', am.connId === bm.connId, am.connId);
check('exactly one initiator', am.initiator !== bm.initiator, `A=${am.initiator} B=${bm.initiator}`);
check('shared interest found', am.shared.includes('gaming'), JSON.stringify(am.shared));
check('sees partner interests', am.partner.interests === 'gaming, chess', am.partner.interests);
check('self id known', am.self === wa.id && bm.self === wb.id);

// --- signalling relay ---
A.send({ type: 'signal', data: { type: 'offer', sdp: 'v=0 fake-offer' } });
const relayed = await B.next();
check('offer relayed to B', relayed.type === 'signal' && relayed.data.sdp === 'v=0 fake-offer');
check('relay carries connId', relayed.connId === am.connId);

B.send({ type: 'signal', data: { type: 'answer', sdp: 'v=0 fake-answer' } });
const back = await A.next();
check('answer relayed to A', back.type === 'signal' && back.data.type === 'answer');

B.send({ type: 'signal', data: { candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0', sdpMLineIndex: 0 } } });
const ice = await A.next();
check('ICE relayed', ice.data.candidate?.candidate?.startsWith('candidate:1'));

// --- a third stranger waits while the pair is busy ---
C.send({ type: 'next', interests: '' });
const cw = await C.next();
check('third client waits', cw.type === 'waiting', cw.type);

// signalling must not reach a stranger
C.send({ type: 'signal', data: { type: 'offer', sdp: 'should-not-arrive' } });
const leaked = await Promise.race([
  A.next(600).then(() => true, () => false),
  new Promise((r) => setTimeout(() => r(false), 600)),
]);
check('unpaired client cannot signal anyone', leaked === false);

// --- skipping ---
A.send({ type: 'next', interests: 'music, gaming' });
const bl = await B.next();
check('B told peer-left on skip', bl.type === 'peer-left' && bl.connId === am.connId, JSON.stringify(bl));

const aq = await A.next();
check('A re-paired with waiting C', aq.type === 'matched' && aq.peer === wc.id, `${aq.type}/${aq.peer}`);
const cM = await C.next();
check('C paired with A', cM.type === 'matched' && cM.peer === wa.id);
check('no shared interests -> empty list', cM.shared.length === 0, JSON.stringify(cM.shared));

// --- leaving ---
C.send({ type: 'leave' });
const aLeft = await A.next();
check('A told C left', aLeft.type === 'peer-left');

// after leave, C is not queued: a new stranger should not pair with it
C.send({ type: 'next', interests: 'nothing-matches-xyz' });
const cw2 = await C.next();
check('C can re-queue after leaving', cw2.type === 'waiting', cw2.type);

// --- abrupt disconnect tells the partner ---
A.send({ type: 'next', interests: 'film' });
const cMatch = await C.next();
check('C matched to A again', cMatch.type === 'matched', cMatch.type);
A.ws.close();
const cLeft = await C.next();
check('partner told on abrupt close', cLeft.type === 'peer-left', cLeft.type);

B.ws.close();
C.ws.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
