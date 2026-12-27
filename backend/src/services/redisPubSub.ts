import net from 'net';
import tls from 'tls';

export type PubSubMessageHandler = (channel: string, message: string) => void;

/**
 * Minimal Pub/Sub transport interface so the Redis event bridge can run against
 * the built-in RESP2 client in production and lightweight mocks in unit tests.
 */
export interface PubSubTransport {
  connect(): Promise<void>;
  publish(channel: string, message: string): Promise<void>;
  subscribe(channel: string, handler: PubSubMessageHandler): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
  close(): Promise<void>;
}

export interface ParsedRedisUrl {
  tls: boolean;
  host: string;
  port: number;
  username?: string | undefined;
  password?: string | undefined;
  db?: number | undefined;
}

export interface RespRedisTransportOptions {
  url: string;
  /** Initial reconnect delay in milliseconds (default: 250). */
  reconnectBaseDelayMs?: number | undefined;
  /** Maximum reconnect delay in milliseconds (default: 10_000). */
  reconnectMaxDelayMs?: number | undefined;
  /** Optional error hook for connection/protocol diagnostics. */
  onError?: ((err: Error) => void) | undefined;
}

export type RespValue = string | number | null | Error | RespValue[];

const CRLF = Buffer.from('\r\n');

/**
 * Parse a `redis://` or `rediss://` connection string into connection parameters.
 */
