import { RUN_LIMITS, type ParseProgress, type RunInfo, type RunOptions, type ServerEvent } from '@queryparity/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

export interface LiveState {
  /** False while the event stream is down: the server was stopped or is unreachable. */
  online: boolean;
  /** The comparison in progress, or the one that just ended. */
  run: RunInfo | null;
  /** Parsing progress per log being processed. */
  parsing: Record<number, ParseProgress>;
  dismissRun: () => void;
}

/**
 * Follows the server's event stream and keeps cached data fresh: the server says what changed,
 * the matching queries are refetched. No polling.
 */
export function useLive(): LiveState {
  const client = useQueryClient();
  const [online, setOnline] = useState(true);
  const [run, setRun] = useState<RunInfo | null>(null);
  const [parsing, setParsing] = useState<Record<number, ParseProgress>>({});
  const lastRun = useRef<RunInfo | null>(null);

  useEffect(() => {
    const source = new EventSource('/api/events');
    source.onopen = () => {
      setOnline(true);
      // Anything may have changed while the stream was down.
      void client.invalidateQueries();
    };
    source.onerror = () => setOnline(false);
    source.onmessage = (message) => {
      let event: ServerEvent;
      try {
        event = JSON.parse(message.data as string) as ServerEvent;
      } catch {
        return;
      }
      switch (event.type) {
        case 'parse-progress':
          setParsing((current) => ({ ...current, [event.progress.uploadId]: event.progress }));
          break;
        case 'uploads-changed':
          void client.invalidateQueries({ queryKey: ['uploads'] });
          setParsing({});
          break;
        case 'patterns-changed':
          void client.invalidateQueries({ queryKey: ['patterns'] });
          void client.invalidateQueries({ queryKey: ['facets'] });
          void client.invalidateQueries({ queryKey: ['pattern'] });
          void client.invalidateQueries({ queryKey: ['valueSets'] });
          break;
        case 'connections-changed':
          void client.invalidateQueries({ queryKey: ['connections'] });
          void client.invalidateQueries({ queryKey: ['rules'] });
          break;
        case 'rules-changed':
          void client.invalidateQueries({ queryKey: ['rules'] });
          void client.invalidateQueries({ queryKey: ['patterns'] });
          void client.invalidateQueries({ queryKey: ['pattern'] });
          void client.invalidateQueries({ queryKey: ['valueSets'] });
          break;
        case 'run':
          if (event.run) {
            lastRun.current = event.run;
            setRun(event.run);
            if (event.run.state === 'completed' || event.run.state === 'cancelled') {
              void client.invalidateQueries({ queryKey: ['runs'] });
            }
          } else if (lastRun.current && (lastRun.current.state === 'running' || lastRun.current.state === 'paused')) {
            // The stream reconnected after the run ended: its last state is no longer known.
            lastRun.current = null;
            setRun(null);
            void client.invalidateQueries({ queryKey: ['runs'] });
          }
          break;
        case 'results-changed':
          void client.invalidateQueries({ queryKey: ['patterns'] });
          for (const id of event.patternIds) {
            void client.invalidateQueries({ queryKey: ['pattern', id] });
            void client.invalidateQueries({ queryKey: ['valueSets', id] });
          }
          void client.invalidateQueries({ queryKey: ['result'] });
          break;
      }
    };
    return () => source.close();
  }, [client]);

  return {
    online,
    run,
    parsing,
    dismissRun: () => {
      lastRun.current = null;
      setRun(null);
    },
  };
}

// ---------------------------------------------------------------------------
// Preferences kept in the browser. Never credentials: those only ever go to the server.
// ---------------------------------------------------------------------------

function read<T>(key: string, fallback: T): T {
  try {
    const text = window.localStorage.getItem(key);
    return text === null ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
}

export function useStored<T>(key: string, fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => read(key, fallback));
  return [
    value,
    (next: T) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Private browsing: the preference simply lasts for this page only.
      }
    },
  ];
}

export const DEFAULT_RUN_OPTIONS: RunOptions = {
  concurrency: RUN_LIMITS.concurrency.default,
  timeoutMs: RUN_LIMITS.timeoutMs.default,
  documentCap: RUN_LIMITS.documentCap.default,
};

function clamp(value: unknown, limits: { min: number; max: number; default: number }): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : limits.default;
  return Math.min(limits.max, Math.max(limits.min, number));
}

export function normalizeRunOptions(options: Partial<RunOptions> | null | undefined): RunOptions {
  return {
    concurrency: clamp(options?.concurrency, RUN_LIMITS.concurrency),
    timeoutMs: clamp(options?.timeoutMs, RUN_LIMITS.timeoutMs),
    documentCap: clamp(options?.documentCap, RUN_LIMITS.documentCap),
  };
}

export function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}
