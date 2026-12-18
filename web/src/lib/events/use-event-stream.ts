'use client';
// web/src/lib/events/use-event-stream.ts
// Client EventSource hook subscribed to /api/events/stream for live AtlasCycle & alert updates.

import * as React from 'react';

export type SseConnectionState = 'connecting' | 'live' | 'reconnecting' | 'closed';

export interface CyclePhaseEventData {
  workflowId?: string;
  runId?: string;
  phase?: string;
  currentActivity?: string;
  completedSurfaces?: string[];
  errorMessage?: string;
}

export interface ProbePartialEventData {
  totalProbes?: number;
  latestProbeId?: string;
  surface?: string;
  mode?: string;
  query?: string;
}

export interface DegradationAlertEventData {
  active?: boolean;
  demoteActive?: boolean;
  alertCount?: number;
  quarantinedOutcomes?: number;
  dialLevel?: string;
  reason?: string;
}

export interface SpineHealthEventData {
  healthyCount?: number;
  totalCount?: number;
}

export interface MeasurementUpdateEventData {
  outcomeCount?: number;
  latestOutcomeId?: string;
  quarantinedOutcomes?: number;
}

interface SseEnvelope<T> {
  id?: string;
  seq?: number;
  type?: string;
  timestamp?: string;
  data?: T;
}

export interface UseEventStreamOptions {
  workflowId?: string | undefined;
  enabled?: boolean | undefined;
  onCyclePhase?: ((data: CyclePhaseEventData) => void) | undefined;
  onProbePartial?: ((data: ProbePartialEventData) => void) | undefined;
  onDegradationAlert?: ((data: DegradationAlertEventData) => void) | undefined;
  onSpineHealth?: ((data: SpineHealthEventData) => void) | undefined;
  onMeasurementUpdate?: ((data: MeasurementUpdateEventData) => void) | undefined;
}

export interface UseEventStreamResult {
  connectionState: SseConnectionState;
  cyclePhase: CyclePhaseEventData | null;
  latestProbePartial: ProbePartialEventData | null;
  degradationAlert: DegradationAlertEventData | null;
  spineHealth: SpineHealthEventData | null;
  measurementUpdate: MeasurementUpdateEventData | null;
  lastEventAt: string | null;
}

function parseEnvelopeData<T>(raw: string): T | null {
  try {
    const parsed = JSON.parse(raw) as SseEnvelope<T> | T;
    if (parsed && typeof parsed === 'object' && 'data' in parsed && (parsed as SseEnvelope<T>).data !== undefined) {
      return (parsed as SseEnvelope<T>).data ?? null;
    }
    return parsed as T;
  } catch {
    return null;
  }
}

export function useEventStream(options: UseEventStreamOptions): UseEventStreamResult {
  const {
    workflowId,
    enabled = true,
    onCyclePhase,
    onProbePartial,
    onDegradationAlert,
    onSpineHealth,
    onMeasurementUpdate,
  } = options;

  const [connectionState, setConnectionState] = React.useState<SseConnectionState>('connecting');
  const [cyclePhase, setCyclePhase] = React.useState<CyclePhaseEventData | null>(null);
  const [latestProbePartial, setLatestProbePartial] = React.useState<ProbePartialEventData | null>(null);
  const [degradationAlert, setDegradationAlert] = React.useState<DegradationAlertEventData | null>(null);
  const [spineHealth, setSpineHealth] = React.useState<SpineHealthEventData | null>(null);
  const [measurementUpdate, setMeasurementUpdate] = React.useState<MeasurementUpdateEventData | null>(null);
  const [lastEventAt, setLastEventAt] = React.useState<string | null>(null);

  const onCyclePhaseRef = React.useRef(onCyclePhase);
  const onProbePartialRef = React.useRef(onProbePartial);
  const onDegradationAlertRef = React.useRef(onDegradationAlert);
  const onSpineHealthRef = React.useRef(onSpineHealth);
  const onMeasurementUpdateRef = React.useRef(onMeasurementUpdate);

  React.useEffect(() => {
    onCyclePhaseRef.current = onCyclePhase;
    onProbePartialRef.current = onProbePartial;
    onDegradationAlertRef.current = onDegradationAlert;
    onSpineHealthRef.current = onSpineHealth;
    onMeasurementUpdateRef.current = onMeasurementUpdate;
  }, [onCyclePhase, onProbePartial, onDegradationAlert, onSpineHealth, onMeasurementUpdate]);

  React.useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') {
      setConnectionState('closed');
      return;
    }

    setConnectionState('connecting');
    const qs = workflowId ? `?workflowId=${encodeURIComponent(workflowId)}` : '';
    const es = new EventSource(`/api/events/stream${qs}`);

    es.onopen = () => {
      setConnectionState('live');
    };

    es.addEventListener('connected', () => {
      setConnectionState('live');
      setLastEventAt(new Date().toISOString());
    });

    es.addEventListener('cycle_phase', (event) => {
      const data = parseEnvelopeData<CyclePhaseEventData>((event as MessageEvent<string>).data);
      if (!data) return;
      setCyclePhase(data);
      setLastEventAt(new Date().toISOString());
      onCyclePhaseRef.current?.(data);
    });

    es.addEventListener('probe_partial', (event) => {
      const data = parseEnvelopeData<ProbePartialEventData>((event as MessageEvent<string>).data);
      if (!data) return;
      setLatestProbePartial(data);
      setLastEventAt(new Date().toISOString());
      onProbePartialRef.current?.(data);
    });

    es.addEventListener('degradation_alert', (event) => {
      const data = parseEnvelopeData<DegradationAlertEventData>((event as MessageEvent<string>).data);
      if (!data) return;
      setDegradationAlert(data);
      setLastEventAt(new Date().toISOString());
      onDegradationAlertRef.current?.(data);
    });

    es.addEventListener('spine_health', (event) => {
      const data = parseEnvelopeData<SpineHealthEventData>((event as MessageEvent<string>).data);
      if (!data) return;
      setSpineHealth(data);
      setLastEventAt(new Date().toISOString());
      onSpineHealthRef.current?.(data);
    });

    es.addEventListener('measurement_update', (event) => {
      const data = parseEnvelopeData<MeasurementUpdateEventData>((event as MessageEvent<string>).data);
      if (!data) return;
      setMeasurementUpdate(data);
      setLastEventAt(new Date().toISOString());
      onMeasurementUpdateRef.current?.(data);
    });

    es.onerror = () => {
      setConnectionState(es.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting');
    };

    return () => {
      es.close();
      setConnectionState('closed');
    };
  }, [enabled, workflowId]);

  return {
    connectionState,
    cyclePhase,
    latestProbePartial,
    degradationAlert,
    spineHealth,
    measurementUpdate,
    lastEventAt,
  };
}
