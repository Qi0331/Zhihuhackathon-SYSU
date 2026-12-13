import { MossClient, nodeSocket, type ClientOptions, type SocketFactory } from './client.js';
import type { Fields } from './protocol.js';
import type { PlaybackReceipt } from './playback.js';

type Env = Record<string, string | undefined>;
type Phase = 'idle' | 'connecting' | 'active' | 'disconnected' | 'closing';
type Start = { delegation?: 'none' | 'client'; configuration?: Fields };
type Snapshot = { env: Env; options: Start; sessionId?: string };
export type LifecycleOptions = Pick<ClientOptions, 'reportMode' | 'timeoutMs' | 'maxBufferedBytes' | 'tools' | 'toolRuntime' | 'onToolError'> & {
  onEvent?: (event: Parameters<NonNullable<ClientOptions['onEvent']>>[0], epoch: number) => void;
  onAudio?: (context: Parameters<NonNullable<ClientOptions['onAudio']>>[0], pcm: Uint8Array, epoch: number) => void;
  // Owner must stop capture and flush playback synchronously; no DSH cancellation here.
  onDisconnect: () => void;
  onSubmission?: ClientOptions['onSubmission'];
  closeTimeoutMs?: number;
  // Undefined disables automatic reconnect. One attempt after a ready transport loss.
  autoReconnectDelayMs?: number;
};

export class VoiceSessionManager {
  private phase: Phase = 'idle';
  private client?: MossClient;
  private snapshot?: Snapshot;
  private generation = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private mic = false;
  private readonly closeTimeout: number;
  private cleanupFailed = false;
  private autoUsed = false;
  constructor(private readonly options: LifecycleOptions, private readonly factory: SocketFactory = nodeSocket) {
    this.closeTimeout = options.closeTimeoutMs ?? 5000;
    const delay = options.autoReconnectDelayMs;
    if (!Number.isFinite(this.closeTimeout) || this.closeTimeout <= 0 ||
        (delay !== undefined && (!Number.isFinite(delay) || delay < 0))) throw new Error('Invalid lifecycle timeout');
  }
  get state(): Phase { return this.phase; }
  get sessionId() { return this.snapshot?.sessionId; }
  get epoch() { return this.phase === 'active' ? this.generation : undefined; }
  private clearRetry() { clearTimeout(this.retry); this.retry = undefined; }
  private ensureAvailable() {
    if (this.cleanupFailed) throw new Error('Playback cleanup failed; replace manager after recovery');
    if (this.phase !== 'idle' && this.phase !== 'disconnected') throw new Error('Voice session busy');
  }
  async start(env: Env, options: Start = {}): Promise<void> {
    this.ensureAvailable();
    this.mic = false;
    this.autoUsed = false;
    const snapshot = { env: { ...env }, options: structuredClone(options) };
    await this.open(snapshot, false);
  }
  async resume(): Promise<void> {
    this.ensureAvailable();
    if (!this.snapshot?.sessionId) throw new Error('No resumable voice session');
    this.autoUsed = false;
    await this.open(this.snapshot, true);
  }
  private cleanup(): void {
    try { this.options.onDisconnect(); } catch { this.cleanupFailed = true; }
  }
  private async open(snapshot: Snapshot, resume: boolean): Promise<void> {
    this.clearRetry();
    const generation = ++this.generation;
    this.phase = 'connecting';
    this.snapshot = snapshot;
    try {
      await this.client?.waitForTransportClosed(this.closeTimeout);
      if (generation !== this.generation) throw new Error('Voice connection superseded');
      const current = () => generation === this.generation;
      const client = new MossClient({
        attach: { delegation: snapshot.options.delegation, sessionId: resume ? snapshot.sessionId : undefined },
        configuration: snapshot.options.configuration,
        reportMode: this.options.reportMode,
        onSubmission: this.options.onSubmission,
        tools: this.options.tools,
        toolRuntime: this.options.toolRuntime,
        onToolError: this.options.onToolError,
        timeoutMs: this.options.timeoutMs,
        maxBufferedBytes: this.options.maxBufferedBytes,
        onEvent: event => { if (current()) this.options.onEvent?.(event, generation); },
        onAudio: (context, pcm) => { if (current()) this.options.onAudio?.(context, pcm, generation); },
        onEnd: reason => {
          if (!current()) return;
          const wasActive = this.phase === 'active';
          this.phase = 'disconnected';
          this.cleanup();
          const delay = this.options.autoReconnectDelayMs;
          if (wasActive && !this.autoUsed && !this.cleanupFailed && snapshot.sessionId && delay !== undefined &&
              (reason === 'MOSS transport error' || /^MOSS transport closed \((1006|1011|1012|1013)\)$/.test(reason))) {
            this.retry = setTimeout(() => {
              if (current() && this.phase === 'disconnected') {
                this.autoUsed = true;
                void this.open(snapshot, true).catch(() => { /* explicit recovery required */ });
              }
            }, delay);
          }
        }
      }, this.factory);
      this.client = client;
      await client.connect(snapshot.env);
      if (!current() || client.state !== 'ready') throw new Error('Voice connection superseded or closed');
      const id = client.session?.sessionId;
      if (!id) throw new Error('Missing voice session ID');
      snapshot.sessionId = id;
      // Never replay buffered microphone audio; restore only the desired mic state.
      if (this.mic) client.setMicrophone(true);
      this.phase = 'active';
    } catch (error) {
      if (generation === this.generation) {
        this.client?.close();
        this.phase = 'disconnected';
      }
      throw error;
    }
  }
  setMicrophone(enabled: boolean): void {
    if (this.phase !== 'active' || !this.client) throw new Error('Voice session not active');
    this.client.setMicrophone(enabled);
    this.mic = enabled;
  }
  sendAudio(pcm: Uint8Array, epoch: number): void {
    if (epoch !== this.epoch) throw new Error('Stale voice connection');
    if (this.phase !== 'active' || !this.client) throw new Error('Voice session not active');
    this.client.sendAudio(pcm);
  }
  cancelResponse(id: string, epoch: number) {
    if (epoch !== this.epoch || !this.client) throw new Error('Stale voice connection');
    this.client.cancelResponse(id);
  }
  report(summary: string, eventId: string, status: 'in_progress' | 'completed' | 'failed', epoch: number, signal: AbortSignal,
         attempt?: { id: string; interrupt: boolean }) {
    if (epoch !== this.epoch || !this.client) throw new Error('Stale voice connection');
    return this.client.report(summary, eventId, status, signal, attempt);
  }
  sendPlaybackReceipt(receipt: PlaybackReceipt, epoch: number): void {
    if (epoch !== this.epoch) throw new Error('Stale voice connection');
    if (this.phase !== 'active' || !this.client) throw new Error('Voice session not active');
    this.client.sendPlaybackReceipt(receipt);
  }
  // Explicit end forgets resumable voice ID and credentials, never cancels work.
  async end(): Promise<void> {
    if (this.phase === 'closing') throw new Error('Voice session closing');
    this.clearRetry();
    ++this.generation;
    this.phase = 'closing';
    this.snapshot = undefined;
    this.mic = false;
    const client = this.client;
    client?.close();
    this.cleanup();
    try {
      await client?.waitForTransportClosed(this.closeTimeout);
      this.client = undefined;
      this.phase = 'idle';
    } catch (error) {
      this.phase = 'disconnected';
      throw error;
    }
  }
}
