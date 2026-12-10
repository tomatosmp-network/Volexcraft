# VoxelCraft HTML Integration Guide

Your existing `voxel_sandbox_3d.html` already includes the REST & WebSocket client code. **No HTML rewrite is needed!**

## 1. Where to Configure the Backend URL in `voxel_sandbox_3d.html`

Open `voxel_sandbox_3d.html`, search for `VOXELCRAFT_CONFIG`, and set your deployed Render URL once:

```js
const VOXELCRAFT_CONFIG = {
  API_BASE_URL: 'https://your-voxelcraft-backend.onrender.com'
};
```

> **Security Rule**: Never place `SESSION_SECRET` or `SUPABASE_SERVICE_ROLE_KEY` in your HTML file.

## 2. Exact API Routes Supported (100% Compatible with `voxel_sandbox_3d.html`)

- **Health**: `GET /api/health`
- **Auth**: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/guest`, `POST /api/auth/logout`, `GET /api/auth/profile`, `PUT /api/auth/profile`
- **Friends**: `GET /api/friends`, `POST /api/friends/request`, `POST /api/friends/requests/:id/respond`, `DELETE /api/friends/:friendId`
- **Worlds**: `GET /api/worlds/public`, `GET /api/worlds`, `POST /api/worlds`, `GET /api/worlds/:id`, `PUT /api/worlds/:id/save`, `POST /api/worlds/:id/invite`, `DELETE /api/worlds/:id`
- **Colyseus Server Browser**: `GET /api/servers`, `POST /api/rooms`

## 3. Dual WebSocket Support

1. **Direct HTML Multiplayer Socket**: `wss://<your-host>/mp?token=<TOKEN>&worldId=<WORLD_ID>`
   - Events: `welcome`, `join`, `move`, `block`, `inventory`, `chat`, `leave`, `error`
2. **Colyseus SDK Room**: `voxel_world` via `new Colyseus.Client('wss://<your-host>')`


## Cloud save behavior
- With Supabase configured, block edits are persisted in batches and restored using paginated reads.
- If a configured database write fails, the save operation returns an error; check the server log and `/api/health`.
- Without Supabase, the backend is memory-only and data is not durable across restarts.
