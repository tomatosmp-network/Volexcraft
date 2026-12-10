import { Schema, MapSchema, type } from '@colyseus/schema';

export class PlayerState extends Schema {
  @type('string') playerId: string = '';
  @type('string') sessionId: string = '';
  @type('string') username: string = 'Guest';
  @type('string') skinId: string = 'explorer';
  @type('number') x: number = 0;
  @type('number') y: number = 18;
  @type('number') z: number = 0;
  @type('number') yaw: number = 0;
  @type('number') pitch: number = 0;
  @type('string') animState: string = 'idle';
  @type('boolean') connected: boolean = true;
  @type('number') lastUpdate: number = 0;
}

export class VoxelWorldState extends Schema {
  @type('string') worldId: string = '';
  @type('string') serverName: string = 'VoxelCraft World';
  @type('string') description: string = 'VoxelCraft Multiplayer World';
  @type('string') gameMode: string = 'survival';
  @type('string') seed: string = '1337';
  @type('number') maxPlayers: number = 16;
  @type('number') serverTime: number = 0;
  @type({ map: PlayerState }) players = new MapSchema<PlayerState>();
  // Key: "x,y,z" -> Value: blockId string or "__AIR__" for broken blocks
  @type({ map: 'string' }) blockMods = new MapSchema<string>();
}
