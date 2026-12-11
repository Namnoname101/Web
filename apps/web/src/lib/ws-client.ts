type EventCallback = (payload: any) => void;

const MAX_PENDING_MESSAGES = 100;

export class RealtimeClient {
  private socket: WebSocket | null = null;
  private listeners = new Map<string, Set<EventCallback>>();
  private pendingQueue: string[] = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private isExplicitlyClosed = false;
  private hasOpenedOnce = false;
  private customUrl?: string;

  constructor(url?: string) {
    this.customUrl = url;
  }

  private resolveUrl(): string {
    if (this.customUrl) return this.customUrl;
    if (typeof window === 'undefined') return 'ws://localhost:3000/ws';
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/ws`;
  }

  connect(): void {
    if (typeof WebSocket === 'undefined') return;
    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.isExplicitlyClosed = false;

    try {
      const ws = new WebSocket(this.resolveUrl());
      this.socket = ws;

      ws.onopen = () => {
        if (this.socket !== ws) return;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        const isReconnect = this.hasOpenedOnce;
        this.hasOpenedOnce = true;

        const queued = this.pendingQueue.splice(0, this.pendingQueue.length);
        for (const frame of queued) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(frame);
          }
        }

        this.emitLocal('connection:open', { isReconnect });
      };

      ws.onmessage = (event) => {
        try {
          const { event: evtName, payload } = JSON.parse(event.data);
          this.emitLocal(evtName, payload);
        } catch (err) {
          console.error('Failed to parse realtime message', err);
        }
      };

      ws.onclose = () => {
        if (this.socket === ws) {
          this.socket = null;
        }
        this.emitLocal('connection:close', {});
        if (!this.isExplicitlyClosed) {
          this.scheduleReconnect();
        }
      };

      ws.onerror = () => {
        // Will trigger onclose and attempt reconnect
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.isExplicitlyClosed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 3000);
  }

  send(event: string, payload: any): void {
    const frame = JSON.stringify({ event, payload });
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(frame);
      return;
    }

    if (this.pendingQueue.length >= MAX_PENDING_MESSAGES) {
      this.pendingQueue.shift();
    }
    this.pendingQueue.push(frame);
    this.connect();
  }

  on(event: string, callback: EventCallback): () => void {
    let callbacks = this.listeners.get(event);
    if (!callbacks) {
      callbacks = new Set();
      this.listeners.set(event, callbacks);
    }
    callbacks.add(callback);

    return () => {
      const current = this.listeners.get(event);
      if (current) {
        current.delete(callback);
        if (current.size === 0) {
          this.listeners.delete(event);
        }
      }
    };
  }

  private emitLocal(event: string, payload: any): void {
    const callbacks = this.listeners.get(event);
    if (callbacks) {
      for (const cb of callbacks) {
        try {
          cb(payload);
        } catch (err) {
          console.error(`Error in event listener for ${event}`, err);
        }
      }
    }
  }

  disconnect(): void {
    this.isExplicitlyClosed = true;
    this.hasOpenedOnce = false;
    this.pendingQueue = [];
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.close();
    }
  }
}

export const realtimeClient = new RealtimeClient();
