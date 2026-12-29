import { EventEmitter } from 'node:events';
import net from 'node:net';
import WebSocket from 'ws';
import type { RemoteKey } from '../../../../shared/types';

export const TIZEN_WS_PORT = 8002;
export const TIZEN_REST_PORT = 8001;

/** Samsung Tizen remote channel (WebSocket API v2). */
const TIZEN_CHANNEL = '/api/v2/channels/samsung.remote.control';
/** Base64 of the client name the TV shows in its allow prompt. */
const CLIENT_NAME = Buffer.from('TellyMote', 'utf8').toString('base64');

export type TizenErrorCode =
  | 'UNREACHABLE'
  | 'PAIRING_REJECTED'
  | 'PAIRING_TIMEOUT'
  | 'TOKEN_REJECTED'
  | 'REMOTE_UNAVAILABLE'
  | 'UNSUPPORTED_COMMAND';

export class TizenError extends Error {
  constructor(
    readonly code: TizenErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TizenError';
  }
}

export interface TizenConnectOptions {
  /** Token returned by an earlier allow prompt, if this laptop has one. */
  token?: string | null;
  /** How long the TV's allow prompt may stay unanswered. */
  allowTimeoutMs?: number;
}

export interface TizenSessionInfo {
  /** Token the TV issued for this client. Persist it and pass it back next time. */
  token: string | null;
  deviceName?: string;
  model?: string;
}

interface TizenMessage {
  event?: string;
  method?: string;
  params?: unknown;
  data?: {
    token?: string;
    deviceName?: string;
    model?: string;
    message?: string;
    [key: string]: unknown;
  };
}

/**
 * Samsung Tizen Smart TV remote over Samsung's own WebSocket API (port 8002).
 *
 * The first connection opens an "Allow" prompt on the TV. Once the owner allows
 * it, the TV returns a token; passing that token back skips the prompt on later
 * connections (unless the TV is set to notify on every connection). Keys are
 * `ms.remote.control` Click/Press/Release messages; text uses Samsung's
 * SendInputString command.
 *
 * This channel only carries remote-key and text input. Tizen exposes no screen
 * capture over it.
 */
export class TizenClient extends EventEmitter {
  private socket: WebSocket | null = null;
  private connected = false;
  private textPrimed = false;
  private readonly host: string;
  private readonly port: number;

  constructor(host: string, port = TIZEN_WS_PORT) {
    super();
    if (!net.isIPv4(host)) throw new TizenError('UNREACHABLE', 'Samsung Tizen control requires an IPv4 address.');
    this.host = host;
    this.port = port;
  }

  get isConnected(): boolean {
    return this.connected && this.socket?.readyState === WebSocket.OPEN;
  }

