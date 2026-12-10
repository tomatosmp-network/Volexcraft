import dotenv from 'dotenv';

dotenv.config();

const rawSecret = (process.env.SESSION_SECRET || '').trim();
if (process.env.NODE_ENV === 'production' && rawSecret.length < 32) {
  throw new Error('SESSION_SECRET must be set to at least 32 characters in production.');
}

export const config = {
  port: Number(process.env.PORT || 2567),
  nodeEnv: process.env.NODE_ENV || 'development',
  sessionSecret: rawSecret || 'dev-only-voxelcraft-secret-change-in-prod',
  corsOrigins: (process.env.CORS_ORIGIN || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  maxPlayersDefault: Math.min(32, Math.max(2, Number(process.env.MAX_PLAYERS_DEFAULT || 16))),
  reconnectTimeoutSec: Math.min(60, Math.max(5, Number(process.env.RECONNECT_TIMEOUT_SEC || 20))),
  autoSaveIntervalSec: Math.min(300, Math.max(15, Number(process.env.AUTO_SAVE_INTERVAL_SEC || 45))),
  supabaseUrl: (process.env.SUPABASE_URL || '').trim(),
  supabaseServiceRoleKey: (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
};

export const isSupabaseConfigured = Boolean(
  config.supabaseUrl && config.supabaseServiceRoleKey
);
