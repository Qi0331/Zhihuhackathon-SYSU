export const guidanceEntries = (task) => Object.values(task.guidance ?? {});
export const waitingGuidance = (task) => guidanceEntries(task).some(({ phase }) => phase === 'pending');

export function guidanceView(task, guide) {
  return { task_id: task.task_id, session_id: task.session_id, guidance_id: guide.id,
    delivery: guide.delivery, status: 'accepted', task_status: task.status, binding_version: guide.bindingVersion };
}

export function acknowledgeGuidance(store, task, guide) {
  const entry = store.request(guide.key);
  if (!entry || entry.response) return;
  store.saveRequest(guide.key, { ...entry, response: { data: guidanceView(task, guide) } });
}

export const cancelView = (task) => ({ task_id: task.task_id, status: 'cancel_requested' });
