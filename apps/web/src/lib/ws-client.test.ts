import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeClient } from './ws-client';

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

describe('RealtimeClient', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('queues messages sent while connecting and flushes them in order when socket opens', () => {
    const client = new RealtimeClient('ws://localhost:3000/ws');
    client.connect();

    expect(FakeWebSocket.instances).toHaveLength(1);
    const socket = FakeWebSocket.instances[0];
    expect(socket.readyState).toBe(FakeWebSocket.CONNECTING);

    client.send('room:join', { roomId: 'room-1', currentTask: 'Ôn bài' });
    client.send('media:toggle', { roomId: 'room-1', isCamOn: true });
    expect(socket.sent).toHaveLength(0);

    socket.open();

    expect(socket.sent).toEqual([
      JSON.stringify({ event: 'room:join', payload: { roomId: 'room-1', currentTask: 'Ôn bài' } }),
      JSON.stringify({ event: 'media:toggle', payload: { roomId: 'room-1', isCamOn: true } }),
    ]);
  });

  it('clears queued messages on disconnect so stale payloads are not sent later', () => {
    const client = new RealtimeClient('ws://localhost:3000/ws');
    client.send('room:join', { roomId: 'room-1' });
    client.disconnect();

    client.connect();
    const secondSocket = FakeWebSocket.instances[1];
    secondSocket.open();

    expect(secondSocket.sent).toHaveLength(0);
  });
});
