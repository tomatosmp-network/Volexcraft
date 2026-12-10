import { Room, Client } from 'colyseus';
import { VoxelWorldState, PlayerState } from './schema/VoxelWorldState';
import { config } from '../config';
import { verifySessionToken } from '../services/auth';
import { presence } from '../services/presence';
import { store, UserRecord } from '../services/store';
import { ClientRateLimiter } from '../utils/rateLimiter';
import {
  ALLOWED_ANIM_STATES,
  clamp,
  isFiniteNumber,
  sanitizeText,
  validateBlockCoord,
  validateBlockId,
  validateWorldOptions,
} from '../utils/validation';

interface MovePayload {
  x: number;
  y: number;
  z: number;
  yaw?: number;
  pitch?: number;
  animState?: string;
}

interface BlockPayload {
  x: number;
  y: number;
  z: number;
  blockId: string | null;
}

interface ChatPayload {
  text: string;
}

const MAX_MOVE_SPEED_UNITS_PER_SEC = 24;
const MAX_BLOCK_REACH_DISTANCE = 7.5;

export class VoxelWorldRoom extends Room<VoxelWorldState> {
  private rateLimiter = new ClientRateLimiter();
  private heartbeatInterval?: ReturnType<typeof setInterval>;
  private autoSaveInterval?: ReturnType<typeof setInterval>;
  private isPrivateRoom = false;
  private linkedWorldId: string | null = null;

