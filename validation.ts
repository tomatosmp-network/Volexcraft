export const ALLOWED_ANIM_STATES = new Set([
  'idle',
  'walk',
  'run',
  'jump',
  'mine',
  'swim',
  'crouch',
]);

export const ALLOWED_GAME_MODES = new Set(['survival', 'creative']);
export const ALLOWED_DIFFICULTIES = new Set(['peaceful', 'easy', 'normal', 'hard']);
export const ALLOWED_PRESETS = new Set([
  'multibiome',
  'forest',
  'desert',
  'snow',
  'jungle',
  'ocean',
  'mountain',
  'flat',
]);
export const ALLOWED_VISIBILITIES = new Set(['public', 'private']);

// Allowlist covering all VoxelCraft 3D block types
export const ALLOWED_BLOCK_IDS = new Set([
  'grass', 'dirt', 'stone', 'cobblestone', 'sand', 'gravel', 'bedrock',
  'wood', 'oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'wood_oak',
  'planks', 'plank_oak', 'birch_planks', 'spruce_planks', 'leaves', 'birch_leaves', 'spruce_leaves',
  'glass', 'brick', 'bricks', 'sandstone', 'snow', 'ice', 'clay', 'terracotta',
  'coal_ore', 'iron_ore', 'gold_ore', 'diamond_ore', 'emerald_ore', 'redstone_ore', 'lapis_ore',
  'obsidian', 'glowstone', 'torch', 'lantern', 'crafting_table', 'furnace', 'chest', 'bookshelf', 'tnt',
  'wool', 'wool_white', 'wool_red', 'wool_blue', 'wool_green', 'wool_yellow', 'wool_black',
  'water', 'lava', 'cactus', 'pumpkin', 'melon', 'hay_bale', 'mossy_cobblestone', 'stone_bricks',
  'fence', 'door', 'ladder', 'bed', 'flower_red', 'flower_yellow', 'tall_grass', 'sapling'
]);

export function sanitizeText(input: unknown, maxLen: number): string {
  return String(input ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function validateUsername(input: unknown): string {
  const cleaned = String(input ?? '').trim();
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(cleaned)) {
    throw new Error('Username must be 3-20 letters, numbers, or underscores.');
  }
  return cleaned;
}

export function validateGuestUsername(input: unknown): string {
  const cleaned = String(input ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_]/g, '')
    .slice(0, 15);
  if (cleaned.length < 3) {
    throw new Error('Guest username must be 3-15 letters, numbers, or underscores.');
  }
  return cleaned;
}

export function validatePassword(input: unknown): string {
  const pw = String(input ?? '');
  if (pw.length < 6 || pw.length > 72) {
    throw new Error('Password must be 6-72 characters.');
  }
  return pw;
}

export function validateSkinId(input: unknown): string {
  const s = String(input ?? 'explorer').trim().toLowerCase();
  return /^[a-z0-9_-]{2,24}$/.test(s) ? s : 'explorer';
}

export function validateFriendCode(input: unknown): string {
  const c = String(input ?? '').trim().toUpperCase();
  if (!/^VC-[A-F0-9]{6}$/.test(c)) {
    throw new Error('Invalid Friend Code format (expected VC-XXXXXX).');
  }
  return c;
}

export function validateWorldOptions(raw: Record<string, unknown> = {}) {
  const name = sanitizeText(raw.name || raw.serverName || 'VoxelCraft World', 32) || 'VoxelCraft World';
  const description = sanitizeText(raw.description || 'VoxelCraft Multiplayer World', 120);
  const gameMode = ALLOWED_GAME_MODES.has(String(raw.gameMode || 'survival'))
    ? (String(raw.gameMode) as 'survival' | 'creative')
    : 'survival';
  const difficulty = ALLOWED_DIFFICULTIES.has(String(raw.difficulty || 'normal'))
    ? String(raw.difficulty)
    : 'normal';
  const preset = ALLOWED_PRESETS.has(String(raw.preset || 'multibiome'))
    ? String(raw.preset)
    : 'multibiome';
  const visibility = ALLOWED_VISIBILITIES.has(String(raw.visibility || (raw.isPrivate ? 'private' : 'public')))
    ? (String(raw.visibility || (raw.isPrivate ? 'private' : 'public')) as 'public' | 'private')
    : 'public';
  const seed = sanitizeText(raw.seed || String(Math.floor(100000 + Math.random() * 900000)), 18);
  const requestedMax = Number(raw.maxPlayers ?? raw.maxClients ?? 8);
  const maxPlayers = Number.isFinite(requestedMax)
    ? Math.min(32, Math.max(2, Math.floor(requestedMax)))
    : 8;

  return { name, description, gameMode, difficulty, preset, visibility, seed, maxPlayers };
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function validateBlockCoord(x: unknown, y: unknown, z: unknown): [number, number, number] | null {
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) return null;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  if (iy < -64 || iy > 256) return null;
  if (Math.abs(ix) > 100000 || Math.abs(iz) > 100000) return null;
  return [ix, iy, iz];
}

export function validateBlockId(blockId: unknown): string | null | undefined {
  if (blockId === null || blockId === '' || blockId === 'air') return null;
  if (typeof blockId !== 'string') return undefined;
  const id = blockId.trim().toLowerCase();
  if (!ALLOWED_BLOCK_IDS.has(id)) return undefined;
  return id;
}
