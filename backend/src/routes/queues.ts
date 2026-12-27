import { Router, type IRouter, Request, Response } from "express";
import { z } from "zod";
import {
  listQueues,
  getQueueById,
  createQueue,
  advanceQueue,
  closeQueue,
  getQueueStats,
  openEnrollment,
  closeEnrollment,
} from "../services/queueService.js";
import { serviceEmitter, type ServiceEventMeta } from "../services/eventEmitter.js";
import { readQueueOnChain } from "../contracts/index.js";
import { SlugSchema } from "../schemas/slug.js";
import { NotFoundError, ValidationError } from "../errors/index.js";
import { QueueStatus } from "../schemas/queueStatus.js";

const router: IRouter = Router();

// Issue #86: a slug longer than Soroban's 9-char `Symbol` limit panics on-chain
// with no actionable cause. Constrain it at the API boundary to the same shape
// the SDK's `validateSlug` enforces — lowercase alphanumeric words joined by
// single hyphens, at most 64 characters (a `soroban_sdk::String` queue id) —
// so an invalid slug is rejected with a 400 long before a transaction is built.
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CreateQueueSchema = z
  .object({
    name: z.string().min(1).max(120),
    slug: z
      .string()
      .min(1)
      .max(64)
      .regex(
        SLUG_PATTERN,
        "Slug must be lowercase alphanumeric words separated by single hyphens",
      ),
    maxPositions: z.number().int().positive(),
    advancementRule: z
      .enum(["FIFO", "Priority", "VerifiableRandomness"])
      .optional(),
    escrowRequired: z.boolean().optional(),
    description: z.string().max(500).optional(),
  })
  .strict();

const AdvanceSchema = z
  .object({
    batchSize: z.number().int().positive().max(1000).optional(),
  })
  .strict();

const GetQueuesQuerySchema = z
  .object({
    status: z
      .enum(Object.values(QueueStatus) as [string, ...string[]])
      .optional(),
    limit: z.preprocess(
      (val) => (val === undefined ? undefined : Number(val)),
      z.number().int().min(1).max(100).default(20),
    ),
    cursor: z.string().optional(),
  })
  .strict();

router.get("/", (req, res: Response): Response => {
  const queryResult = GetQueuesQuerySchema.safeParse(req.query);
  if (!queryResult.success) {
    return res.status(400).json({
      message: "Invalid query parameters",
      issues: queryResult.error.issues,
    });
  }

  const { status, limit, cursor } = queryResult.data;
  const queues = listQueues();

  let filtered = queues;
  if (status) {
    filtered = queues.filter((q) => q.status === status);
  }

  const total = filtered.length;
  let startIndex = 0;

  if (cursor) {
    try {
      const lastSlug = Buffer.from(cursor, "base64").toString("utf8");
      const index = filtered.findIndex((q) => q.slug === lastSlug);
      if (index === -1) {
        return res
          .status(400)
          .json({ message: "Invalid cursor: slug not found" });
      }
      startIndex = index + 1;
    } catch (err) {
      return res.status(400).json({ message: "Invalid cursor format" });
    }
  }

  const paginated = filtered.slice(startIndex, startIndex + limit);

  let nextCursor: string | null = null;
  if (paginated.length > 0) {
    const lastItem = paginated[paginated.length - 1];
    const lastIndex = filtered.findIndex((q) => q.slug === lastItem.slug);
    if (lastIndex < total - 1) {
      nextCursor = Buffer.from(lastItem.slug).toString("base64");
    }
  }

  return res.json({
    items: paginated,
    nextCursor,
    total,
  });
});

router.get(
  "/:id",
  async (req: Request<{ id: string }>, res: Response, next): Promise<void> => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success) {
        throw new ValidationError("Invalid queue ID format");
      }

      const onChain = await readQueueOnChain(slugResult.data);
      if (onChain) {
        res.json({ ...onChain, source: "on-chain" });
        return;
      }

      const queue = getQueueById(slugResult.data);
      if (!queue) {
        throw new NotFoundError("Queue not found");
      }
      res.json({ ...queue, source: "in-memory" });
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/:id/stats",
  (req: Request<{ id: string }>, res: Response, next): void => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success)
        throw new ValidationError("Invalid queue ID format");

      const stats = getQueueStats(slugResult.data);
      if (!stats) throw new NotFoundError("Queue not found");
      res.json(stats);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * Stream real-time updates for a specific queue over Server-Sent Events (SSE).
 * Emits `queue.snapshot` on connect, followed by `queue.status_changed`,
 * `queue.advanced`, and `queue.enrollment_changed` whenever the queue mutates.
 */
