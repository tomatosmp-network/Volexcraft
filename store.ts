import crypto from 'crypto';
import { runDbRequired, runDbSafely } from './supabase';
import {
  validateGuestUsername,
  validatePassword,
  validateSkinId,
  validateUsername,
  validateWorldOptions,
} from '../utils/validation';

export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  friendCode: string;
  isGuest: boolean;
  skinId: string;
  coins: number;
  settings: Record<string, unknown>;
  stats: { blocksBroken: number; blocksPlaced: number; mobsDefeated: number };
  unlockedPacks: string[];
  lastSeen: number;
}

export interface FriendRequestRecord {
  id: string;
  senderId: string;
  receiverId: string;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: number;
}

export interface PlayerWorldStateRecord {
  pos: { x: number; y: number; z: number };
  yaw: number;
  pitch: number;
  health: number;
  hunger: number;
  inventory: Record<string, number>;
  hotbar: string[];
  updatedAt: number;
}

export interface WorldRecord {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  seed: string;
  gameMode: 'survival' | 'creative';
  difficulty: string;
  preset: string;
  visibility: 'public' | 'private';
  maxPlayers: number;
  dayTime: number;
  weatherIdx: number;
  invites: Set<string>;
  blocks: Map<string, string | null>;
  playerStates: Map<string, PlayerWorldStateRecord>;
  updatedAt: number;
}

