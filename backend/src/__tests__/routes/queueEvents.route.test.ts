import http from "http";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import { createApp } from "../../app.js";
import * as queueService from "../../services/queueService.js";
import { serviceEmitter } from "../../services/eventEmitter.js";

vi.mock("../../services/queueService.js");

const app = createApp();

describe("Queue SSE Events Route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 400 for an invalid queue ID format", async () => {
    const res = await request(app).get("/api/v1/queues/INVALID_SLUG!/events");
    expect(res.status).toBe(400);
  });

  it("returns 404 when the queue does not exist", async () => {
    vi.mocked(queueService.getQueueById).mockReturnValue(undefined);
    const res = await request(app).get("/api/v1/queues/missing-queue/events");
    expect(res.status).toBe(404);
  });

  it("streams initial snapshot and live updates, then cleans up listeners on close", async () => {
    const baseQueue = {
      id: "live-q",
      name: "Live Queue",
      slug: "live-q",
      description: "Real-time test queue",
      maxPositions: 100,
      enrolled: 10,
      advanced: 2,
      status: "EnrollmentOpen",
      advancementRule: "FIFO",
      escrowAsset: "XLM",
      escrowAmount: 10,
      createdAt: new Date().toISOString(),
    };

    vi.mocked(queueService.getQueueById).mockReturnValue({
      ...baseQueue,
    } as any);
    vi.mocked(queueService.getQueueStats).mockReturnValue({
      queueId: "live-q",
      total: 10,
      advanced: 2,
      remaining: 8,
      percentAdvanced: 20,
    });

    const server = app.listen(0);
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Unexpected server address");
    }

    const beforeCount = serviceEmitter.listenerCount("queue.advanced");

    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${address.port}/api/v1/queues/live-q/events`,
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers["content-type"]).toContain("text/event-stream");

          let buffer = "";
          let triggeredAdvance = false;

          res.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");

            if (!triggeredAdvance && buffer.includes("event: queue.snapshot")) {
              triggeredAdvance = true;
              vi.mocked(queueService.getQueueById).mockReturnValue({
                ...baseQueue,
                advanced: 5,
                status: "AdvancementActive",
              } as any);
              serviceEmitter.emit("queue.advanced", {
                queueId: "live-q",
                advanced: 5,
              });
            }

            if (
              buffer.includes("event: queue.advanced") &&
              buffer.includes('"advanced":5')
            ) {
              req.destroy();
            }
          });

          res.on("close", () => {
            // Allow server-side close handler to run
            setTimeout(() => {
              try {
                expect(serviceEmitter.listenerCount("queue.advanced")).toBe(
                  beforeCount,
                );
                server.close(() => resolve());
              } catch (err) {
                server.close(() => reject(err));
              }
            }, 25);
          });
        },
      );

      req.on("error", (err) => {
        // Ignore ECONNRESET from req.destroy()
        if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") {
          server.close(() => reject(err));
        }
      });
    });
  });
});
