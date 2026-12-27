import { render, screen, waitFor } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QueuesPage from './QueuesPage';
import { clearQueuesCache, type QueueSummary } from '../hooks/useQueues';

expect.extend(toHaveNoViolations);

const initialQueue: QueueSummary = {
  id: 'sneaker-drop-001',
  name: 'Sneaker Drop #001',
  slug: 'sneaker-drop-001',
  description: 'Limited-edition drop with real-time counts.',
  maxPositions: 20,
  enrolled: 5,
  advanced: 0,
  status: 'EnrollmentOpen',
  advancementRule: 'FIFO',
  escrowAsset: 'USDC',
  escrowAmount: 50,
  createdAt: '2026-01-01T00:00:00Z',
};

describe('QueuesPage live SSE updates', () => {
  beforeEach(() => {
    clearQueuesCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('updates enrollment counters, status badges, and live indicator via SSE', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([initialQueue]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const listeners: Record<string, ((e: MessageEvent) => void)[]> = {};
    const mockSource = {
      onopen: null as (() => void) | null,
      onerror: null as (() => void) | null,
      addEventListener: vi.fn((type: string, cb: (e: MessageEvent) => void) => {
        listeners[type] = listeners[type] ?? [];
        listeners[type].push(cb);
      }),
      removeEventListener: vi.fn(),
      close: vi.fn(),
    };
    const MockEventSource = vi.fn(() => mockSource);
    vi.stubGlobal('EventSource', MockEventSource);

    const { container, unmount } = render(
      <MemoryRouter>
        <QueuesPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Sneaker Drop #001')).toBeInTheDocument();
    expect(screen.getByText('5 / 20 enrolled')).toBeInTheDocument();
    expect(screen.getByText('Enrollment Open')).toBeInTheDocument();
    await waitFor(() => {
      expect(MockEventSource).toHaveBeenCalledWith(
        expect.stringContaining('/queues/sneaker-drop-001/events'),
      );
    });

    // Stream opens -> header displays Live pill
    mockSource.onopen?.();
    expect(await screen.findByText('Live')).toBeInTheDocument();

    // Enrollment count updates live
    listeners['queue.enrollment_changed']?.forEach((cb) =>
      cb(
        new MessageEvent('queue.enrollment_changed', {
          data: JSON.stringify({ ...initialQueue, enrolled: 12 }),
        }),
      ),
    );
    await waitFor(() => {
      expect(screen.getByText('12 / 20 enrolled')).toBeInTheDocument();
    });

    // Status transitions live
    listeners['queue.status_changed']?.forEach((cb) =>
      cb(
        new MessageEvent('queue.status_changed', {
          data: JSON.stringify({
            ...initialQueue,
            enrolled: 12,
            status: 'AdvancementActive',
          }),
        }),
      ),
    );
    await waitFor(() => {
      expect(screen.getByText('Advancing')).toBeInTheDocument();
    });

    expect(await axe(container)).toHaveNoViolations();

    unmount();
    expect(mockSource.close).toHaveBeenCalledTimes(1);
  });
});
