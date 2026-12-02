import { attachSession, readAttached, type AttachOptions, type Fields, type ServerEvent } from './protocol.js';

type Phase = 'idle' | 'attaching' | 'configuring' | 'ready' | 'failed' | 'closed';

// One instance per transport connection. Transport timeouts and reconnect are separate concerns.
export class MossHandshake {
  private phase: Phase = 'idle';
  private configuration?: Fields;
  private expected: AttachOptions = {};
  private actual?: ReturnType<typeof readAttached>;
  get state(): Phase { return this.phase; }
  get session() { return this.actual && { ...this.actual }; }

  start(options: AttachOptions = {}, configuration?: Fields): Fields {
    if (this.phase !== 'idle') throw new Error('Handshake already started');
    const request = attachSession(options);
    this.configuration = configuration;
    this.expected = { ...options };
    this.phase = 'attaching';
    return request;
  }

  accept(event: ServerEvent): Fields | undefined {
    if (this.phase === 'closed' || this.phase === 'failed') return;
    try {
      if (event.action === 'session_attached') {
        if (this.phase !== 'attaching') throw new Error('Unexpected session_attached');
        const actual = readAttached(event);
        if (actual.memoryScope !== 'session' || actual.delegation !== (this.expected.delegation ?? 'none') ||
            (this.expected.sessionId !== undefined && actual.sessionId !== this.expected.sessionId)) {
          throw new Error('Unexpected attached session configuration');
        }
        this.actual = actual;
        if (this.configuration !== undefined) {
          this.phase = 'configuring';
          return { action: 'session.update', session: this.configuration };
        }
        this.phase = 'ready';
      } else if (event.action === 'session.updated') {
        if (this.phase !== 'configuring' || event.data?.error !== '') throw new Error('Session configuration failed');
        this.phase = 'ready';
      }
      return;
    } catch (error) {
      this.phase = 'failed';
      throw error;
    }
  }

  micState(enabled: boolean): Fields {
    if (this.phase !== 'ready') throw new Error('MOSS session is not ready');
    return { action: 'mic_state', enabled };
  }

  close(): void { this.phase = 'closed'; }
}