  async onCreate(options: Record<string, unknown> = {}) {
    const validated = validateWorldOptions(options);
    this.maxClients = validated.maxPlayers;
    this.isPrivateRoom = validated.visibility === 'private';
    this.linkedWorldId = typeof options.worldId === 'string' && options.worldId ? options.worldId : null;

    const state = new VoxelWorldState();
    state.worldId = this.linkedWorldId || this.roomId;
    state.serverName = validated.name;
    state.description = validated.description;
    state.gameMode = validated.gameMode;
    state.seed = validated.seed;
    state.maxPlayers = validated.maxPlayers;
    state.serverTime = Date.now();

    // Hydrate existing saved world blocks if linked to a persistent cloud world
    if (this.linkedWorldId) {
      const existing = await store.getWorldById(this.linkedWorldId);
      if (existing) {
        state.serverName = existing.name;
        state.description = existing.description;
        state.gameMode = existing.gameMode;
        state.seed = existing.seed;
        state.maxPlayers = existing.maxPlayers;
        this.maxClients = existing.maxPlayers;
        this.isPrivateRoom = existing.visibility === 'private';
        existing.blocks.forEach((b, k) => {
          state.blockMods.set(k, b === null ? '__AIR__' : b);
        });
      }
    }

    this.setState(state);
    if (this.isPrivateRoom) this.setPrivate(true);
    this.updateRoomMetadata();

    // Server Heartbeat
    this.heartbeatInterval = setInterval(() => {
      this.state.serverTime = Date.now();
      this.broadcast('heartbeat', {
        serverTime: this.state.serverTime,
        playerCount: this.clients.length,
        maxPlayers: this.maxClients,
      });
    }, 5000);

    // Automatic Periodic Save (when linked to a persistent world)
    this.autoSaveInterval = setInterval(async () => {
      if (!this.linkedWorldId) return;
      const w = await store.getWorldById(this.linkedWorldId);
      if (w) await store.flushWorldToSupabase(w);
    }, config.autoSaveIntervalSec * 1000);

    this.onMessage('ping', (client, payload: { ts?: number }) => {
      client.send('pong', {
        ts: isFiniteNumber(payload?.ts) ? payload.ts : Date.now(),
        serverTime: Date.now(),
      });
    });

    // Real-time Movement, Rotation & Animation Sync with Anti-Teleport Validation
    this.onMessage('move', (client, data: MovePayload) => {
      if (!this.rateLimiter.allow(`${client.sessionId}:move`, 30, 22)) return;
      const player = this.state.players.get(client.sessionId);
      if (!player || !data) return;
      if (!isFiniteNumber(data.x) || !isFiniteNumber(data.y) || !isFiniteNumber(data.z)) return;

      const now = Date.now();
      const dtSec = Math.max(0.05, Math.min(2.0, (now - player.lastUpdate) / 1000));
      const dist = Math.hypot(data.x - player.x, data.y - player.y, data.z - player.z);
      const maxAllowedDist = MAX_MOVE_SPEED_UNITS_PER_SEC * dtSec + 4.0;

      if (dist > maxAllowedDist) {
        client.send('position_correction', {
          x: player.x,
          y: player.y,
          z: player.z,
          reason: 'Movement speed exceeded server limit',
        });
        return;
      }

      player.x = clamp(data.x, -100000, 100000);
      player.y = clamp(data.y, -64, 320);
      player.z = clamp(data.z, -100000, 100000);
      if (isFiniteNumber(data.yaw)) player.yaw = clamp(data.yaw, -100, 100);
      if (isFiniteNumber(data.pitch)) player.pitch = clamp(data.pitch, -1.6, 1.6);
      if (typeof data.animState === 'string' && ALLOWED_ANIM_STATES.has(data.animState)) {
        player.animState = data.animState;
      }
      player.lastUpdate = now;
    });

    // Authoritative Block Placement / Breaking with Reach & Allowlist Validation
    this.onMessage('block', async (client, data: BlockPayload) => {
      if (!this.rateLimiter.allow(`${client.sessionId}:block`, 12, 8)) {
        client.send('action_rejected', { type: 'block', reason: 'Rate limit exceeded' });
        return;
      }
      const player = this.state.players.get(client.sessionId);
      if (!player || !data) return;

      const coords = validateBlockCoord(data.x, data.y, data.z);
      if (!coords) {
        client.send('action_rejected', { type: 'block', reason: 'Invalid block coordinates' });
        return;
      }
      const [bx, by, bz] = coords;

      const blockId = validateBlockId(data.blockId);
      if (blockId === undefined) {
        client.send('action_rejected', { type: 'block', reason: 'Invalid block type' });
        return;
      }

      const dist = Math.hypot(bx + 0.5 - player.x, by + 0.5 - player.y, bz + 0.5 - player.z);
      if (dist > MAX_BLOCK_REACH_DISTANCE) {
        client.send('action_rejected', { type: 'block', reason: 'Target block out of reach' });
        return;
      }

      const key = `${bx},${by},${bz}`;
      this.state.blockMods.set(key, blockId === null ? '__AIR__' : blockId);

      if (this.linkedWorldId) {
        await store.applyBlockEdit(this.linkedWorldId, bx, by, bz, blockId);
      }

      this.broadcast('block_updated', {
        x: bx,
        y: by,
        z: bz,
        blockId,
        byPlayerId: player.playerId,
      });
    });

    // Validated & Rate-Limited Room Chat
    this.onMessage('chat', (client, data: ChatPayload) => {
      if (!this.rateLimiter.allow(`${client.sessionId}:chat`, 4, 1)) {
        client.send('action_rejected', { type: 'chat', reason: 'Slow down! Chat rate limit reached.' });
        return;
      }
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      const text = sanitizeText(data?.text, 200);
      if (!text) return;

      this.broadcast('chat', {
        playerId: player.playerId,
        username: player.username,
        text,
        timestamp: Date.now(),
      });
    });
  }

  async onAuth(_client: Client, options: Record<string, unknown> = {}): Promise<UserRecord> {
    let user: UserRecord | null = null;
    if (options.token) {
      const payload = verifySessionToken(options.token);
      if (!payload) throw new Error('Invalid or expired session token');
      user = await store.getUserById(payload.userId);
      if (!user) throw new Error('Account not found');
    } else if (options.username) {
      user = await store.createGuestUser(options.username, options.skinId);
    } else {
      throw new Error('Authentication token or guest username is required');
    }

    // Prevent unauthorized access to private worlds
    if (this.linkedWorldId) {
      const world = await store.getWorldById(this.linkedWorldId);
      if (world && !store.canAccessWorld(world, user.id)) {
        throw new Error('You do not have permission to join this private world');
      }
    }

    return user;
  }

