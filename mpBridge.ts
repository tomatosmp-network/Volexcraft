import { IncomingMessage } from 'http';
import { Duplex } from 'stream';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from '../config';
import { verifySessionToken } from '../services/auth';
import { presence } from '../services/presence';
import { store, UserRecord } from '../services/store';
import { ClientRateLimiter } from '../utils/rateLimiter';
import {
  clamp,
  isFiniteNumber,
  sanitizeText,
  validateBlockCoord,
  validateBlockId,
} from '../utils/validation';

interface MpPeer {
  ws: WebSocket;
  user: UserRecord;
  worldId: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  health: number;
  hunger: number;
  inventory: Record<string, number>;
  hotbar: string[];
  lastMoveAt: number;
  alive: boolean;
}

const MAX_MOVE_SPEED = 26;
const MAX_BLOCK_REACH = 7.5;

export class MpWebSocketBridge {
  private wss: WebSocketServer;
  private rooms = new Map<string, Map<string, MpPeer>>();
  private rateLimiter = new ClientRateLimiter();
  private pingTimer: ReturnType<typeof setInterval>;
  private autoSaveTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.wss = new WebSocketServer({ noServer: true });

    // Heartbeat ping/pong to clean dead mobile sockets
    this.pingTimer = setInterval(() => {
      for (const peers of this.rooms.values()) {
        for (const peer of peers.values()) {
          if (!peer.alive) {
            peer.ws.terminate();
            continue;
          }
          peer.alive = false;
          try {
            peer.ws.ping();
          } catch {}
        }
      }
    }, 15000);

