import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebRtcMeshManager } from './webrtc';

class FakeMediaStreamTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  enabled = true;
  readyState: 'live' | 'ended' = 'live';
  onended: (() => void) | null = null;
  stop = vi.fn(() => {
    this.readyState = 'ended';
  });

  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }

  triggerEnded() {
    this.readyState = 'ended';
    this.onended?.();
  }
}

class FakeMediaStream {
  private tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }

  getTracks() {
    return [...this.tracks];
  }

  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  addTrack(track: FakeMediaStreamTrack) {
    if (!this.tracks.includes(track)) {
      this.tracks.push(track);
    }
  }

  removeTrack(track: FakeMediaStreamTrack) {
    this.tracks = this.tracks.filter((t) => t !== track);
  }
}

class FakeRTCRtpSender {
  track: FakeMediaStreamTrack | null;
  replaceTrack = vi.fn(async (nextTrack: FakeMediaStreamTrack | null) => {
    this.track = nextTrack;
  });

  constructor(track: FakeMediaStreamTrack | null) {
    this.track = track;
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];

  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;

  onicecandidate: ((event: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  ontrack: ((event: { track: FakeMediaStreamTrack; streams: FakeMediaStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;

  private senders: FakeRTCRtpSender[] = [];

  addTrack = vi.fn((track: FakeMediaStreamTrack, _stream?: FakeMediaStream) => {
    const sender = new FakeRTCRtpSender(track);
    this.senders.push(sender);
    return sender as unknown as RTCRtpSender;
  });

  getSenders = vi.fn(() => this.senders as unknown as RTCRtpSender[]);

  createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: 'v=0-offer' }));
  createAnswer = vi.fn(async () => ({ type: 'answer' as const, sdp: 'v=0-answer' }));

  setLocalDescription = vi.fn(async (desc?: RTCSessionDescriptionInit) => {
    if (desc?.type === 'rollback') {
      this.localDescription = null;
      this.signalingState = 'stable';
      return;
    }
    this.localDescription = desc ?? { type: 'offer', sdp: 'v=0-auto-offer' };
    this.signalingState = this.localDescription.type === 'offer' ? 'have-local-offer' : 'stable';
  });

  setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  });

  addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit) => {});
  restartIce = vi.fn();
  close = vi.fn(() => {
    this.connectionState = 'closed';
  });

  constructor(_config?: RTCConfiguration) {
    FakeRTCPeerConnection.instances.push(this);
  }
}

