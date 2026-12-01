// Socket.IO load test: N clients on one board; each edits its own card every 2s.
// Latency = time from one client's emit to receipt of the broadcast by another client (same host clock).
// Run against the Compose stack:
//   docker run --rm -i --network syncboard_default -e BASE=http://client grafana/k6 run - < k6/load.js
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import ws from 'k6/ws';

const BASE = __ENV.BASE || 'http://localhost:8080';
const latency = new Trend('event_delivery_ms', true);
const conflicts = new Counter('unexpected_conflicts');

export const options = {
  scenarios: { clients: { executor: 'constant-vus', vus: Number(__ENV.VUS || 50), duration: __ENV.DURATION || '60s' } },
  thresholds: { event_delivery_ms: ['p(95)<250'], unexpected_conflicts: ['count==0'] },
};

export function setup() {
  const login = (email) => http.post(`${BASE}/api/auth/login`, JSON.stringify({ email, password: 'password123' }), { headers: { 'content-type': 'application/json' } }).json('token');
  const tokens = [login('alice@example.com'), login('bob@example.com')];
  const boards = http.get(`${BASE}/api/boards`, { headers: { authorization: `Bearer ${tokens[0]}` } }).json();
  const demo = boards.find((b) => b.name === 'Demo board'); // seeded board shared by alice and bob
  const board = http.get(`${BASE}/api/boards/${demo._id}`, { headers: { authorization: `Bearer ${tokens[0]}` } }).json();
  // operation ids are deduplicated for 24h, so every run needs its own prefix
  return { tokens, boardId: board.board._id, columnId: board.columns[0]._id, run: Date.now().toString(36) };
}

export default function (data) {
  const token = data.tokens[__VU % 2];
  const url = `${BASE.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`;
  let ackId = 0;
  const acks = {};
  let card = null;

  ws.connect(url, null, (socket) => {
    const emit = (event, payload, cb) => {
      const id = ackId++;
      acks[id] = cb;
      socket.send(`42${id}${JSON.stringify([event, payload])}`);
    };
    socket.on('message', (msg) => {
      if (msg === '2') return socket.send('3'); // engine.io ping -> pong
      if (msg.startsWith('0')) return socket.send(`40${JSON.stringify({ token })}`);
      if (msg.startsWith('40')) {
        emit('board:join', { boardId: data.boardId }, () =>
          emit('card:create', { boardId: data.boardId, operationId: `k6-${data.run}-${__VU}-${__ITER}-c`, card: { columnId: data.columnId, title: `k6 vu ${__VU}` } }, (r) => { card = r.data; }));
        return;
      }
      const ack = msg.match(/^43(\d+)(.*)$/);
      if (ack) {
        const cb = acks[ack[1]];
        delete acks[ack[1]];
        return cb?.(JSON.parse(ack[2])[0]);
      }
      if (msg.startsWith('42')) {
        const [event, p] = JSON.parse(msg.slice(2));
        if (event === 'card:changed' && p.card?.description?.startsWith('t=') && !p.operationId?.startsWith(`k6-${data.run}-${__VU}-`)) {
          latency.add(Date.now() - Number(p.card.description.slice(2)));
        }
      }
    });
    socket.setInterval(() => {
      if (!card) return;
      emit('card:update', { cardId: card._id, expectedVersion: card.version, operationId: `k6-${data.run}-${__VU}-${Date.now()}`, changes: { description: `t=${Date.now()}` } }, (r) => {
        if (r.ok) card = r.data;
        else if (r.error.code === 'CONFLICT') conflicts.add(1);
      });
    }, 2000);
    socket.setTimeout(() => {
      if (card) emit('card:delete', { cardId: card._id, operationId: `k6-${data.run}-${__VU}-${__ITER}-d` }, () => socket.close());
      else socket.close();
    }, 25000);
  });
  check(card, { 'card created': (c) => c !== null });
}
