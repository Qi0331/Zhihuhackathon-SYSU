// Only the host may supply prepared() results and local player receipts. Model
// tool arguments and server completion/ACK events are not playback evidence.
export function createConfirmationPlayback({ gate, maxRuns = 1024 } = {}) {
  if (typeof gate?.markPromptPlayed !== 'function' || !Number.isSafeInteger(maxRuns) || maxRuns < 1) {
    throw new TypeError('Invalid confirmation playback options');
  }
  let epoch, generation = 0, pending;
  const runs = new Map();

  function clear() {
    pending = undefined;
    generation++;
    // Keep known run IDs until the connection changes. Late callbacks from a
    // cleared prompt must not authorize another operation, even if codes repeat.
  }

  function acceptEpoch(incoming) {
    if (!Number.isSafeInteger(incoming) || incoming < 0 || (epoch !== undefined && incoming < epoch)) return false;
    if (epoch !== incoming) {
      clear();
      runs.clear();
      epoch = incoming;
    }
    return true;
  }

  function prepared(result, incomingEpoch) {
    if (!acceptEpoch(incomingEpoch) || result?.confirmation_required !== true
      || typeof result.confirmation_id !== 'string' || !result.confirmation_id
      || typeof result.challenge !== 'string' || !/^\d{4}$/u.test(result.challenge)
      || typeof result.prompt !== 'string') return false;
    const text = normalize(result.prompt);
    if (!new RegExp(`(?:^|[^0-9])${result.challenge}(?![0-9])`, 'u').test(text)) return false;
    if (pending?.id === result.confirmation_id) return pending.challenge === result.challenge && pending.text === text;
    generation++;
    pending = { id: result.confirmation_id, challenge: result.challenge, text, attempted: false };
    return true;
  }

  function getRun(data) {
    if (!pending || typeof data?.run_id !== 'string' || !data.run_id || typeof data.turn_id !== 'string') return;
    let run = runs.get(data.run_id);
    if (run) {
      if (run.generation !== generation) return;
      if (run.turn !== data.turn_id) { run.stopped = true; return; }
      return run;
    }
    // Do not evict stopped/old runs: a replay could otherwise resurrect them.
    // At capacity, new runs fail closed until a new connection epoch starts.
    if (runs.size >= maxRuns) return;
    run = { generation, turn: data.turn_id, matches: false, final: false, playedAudio: false, completed: false, stopped: false };
    runs.set(data.run_id, run);
    return run;
  }

  function maybeMark(run) {
    if (!pending || pending.attempted || !run || run.stopped || !run.final || !run.matches || !run.playedAudio || !run.completed) return false;
    pending.attempted = true;
    return gate.markPromptPlayed(pending.id, epoch) === true;
  }

  function event(value, incomingEpoch) {
    if (!acceptEpoch(incomingEpoch) || !value || typeof value.action !== 'string') return false;
    const action = value.action;
    const stop = action === 'response.audio.stop' || action === 'response.interrupted'
      || (action === 'response.ended' && ['aborted', 'failed'].includes(value.data?.status));
    const transcript = action === 'output.transcript.updated' || action === 'output.transcript.done';
    if (!stop && !transcript) return false;
    const run = getRun(value.data);
    if (!run) return false;
    if (stop) { run.stopped = true; return false; }
    if (run.final || typeof value.data.text !== 'string') return false;
    // MOSS sends full snapshots, not append-only deltas. Only the final snapshot
    // can authorize the complete operation and prompt; an update may be revised.
    run.matches = normalize(value.data.text) === pending.text;
    run.final = action === 'output.transcript.done';
    return maybeMark(run);
  }

  function receipt(value, incomingEpoch) {
    if (!acceptEpoch(incomingEpoch) || !['playback.chunk.completed', 'playback.completed', 'playback.stopped'].includes(value?.action)) return false;
    const run = getRun(value);
    if (!run) return false;
    if (value.action === 'playback.stopped') { run.stopped = true; return false; }
    // PlaybackSynchronizer emits a chunk receipt only after a nonempty PCM
    // ticket actually played. An empty run's completed receipt is insufficient.
    if (value.action === 'playback.chunk.completed') {
      if (typeof value.chunk_id !== 'string') return false;
      run.playedAudio = true;
    } else run.completed = true;
    return maybeMark(run);
  }

  return Object.freeze({ prepared, event, receipt, clear });
}

function normalize(text) {
  const digits = { '零': '0', '〇': '0', '一': '1', '幺': '1', '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
  return text.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu, '')
    .replace(/[零〇一幺二两三四五六七八九]/gu, digit => digits[digit]);
}
