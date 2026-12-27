import { useEffect, useRef, useState } from "react";

export type QueueSummary = {
  id: string;
  name: string;
  slug: string;
  description: string;
  maxPositions: number;
  enrolled: number;
  advanced: number;
  status:
    | "Draft"
    | "EnrollmentOpen"
    | "EnrollmentClosed"
    | "AdvancementActive"
    | "Closed";
  advancementRule: "FIFO" | "Priority" | "VerifiableRandomness";
  escrowAsset: string;
  escrowAmount: number;
  createdAt: string;
};

interface CacheEntry {
  items: QueueSummary[];
  nextCursor: string | null;
  total: number;
  timestamp: number;
}

const cache = new Map<string, CacheEntry>();
const inFlightPromises = new Map<string, Promise<unknown>>();

const QUEUE_SSE_EVENTS = [
  "queue.snapshot",
  "queue.status_changed",
  "queue.advanced",
  "queue.enrollment_changed",
] as const;

export function clearQueuesCache() {
  cache.clear();
  inFlightPromises.clear();
}

function fetchWithDeduplication(url: string): Promise<unknown> {
  let promise = inFlightPromises.get(url);
  if (!promise) {
    promise = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .finally(() => {
        inFlightPromises.delete(url);
      });
    inFlightPromises.set(url, promise);
  }
  return promise;
}

const API_BASE =
  import.meta.env.VITE_API_BASE_URL ?? "http://localhost:4000/api";

