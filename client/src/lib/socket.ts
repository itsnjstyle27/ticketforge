import { type SeatUpdate, type SeatsUpdateMessage, WS_EVENTS } from "@ticketforge/shared";
import { type Socket, io } from "socket.io-client";
import { getAccessToken } from "./api";

type Handlers = { onUpdates: (updates: SeatUpdate[]) => void; onResync: () => void };

/**
 * One socket for the app, many schedule subscriptions.
 *
 * The two details that separate this from a demo:
 * - Re-subscribe on EVERY (re)connect. Room membership is server-side state tied to the old socket;
 *   Socket.IO reconnects the transport but not the rooms, so a user who loses wifi in a lift would
 *   silently stop receiving updates and stare at a frozen map.
 * - Re-sync after any gap. Deltas are only meaningful on top of a known snapshot: after a reconnect,
 *   a skipped sequence number (the server drops deltas for slow clients) or a server hint, fetch a
 *   fresh status snapshot.
 */
class SeatSocket {
  private socket: Socket | null = null;
  private readonly subscriptions = new Map<string, Set<Handlers>>();
  private readonly lastSeq = new Map<string, number>();
  private everConnected = false;

  private ensure(): Socket {
    if (this.socket) return this.socket;
    const socket = io({
      path: "/socket.io",
      transports: ["websocket"],
      // A function, so a reconnect always presents the current (possibly refreshed) token.
      auth: (cb) => cb(getAccessToken() ? { token: getAccessToken() } : {}),
      reconnectionDelay: 500,
      reconnectionDelayMax: 5_000,
    });
    socket.on("connect", () => {
      for (const scheduleId of this.subscriptions.keys()) {
        socket.emit(WS_EVENTS.subscribe, scheduleId);
        this.lastSeq.delete(scheduleId);
        if (this.everConnected) this.resync(scheduleId);
      }
      this.everConnected = true;
    });
    socket.on(WS_EVENTS.seats, (message: SeatsUpdateMessage) => {
      const previous = this.lastSeq.get(message.scheduleId);
      this.lastSeq.set(message.scheduleId, message.seq);
      if (previous !== undefined && message.seq !== previous + 1) this.resync(message.scheduleId);
      for (const handlers of this.subscriptions.get(message.scheduleId) ?? []) handlers.onUpdates(message.updates);
    });
    socket.on(WS_EVENTS.resync, ({ scheduleId }: { scheduleId: string }) => this.resync(scheduleId));
    this.socket = socket;
    return socket;
  }

  private resync(scheduleId: string) {
    for (const handlers of this.subscriptions.get(scheduleId) ?? []) handlers.onResync();
  }

  subscribe(scheduleId: string, handlers: Handlers): () => void {
    const socket = this.ensure();
    let set = this.subscriptions.get(scheduleId);
    if (!set) {
      this.subscriptions.set(scheduleId, (set = new Set()));
      if (socket.connected) socket.emit(WS_EVENTS.subscribe, scheduleId);
    }
    set.add(handlers);
    return () => {
      set.delete(handlers);
      if (set.size === 0) {
        this.subscriptions.delete(scheduleId);
        this.lastSeq.delete(scheduleId);
        socket.emit(WS_EVENTS.unsubscribe, scheduleId);
      }
    };
  }

  /** useSyncExternalStore subscription for the connection indicator. */
  subscribeConnection = (listener: () => void): (() => void) => {
    const socket = this.ensure();
    socket.on("connect", listener);
    socket.on("disconnect", listener);
    return () => {
      socket.off("connect", listener);
      socket.off("disconnect", listener);
    };
  };

  getConnected = (): boolean => this.socket?.connected ?? false;
}

export const seatSocket = new SeatSocket();
