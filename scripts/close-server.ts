import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { Server as TlsServer } from 'node:tls';
import { withShutdownDeadline } from './owned-process';

type OwnedServer = {
  close(callback: (error?: Error) => void): unknown;
  closeAllConnections?: () => void;
};

type TrackableServer = OwnedServer & {
  on(event: string, listener: (...args: never[]) => void): unknown;
};

type TlsWrappedSocket = Duplex & { _parent?: Duplex };

const trackers = new WeakMap<OwnedServer, () => void>();

function retireSocket(socket: Duplex) {
  if (socket.destroyed) return;
  if (socket.writableFinished) { socket.destroy(); return; }
  if (socket.writableEnded) { socket.once('finish', () => { if (!socket.destroyed) socket.destroy(); }); return; }
  socket.end(() => { if (!socket.destroyed) socket.destroy(); });
}

// Node's server.close() only destroys sockets already marked idle after a completed request;
// it leaves 0-request preconnected TCP/TLS sockets open and keeps responses finishing after close()
// alive until keepAliveTimeout (5s > SHUTDOWN_GRACE_MS). Track sockets and active requests so
// graceful shutdown drops idle/preconnected sockets immediately while letting in-flight requests finish.
export function trackOwnedServer<T extends TrackableServer>(server: T): T {
  if (trackers.has(server)) return server;
  const isTls = server instanceof TlsServer;
  const rawSockets = new Set<Duplex>();
  const upgradedRaw = new WeakSet<Duplex>();
  const sockets = new Set<Duplex>();
  const activeRequests = new Map<Duplex, number>();
  const activeResponses = new Set<ServerResponse>();
  let closing = false;

  const trackActiveSocket = (socket: Duplex) => {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    socket.once('close', () => { sockets.delete(socket); activeRequests.delete(socket); });
  };

  const listen = server.on.bind(server) as (event: string, listener: (...args: unknown[]) => void) => unknown;
  if (isTls) {
    listen('connection', value => {
      const socket = value as Duplex;
      if (closing) { socket.destroy(); return; }
      rawSockets.add(socket);
      socket.once('close', () => rawSockets.delete(socket));
    });
    listen('secureConnection', value => {
      const socket = value as TlsWrappedSocket;
      if (socket._parent) { upgradedRaw.add(socket._parent); rawSockets.delete(socket._parent); }
      if (closing) { socket.destroy(); return; }
      trackActiveSocket(socket);
    });
  } else {
    listen('connection', value => {
      const socket = value as Duplex;
      if (closing) { socket.destroy(); return; }
      trackActiveSocket(socket);
    });
  }

  listen('request', (rawReq, rawRes) => {
    const req = rawReq as IncomingMessage;
    const res = rawRes as ServerResponse;
    const socket = req.socket;
    trackActiveSocket(socket);
    activeRequests.set(socket, (activeRequests.get(socket) ?? 0) + 1);
    activeResponses.add(res);
    if (closing && !res.headersSent) res.shouldKeepAlive = false;
    res.once('close', () => {
      activeResponses.delete(res);
      const remaining = Math.max(0, (activeRequests.get(socket) ?? 1) - 1);
      if (remaining === 0) activeRequests.delete(socket);
      else activeRequests.set(socket, remaining);
      if (closing && remaining === 0) retireSocket(socket);
    });
  });

  trackers.set(server, () => {
    closing = true;
    for (const res of activeResponses) {
      if (!res.headersSent) res.shouldKeepAlive = false;
    }
    for (const socket of [...rawSockets]) {
      if (!upgradedRaw.has(socket) && !socket.destroyed) socket.destroy();
    }
    for (const socket of [...sockets]) {
      if ((activeRequests.get(socket) ?? 0) === 0 && !socket.destroyed) socket.destroy();
    }
  });
  return server;
}

export async function closeOwnedServer(server: OwnedServer): Promise<void> {
  try {
    await withShutdownDeadline('Owned server close', () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      trackers.get(server)?.();
    }));
  } finally { server.closeAllConnections?.(); }
}
