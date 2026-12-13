import type { PlaybackReceipt } from './playback.js';
import { MossHandshake } from './handshake.js';
import { mossConfig, parseServerEvent, readAudioContext, type AttachOptions, type Fields, type ServerEvent } from './protocol.js';
import { MossToolRegistry, MossToolRuntime, type ToolRuntimeError, type ToolRuntimeOptions } from './tools.js';

export type AudioContext = ReturnType<typeof readAudioContext>;
export type SocketFactory = (url: string, headers: Record<string, string>) => WebSocket;
export type ClientOptions = {
  reportMode?: 'commentary' | 'speech';
  onSubmission?: (owner: import('./tools.js').Submission, eventId: string, send: () => void) => void;
  attach?: AttachOptions;
  configuration?: Fields;
  tools?: MossToolRegistry;
  toolRuntime?: ToolRuntimeOptions;
  onToolError?: (error: ToolRuntimeError) => void;
  timeoutMs?: number;
  maxBufferedBytes?: number;
  onEvent?: (event: ServerEvent) => void;
  onAudio?: (context: AudioContext, pcm: Uint8Array) => void;
  onEnd?: (reason: string) => void;
};

// Node's Undici-backed client accepts handshake headers; DOM types omit this extension.
export const nodeSocket: SocketFactory = (url, headers) => {
  const Constructor = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
  return new Constructor(url, { headers });
};