// Cryptographically strong password hashing using Node.js native scrypt (zero C++ native-build issues on Render)
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function generateFriendCode(): string {
  return 'VC-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

class DataStore {
  private users = new Map<string, UserRecord>();
  private usersByName = new Map<string, string>();
  private usersByCode = new Map<string, string>();
  private friendships = new Map<string, Set<string>>();
  private friendRequests = new Map<string, FriendRequestRecord>();
  private worlds = new Map<string, WorldRecord>();

  // ---------------- USERS & AUTH ----------------
  async registerUser(rawUsername: unknown, rawPassword: unknown, rawSkinId?: unknown): Promise<UserRecord> {
    const username = validateUsername(rawUsername);
    const password = validatePassword(rawPassword);
    const key = username.toLowerCase();

    if (this.usersByName.has(key)) {
      throw new Error('Username already taken');
    }

    const existingDb = await runDbSafely('check-username', async (sb) => {
      const { data } = await sb.from('vc_users').select('id').ilike('username', username).maybeSingle();
      return data;
    });
    if (existingDb) throw new Error('Username already taken');

    const user: UserRecord = {
      id: crypto.randomUUID(),
      username,
      passwordHash: hashPassword(password),
      friendCode: this.uniqueFriendCode(),
      isGuest: false,
      skinId: validateSkinId(rawSkinId),
      coins: 250,
      settings: {},
      stats: { blocksBroken: 0, blocksPlaced: 0, mobsDefeated: 0 },
      unlockedPacks: [],
      lastSeen: Date.now(),
    };

    this.indexUser(user);
    await this.persistUser(user);
    return user;
  }

  async createGuestUser(rawUsername: unknown, rawSkinId?: unknown): Promise<UserRecord> {
    const baseName = validateGuestUsername(rawUsername);
    let candidate = baseName;
    for (let i = 0; i < 6; i++) {
      if (!this.usersByName.has(candidate.toLowerCase())) break;
      candidate = `${baseName.slice(0, 14)}_${Math.floor(1000 + Math.random() * 9000)}`;
    }

    const user: UserRecord = {
      id: crypto.randomUUID(),
      username: candidate,
      passwordHash: hashPassword(crypto.randomBytes(24).toString('hex')),
      friendCode: this.uniqueFriendCode(),
      isGuest: true,
      skinId: validateSkinId(rawSkinId),
      coins: 250,
      settings: {},
      stats: { blocksBroken: 0, blocksPlaced: 0, mobsDefeated: 0 },
      unlockedPacks: [],
      lastSeen: Date.now(),
    };

    this.indexUser(user);
    await this.persistUser(user);
    return user;
  }

  async authenticateUser(rawUsername: unknown, rawPassword: unknown): Promise<UserRecord | null> {
    const username = String(rawUsername ?? '').trim();
    const password = String(rawPassword ?? '');
    if (!username || !password) return null;

    let user = this.findUserByUsernameSync(username);
    if (!user) {
      const dbRow = await runDbSafely('login-fetch', async (sb) => {
        const { data } = await sb.from('vc_users').select('*').ilike('username', username).maybeSingle();
        return data;
      });
      if (dbRow) {
        user = this.hydrateUser(dbRow);
        this.indexUser(user);
      }
    }
    if (!user || !verifyPassword(password, user.passwordHash)) return null;
    user.lastSeen = Date.now();
    await this.persistUser(user);
    return user;
  }

  async getUserById(id: string): Promise<UserRecord | null> {
    const cached = this.users.get(id);
    if (cached) return cached;
    const dbRow = await runDbSafely('get-user-id', async (sb) => {
      const { data } = await sb.from('vc_users').select('*').eq('id', id).maybeSingle();
      return data;
    });
    if (!dbRow) return null;
    const user = this.hydrateUser(dbRow);
    this.indexUser(user);
    return user;
  }

  async getUserByFriendCode(code: string): Promise<UserRecord | null> {
    const upper = code.trim().toUpperCase();
    const uid = this.usersByCode.get(upper);
    if (uid && this.users.has(uid)) return this.users.get(uid)!;

    const dbRow = await runDbSafely('get-user-code', async (sb) => {
      const { data } = await sb.from('vc_users').select('*').eq('friend_code', upper).maybeSingle();
      return data;
    });
    if (!dbRow) return null;
    const user = this.hydrateUser(dbRow);
    this.indexUser(user);
    return user;
  }

  async updateUserProfile(
    userId: string,
    patch: { skinId?: unknown; coins?: unknown; settings?: unknown; stats?: unknown; unlockedPacks?: unknown }
  ): Promise<UserRecord | null> {
    const user = await this.getUserById(userId);
    if (!user) return null;
    if (patch.skinId !== undefined) user.skinId = validateSkinId(patch.skinId);
    if (typeof patch.coins === 'number' && Number.isFinite(patch.coins) && patch.coins >= 0) {
      user.coins = Math.min(1000000, Math.floor(patch.coins));
    }
    if (patch.settings && typeof patch.settings === 'object' && !Array.isArray(patch.settings)) {
      user.settings = patch.settings as Record<string, unknown>;
    }
    if (patch.stats && typeof patch.stats === 'object') {
      const s = patch.stats as Record<string, unknown>;
      user.stats = {
        blocksBroken: Math.max(user.stats.blocksBroken, Number(s.blocksBroken) || 0),
        blocksPlaced: Math.max(user.stats.blocksPlaced, Number(s.blocksPlaced) || 0),
        mobsDefeated: Math.max(user.stats.mobsDefeated, Number(s.mobsDefeated) || 0),
      };
    }
    if (Array.isArray(patch.unlockedPacks)) {
      user.unlockedPacks = patch.unlockedPacks.filter((p): p is string => typeof p === 'string').slice(0, 40);
    }
    user.lastSeen = Date.now();
    await this.persistUser(user);
    return user;
  }

  // ---------------- FRIENDS ----------------
  async sendFriendRequest(senderId: string, targetFriendCode: string): Promise<{ request: FriendRequestRecord; target: UserRecord }> {
    const target = await this.getUserByFriendCode(targetFriendCode);
    if (!target) throw new Error('No player found with that Friend Code');
    if (target.id === senderId) throw new Error('You cannot add yourself as a friend');

    const myFriends = this.friendships.get(senderId);
    if (myFriends && myFriends.has(target.id)) throw new Error('Already friends with this player');

    for (const rq of this.friendRequests.values()) {
      if (rq.status === 'pending' && rq.senderId === senderId && rq.receiverId === target.id) {
        throw new Error('Friend request already sent');
      }
    }

    const reqRec: FriendRequestRecord = {
      id: crypto.randomUUID(),
      senderId,
      receiverId: target.id,
      status: 'pending',
      createdAt: Date.now(),
    };
    this.friendRequests.set(reqRec.id, reqRec);

    await runDbSafely('insert-friend-req', async (sb) => {
      await sb.from('vc_friend_requests').upsert({
        id: reqRec.id,
        sender_id: reqRec.senderId,
        receiver_id: reqRec.receiverId,
        status: reqRec.status,
      });
    });

    return { request: reqRec, target };
  }

  async respondFriendRequest(receiverId: string, requestId: string, action: 'accept' | 'reject'): Promise<void> {
    const rq = this.friendRequests.get(requestId);
    if (!rq || rq.receiverId !== receiverId || rq.status !== 'pending') {
      throw new Error('Friend request not found');
    }

    rq.status = action === 'accept' ? 'accepted' : 'rejected';

    if (action === 'accept') {
      this.addFriendshipMemory(rq.senderId, rq.receiverId);
      await runDbSafely('accept-friendship', async (sb) => {
        await sb.from('vc_friend_requests').update({ status: 'accepted' }).eq('id', rq.id);
        await sb.from('vc_friendships').upsert([
          { user_id: rq.senderId, friend_id: rq.receiverId },
          { user_id: rq.receiverId, friend_id: rq.senderId },
        ]);
      });
    } else {
      await runDbSafely('reject-friendship', async (sb) => {
        await sb.from('vc_friend_requests').update({ status: 'rejected' }).eq('id', rq.id);
      });
    }
  }

  async removeFriend(userId: string, friendId: string): Promise<void> {
    this.friendships.get(userId)?.delete(friendId);
    this.friendships.get(friendId)?.delete(userId);
    await runDbSafely('remove-friendship', async (sb) => {
      await sb.from('vc_friendships').delete().match({ user_id: userId, friend_id: friendId });
      await sb.from('vc_friendships').delete().match({ user_id: friendId, friend_id: userId });
    });
  }

  async getFriendsOverview(userId: string) {
    const friendIds = Array.from(this.friendships.get(userId) || []);
    const friends: UserRecord[] = [];
    for (const fid of friendIds) {
      const u = await this.getUserById(fid);
      if (u) friends.push(u);
    }

    const incoming: Array<{ id: string; sender_id: string; username: string; friend_code: string }> = [];
    const outgoing: Array<{ id: string; receiver_id: string; username: string; friend_code: string }> = [];

    for (const rq of this.friendRequests.values()) {
      if (rq.status !== 'pending') continue;
      if (rq.receiverId === userId) {
        const s = await this.getUserById(rq.senderId);
        if (s) incoming.push({ id: rq.id, sender_id: s.id, username: s.username, friend_code: s.friendCode });
      } else if (rq.senderId === userId) {
        const r = await this.getUserById(rq.receiverId);
        if (r) outgoing.push({ id: rq.id, receiver_id: r.id, username: r.username, friend_code: r.friendCode });
      }
    }

    return { friends, incomingRequests: incoming, outgoingRequests: outgoing };
  }

  // ---------------- WORLDS & CLOUD SAVING ----------------
  async createWorld(ownerId: string, rawOptions: Record<string, unknown>): Promise<WorldRecord> {
    const opts = validateWorldOptions(rawOptions);
    const world: WorldRecord = {
      id: crypto.randomUUID(),
      ownerId,
      name: opts.name,
      description: opts.description,
      seed: opts.seed,
      gameMode: opts.gameMode,
      difficulty: opts.difficulty,
      preset: opts.preset,
      visibility: opts.visibility,
      maxPlayers: opts.maxPlayers,
      dayTime: 0.25,
      weatherIdx: 0,
      invites: new Set<string>(),
      blocks: new Map<string, string | null>(),
      playerStates: new Map<string, PlayerWorldStateRecord>(),
      updatedAt: Date.now(),
    };

    this.worlds.set(world.id, world);
    await this.persistWorldMeta(world);
    return world;
  }

  async getWorldById(worldId: string): Promise<WorldRecord | null> {
    const cached = this.worlds.get(worldId);
    if (cached) return cached;

    const dbWorld = await runDbSafely('load-world', async (sb) => {
      const { data: w, error: worldError } = await sb.from('vc_worlds').select('*').eq('id', worldId).maybeSingle();
      if (worldError) throw worldError;
      if (!w) return null;
      const [{ data: invs, error: inviteError }, { data: pStates, error: stateError }] = await Promise.all([
        sb.from('vc_world_invites').select('user_id').eq('world_id', worldId),
        sb.from('vc_player_world_states').select('*').eq('world_id', worldId),
      ]);
      if (inviteError) throw inviteError;
      if (stateError) throw stateError;
      const blks: Array<{ coord_key: string; block_id: string | null }> = [];
      const pageSize = 1000;
      for (let from = 0; ; from += pageSize) {
        const { data, error } = await sb.from('vc_world_blocks')
          .select('coord_key, block_id').eq('world_id', worldId)
          .order('coord_key', { ascending: true }).range(from, from + pageSize - 1);
        if (error) throw error;
        const page = data || [];
        blks.push(...page);
        if (page.length < pageSize) break;
      }
      return { w, invs: invs || [], blks, pStates: pStates || [] };
    });

    if (!dbWorld) return null;
    const { w, invs, blks, pStates } = dbWorld;
    const rec: WorldRecord = {
      id: w.id,
      ownerId: w.owner_id,
      name: w.name,
      description: w.description || '',
      seed: w.seed || '1337',
      gameMode: w.game_mode === 'creative' ? 'creative' : 'survival',
      difficulty: w.difficulty || 'normal',
      preset: w.preset || 'multibiome',
      visibility: w.visibility === 'private' ? 'private' : 'public',
      maxPlayers: Number(w.max_players) || 8,
      dayTime: Number(w.day_time) || 0.25,
      weatherIdx: Number(w.weather_idx) || 0,
      invites: new Set(invs.map((i: { user_id: string }) => i.user_id)),
      blocks: new Map(blks.map((b: { coord_key: string; block_id: string | null }) => [b.coord_key, b.block_id])),
      playerStates: new Map(
        pStates.map((ps: Record<string, unknown>) => [
          String(ps.user_id),
          {
            pos: (ps.pos_json as { x: number; y: number; z: number }) || { x: 0, y: 18, z: 0 },
            yaw: Number(ps.yaw) || 0,
            pitch: Number(ps.pitch) || 0,
            health: Number(ps.health) || 20,
            hunger: Number(ps.hunger) || 20,
            inventory: (ps.inventory_json as Record<string, number>) || {},
            hotbar: Array.isArray(ps.hotbar_json) ? (ps.hotbar_json as string[]) : [],
            updatedAt: Date.now(),
          },
        ])
      ),
      updatedAt: new Date(w.updated_at || Date.now()).getTime(),
    };
    this.worlds.set(rec.id, rec);
    return rec;
  }

  canAccessWorld(world: WorldRecord, userId: string): boolean {
    if (world.visibility === 'public') return true;
    if (world.ownerId === userId) return true;
    return world.invites.has(userId);
  }

  async listPublicWorlds(): Promise<WorldRecord[]> {
    // Hydrate any public worlds from Supabase if not yet in memory
    const dbRows = await runDbSafely('list-public-worlds', async (sb) => {
      const { data } = await sb
        .from('vc_worlds')
        .select('id')
        .eq('visibility', 'public')
        .order('updated_at', { ascending: false })
        .limit(50);
      return data || [];
    });
    if (dbRows) {
      for (const r of dbRows) {
        if (!this.worlds.has(r.id)) await this.getWorldById(r.id);
      }
    }

    return Array.from(this.worlds.values())
      .filter((w) => w.visibility === 'public')
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listUserWorlds(userId: string): Promise<WorldRecord[]> {
    return Array.from(this.worlds.values())
      .filter((w) => w.ownerId === userId || w.invites.has(userId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async applyBlockEdit(worldId: string, x: number, y: number, z: number, blockId: string | null): Promise<void> {
    const world = await this.getWorldById(worldId);
    if (!world) return;
    const key = `${x},${y},${z}`;
    world.blocks.set(key, blockId);
    world.updatedAt = Date.now();
  }

  async saveWorldState(
    worldId: string,
    userId: string,
    payload: {
      pos?: { x: number; y: number; z: number };
      yaw?: number;
      pitch?: number;
      health?: number;
      hunger?: number;
      inventory?: Record<string, number>;
      hotbar?: string[];
      dayTime?: number;
      weatherIdx?: number;
      visibility?: 'public' | 'private';
      mods?: Array<[number, number, number, string | null]>;
    }
  ): Promise<void> {
    const world = await this.getWorldById(worldId);
    if (!world) throw new Error('World not found');
    if (!this.canAccessWorld(world, userId)) throw new Error('Unauthorized world save');

    const prevState = world.playerStates.get(userId) || {
      pos: { x: 0, y: 18, z: 0 },
      yaw: 0,
      pitch: 0,
      health: 20,
      hunger: 20,
      inventory: {},
      hotbar: [],
      updatedAt: Date.now(),
    };

    const nextState: PlayerWorldStateRecord = {
      pos: payload.pos && typeof payload.pos.x === 'number' ? payload.pos : prevState.pos,
      yaw: typeof payload.yaw === 'number' ? payload.yaw : prevState.yaw,
      pitch: typeof payload.pitch === 'number' ? payload.pitch : prevState.pitch,
      health: typeof payload.health === 'number' ? Math.max(0, Math.min(20, Math.round(payload.health))) : prevState.health,
      hunger: typeof payload.hunger === 'number' ? Math.max(0, Math.min(20, Math.round(payload.hunger))) : prevState.hunger,
      inventory: payload.inventory && typeof payload.inventory === 'object' ? payload.inventory : prevState.inventory,
      hotbar: Array.isArray(payload.hotbar) ? payload.hotbar.slice(0, 12) : prevState.hotbar,
      updatedAt: Date.now(),
    };
    world.playerStates.set(userId, nextState);

    if (world.ownerId === userId) {
      if (typeof payload.dayTime === 'number' && Number.isFinite(payload.dayTime)) world.dayTime = payload.dayTime;
      if (typeof payload.weatherIdx === 'number' && Number.isFinite(payload.weatherIdx)) world.weatherIdx = payload.weatherIdx;
      if (payload.visibility === 'public' || payload.visibility === 'private') world.visibility = payload.visibility;
    }

    if (Array.isArray(payload.mods)) {
      for (const entry of payload.mods) {
        if (Array.isArray(entry) && entry.length >= 4) {
          const key = `${Math.floor(entry[0])},${Math.floor(entry[1])},${Math.floor(entry[2])}`;
          world.blocks.set(key, entry[3] ?? null);
        }
      }
    }
    world.updatedAt = Date.now();

    await this.flushWorldToSupabase(world, userId);
  }

  async flushWorldToSupabase(world: WorldRecord, specificUserId?: string): Promise<void> {
    // No database configured is an intentional in-memory mode. Never report durable saves in that mode.
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;

    await this.persistWorldMeta(world);

    // Supabase/PostgREST request payloads should stay bounded. Upsert every block in batches;
    // do not slice the Map, which silently discarded older world edits.
    const allEntries = Array.from(world.blocks.entries());
    const batchSize = 500;
    for (let offset = 0; offset < allEntries.length; offset += batchSize) {
      const rows = allEntries.slice(offset, offset + batchSize).map(([coord_key, block_id]) => ({
        world_id: world.id,
        coord_key,
        block_id,
        updated_at: new Date().toISOString(),
      }));
      await runDbRequired(`flush-blocks-${offset / batchSize + 1}`, async (sb) => {
        const { error } = await sb.from('vc_world_blocks').upsert(rows, { onConflict: 'world_id,coord_key' });
        if (error) throw error;
      });
    }

    const userIds = specificUserId ? [specificUserId] : Array.from(world.playerStates.keys());
    for (const uid of userIds) {
      const ps = world.playerStates.get(uid);
      if (!ps) continue;
      await runDbRequired('flush-player-state', async (sb) => {
        const { error } = await sb.from('vc_player_world_states').upsert(
          {
            world_id: world.id, user_id: uid, pos_json: ps.pos, yaw: ps.yaw, pitch: ps.pitch,
            health: ps.health, hunger: ps.hunger, inventory_json: ps.inventory,
            hotbar_json: ps.hotbar, updated_at: new Date().toISOString(),
          },
          { onConflict: 'world_id,user_id' }
        );
        if (error) throw error;
      });
    }
  }


  // ---------------- INTERNAL HELPERS ----------------
  private findUserByUsernameSync(username: string): UserRecord | undefined {
    const id = this.usersByName.get(username.toLowerCase());
    return id ? this.users.get(id) : undefined;
  }

  private uniqueFriendCode(): string {
    for (let i = 0; i < 10; i++) {
      const code = generateFriendCode();
      if (!this.usersByCode.has(code)) return code;
    }
    return generateFriendCode();
  }

  private indexUser(user: UserRecord): void {
    this.users.set(user.id, user);
    this.usersByName.set(user.username.toLowerCase(), user.id);
    this.usersByCode.set(user.friendCode.toUpperCase(), user.id);
  }

  private addFriendshipMemory(a: string, b: string): void {
    if (!this.friendships.has(a)) this.friendships.set(a, new Set());
    if (!this.friendships.has(b)) this.friendships.set(b, new Set());
    this.friendships.get(a)!.add(b);
    this.friendships.get(b)!.add(a);
  }

  private hydrateUser(row: Record<string, unknown>): UserRecord {
    return {
      id: String(row.id),
      username: String(row.username),
      passwordHash: String(row.password_hash),
      friendCode: String(row.friend_code),
      isGuest: Boolean(row.is_guest),
      skinId: String(row.skin_id || 'explorer'),
      coins: Number(row.coins) || 250,
      settings: (row.settings_json as Record<string, unknown>) || {},
      stats: (row.stats_json as { blocksBroken: number; blocksPlaced: number; mobsDefeated: number }) || {
        blocksBroken: 0,
        blocksPlaced: 0,
        mobsDefeated: 0,
      },
      unlockedPacks: Array.isArray(row.unlocked_packs) ? (row.unlocked_packs as string[]) : [],
      lastSeen: new Date(String(row.last_seen || Date.now())).getTime(),
    };
  }

  private async persistUser(user: UserRecord): Promise<void> {
    await runDbSafely('upsert-user', async (sb) => {
      await sb.from('vc_users').upsert({
        id: user.id,
        username: user.username,
        password_hash: user.passwordHash,
        friend_code: user.friendCode,
        is_guest: user.isGuest,
        skin_id: user.skinId,
        coins: user.coins,
        settings_json: user.settings,
        stats_json: user.stats,
        unlocked_packs: user.unlockedPacks,
        last_seen: new Date(user.lastSeen).toISOString(),
      });
    });
  }

  private async persistWorldMeta(world: WorldRecord): Promise<void> {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return;
    await runDbRequired('upsert-world', async (sb) => {
      const { error } = await sb.from('vc_worlds').upsert({
        id: world.id, owner_id: world.ownerId, name: world.name, description: world.description,
        seed: world.seed, game_mode: world.gameMode, difficulty: world.difficulty, preset: world.preset,
        visibility: world.visibility, max_players: world.maxPlayers, day_time: world.dayTime,
        weather_idx: world.weatherIdx, updated_at: new Date(world.updatedAt).toISOString(),
      });
      if (error) throw error;
    });
  }
}

export const store = new DataStore();
