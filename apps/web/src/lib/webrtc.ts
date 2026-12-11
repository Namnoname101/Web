import { realtimeClient } from './ws-client';

export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export type MediaErrorCode =
  | 'PERMISSION_DENIED'
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_BUSY'
  | 'UNSUPPORTED'
  | 'UNKNOWN';

export type MediaToggleResult =
  | { ok: true; enabled: boolean }
  | { ok: false; enabled: boolean; errorCode: MediaErrorCode; message?: string };

export type PeerConnectionStatus = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed';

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
  needsNegotiation: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  remoteStream: MediaStream;
  videoSender: RTCRtpSender | null;
  audioSender: RTCRtpSender | null;
  signalQueue: Promise<void>;
  lastStatus: PeerConnectionStatus;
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

function mapConnectionState(pc: RTCPeerConnection): PeerConnectionStatus {
  const state: string = pc.connectionState || pc.iceConnectionState;
  if (state === 'connected' || state === 'completed') return 'connected';
  if (state === 'failed') return 'failed';
  if (state === 'disconnected') return 'disconnected';
  if (state === 'connecting' || state === 'checking') return 'connecting';
  return 'new';
}

export class WebRtcMeshManager {
  private roomId: string;
  private myUserId: string;
  private transport: RealtimeSignalTransport;
  private iceServers: RTCIceServer[];
  private localStream: MediaStream | null = null;
  private peers = new Map<string, PeerSession>();
  private onRemoteStreamCallbacks = new Set<(peerId: string, stream: MediaStream) => void>();
  private onLocalStreamCallbacks = new Set<(stream: MediaStream) => void>();
  private onLocalMediaStateCallbacks = new Set<(state: LocalMediaState) => void>();
  private onPeerConnectionStateCallbacks = new Set<(peerId: string, state: PeerConnectionStatus) => void>();
  private onPeerLeftCallbacks = new Set<(peerId: string) => void>();
  private unsubSignal: (() => void) | null = null;
  private destroyed = false;

  constructor(
    roomId: string,
    myUserId: string,
    transport: RealtimeSignalTransport = realtimeClient,
    iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS,
  ) {
    this.roomId = roomId;
    this.myUserId = myUserId;
    this.transport = transport;
    this.iceServers = iceServers.length > 0 ? [...iceServers] : [...DEFAULT_ICE_SERVERS];
    if (typeof MediaStream !== 'undefined') {
      this.localStream = createEmptyStream();
    }
    this.bindSignaling();
  }

  setIceServers(iceServers: RTCIceServer[]): void {
    if (Array.isArray(iceServers) && iceServers.length > 0) {
      this.iceServers = [...iceServers];
    }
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

  getRemoteStream(peerId: string): MediaStream | null {
    const session = this.peers.get(peerId);
    if (!session || session.remoteStream.getTracks().length === 0) return null;
    return new MediaStream(session.remoteStream.getTracks());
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

  private emitPeerConnectionState(peerId: string, session: PeerSession): void {
    const status = mapConnectionState(session.pc);
    if (status === session.lastStatus) return;
    session.lastStatus = status;
    for (const cb of this.onPeerConnectionStateCallbacks) {
      cb(peerId, status);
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

  onPeerConnectionState(callback: (peerId: string, state: PeerConnectionStatus) => void): () => void {
    this.onPeerConnectionStateCallbacks.add(callback);
    return () => this.onPeerConnectionStateCallbacks.delete(callback);
  }

  onPeerLeft(callback: (peerId: string) => void): () => void {
    this.onPeerLeftCallbacks.add(callback);
    return () => this.onPeerLeftCallbacks.delete(callback);
  }

  /**
   * Gọi khi nhận danh sách peer đang có sẵn trong phòng (room:peers).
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

  /**
   * Tạo lại RTCPeerConnection mới khi peer kia refresh/rejoin phòng mà không xóa card của peer đó.
   */
  async resetPeerConnection(targetUserId: string, forceOffer = false): Promise<void> {
    if (this.destroyed || targetUserId === this.myUserId) return;

    const existing = this.peers.get(targetUserId);
    if (existing) {
      existing.pc.onicecandidate = null;
      existing.pc.ontrack = null;
      existing.pc.onconnectionstatechange = null;
      existing.pc.oniceconnectionstatechange = null;
      existing.pc.close();
      this.peers.delete(targetUserId);
    }

    const session = this.createPeerSession(targetUserId);
    this.peers.set(targetUserId, session);

    const hasLocalTracks = Boolean(
      this.localStream && this.localStream.getTracks().some((t) => t.readyState === 'live'),
    );
    if (hasLocalTracks || forceOffer) {
      await this.negotiatePeer(targetUserId, forceOffer);
    }
  }

  async reconnectPeer(targetUserId: string): Promise<void> {
    await this.resetPeerConnection(targetUserId, true);
  }

  private createPeerSession(targetUserId: string): PeerSession {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 4,
    });
    const session: PeerSession = {
      pc,
      polite: this.myUserId < targetUserId,
      makingOffer: false,
      ignoreOffer: false,
      needsNegotiation: false,
      pendingCandidates: [],
      remoteStream: createEmptyStream(),
      videoSender: null,
      audioSender: null,
      signalQueue: Promise.resolve(),
      lastStatus: 'new',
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
      if (!event.candidate || !event.candidate.candidate) return;
      const serialized =
        typeof (event.candidate as any).toJSON === 'function'
          ? (event.candidate as any).toJSON()
          : event.candidate;
      this.sendSignal(targetUserId, {
        type: 'candidate',
        candidate: serialized,
      });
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

    const handleStateChange = () => {
      if (this.destroyed || this.peers.get(targetUserId) !== session) return;
      this.emitPeerConnectionState(targetUserId, session);
      if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
        try {
          pc.restartIce?.();
        } catch {
          // Best-effort ICE restart
        }
      }
    };

    pc.onconnectionstatechange = handleStateChange;
    pc.oniceconnectionstatechange = handleStateChange;

    return session;
  }

  private async negotiatePeer(targetUserId: string, offerReceiveFallback = false): Promise<void> {
    const session = this.peers.get(targetUserId);
    if (!session || this.destroyed) return;

    if (session.makingOffer || session.pc.signalingState !== 'stable') {
      session.needsNegotiation = true;
      return;
    }

    try {
      session.makingOffer = true;
      session.needsNegotiation = false;
      const offer = offerReceiveFallback
        ? await session.pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true })
        : await session.pc.createOffer();
      if (this.destroyed || this.peers.get(targetUserId) !== session) return;
      if (session.pc.signalingState !== 'stable') {
        session.needsNegotiation = true;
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

      // Follow up with a fresh offer if we rolled back an offer with live tracks or had queued changes
      const hasLiveLocalTracks = Boolean(
        this.localStream && this.localStream.getTracks().some((t) => t.readyState === 'live'),
      );
      if (session.needsNegotiation || (hadLocalOffer && hasLiveLocalTracks)) {
        session.needsNegotiation = false;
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

      // Flush any track additions that arrived while the previous offer was in flight
      if (session.needsNegotiation) {
        session.needsNegotiation = false;
        void this.negotiatePeer(senderUserId);
      }
      return;
    }

    if (signal.type === 'candidate' && signal.candidate) {
      if (session.ignoreOffer) return;
      if (!signal.candidate.candidate) return;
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
