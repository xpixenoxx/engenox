// sseBroker.ts — Bounded per-tenant ring-buffer SSE broker (14_EVENT_ARCHITECTURE.md §7).
//
// Maintains one bounded ring buffer per tenantId (evicting oldest events on overflow)
// and per-session subscribers with Last-Event-ID replay. Zero cross-tenant leakage.

export type SseEventType =
  | "connected"
  | "cycle_phase"
  | "probe_partial"
  | "degradation_alert"
  | "spine_health";

export interface SseEventEnvelope<T = Record<string, unknown>> {
  id: string;
  seq: number;
  tenantId: string;
  type: SseEventType;
  timestamp: string;
  data: T;
}

export interface SseBrokerOptions {
  maxBufferPerTenant?: number;
}

export type SseSubscriber = (envelope: SseEventEnvelope) => void;

export interface SseBroker {
  publish<T extends Record<string, unknown>>(
    tenantId: string,
    type: SseEventType,
    data: T,
  ): SseEventEnvelope<T>;
  getBufferedEvents(tenantId: string, afterSeq?: number): SseEventEnvelope[];
  subscribe(tenantId: string, listener: SseSubscriber, lastEventSeq?: number): () => void;
  subscriberCount(tenantId?: string): number;
}

export function formatSseFrame(envelope: SseEventEnvelope): string {
  return `id: ${envelope.seq}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

export function formatSseComment(comment: string): string {
  return `: ${comment}\n\n`;
}

export function createSseBroker(options?: SseBrokerOptions): SseBroker {
  const maxBufferPerTenant = Math.max(1, options?.maxBufferPerTenant ?? 64);
  const seqByTenant = new Map<string, number>();
  const buffersByTenant = new Map<string, SseEventEnvelope[]>();
  const subscribersByTenant = new Map<string, Set<SseSubscriber>>();

  function publish<T extends Record<string, unknown>>(
    tenantId: string,
    type: SseEventType,
    data: T,
  ): SseEventEnvelope<T> {
    const nextSeq = (seqByTenant.get(tenantId) ?? 0) + 1;
    seqByTenant.set(tenantId, nextSeq);

    const envelope: SseEventEnvelope<T> = {
      id: `${tenantId}:${nextSeq}`,
      seq: nextSeq,
      tenantId,
      type,
      timestamp: new Date().toISOString(),
      data,
    };

    const existing = buffersByTenant.get(tenantId) ?? [];
    existing.push(envelope);
    if (existing.length > maxBufferPerTenant) {
      existing.splice(0, existing.length - maxBufferPerTenant);
    }
    buffersByTenant.set(tenantId, existing);

    const listeners = subscribersByTenant.get(tenantId);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(envelope);
        } catch {
          // Listener cleanup runs asynchronously on stream close
        }
      }
    }
    return envelope;
  }

  function getBufferedEvents(tenantId: string, afterSeq?: number): SseEventEnvelope[] {
    const events = buffersByTenant.get(tenantId) ?? [];
    if (typeof afterSeq === "number" && Number.isFinite(afterSeq)) {
      return events.filter((ev) => ev.seq > afterSeq);
    }
    return [...events];
  }

  function subscribe(tenantId: string, listener: SseSubscriber, lastEventSeq?: number): () => void {
    if (typeof lastEventSeq === "number" && Number.isFinite(lastEventSeq)) {
      for (const buffered of getBufferedEvents(tenantId, lastEventSeq)) {
        listener(buffered);
      }
    }

    let set = subscribersByTenant.get(tenantId);
    if (!set) {
      set = new Set<SseSubscriber>();
      subscribersByTenant.set(tenantId, set);
    }
    set.add(listener);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = subscribersByTenant.get(tenantId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        subscribersByTenant.delete(tenantId);
      }
    };
  }

  function subscriberCount(tenantId?: string): number {
    if (tenantId) {
      return subscribersByTenant.get(tenantId)?.size ?? 0;
    }
    let total = 0;
    for (const set of subscribersByTenant.values()) {
      total += set.size;
    }
    return total;
  }

  return {
    publish,
    getBufferedEvents,
    subscribe,
    subscriberCount,
  };
}