    // Periodic Auto-Save for active /mp worlds
    this.autoSaveTimer = setInterval(async () => {
      for (const [worldId, peers] of this.rooms.entries()) {
        for (const peer of peers.values()) {
          await this.savePeerState(peer);
        }
        const w = await store.getWorldById(worldId);
        if (w) await store.flushWorldToSupabase(w);
      }
    }, config.autoSaveIntervalSec * 1000);
  }

  /**
   * Handles HTTP Upgrade requests specifically for `/mp?token=...&worldId=...`
   * Matches the exact WebSocket protocol used by the existing VoxelCraft HTML.
   */
  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const token = url.searchParams.get('token') || '';
      const worldId = url.searchParams.get('worldId') || '';

      const payload = verifySessionToken(token);
      if (!payload) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const user = await store.getUserById(payload.userId);
      const world = await store.getWorldById(worldId);
      if (!user || !world) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      if (!store.canAccessWorld(world, user.id)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const roomPeers = this.rooms.get(world.id);
      if (roomPeers && !roomPeers.has(user.id) && roomPeers.size >= world.maxPlayers) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.onConnect(ws, user, world.id, world.name);
      });
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
    }
  }

  private async onConnect(ws: WebSocket, user: UserRecord, worldId: string, worldName: string): Promise<void> {
    const world = await store.getWorldById(worldId);
    if (!world) {
      ws.close(1011, 'World unavailable');
      return;
    }

    let peers = this.rooms.get(worldId);
    if (!peers) {
      peers = new Map();
      this.rooms.set(worldId, peers);
    }

    // Kick duplicate session for same user in same world
    const dup = peers.get(user.id);
    if (dup) {
      try {
        dup.ws.send(JSON.stringify({ type: 'error', error: 'Connected from another device/tab' }));
        dup.ws.close(4001, 'Duplicate session');
      } catch {}
      peers.delete(user.id);
    }

    const saved = world.playerStates.get(user.id);
    const peer: MpPeer = {
      ws,
      user,
      worldId,
      x: saved?.pos.x ?? 0,
      y: saved?.pos.y ?? 18,
      z: saved?.pos.z ?? 0,
      yaw: saved?.yaw ?? 0,
      pitch: saved?.pitch ?? 0,
      health: saved?.health ?? 20,
      hunger: saved?.hunger ?? 20,
      inventory: saved?.inventory ?? {},
      hotbar: saved?.hotbar ?? [],
      lastMoveAt: Date.now(),
      alive: true,
    };

    peers.set(user.id, peer);
    presence.setOnline({
      userId: user.id,
      username: user.username,
      worldId,
      worldName,
      protocol: 'mp',
      connectedAt: Date.now(),
    });

    ws.on('pong', () => {
      peer.alive = true;
    });

    // Send `welcome` matching voxel_sandbox_3d.html exact payload format
    const otherPlayers = Array.from(peers.values())
      .filter((p) => p.user.id !== user.id)
      .map((p) => ({
        id: p.user.id,
        username: p.user.username,
        skinId: p.user.skinId,
        x: p.x,
        y: p.y,
        z: p.z,
        yaw: p.yaw,
        pitch: p.pitch,
      }));

    const mods: Array<[number, number, number, string | null]> = [];
    world.blocks.forEach((b, k) => {
      const parts = k.split(',');
      if (parts.length === 3) {
        mods.push([Number(parts[0]), Number(parts[1]), Number(parts[2]), b]);
      }
    });

    this.safeSend(ws, { type: 'welcome', players: otherPlayers, mods });

    // Notify existing players in the world
    this.broadcast(worldId, user.id, {
      type: 'join',
      player: {
        id: user.id,
        username: user.username,
        skinId: user.skinId,
        x: peer.x,
        y: peer.y,
        z: peer.z,
        yaw: peer.yaw,
        pitch: peer.pitch,
      },
    });

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (!msg || typeof msg.type !== 'string') return;
        await this.handleMessage(peer, msg);
      } catch {
        this.safeSend(ws, { type: 'error', error: 'Malformed JSON payload' });
      }
    });

    ws.on('close', async () => {
      await this.savePeerState(peer);
      const currentPeers = this.rooms.get(worldId);
      if (currentPeers && currentPeers.get(user.id) === peer) {
        currentPeers.delete(user.id);
        if (currentPeers.size === 0) this.rooms.delete(worldId);
        presence.setOffline(user.id, worldId);
        this.rateLimiter.clearPrefix(`${user.id}:`);
        this.broadcast(worldId, user.id, { type: 'leave', id: user.id });
      }
    });
  }

  private async handleMessage(peer: MpPeer, msg: Record<string, unknown>): Promise<void> {
    const uid = peer.user.id;

    if (msg.type === 'move') {
      if (!this.rateLimiter.allow(`${uid}:move`, 30, 22)) return;
      if (!isFiniteNumber(msg.x) || !isFiniteNumber(msg.y) || !isFiniteNumber(msg.z)) return;

      const now = Date.now();
      const dtSec = Math.max(0.05, Math.min(2.0, (now - peer.lastMoveAt) / 1000));
      const dist = Math.hypot(msg.x - peer.x, msg.y - peer.y, msg.z - peer.z);
      if (dist > MAX_MOVE_SPEED * dtSec + 8.0) {
        this.safeSend(peer.ws, { type: 'error', error: 'Movement speed rejected by server' });
        return;
      }

      peer.x = clamp(msg.x, -100000, 100000);
      peer.y = clamp(msg.y, -64, 320);
      peer.z = clamp(msg.z, -100000, 100000);
      if (isFiniteNumber(msg.yaw)) peer.yaw = clamp(msg.yaw, -100, 100);
      if (isFiniteNumber(msg.pitch)) peer.pitch = clamp(msg.pitch, -1.6, 1.6);
      peer.lastMoveAt = now;

      this.broadcast(peer.worldId, uid, {
        type: 'move',
        id: uid,
        x: peer.x,
        y: peer.y,
        z: peer.z,
        yaw: peer.yaw,
        pitch: peer.pitch,
      });
      return;
    }

    if (msg.type === 'block') {
      if (!this.rateLimiter.allow(`${uid}:block`, 12, 8)) {
        this.safeSend(peer.ws, { type: 'error', error: 'Block rate limit exceeded' });
        return;
      }
      const coords = validateBlockCoord(msg.x, msg.y, msg.z);
      if (!coords) {
        this.safeSend(peer.ws, { type: 'error', error: 'Invalid block coordinates' });
        return;
      }
      const [bx, by, bz] = coords;
      const blockId = validateBlockId(msg.blockId);
      if (blockId === undefined) {
        this.safeSend(peer.ws, { type: 'error', error: 'Invalid block type' });
        return;
      }
      const dist = Math.hypot(bx + 0.5 - peer.x, by + 0.5 - peer.y, bz + 0.5 - peer.z);
      if (dist > MAX_BLOCK_REACH) {
        this.safeSend(peer.ws, { type: 'error', error: 'Block out of reach' });
        return;
      }

      await store.applyBlockEdit(peer.worldId, bx, by, bz, blockId);
      this.broadcast(peer.worldId, uid, { type: 'block', x: bx, y: by, z: bz, blockId });
      return;
    }

    if (msg.type === 'inventory') {
      if (!this.rateLimiter.allow(`${uid}:inv`, 4, 0.5)) return;
      if (isFiniteNumber(msg.health)) peer.health = clamp(Math.round(msg.health), 0, 20);
      if (isFiniteNumber(msg.hunger)) peer.hunger = clamp(Math.round(msg.hunger), 0, 20);
      if (msg.inventory && typeof msg.inventory === 'object') {
        peer.inventory = msg.inventory as Record<string, number>;
      }
      if (Array.isArray(msg.hotbar)) {
        peer.hotbar = msg.hotbar.filter((x): x is string => typeof x === 'string').slice(0, 12);
      }
      return;
    }

    if (msg.type === 'chat') {
      if (!this.rateLimiter.allow(`${uid}:chat`, 4, 1)) {
        this.safeSend(peer.ws, { type: 'error', error: 'Chat rate limit reached' });
        return;
      }
      const text = sanitizeText(msg.text, 200);
      if (!text) return;
      // Broadcast to ALL players in the world (including sender, matching voxel_sandbox_3d.html)
      this.broadcast(peer.worldId, null, {
        type: 'chat',
        id: uid,
        username: peer.user.username,
        text,
      });
    }
  }

  private async savePeerState(peer: MpPeer): Promise<void> {
    await store
      .saveWorldState(peer.worldId, peer.user.id, {
        pos: { x: peer.x, y: peer.y, z: peer.z },
        yaw: peer.yaw,
        pitch: peer.pitch,
        health: peer.health,
        hunger: peer.hunger,
        inventory: peer.inventory,
        hotbar: peer.hotbar,
      })
      .catch(() => {});
  }

  private broadcast(worldId: string, excludeUserId: string | null, data: unknown): void {
    const peers = this.rooms.get(worldId);
    if (!peers) return;
    const raw = JSON.stringify(data);
    for (const p of peers.values()) {
      if (excludeUserId && p.user.id === excludeUserId) continue;
      if (p.ws.readyState === WebSocket.OPEN) {
        try {
          p.ws.send(raw);
        } catch {}
      }
    }
  }

  private safeSend(ws: WebSocket, data: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(data));
      } catch {}
    }
  }

  async shutdown(): Promise<void> {
    clearInterval(this.pingTimer);
    clearInterval(this.autoSaveTimer);
    for (const [worldId, peers] of this.rooms.entries()) {
      for (const peer of peers.values()) {
        await this.savePeerState(peer);
        try {
          peer.ws.close(1001, 'Server shutting down');
        } catch {}
      }
      const w = await store.getWorldById(worldId);
      if (w) await store.flushWorldToSupabase(w);
    }
    this.rooms.clear();
  }
}
