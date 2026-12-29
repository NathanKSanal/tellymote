import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { TizenClient, TizenError } from '../electron/core/remote/tizen/client';
import { makeCertificate } from './helpers/certs';

type Mode = 'allow' | 'deny' | 'require-token';

interface MockTizen {
  port: number;
  connections: Array<{ url: string; sockets: WebSocket[] }>;
  close: () => Promise<void>;
}

const servers: MockTizen[] = [];
const clients: TizenClient[] = [];
const cert = makeCertificate('127.0.0.1', 'server');

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) {
    for (const connection of server.connections) {
      for (const socket of connection.sockets) socket.terminate();
    }
    await server.close();
  }
});

async function startMockTizen(mode: Mode = 'allow', token = 'tok-123'): Promise<MockTizen> {
  const connections: Array<{ url: string; sockets: WebSocket[] }> = [];
  const httpsServer = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server: httpsServer });
  wss.on('connection', (socket, req) => {
    const url = req.url ?? '';
    const record = { url, sockets: [socket] };
    connections.push(record);
    const presented = new URL(url, 'https://127.0.0.1').searchParams.get('token');
    if (mode === 'deny') {
      socket.send(JSON.stringify({ event: 'ms.channel.unauthorized' }));
      return;
    }
    if (mode === 'require-token' && presented !== token) {
      socket.send(JSON.stringify({ event: 'ms.channel.unauthorized' }));
      return;
    }
    socket.send(
      JSON.stringify({
        event: 'ms.channel.connect',
        data: { token, deviceName: 'Living room TV', model: 'QE55Q70A', clients: [] },
      }),
    );
  });
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  const port = (httpsServer.address() as AddressInfo).port;
  const mock: MockTizen = {
    port,
    connections,
    close: () => new Promise((resolve) => httpsServer.close(() => resolve())),
  };
  servers.push(mock);
  return mock;
}

function waitForMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    socket.once('message', (raw) => resolve(JSON.parse(raw.toString()) as Record<string, unknown>));
  });
}

describe('Samsung Tizen client', () => {
  it('connects over TLS with the base64 client name and captures the issued token', async () => {
    const mock = await startMockTizen('allow');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    const info = await client.connect();
    expect(info.token).toBe('tok-123');
    expect(info.deviceName).toBe('Living room TV');
    expect(client.isConnected).toBe(true);
    const query = new URL(mock.connections[0]!.url, 'https://127.0.0.1').searchParams;
    expect(Buffer.from(query.get('name') ?? '', 'base64').toString('utf8')).toBe('TellyMote');
    expect(query.get('token')).toBeNull();
    expect(mock.connections[0]!.url).toContain('/api/v2/channels/samsung.remote.control');
  });

  it('passes a saved token back and skips the allow prompt', async () => {
    const mock = await startMockTizen('require-token', 'tok-123');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    const info = await client.connect({ token: 'tok-123' });
    expect(info.token).toBe('tok-123');
    expect(client.isConnected).toBe(true);
    expect(new URL(mock.connections[0]!.url, 'https://127.0.0.1').searchParams.get('token')).toBe('tok-123');
  });

  it('reports a saved token the TV no longer accepts', async () => {
    const mock = await startMockTizen('require-token', 'tok-123');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    await expect(client.connect({ token: 'stale' })).rejects.toMatchObject({ code: 'TOKEN_REJECTED' });
    expect(client.isConnected).toBe(false);
  });

  it('reports a declined allow prompt', async () => {
    const mock = await startMockTizen('deny');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    const error = await client.connect().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TizenError);
    expect((error as TizenError).code).toBe('PAIRING_REJECTED');
  });

  it('fails clearly when nothing answers on the remote port', async () => {
    const mock = await startMockTizen('allow');
    const client = new TizenClient('127.0.0.1', mock.port);
    await mock.close();
    servers.splice(servers.indexOf(mock), 1);
    const error = await client.connect().catch((err: unknown) => err);
    expect((error as TizenError).code).toBe('UNREACHABLE');
  });

  it('sends Click, Press and Release key frames', async () => {
    const mock = await startMockTizen('allow');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    await client.connect();
    const socket = mock.connections[0]!.sockets[0]!;

    let next = waitForMessage(socket);
    const home = client.key('home');
    expect(home.rttMs).toBeGreaterThanOrEqual(0);
    expect(await next).toEqual({
      method: 'ms.remote.control',
      params: { Cmd: 'Click', DataOfCmd: 'KEY_HOME', Option: 'false', TypeOfRemote: 'SendRemoteKey' },
    });

    next = waitForMessage(socket);
    client.key('select', 'down');
    expect((await next).params).toEqual({
      Cmd: 'Press',
      DataOfCmd: 'KEY_ENTER',
      Option: 'false',
      TypeOfRemote: 'SendRemoteKey',
    });

    next = waitForMessage(socket);
    client.key('select', 'up');
    expect((await next).params).toMatchObject({ Cmd: 'Release', DataOfCmd: 'KEY_ENTER' });

    next = waitForMessage(socket);
    const menu = client.key('settings');
    expect((await next).params).toMatchObject({ DataOfCmd: 'KEY_MENU' });
    expect(menu.note).toMatch(/KEY_MENU/);
  });

  it('primes text once and sends base64 SendInputString frames', async () => {
    const mock = await startMockTizen('allow');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    await client.connect();
    const socket = mock.connections[0]!.sockets[0]!;

    let next = waitForMessage(socket);
    client.text('Hello');
    expect(await next).toEqual({
      method: 'ms.channel.emit',
      params: { event: 'custom.remote.textReceived', to: 'broadcast' },
    });
    next = waitForMessage(socket);
    expect(await next).toEqual({
      method: 'ms.remote.control',
      params: {
        Cmd: Buffer.from('Hello', 'utf8').toString('base64'),
        DataOfCmd: 'base64',
        TypeOfRemote: 'SendInputString',
      },
    });

    next = waitForMessage(socket);
    client.text(' again');
    expect(await next).toEqual({
      method: 'ms.remote.control',
      params: {
        Cmd: Buffer.from(' again', 'utf8').toString('base64'),
        DataOfCmd: 'base64',
        TypeOfRemote: 'SendInputString',
      },
    });
  });

  it('emits disconnected when the TV closes the channel', async () => {
    const mock = await startMockTizen('allow');
    const client = new TizenClient('127.0.0.1', mock.port);
    clients.push(client);
    await client.connect();
    const closed = new Promise<void>((resolve) => client.once('disconnected', () => resolve()));
    mock.connections[0]!.sockets[0]!.close();
    await closed;
    expect(client.isConnected).toBe(false);
    expect(() => client.key('home')).toThrow(/not connected/);
  });
});