  onJoin(client: Client, _options: Record<string, unknown>, user: UserRecord) {
    // Handle duplicate player sessions cleanly (disconnect stale duplicate session)
    for (const existing of this.clients) {
      if (existing.sessionId === client.sessionId) continue;
      const ep = this.state.players.get(existing.sessionId);
      if (ep && ep.playerId === user.id) {
        existing.leave(4001, 'Replaced by a newer session');
      }
    }

    const player = new PlayerState();
    player.playerId = user.id;
    player.sessionId = client.sessionId;
    player.username = user.username;
    player.skinId = user.skinId;
    player.x = 0;
    player.y = 18;
    player.z = 0;
    player.yaw = 0;
    player.pitch = 0;
    player.animState = 'idle';
    player.connected = true;
    player.lastUpdate = Date.now();

    this.state.players.set(client.sessionId, player);
    presence.setOnline({
      userId: user.id,
      username: user.username,
      worldId: this.linkedWorldId || this.roomId,
      worldName: this.state.serverName,
      protocol: 'colyseus',
      connectedAt: Date.now(),
    });
    this.updateRoomMetadata();

    client.send('welcome', {
      roomId: this.roomId,
      worldId: this.state.worldId,
      playerId: player.playerId,
      username: player.username,
      serverName: this.state.serverName,
      gameMode: this.state.gameMode,
      seed: this.state.seed,
      playerCount: this.clients.length,
      maxPlayers: this.maxClients,
    });

    this.broadcast('system_notice', {
      event: 'player_joined',
      playerId: player.playerId,
      username: player.username,
      message: `${player.username} joined the server`,
      playerCount: this.clients.length,
      timestamp: Date.now(),
    });
  }

  async onLeave(client: Client, consented: boolean) {
    const player = this.state.players.get(client.sessionId);
    if (!player) return;

    player.connected = false;

    // Persist player's latest position immediately on disconnect to prevent data loss
    if (this.linkedWorldId) {
      await store
        .saveWorldState(this.linkedWorldId, player.playerId, {
          pos: { x: player.x, y: player.y, z: player.z },
          yaw: player.yaw,
          pitch: player.pitch,
        })
        .catch(() => {});
    }

    try {
      if (!consented) {
        await this.allowReconnection(client, config.reconnectTimeoutSec);
        player.connected = true;
        player.lastUpdate = Date.now();
        this.broadcast('system_notice', {
          event: 'player_reconnected',
          playerId: player.playerId,
          username: player.username,
          message: `${player.username} reconnected`,
          playerCount: this.clients.length,
          timestamp: Date.now(),
        });
        return;
      }
    } catch {
      // Reconnection timeout expired
    }

    this.state.players.delete(client.sessionId);
    this.rateLimiter.clearPrefix(`${client.sessionId}:`);
    presence.setOffline(player.playerId, this.linkedWorldId || this.roomId);
    this.updateRoomMetadata();

    this.broadcast('system_notice', {
      event: 'player_left',
      playerId: player.playerId,
      username: player.username,
      message: `${player.username} left the server`,
      playerCount: this.clients.length,
      timestamp: Date.now(),
    });
  }

  async onDispose() {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.autoSaveInterval) clearInterval(this.autoSaveInterval);
    if (this.linkedWorldId) {
      const w = await store.getWorldById(this.linkedWorldId);
      if (w) await store.flushWorldToSupabase(w);
    }
  }

  private updateRoomMetadata() {
    this.setMetadata({
      worldId: this.state.worldId,
      serverName: this.state.serverName,
      description: this.state.description,
      gameMode: this.state.gameMode,
      seed: this.state.seed,
      isPrivate: this.isPrivateRoom,
    });
  }
}
