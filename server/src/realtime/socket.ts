import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { MAX_ROOMS_PER_SOCKET, WS_EVENTS } from "@ticketforge/shared";
import { config } from "../config.js";
import { logger } from "../infra/logger.js";
import { wsConnections } from "../infra/metrics.js";
import { verifyAccessToken } from "../modules/auth/tokens.js";

let io: Server | null = null;

export const roomFor = (scheduleId: string) => `schedule:${scheduleId}`;

/**
 * Socket.IO on the API's HTTP server.
 *
 * Multi-node without an adapter: every API node subscribes to the event bus and emits only to its
 * OWN sockets (io.local). A socket lives on exactly one node, so each client gets each update exactly
 * once, and nothing is fanned out twice through a pub/sub adapter.
 */
export function attachRealtime(server: HttpServer): Server {
  io = new Server(server, {
    path: "/socket.io",
    // Skip the long-polling upgrade dance: it costs a round trip and doubles setup during a rush.
    transports: ["websocket"],
    cors: { origin: config.clientOrigin, credentials: true },
    pingInterval: 25_000,
    pingTimeout: 20_000,
    maxHttpBufferSize: 4_096, // clients only send tiny subscribe messages
  });

  // Authenticate at the handshake, not per message. Anonymous sockets are fine (browsing the seat map
  // needs no login); an invalid token is rejected outright.
  io.use((socket, next) => {
    const token = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
    if (typeof token !== "string" || token.length === 0) {
      socket.data.userId = null;
      next();
      return;
    }
    verifyAccessToken(token)
      .then((user) => {
        socket.data.userId = user.id.toString();
        next();
      })
      .catch(() => next(new Error("Invalid token")));
  });

  io.on("connection", (socket) => {
    wsConnections.inc();
    socket.on(WS_EVENTS.subscribe, (scheduleId: unknown) => {
      if (typeof scheduleId !== "string" || !/^[1-9]\d{0,18}$/.test(scheduleId)) return;
      // socket.rooms always contains the socket's own id.
      if (socket.rooms.size - 1 >= MAX_ROOMS_PER_SOCKET && !socket.rooms.has(roomFor(scheduleId))) {
        socket.emit("error", { message: "Too many subscriptions" });
        return;
      }
      void socket.join(roomFor(scheduleId));
    });
    socket.on(WS_EVENTS.unsubscribe, (scheduleId: unknown) => {
      if (typeof scheduleId === "string") void socket.leave(roomFor(scheduleId));
    });
    socket.on("disconnect", () => wsConnections.dec());
  });

  logger.info("Realtime attached");
  return io;
}

export function realtime(): Server | null {
  return io;
}

export function connectedSockets(): number {
  return io?.engine.clientsCount ?? 0;
}

/** Disconnect clients but leave the HTTP server to Fastify, which drains in-flight requests. */
export async function closeRealtime(): Promise<void> {
  if (!io) return;
  const server = io;
  io = null;
  server.local.disconnectSockets(true);
  server.engine.close();
}
