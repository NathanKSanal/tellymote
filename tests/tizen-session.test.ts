/**
 * Session-level Samsung Tizen flow against a real TLS WebSocket mock TV.
 * Verifies the one-time allow prompt, token persistence and key/text routing.
 */
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LumaSession } from '../electron/core/session';
import { AppLog } from '../electron/core/log';
import { SettingsStore } from '../electron/core/settings';
import { DeviceRegistry } from '../electron/core/registry/devices';
import { SecretVault, type SecretCipher } from '../electron/core/security/vault';
import { FrameServer } from '../electron/core/streaming/frameServer';
import { unknownCapabilities, withRemoteSupport } from '../shared/capabilities';
import type { AppInfo, DiscoveredDevice, EventMap } from '../shared/types';
import { makeCertificate } from './helpers/certs';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
const cert = makeCertificate('127.0.0.1', 'server');

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const cipher: SecretCipher = {
  isAvailable: () => false,
  encrypt: (plaintext) => Buffer.from(plaintext, 'utf8'),
  decrypt: (payload) => payload.toString('utf8'),
};

interface MockTv {
  port: number;
  connections: Array<{ url: string; socket: WebSocket; received: Array<Record<string, unknown>> }>;
}

async function startMockTv(token = 'tok-xyz'): Promise<MockTv> {
  const connections: MockTv['connections'] = [];
  const httpsServer = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server: httpsServer });
  wss.on('connection', (socket, req) => {
    const url = req.url ?? '';
    const presented = new URL(url, 'https://127.0.0.1').searchParams.get('token');
    const record = { url, socket, received: [] as Array<Record<string, unknown>> };
    connections.push(record);
    socket.on('message', (raw) => record.received.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    if (presented && presented !== token) {
      socket.send(JSON.stringify({ event: 'ms.channel.unauthorized' }));
      return;
    }
    socket.send(JSON.stringify({ event: 'ms.channel.connect', data: { token, deviceName: 'Samsung Living Room' } }));
  });
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  const port = (httpsServer.address() as AddressInfo).port;
  closers.push(async () => {
    for (const connection of connections) connection.socket.terminate();
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
  });
  return { port, connections };
}

function makeSession(tvPort: number): { session: LumaSession; events: Array<{ channel: keyof EventMap; payload: unknown }>; vault: SecretVault } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'telly-tizen-'));
  tempDirs.push(directory);
  const appInfo: AppInfo = {
    version: '0.0.0-test',
    electron: '',
    chrome: '',
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    adbPath: null,
    mockServerSupported: false,
    userDataPath: directory,
    security: { vaultPersisted: false, warning: null },
  };
  const events: Array<{ channel: keyof EventMap; payload: unknown }> = [];
  const vault = new SecretVault(directory, cipher);
  const session = new LumaSession({
    directory,
    vault,
    settings: new SettingsStore(directory),
    registry: new DeviceRegistry(directory),
    log: new AppLog(),
    frameServer: new FrameServer(),
    appInfo,
    emit: (channel, payload) => events.push({ channel, payload }),
    tizenPort: tvPort,
  });
  return { session, events, vault };
}

function samsungDevice(): DiscoveredDevice {
  return {
    id: 'host:127.0.0.1',
    name: 'Samsung Living Room',
    manufacturer: 'Samsung',
    host: '127.0.0.1',
    addresses: ['127.0.0.1'],
    protocols: ['tizen-remote'],
    capabilities: withRemoteSupport(unknownCapabilities(), false, false, false, false, true),
    source: 'probe',
    lastSeen: Date.now(),
    reachable: true,
    trusted: false,
  };
}

