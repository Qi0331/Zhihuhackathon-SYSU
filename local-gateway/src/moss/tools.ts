import type { Fields, ServerEvent } from './protocol.js';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonSchema = {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, JsonSchema>; required?: string[];
  additionalProperties?: boolean | JsonSchema; items?: JsonSchema; enum?: JsonValue[];
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number;
  minItems?: number; maxItems?: number; title?: string; description?: string;
  default?: JsonValue; examples?: JsonValue[];
};
export type ToolExecutionMode = 'sync' | 'async_query' | 'async_effect';
export type ToolDefinition = {
  name: string; description: string; parameters?: JsonSchema;
  executionMode?: ToolExecutionMode; readOnly?: boolean;
};
export type MossToolDefinition = {
  type: 'function'; name: string; description: string; parameters: JsonSchema;
  execution_mode?: 'async_query' | 'async_effect'; read_only?: boolean;
};
export type Submission = { session: string; version: number; task: string };
export type ToolCallContext = {
  submitted?: (owner: Submission) => void;
  speechTurn?: object;
  // A skipped follow-up query still returns its output, without starting another response.
  skipContinuation?: () => void;
  callId: string; responseId?: string; itemId?: string; taskId?: string;
  revision?: number; argumentsSha256?: string; signal: AbortSignal;
};
export type ToolHandler = (args: Record<string, unknown>, context: ToolCallContext) => unknown | Promise<unknown>;
export type ToolRuntimeError = { callId?: string; code: string };
export type ToolRuntimeOptions = {
  executionTimeoutMs?: number; acknowledgementTimeoutMs?: number;
  maxConcurrentCalls?: number; maxRememberedCalls?: number; maxOutputChars?: number;
  onError?: (error: ToolRuntimeError) => void;
};
export type ToolTransport = {
  sendToolOutput: (callId: string, output: string) => void;
  requestResponse: (callIds: string[], owner?: Submission) => void;
};
type Entry = { definition: ToolDefinition; wire: MossToolDefinition; handler: ToolHandler };
type Snapshot = { definitions: MossToolDefinition[]; handlers: Map<string, Entry> };
type State = 'running' | 'awaiting_ack' | 'ack_timeout' | 'completed' | 'cancelled' | 'failed';
type Call = { id: string; controller: AbortController; state: State; timer?: ReturnType<typeof setTimeout>; counted?: boolean;
  turn?: object; skipContinuation?: boolean; submission?: Submission };

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KEYS = new Set(['type','properties','required','additionalProperties','items','enum','minLength','maxLength','minimum','maximum','minItems','maxItems','title','description','default','examples']);
const TYPES = new Set(['object','array','string','number','integer','boolean','null']);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPlain = (v: unknown): v is Record<string, unknown> => isObj(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function schemaCheck(s: JsonSchema, path = '$schema'): void {
  if (!isPlain(s)) throw new Error('Invalid schema at ' + path);
  for (const key of Object.keys(s)) if (!KEYS.has(key)) throw new Error('Unsupported schema keyword: ' + key);
  if (s.type !== undefined && (typeof s.type !== 'string' || !TYPES.has(s.type))) throw new Error('Unsupported schema type at ' + path);
  if (s.properties !== undefined) {
    if (!isPlain(s.properties)) throw new Error('Invalid properties at ' + path);
    for (const [key, child] of Object.entries(s.properties)) schemaCheck(child, path + '.properties.' + key);
  }
  if (s.required !== undefined && (!Array.isArray(s.required) || s.required.some(x => typeof x !== 'string'))) throw new Error('Invalid required at ' + path);
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') schemaCheck(s.additionalProperties, path + '.additionalProperties');
  if (s.items !== undefined) schemaCheck(s.items, path + '.items');
  if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.length)) throw new Error('Invalid enum at ' + path);
  for (const k of ['minLength','maxLength','minItems','maxItems'] as const) if (s[k] !== undefined && (!Number.isSafeInteger(s[k]) || s[k]! < 0)) throw new Error('Invalid ' + k + ' at ' + path);
  for (const k of ['minimum','maximum'] as const) if (s[k] !== undefined && (typeof s[k] !== 'number' || !Number.isFinite(s[k]))) throw new Error('Invalid ' + k + ' at ' + path);
  if (s.minLength !== undefined && s.maxLength !== undefined && s.minLength > s.maxLength) throw new Error('Invalid string bounds at ' + path);
  if (s.minItems !== undefined && s.maxItems !== undefined && s.minItems > s.maxItems) throw new Error('Invalid array bounds at ' + path);
  if (s.minimum !== undefined && s.maximum !== undefined && s.minimum > s.maximum) throw new Error('Invalid numeric bounds at ' + path);
}
function valueCheck(s: JsonSchema, v: unknown, path = '$'): void {
  const t = s.type;
  if (t === 'object' || s.properties || s.required || s.additionalProperties !== undefined) {
    if (!isPlain(v)) throw new Error(path + ' must be an object');
    for (const key of s.required ?? []) if (!Object.hasOwn(v, key)) throw new Error(path + '.' + key + ' is required');
    const props = s.properties ?? {};
    for (const [key, child] of Object.entries(props)) if (Object.hasOwn(v, key)) valueCheck(child, v[key], path + '.' + key);
    for (const [key, child] of Object.entries(v)) if (!Object.hasOwn(props, key)) {
      if (s.additionalProperties === false) throw new Error(path + '.' + key + ' is not allowed');
      if (isPlain(s.additionalProperties)) valueCheck(s.additionalProperties as JsonSchema, child, path + '.' + key);
    }
  }
  if (t === 'array' || s.items || s.minItems !== undefined || s.maxItems !== undefined) {
    if (!Array.isArray(v)) throw new Error(path + ' must be an array');
    if (s.minItems !== undefined && v.length < s.minItems) throw new Error(path + ' has too few items');
    if (s.maxItems !== undefined && v.length > s.maxItems) throw new Error(path + ' has too many items');
    if (s.items) v.forEach((x, i) => valueCheck(s.items!, x, path + '[' + i + ']'));
  }
  if (t === 'string' || s.minLength !== undefined || s.maxLength !== undefined) {
    if (typeof v !== 'string') throw new Error(path + ' must be a string');
    const n = Array.from(v).length;
    if (s.minLength !== undefined && n < s.minLength) throw new Error(path + ' is too short');
    if (s.maxLength !== undefined && n > s.maxLength) throw new Error(path + ' is too long');
  }
  if (t === 'number' || t === 'integer' || s.minimum !== undefined || s.maximum !== undefined) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(path + ' must be a finite number');
    if (t === 'integer' && !Number.isInteger(v)) throw new Error(path + ' must be an integer');
    if (s.minimum !== undefined && v < s.minimum) throw new Error(path + ' is below minimum');
    if (s.maximum !== undefined && v > s.maximum) throw new Error(path + ' exceeds maximum');
  }
  if (t === 'boolean' && typeof v !== 'boolean') throw new Error(path + ' must be boolean');
  if (t === 'null' && v !== null) throw new Error(path + ' must be null');
  if (s.enum && !s.enum.some(x => JSON.stringify(x) === JSON.stringify(v))) throw new Error(path + ' is not an allowed enum value');
}
const errorOutput = (code: string, message: string) => JSON.stringify({ ok: false, error: { code, message } });
function stringifyOutput(value: unknown, limit: number): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value === undefined ? { ok: true } : value);
  if (typeof text !== 'string' || text.length > limit) throw new Error('Invalid or oversized tool output');
  return text;
}

