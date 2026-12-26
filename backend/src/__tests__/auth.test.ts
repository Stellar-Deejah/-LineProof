import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { config } from '../config.js';
import { constantTimeEqual } from '../middleware/auth.js';
import * as queueService from '../services/queueService.js';
import * as escrowService from '../services/escrowService.js';

vi.mock('../services/queueService.js');
vi.mock('../services/escrowService.js');

const TEST_API_KEY = 'operator-key-0123456789abcdef0123456789abcdef';
const VALID_IDENTITY = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const VALID_ESCROW_ID = `q1:${VALID_IDENTITY}`;
const ORIGINAL_KEY = config.operatorApiKey;

const app = createApp();

const unauthorized = { error: { message: 'Unauthorized', status: 401 } };

describe('Operator authentication (issue #50)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.operatorApiKey = TEST_API_KEY;
    vi.mocked(queueService.createQueue).mockReturnValue({ id: 'q1', slug: 'q1' } as any);
    vi.mocked(queueService.advanceQueue).mockReturnValue({ id: 'q1' } as any);
    vi.mocked(queueService.closeQueue).mockReturnValue({ id: 'q1' } as any);
    vi.mocked(escrowService.releaseEscrow).mockReturnValue({ id: VALID_ESCROW_ID } as any);
    vi.mocked(escrowService.refundEscrow).mockReturnValue({ id: VALID_ESCROW_ID } as any);
    vi.mocked(escrowService.expireEscrow).mockReturnValue({ id: VALID_ESCROW_ID } as any);
  });

  afterAll(() => {
    config.operatorApiKey = ORIGINAL_KEY;
  });

  const protectedRoutes: Array<[string, string, Record<string, unknown> | undefined, number]> = [
    ['POST', '/api/queues', { name: 'q1', slug: 'q1', maxPositions: 10 }, 201],
    ['POST', '/api/queues/q1/advance', { batchSize: 1 }, 200],
    ['POST', '/api/queues/q1/close', undefined, 200],
    ['POST', '/api/escrow/release', { escrowId: VALID_ESCROW_ID }, 200],
    ['POST', '/api/escrow/refund', { escrowId: VALID_ESCROW_ID }, 200],
    ['POST', '/api/escrow/expire', { escrowId: VALID_ESCROW_ID }, 200],
  ];

  for (const [method, path, body, okStatus] of protectedRoutes) {
    it(`${method} ${path} rejects a missing key with 401`, async () => {
      let req = request(app)[method.toLowerCase() as 'post'](path);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized);
    });

    it(`${method} ${path} rejects an invalid key with 401`, async () => {
      let req = request(app)[method.toLowerCase() as 'post'](path).set('X-API-Key', 'wrong-key');
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized);
    });

    it(`${method} ${path} accepts the configured key`, async () => {
      let req = request(app)[method.toLowerCase() as 'post'](path).set('X-API-Key', TEST_API_KEY);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(okStatus);
    });
  }

  it('treats a wrong key with a different length, prefix or suffix as unauthorized', async () => {
    for (const key of [
      TEST_API_KEY.slice(0, -1),
      `${TEST_API_KEY}extra`,
      `${TEST_API_KEY.slice(0, -1)}0`,
      `x${TEST_API_KEY.slice(1)}`,
    ]) {
      const res = await request(app)
        .post('/api/queues/q1/close')
        .set('X-API-Key', key);
      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthorized);
    }
  });

  it('rejects every request when OPERATOR_API_KEY is not configured', async () => {
    config.operatorApiKey = undefined;
    const res = await request(app).post('/api/queues/q1/close').set('X-API-Key', TEST_API_KEY);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(unauthorized);
  });

  it('leaves read-only routes unauthenticated', async () => {
    vi.mocked(queueService.listQueues).mockReturnValue([]);
    const res = await request(app).get('/api/queues');
    expect(res.status).toBe(200);
  });

  it('uses a constant-time digest comparison', () => {
    expect(constantTimeEqual('same', 'same')).toBe(true);
    expect(constantTimeEqual('same', 'samf')).toBe(false);
    expect(constantTimeEqual('short', 'a-much-longer-value')).toBe(false);
  });
});
