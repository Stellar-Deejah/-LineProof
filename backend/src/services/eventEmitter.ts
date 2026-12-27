import { EventEmitter } from 'events';

/**
 * Optional metadata attached to `serviceEmitter` emissions so listeners can
 * distinguish local mutations from events replayed over Redis Pub/Sub.
 */
export interface ServiceEventMeta {
  remote?: boolean | undefined;
  origin?: string | undefined;
}

/**
 * Events fanned out across backend replicas to keep SSE streams in sync
 * across horizontally scaled pods (issue #292).
 */
export const SSE_FANOUT_EVENTS = [
  'queue.status_changed',
  'queue.advanced',
  'enrollment.created',
  'enrollment.cancelled',
] as const;

export type SseFanoutEventName = (typeof SSE_FANOUT_EVENTS)[number];

export const serviceEmitter = new EventEmitter();

