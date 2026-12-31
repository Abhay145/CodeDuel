// One public listener for the API, live rooms and matchmaking on Render.
// The local split-service entry points remain independent.
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const port = Number(process.env.PORT || 10000);
if (!process.env.REDIS_URL) throw Error('Set REDIS_URL before starting matchmaking');
process.env.INTERNAL_SECRET = randomBytes(32).toString('hex');
process.env.BACKEND_URL = 'http://127.0.0.1:' + port;

// Do not mount application routes before the operator supplies Admin credentials.
if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON && !process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
  const Redis = require('./Realtime_Server/node_modules/ioredis');
  const probe = new Redis(process.env.REDIS_URL, { enableOfflineQueue: false });
  probe.on('error', () => console.error('Queue connection unavailable'));
  http.createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(503).end('Setup pending');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'SETUP_PENDING', queue: probe.status }));
  }).listen(port, process.env.BIND_HOST || '0.0.0.0');
  return;
}

const app = require('./Code_Duel_B/src/app');
const { db, auth } = require('./Code_Duel_B/src/config/firebase');
const { attachLiveRooms } = require('./Code_Duel_B/src/liveRooms');
const redis = require('./Realtime_Server/redis/client');
const { registerSocketHandlers } = require('./Realtime_Server/src/socket');
const { startMatchmaker, stopMatchmaker } = require('./Realtime_Server/src/matchmaker');
const { eloWorker } = require('./Realtime_Server/src/queue/eloWorker');
const { addMatchResultJob } = require('./Realtime_Server/src/queue/producer');

async function start() {
  await redis.connect();
  const server = http.createServer(app);
  const live = attachLiveRooms(server, app.locals.origins, addMatchResultJob);
  app.locals.live = live;
  const io = live.io;
  io.use(async (socket, next) => {
    try {
      const { uid } = await auth.verifyIdToken(socket.handshake.auth.token);
      const profile = (await db.collection('users').doc(uid).get()).data();
      if (!profile) throw Error();
      socket.data.uid = uid;
      socket.data.rating = profile.rating ?? 1000;
      next();
    } catch {
      next(Error('Sign in to join matchmaking.'));
    }
  });
  registerSocketHandlers(io, { authenticated: true });
  server.listen(port, process.env.BIND_HOST || '0.0.0.0', () => startMatchmaker(io));
  process.once('SIGTERM', async () => {
    stopMatchmaker();
    await eloWorker.close();
    await io.close();
    await redis.quit();
    process.exit(0);
  });
}
start().catch(() => {
  console.error('Startup failed. Check Firebase and Redis settings.');
  process.exit(1);
});
