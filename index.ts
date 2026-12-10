import http, { IncomingMessage } from 'http';
import { Duplex } from 'stream';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { config } from './config';
import { VoxelWorldRoom } from './rooms/VoxelWorldRoom';
import { createApiRouter } from './routes/api';
import { MpWebSocketBridge } from './ws/mpBridge';

const app = express();

// Security Headers & CORS
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
        return cb(null, true);
      }
      return cb(new Error('CORS origin not allowed'));
    },
  })
);
app.use(express.json({ limit: '5mb' }));

// Rate Limiting on REST APIs
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api', apiLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);
app.use('/api/auth/guest', authLimiter);
app.use('/api', createApiRouter());

const httpServer = http.createServer(app);
const mpBridge = new MpWebSocketBridge();

// Colyseus WebSocket Transport (handles all Colyseus SDK room connections)
const transport = new WebSocketTransport({
  server: httpServer,
  pingInterval: 5000,
  pingMaxRetries: 3,
});

const gameServer = new Server({ transport });
gameServer.define('voxel_world', VoxelWorldRoom);

// Route `/mp?...` upgrades to MpWebSocketBridge (existing VoxelCraft HTML compatibility),
// while keeping all other WebSocket upgrade requests handled by Colyseus.
const existingUpgradeListeners = httpServer.listeners('upgrade') as Array<
  (req: IncomingMessage, socket: Duplex, head: Buffer) => void
>;
httpServer.removeAllListeners('upgrade');
httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  const pathname = (req.url || '/').split('?')[0];
  if (pathname === '/mp') {
    void mpBridge.handleUpgrade(req, socket, head);
    return;
  }
  for (const listener of existingUpgradeListeners) {
    listener.call(httpServer, req, socket, head);
  }
});

gameServer.listen(config.port).then(() => {
  console.log(`[VOXELCRAFT] Colyseus + /mp Multiplayer Backend listening on port ${config.port}`);
});

async function shutdown(signal: string) {
  console.log(`[VOXELCRAFT] Received ${signal}, saving worlds & shutting down gracefully...`);
  await mpBridge.shutdown();
  await gameServer.gracefullyShutdown(false);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
