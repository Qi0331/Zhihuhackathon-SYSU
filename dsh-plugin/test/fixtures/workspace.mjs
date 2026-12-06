// DSH 0.2.1-rc.3 workspace probe (N7). Runs inside the isolated M0 fixture host only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const content = (text) => [{ type: 'text', text }];
const candidates = ['follow', 'create', 'initializeDefault', 'rename', 'delete', 'insertBefore', 'insertSessionBefore',
  'archiveSession', 'unarchiveSession', 'pinSession', 'unpinSession', 'list', 'get', 'baseline', 'resolve'];

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (fraction) => Number(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)].toFixed(4));
  return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1) };
}

async function rejection(promise) {
  try { await promise; } catch (error) { return error?.code ?? error?.name ?? 'unknown'; }
  return undefined;
}

export async function verifyWorkspaces({ ctx, api, root, watch, signal, setScript, textResponse }) {
  const workspaces = ctx.get('workspaceController');
  if (!workspaces) return { available: false };
  const result = {
    available: true,
    methods: candidates.filter((method) => typeof workspaces[method] === 'function'),
  };
  const baseline = async () => {
    const stream = workspaces.follow(signal());
    try {
      const { value } = await stream.next();
      assert.equal(value.type, 'baseline');
      return value.value;
    } finally {
      await stream.return();
    }
  };
  const find = async (workspaceId) => (await baseline()).items.find((item) => item.workspaceId === workspaceId);
  setScript(async function* () { yield* textResponse(); });
  try {
    const initial = await baseline();
    result.initialWorkspaces = initial.items.length;
    result.baselineKeys = Object.keys(initial).sort();

    // Register a test-only workspace; registration is keyed by directory.
    const directory = join(root, 'workspace-n7');
    await mkdir(directory, { recursive: true });
    const registered = await workspaces.create({ path: directory });
    assert.equal(registered.created, true);
    const workspaceId = registered.workspace.workspaceId;
    const again = await workspaces.create({ path: directory });
    assert.equal(again.created, false);
    assert.equal(again.workspace.workspaceId, workspaceId);
    const item = await find(workspaceId);
    assert.ok(item);
    result.registration = {
      idempotentByPath: true,
      idIsUuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId),
      viewKeys: Object.keys(item).sort(),
      titleIsDirectoryName: item.title === 'workspace-n7',
      startsWithoutSessions: item.sessionIds.length === 0,
    };
    result.inProcessAccess = ctx.remoteAccess.allows({ kind: 'workspace', id: workspaceId });

    // Session creation in the workspace with a caller-chosen session ID.
    const chosen = randomUUID();
    const created = await api.create({ workspaceId, sessionId: chosen });
    assert.equal(created.sessionId, chosen);
    assert.deepEqual((await find(workspaceId)).sessionIds, [chosen]);
    const retried = await api.create({ workspaceId, sessionId: chosen });
    assert.equal(retried.sessionId, chosen);
    assert.deepEqual((await find(workspaceId)).sessionIds, [chosen]);
    const listed = (await api.list({}, signal())).items.filter((entry) => entry.sessionId === chosen);
    assert.equal(listed.length, 1);
    result.create = {
      usesChosenId: true,
      attachesToWorkspace: true,
      retryWhileBlankReturnsSameSession: true,
      listItemKeys: Object.keys(listed[0]).sort(),
    };

    // After the session has a turn, the same request no longer reuses it.
    const live = await watch(api, { kind: 'session', sessionId: chosen });
    try {
      await api.prompt({ requestId: randomUUID(), sessionId: chosen, mode: 'queue', content: content('N7 fixture turn') }, signal());
      await live.wait((event) => event.type === 'turn/end', 'N7 turn/end');
    } finally {
      await live.close();
    }
    const minted = await api.create({ workspaceId, sessionId: chosen });
    assert.notEqual(minted.sessionId, chosen);
    const members = (await find(workspaceId)).sessionIds;
    assert.ok(members.includes(chosen) && members.includes(minted.sessionId));
    result.create.retryAfterTurnMintsNewSession = true;

    // A plain cwd session in the same directory.
    const plain = await api.create({ cwd: directory, sessionId: randomUUID() });
    result.create.cwdSessionJoinsMatchingWorkspace = (await find(workspaceId)).sessionIds.includes(plain.sessionId);

    result.errors = {
      unknownWorkspace: await rejection(api.create({ workspaceId: randomUUID() })),
      workspaceAndCwd: await rejection(api.create({ workspaceId, cwd: directory })),
    };

    // Workspace deletion keeps the sessions but makes the ID unknown.
    const removedPath = join(root, 'workspace-n7-removed');
    result.errors.missingDirectory = await rejection(workspaces.create({ path: removedPath }));
    await mkdir(removedPath, { recursive: true });
    const removable = await workspaces.create({ path: removedPath });
    await workspaces.delete({ workspaceId: removable.workspace.workspaceId });
    result.errors.deletedWorkspace = await rejection(api.create({ workspaceId: removable.workspace.workspaceId }));

    // Cost of reading the workspace list through the controller baseline.
    const samples = [];
    for (let i = 0; i < 220; i++) {
      const start = performance.now();
      await baseline();
      if (i >= 20) samples.push(performance.now() - start);
    }
    result.baselineRead = stats(samples);
    result.finalWorkspaces = (await baseline()).items.length;
    return result;
  } finally {
    setScript(undefined);
  }
}
