import { realtimeClient } from './ws-client';

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ],
};

export type MediaErrorCode =
  | 'PERMISSION_DENIED'
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_BUSY'
  | 'UNSUPPORTED'
  | 'UNKNOWN';

export type MediaToggleResult =
  | { ok: true; enabled: boolean }
  | { ok: false; enabled: boolean; errorCode: MediaErrorCode; message?: string };

export interface LocalMediaState {
  isCamOn: boolean;
  isMicOn: boolean;
}

export interface RealtimeSignalTransport {
  send(event: string, payload: any): void;
  on(event: string, callback: (payload: any) => void): () => void;
}

interface PeerSession {
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  remoteStream: MediaStream;
  videoSender: RTCRtpSender | null;
  audioSender: RTCRtpSender | null;
  signalQueue: Promise<void>;
}

function classifyMediaError(err: unknown): { errorCode: MediaErrorCode; message?: string } {
  const name = typeof err === 'object' && err !== null && 'name' in err ? String((err as { name: unknown }).name) : '';
  const message = err instanceof Error ? err.message : undefined;

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return { errorCode: 'PERMISSION_DENIED', message };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return { errorCode: 'DEVICE_NOT_FOUND', message };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return { errorCode: 'DEVICE_BUSY', message };
  }
  return { errorCode: 'UNKNOWN', message };
}

function createEmptyStream(): MediaStream {
  return new MediaStream();
}

export class WebRtcMeshManager {
  private roomId: string;
  private myUserId: string;
  private transport: RealtimeSignalTransport;
  private localStream: MediaStream | null = null;
  private peers = new Map<string, PeerSession>();
  private onRemoteStreamCallbacks = new Set<(peerId: string, stream: MediaStream) => void>();
  private onLocalStreamCallbacks = new Set<(stream: MediaStream) => void>();
  private onLocalMediaStateCallbacks = new Set<(state: LocalMediaState) => void>();
  private onPeerLeftCallbacks = new Set<(peerId: string) => void>();
  private unsubSignal: (() => void) | null = null;
  private destroyed = false;

  constructor(
    roomId: string,
    myUserId: string,
    transport: RealtimeSignalTransport = realtimeClient,
  ) {
    this.roomId = roomId;
    this.myUserId = myUserId;
    this.transport = transport;
    if (typeof MediaStream !== 'undefined') {
      this.localStream = createEmptyStream();
    }
    this.bindSignaling();
  }

  async initLocalStream(enableCam = false, enableMic = false): Promise<MediaStream | null> {
    this.bindSignaling();
    if (!this.localStream && typeof MediaStream !== 'undefined') {
      this.localStream = createEmptyStream();
    }
    if (enableCam) {
      await this.setCameraEnabled(true);
    }
    if (enableMic) {
      await this.setMicrophoneEnabled(true);
    }
    return this.localStream;
  }

  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  isCameraActive(): boolean {
    return Boolean(
      this.localStream?.getVideoTracks().some((track) => track.readyState === 'live' && track.enabled),
    );
  }

  isMicrophoneActive(): boolean {
    return Boolean(
      this.localStream?.getAudioTracks().some((track) => track.readyState === 'live' && track.enabled),
    );
  }

  private emitLocalStream(): void {
    if (!this.localStream) return;
    const snapshot = new MediaStream(this.localStream.getTracks());
    for (const cb of this.onLocalStreamCallbacks) {
      cb(snapshot);
    }
  }

  private emitLocalMediaState(): void {
    const state: LocalMediaState = {
      isCamOn: this.isCameraActive(),
      isMicOn: this.isMicrophoneActive(),
    };
    for (const cb of this.onLocalMediaStateCallbacks) {
      cb(state);
    }
  }

  private ensureLocalStream(): MediaStream {
    if (!this.localStream) {
      this.localStream = createEmptyStream();
    }
    return this.localStream;
  }

  private async requestUserMedia(kind: 'video' | 'audio'): Promise<MediaStream> {
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      const unsupported = new Error('MediaDevices API is unavailable in this browser or context.');
      unsupported.name = 'UnsupportedMediaError';
      throw unsupported;
    }

    const preferredConstraints: MediaStreamConstraints =
      kind === 'video'
        ? {
            video: {
              width: { ideal: 1280 },
              height: { ideal: 720 },
              facingMode: 'user',
            },
            audio: false,
          }
        : {
            video: false,
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
          };

