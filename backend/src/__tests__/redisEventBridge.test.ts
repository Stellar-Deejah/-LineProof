import http from 'http';
import net from 'net';
import { EventEmitter } from 'events';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createApp } from '../app.js';
import { loadConfig } from '../config.js';
import { serviceEmitter, type ServiceEventMeta } from '../services/eventEmitter.js';
import {
  encodeRespCommand,
  parseRedisUrl,
  redactRedisUrl,
  RespRedisPubSubTransport,
  RespStreamParser,
  type PubSubMessageHandler,
  type PubSubTransport,
} from '../services/redisPubSub.js';
import {
  createRedisEventBridgeFromConfig,
  RedisEventBridge,
} from '../services/redisEventBridge.js';
import * as queueService from '../services/queueService.js';

/**
 * Lightweight in-process RESP2 Redis Pub/Sub server over a real loopback TCP
 * socket for hermetic wire-level integration tests.
 */
class MockRedisServer {
  readonly server: net.Server;
  readonly receivedAuths: string[][] = [];
  readonly receivedSelects: string[] = [];
  private readonly subscribers = new Map<string, Set<net.Socket>>();
  private readonly sockets = new Set<net.Socket>();

  constructor() {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('error', () => {
        // Ignore expected ECONNRESET when clients close during teardown.
      });
      const parser = new RespStreamParser();

      const safeWrite = (data: string | Buffer) => {
        if (!socket.destroyed && socket.writable) {
          socket.write(data);
        }
      };

      socket.on('data', (chunk: Buffer) => {
        const frames = parser.feed(chunk);
        for (const frame of frames) {
          if (!Array.isArray(frame) || frame.length === 0) continue;
          const cmd = String(frame[0]).toUpperCase();
          const args = frame.slice(1).map((a) => String(a));

          if (cmd === 'AUTH') {
            this.receivedAuths.push(args);
            safeWrite('+OK\r\n');
          } else if (cmd === 'SELECT') {
            this.receivedSelects.push(args[0] ?? '');
            safeWrite('+OK\r\n');
          } else if (cmd === 'SUBSCRIBE') {
            for (const channel of args) {
              let set = this.subscribers.get(channel);
              if (!set) {
                set = new Set();
                this.subscribers.set(channel, set);
              }
              set.add(socket);
              safeWrite(
                `*3\r\n$9\r\nsubscribe\r\n$${Buffer.byteLength(channel)}\r\n${channel}\r\n:1\r\n`,
              );
            }
          } else if (cmd === 'UNSUBSCRIBE') {
            for (const channel of args) {
              this.subscribers.get(channel)?.delete(socket);
              safeWrite(
                `*3\r\n$11\r\nunsubscribe\r\n$${Buffer.byteLength(channel)}\r\n${channel}\r\n:0\r\n`,
              );
            }
          } else if (cmd === 'PUBLISH') {
            const [channel = '', payload = ''] = args;
            const targets = this.subscribers.get(channel);
            let delivered = 0;
            if (targets) {
              const msgFrame = Buffer.concat([
                Buffer.from('*3\r\n$7\r\nmessage\r\n'),
                Buffer.from(`$${Buffer.byteLength(channel)}\r\n${channel}\r\n`),
                Buffer.from(`$${Buffer.byteLength(payload)}\r\n${payload}\r\n`),
              ]);
              for (const subSocket of targets) {
                if (!subSocket.destroyed && subSocket.writable) {
                  subSocket.write(msgFrame);
                  delivered += 1;
                }
              }
            }
            safeWrite(`:${delivered}\r\n`);
          } else {
            safeWrite(`-ERR unknown command ${cmd}\r\n`);
          }
        }
      });

      socket.on('close', () => {
        this.sockets.delete(socket);
        for (const set of this.subscribers.values()) {
          set.delete(socket);
        }
      });
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected mock Redis address');
    }
    return addr.port;
  }

  dropSubscribers(): void {
    for (const set of this.subscribers.values()) {
      for (const socket of set) {
        socket.destroy();
      }
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}

class InMemoryPubSubBroker {
  private readonly channels = new Map<string, Set<PubSubMessageHandler>>();
  readonly published: Array<{ channel: string; message: string }> = [];

  createTransport(): PubSubTransport {
    const localHandlers = new Map<string, PubSubMessageHandler>();
    return {
      connect: async () => {},
      publish: async (channel, message) => {
        this.published.push({ channel, message });
        const handlers = this.channels.get(channel);
        if (!handlers) return;
        for (const handler of handlers) {
          handler(channel, message);
        }
      },
      subscribe: async (channel, handler) => {
        let set = this.channels.get(channel);
        if (!set) {
          set = new Set();
          this.channels.set(channel, set);
        }
        set.add(handler);
        localHandlers.set(channel, handler);
      },
      unsubscribe: async (channel) => {
        const handler = localHandlers.get(channel);
        if (handler) {
          this.channels.get(channel)?.delete(handler);
          localHandlers.delete(channel);
        }
      },
      close: async () => {
        for (const [channel, handler] of localHandlers.entries()) {
          this.channels.get(channel)?.delete(handler);
        }
        localHandlers.clear();
      },
    };
  }
}

describe('Redis Pub/Sub URL parsing and RESP2 framing', () => {
  it('parses redis:// and rediss:// URLs with auth and database index', () => {
    expect(parseRedisUrl('redis://localhost:6380/2')).toEqual({
      tls: false,
      host: 'localhost',
      port: 6380,
      username: undefined,
      password: undefined,
      db: 2,
    });

    expect(parseRedisUrl('rediss://alice:s%40cret@redis.example.com/0')).toEqual({
      tls: true,
      host: 'redis.example.com',
      port: 6379,
      username: 'alice',
      password: 's@cret',
      db: 0,
    });
  });

  it('rejects unsupported protocols and invalid db indices', () => {
    expect(() => parseRedisUrl('http://localhost:6379')).toThrow(/Unsupported REDIS_URL protocol/);
    expect(() => parseRedisUrl('redis://localhost:6379/notanumber')).toThrow(/Invalid REDIS_URL database index/);
    expect(() => parseRedisUrl('not a url')).toThrow(/Invalid REDIS_URL/);
  });

  it('redacts credentials when formatting diagnostic Redis URLs', () => {
    expect(redactRedisUrl('redis://user:topsecret@cache.internal:6379/1')).toBe(
      'redis://cache.internal:6379/1',
    );
    expect(redactRedisUrl('invalid-url')).toBe('<invalid REDIS_URL>');
  });

  it('encodes UTF-8 RESP2 commands and parses chunked/coalesced frames', () => {
    const encoded = encodeRespCommand('PUBLISH', 'lineproof:events', 'héllo 🚀');
    expect(encoded.toString('utf8')).toBe(
      `*3\r\n$7\r\nPUBLISH\r\n$16\r\nlineproof:events\r\n$${Buffer.byteLength('héllo 🚀')}\r\nhéllo 🚀\r\n`,
    );

    const parser = new RespStreamParser();
    const combined = Buffer.from(
      '+OK\r\n:42\r\n-ERR boom\r\n$-1\r\n*3\r\n$7\r\nmessage\r\n$4\r\nchan\r\n$5\r\nhello\r\n',
      'utf8',
    );

    // Feed 3 bytes at a time to exercise partial frame buffering.
    const parsed: unknown[] = [];
    for (let i = 0; i < combined.length; i += 3) {
      parsed.push(...parser.feed(combined.subarray(i, i + 3)));
    }

    expect(parsed).toHaveLength(5);
    expect(parsed[0]).toBe('OK');
    expect(parsed[1]).toBe(42);
    expect(parsed[2]).toBeInstanceOf(Error);
    expect((parsed[2] as Error).message).toBe('ERR boom');
    expect(parsed[3]).toBeNull();
    expect(parsed[4]).toEqual(['message', 'chan', 'hello']);
  });
});

describe('RedisEventBridge', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fans out events between two pods without self-echo or publish loops', async () => {
    const broker = new InMemoryPubSubBroker();
    const podAEmitter = new EventEmitter();
    const podBEmitter = new EventEmitter();

    const bridgeA = new RedisEventBridge({
      transport: broker.createTransport(),
      emitter: podAEmitter,
      instanceId: 'pod-a',
    });
    const bridgeB = new RedisEventBridge({
      transport: broker.createTransport(),
      emitter: podBEmitter,
      instanceId: 'pod-b',
    });

    await bridgeA.start();
    await bridgeB.start();

    const podALocalReceived: Array<{ payload: unknown; meta?: ServiceEventMeta | undefined }> = [];
    const podBRemoteReceived: Array<{ payload: unknown; meta?: ServiceEventMeta | undefined }> = [];

    podAEmitter.on('queue.advanced', (payload, meta?: ServiceEventMeta) => {
      podALocalReceived.push({ payload, meta });
    });
    podBEmitter.on('queue.advanced', (payload, meta?: ServiceEventMeta) => {
      podBRemoteReceived.push({ payload, meta });
    });

    podAEmitter.emit('queue.advanced', { queueId: 'q-1', advanced: 7 });

    // Pod A only saw its own local emit (no self-echo duplicate).
    expect(podALocalReceived).toHaveLength(1);
    expect(podALocalReceived[0]?.meta).toBeUndefined();

    // Pod B received the fanned-out event tagged with remote metadata.
    expect(podBRemoteReceived).toHaveLength(1);
    expect(podBRemoteReceived[0]?.payload).toEqual({ queueId: 'q-1', advanced: 7 });
    expect(podBRemoteReceived[0]?.meta).toEqual({ remote: true, origin: 'pod-a' });

    // Only one message was published (Pod B did not re-publish in a loop).
    expect(broker.published).toHaveLength(1);

    await bridgeA.stop();
    await bridgeB.stop();

    expect(podAEmitter.listenerCount('queue.advanced')).toBe(1); // only our test listener
    expect(podBEmitter.listenerCount('queue.advanced')).toBe(1);
  });

  it('serializes BigInt values and ignores malformed or disallowed Redis messages', async () => {
    const broker = new InMemoryPubSubBroker();
    const emitterA = new EventEmitter();
    const emitterB = new EventEmitter();
    const errors: Error[] = [];

    const bridgeA = new RedisEventBridge({
      transport: broker.createTransport(),
      emitter: emitterA,
      events: ['queue.advanced', 'escrow.deposited'],
      instanceId: 'pod-a',
    });
    const bridgeB = new RedisEventBridge({
      transport: broker.createTransport(),
      emitter: emitterB,
      events: ['queue.advanced', 'escrow.deposited'],
      instanceId: 'pod-b',
      onError: (err) => errors.push(err),
    });

    await bridgeA.start();
    await bridgeB.start();

    const received: unknown[] = [];
    emitterB.on('escrow.deposited', (payload) => received.push(payload));

    emitterA.emit('escrow.deposited', { id: 'e1', amount: 15000000n });
    expect(received).toEqual([{ id: 'e1', amount: '15000000' }]);

    // Inject malformed JSON and invalid envelopes directly into the broker.
    const injector = broker.createTransport();
    await injector.publish('lineproof:events', '{not-json');
    await injector.publish('lineproof:events', JSON.stringify({ version: 99 }));
    await injector.publish(
      'lineproof:events',
      JSON.stringify({
        version: 1,
        origin: 'pod-c',
        event: 'unknown.event',
        payload: {},
        publishedAt: new Date().toISOString(),
      }),
    );

    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(received).toHaveLength(1);

    await bridgeA.stop();
    await bridgeB.stop();
  });

  it('reads REDIS_URL and REDIS_EVENTS_CHANNEL via loadConfig and factory helper', () => {
    const disabledCfg = loadConfig({});
    expect(disabledCfg.redisUrl).toBeUndefined();
    expect(disabledCfg.redisEventChannel).toBe('lineproof:events');
    expect(createRedisEventBridgeFromConfig(disabledCfg)).toBeUndefined();

    const enabledCfg = loadConfig({
      REDIS_URL: 'redis://127.0.0.1:6379/3',
      REDIS_EVENTS_CHANNEL: 'custom:sse',
    });
    expect(enabledCfg.redisUrl).toBe('redis://127.0.0.1:6379/3');
    expect(enabledCfg.redisEventChannel).toBe('custom:sse');

    const bridge = createRedisEventBridgeFromConfig(enabledCfg, {
      transport: new InMemoryPubSubBroker().createTransport(),
    });
    expect(bridge).toBeInstanceOf(RedisEventBridge);
    expect(bridge?.channel).toBe('custom:sse');
  });

  it('bridges real TCP RESP2 Pub/Sub across pods, authenticates, reconnects, and streams to SSE clients', async () => {
    const mockRedis = new MockRedisServer();
    const port = await mockRedis.listen();
    const redisUrl = `redis://default:testpass@127.0.0.1:${port}/2`;

    const podAEmitter = new EventEmitter();
    const bridgeA = new RedisEventBridge({
      transport: new RespRedisPubSubTransport({
        url: redisUrl,
        reconnectBaseDelayMs: 25,
        onError: () => {},
      }),
      emitter: podAEmitter,
      instanceId: 'pod-a',
    });

    const bridgeB = new RedisEventBridge({
      transport: new RespRedisPubSubTransport({
        url: redisUrl,
        reconnectBaseDelayMs: 25,
        onError: () => {},
      }),
      emitter: serviceEmitter,
      instanceId: 'pod-b',
    });

    const baseQueue = {
      id: 'fanout-q',
      name: 'Fanout Queue',
      slug: 'fanout-q',
      description: 'Multi-instance SSE queue',
      maxPositions: 50,
      enrolled: 12,
      advanced: 1,
      status: 'EnrollmentOpen' as const,
      advancementRule: 'FIFO' as const,
      escrowAsset: 'XLM',
      escrowAmount: 10,
      createdAt: new Date().toISOString(),
    };

    vi.spyOn(queueService, 'getQueueById').mockReturnValue({ ...baseQueue });
    vi.spyOn(queueService, 'getQueueStats').mockReturnValue({
      queueId: 'fanout-q',
      total: 12,
      advanced: 1,
      remaining: 11,
      percentAdvanced: 8,
    });

    const app = createApp();
    const server = app.listen(0);

    try {
      await bridgeA.start();
      await bridgeB.start();

      expect(mockRedis.receivedAuths.length).toBeGreaterThanOrEqual(4);
      expect(mockRedis.receivedSelects).toContain('2');

      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Unexpected HTTP address');
      }

      // 1. Connect SSE client to Pod B and emit queue.advanced on Pod A.
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${addr.port}/api/v1/queues/fanout-q/events`,
          (res) => {
            expect(res.statusCode).toBe(200);
            let buffer = '';
            let emitted = false;

            res.on('data', (chunk: Buffer) => {
              buffer += chunk.toString('utf8');
              if (!emitted && buffer.includes('event: queue.snapshot')) {
                emitted = true;
                podAEmitter.emit('queue.advanced', {
                  queueId: 'fanout-q',
                  advanced: 9,
                  queue: { ...baseQueue, advanced: 9, status: 'AdvancementActive' },
                });
              }

              if (
                buffer.includes('event: queue.advanced') &&
                buffer.includes('"advanced":9')
              ) {
                req.destroy();
              }
            });

            res.on('close', () => resolve());
          },
        );
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
            reject(err);
          }
        });
      });

      // 2. Drop subscriber sockets on the mock Redis server and verify automatic
      // reconnect + resubscribe restores cross-pod fan-out.
      mockRedis.dropSubscribers();

      const recovered = new Promise<unknown>((resolve) => {
        serviceEmitter.once('enrollment.created', (payload) => resolve(payload));
      });

      // Wait briefly for reconnect backoff (25ms) then publish from Pod A.
      await new Promise((r) => setTimeout(r, 120));
      podAEmitter.emit('enrollment.created', {
        queueId: 'fanout-q',
        identity: 'GABC123',
      });

      const payload = await recovered;
      expect(payload).toEqual({ queueId: 'fanout-q', identity: 'GABC123' });
    } finally {
      await bridgeA.stop();
      await bridgeB.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mockRedis.close();
    }
  });
});
