export interface OnlinePresence {
  userId: string;
  username: string;
  worldId: string | null;
  worldName: string | null;
  protocol: 'colyseus' | 'mp';
  connectedAt: number;
}

class PresenceTracker {
  private byUser = new Map<string, OnlinePresence>();
  private worldCounts = new Map<string, number>();

  setOnline(entry: OnlinePresence): void {
    const prev = this.byUser.get(entry.userId);
    if (prev && prev.worldId) {
      this.decrementWorld(prev.worldId);
    }
    this.byUser.set(entry.userId, entry);
    if (entry.worldId) {
      this.worldCounts.set(entry.worldId, (this.worldCounts.get(entry.worldId) || 0) + 1);
    }
  }

  setOffline(userId: string, worldId?: string | null): void {
    const prev = this.byUser.get(userId);
    if (!prev) return;
    if (worldId && prev.worldId && prev.worldId !== worldId) return;
    if (prev.worldId) this.decrementWorld(prev.worldId);
    this.byUser.delete(userId);
  }

  private decrementWorld(worldId: string): void {
    const next = (this.worldCounts.get(worldId) || 1) - 1;
    if (next <= 0) this.worldCounts.delete(worldId);
    else this.worldCounts.set(worldId, next);
  }

  getUser(userId: string): OnlinePresence | undefined {
    return this.byUser.get(userId);
  }

  getWorldOnlineCount(worldId: string): number {
    return this.worldCounts.get(worldId) || 0;
  }

  getTotalOnlinePlayers(): number {
    return this.byUser.size;
  }

  getActiveWorldCount(): number {
    return this.worldCounts.size;
  }
}

export const presence = new PresenceTracker();
