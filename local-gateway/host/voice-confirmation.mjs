import { randomInt, randomUUID } from 'node:crypto';

// These are local authorization records, not MOSS turn IDs. Never accept evidence
// supplied in model arguments: callers must retain the object returned by snapshot().
export function createVoiceConfirmationGate({ clock = Date.now, random = () => randomInt(10000), ttlMs = 60000 } = {}) {
  if (typeof clock !== 'function' || typeof random !== 'function' || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new TypeError('Invalid voice confirmation options');
  }
  let epoch, sequence = 0, order = 0, speech, current, pending;
  let evidence = new WeakMap();
  let seenTurns = new Set();
  let anonymousFinals = new Set();
  const denied = code => ({ ok: false, code });
  const expired = item => clock() < item.createdAt || clock() >= item.expiresAt;

  function clear() {
    pending = undefined;
    speech = undefined;
    current = undefined;
    evidence = new WeakMap();
    // Keep the epoch high-water mark and known turn IDs: delayed old packets must
    // not become current just because the owner cleared a pending operation.
  }

  function observeInput(event, incomingEpoch) {
    if (!Number.isSafeInteger(incomingEpoch) || incomingEpoch < 0 || !event || typeof event.action !== 'string') return;
    if (epoch !== undefined && incomingEpoch < epoch) return;
    if (epoch !== incomingEpoch) {
      clear();
      seenTurns = new Set();
      anonymousFinals = new Set();
      epoch = incomingEpoch;
    }
    if (event.action === 'input.speech.started') {
      speech = { order: ++order, startedAt: clock(), finalized: false, ambiguous: Boolean(speech && !speech.finalized) };
      return;
    }
    const data = event.data;
    if (event.action === 'input.transcript.revised') {
      // A revision never creates a new input or a new authorization opportunity.
      const record = current && evidence.get(current);
      if (record && typeof data?.turn === 'string' && data.turn === record.turn) record.valid = false;
      return;
    }
    if (event.action !== 'input.transcript.done' || !speech || speech.finalized || typeof data?.text !== 'string' || !data.text.trim()) return;
    const turn = typeof data.turn === 'string' && data.turn ? data.turn : undefined;
    if (turn && seenTurns.has(turn)) return;
    speech.finalized = true;
    if (turn) seenTurns.add(turn);
    else {
      // Without a transcript ID, identical finals cannot be distinguished from
      // replay. Fail closed; the owner can ask again with a fresh challenge.
      const key = normalize(data.text);
      if (anonymousFinals.has(key)) return;
      anonymousFinals.add(key);
    }
    if (speech.ambiguous) return; // No public ID links this delayed final to either speech start.
    current = Object.freeze({ epoch, sequence: ++sequence, speechStartedAt: speech.startedAt, text: data.text });
    evidence.set(current, { valid: true, startOrder: speech.order, turn });
  }

  function trusted(input) {
    const record = input && typeof input === 'object' ? evidence.get(input) : undefined;
    return input === current && input?.epoch === epoch && record?.valid
      && speech?.finalized && record.startOrder === speech.order ? record : undefined;
  }

  function prepare({ kind, target, summary, execute } = {}, inputEvidence) {
    if (pending && expired(pending)) pending = undefined;
    if (pending) return denied('CONFIRMATION_PENDING');
    if (!trusted(inputEvidence)) return denied('NO_INPUT_EVIDENCE');
    if (typeof kind !== 'string' || !kind.trim() || typeof target !== 'string' || !target.trim()
      || typeof summary !== 'string' || !summary.trim() || typeof execute !== 'function') return denied('INVALID_OPERATION');
    const value = random();
    if (!Number.isSafeInteger(value) || value < 0 || value > 9999) throw new TypeError('Invalid confirmation randomness');
    const challenge = String(value).padStart(4, '0');
    const createdAt = clock();
    const confirmation_id = randomUUID();
    pending = {
      confirmation_id, kind, target, summary, execute, challenge, epoch,
      preparedSequence: inputEvidence.sequence, createdAt, expiresAt: createdAt + ttlMs,
      playedOrder: undefined,
    };
    return Object.freeze({
      confirmation_required: true, confirmation_id, challenge,
      prompt: `${summary}。如果同意，请在我说完后说“确认 ${challenge}”；不同意请说“拒绝”。`,
    });
  }

  function markPromptPlayed(confirmationId, playbackEpoch) {
    if (!pending || expired(pending) || pending.confirmation_id !== confirmationId
      || pending.epoch !== playbackEpoch || epoch !== playbackEpoch) return false;
    if (pending.playedOrder === undefined) pending.playedOrder = ++order;
    return true;
  }

  async function confirm({ confirmation_id, decision } = {}, inputEvidence, executionContext) {
    const item = pending;
    if (!item || item.confirmation_id !== confirmation_id) return denied('CONFIRMATION_NOT_FOUND');
    if (expired(item)) { pending = undefined; return denied('CONFIRMATION_EXPIRED'); }
    if (item.epoch !== epoch || inputEvidence?.epoch !== item.epoch) return denied('INPUT_EPOCH_MISMATCH');
    const record = trusted(inputEvidence);
    if (!record) return denied('NO_INPUT_EVIDENCE');
    if (item.playedOrder === undefined) return denied('PROMPT_NOT_PLAYED');
    if (inputEvidence.sequence <= item.preparedSequence || record.startOrder <= item.playedOrder) return denied('NEW_INPUT_REQUIRED');
    const text = normalize(inputEvidence.text);
    if (text === '拒绝') {
      pending = undefined;
      return denied('CONFIRMATION_REJECTED');
    }
    if (decision !== 'confirm' || text !== `确认${item.challenge}`) return denied('CONFIRMATION_MISMATCH');
    // Consume before the first await, including when the executor fails. An error
    // is not evidence that its external side effect did not happen.
    pending = undefined;
    try { return { ok: true, confirmed: true, result: await item.execute(executionContext) }; }
    catch { return { ok: false, code: 'EXECUTION_FAILED', outcome_unknown: true }; }
  }

  return Object.freeze({ observeInput, snapshot: () => current, isCurrent: input => Boolean(trusted(input)), prepare, confirm, markPromptPlayed, clear });
}

function normalize(text) {
  const digits = { '零': '0', '〇': '0', '一': '1', '幺': '1', '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };
  // Digit-by-digit reading only: do not interpret units (十/百/千), surrounding
  // narrative, negation, or a model's claim about what the user intended.
  return text.normalize('NFKC').replace(/[\s，,。.!！?？、:：；;]/gu, '')
    .replace(/[零〇一幺二两三四五六七八九]/gu, digit => digits[digit]);
}
