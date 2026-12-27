import { renderHook, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useQueues, useQueue, clearQueuesCache } from "./useQueues";

describe("useQueues hook", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    clearQueuesCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("handles loading and success state", async () => {
    const mockData = [{ id: "1", name: "Q1" }];
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => mockData,
    } as Response);

    const { result } = renderHook(() => useQueues());
    expect(result.current.loading).toBe(true);
    expect(result.current.queues).toEqual([]);

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.queues).toEqual(mockData);
    expect(result.current.error).toBeNull();
  });

  it("handles error state", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 500,
    } as Response);

    const { result } = renderHook(() => useQueues());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.error).toBe("HTTP 500");
  });

  it("handles cleanup (cancelled flag)", async () => {
    let resolvePromise!: (value: unknown) => void;
    const promise = new Promise<unknown>((resolve) => {
      resolvePromise = resolve;
    });

    vi.mocked(fetch).mockReturnValueOnce(promise as Promise<Response>);

    const { result, unmount } = renderHook(() => useQueues());

    // unmount the component before the fetch resolves
    unmount();

    // resolve the fetch
    resolvePromise!({
      ok: true,
      json: async () => [{ id: "1", name: "Q1" }],
    });

    // Wait a tick to ensure the then block would have executed
    await new Promise((r) => setTimeout(r, 0));

    // state should not be updated since it was cancelled
    expect(result.current.queues).toEqual([]);
    expect(result.current.loading).toBe(true);
  });

  it("subscribes to per-queue SSE streams and updates counts, statuses, and cache live", async () => {
    const initialQueues = [
      {
        id: "q1",
        name: "Queue One",
        slug: "q1",
        description: "First queue",
        maxPositions: 100,
        enrolled: 10,
        advanced: 0,
        status: "EnrollmentOpen",
        advancementRule: "FIFO",
        escrowAsset: "XLM",
        escrowAmount: 10,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "q2",
        name: "Queue Two",
        slug: "q2",
        description: "Second queue",
        maxPositions: 50,
        enrolled: 20,
        advanced: 5,
        status: "EnrollmentClosed",
        advancementRule: "FIFO",
        escrowAsset: "USDC",
        escrowAmount: 25,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ];

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => initialQueues,
    } as Response);

    const sourcesByUrl = new Map<
      string,
      {
        onopen: (() => void) | null;
        onerror: (() => void) | null;
        listeners: Record<string, ((e: MessageEvent) => void)[]>;
        addEventListener: ReturnType<typeof vi.fn>;
        removeEventListener: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      }
    >();

    const MockEventSource = vi.fn((url: string) => {
      const listeners: Record<string, ((e: MessageEvent) => void)[]> = {};
      const instance = {
        onopen: null as (() => void) | null,
        onerror: null as (() => void) | null,
        listeners,
        addEventListener: vi.fn((type: string, cb: (e: MessageEvent) => void) => {
          listeners[type] = listeners[type] ?? [];
          listeners[type].push(cb);
        }),
        removeEventListener: vi.fn(),
        close: vi.fn(),
      };
      sourcesByUrl.set(url, instance);
      return instance;
    });
    vi.stubGlobal("EventSource", MockEventSource);

    const { result, unmount } = renderHook(() => useQueues());

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(MockEventSource).toHaveBeenCalledTimes(2);
    const q1Source = Array.from(sourcesByUrl.entries()).find(([u]) =>
      u.includes("/queues/q1/events"),
    )?.[1];
    const q2Source = Array.from(sourcesByUrl.entries()).find(([u]) =>
      u.includes("/queues/q2/events"),
    )?.[1];
    expect(q1Source).toBeDefined();
    expect(q2Source).toBeDefined();

    // Open stream -> isLive becomes true
    q1Source?.onopen?.();
    await waitFor(() => {
      expect(result.current.isLive).toBe(true);
    });

    // Enrollment count update on q1
    q1Source?.listeners["queue.enrollment_changed"]?.forEach((cb) =>
      cb(
        new MessageEvent("queue.enrollment_changed", {
          data: JSON.stringify({ ...initialQueues[0], enrolled: 14 }),
        }),
      ),
    );

    // Status update on q2
    q2Source?.listeners["queue.status_changed"]?.forEach((cb) =>
      cb(
        new MessageEvent("queue.status_changed", {
          data: JSON.stringify({ ...initialQueues[1], status: "AdvancementActive" }),
        }),
      ),
    );

    // Malformed payload should be safely ignored
    q1Source?.listeners["queue.advanced"]?.forEach((cb) =>
      cb(new MessageEvent("queue.advanced", { data: "{not-json" })),
    );

    await waitFor(() => {
      expect(result.current.queues[0]?.enrolled).toBe(14);
      expect(result.current.queues[1]?.status).toBe("AdvancementActive");
    });

    // Error on the only open stream marks isLive false
    q1Source?.onerror?.();
    await waitFor(() => {
      expect(result.current.isLive).toBe(false);
    });

    unmount();
    expect(q1Source?.close).toHaveBeenCalledTimes(1);
    expect(q2Source?.close).toHaveBeenCalledTimes(1);

    // Remounting within cache TTL should receive the SSE-updated values from cache
    const { result: cachedResult, unmount: unmountCached } = renderHook(() =>
      useQueues({ live: false }),
    );
    await waitFor(() => {
      expect(cachedResult.current.loading).toBe(false);
    });
    expect(cachedResult.current.queues[0]?.enrolled).toBe(14);
    expect(cachedResult.current.queues[1]?.status).toBe("AdvancementActive");
    // live: false did not create additional EventSource instances
    expect(MockEventSource).toHaveBeenCalledTimes(2);
    unmountCached();
  });

  it("opens SSE streams incrementally on fetchNextPage without recreating existing streams", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [{ id: "q1", name: "Q1", enrolled: 1, maxPositions: 10, status: "EnrollmentOpen" }],
          nextCursor: "cursor-1",
          total: 2,
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [{ id: "q2", name: "Q2", enrolled: 2, maxPositions: 10, status: "EnrollmentOpen" }],
          nextCursor: null,
          total: 2,
        }),
      } as Response);

    const createdSources: Array<{ url: string; close: ReturnType<typeof vi.fn> }> = [];
    const MockEventSource = vi.fn((url: string) => {
      const instance = {
        onopen: null,
        onerror: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        close: vi.fn(),
      };
      createdSources.push({ url, close: instance.close });
      return instance;
    });
    vi.stubGlobal("EventSource", MockEventSource);

    const { result, unmount } = renderHook(() => useQueues({ limit: 1 }));

    await waitFor(() => {
      expect(result.current.queues).toHaveLength(1);
    });
    expect(createdSources).toHaveLength(1);
    expect(createdSources[0]?.url).toContain("/queues/q1/events");

    await result.current.fetchNextPage();

    await waitFor(() => {
      expect(result.current.queues).toHaveLength(2);
    });
    expect(createdSources).toHaveLength(2);
    expect(createdSources[0]?.close).not.toHaveBeenCalled();
    expect(createdSources[1]?.url).toContain("/queues/q2/events");

    unmount();
    expect(createdSources[0]?.close).toHaveBeenCalledTimes(1);
    expect(createdSources[1]?.close).toHaveBeenCalledTimes(1);
  });
});

