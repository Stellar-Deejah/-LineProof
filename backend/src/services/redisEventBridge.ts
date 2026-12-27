import crypto from 'crypto';
import type { EventEmitter } from 'events';
import type { BackendConfig } from '../config.js';
import {
  SSE_FANOUT_EVENTS,
  serviceEmitter,
  type ServiceEventMeta,
} from './eventEmitter.js';
import {
  RespRedisPubSubTransport,
  type PubSubTransport,
} from './redisPubSub.js';

export interface BridgedEventEnvelope {
  version: 1;
  origin: string;
  event: string;
  payload: unknown;
  publishedAt: string;
}

export interface RedisEventBridgeOptions {
  /** Custom transport (useful for unit/integration tests). */
  transport?: PubSubTransport | undefined;
  /** Redis connection URL used when `transport` is not provided. */
  redisUrl?: string | undefined;
  /** Target EventEmitter to bridge (defaults to singleton `serviceEmitter`). */
  emitter?: EventEmitter | undefined;
  /** Shared Redis Pub/Sub channel (defaults to `lineproof:events`). */
  channel?: string | undefined;
  /** Service event names to bridge across instances (defaults to `SSE_FANOUT_EVENTS`). */
  events?: readonly string[] | undefined;
  /** Unique identifier for this backend pod (defaults to a random UUID). */
  instanceId?: string | undefined;
  /** Optional error callback for publish/parse/transport errors. */
  onError?: ((err: Error) => void) | undefined;
}

function serializeEnvelope(envelope: BridgedEventEnvelope): string {
  return JSON.stringify(envelope, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
}

function isValidEnvelope(value: unknown): value is BridgedEventEnvelope {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.origin === 'string' &&
    candidate.origin.length > 0 &&
    typeof candidate.event === 'string' &&
    candidate.event.length > 0 &&
    typeof candidate.publishedAt === 'string'
  );
}

/**
 * Bridges `serviceEmitter` events across horizontally scaled backend instances
 * via Redis Pub/Sub so SSE clients connected to any pod receive real-time
 * updates (issue #292).
 *
 * Invariants:
 * - Self-echoes (messages matching this pod's `instanceId`) are discarded so
 *   local listeners never receive duplicate events.
 * - Remote-replayed emissions carry `{ remote: true, origin }` metadata so the
 *   bridge never re-publishes them in a loop and webhooks are only dispatched
 *   once by the originating pod.
 */
export class RedisEventBridge {
  readonly instanceId: string;
  readonly channel: string;

  private readonly transport: PubSubTransport;
  private readonly emitter: EventEmitter;
  private readonly events: readonly string[];
  private readonly allowedEvents: ReadonlySet<string>;
  private readonly onError: (err: Error) => void;
  private readonly listeners = new Map<
    string,
    (payload: unknown, meta?: ServiceEventMeta) => void
  >();

  private active = false;

  constructor(options: RedisEventBridgeOptions) {
    if (!options.transport && !options.redisUrl) {
      throw new Error(
        'RedisEventBridge requires either a transport instance or a redisUrl',
      );
    }

    this.onError =
      options.onError ??
      ((err) => {
        console.error(`[redis-event-bridge] ${err.message}`);
      });

    this.transport =
      options.transport ??
      new RespRedisPubSubTransport({
        url: options.redisUrl!,
        onError: this.onError,
      });

    this.emitter = options.emitter ?? serviceEmitter;
    this.channel = options.channel ?? 'lineproof:events';
    this.events = options.events ?? SSE_FANOUT_EVENTS;
    this.allowedEvents = new Set(this.events);
    this.instanceId = options.instanceId ?? crypto.randomUUID();
  }

  isActive(): boolean {
    return this.active;
  }

  async start(): Promise<void> {
    if (this.active) return;

    await this.transport.connect();
    await this.transport.subscribe(this.channel, (channel, rawMessage) => {
      this.handleIncoming(channel, rawMessage);
    });

    for (const eventName of this.events) {
      const listener = (payload: unknown, meta?: ServiceEventMeta) => {
        if (meta?.remote) return;
        const envelope: BridgedEventEnvelope = {
          version: 1,
          origin: this.instanceId,
          event: eventName,
          payload,
          publishedAt: new Date().toISOString(),
        };
        const serialized = serializeEnvelope(envelope);
        void this.transport.publish(this.channel, serialized).catch((err) => {
          this.onError(err instanceof Error ? err : new Error(String(err)));
        });
      };

      this.listeners.set(eventName, listener);
      this.emitter.on(eventName, listener);
    }

    this.active = true;
  }

  async stop(): Promise<void> {
    if (!this.active && this.listeners.size === 0) {
      await this.transport.close();
      return;
    }

    this.active = false;
    for (const [eventName, listener] of this.listeners.entries()) {
      this.emitter.off(eventName, listener);
    }
    this.listeners.clear();

    try {
      await this.transport.unsubscribe(this.channel);
    } catch (err) {
      this.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      await this.transport.close();
    }
  }

  private handleIncoming(channel: string, rawMessage: string): void {
    if (!this.active || channel !== this.channel) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch (err) {
      this.onError(
        new Error(
          `Failed to parse bridged Redis event payload: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    if (!isValidEnvelope(parsed)) {
      this.onError(new Error('Ignored invalid Redis event bridge envelope'));
      return;
    }

    // Drop self-echoes: local listeners already received this emission synchronously.
    if (parsed.origin === this.instanceId) {
      return;
    }

    if (!this.allowedEvents.has(parsed.event)) {
      return;
    }

    const meta: ServiceEventMeta = {
      remote: true,
      origin: parsed.origin,
    };
    this.emitter.emit(parsed.event, parsed.payload, meta);
  }
}

/**
 * Create a `RedisEventBridge` from backend config when `REDIS_URL` is set,
 * or return `undefined` in single-instance / local mode.
 */
export function createRedisEventBridgeFromConfig(
  cfg: Pick<BackendConfig, 'redisUrl' | 'redisEventChannel'>,
  overrides?: Partial<RedisEventBridgeOptions>,
): RedisEventBridge | undefined {
  if (!cfg.redisUrl) return undefined;
  return new RedisEventBridge({
    redisUrl: cfg.redisUrl,
    channel: cfg.redisEventChannel,
    ...overrides,
  });
}
