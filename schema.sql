-- ============================================================
-- VOXELCRAFT Colyseus Backend — Optional Supabase / PostgreSQL Schema
-- Run this script once in Supabase SQL Editor if you enable Supabase
-- persistence via SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
-- ============================================================

CREATE TABLE IF NOT EXISTS vc_users (
  id UUID PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  friend_code TEXT NOT NULL UNIQUE,
  is_guest BOOLEAN NOT NULL DEFAULT FALSE,
  skin_id TEXT NOT NULL DEFAULT 'explorer',
  coins INTEGER NOT NULL DEFAULT 250,
  settings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  stats_json JSONB NOT NULL DEFAULT '{"blocksBroken":0,"blocksPlaced":0,"mobsDefeated":0}'::jsonb,
  unlocked_packs JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vc_users_username_lower ON vc_users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_vc_users_friend_code ON vc_users (UPPER(friend_code));

CREATE TABLE IF NOT EXISTS vc_friend_requests (
  id UUID PRIMARY KEY,
  sender_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  receiver_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sender_id, receiver_id)
);

CREATE TABLE IF NOT EXISTS vc_friendships (
  user_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  friend_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, friend_id)
);

CREATE TABLE IF NOT EXISTS vc_worlds (
  id UUID PRIMARY KEY,
  owner_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  seed TEXT NOT NULL DEFAULT '1337',
  game_mode TEXT NOT NULL DEFAULT 'survival' CHECK (game_mode IN ('survival', 'creative')),
  difficulty TEXT NOT NULL DEFAULT 'normal',
  preset TEXT NOT NULL DEFAULT 'multibiome',
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
  max_players INTEGER NOT NULL DEFAULT 8,
  day_time DOUBLE PRECISION NOT NULL DEFAULT 0.25,
  weather_idx INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vc_worlds_visibility ON vc_worlds (visibility, updated_at DESC);

CREATE TABLE IF NOT EXISTS vc_world_invites (
  world_id UUID NOT NULL REFERENCES vc_worlds(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, user_id)
);

CREATE TABLE IF NOT EXISTS vc_world_blocks (
  world_id UUID NOT NULL REFERENCES vc_worlds(id) ON DELETE CASCADE,
  coord_key TEXT NOT NULL,
  block_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, coord_key)
);

CREATE TABLE IF NOT EXISTS vc_player_world_states (
  world_id UUID NOT NULL REFERENCES vc_worlds(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  pos_json JSONB NOT NULL DEFAULT '{"x":0,"y":18,"z":0}'::jsonb,
  yaw DOUBLE PRECISION NOT NULL DEFAULT 0,
  pitch DOUBLE PRECISION NOT NULL DEFAULT 0,
  health INTEGER NOT NULL DEFAULT 20,
  hunger INTEGER NOT NULL DEFAULT 20,
  inventory_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  hotbar_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (world_id, user_id)
);