// Single-use connection; callers own capture, playback and reconnect policy.
export class MossClient {
  private socket?: WebSocket;
  private handshake = new MossHandshake();
  private phase: 'idle' | 'connecting' | 'ready' | 'closed' = 'idle';
  private micEnabled = false;
  private pendingReport?: { id: string; acknowledgement: string; finish(accepted: boolean): void };
  private pendingAudio?: AudioContext;
  private timer?: ReturnType<typeof setTimeout>;
  private resolve?: () => void;
  private reject?: (error: Error) => void;
  private readonly timeout: number;
  private readonly maxBuffered: number;
  private readonly toolConfiguration?: Fields;
  private readonly toolRuntime?: MossToolRuntime;
  constructor(private readonly options: ClientOptions = {}, private readonly factory = nodeSocket) {
    this.timeout = options.timeoutMs ?? 15000;
    this.maxBuffered = options.maxBufferedBytes ?? 32000;
    if (!Number.isFinite(this.timeout) || this.timeout <= 0 || !Number.isSafeInteger(this.maxBuffered) || this.maxBuffered <= 0) throw new Error('Invalid client limits');
    if (options.configuration && Object.prototype.hasOwnProperty.call(options.configuration, 'tools')) {
      throw new Error('Register executable tools through MossToolRegistry, not configuration.tools');
    }
    if (options.tools) {
      const snapshot = options.tools.snapshot();
      if (snapshot.definitions.length > 0) {
        this.toolConfiguration = { ...(options.configuration ?? {}), tools: snapshot.definitions };
        this.toolRuntime = new MossToolRuntime(snapshot, {
          sendToolOutput: (callId, output) => this.sendJson({ action: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output } }),
          requestResponse: (callIds, owner) => {
            const event_id = owner && options.onSubmission ? 'qi.submit.' + crypto.randomUUID() : undefined;
            const send = () => this.sendJson({ action: 'response.create', event_id, response: { call_ids: callIds } });
            if (owner && event_id && options.onSubmission) options.onSubmission(owner, event_id, send);
            else send();
          }
        }, { ...options.toolRuntime, onError: error => {
          try { options.onToolError?.(error); } catch { /* diagnostics are isolated */ }
          try { options.toolRuntime?.onError?.(error); } catch { /* diagnostics are isolated */ }
        } });
      }
    }
  }
  get state() { return this.phase; }
  get session() { return this.handshake.session; }
  private sessionConfiguration(): Fields | undefined { return this.toolConfiguration ?? this.options.configuration; }

  connect(env: Record<string, string | undefined>): Promise<void> {
    if (this.phase !== 'idle') return Promise.reject(new Error('Client is single-use'));
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      this.phase = 'connecting';
      try {
        const config = mossConfig(env);
        const socket = this.factory(config.url, config.headers);
        this.socket = socket;
        socket.binaryType = 'arraybuffer';
        this.timer = setTimeout(() => this.finish('MOSS initialization timeout'), this.timeout);
        socket.addEventListener('open', () => {
          if (this.phase === 'closed') { this.closeSocket(); return; }
          try { this.sendJson(this.handshake.start(this.options.attach, this.sessionConfiguration())); }
          catch { this.finish('MOSS attach failed'); }
        });
        socket.addEventListener('message', (message) => {
          if (this.phase === 'closed') return;
          try { this.receive(message.data); } catch { this.finish('MOSS protocol or consumer failure'); }
        });
        socket.addEventListener('error', () => this.finish('MOSS transport error'));
        socket.addEventListener('close', (event) => this.finish(`MOSS transport closed (${event.code})`));
      } catch { this.finish('MOSS connection initialization failed'); }
    });
  }

  private receive(data: unknown): void {
    if (typeof data === 'string') {
      const event = parseServerEvent(data);
      if (this.phase === 'connecting') {
        if (event.action === 'error') throw new Error('Initialization rejected');
        const request = this.handshake.accept(event);
        if (request) this.sendJson(request);
        if (this.handshake.state === 'ready') {
          this.phase = 'ready';
          clearTimeout(this.timer);
          this.resolve?.(); this.resolve = undefined; this.reject = undefined;
        }
      }
      const report = this.pendingReport;
      if (report && event.action === report.acknowledgement && event.data?.client_event_id === report.id) {
        const valid = event.action !== 'response.created' ||
          [event.data.run_id, event.data.turn_id].every(id => typeof id === 'string' && id.trim());
        report.finish(valid);
      }
      if (event.action === 'response.audio.context') {
        if (this.phase !== 'ready' || this.pendingAudio) throw new Error('Unexpected audio context');
        this.pendingAudio = readAudioContext(event);
      }
      if (this.phase === 'ready') this.toolRuntime?.handleEvent(event);
      this.options.onEvent?.(event);
    } else {
      if (!(data instanceof ArrayBuffer) || this.phase !== 'ready' || !this.pendingAudio || !data.byteLength || data.byteLength % 2) throw new Error('Invalid PCM frame');
      const context = this.pendingAudio;
      this.pendingAudio = undefined;
      this.options.onAudio?.(context, new Uint8Array(data));
    }
  }

  setMicrophone(enabled: boolean): void {
    if (this.phase !== 'ready') throw new Error('MOSS client not ready');
    this.sendJson(this.handshake.micState(enabled));
    this.micEnabled = enabled;
  }
  sendAudio(pcm: Uint8Array): void {
    if (this.phase !== 'ready' || !this.micEnabled) throw new Error('Microphone disabled');
    if (!pcm.byteLength || pcm.byteLength % 2) throw new Error('Invalid PCM frame');
    const socket = this.openSocket();
    if (socket.bufferedAmount + pcm.byteLength > this.maxBuffered) throw new Error('MOSS audio backpressure');
    socket.send(new Uint8Array(pcm));
  }
  cancelResponse(run_id: string) {
    if (this.phase !== 'ready' || !run_id.trim()) throw new Error('Invalid cancellation target');
    this.sendJson({ action: 'response.cancel', run_id });
  }
  async report(summary: string, eventId: string, status: 'in_progress' | 'completed' | 'failed', signal: AbortSignal,
               attempt?: { id: string; interrupt: boolean }) {
    const speech = this.options.reportMode === 'speech';
    // A late response.created must not acknowledge a retry of the same DSH event.
    const id = speech ? (attempt?.id ?? 'qi.dsh.' + crypto.randomUUID()) : 'qi.dsh.' + Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(eventId))),
      b => b.toString(16).padStart(2, '0')).join('');
    signal.throwIfAborted();
    if (this.phase !== 'ready' || this.pendingReport) throw new Error('Voice unavailable');
    return new Promise<void>((resolve, reject) => {
      const abort = () => finish(false);
      const finish = (accepted: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.pendingReport = undefined;
        if (accepted) resolve(); else reject(new Error('Report acknowledgement unavailable'));
      };
      const timer = setTimeout(abort, this.timeout);
      this.pendingReport = { id, finish, acknowledgement: speech ? 'response.created' : 'session.commentary.appended' };
      signal.addEventListener('abort', abort, { once: true });
      try {
        this.sendJson(speech
          ? { action: 'response.create', event_id: id, response: { speech: summary, interrupt: attempt?.interrupt ?? false } }
          : { action: 'session.commentary.append', event_id: id, content: summary, status });
      }
      catch { finish(false); }
    });
  }
  sendPlaybackReceipt(receipt: PlaybackReceipt): void {
    if (this.phase !== 'ready') throw new Error('MOSS client not ready');
    this.sendJson(receipt);
  }
  private openSocket(): WebSocket {
    if (!this.socket || this.socket.readyState !== 1) throw new Error('MOSS socket not open');
    return this.socket;
  }
  private sendJson(fields: Fields): void { this.openSocket().send(JSON.stringify(fields)); }
  close(): void { this.finish('Client closed'); }
  // A logical close is not proof the old WebSocket has disconnected.
  waitForTransportClosed(timeoutMs: number): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState === 3) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const closed = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        socket.removeEventListener('close', closed);
        reject(new Error('MOSS transport close timeout'));
      }, timeoutMs);
      socket.addEventListener('close', closed, { once: true });
      if (socket.readyState === 3) { socket.removeEventListener('close', closed); closed(); }
    });
  }
  private closeSocket(): void {
    try { if (this.socket && this.socket.readyState < 2) this.socket.close(); } catch { /* best effort */ }
  }
  private finish(reason: string): void {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.micEnabled = false;
    this.pendingAudio = undefined;
    this.handshake.close();
    this.pendingReport?.finish(false);
    this.toolRuntime?.close();
    clearTimeout(this.timer);
    this.reject?.(new Error(reason)); this.reject = undefined; this.resolve = undefined;
    this.closeSocket();
    try { this.options.onEnd?.(reason); } catch { /* terminal callback cannot reopen client */ }
  }
}
