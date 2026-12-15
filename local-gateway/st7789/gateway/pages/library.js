// The gateway and workbench share this UI. Keep the credential in this page only.
(() => {
  "use strict";
  const root = document.getElementById("qi-library");
  const prefix = root.dataset.prefix;
  const node = (tag, text = "", cls = "") => {
    const el = document.createElement(tag);
    el.textContent = text;
    el.className = cls;
    return el;
  };
  const group = (...items) => {
    const row = node("div", "", "lib-row");
    row.append(...items);
    return row;
  };
  const button = (text, action, cls = "") => {
    const b = node("button", text, cls);
    b.type = "button";
    b.onclick = () => perform(action);
    return b;
  };
  const input = (placeholder, type = "text") => {
    const el = node("input");
    el.type = type;
    el.placeholder = placeholder;
    el.setAttribute("aria-label", placeholder);
    el.autocomplete = "off";
    el.required = true;
    if (type === "file") el.accept = ".txt,.md,.markdown,.pdf,.docx";
    return el;
  };
  const form = (items, text, action) => {
    const el = node("form", "", "lib-row");
    const submit = node("button", text, "lib-primary");
    el.append(...items, submit);
    el.onsubmit = e => { e.preventDefault(); perform(action); };
    return el;
  };
  const status = node("div", "", "lib-status");
  status.setAttribute("role", "status");
  const panel = node("div");
  root.append(status, panel);
  let token, state, busy = false, tab = "我的资料", spaceId, targetKey;

  async function perform(action) {
    if (busy) return;
    busy = true;
    panel.inert = true;
    status.textContent = "";
    try { await action(); }
    catch (e) {
      status.textContent = e.message || "操作失败，请刷新核对。";
      status.scrollIntoView({block: "nearest"});
    } finally { busy = false; panel.inert = false; }
  }

  async function api(path, method = "GET", body) {
    const headers = {Authorization: "Bearer " + token, "Content-Type": "application/json"};
    if (prefix) headers["X-Qi-Workbench"] = "1";
    if (method === "PUT" || method === "DELETE") headers["If-Match"] = String(state.revision);
    const res = await fetch(prefix + "/api/knowledge" + path, {
      headers, method, body: JSON.stringify(body), cache: "no-store", redirect: "error"
    }).catch(() => { throw Error("连接中断，操作结果未知。请刷新核对后再操作。"); });
    if (res.status === 401) {
      lock();
      throw Error("管理凭证无效，请重新输入。");
    }
    const data = await res.json().catch(() => {
      if (res.ok) throw Error("未收到完整结果，请刷新核对。");
      return {};
    });
    if (!res.ok) throw Error(data.error || "资料管理未连接，请检查两端的凭证配置与网关状态。");
    if (!res.headers.get("Content-Type")?.startsWith("application/json"))
      throw Error("未收到有效结果，请刷新核对。");
    return data;
  }

  function lock() {
    token = state = null;
    status.textContent = "";
    const key = input("资料管理凭证", "password");
    panel.replaceChildren(node("h3", "解锁本机资料库"),
      node("p", "凭证来自本机独立的资料管理文件。刷新页面后需重新输入。"),
      form([key], "解锁资料库", async () => {
        token = key.value.trim();
        key.value = "";
        await refresh();
      }));
  }
  async function refresh(message = "") {
    state = await api("/spaces");
    draw();
    status.textContent = message;
  }
  async function save(action, fields, message = "已保存。") {
    status.textContent = "正在保存，尚未确认授权变更。";
    const result = await api("/spaces", "POST", {action, revision: state.revision, ...fields});
    if (result.space_id) spaceId = result.space_id;
    await refresh(message);
  }
  const revoked = "已保存。新查询按最新授权检查，已放行的摘录和会话历史无法收回。";
  const docName = d => d.title + " · v" + d.version + " · " + d.document_id.slice(0, 8);
  const spaceName = s => s.name + " · " + s.space_id.slice(0, 6);
  const spacesFor = id => state.spaces.filter(s => state.members.some(m =>
    m.document_id === id && m.space_id === s.space_id));
  const workspaceKey = w => JSON.stringify([w.host_id, w.workspace_id]);
  const grantsFor = w => new Set(state.grants.filter(g => workspaceKey(g) === workspaceKey(w)).map(g => g.space_id));
  function targets() {
    const result = new Map();
    for (const [workspace_id, title] of Object.entries(state.workspaces || {})) {
      const row = {workspace_id, host_id: state.host_id, title, online: true};
      result.set(workspaceKey(row), row);
    }
    for (const g of state.grants) {
      if (!result.has(workspaceKey(g))) result.set(workspaceKey(g), {...g, title: "离线或已移除"});
    }
    return [...result.values()];
  }
  const targetName = w => w.title + " · " + w.workspace_id + " @" + w.host_id.slice(0, 8);
  const readers = spaces => targets().filter(w => spaces.some(s => grantsFor(w).has(s.space_id)));
  const names = rows => rows.map(targetName).join("、") || "无";
  function draw() {
    const tabs = group();
    for (const title of ["我的资料", "知识空间", "工作区授权"]) {
      const b = button(title, () => { tab = title; draw(); });
      b.setAttribute("aria-pressed", tab === title);
      tabs.append(b);
    }
    panel.replaceChildren(group(tabs, group(button("刷新", () => refresh()), button("锁定", lock))),
      node("p", "仅用合成资料验证。文档中的路径会随摘录、标题或章节名进入 MOSS 或 DSH 模型与会话历史，撤权无法收回已交付内容。"));
    if (tab === "我的资料") documents();
    else if (tab === "知识空间") spaces();
    else grants();
  }

  async function fileBody(file) {
    if (!file || file.size > 5 * 1024 * 1024) throw Error("请选择不超过 5 MB 的资料。");
    const reader = new FileReader();
    return new Promise((resolve, reject) => {
      reader.onerror = () => reject(Error("无法读取文件。"));
      reader.onload = () => resolve({filename: file.name, data_base64: reader.result.split(",")[1]});
      reader.readAsDataURL(file);
    });
  }
  function documents() {
    const file = input("选择文件", "file"), title = input("标题（可选）");
    title.required = false;
    const query = input("搜索本人资料原文", "search"), hits = node("div");
    panel.append(node("h3", "导入私人资料"),
      node("p", "支持 TXT、Markdown、文本型 PDF 和 DOCX，单份最多 5 MB。上传后仅本人可见。"),
      form([file, title], "上传并建立索引", async () => {
        status.textContent = "正在建立索引…";
        await api("", "POST", {...await fileBody(file.files[0]), title: title.value.trim() || undefined});
        await refresh("已上传。可在知识空间中添加这份资料。");
      }),
      form([query], "查找原文", async () => {
        hits.replaceChildren();
        const {results} = await api("/search?q=" + encodeURIComponent(query.value.trim()));
        if (!results.length) hits.append(node("p", "没有找到可核对的原文。"));
        for (const row of results) {
          const l = row.location;
          const place = l.page ? "第 " + l.page + " 页" : l.paragraph ? "第 " + l.paragraph + " 段"
            : l.start_line ? "第 " + l.start_line + "–" + l.end_line + " 行" : "";
          hits.append(node("strong", [row.title, l.section, place].filter(Boolean).join(" · ")), node("pre", row.content));
        }
      }), hits, node("h3", "本人资料 · " + state.documents.length));
    for (const d of state.documents) {
      const member = spacesFor(d.document_id), via = readers(member);
      const path = "/" + encodeURIComponent(d.document_id);
      const detail = node("div"), row = node("div", "", "lib-item");
      const impact = "\n涉及工作区　" + names(via);
      row.append(node("strong", docName(d)), node("p", member.map(spaceName).join("、") || "未加入空间"),
        node("p", via.length ? "已授权　" + names(via) : "仅本人可见"),
        group(button("查看原文", async () => detail.replaceChildren(node("pre", (await api(path)).content))),
          button("替换版本", () => {
            const next = input("选择新版本", "file");
            detail.replaceChildren(node("p", "替换后，所有获授权工作区均可查阅新版。" + impact),
              form([next], "确认替换", async () => {
                await api(path, "PUT", await fileBody(next.files[0]));
                await refresh("已替换，旧版已失效。");
              }));
          }),
          button("删除原文件", async () => {
            if (!confirm("删除原文件、全部空间成员关系和检索索引？\n" + docName(d) + impact)) return;
            await api(path, "DELETE");
            await refresh(revoked);
          }, "lib-danger")), detail);
      panel.append(row);
    }
  }

  function select(label, rows, key, name, active, change) {
    const el = node("select");
    el.setAttribute("aria-label", label);
    for (const row of rows) el.add(new Option(name(row), key(row)));
    if (rows.some(r => key(r) === active)) el.value = active;
    el.onchange = () => { change(el.value); draw(); };
    panel.append(group(node("strong", label), el));
    return rows.find(r => key(r) === el.value);
  }
  function spaces() {
    const create = input("新空间名称");
    panel.append(form([create], "新建空间", () => save("create", {name: create.value})));
    if (!state.spaces.length) return panel.append(node("p", "新建空间后，可将本人资料加入一个或多个空间。"));
    const s = select("选择空间", state.spaces, s => s.space_id, spaceName, spaceId, id => spaceId = id);
    const space_id = spaceId = s.space_id;
    const affected = readers([s]);
    const rename = input("空间名称");
    rename.value = s.name;
    panel.append(form([rename], "保存改名", () => save("rename", {space_id, name: rename.value})),
      node("p", "授权工作区　" + names(affected)), node("h3", "空间成员"),
      node("p", "移出空间保留个人文件。加入后，已授权工作区可以检索这份资料。"));
    const impacts = [];
    for (const d of state.documents) {
      const member = spacesFor(d.document_id);
      const inside = member.includes(s);
      const other = readers(member.filter(x => x !== s)).map(workspaceKey);
      const changed = affected.filter(w => !other.includes(workspaceKey(w)));
      const retained = affected.filter(w => other.includes(workspaceKey(w)));
      const info = (inside ? "失去访问　" : "新增访问　") + names(changed) +
        (retained.length ? "\n仍可通过其他空间访问　" + names(retained) : "");
      if (inside) impacts.push(docName(d) + "\n" + info);
      const action = inside ? "移出空间" : "加入空间";
      const row = node("div", "", "lib-item");
      row.append(group(node("strong", docName(d)), button(action, () => {
        if (confirm(action + "？\n" + docName(d) + "\n" + info))
          return save(inside ? "remove" : "add", {space_id, document_id: d.document_id}, revoked);
      })), node("p", (inside ? "移出后" : "加入后") + info));
      panel.append(row);
    }
    panel.append(button("删除空间", () => {
      if (confirm("删除空间「" + spaceName(s) + "」及授权？所有个人文件保留。\n涉及工作区　" + names(affected) + "\n" + impacts.join("\n")))
        return save("delete", {space_id}, revoked);
    }, "lib-danger"));
  }
  function grants() {
    const rows = targets();
    if (!state.workspaces) panel.append(node("p", "宿主离线或未配置。可撤销原授权，恢复连接后刷新才能新增。"));
    if (!rows.length) return panel.append(node("p", "暂无工作区，请在 DSH 创建后刷新。"));
    const w = select("授权工作区", rows, workspaceKey, targetName, targetKey, k => targetKey = k);
    targetKey = workspaceKey(w);
    const before = grantsFor(w), draft = new Set(before);
    const columns = node("div", "", "lib-columns"), choices = node("div"), impact = node("div", "", "lib-impact");
    choices.append(node("h3", "选择知识空间"), node("p", "包含今后加入的资料和替换后的新版。"));
    if (!state.spaces.length) choices.append(node("p", "请先新建知识空间。"));
    const saveGrants = button("保存授权", () => save("grants", {
      workspace_id: w.workspace_id, host_id: w.host_id, space_ids: [...draft]
    }, revoked), "lib-primary");
    function preview() {
      impact.replaceChildren(node("h3", "保存后的访问范围"));
      const changed = state.spaces.some(s => before.has(s.space_id) !== draft.has(s.space_id));
      saveGrants.disabled = !changed;
      if (changed) impact.append(node("p", "尚未保存，旧授权仍有效。"));
      let count = 0;
      for (const d of state.documents) {
        const via = spacesFor(d.document_id);
        const had = via.some(s => before.has(s.space_id));
        const paths = via.filter(s => draft.has(s.space_id));
        if (!had && !paths.length) continue;
        count++;
        const type = !had ? "新增" : paths.length ? "仍可访问" : "失去访问";
        const line = node("div", "", "lib-item");
        line.append(node("strong", type + "　" + docName(d), !paths.length ? "lib-danger" : ""),
          node("p", paths.map(spaceName).join(" ＋ ") || "没有其他授权路径"));
        impact.append(line);
      }
      if (!count) impact.append(node("p", "没有可访问的资料。"));
    }
    for (const s of state.spaces) {
      const check = input(spaceName(s), "checkbox"), label = node("label");
      check.checked = draft.has(s.space_id);
      check.disabled = !w.online && !check.checked;
      check.onchange = () => {
        if (check.checked) draft.add(s.space_id);
        else draft.delete(s.space_id);
        preview();
      };
      label.append(check, node("span", spaceName(s)));
      choices.append(label);
    }
    const clear = button("全部取消勾选", () => {
      for (const item of choices.querySelectorAll("input")) item.checked = false;
      draft.clear();
      preview();
    });
    choices.append(group(clear, saveGrants));
    columns.append(choices, impact);
    panel.append(columns);
    preview();
  }
  lock();
})();