    try {
      return await mediaDevices.getUserMedia(preferredConstraints);
    } catch (err: any) {
      if (err?.name === 'OverconstrainedError') {
        return await mediaDevices.getUserMedia(
          kind === 'video' ? { video: true, audio: false } : { video: false, audio: true },
        );
      }
      throw err;
    }
  }

  private bindTrackEnded(track: MediaStreamTrack, kind: 'video' | 'audio'): void {
    track.onended = () => {
      if (this.destroyed) return;
      if (this.localStream) {
        this.localStream.removeTrack(track);
      }
      void this.replaceTrackOnAllPeers(kind, null);
      this.emitLocalStream();
      this.emitLocalMediaState();
    };
  }

  private async replaceTrackOnAllPeers(kind: 'video' | 'audio', track: MediaStreamTrack | null): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const [peerId, session] of this.peers.entries()) {
      const sender = kind === 'video' ? session.videoSender : session.audioSender;
      if (sender) {
        tasks.push(
          sender.replaceTrack(track).catch((err) => {
            console.warn(`Failed to replace ${kind} track for peer`, peerId, err);
          }),
        );
      } else if (track && this.localStream) {
        const addedSender = session.pc.addTrack(track, this.localStream);
        if (kind === 'video') {
          session.videoSender = addedSender;
        } else {
          session.audioSender = addedSender;
        }
        tasks.push(this.negotiatePeer(peerId));
      }
    }
    await Promise.all(tasks);
  }

  async setCameraEnabled(enabled: boolean): Promise<MediaToggleResult> {
    if (this.destroyed) {
      return { ok: false, enabled: false, errorCode: 'UNKNOWN' };
    }

    if (!enabled) {
      if (this.localStream) {
        for (const track of this.localStream.getVideoTracks()) {
          track.onended = null;
          track.stop();
          this.localStream.removeTrack(track);
        }
      }
      await this.replaceTrackOnAllPeers('video', null);
      this.emitLocalStream();
      this.emitLocalMediaState();
      return { ok: true, enabled: false };
    }

    const stream = this.ensureLocalStream();
    for (const track of stream.getVideoTracks()) {
      if (track.readyState !== 'live') {
        stream.removeTrack(track);
      }
    }

    const existingLive = stream.getVideoTracks().find((track) => track.readyState === 'live');
    if (existingLive) {
      existingLive.enabled = true;
      await this.replaceTrackOnAllPeers('video', existingLive);
      this.emitLocalStream();
      this.emitLocalMediaState();
      return { ok: true, enabled: true };
    }

    try {
      const captured = await this.requestUserMedia('video');
      const videoTrack = captured.getVideoTracks()[0];
      if (!videoTrack) {
        return { ok: false, enabled: false, errorCode: 'DEVICE_NOT_FOUND' };
      }

      if (this.destroyed) {
        videoTrack.stop();
        return { ok: false, enabled: false, errorCode: 'UNKNOWN' };
      }

      this.bindTrackEnded(videoTrack, 'video');
      stream.addTrack(videoTrack);
      await this.replaceTrackOnAllPeers('video', videoTrack);
      this.emitLocalStream();
      this.emitLocalMediaState();
      return { ok: true, enabled: true };
    } catch (err: any) {
      if (err?.name === 'UnsupportedMediaError') {
        return { ok: false, enabled: false, errorCode: 'UNSUPPORTED', message: err.message };
      }
      const classified = classifyMediaError(err);
      return { ok: false, enabled: false, ...classified };
    }
  }

  async setMicrophoneEnabled(enabled: boolean): Promise<MediaToggleResult> {
    if (this.destroyed) {
      return { ok: false, enabled: false, errorCode: 'UNKNOWN' };
    }

    const stream = this.ensureLocalStream();

    if (!enabled) {
      for (const track of stream.getAudioTracks()) {
        track.enabled = false;
      }
      this.emitLocalMediaState();
      return { ok: true, enabled: false };
    }

    for (const track of stream.getAudioTracks()) {
      if (track.readyState !== 'live') {
        stream.removeTrack(track);
      }
    }

    const existingLive = stream.getAudioTracks().find((track) => track.readyState === 'live');
    if (existingLive) {
      existingLive.enabled = true;
      await this.replaceTrackOnAllPeers('audio', existingLive);
      this.emitLocalMediaState();
      return { ok: true, enabled: true };
    }

    try {
      const captured = await this.requestUserMedia('audio');
      const audioTrack = captured.getAudioTracks()[0];
      if (!audioTrack) {
        return { ok: false, enabled: false, errorCode: 'DEVICE_NOT_FOUND' };
      }

      if (this.destroyed) {
        audioTrack.stop();
        return { ok: false, enabled: false, errorCode: 'UNKNOWN' };
      }

      this.bindTrackEnded(audioTrack, 'audio');
      stream.addTrack(audioTrack);
      await this.replaceTrackOnAllPeers('audio', audioTrack);
      this.emitLocalStream();
      this.emitLocalMediaState();
      return { ok: true, enabled: true };
    } catch (err: any) {
      if (err?.name === 'UnsupportedMediaError') {
        return { ok: false, enabled: false, errorCode: 'UNSUPPORTED', message: err.message };
      }
      const classified = classifyMediaError(err);
      return { ok: false, enabled: false, ...classified };
    }
  }

  onLocalStream(callback: (stream: MediaStream) => void): () => void {
    this.onLocalStreamCallbacks.add(callback);
    return () => this.onLocalStreamCallbacks.delete(callback);
  }

  onLocalMediaStateChange(callback: (state: LocalMediaState) => void): () => void {
    this.onLocalMediaStateCallbacks.add(callback);
    return () => this.onLocalMediaStateCallbacks.delete(callback);
  }

  onRemoteStream(callback: (peerId: string, stream: MediaStream) => void): () => void {
    this.onRemoteStreamCallbacks.add(callback);
    return () => this.onRemoteStreamCallbacks.delete(callback);
  }

  onPeerLeft(callback: (peerId: string) => void): () => void {
    this.onPeerLeftCallbacks.add(callback);
    return () => this.onPeerLeftCallbacks.delete(callback);
  }

  /**
   * Gọi khi có một peer mới tham gia phòng (hoặc từ danh sách peers có sẵn)
   */
  async initiatePeerConnection(targetUserId: string): Promise<void> {
    if (this.destroyed || this.peers.has(targetUserId) || targetUserId === this.myUserId) {
      return;
    }

    const session = this.createPeerSession(targetUserId);
    this.peers.set(targetUserId, session);

    const hasLocalTracks = Boolean(
      this.localStream && this.localStream.getTracks().some((t) => t.readyState === 'live'),
    );
    // Only negotiate upfront when we actually have live local tracks to send;
    // empty 0-m-line offers negotiate no media and can trigger pointless glare on late joins.
    if (hasLocalTracks) {
      await this.negotiatePeer(targetUserId);
    }
  }

  private createPeerSession(targetUserId: string): PeerSession {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const session: PeerSession = {
      pc,
      polite: this.myUserId < targetUserId,
      makingOffer: false,
      ignoreOffer: false,
      pendingCandidates: [],
      remoteStream: createEmptyStream(),
      videoSender: null,
      audioSender: null,
      signalQueue: Promise.resolve(),
    };

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        if (track.readyState !== 'live') continue;
        const sender = pc.addTrack(track, this.localStream);
        if (track.kind === 'video') {
          session.videoSender = sender;
        } else if (track.kind === 'audio') {
          session.audioSender = sender;
        }
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(targetUserId, {
          type: 'candidate',
          candidate: event.candidate,
        });
      }
    };

    pc.ontrack = (event) => {
      const incomingTracks =
        event.streams && event.streams[0]
          ? event.streams[0].getTracks()
          : event.track
            ? [event.track]
            : [];

      for (const incoming of incomingTracks) {
        for (const existing of session.remoteStream.getTracks()) {
          if (existing.id === incoming.id) continue;
          if (existing.kind === incoming.kind && existing.readyState === 'ended') {
            session.remoteStream.removeTrack(existing);
          }
        }
        if (!session.remoteStream.getTracks().some((t) => t.id === incoming.id)) {
          session.remoteStream.addTrack(incoming);
        }
      }

      const snapshot = new MediaStream(session.remoteStream.getTracks());
      for (const cb of this.onRemoteStreamCallbacks) {
        cb(targetUserId, snapshot);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        try {
          pc.restartIce?.();
        } catch {
          // Best-effort ICE restart; room:peer_left handles explicit disconnects
        }
      }
    };

    return session;
  }

  private async negotiatePeer(targetUserId: string): Promise<void> {
    const session = this.peers.get(targetUserId);
    if (!session || this.destroyed) return;
    if (session.makingOffer) return;

    try {
      session.makingOffer = true;
      const offer = await session.pc.createOffer();
      if (session.pc.signalingState !== 'stable') {
        return;
      }
      await session.pc.setLocalDescription(offer);
      const sdp = session.pc.localDescription?.sdp ?? offer.sdp;
      this.sendSignal(targetUserId, { type: 'offer', sdp });
    } catch (err) {
      console.error('Failed to negotiate offer for peer', targetUserId, err);
    } finally {
      session.makingOffer = false;
    }
  }

  private async flushPendingCandidates(session: PeerSession): Promise<void> {
    if (!session.pc.remoteDescription || session.pendingCandidates.length === 0) return;
    const queued = session.pendingCandidates.splice(0, session.pendingCandidates.length);
    for (const candidate of queued) {
      try {
        await session.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        if (!session.ignoreOffer) {
          console.warn('Failed to add buffered ICE candidate', err);
        }
      }
    }
  }

  private bindSignaling(): void {
    if (this.unsubSignal) return;

    this.unsubSignal = this.transport.on(
      'webrtc:signal',
      (payload: { senderUserId: string; signal: any }) => {
        if (this.destroyed) return;
        const { senderUserId, signal } = payload || {};
        if (!senderUserId || !signal || senderUserId === this.myUserId) return;

        let session = this.peers.get(senderUserId);
        if (!session) {
          session = this.createPeerSession(senderUserId);
          this.peers.set(senderUserId, session);
        }

        const currentSession = session;
        currentSession.signalQueue = currentSession.signalQueue
          .then(() => this.handleIncomingSignal(senderUserId, currentSession, signal))
          .catch((err) => {
            console.error('Error handling WebRTC signal from', senderUserId, err);
          });
      },
    );
  }

  private async handleIncomingSignal(senderUserId: string, session: PeerSession, signal: any): Promise<void> {
    if (this.destroyed || this.peers.get(senderUserId) !== session) return;
    const { pc } = session;

    if (signal.type === 'offer') {
      const offerCollision = session.makingOffer || pc.signalingState !== 'stable';
      session.ignoreOffer = !session.polite && offerCollision;
      if (session.ignoreOffer) {
        return;
      }

      const hadLocalOffer = offerCollision && pc.signalingState === 'have-local-offer';
      if (hadLocalOffer) {
        try {
          await pc.setLocalDescription({ type: 'rollback' });
        } catch {
          // Modern browsers support implicit rollback inside setRemoteDescription
        }
      }

      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'offer', sdp: signal.sdp }));
      await this.flushPendingCandidates(session);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const sdp = pc.localDescription?.sdp ?? answer.sdp;
      this.sendSignal(senderUserId, { type: 'answer', sdp });

      // If we rolled back our own local offer that carried active tracks,
      // follow up with a fresh offer now that signalingState is stable.
      const hasLiveLocalTracks = Boolean(
        this.localStream && this.localStream.getTracks().some((t) => t.readyState === 'live'),
      );
      if (hadLocalOffer && hasLiveLocalTracks) {
        void this.negotiatePeer(senderUserId);
      }
      return;
    }

    if (signal.type === 'answer') {
      if (pc.signalingState !== 'have-local-offer') {
        return;
      }
      await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: signal.sdp }));
      await this.flushPendingCandidates(session);
      return;
    }

    if (signal.type === 'candidate' && signal.candidate) {
      if (session.ignoreOffer) return;
      if (!pc.remoteDescription) {
        session.pendingCandidates.push(signal.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
      } catch (err) {
        if (!session.ignoreOffer) {
          throw err;
        }
      }
    }
  }

  private sendSignal(targetUserId: string, signal: any): void {
    this.transport.send('webrtc:signal', {
      roomId: this.roomId,
      targetUserId,
      signal,
    });
  }

  closePeer(peerId: string): void {
    const session = this.peers.get(peerId);
    if (session) {
      session.pc.close();
      this.peers.delete(peerId);
    }
    for (const cb of this.onPeerLeftCallbacks) {
      cb(peerId);
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.unsubSignal) {
      this.unsubSignal();
      this.unsubSignal = null;
    }

    for (const session of this.peers.values()) {
      session.pc.close();
    }
    this.peers.clear();

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.onended = null;
        track.stop();
      }
      this.localStream = null;
    }
  }
}