export class MossToolRegistry {
  private entries = new Map<string, Entry>();
  private cached?: Snapshot;
  register(def: ToolDefinition, handler: ToolHandler): this {
    if (this.cached) throw new Error('Tool registry is frozen');
    if (!def || typeof def.name !== 'string' || !NAME.test(def.name)) throw new Error('Invalid tool name');
    if (typeof def.description !== 'string' || !def.description.trim()) throw new Error('Tool description must not be empty');
    if (typeof handler !== 'function') throw new Error('Tool handler must be a function');
    if (this.entries.has(def.name)) throw new Error('Duplicate tool name: ' + def.name);
    if (this.entries.size >= 128) throw new Error('MOSS supports at most 128 tools');
    const mode = def.executionMode ?? 'sync';
    if (!['sync','async_query','async_effect'].includes(mode)) throw new Error('Invalid execution mode');
    if (mode === 'async_query' && def.readOnly !== true) throw new Error('async_query requires readOnly=true');
    if (mode === 'async_effect' && def.readOnly !== false) throw new Error('async_effect requires readOnly=false');
    const parameters: JsonSchema = clone(def.parameters ?? { type: 'object', properties: {}, additionalProperties: false });
    schemaCheck(parameters);
    const normalized = { ...def, description: def.description.trim(), parameters, executionMode: mode };
    const wire: MossToolDefinition = { type: 'function', name: def.name, description: normalized.description, parameters,
      ...(mode === 'sync' ? {} : { execution_mode: mode }), ...(def.readOnly === undefined ? {} : { read_only: def.readOnly }) };
    this.entries.set(def.name, { definition: normalized, wire, handler });
    return this;
  }
  snapshot(): Snapshot {
    if (!this.cached) this.cached = { definitions: [...this.entries.values()].map(x => clone(x.wire)), handlers: new Map(this.entries) };
    return { definitions: this.cached.definitions.map(clone), handlers: new Map(this.cached.handlers) };
  }
}