export function useQueues(options?: {
  status?: string;
  limit?: number;
  live?: boolean;
}) {
  const status = options?.status;
  const limit = options?.limit ?? 20;
  const live = options?.live ?? true;
  const cacheKey = `${status || ""}_${limit}`;

  const [queues, setQueues] = useState<QueueSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number>(0);
  const [loadingNextPage, setLoadingNextPage] = useState(false);
  const [isLive, setIsLive] = useState(false);

  const sourcesRef = useRef<Map<string, () => void>>(new Map());
  const openStreamsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const cached = cache.get(cacheKey);
    const now = Date.now();

    if (cached && now - cached.timestamp < 30_000) {
      setQueues(cached.items);
      setNextCursor(cached.nextCursor);
      setTotal(cached.total);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);

    const url = `${API_BASE}/queues?limit=${limit}${status ? `&status=${status}` : ""}`;
    fetchWithDeduplication(url)
      .then((json) => {
        const data =
          json && typeof json === "object" && "items" in json
            ? (json as {
                items: QueueSummary[];
                nextCursor: string | null;
                total: number;
              })
            : {
                items: json as QueueSummary[],
                nextCursor: null,
                total: (json as QueueSummary[]).length,
              };

        if (!cancelled) {
          setQueues(data.items);
          setNextCursor(data.nextCursor);
          setTotal(data.total);
          setError(null);

          cache.set(cacheKey, {
            items: data.items,
            nextCursor: data.nextCursor,
            total: data.total,
            timestamp: Date.now(),
          });
        }
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, status, limit]);

  const queueIdsKey = queues.map((q) => q.id).join("\0");

  useEffect(() => {
    const sources = sourcesRef.current;
    const openStreams = openStreamsRef.current;

    const closeAll = () => {
      for (const cleanup of sources.values()) {
        cleanup();
      }
      sources.clear();
      openStreams.clear();
      setIsLive(false);
    };

    if (!live || typeof EventSource === "undefined") {
      closeAll();
      return;
    }

    const activeIds = new Set(
      queueIdsKey.length > 0 ? queueIdsKey.split("\0") : [],
    );

    // Tear down streams for queues no longer present in the list.
    for (const [id, cleanup] of sources.entries()) {
      if (!activeIds.has(id)) {
        cleanup();
        sources.delete(id);
        openStreams.delete(id);
      }
    }

    // Open SSE streams incrementally for newly loaded queues without
    // reconnecting streams that are already active.
    for (const id of activeIds) {
      if (sources.has(id)) continue;

      let closed = false;
      const source = new EventSource(
        `${API_BASE}/queues/${encodeURIComponent(id)}/events`,
      );

      const handleEvent = (event: MessageEvent) => {
        if (closed) return;
        try {
          const updated = JSON.parse(event.data) as Partial<QueueSummary>;
          if (!updated || typeof updated !== "object") return;
          setQueues((prev) => {
            let changed = false;
            const next = prev.map((item) => {
              if (item.id !== id) return item;
              changed = true;
              return { ...item, ...updated };
            });
            if (!changed) return prev;

            const existingCache = cache.get(cacheKey);
            if (existingCache) {
              cache.set(cacheKey, {
                ...existingCache,
                items: next,
                timestamp: Date.now(),
              });
            }
            return next;
          });
        } catch {
          // Ignore malformed SSE payloads
        }
      };

      source.onopen = () => {
        if (closed) return;
        openStreams.add(id);
        setIsLive(openStreams.size > 0);
      };

      source.onerror = () => {
        if (closed) return;
        openStreams.delete(id);
        setIsLive(openStreams.size > 0);
      };

      for (const type of QUEUE_SSE_EVENTS) {
        source.addEventListener(type, handleEvent as EventListener);
      }

      sources.set(id, () => {
        closed = true;
        for (const type of QUEUE_SSE_EVENTS) {
          source.removeEventListener(type, handleEvent as EventListener);
        }
        source.close();
      });
    }

    setIsLive(openStreams.size > 0);
  }, [cacheKey, live, queueIdsKey]);

  useEffect(() => {
    const sources = sourcesRef.current;
    const openStreams = openStreamsRef.current;
    return () => {
      for (const cleanup of sources.values()) {
        cleanup();
      }
      sources.clear();
      openStreams.clear();
    };
  }, []);

  const fetchNextPage = async () => {
    if (loading || loadingNextPage || !nextCursor) return;
    setLoadingNextPage(true);
    const url = `${API_BASE}/queues?limit=${limit}${status ? `&status=${status}` : ""}&cursor=${nextCursor}`;
    try {
      const json = await fetchWithDeduplication(url);
      const data =
        json && typeof json === "object" && "items" in json
          ? (json as {
              items: QueueSummary[];
              nextCursor: string | null;
              total: number;
            })
          : {
              items: json as QueueSummary[],
              nextCursor: null,
              total: (json as QueueSummary[]).length,
            };

      setQueues((prev) => {
        const updated = [...prev, ...data.items];
        cache.set(cacheKey, {
          items: updated,
          nextCursor: data.nextCursor,
          total: data.total,
          timestamp: Date.now(),
        });
        return updated;
      });
      setNextCursor(data.nextCursor);
      setTotal(data.total);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unknown error");
    } finally {
      setLoadingNextPage(false);
    }
  };

  return {
    queues,
    loading,
    error,
    hasMore: nextCursor !== null,
    fetchNextPage,
    loadingNextPage,
    total,
    isLive,
  };
}

export function useQueue(id: string) {
  const [queue, setQueue] = useState<QueueSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isLive, setIsLive] = useState(false);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setLoading(true);
    fetch(`${API_BASE}/queues/${encodeURIComponent(id)}`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<QueueSummary>;
      })
      .then((data) => {
        if (!cancelled) {
          setQueue(data);
          setError(null);
        }
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  useEffect(() => {
    if (!id || typeof EventSource === "undefined") return;
    let closed = false;
    const source = new EventSource(
      `${API_BASE}/queues/${encodeURIComponent(id)}/events`,
    );

    const handleEvent = (event: MessageEvent) => {
      if (closed) return;
      try {
        const updated = JSON.parse(event.data) as QueueSummary;
        setQueue(updated);
        setError(null);
      } catch {
        // Ignore malformed SSE payloads
      }
    };

    source.onopen = () => {
      if (!closed) setIsLive(true);
    };
    source.onerror = () => {
      if (!closed) setIsLive(false);
    };
    for (const type of QUEUE_SSE_EVENTS) {
      source.addEventListener(type, handleEvent as EventListener);
    }

    return () => {
      closed = true;
      setIsLive(false);
      for (const type of QUEUE_SSE_EVENTS) {
        source.removeEventListener(type, handleEvent as EventListener);
      }
      source.close();
    };
  }, [id]);

  return { queue, loading, error, isLive };
}