export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid REDIS_URL: expected a valid redis:// or rediss:// URL');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(
      `Unsupported REDIS_URL protocol "${parsed.protocol}"; expected "redis:" or "rediss:"`,
    );
  }

  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port ? Number(parsed.port) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid REDIS_URL port: "${parsed.port}"`);
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;

  let db: number | undefined;
  const dbPath = parsed.pathname.replace(/^\/+/, '');
  if (dbPath.length > 0) {
    const dbNum = Number(dbPath);
    if (!Number.isInteger(dbNum) || dbNum < 0) {
      throw new Error(`Invalid REDIS_URL database index: "${dbPath}"`);
    }
    db = dbNum;
  }

  return {
    tls: parsed.protocol === 'rediss:',
    host,
    port,
    username,
    password,
    db,
  };
}

/**
 * Redact credentials from a Redis URL for safe diagnostic logging.
 */
export function redactRedisUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid REDIS_URL>';
  }
}

/**
 * Encode a Redis command into a RESP2 array frame using UTF-8 byte lengths.
 */
export function encodeRespCommand(...args: string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const payload = Buffer.from(arg, 'utf8');
    chunks.push(Buffer.from(`$${payload.length}\r\n`, 'utf8'));
    chunks.push(payload);
    chunks.push(CRLF);
  }
  return Buffer.concat(chunks);
}

interface ParseResult {
  value: RespValue;
  nextOffset: number;
}

/**
 * Incremental RESP2 stream parser supporting partial TCP frames, coalesced
 * replies, and multi-byte UTF-8 bulk strings.
 */
export class RespStreamParser {
  private buffer: Buffer = Buffer.alloc(0);

  feed(chunk: Buffer): RespValue[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const values: RespValue[] = [];

    let offset = 0;
    while (offset < this.buffer.length) {
      const parsed = this.parseAt(offset);
      if (!parsed) break;
      values.push(parsed.value);
      offset = parsed.nextOffset;
    }

    if (offset > 0) {
      this.buffer =
        offset >= this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(offset);
    }

    return values;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }

  private parseAt(offset: number): ParseResult | null {
    if (offset >= this.buffer.length) return null;
    const prefix = this.buffer[offset];
    const lineEnd = this.buffer.indexOf(CRLF, offset + 1);
    if (lineEnd === -1) return null;

    const line = this.buffer.toString('utf8', offset + 1, lineEnd);
    const bodyStart = lineEnd + 2;

    switch (prefix) {
      case 43: // '+' Simple String
        return { value: line, nextOffset: bodyStart };
      case 45: // '-' Error
        return { value: new Error(line), nextOffset: bodyStart };
      case 58: {
        // ':' Integer
        const num = Number(line);
        return { value: num, nextOffset: bodyStart };
      }
      case 36: {
        // '$' Bulk String
        const len = Number(line);
        if (len === -1) {
          return { value: null, nextOffset: bodyStart };
        }
        const end = bodyStart + len;
        if (this.buffer.length < end + 2) return null;
        const value = this.buffer.toString('utf8', bodyStart, end);
        return { value, nextOffset: end + 2 };
      }
      case 42: {
        // '*' Array
        const count = Number(line);
        if (count === -1) {
          return { value: null, nextOffset: bodyStart };
        }
        const items: RespValue[] = [];
        let cursor = bodyStart;
        for (let i = 0; i < count; i++) {
          const item = this.parseAt(cursor);
          if (!item) return null;
          items.push(item.value);
          cursor = item.nextOffset;
        }
        return { value: items, nextOffset: cursor };
      }
      default:
        throw new Error(`Unexpected RESP2 type prefix byte: ${prefix}`);
    }
  }
}

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (err: Error) => void;
}

/**
 * Zero-dependency RESP2 Redis Pub/Sub transport over Node `net`/`tls`.
 *
 * Uses two dedicated connections (publisher + subscriber) as required by the
 * Redis protocol once a connection enters Pub/Sub mode, with exponential-backoff
 * reconnection and automatic channel resubscription.
 */
export class RespRedisPubSubTransport implements PubSubTransport {
  private readonly parsedUrl: ParsedRedisUrl;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly onError: (err: Error) => void;

  private pubSocket: net.Socket | null = null;
  private subSocket: net.Socket | null = null;
  private readonly pubParser = new RespStreamParser();
  private readonly subParser = new RespStreamParser();
  private readonly pubQueue: PendingCommand[] = [];
  private readonly subConfirmWaiters = new Map<string, Array<() => void>>();
  private readonly subscriptions = new Map<string, Set<PubSubMessageHandler>>();

  private pubReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private subReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pubReconnectAttempts = 0;
  private subReconnectAttempts = 0;
  private closed = false;
  private connected = false;

  constructor(options: RespRedisTransportOptions) {
    this.parsedUrl = parseRedisUrl(options.url);
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 250;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 10_000;
    this.onError =
      options.onError ??
      ((err) => {
        console.error(`[redis-pubsub] ${err.message}`);
      });
  }

  async connect(): Promise<void> {
    if (this.connected && !this.closed) return;
    this.closed = false;
    await Promise.all([this.openPubConnection(), this.openSubConnection()]);
    this.connected = true;
  }

  async publish(channel: string, message: string): Promise<void> {
    if (this.closed) {
      throw new Error('Redis Pub/Sub transport is closed');
    }
    if (!this.pubSocket || this.pubSocket.destroyed) {
      throw new Error('Redis publisher connection is unavailable');
    }
    await this.sendPubCommand('PUBLISH', channel, message);
  }

  async subscribe(channel: string, handler: PubSubMessageHandler): Promise<void> {
    if (this.closed) {
      throw new Error('Redis Pub/Sub transport is closed');
    }

    let handlers = this.subscriptions.get(channel);
    const isNewChannel = !handlers;
    if (!handlers) {
      handlers = new Set();
      this.subscriptions.set(channel, handlers);
    }
    handlers.add(handler);

    if (isNewChannel && this.subSocket && !this.subSocket.destroyed) {
      await this.sendSubscribe(channel);
    }
  }

  async unsubscribe(channel: string): Promise<void> {
    this.subscriptions.delete(channel);
    if (this.subSocket && !this.subSocket.destroyed) {
      this.subSocket.write(encodeRespCommand('UNSUBSCRIBE', channel));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;

    if (this.pubReconnectTimer) {
      clearTimeout(this.pubReconnectTimer);
      this.pubReconnectTimer = null;
    }
    if (this.subReconnectTimer) {
      clearTimeout(this.subReconnectTimer);
      this.subReconnectTimer = null;
    }

    this.flushPubQueue(new Error('Redis Pub/Sub transport closed'));
    this.subscriptions.clear();
    this.subConfirmWaiters.clear();

    const sockets = [this.pubSocket, this.subSocket];
    this.pubSocket = null;
    this.subSocket = null;

    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (!socket || socket.destroyed) {
              resolve();
              return;
            }
            socket.once('close', () => resolve());
            socket.destroy();
          }),
      ),
    );
  }

  private createRawSocket(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket: net.Socket = this.parsedUrl.tls
        ? tls.connect({
            host: this.parsedUrl.host,
            port: this.parsedUrl.port,
            servername: this.parsedUrl.host,
          })
        : net.createConnection({
            host: this.parsedUrl.host,
            port: this.parsedUrl.port,
          });

      const connectEvent = this.parsedUrl.tls ? 'secureConnect' : 'connect';

      const onError = (err: Error) => {
        socket.removeListener(connectEvent, onConnect);
        reject(err);
      };

      const onConnect = () => {
        socket.removeListener('error', onError);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 30_000);
        resolve(socket);
      };

      socket.once('error', onError);
      socket.once(connectEvent, onConnect);
    });
  }

  private async runHandshake(
    sendCmd: (...args: string[]) => Promise<RespValue>,
    selectDb: boolean,
  ): Promise<void> {
    if (this.parsedUrl.password !== undefined) {
      const authArgs =
        this.parsedUrl.username !== undefined
          ? ['AUTH', this.parsedUrl.username, this.parsedUrl.password]
          : ['AUTH', this.parsedUrl.password];
      await sendCmd(...authArgs);
    }
    if (selectDb && this.parsedUrl.db !== undefined) {
      await sendCmd('SELECT', String(this.parsedUrl.db));
    }
  }

  private async openPubConnection(): Promise<void> {
    const socket = await this.createRawSocket();
    this.pubParser.reset();
    this.pubSocket = socket;
    this.pubReconnectAttempts = 0;

    socket.on('data', (chunk: Buffer) => {
      try {
        const frames = this.pubParser.feed(chunk);
        for (const frame of frames) {
          const pending = this.pubQueue.shift();
          if (!pending) continue;
          if (frame instanceof Error) {
            pending.reject(frame);
          } else {
            pending.resolve(frame);
          }
        }
      } catch (err) {
        this.onError(err instanceof Error ? err : new Error(String(err)));
        socket.destroy();
      }
    });

    socket.on('error', (err) => {
      this.onError(err);
    });

    socket.on('close', () => {
      if (this.pubSocket === socket) {
        this.pubSocket = null;
      }
      this.flushPubQueue(new Error('Redis publisher connection closed'));
      if (!this.closed) {
        this.schedulePubReconnect();
      }
    });

    await this.runHandshake((...args) => this.sendPubCommand(...args), true);
  }

  private async openSubConnection(): Promise<void> {
    const socket = await this.createRawSocket();
    this.subParser.reset();
    this.subSocket = socket;
    this.subReconnectAttempts = 0;

    const handshakeQueue: PendingCommand[] = [];
    let handshakeComplete = false;

    socket.on('data', (chunk: Buffer) => {
      try {
        const frames = this.subParser.feed(chunk);
        for (const frame of frames) {
          if (!handshakeComplete && handshakeQueue.length > 0) {
            const pending = handshakeQueue.shift()!;
            if (frame instanceof Error) {
              pending.reject(frame);
            } else {
              pending.resolve(frame);
            }
            continue;
          }
          this.handleSubFrame(frame);
        }
      } catch (err) {
        this.onError(err instanceof Error ? err : new Error(String(err)));
        socket.destroy();
      }
    });

    socket.on('error', (err) => {
      this.onError(err);
    });

    socket.on('close', () => {
      if (this.subSocket === socket) {
        this.subSocket = null;
      }
      while (handshakeQueue.length > 0) {
        handshakeQueue.shift()!.reject(new Error('Redis subscriber connection closed'));
      }
      if (!this.closed) {
        this.scheduleSubReconnect();
      }
    });

    const sendSubHandshakeCmd = (...args: string[]): Promise<RespValue> =>
      new Promise((resolve, reject) => {
        handshakeQueue.push({ resolve, reject });
        socket.write(encodeRespCommand(...args));
      });

    await this.runHandshake(sendSubHandshakeCmd, false);
    handshakeComplete = true;

    for (const channel of this.subscriptions.keys()) {
      await this.sendSubscribe(channel);
    }
  }

  private handleSubFrame(frame: RespValue): void {
    if (frame instanceof Error) {
      this.onError(frame);
      return;
    }
    if (!Array.isArray(frame) || frame.length < 3) return;
    const [kind, channel, payload] = frame;

    if (kind === 'subscribe' && typeof channel === 'string') {
      const waiters = this.subConfirmWaiters.get(channel);
      if (waiters) {
        this.subConfirmWaiters.delete(channel);
        for (const resolve of waiters) resolve();
      }
      return;
    }

    if (kind === 'message' && typeof channel === 'string' && typeof payload === 'string') {
      const handlers = this.subscriptions.get(channel);
      if (!handlers) return;
      for (const handler of handlers) {
        try {
          handler(channel, payload);
        } catch (err) {
          this.onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }

  private sendPubCommand(...args: string[]): Promise<RespValue> {
    return new Promise((resolve, reject) => {
      if (!this.pubSocket || this.pubSocket.destroyed) {
        reject(new Error('Redis publisher connection is unavailable'));
        return;
      }
      this.pubQueue.push({ resolve, reject });
      this.pubSocket.write(encodeRespCommand(...args));
    });
  }

  private sendSubscribe(channel: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.subSocket || this.subSocket.destroyed) {
        reject(new Error('Redis subscriber connection is unavailable'));
        return;
      }
      const waiters = this.subConfirmWaiters.get(channel) ?? [];
      waiters.push(resolve);
      this.subConfirmWaiters.set(channel, waiters);
      this.subSocket.write(encodeRespCommand('SUBSCRIBE', channel));
    });
  }

  private flushPubQueue(err: Error): void {
    while (this.pubQueue.length > 0) {
      this.pubQueue.shift()!.reject(err);
    }
  }

  private schedulePubReconnect(): void {
    if (this.pubReconnectTimer || this.closed) return;
    const delay = Math.min(
      this.reconnectBaseDelayMs * Math.pow(2, this.pubReconnectAttempts),
      this.reconnectMaxDelayMs,
    );
    this.pubReconnectAttempts += 1;
    this.pubReconnectTimer = setTimeout(() => {
      this.pubReconnectTimer = null;
      if (this.closed) return;
      this.openPubConnection().catch((err) => {
        this.onError(err instanceof Error ? err : new Error(String(err)));
        if (!this.closed) {
          this.schedulePubReconnect();
        }
      });
    }, delay);
    this.pubReconnectTimer.unref();
  }

  private scheduleSubReconnect(): void {
    if (this.subReconnectTimer || this.closed) return;
    const delay = Math.min(
      this.reconnectBaseDelayMs * Math.pow(2, this.subReconnectAttempts),
      this.reconnectMaxDelayMs,
    );
    this.subReconnectAttempts += 1;
    this.subReconnectTimer = setTimeout(() => {
      this.subReconnectTimer = null;
      if (this.closed) return;
      this.openSubConnection().catch((err) => {
        this.onError(err instanceof Error ? err : new Error(String(err)));
        if (!this.closed) {
          this.scheduleSubReconnect();
        }
      });
    }, delay);
    this.subReconnectTimer.unref();
  }
}
