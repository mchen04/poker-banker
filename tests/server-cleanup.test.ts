import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectNet } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as connectTls } from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import { closeOwnedServer, trackOwnedServer } from '../scripts/close-server';
import { SHUTDOWN_GRACE_MS } from '../scripts/owned-process';
import { cleanupLeaves } from './teardown';

afterEach(() => { vi.useRealTimers(); });

async function selfSignedTls() {
  const dir = await mkdtemp(join(tmpdir(), 'pb-close-server-tls-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  return { key, cert, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

it('bounds a stalled server close and releases its owned connections', async () => {
  vi.useFakeTimers();
  const closeAllConnections = vi.fn();
  const result = closeOwnedServer({ close: () => {}, closeAllConnections });
  const rejected = expect(result).rejects.toThrow('Owned server close exceeded shutdown deadline');
  await vi.advanceTimersByTimeAsync(SHUTDOWN_GRACE_MS);
  await rejected;
  expect(closeAllConnections).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves server errors while releasing owned connections', async () => {
  const closeAllConnections = vi.fn();
  await expect(closeOwnedServer({ close: callback => callback(new Error('close failed')), closeAllConnections })).rejects.toThrow('close failed');
  expect(closeAllConnections).toHaveBeenCalledOnce();
});

it('accepts a completed close without leaving a timer', async () => {
  vi.useFakeTimers();
  await expect(closeOwnedServer({ close: callback => callback() })).resolves.toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('finishes the other cleanup leaves before reporting a stalled resource', async () => {
  vi.useFakeTimers();
  const closed: string[] = [];
  const result = cleanupLeaves(() => new Promise(() => {}), () => { closed.push('second'); });
  const rejected = expect(result).rejects.toThrow('Test cleanup failed');
  await vi.advanceTimersByTimeAsync(SHUTDOWN_GRACE_MS);
  await rejected;
  expect(closed).toEqual(['second']);
  expect(vi.getTimerCount()).toBe(0);
});

it('closes a tracked HTTP server immediately when a client holds a 0-request preconnected socket', async () => {
  let serverAccepted!: () => void;
  const accepted = new Promise<void>(resolve => { serverAccepted = resolve; });
  const server = trackOwnedServer(createHttpServer((_req, res) => res.end('ok')));
  server.once('connection', serverAccepted);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const socket = connectNet(port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    await Promise.all([
      new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); }),
      accepted,
    ]);
    const started = performance.now();
    await closeOwnedServer(server);
    expect(performance.now() - started).toBeLessThan(1000);
  } finally {
    socket.destroy();
    await closeOwnedServer(server).catch(() => {});
  }
});

it('closes a tracked HTTPS server immediately with a 0-request TLS socket and stalled pre-TLS TCP socket', async () => {
  const tlsCreds = await selfSignedTls();
  let tcpAccepted = 0;
  let allTcpAccepted!: () => void;
  let tlsAccepted!: () => void;
  const twoTcp = new Promise<void>(resolve => { allTcpAccepted = resolve; });
  const oneTls = new Promise<void>(resolve => { tlsAccepted = resolve; });
  const server = trackOwnedServer(createHttpsServer({ key: tlsCreds.key, cert: tlsCreds.cert }, (_req, res) => res.end('ok')));
  server.on('connection', () => { if (++tcpAccepted === 2) allTcpAccepted(); });
  server.once('secureConnection', tlsAccepted);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const rawTcp = connectNet(port, '127.0.0.1');
  const spareTls = connectTls({ host: '127.0.0.1', port, rejectUnauthorized: false });
  rawTcp.on('error', () => {});
  spareTls.on('error', () => {});
  try {
    await Promise.all([
      new Promise<void>(resolve => rawTcp.once('connect', resolve)),
      new Promise<void>(resolve => spareTls.once('secureConnect', resolve)),
      twoTcp,
      oneTls,
    ]);
    const started = performance.now();
    await closeOwnedServer(server);
    expect(performance.now() - started).toBeLessThan(1000);
  } finally {
    rawTcp.destroy();
    spareTls.destroy();
    await closeOwnedServer(server).catch(() => {});
    await tlsCreds.cleanup();
  }
});

it.each([false, true])('finishes an in-flight keep-alive HTTPS response cleanly before retiring an allowHalfOpen socket (headersSent=%s)', async headersSent => {
  const tlsCreds = await selfSignedTls();
  let releaseResponse!: () => void;
  let reachedHandler!: () => void;
  const handlerReached = new Promise<void>(resolve => { reachedHandler = resolve; });
  const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
  const server = trackOwnedServer(createHttpsServer({ key: tlsCreds.key, cert: tlsCreds.cert }, (_req: IncomingMessage, res: ServerResponse) => {
    if (headersSent) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('part1-');
    }
    reachedHandler();
    void responseGate.then(() => {
      if (!headersSent) res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('part2');
    });
  }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const rawClient = connectNet({ host: '127.0.0.1', port, allowHalfOpen: true });
  rawClient.on('error', () => {});
  const client = connectTls({ socket: rawClient, rejectUnauthorized: false });
  let received = '';
  let clientError: Error | undefined;
  const clientEnded = new Promise<void>(resolve => {
    client.once('end', resolve);
    client.once('close', resolve);
  });
  client.on('data', chunk => { received += String(chunk); });
  client.on('error', error => { clientError = error; });
  try {
    await new Promise<void>(resolve => client.once('secureConnect', resolve));
    client.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
    await handlerReached;
    const started = performance.now();
    const closing = closeOwnedServer(server);
    releaseResponse();
    await closing;
    expect(performance.now() - started).toBeLessThan(1000);
    await Promise.race([clientEnded, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Client socket did not receive FIN')), 2000))]);
    expect(clientError).toBeUndefined();
    expect(received).toContain('part2');
    if (headersSent) expect(received).toContain('part1-');
    else expect(received).toMatch(/Connection:\s*close/i);
  } finally {
    releaseResponse();
    client.destroy();
    rawClient.destroy();
    await closeOwnedServer(server).catch(() => {});
    await tlsCreds.cleanup();
  }
});

it('still times out and forces closeAllConnections when a tracked server has a genuinely hung request', async () => {
  let reachedHandler!: () => void;
  const handlerReached = new Promise<void>(resolve => { reachedHandler = resolve; });
  const server = trackOwnedServer(createHttpServer((_req, _res) => { reachedHandler(); }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const socket = connectNet(port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    await new Promise<void>(resolve => socket.once('connect', resolve));
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await handlerReached;
    await expect(closeOwnedServer(server)).rejects.toThrow('Owned server close exceeded shutdown deadline');
  } finally {
    socket.destroy();
    await closeOwnedServer(server).catch(() => {});
  }
}, 10000);