export class MossToolRuntime {
  private speechTurn = {};
  private calls = new Map<string, Call>();
  private responseIds = new Set<string>();
  private flushQueued = false;
  private running = 0;
  private closed = false;
  private limits: Required<Omit<ToolRuntimeOptions, 'onError'>>;
  constructor(private snapshot: Snapshot, private transport: ToolTransport, private options: ToolRuntimeOptions = {}) {
    this.limits = {
      executionTimeoutMs: options.executionTimeoutMs ?? 30000,
      acknowledgementTimeoutMs: options.acknowledgementTimeoutMs ?? 5000,
      maxConcurrentCalls: options.maxConcurrentCalls ?? 8,
      maxRememberedCalls: options.maxRememberedCalls ?? 4096,
      maxOutputChars: options.maxOutputChars ?? 32768
    };
    for (const n of Object.values(this.limits)) if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid tool runtime limits');
  }
  handleEvent(event: ServerEvent): void {
    if (this.closed) return;
    try {
      if (event.action === 'input.speech.started') this.speechTurn = {};
      else if (event.action === 'response.function_call_arguments.done') this.call(event.data ?? {});
      else if (event.action === 'response.done') {
        const response = event.data?.response;
        if (isObj(response) && Array.isArray(response.output)) for (const item of response.output) if (isObj(item) && item.type === 'function_call') this.call(item);
      } else if (event.action === 'conversation.item.created') this.ack(event.data ?? {});
      else if (event.action === 'response.function_call.cancel_requested') this.cancel(event.data ?? {});
    } catch { this.report({ code: 'TOOL_RUNTIME_EVENT_ERROR' }); }
  }
  private call(data: Fields): void {
    const id = typeof data.call_id === 'string' && data.call_id.trim() && data.call_id.length <= 256 ? data.call_id : undefined;
    const name = typeof data.name === 'string' && data.name.trim() ? data.name : undefined;
    if (!id || !name || this.calls.has(id)) return;
    this.prune();
    if (this.calls.size >= this.limits.maxRememberedCalls) { this.report({ callId: id, code: 'TOOL_CALL_CAPACITY' }); return; }
    const call: Call = { id, controller: new AbortController(), state: 'running' };
    this.calls.set(id, call);
    const tool = this.snapshot.handlers.get(name);
    if (!tool) { this.output(call, errorOutput('UNKNOWN_TOOL', 'The requested tool is not registered.')); return; }
    if (this.running >= this.limits.maxConcurrentCalls) { this.output(call, errorOutput('TOOL_BUSY', 'The local tool runtime is busy.')); return; }
    let args: Record<string, unknown>;
    try {
      const raw = data.arguments;
      const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw === undefined ? {} : raw;
      if (!isPlain(parsed)) throw new Error('Arguments must be an object');
      valueCheck(tool.definition.parameters ?? { type: 'object' }, parsed);
      args = parsed;
    } catch { this.output(call, errorOutput('INVALID_ARGUMENTS', 'Tool arguments are invalid or do not match the registered schema.')); return; }
    this.running++; call.counted = true;
    void this.execute(call, tool, args, data).finally(() => this.release(call));
  }
  private prune(): void {
    if (this.calls.size < this.limits.maxRememberedCalls) return;
    for (const [id, call] of this.calls) {
      if (['completed','cancelled','failed'].includes(call.state)) {
        clearTimeout(call.timer); this.calls.delete(id);
        if (this.calls.size < this.limits.maxRememberedCalls) return;
      }
    }
  }
  private release(call: Call): void { if (call.counted) { call.counted = false; this.running--; } }
  private async execute(call: Call, tool: Entry, args: Record<string, unknown>, data: Fields): Promise<void> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;
    const abort = new Promise<never>((_, reject) => { abortListener = () => reject(new Error('cancelled')); call.controller.signal.addEventListener('abort', abortListener, { once: true }); });
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { timedOut = true; call.controller.abort(); reject(new Error('timeout')); }, this.limits.executionTimeoutMs); });
    try {
      call.turn = this.speechTurn;
      const ctx: ToolCallContext = { callId: call.id, speechTurn: call.turn,
        skipContinuation: () => { call.skipContinuation = true; },
        submitted: owner => { call.submission = owner; },
        ...(typeof data.response_id === 'string' ? { responseId: data.response_id } : {}),
        ...(typeof data.item_id === 'string' ? { itemId: data.item_id } : {}),
        ...(typeof data.task_id === 'string' ? { taskId: data.task_id } : {}),
        ...(Number.isSafeInteger(data.revision) ? { revision: data.revision as number } : {}),
        ...(typeof data.arguments_sha256 === 'string' ? { argumentsSha256: data.arguments_sha256 } : {}), signal: call.controller.signal };
      const result = await Promise.race([Promise.resolve().then(() => tool.handler(args, ctx)), timeout, abort]);
      if (call.state !== 'running' || call.controller.signal.aborted) return;
      try { this.output(call, stringifyOutput(result, this.limits.maxOutputChars)); }
      catch {
        call.submission = undefined;
        this.output(call, errorOutput('INVALID_TOOL_OUTPUT', 'The tool returned an unsupported or oversized result.'));
      }
    } catch {
      if (call.state !== 'running' || (call.controller.signal.aborted && !timedOut)) return;
      this.output(call, errorOutput(timedOut ? 'TOOL_TIMEOUT' : 'TOOL_EXECUTION_FAILED', timedOut ? 'The tool execution timed out.' : 'The tool execution failed.'));
    } finally {
      if (timer) clearTimeout(timer);
      if (abortListener) call.controller.signal.removeEventListener('abort', abortListener);
    }
  }
  private output(call: Call, text: string): void {
    if (this.closed || call.state !== 'running') return;
    try {
      this.transport.sendToolOutput(call.id, text); call.state = 'awaiting_ack';
      call.timer = setTimeout(() => { if (call.state === 'awaiting_ack') { call.state = 'ack_timeout'; this.report({ callId: call.id, code: 'TOOL_OUTPUT_ACK_TIMEOUT' }); } }, this.limits.acknowledgementTimeoutMs);
    } catch { call.state = 'failed'; this.report({ callId: call.id, code: 'TOOL_OUTPUT_SEND_FAILED' }); }
  }
  private ack(data: Fields): void {
    const item = data.item;
    if (!isObj(item) || item.type !== 'function_call_output' || typeof item.call_id !== 'string') return;
    const call = this.calls.get(item.call_id);
    if (!call || (call.state !== 'awaiting_ack' && call.state !== 'ack_timeout')) return;
    clearTimeout(call.timer); call.state = 'completed';
    if (call.skipContinuation || (call.turn && call.turn !== this.speechTurn)) return;
    this.responseIds.add(call.id); this.flush();
  }
  private flush(): void {
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      if (this.closed || !this.responseIds.size) return;
      const ids = [...this.responseIds].filter(id => {
        const call = this.calls.get(id);
        return call && (!call.turn || call.turn === this.speechTurn);
      });
      this.responseIds.clear();
      if (!ids.length) return;
      // A batch or concurrent tool continuation cannot be attributed to one submission.
      const exclusive = ids.length === 1 && ![...this.calls.values()].some(c =>
        c.turn === this.speechTurn && ['running', 'awaiting_ack', 'ack_timeout'].includes(c.state));
      const owner = exclusive ? this.calls.get(ids[0]!)?.submission : undefined;
      try { this.transport.requestResponse(ids, owner); }
      catch { for (const id of ids) { const c = this.calls.get(id); if (c?.state === 'completed') c.state = 'failed'; this.report({ callId: id, code: 'TOOL_RESPONSE_CREATE_FAILED' }); } }
    });
  }
  private cancel(data: Fields): void {
    if (typeof data.call_id !== 'string') return;
    const call = this.calls.get(data.call_id);
    if (!call || ['completed','cancelled','failed'].includes(call.state)) return;
    clearTimeout(call.timer); call.controller.abort(); call.state = 'cancelled'; this.release(call); this.responseIds.delete(call.id);
  }
  private report(error: ToolRuntimeError): void { try { this.options.onError?.(error); } catch { /* diagnostics are isolated */ } }
  close(): void {
    if (this.closed) return; this.closed = true;
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      if (['running','awaiting_ack','ack_timeout'].includes(call.state)) { call.controller.abort(); call.state = 'cancelled'; this.release(call); }
    }
    this.responseIds.clear();
  }
}
