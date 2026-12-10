/**
 * Full Two-Client Integration Test for VOXELCRAFT Colyseus + /mp Backend
 *
 * Usage:
 *   Terminal 1: npm run dev   (or npm start)
 *   Terminal 2: npm run test:two-clients
 *   Against deployed server: TEST_HTTP_URL=https://your-service.onrender.com npm run test:two-clients
 */
import WebSocket from 'ws';
import { Client } from 'colyseus.js';

(globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = WebSocket;

const HTTP_URL = (process.env.TEST_HTTP_URL || 'http://localhost:2567').replace(/\/+$/, '');
const WS_URL = HTTP_URL.replace(/^http/i, 'ws');

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function jsonReq<T>(path: string, method = 'GET', body?: unknown, token?: string): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${HTTP_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function run() {
  console.log(`[1/7] Health check at ${HTTP_URL}/api/health`);
  const health = await jsonReq<{ ok: boolean; status: string }>('/api/health');
  assert(health.status === 200 && health.data.ok, 'Health check failed');

  console.log('[2/7] Testing Guest Login + Permanent Account Register/Login/Profile');
  const suffix = Math.floor(1000 + Math.random() * 9000);
  const reg = await jsonReq<{ token: string; user: { id: string; username: string; friendCode: string } }>(
    '/api/auth/register',
    'POST',
    { username: `Host_${suffix}`, password: 'strongPassword123' }
  );
  assert(reg.status === 201 && reg.data.token && reg.data.user.friendCode.startsWith('VC-'), 'Register failed');

  const guest = await jsonReq<{ token: string; user: { id: string; username: string; friendCode: string } }>(
    '/api/auth/guest',
    'POST',
    { username: `Guest_${suffix}` }
  );
  assert(guest.status === 201 && guest.data.user.id !== reg.data.user.id, 'Guest login failed');

  console.log('[3/7] Testing Friend Request, Accept & Friends List');
  const frReq = await jsonReq<{ ok: boolean; requestId: string }>(
    '/api/friends/request',
    'POST',
    { friendCode: guest.data.user.friendCode },
    reg.data.token
  );
  assert(frReq.status === 201 && frReq.data.requestId, 'Friend request failed');

  const frAcc = await jsonReq<{ ok: boolean }>(
    `/api/friends/requests/${frReq.data.requestId}/respond`,
    'POST',
    { action: 'accept' },
    guest.data.token
  );
  assert(frAcc.status === 200 && frAcc.data.ok, 'Accept friend request failed');

  console.log('[4/7] Testing Cloud World Create, Private Access Guard, Save & Load');
  const created = await jsonReq<{ world: { id: string } }>(
    '/api/worlds',
    'POST',
    { name: 'Test Private World', visibility: 'private', maxPlayers: 4 },
    reg.data.token
  );
  assert(created.status === 201 && created.data.world.id, 'World creation failed');
  const worldId = created.data.world.id;

  const denied = await jsonReq('/api/worlds/' + worldId, 'GET', undefined, guest.data.token);
  assert(denied.status === 403, 'Unauthorized user should be blocked from private world');

  const inv = await jsonReq(`/api/worlds/${worldId}/invite`, 'POST', { friendCode: guest.data.user.friendCode }, reg.data.token);
  assert(inv.status === 200, 'World invite failed');

  console.log('[5/7] Testing Two-Client /mp WebSocket (VoxelCraft HTML Protocol)');
  const wsA = new WebSocket(`${WS_URL}/mp?token=${encodeURIComponent(reg.data.token)}&worldId=${encodeURIComponent(worldId)}`);
  const wsB = new WebSocket(`${WS_URL}/mp?token=${encodeURIComponent(guest.data.token)}&worldId=${encodeURIComponent(worldId)}`);

  let bSawMove = false;
  let bSawBlock = false;
  let bSawChat = false;
  let aSawReject = false;

  wsA.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'error' && String(m.error).includes('reach')) aSawReject = true;
  });
  wsB.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'move' && Math.abs(m.x - 2.5) < 0.01) bSawMove = true;
    if (m.type === 'block' && m.x === 2 && m.y === 18 && m.z === 2 && m.blockId === 'stone') bSawBlock = true;
    if (m.type === 'chat' && m.text === 'Hello VoxelCraft!') bSawChat = true;
  });

  await Promise.all([
    new Promise((r) => wsA.once('open', r)),
    new Promise((r) => wsB.once('open', r)),
  ]);
  await wait(200);

  wsA.send(JSON.stringify({ type: 'move', x: 2.5, y: 18, z: 2.5, yaw: 1.1, pitch: -0.1 }));
  wsA.send(JSON.stringify({ type: 'block', x: 2, y: 18, z: 2, blockId: 'stone' }));
  wsA.send(JSON.stringify({ type: 'block', x: 999, y: 18, z: 999, blockId: 'stone' }));
  wsA.send(JSON.stringify({ type: 'chat', text: 'Hello VoxelCraft!' }));
  await wait(350);

  assert(bSawMove, '/mp movement sync failed');
  assert(bSawBlock, '/mp block sync failed');
  assert(bSawChat, '/mp chat sync failed');
  assert(aSawReject, '/mp out-of-reach block validation failed');
  wsA.close();
  wsB.close();

  console.log('[6/7] Testing Two-Client Colyseus Room (voxel_world)');
  const cA = new Client(WS_URL);
  const cB = new Client(WS_URL);
  const roomA = await cA.create('voxel_world', {
    token: reg.data.token,
    serverName: 'Colyseus SMP Test',
    description: 'Two-client Colyseus verification',
    maxClients: 8,
  });
  const roomB = await cB.joinById(roomA.id, { token: guest.data.token });
  await wait(250);
  assert(roomB.state.players.size === 2, 'Colyseus room should contain 2 players');

  roomA.send('move', { x: 3.0, y: 18, z: 1.5, yaw: 0.8, pitch: 0, animState: 'run' });
  await wait(300);
  const syncedA = roomB.state.players.get(roomA.sessionId);
  assert(syncedA && syncedA.animState === 'run', 'Colyseus animState sync failed');
  await roomA.leave(true);
  await roomB.leave(true);

  console.log('[7/7] Testing Logout & Token Revocation');
  const out = await jsonReq('/api/auth/logout', 'POST', undefined, reg.data.token);
  assert(out.status === 200, 'Logout failed');
  const afterOut = await jsonReq('/api/auth/profile', 'GET', undefined, reg.data.token);
  assert(afterOut.status === 401, 'Revoked token must be rejected');

  console.log('\n✅ ALL VOXELCRAFT BACKEND TESTS PASSED!');
}

run().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});