describe('Samsung Tizen session flow', () => {
  it('asks for Allow once, stores the token, then sends keys and text', async () => {
    const tv = await startMockTv('tok-xyz');
    const { session, events, vault } = makeSession(tv.port);
    const device = samsungDevice();
    session['devices'] = [device];

    await session.connect(device.id);
    await vi.waitFor(() => expect(session.getStatus().prompt?.kind).toBe('tizen'));
    expect(session.getStatus().connection.phase).toBe('pairing');

    await vi.waitFor(() => expect(session.getStatus().connection.phase).toBe('connected'), { timeout: 8000 });
    const status = session.getStatus();
    expect(status.connection.remoteTransport).toBe('tizen');
    expect(status.prompt).toBeNull();
    // The first TCP connection requested the prompt; the second opened the live channel with the issued token.
    expect(new URL(tv.connections[0]!.url, 'https://x').searchParams.get('token')).toBeNull();
    expect(new URL(tv.connections[1]!.url, 'https://x').searchParams.get('token')).toBe('tok-xyz');
    expect(vault.get(`tizen-token:${device.id}`)).toBe('tok-xyz');

    const live = tv.connections[1]!;
    const home = await session.sendKey('home');
    expect(home.transport).toBe('tizen');
    await vi.waitFor(() => expect(live.received).toHaveLength(1));
    expect(live.received[0]).toEqual({
      method: 'ms.remote.control',
      params: { Cmd: 'Click', DataOfCmd: 'KEY_HOME', Option: 'false', TypeOfRemote: 'SendRemoteKey' },
    });

    const text = await session.sendText('hi');
    expect(text.transport).toBe('tizen');
    await vi.waitFor(() => expect(live.received.length).toBeGreaterThanOrEqual(3));

    await expect(session.listApps()).rejects.toThrow(/not implemented for Samsung Tizen/);
    await expect(session.launchApp('3201606009684')).rejects.toThrow(/not implemented yet/);

    const promptCount = events.filter((event) => event.channel === 'pairing:prompt' && event.payload !== null).length;
    expect(promptCount).toBe(1);

    // A fresh connect must reuse the stored token without another prompt.
    await session.disconnect();
    await session.connect(device.id);
    expect(session.getStatus().connection.phase).toBe('connected');
    expect(session.getStatus().connection.remoteTransport).toBe('tizen');
    const afterReconnect = events.filter((event) => event.channel === 'pairing:prompt' && event.payload !== null).length;
    expect(afterReconnect).toBe(1);
    expect(new URL(tv.connections.at(-1)!.url, 'https://x').searchParams.get('token')).toBe('tok-xyz');

    session.forget(device.id);
    expect(vault.get(`tizen-token:${device.id}`)).toBeFalsy();
    await session.disconnect();
  });

  it('re-asks for Allow when the TV rejects the saved token', async () => {
    const tv = await startMockTv('tok-new');
    const { session } = makeSession(tv.port);
    const device = samsungDevice();
    session['devices'] = [device];
    session['deps'].vault.set(`tizen-token:${device.id}`, 'tok-old');

    await session.connect(device.id);
    // The stale token is rejected → the session deletes it and opens the allow prompt again.
    await vi.waitFor(() => expect(session.getStatus().prompt?.kind).toBe('tizen'));
    await vi.waitFor(() => expect(session.getStatus().connection.phase).toBe('connected'), { timeout: 8000 });
    expect(session.getStatus().connection.remoteTransport).toBe('tizen');
    expect(session['deps'].vault.get(`tizen-token:${device.id}`)).toBe('tok-new');
    await session.disconnect();
  });
});

describe('Samsung Tizen discovery signals', () => {
  it('treats an open port 8002 as a Tizen remote and labels the vendor', async () => {
    const { DiscoveryService } = await import('../electron/core/discovery/discovery');
    const discovery = new DiscoveryService({
      mdns: async () => [],
      ssdp: async () => [],
      sweep: async () => new Map([['192.0.2.40', [8002]]]),
      arp: async () => [],
    });
    const outcome = await discovery.scan({ activeProbe: true, timeoutMs: 1200 });
    const device = outcome.devices.find((d) => d.host === '192.0.2.40');
    expect(device).toBeTruthy();
    expect(device!.protocols).toContain('tizen-remote');
    expect(device!.manufacturer).toBe('Samsung');
    expect(device!.capabilities.remote.state).toBe('supported');
    expect(device!.capabilities.screenCapture.state).toBe('unsupported');
  });
});
