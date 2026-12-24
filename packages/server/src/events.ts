import type { ServerEvent } from '@queryparity/shared';

type Listener = (event: ServerEvent) => void;

/** In-process publish/subscribe. The SSE endpoint forwards every event to the browser. */
export class EventHub {
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ServerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken subscriber must not affect the others.
      }
    }
  }
}
