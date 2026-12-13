// One scheduler per desktop host. No IDs or speech text in diagnostic output.
export class VoiceSchedule {
  constructor(store, policy, wake, trace = () => {}, notice = () => {}) {
    this.store = store;
    this.policy = policy;
    this.enabled = ['targeted', 'interrupt'].includes(policy);
    this.wake = wake;
    this.trace = trace;
    this.notice = notice;
    const value = process.env.QI_SUBMIT_GRACE_MS;
    this.grace = /^[0-9]{1,4}$/.test(value ?? '') ? Number(value) : 500;
    this.reset();
  }
  reset() {
    if (this.active) this.finish('uncertain');
    this.confirmations = new Map();
    this.playing = new Set();
    this.started = new Map();
    this.observed = new Map();
    this.blocked = new Set();
    this.turn = 0;
    this.speaking = false;
    this.wake();
  }
  submission(owner, tag, send) {
    if (!this.enabled) {
      this.trace('submit_request', tag);
      return send();
    }
    if (this.version !== undefined && owner.version !== this.version) return;
    if (this.store.terminal(owner)) return this.trace('skip_confirm', tag);
    this.confirmations.set(tag, { owner, tag, send, turn: this.turn, deferred: !!(this.playing.size || this.active) });
    this.flush();
    this.wake();
  }
  flush() {
    for (const [tag, c] of this.confirmations) {
      if (!c.send) {
        if (!this.playing.has(c.run) && performance.now() - c.sent > 15000) {
          if (c.run) this.blocked.add(c.run);
          this.confirmations.delete(tag);
          this.trace('confirm_timeout', tag);
        }
        continue;
      }
      if (c.turn !== this.turn || (this.version !== undefined && this.version !== c.owner.version)) {
        this.confirmations.delete(tag);
      } else if (this.store.terminal(c.owner)) {
        this.trace('skip_confirm', tag);
        this.confirmations.delete(tag);
      } else if (!this.playing.size && !this.speaking && !this.active &&
                 ![...this.confirmations.values()].some(other => !other.send)) {
        if (c.deferred) {
          if (c.releaseAt === undefined) {
            c.releaseAt = performance.now() + this.grace;
            setTimeout(this.wake, this.grace).unref();
          }
          if (performance.now() < c.releaseAt) continue;
        }
        const send = c.send;
        c.sent = performance.now();
        c.send = undefined;
        send();
        this.trace('submit_request', tag);
      }
    }
  }
  candidate() {
    if (this.speaking || this.active || this.confirmations.size !== 1) return;
    const [c] = this.confirmations.values();
    if (c.run && !c.mixed && !c.cancelling && c.turn === this.turn &&
        (this.version === undefined || this.version === c.owner.version) &&
        [...this.playing].every(run => run === c.run)) return c;
  }
  select() {
    if (!this.enabled) return this.store.pending();
    this.flush();
    if (this.speaking || this.active) return;
    const candidate = this.candidate();
    if (candidate) return this.store.terminal(candidate.owner, true);
    if (!this.playing.size && [...this.confirmations.values()].every(c => c.send)) return this.store.pending();
  }
  async deliver(voice, event, epoch, signal) {
    if (!this.enabled) {
      this.trace('send', event.id);
      const attempt = { id: 'qi.dsh.' + crypto.randomUUID(), interrupt: false };
      if (this.policy === 'observe') this.observed.set(attempt.id, { event });
      await voice.report(event.summary, event.id, event.status, epoch, signal, attempt);
      this.trace('accepted', event.id);
      this.store.finish(event.id);
      return;
    }
    // Re-evaluate after all asynchronous binding checks.
    if (this.select()?.id !== event.id || epoch !== voice.epoch ||
        (this.version !== undefined && this.version !== event.version)) return;
    const c = this.candidate();
    if (c && this.policy === 'targeted') {
      c.cancelling = true;
      this.trace('cancel_request', c.tag);
      voice.cancelResponse(c.run, epoch);
      return;
    }
    const attempt = { id: 'qi.dsh.' + crypto.randomUUID(), interrupt: !!c };
    this.store.mark(event.id, 'sent');
    this.active = { event, tag: attempt.id, since: performance.now() };
    this.trace('send', event.id);
    try {
      await voice.report(event.summary, event.id, event.status, epoch, signal, attempt);
    } catch (error) {
      if (this.active?.tag === attempt.id) this.finish('uncertain');
      throw error;
    }
  }
  finish(stage) {
    const { event, run } = this.active;
    if (run) this.blocked.add(run);
    this.store.mark(event.id, stage);
    this.trace(stage, event.id);
    if (['uncertain','interrupted'].includes(stage)) this.notice('汇报未确认播完，请核对任务状态。');
    this.active = undefined;
    this.wake();
  }
  changed(version, stop) {
    if (this.version !== undefined && version < this.version) return;
    this.version = version;
    for (const [tag, c] of this.confirmations) {
      if (version === c.owner.version || c.mixed) continue;
      this.confirmations.delete(tag);
      if (c.run) {
        this.blocked.add(c.run);
        stop(c.run);
      }
    }
    if (this.active && this.active.event.version !== version) {
      const run = this.active.run;
      this.finish('obsolete');
      if (run) stop(run);
    }
    this.wake();
  }
  observe({ action, data = {} }) {
    const { run_id: run, client_event_id: tag } = data;
    if (action === 'response.created' && this.observed.has(tag)) {
      const observation = this.observed.get(tag);
      this.observed.delete(tag);
      this.observed.set(run, observation);
    }
    const o = this.observed.get(run);
    if (!o) return;
    if (action === 'response.audio.context' && !o.context) {
      this.trace('context', o.event.id);
      o.context = true;
    } else if (action === 'pcm' && !o.audio) {
      this.trace('pcm', o.event.id);
      o.audio = true;
    } else if (action === 'playback.completed' || action === 'playback.stopped') {
      this.trace(action, o.event.id);
      this.observed.delete(run);
    }
  }
  event({ action, data = {} }, stop = () => {}) {
    const { run_id: run, client_event_id: tag, turn_id: turn } = data;
    if (action === 'input.speech.started') {
      this.speaking = true;
      this.turn++;
      if (this.enabled && this.active) {
        const { run, event, audio } = this.active;
        this.finish(audio ? 'interrupted' :
          this.store.stage(event.id).attempts < 2 ? 'pending' : 'uncertain');
        if (run) stop(run);
      }
    } else if (action === 'input.speech.stopped') this.speaking = false;
    else if (action === 'response.function_call_arguments.done') {
      for (const c of this.confirmations.values()) c.mixed = true;
    } else if (action === 'response.created' && run && turn) {
      if (this.active?.tag === tag && tag && !this.active.run) {
        this.active.run = run;
        this.active.turn = turn;
        this.store.mark(this.active.event.id, 'accepted');
        this.trace('accepted', this.active.event.id);
      } else if (typeof tag === 'string' && tag.startsWith('qi.dsh.') && this.active?.run !== run) {
        this.blocked.add(run);
      }
      const c = this.confirmations.get(tag);
      if (c && c.run && c.run !== run) c.mixed = true;
      if (c && !c.run) {
        c.mixed ||= this.playing.has(run);
        c.run = run;
        c.serverTurn = turn;
      } else if (!tag) {
        for (const pending of this.confirmations.values()) if (!pending.run) pending.mixed = true;
      } else if (!c && typeof tag === 'string' && tag.startsWith('qi.submit.')) this.blocked.add(run);
    } else if (action === 'response.cancelled' && this.confirmations.has(tag)) {
      if (!this.confirmations.get(tag).run) this.confirmations.delete(tag);
    } else if (['response.audio.started','response.audio.context'].includes(action) && run) {
      if (this.active?.run === run && action === 'response.audio.context' && !this.active.context) {
        this.active.context = true;
        this.trace('context', this.active.event.id);
      }
      if (!this.blocked.has(run)) {
        this.playing.add(run);
        if (!this.started.has(run)) this.started.set(run, performance.now());
      }
    } else if (['response.ended','response.interrupted'].includes(action) && run && !this.playing.has(run)) {
      this.release(run, turn, false);
    } else return;
    this.wake();
  }
  audio({ run_id: run, turn_id: turn }) {
    if (this.blocked.has(run)) return false;
    this.playing.add(run);
    if (this.active?.run === run && this.active.turn === turn && !this.active.audio) {
      this.active.audio = true;
      this.store.mark(this.active.event.id, 'audio');
      this.trace('pcm', this.active.event.id);
    }
    return true;
  }
  receipt({ action, run_id: run, turn_id: turn }) {
    if (action === 'playback.chunk.completed') {
      if (this.active?.run === run && !this.active.progress) {
        this.active.progress = true;
        this.trace('first_chunk_played', this.active.event.id);
      }
      return;
    }
    this.release(run, turn, action === 'playback.completed');
  }
  release(run, turn, completed) {
    this.playing.delete(run);
    this.started.delete(run);
    this.blocked.add(run);
    for (const [tag, c] of this.confirmations) {
      if ((c.run === run && c.serverTurn === turn) || (!c.run && c.mixed)) this.confirmations.delete(tag);
    }
    if (this.active?.run === run && this.active.turn === turn) {
      const stage = this.active.audio ? (completed ? 'played' : 'interrupted')
        : this.store.stage(this.active.event.id).attempts < 2 ? 'pending' : 'uncertain';
      this.finish(stage);
    }
    this.wake();
  }
}