describe("useQueue hook", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("handles loading and success state", async () => {
    const mockData = { id: "1", name: "Q1" };
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => mockData,
    } as Response);

    const { result } = renderHook(() => useQueue("1"));
    expect(result.current.loading).toBe(true);
    expect(result.current.queue).toBeNull();

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.queue).toEqual(mockData);
    expect(result.current.error).toBeNull();
  });

  it("handles error state", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 404,
    } as Response);

    const { result } = renderHook(() => useQueue("1"));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.error).toBe("HTTP 404");
  });

  it("does nothing if id is empty", () => {
    const { result } = renderHook(() => useQueue(""));
    expect(result.current.loading).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("subscribes to live SSE updates when EventSource is available", async () => {
    const initial = {
      id: "q1",
      name: "Q1",
      enrolled: 5,
      maxPositions: 10,
      status: "EnrollmentOpen",
    };
    const updated = {
      id: "q1",
      name: "Q1",
      enrolled: 6,
      maxPositions: 10,
      status: "EnrollmentOpen",
    };

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => initial,
    } as Response);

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
    vi.stubGlobal("EventSource", MockEventSource);

    const { result, unmount } = renderHook(() => useQueue("q1"));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(MockEventSource).toHaveBeenCalledWith(
      expect.stringContaining("/queues/q1/events"),
    );

    mockSource.onopen?.();
    await waitFor(() => {
      expect(result.current.isLive).toBe(true);
    });

    listeners["queue.enrollment_changed"]?.forEach((cb) =>
      cb(
        new MessageEvent("queue.enrollment_changed", {
          data: JSON.stringify(updated),
        }),
      ),
    );

    await waitFor(() => {
      expect(result.current.queue?.enrolled).toBe(6);
    });

    unmount();
    expect(mockSource.close).toHaveBeenCalled();
  });
});