  /**
   * Opens the channel and waits for the TV to accept it. Resolves with the
   * issued token once the owner taps Allow on the TV.
   */
  connect(options: TizenConnectOptions = {}): Promise<TizenSessionInfo> {
    const token = options.token?.trim() || null;
    const allowTimeoutMs = options.allowTimeoutMs ?? 90_000;
    const url = new URL(`wss://${this.host}:${this.port}${TIZEN_CHANNEL}`);
    url.searchParams.set('name', CLIENT_NAME);
    if (token) url.searchParams.set('token', token);

    return new Promise<TizenSessionInfo>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;

      const finish = (err: TizenError | null, info?: TizenSessionInfo) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) {
          this.close();
          reject(err);
        } else {
          resolve(info ?? { token: null });
        }
      };

      // The TV uses a self-signed certificate on its own LAN address; there is
      // no PKI to validate. The connection never leaves the local network.
      const socket = new WebSocket(url.toString(), {
        rejectUnauthorized: false,
        perMessageDeflate: false,
        handshakeTimeout: 6000,
        maxPayload: 1024 * 1024,
      });
      this.socket = socket;

      const armTimer = (ms: number, message: string, code: TizenErrorCode) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => finish(new TizenError(code, message)), ms);
        timer.unref?.();
      };
      armTimer(
        allowTimeoutMs,
        'The TV did not answer the allow prompt. Accept "TellyMote" on the TV screen, or check that pop-ups are not blocked.',
        'PAIRING_TIMEOUT',
      );

      socket.on('open', () => {
        // Waiting for the prompt can take as long as the owner needs (capped).
        armTimer(
          allowTimeoutMs,
          'The TV showed the allow prompt but it was not accepted in time. Connect again and tap Allow on the TV.',
          'PAIRING_TIMEOUT',
        );
      });

      socket.on('message', (raw: WebSocket.RawData) => {
        let message: TizenMessage;
        try {
          message = JSON.parse(raw.toString()) as TizenMessage;
        } catch {
          return;
        }
        if (message.event === 'ms.channel.connect') {
          const issued = typeof message.data?.token === 'string' && message.data.token ? message.data.token : null;
          this.connected = true;
          this.textPrimed = false;
          socket.removeAllListeners('error');
          socket.on('error', () => undefined);
          socket.on('close', () => {
            const wasConnected = this.connected;
            this.connected = false;
            if (this.socket === socket) this.socket = null;
            if (wasConnected) this.emit('disconnected');
          });
          finish(null, {
            token: issued,
            deviceName: typeof message.data?.deviceName === 'string' ? message.data.deviceName : undefined,
            model: typeof message.data?.model === 'string' ? message.data.model : undefined,
          });
          return;
        }
        if (message.event === 'ms.channel.unauthorized') {
          finish(
            token
              ? new TizenError(
                  'TOKEN_REJECTED',
                  'The TV rejected the saved permission. It will ask you to allow TellyMote again.',
                )
              : new TizenError('PAIRING_REJECTED', 'The allow prompt was declined or dismissed on the TV.'),
          );
          return;
        }
        if (message.event === 'ms.error') {
          const detail = typeof message.data?.message === 'string' ? message.data.message : '';
          if (!settled) {
            finish(new TizenError('REMOTE_UNAVAILABLE', detail || 'The TV rejected the Tizen remote channel.'));
          }
        }
      });

      socket.on('unexpected-response', (_req, res) => {
        finish(
          new TizenError(
            'REMOTE_UNAVAILABLE',
            `The TV refused the remote channel (HTTP ${res.statusCode ?? 0}). A 403 usually means the channel is disabled or the access notification was denied.`,
          ),
        );
      });

      socket.on('error', (err: NodeJS.ErrnoException) => {
        finish(
          new TizenError(
            'UNREACHABLE',
            err.code === 'ECONNREFUSED'
              ? 'Nothing answered on port 8002. The TV may be off, on another network, or not be a Samsung Tizen model.'
              : err.message || 'The Samsung TV could not be reached.',
          ),
        );
      });

      socket.on('close', () => {
        if (!settled) {
          finish(
            new TizenError(
              'REMOTE_UNAVAILABLE',
              'The TV closed the remote channel before it was accepted. Check Device Connection Manager → Access Notification Settings on the TV.',
            ),
          );
        }
      });
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.textPrimed = false;
    if (socket) {
      socket.removeAllListeners('message');
      socket.removeAllListeners('close');
      try {
        socket.close();
      } catch {
        /* already closing */
      }
      // A TV that stopped answering must not keep the socket half-open.
      setTimeout(() => socket.terminate(), 250).unref?.();
    }
  }

  private send(payload: unknown): void {
    if (!this.isConnected || !this.socket) {
      throw new TizenError('REMOTE_UNAVAILABLE', 'The Samsung TV remote channel is not connected.');
    }
    this.socket.send(JSON.stringify(payload));
  }

  /** Sends a mapped remote key. `down`/`up` use Tizen's Press/Release hold. */
  key(key: RemoteKey, action: 'tap' | 'down' | 'up' = 'tap'): { rttMs: number; note?: string } {
    const mapped = TIZEN_KEY[key];
    if (!mapped) throw new TizenError('UNSUPPORTED_COMMAND', `The Samsung TV remote cannot send "${key}".`);
    const cmd = action === 'down' ? 'Press' : action === 'up' ? 'Release' : 'Click';
    const started = performance.now();
    this.send({
      method: 'ms.remote.control',
      params: {
        Cmd: cmd,
        DataOfCmd: mapped.key,
        Option: 'false',
        TypeOfRemote: 'SendRemoteKey',
      },
    });
    return { rttMs: Math.max(0, Math.round(performance.now() - started)), note: mapped.note };
  }

  /**
   * Sends text as Samsung's SendInputString command (base64 UTF-8). The first
   * text of a session is preceded by the textReceived broadcast, which some
   * sets require before they accept input.
   */
  text(text: string): { rttMs: number } {
    if (!text) throw new TizenError('UNSUPPORTED_COMMAND', 'Nothing to type.');
    const started = performance.now();
    if (!this.textPrimed) {
      this.send({
        method: 'ms.channel.emit',
        params: { event: 'custom.remote.textReceived', to: 'broadcast' },
      });
      this.textPrimed = true;
    }
    this.send({
      method: 'ms.remote.control',
      params: {
        Cmd: Buffer.from(text, 'utf8').toString('base64'),
        DataOfCmd: 'base64',
        TypeOfRemote: 'SendInputString',
      },
    });
    return { rttMs: Math.max(0, Math.round(performance.now() - started)) };
  }
}

const TIZEN_KEY: Partial<Record<RemoteKey, { key: string; note?: string }>> = {
  power: { key: 'KEY_POWER' },
  wake: { key: 'KEY_POWER', note: 'Samsung has one power key; it toggles the TV on and off.' },
  sleep: { key: 'KEY_POWER', note: 'Samsung has one power key; it toggles the TV on and off.' },
  up: { key: 'KEY_UP' },
  down: { key: 'KEY_DOWN' },
  left: { key: 'KEY_LEFT' },
  right: { key: 'KEY_RIGHT' },
  select: { key: 'KEY_ENTER' },
  back: { key: 'KEY_RETURN' },
  home: { key: 'KEY_HOME' },
  menu: { key: 'KEY_MENU' },
  settings: { key: 'KEY_MENU', note: 'Samsung opens settings from the main menu (KEY_MENU).' },
  volumeUp: { key: 'KEY_VOLUP' },
  volumeDown: { key: 'KEY_VOLDOWN' },
  mute: { key: 'KEY_MUTE' },
  playPause: { key: 'KEY_PLAY', note: 'Samsung sends separate play and pause keys; play is the closest single key.' },
  rewind: { key: 'KEY_REWIND' },
  fastForward: { key: 'KEY_FF' },
  next: { key: 'KEY_FF', note: 'Samsung has no next-track key; fast-forward is the closest.' },
  previous: { key: 'KEY_REWIND', note: 'Samsung has no previous-track key; rewind is the closest.' },
  channelUp: { key: 'KEY_CHUP' },
  channelDown: { key: 'KEY_CHDOWN' },
  input: { key: 'KEY_SOURCE' },
  info: { key: 'KEY_INFO' },
  guide: { key: 'KEY_GUIDE' },
  backspace: { key: 'KEY_BACK_MHP', note: 'Samsung sends KEY_BACK_MHP for backspace; some apps treat it as Back.' },
};