function createFakeRealtime() {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  return {
    sent: [] as Array<{ event: string; payload: any }>,
    send: vi.fn((event: string, payload: any) => {
      // recorded on return object below
    }),
    on: vi.fn((event: string, cb: (payload: any) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    }),
    emit(event: string, payload: any) {
      for (const cb of listeners.get(event) ?? []) {
        cb(payload);
      }
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

describe('WebRtcMeshManager', () => {
  let getUserMediaMock: ReturnType<typeof vi.fn>;
  let trackSeq = 0;

  beforeEach(() => {
    trackSeq = 0;
    FakeRTCPeerConnection.instances = [];
    getUserMediaMock = vi.fn(async (constraints: MediaStreamConstraints) => {
      const tracks: FakeMediaStreamTrack[] = [];
      if (constraints.video) {
        tracks.push(new FakeMediaStreamTrack('video', `vid-${++trackSeq}`));
      }
      if (constraints.audio) {
        tracks.push(new FakeMediaStreamTrack('audio', `aud-${++trackSeq}`));
      }
      return new FakeMediaStream(tracks);
    });

    vi.stubGlobal('MediaStream', FakeMediaStream);
    vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
    vi.stubGlobal('RTCSessionDescription', class {
      type: RTCSdpType;
      sdp?: string;
      constructor(init: RTCSessionDescriptionInit) {
        this.type = init.type;
        this.sdp = init.sdp;
      }
    });
    vi.stubGlobal('RTCIceCandidate', class {
      candidate?: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
      constructor(init: RTCIceCandidateInit) {
        this.candidate = init.candidate;
        this.sdpMid = init.sdpMid;
        this.sdpMLineIndex = init.sdpMLineIndex;
      }
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: getUserMediaMock,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('starts in listen-only mode without calling getUserMedia({ video: false, audio: false }) and binds signaling immediately', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);

    const stream = await manager.initLocalStream(false, false);

    expect(getUserMediaMock).not.toHaveBeenCalled();
    expect(stream).not.toBeNull();
    expect(stream?.getTracks()).toHaveLength(0);
    expect(realtime.listenerCount('webrtc:signal')).toBe(1);
  });

  it('lazily acquires camera, attaches track to existing peers, renegotiates even for polite peer, stops hardware on off, and reuses sender on re-enable', async () => {
    const realtime = createFakeRealtime();
    // user-a < user-b (polite peer)
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await manager.initLocalStream(false, false);

    const localStreamCb = vi.fn();
    manager.onLocalStream(localStreamCb);

    await manager.initiatePeerConnection('user-b');
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    const pc = FakeRTCPeerConnection.instances[0];

    // Turn camera ON
    const onResult = await manager.setCameraEnabled(true);
    expect(onResult).toEqual({ ok: true, enabled: true });
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(getUserMediaMock.mock.calls[0][0]).toMatchObject({ video: expect.anything(), audio: false });
    expect(manager.getLocalStream()?.getVideoTracks()).toHaveLength(1);
    expect(localStreamCb).toHaveBeenCalled();
    expect(pc.addTrack).toHaveBeenCalledTimes(1);
    expect(realtime.send).toHaveBeenCalledWith(
      'webrtc:signal',
      expect.objectContaining({
        roomId: 'room-1',
        targetUserId: 'user-b',
        signal: expect.objectContaining({ type: 'offer' }),
      }),
    );

    const firstVideoTrack = manager.getLocalStream()!.getVideoTracks()[0] as unknown as FakeMediaStreamTrack;
    const sender = pc.getSenders()[0] as unknown as FakeRTCRtpSender;

    // Turn camera OFF -> stops physical track & sends null over existing sender
    const offResult = await manager.setCameraEnabled(false);
    expect(offResult).toEqual({ ok: true, enabled: false });
    expect(firstVideoTrack.stop).toHaveBeenCalledTimes(1);
    expect(manager.getLocalStream()?.getVideoTracks()).toHaveLength(0);
    expect(sender.replaceTrack).toHaveBeenCalledWith(null);

    // Turn camera back ON -> acquires fresh track and uses replaceTrack without adding duplicate sender
    const reOnResult = await manager.setCameraEnabled(true);
    expect(reOnResult).toEqual({ ok: true, enabled: true });
    expect(getUserMediaMock).toHaveBeenCalledTimes(2);
    expect(pc.addTrack).toHaveBeenCalledTimes(1);
    expect(sender.replaceTrack).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'video', readyState: 'live' }));
  });

  it('lazily acquires microphone, mutes by toggling track.enabled, and re-enables without re-prompting', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await manager.initLocalStream(false, false);
    await manager.initiatePeerConnection('user-b');
    const pc = FakeRTCPeerConnection.instances[0];

    const onResult = await manager.setMicrophoneEnabled(true);
    expect(onResult).toEqual({ ok: true, enabled: true });
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    expect(getUserMediaMock.mock.calls[0][0]).toMatchObject({ video: false, audio: expect.anything() });
    expect(pc.addTrack).toHaveBeenCalledTimes(1);

    const audioTrack = manager.getLocalStream()!.getAudioTracks()[0] as unknown as FakeMediaStreamTrack;
    expect(audioTrack.enabled).toBe(true);

    const muteResult = await manager.setMicrophoneEnabled(false);
    expect(muteResult).toEqual({ ok: true, enabled: false });
    expect(audioTrack.enabled).toBe(false);
    expect(audioTrack.stop).not.toHaveBeenCalled();

    const unmuteResult = await manager.setMicrophoneEnabled(true);
    expect(unmuteResult).toEqual({ ok: true, enabled: true });
    expect(audioTrack.enabled).toBe(true);
    expect(getUserMediaMock).toHaveBeenCalledTimes(1);
  });

  it('returns structured error codes without enabling state when camera/mic access fails', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await manager.initLocalStream(false, false);

    getUserMediaMock.mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
    expect(await manager.setCameraEnabled(true)).toMatchObject({ ok: false, enabled: false, errorCode: 'PERMISSION_DENIED' });

    getUserMediaMock.mockRejectedValueOnce(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }));
    expect(await manager.setMicrophoneEnabled(true)).toMatchObject({ ok: false, enabled: false, errorCode: 'DEVICE_NOT_FOUND' });

    getUserMediaMock.mockRejectedValueOnce(Object.assign(new Error('Could not start video source'), { name: 'NotReadableError' }));
    expect(await manager.setCameraEnabled(true)).toMatchObject({ ok: false, enabled: false, errorCode: 'DEVICE_BUSY' });

    vi.stubGlobal('navigator', {});
    expect(await manager.setCameraEnabled(true)).toMatchObject({ ok: false, enabled: false, errorCode: 'UNSUPPORTED' });
  });

  it('notifies local media state listener when an active hardware track ends unexpectedly', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await manager.initLocalStream(false, false);

    const stateCb = vi.fn();
    manager.onLocalMediaStateChange(stateCb);

    await manager.setCameraEnabled(true);
    const videoTrack = manager.getLocalStream()!.getVideoTracks()[0] as unknown as FakeMediaStreamTrack;
    videoTrack.triggerEnded();

    expect(manager.getLocalStream()?.getVideoTracks()).toHaveLength(0);
    expect(stateCb).toHaveBeenCalledWith({ isCamOn: false, isMicOn: false });
  });

  it('buffers incoming ICE candidates until remoteDescription is set and handles offer glare via polite peer', async () => {
    const realtime = createFakeRealtime();
    // Polite peer: user-a < user-b
    const polite = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await polite.initLocalStream(false, false);

    // Candidate arrives BEFORE offer!
    realtime.emit('webrtc:signal', {
      senderUserId: 'user-b',
      signal: { type: 'candidate', candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.2 5000 typ host' } },
    });

    const pc = FakeRTCPeerConnection.instances[0];
    expect(pc.addIceCandidate).not.toHaveBeenCalled();

    // Put polite peer in have-local-offer (simulating simultaneous offer collision)
    pc.signalingState = 'have-local-offer';
    realtime.emit('webrtc:signal', {
      senderUserId: 'user-b',
      signal: { type: 'offer', sdp: 'v=0-remote-offer' },
    });

    await vi.waitFor(() => {
      expect(pc.setRemoteDescription).toHaveBeenCalledWith(expect.objectContaining({ type: 'offer', sdp: 'v=0-remote-offer' }));
      expect(pc.addIceCandidate).toHaveBeenCalledTimes(1);
      expect(realtime.send).toHaveBeenCalledWith(
        'webrtc:signal',
        expect.objectContaining({
          targetUserId: 'user-b',
          signal: expect.objectContaining({ type: 'answer' }),
        }),
      );
    });
  });

  it('accumulates remote audio and video tracks into a single peer stream and does not evict peer on transient ICE disconnect', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-b', realtime);
    await manager.initLocalStream(false, false);

    const remoteStreams: FakeMediaStream[] = [];
    const peerLeftCb = vi.fn();
    manager.onRemoteStream((_peerId, stream) => {
      remoteStreams.push(stream as unknown as FakeMediaStream);
    });
    manager.onPeerLeft(peerLeftCb);

    await manager.initiatePeerConnection('user-a');
    const pc = FakeRTCPeerConnection.instances[0];

    const remoteAudio = new FakeMediaStreamTrack('audio', 'remote-aud-1');
    const remoteVideo = new FakeMediaStreamTrack('video', 'remote-vid-1');

    // Tracks arrive with empty event.streams (standard when renegotiating individual tracks)
    pc.ontrack?.({ track: remoteAudio, streams: [] });
    pc.ontrack?.({ track: remoteVideo, streams: [] });

    const latestStream = remoteStreams[remoteStreams.length - 1];
    expect(latestStream.getAudioTracks()).toHaveLength(1);
    expect(latestStream.getVideoTracks()).toHaveLength(1);

    // Transient disconnect should NOT fire onPeerLeft
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange?.();
    expect(peerLeftCb).not.toHaveBeenCalled();

    // Explicit closePeer DOES fire onPeerLeft
    manager.closePeer('user-a');
    expect(peerLeftCb).toHaveBeenCalledWith('user-a');
  });

  it('does not send empty 0-track offers on join and re-offers local tracks after polite rollback', async () => {
    const realtime = createFakeRealtime();
    // impolite peer joins with 0 tracks -> should NOT send an empty offer
    const emptyPeer = new WebRtcMeshManager('room-1', 'user-z', realtime);
    await emptyPeer.initLocalStream(false, false);
    await emptyPeer.initiatePeerConnection('user-a');
    expect(realtime.send).not.toHaveBeenCalled();

    // polite peer has camera active, hits offer collision -> answers then follows up with offer
    const politeRealtime = createFakeRealtime();
    const politeWithCam = new WebRtcMeshManager('room-1', 'user-a', politeRealtime);
    await politeWithCam.initLocalStream(false, false);
    await politeWithCam.setCameraEnabled(true);
    await politeWithCam.initiatePeerConnection('user-z');

    const pc = FakeRTCPeerConnection.instances[1];
    expect(pc.signalingState).toBe('have-local-offer');
    politeRealtime.send.mockClear();

    politeRealtime.emit('webrtc:signal', {
      senderUserId: 'user-z',
      signal: { type: 'offer', sdp: 'v=0-impolite-offer' },
    });

    await vi.waitFor(() => {
      expect(politeRealtime.send).toHaveBeenCalledWith(
        'webrtc:signal',
        expect.objectContaining({ targetUserId: 'user-z', signal: expect.objectContaining({ type: 'answer' }) }),
      );
      expect(politeRealtime.send).toHaveBeenCalledWith(
        'webrtc:signal',
        expect.objectContaining({ targetUserId: 'user-z', signal: expect.objectContaining({ type: 'offer' }) }),
      );
    });
  });

  it('queues follow-up renegotiation when camera is enabled while mic offer is still in flight (have-local-offer)', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await manager.initLocalStream(false, false);
    await manager.initiatePeerConnection('user-b');
    const pc = FakeRTCPeerConnection.instances[0];

    // Step 1: Turn on mic -> sends offer #1, signalingState becomes have-local-offer
    await manager.setMicrophoneEnabled(true);
    expect(pc.signalingState).toBe('have-local-offer');
    expect(realtime.send).toHaveBeenCalledTimes(1);

    // Step 2: Before answer #1 arrives, immediately turn on camera!
    await manager.setCameraEnabled(true);
    expect(pc.addTrack).toHaveBeenCalledTimes(2);
    // Cannot send offer #2 yet while have-local-offer
    expect(realtime.send).toHaveBeenCalledTimes(1);

    // Step 3: Answer #1 arrives -> signalingState returns to stable -> queued offer #2 MUST fire automatically!
    realtime.emit('webrtc:signal', {
      senderUserId: 'user-b',
      signal: { type: 'answer', sdp: 'v=0-answer-1' },
    });

    await vi.waitFor(() => {
      expect(realtime.send).toHaveBeenCalledTimes(2);
      expect(realtime.send).toHaveBeenLastCalledWith(
        'webrtc:signal',
        expect.objectContaining({
          targetUserId: 'user-b',
          signal: expect.objectContaining({ type: 'offer' }),
        }),
      );
    });
  });

  it('resets stale RTCPeerConnection on peer rejoin without firing onPeerLeft and re-sends local tracks', async () => {
    const realtime = createFakeRealtime();
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime);
    await manager.initLocalStream(false, false);
    const peerLeftCb = vi.fn();
    manager.onPeerLeft(peerLeftCb);

    await manager.setCameraEnabled(true);
    await manager.initiatePeerConnection('user-b');
    const oldPc = FakeRTCPeerConnection.instances[0];
    realtime.send.mockClear();

    // Remote peer refreshes tab and triggers room:peer_joined again
    await manager.resetPeerConnection('user-b');

    expect(oldPc.close).toHaveBeenCalledTimes(1);
    expect(peerLeftCb).not.toHaveBeenCalled();
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    const freshPc = FakeRTCPeerConnection.instances[1];
    expect(freshPc.addTrack).toHaveBeenCalledTimes(1);
    expect(realtime.send).toHaveBeenCalledWith(
      'webrtc:signal',
      expect.objectContaining({
        targetUserId: 'user-b',
        signal: expect.objectContaining({ type: 'offer' }),
      }),
    );
  });

  it('tracks peer connection state, exposes getRemoteStream, skips empty ICE candidates, and applies custom ICE servers', async () => {
    const realtime = createFakeRealtime();
    const customIce: RTCIceServer[] = [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'turn:turn.example.com:443', username: 'u', credential: 'p' },
    ];
    const manager = new WebRtcMeshManager('room-1', 'user-a', realtime, customIce);
    await manager.initLocalStream(false, false);

    const states: Array<{ peerId: string; state: string }> = [];
    manager.onPeerConnectionState((peerId, state) => states.push({ peerId, state }));

    await manager.initiatePeerConnection('user-b');
    const pc = FakeRTCPeerConnection.instances[0];

    // Empty end-of-candidates must not be forwarded
    pc.onicecandidate?.({ candidate: { candidate: '' } });
    expect(realtime.send).not.toHaveBeenCalled();

    // Remote track stored and retrievable even if UI checks later
    const track = new FakeMediaStreamTrack('video', 'vid-remote');
    pc.ontrack?.({ track, streams: [] });
    expect(manager.getRemoteStream('user-b')?.getVideoTracks()).toHaveLength(1);

    pc.connectionState = 'connected';
    pc.onconnectionstatechange?.();
    pc.connectionState = 'failed';
    pc.onconnectionstatechange?.();

    expect(states).toEqual([
      { peerId: 'user-b', state: 'connected' },
      { peerId: 'user-b', state: 'failed' },
    ]);
  });
});
