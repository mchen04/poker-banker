import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpsRequest } from 'node:https';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { closeOwnedServer } from '../scripts/close-server';
import { ownedMain, runOwned } from '../scripts/owned-command';
import type { ProcessOwner } from '../scripts/owned-process';
import { createUpdateProofProxy } from '../scripts/update-proof-proxy';

async function startUpstream(owner: ProcessOwner) {
  await mkdir('.cache', { recursive: true });
  const directory = await mkdtemp(resolve('.cache/proxy-test-upstream-'));
  owner.addCleanup('Test upstream TLS files', 'cleanup', () => rm(directory, { recursive: true, force: true }));
  const key = `${directory}/key.pem`;
  const cert = `${directory}/cert.pem`;
  await runOwned(owner, 'openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
  });
  owner.addCleanup('Test upstream server', 'pool', () => closeOwnedServer(server));
  await owner.launch(() => new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); accept(); });
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test upstream did not bind a loopback port');
  return `https://127.0.0.1:${address.port}`;
}

it('records deliveredAt after release for a held response body while keeping disconnectedAt unset during the hold', async () => {
  await ownedMain(async owner => {
    const upstream = await startUpstream(owner);
    const proxy = await createUpdateProofProxy(owner, upstream);
    const gate = proxy.hold({ path: '/api/sessions/1/entries/2/undo', method: 'POST', phase: 'body' });
    let headersReceived!: () => void;
    const headersPromise = new Promise<void>(resolve => { headersReceived = resolve; });
    const bodyPromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpsRequest(`${proxy.origin}/api/sessions/1/entries/2/undo`, { method: 'POST', rejectUnauthorized: false, agent: false }, response => {
        headersReceived();
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        response.on('error', reject);
      });
      req.on('error', reject);
      req.end('{}');
    });
    try {
      await headersPromise;
      await vi.waitFor(() => expect(gate.records[0]?.upstreamFinishedAt).toBeDefined());
      expect(gate.records[0]!.releasedAt).toBeUndefined();
      expect(gate.records[0]!.deliveredAt).toBeUndefined();
      expect(gate.records[0]!.disconnectedAt).toBeUndefined();
      gate.release();
      const result = await bodyPromise;
      expect(result).toEqual({ status: 200, body: '{"ok":true}' });
      await vi.waitFor(() => expect(gate.records[0]!.deliveredAt).toBeDefined());
      expect(gate.records[0]!.deliveredAt!).toBeGreaterThanOrEqual(gate.records[0]!.releasedAt!);
      expect(gate.records[0]!.disconnectedAt ?? Infinity).toBeGreaterThanOrEqual(gate.records[0]!.releasedAt!);
    } finally { gate.release(); }
  });
});

it('records disconnectedAt before release and omits deliveredAt when the client aborts during a held body', async () => {
  await ownedMain(async owner => {
    const upstream = await startUpstream(owner);
    const proxy = await createUpdateProofProxy(owner, upstream);
    const gate = proxy.hold({ path: '/api/sessions/1/entries/2/undo', method: 'POST', phase: 'body' });
    let headersReceived!: () => void;
    const headersPromise = new Promise<void>(resolve => { headersReceived = resolve; });
    const req = httpsRequest(`${proxy.origin}/api/sessions/1/entries/2/undo`, { method: 'POST', rejectUnauthorized: false, agent: false }, response => {
      headersReceived();
      response.on('error', () => {});
    });
    req.on('error', () => {});
    req.end('{}');
    try {
      await headersPromise;
      await vi.waitFor(() => expect(gate.records[0]?.upstreamFinishedAt).toBeDefined());
      expect(gate.records[0]!.disconnectedAt).toBeUndefined();
      req.destroy();
      await vi.waitFor(() => expect(gate.records[0]!.disconnectedAt).toBeDefined());
      expect(gate.records[0]!.releasedAt).toBeUndefined();
      gate.release();
      await vi.waitFor(() => expect(gate.records[0]!.releasedAt).toBeDefined());
      expect(gate.records[0]!.disconnectedAt!).toBeLessThanOrEqual(gate.records[0]!.releasedAt!);
      expect(gate.records[0]!.deliveredAt).toBeUndefined();
    } finally { req.destroy(); gate.release(); }
  });
});
