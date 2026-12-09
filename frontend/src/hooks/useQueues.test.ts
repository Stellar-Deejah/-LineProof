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