router.get(
  "/:id/events",
  (req: Request<{ id: string }>, res: Response, next): void => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success) {
        throw new ValidationError("Invalid queue ID format");
      }

      const initialQueue = getQueueById(slugResult.data);
      if (!initialQueue) {
        throw new NotFoundError("Queue not found");
      }

      const queueId = initialQueue.id;

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const buildSnapshot = (remoteQueue?: Record<string, unknown>) => {
        const current = getQueueById(queueId);
        if (!current) {
          return remoteQueue ?? null;
        }
        const stats = getQueueStats(queueId);
        const localSnapshot = {
          ...current,
          enrolled: stats?.total ?? current.enrolled,
        };
        return remoteQueue ? { ...localSnapshot, ...remoteQueue } : localSnapshot;
      };

      const sendEvent = (event: string, data: unknown) => {
        if (res.writableEnded || data === null) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent("queue.snapshot", buildSnapshot());

      const onStatusChanged = (
        payload: { queueId?: string; queue?: Record<string, unknown> },
        meta?: ServiceEventMeta,
      ) => {
        if (payload?.queueId === queueId) {
          sendEvent(
            "queue.status_changed",
            buildSnapshot(meta?.remote ? payload.queue : undefined),
          );
        }
      };

      const onAdvanced = (
        payload: { queueId?: string; queue?: Record<string, unknown> },
        meta?: ServiceEventMeta,
      ) => {
        if (payload?.queueId === queueId) {
          sendEvent(
            "queue.advanced",
            buildSnapshot(meta?.remote ? payload.queue : undefined),
          );
        }
      };

      const onEnrollmentChanged = (payload: { queueId?: string }) => {
        if (payload?.queueId === queueId) {
          sendEvent("queue.enrollment_changed", buildSnapshot());
        }
      };

      serviceEmitter.on("queue.status_changed", onStatusChanged);
      serviceEmitter.on("queue.advanced", onAdvanced);
      serviceEmitter.on("enrollment.created", onEnrollmentChanged);
      serviceEmitter.on("enrollment.cancelled", onEnrollmentChanged);

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(":\n\n");
        }
      }, 25_000);
      heartbeat.unref();

      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearInterval(heartbeat);
        serviceEmitter.off("queue.status_changed", onStatusChanged);
        serviceEmitter.off("queue.advanced", onAdvanced);
        serviceEmitter.off("enrollment.created", onEnrollmentChanged);
        serviceEmitter.off("enrollment.cancelled", onEnrollmentChanged);
      };

      req.on("close", cleanup);
      res.on("close", cleanup);
    } catch (err) {
      next(err);
    }
  },
);

router.post("/", (req, res: Response, next): void => {
  try {
    const parsed = CreateQueueSchema.safeParse(req.body);
    if (!parsed.success)
      throw new ValidationError("Invalid request", {
        issues: parsed.error.issues,
      });
    const queue = createQueue(parsed.data);
    res.status(201).json(queue);
  } catch (err) {
    next(err);
  }
});

router.post(
  "/:id/advance",
  (req: Request<{ id: string }>, res: Response, next): void => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success)
        throw new ValidationError("Invalid queue ID format");

      const parsed = AdvanceSchema.safeParse(req.body);
      if (!parsed.success)
        throw new ValidationError("Invalid request", {
          issues: parsed.error.issues,
        });

      const queue = advanceQueue(slugResult.data, parsed.data.batchSize ?? 10);
      if (!queue) throw new NotFoundError("Queue not found");
      res.json(queue);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/:id/close",
  (req: Request<{ id: string }>, res: Response, next): void => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success)
        throw new ValidationError("Invalid queue ID format");

      const queue = closeQueue(slugResult.data);
      if (!queue) throw new NotFoundError("Queue not found");
      res.json(queue);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/:id/open-enrollment",
  (req: Request<{ id: string }>, res: Response, next): void => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success)
        throw new ValidationError("Invalid queue ID format");

      const queue = openEnrollment(slugResult.data);
      if (!queue) throw new NotFoundError("Queue not found");
      res.json(queue);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/:id/close-enrollment",
  (req: Request<{ id: string }>, res: Response, next): void => {
    try {
      const slugResult = SlugSchema.safeParse(req.params.id);
      if (!slugResult.success)
        throw new ValidationError("Invalid queue ID format");

      const queue = closeEnrollment(slugResult.data);
      if (!queue) throw new NotFoundError("Queue not found");
      res.json(queue);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
