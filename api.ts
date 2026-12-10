import { Router } from 'express';
import { matchMaker } from 'colyseus';
import { isSupabaseConfigured } from '../config';
import {
  AuthedRequest,
  formatPublicUser,
  requireAuth,
  revokeSessionToken,
  signSessionToken,
} from '../services/auth';
import { presence } from '../services/presence';
import { store } from '../services/store';
import { checkSupabaseHealth, getLastDbError } from '../services/supabase';
import { validateFriendCode, validateWorldOptions } from '../utils/validation';

export function createApiRouter(): Router {
  const router = Router();

  // ============================================================
  // 1. HEALTH CHECK
  // ============================================================
  router.get('/health', async (_req, res) => {
    try {
      const colyseusRooms = await matchMaker.query({ name: 'voxel_world' });
      const dbOk = isSupabaseConfigured ? await checkSupabaseHealth() : true;
      res.json({
        ok: true,
        service: 'VOXELCRAFT Colyseus Backend',
        status: isSupabaseConfigured && !dbOk ? 'degraded' : 'online',
        uptimeSec: Math.floor(process.uptime()),
        activeRooms: colyseusRooms.length,
        activeWorlds: presence.getActiveWorldCount(),
        onlinePlayers: presence.getTotalOnlinePlayers(),
        supabaseConfigured: isSupabaseConfigured,
        dbConnected: isSupabaseConfigured ? dbOk : null,
        dbWarning: getLastDbError(),
        timestamp: Date.now(),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // ============================================================
  // 2. ACCOUNTS & GUEST AUTH (Matches VoxelCraft HTML + Colyseus)
  // ============================================================
  router.post('/auth/register', async (req, res) => {
    try {
      const { username, password, skinId } = req.body || {};
      const user = await store.registerUser(username, password, skinId);
      const token = signSessionToken(user);
      const formatted = formatPublicUser(user);
      res.status(201).json({ token, user: formatted, player: formatted });
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes('taken') ? 409 : 400).json({ error: msg });
    }
  });

  router.post('/auth/login', async (req, res) => {
    try {
      const { username, password } = req.body || {};
      const user = await store.authenticateUser(username, password);
      if (!user) {
        res.status(401).json({ error: 'Invalid username or password' });
        return;
      }
      const token = signSessionToken(user);
      const formatted = formatPublicUser(user);
      res.json({ token, user: formatted, player: formatted });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/auth/guest', async (req, res) => {
    try {
      const { username, skinId } = req.body || {};
      const user = await store.createGuestUser(username, skinId);
      const token = signSessionToken(user);
      const formatted = formatPublicUser(user);
      res.status(201).json({ token, user: formatted, player: formatted, isGuest: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/auth/logout', requireAuth, (req: AuthedRequest, res) => {
    if (req.token) revokeSessionToken(req.token);
    res.json({ ok: true });
  });

  router.get('/auth/profile', requireAuth, (req: AuthedRequest, res) => {
    res.json({ user: formatPublicUser(req.user!) });
  });

  router.put('/auth/profile', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const updated = await store.updateUserProfile(req.user!.id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'User not found' });
        return;
      }
      res.json({ user: formatPublicUser(updated) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // ============================================================
  // 3. FRIENDS & FRIEND CODE SYSTEM
  // ============================================================
  router.get('/friends', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const data = await store.getFriendsOverview(req.user!.id);
      const friends = data.friends.map((f) => {
        const live = presence.getUser(f.id);
        return {
          id: f.id,
          username: f.username,
          friendCode: f.friendCode,
          skinId: f.skinId,
          online: Boolean(live),
          worldId: live?.worldId || null,
          worldName: live?.worldName || null,
        };
      });
      res.json({
        friendCode: req.user!.friendCode,
        friends,
        incomingRequests: data.incomingRequests,
        outgoingRequests: data.outgoingRequests,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/friends/request', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = validateFriendCode(req.body?.friendCode);
      const { request, target } = await store.sendFriendRequest(req.user!.id, code);
      res.status(201).json({
        ok: true,
        requestId: request.id,
        target: { id: target.id, username: target.username, friendCode: target.friendCode },
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.post('/friends/requests/:id/respond', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const action = req.body?.action === 'accept' ? 'accept' : req.body?.action === 'reject' ? 'reject' : null;
      if (!action) {
        res.status(400).json({ error: 'Action must be "accept" or "reject"' });
        return;
      }
      await store.respondFriendRequest(req.user!.id, req.params.id, action);
      res.json({ ok: true, action });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.delete('/friends/:friendId', requireAuth, async (req: AuthedRequest, res) => {
    await store.removeFriend(req.user!.id, req.params.friendId);
    res.json({ ok: true });
  });

  // ============================================================
  // 4. CLOUD WORLDS (Exact VoxelCraft HTML Endpoints)
  // ============================================================
  router.get('/worlds/public', async (_req, res) => {
    try {
      const list = await store.listPublicWorlds();
      const worlds = await Promise.all(
        list.map(async (w) => {
          const owner = await store.getUserById(w.ownerId);
          return {
            id: w.id,
            name: w.name,
            description: w.description,
            ownerId: w.ownerId,
            ownerName: owner?.username || 'Player',
            seed: w.seed,
            gameMode: w.gameMode,
            difficulty: w.difficulty,
            preset: w.preset,
            visibility: w.visibility,
            maxPlayers: w.maxPlayers,
            onlinePlayers: presence.getWorldOnlineCount(w.id),
            updatedAt: w.updatedAt,
          };
        })
      );
      res.json({ worlds });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get('/worlds', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const list = await store.listUserWorlds(req.user!.id);
      const worlds = await Promise.all(
        list.map(async (w) => {
          const owner = await store.getUserById(w.ownerId);
          return {
            id: w.id,
            name: w.name,
            description: w.description,
            ownerId: w.ownerId,
            ownerName: owner?.username || 'Player',
            isOwner: w.ownerId === req.user!.id,
            seed: w.seed,
            gameMode: w.gameMode,
            difficulty: w.difficulty,
            preset: w.preset,
            visibility: w.visibility,
            maxPlayers: w.maxPlayers,
            onlinePlayers: presence.getWorldOnlineCount(w.id),
            updatedAt: w.updatedAt,
          };
        })
      );
      res.json({ worlds });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post('/worlds', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const world = await store.createWorld(req.user!.id, req.body || {});
      res.status(201).json({
        world: {
          id: world.id,
          name: world.name,
          description: world.description,
          ownerId: world.ownerId,
          ownerName: req.user!.username,
          isOwner: true,
          seed: world.seed,
          gameMode: world.gameMode,
          difficulty: world.difficulty,
          preset: world.preset,
          visibility: world.visibility,
          maxPlayers: world.maxPlayers,
          onlinePlayers: 0,
          updatedAt: world.updatedAt,
        },
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  router.get('/worlds/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const world = await store.getWorldById(req.params.id);
      if (!world) {
        res.status(404).json({ error: 'World not found' });
        return;
      }
      if (!store.canAccessWorld(world, req.user!.id)) {
        res.status(403).json({ error: 'You do not have access to this private world' });
        return;
      }
      const ps = world.playerStates.get(req.user!.id);
      const mods: Array<[number, number, number, string | null]> = [];
      world.blocks.forEach((b, k) => {
        const parts = k.split(',');
        if (parts.length === 3) mods.push([Number(parts[0]), Number(parts[1]), Number(parts[2]), b]);
      });

      res.json({
        world: {
          id: world.id,
          name: world.name,
          infinite: true,
          seed: world.seed,
          gameMode: world.gameMode,
          difficulty: world.difficulty,
          preset: world.preset,
          visibility: world.visibility,
          maxPlayers: world.maxPlayers,
          dayTime: world.dayTime,
          weatherIdx: world.weatherIdx,
          isOwner: world.ownerId === req.user!.id,
          pos: ps?.pos || { x: 0, y: 18, z: 0 },
          yaw: ps?.yaw || 0,
          pitch: ps?.pitch || 0,
          health: ps?.health ?? 20,
          hunger: ps?.hunger ?? 20,
          inventory: ps?.inventory || null,
          hotbar: ps?.hotbar || null,
          mods,
        },
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.put('/worlds/:id/save', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await store.saveWorldState(req.params.id, req.user!.id, req.body || {});
      res.json({ ok: true });
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes('Unauthorized') ? 403 : 400).json({ error: msg });
    }
  });

  router.post('/worlds/:id/invite', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = validateFriendCode(req.body?.friendCode);
      const invited = await store.inviteToWorld(req.params.id, req.user!.id, code);
      res.json({
        ok: true,
        invited: { id: invited.id, username: invited.username, friendCode: invited.friendCode },
      });
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes('owner') ? 403 : 400).json({ error: msg });
    }
  });

  router.delete('/worlds/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await store.deleteWorld(req.params.id, req.user!.id);
      res.json({ ok: true });
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes('owner') ? 403 : 404).json({ error: msg });
    }
  });

  // ============================================================
  // 5. COLYSEUS SERVER BROWSER & ROOM CREATION
  // ============================================================
  router.get('/servers', async (_req, res) => {
    try {
      const rooms = await matchMaker.query({ name: 'voxel_world', private: false });
      const servers = rooms.map((r) => ({
        roomId: r.roomId,
        worldId: r.metadata?.worldId || r.roomId,
        serverName: r.metadata?.serverName || 'VoxelCraft World',
        description: r.metadata?.description || '',
        gameMode: r.metadata?.gameMode || 'survival',
        seed: r.metadata?.seed || '1337',
        playerCount: r.clients,
        maxPlayers: r.maxClients,
        locked: r.locked,
        status: r.locked ? 'full' : 'online',
        createdAt: r.createdAt,
      }));
      res.json({ servers, timestamp: Date.now() });
    } catch {
      res.status(500).json({ error: 'Failed to query active Colyseus servers' });
    }
  });

  router.post('/rooms', async (req, res) => {
    try {
      const opts = validateWorldOptions(req.body || {});
      const room = await matchMaker.createRoom('voxel_world', opts);
      res.status(201).json({ roomId: room.roomId, ...opts });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  return router;
}
