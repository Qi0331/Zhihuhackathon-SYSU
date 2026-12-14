"use strict";
const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
function element(tag, value, cls) {
  const el = document.createElement(tag);
  el.textContent = value;
  if (cls) el.className = cls;
  return el;
}
function row(left, right) {
  const box = element("div", "", "row");
  box.append(element("span", left), element("span", right));
  return box;
}
const taskStates = {running:"运行中",accepted:"已受理",queued:"排队中",waiting_user:"等待你决定",completed:"已完成",failed:"失败",cancel_requested:"已申请取消",cancelled:"已取消",unknown:"状态未知"};
const dshStates = {restricted:"请在桌面选择已授权的工作会话",ok:"已连接",unconfigured:"尚未配置",unavailable:"无法读取插件",changing:"绑定正在切换",error:"读取失败"};
let mem = {status:"loading",notes:[]}, device = {}, dsh = {};
let selected = null, graph, signature, busy = false;
const effect = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 400;
function route() {
  const name = ["memory","sessions","space","devices"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "home";
  document.querySelectorAll("main section").forEach(s => s.hidden = s.id !== name);
  document.querySelectorAll("nav a").forEach(a => {
    if (a.hash === "#" + name) a.setAttribute("aria-current","page");
    else a.removeAttribute("aria-current");
  });
  if (name === "memory") drawGraph();
  if (name === "space") { spaceStatus(); spaceDocuments(); spaceReminders(); spaceCandidates(); }
}
function choose(id, focus) {
  selected = id;
  showNotes();
  if (!graph) return;
  if (localMode) drawGraph();
  graph.nodeCanvasObject(paintNode);
  const node = graph.graphData().nodes.find(n => n.id === selected);
  if (focus && Number.isFinite(node?.x)) { graph.centerAt(node.x,node.y,effect); graph.zoom(2,effect); }
}
function showNotes() {
  const term = $("search").value.trim().toLowerCase();
  const matches = mem.notes.filter(n => n.title.toLowerCase().includes(term));
  $("notes").replaceChildren(...matches.map(n => {
    const b = element("button",n.title,"note");
    b.setAttribute("aria-pressed",String(selected === n.id));
    b.onclick = () => choose(n.id,true);
    return b;
  }));
  if (!matches.length) text("notes", term ? "没有匹配的记忆" : memoryEmpty());
  const n = mem.notes.find(n => n.id === selected);
  const detail = $("detail");
  detail.replaceChildren();
  if (!n) {detail.textContent = "选择一条记忆查看详情"; return;}
  function field(label,value) {
    if (value) detail.append(element("small",label),element("div",value,"detailText"));
  }
  field("内容主题",topicsFor(n).join(" · "));
  field("当前表述",n.title); field("记录时间",n.time?.replace("T"," ").slice(0,19));
  if (n.atom !== n.title) field("原始事实",n.atom);
  field("来源原话",n.source);
  for (const h of n.history) field("关系记录", [h.at,h.relation].filter(Boolean).join(" · "));
}
function memoryEmpty() {
  return ({error:"存档读取失败",loading:"正在读取…",off:"记忆未启用",
    unavailable:"记忆服务忙或未连接，稍后自动重试"})[mem.status] || "暂无已保存的记忆";
}
let localMode = false, hover = null, neighbors = new Map();
const topicRules = [
  ["饮品", /饮品|饮料|咖啡|奶茶|乌龙茶|红茶|绿茶|普洱|喝.{0,4}茶|苏打水|气泡水|矿泉水|可乐|豆浆|果汁|牛奶|啤酒/],
  ["运动", /跑步|健身|游泳|骑行|羽毛球|篮球|瑜伽/],
  ["音乐", /吉他|钢琴|听歌|音乐|唱歌|乐队/],
  ["阅读", /读书|看书|小说|阅读|散文/],
  ["出行", /旅游|旅行|高铁|航班|自驾/]
];
function topicsFor(note) {
  const category = typeof note.category === "string" ? note.category.trim() : "";
  if (category && !["uncategorized","general","未分类"].includes(category.toLowerCase())) return [category];
  const content = note.title + " " + (note.atom || "");
  return topicRules.filter(([, pattern]) => pattern.test(content)).map(([name]) => name);
}
function buildMap() {
  const nodes = mem.notes.map(n => ({id:n.id, title:n.title}));
  const ids = new Set(nodes.map(n => n.id));
  const topics = new Map(), seen = new Set(), links = [];
  const connect = (a,b,topic) => {
    const key = JSON.stringify([a,b].sort());
    if (a === b || seen.has(key)) return;
    seen.add(key); links.push({source:a,target:b,topic});
  };
  for (const n of mem.notes) {
    for (const other of n.links) if (ids.has(other)) connect(n.id,other,false);
    if (!$("topics").checked) continue;
    for (const name of topicsFor(n)) {
      if (!topics.has(name)) {
        let id = "topic/" + name;
        while (ids.has(id)) id += "/";
        topics.set(name,id); nodes.push({id,title:name,topic:true});
      }
      connect(n.id,topics.get(name),true);
    }
  }
  neighbors = new Map(nodes.map(n => [n.id,new Set()]));
  for (const l of links) {
    neighbors.get(l.source).add(l.target); neighbors.get(l.target).add(l.source);
  }
  if (!localMode || !selected) return {nodes,links};
  const visible = new Set([selected,...(neighbors.get(selected) || [])]);
  return {nodes:nodes.filter(n => visible.has(n.id)),links:links.filter(l => visible.has(l.source) && visible.has(l.target))};
}
function paintNode(n,ctx,scale) {
  const active = n.id === selected;
  const near = !hover || hover === n.id || neighbors.get(hover)?.has(n.id);
  const r = n.topic ? 5 : Math.min(8, 4+Math.sqrt(neighbors.get(n.id)?.size || 0));
  ctx.save(); ctx.translate(n.x,n.y); ctx.globalAlpha = near ? 1 : .30;
  if (n.topic) {
    ctx.scale(1/scale,1/scale);
    ctx.font="600 15px system-ui";
    const labelWidth=ctx.measureText(n.title).width+32;
    ctx.fillStyle="#eef6f4";ctx.strokeStyle="#9abfb6";ctx.lineWidth=1;
    ctx.beginPath();ctx.roundRect(-labelWidth/2,-16,labelWidth,32,16);ctx.fill();ctx.stroke();
    ctx.fillStyle="#275e54";ctx.textAlign="center";ctx.textBaseline="middle";
    ctx.fillText(n.title,0,1);ctx.restore();return;
  }
  if (active) {
    ctx.beginPath();ctx.arc(0,0,r+4,0,Math.PI*2);
    ctx.strokeStyle="#b7a2ff";ctx.lineWidth=1/scale;ctx.stroke();
  }
  ctx.fillStyle=active ? "#7160aa" : "#8994ab";
  ctx.beginPath();
  ctx.arc(0,0,r,0,Math.PI*2);
  ctx.fill();
  if (scale>.55 || active || n.id===hover) {
    ctx.font=(12/scale)+"px system-ui";ctx.textAlign="center";
    const title=Array.from(n.title),label=title.length>15 ? title.slice(0,14).join("")+"…" : n.title;
    ctx.lineWidth=4/scale;ctx.strokeStyle="#ffffff";ctx.strokeText(label,0,r+17/scale);
    ctx.fillStyle="#323943";ctx.fillText(label,0,r+17/scale);
  }
  ctx.restore();
}
function drawGraph() {
  if ($("memory").hidden) return;
  const el = $("graph");
  if (!graph) {
    graph = new ForceGraph(el).backgroundColor("transparent").nodeLabel(() => "")
      .nodeCanvasObject(paintNode).nodeRelSize(7).linkWidth(1)
      .linkLineDash(l => l.topic ? [3,4] : null)
      .linkColor(l => !hover || l.source.id===hover || l.target.id===hover ? (l.topic ? "#94b4aa" : "#8b7eb5") : "#e6e9ec")
      .onNodeHover(n => {hover=n?.id;graph.nodeCanvasObject(paintNode);})
      .onNodeClick(n => {if (!n.topic) choose(n.id,true);})
      .cooldownTicks(85);
    graph.d3Force("link").distance(90);
    graph.d3Force("charge").strength(-330);
    new ResizeObserver(() => {
      if (el.clientWidth) graph.width(el.clientWidth).height(el.clientHeight);
    }).observe(el);
  }
  graph.width(el.clientWidth).height(el.clientHeight);
  const key = JSON.stringify([mem.notes.map(n => [n.id,n.title,n.atom,n.category,n.links]),$("topics").checked,localMode,localMode && selected]);
  if (key !== signature) {
    signature = key;hover=null;
    const model=buildMap();
    graph.graphData(model);
    graph.onEngineStop(() => {graph.zoomToFit(effect,55);graph.onEngineStop(()=>{});});
    text("mapCount",mem.notes.length+" 条记忆");
  }
  text("graphEmpty",mem.notes.length ? "" : memoryEmpty());
}
$("local").onclick = () => {
  localMode=!localMode;$("local").setAttribute("aria-pressed",String(localMode));drawGraph();
};
$("topics").onchange=drawGraph;
function sessionState(session) {
  if (session.pending_input === true) return "等待你在 DSH 处理";
  if (session.running === true) return "运行中";
  if (session.blank === true) return "空白会话";
  if (session.running === false) return "空闲";
  return "状态未知";
}
function showSessions() {
  const list = $("sessionList"), tasks = $("tasks");
  list.replaceChildren(); tasks.replaceChildren();
  if (dsh.status !== "ok") {
    list.textContent = "DSH 插件 · " + (dshStates[dsh.status] || "读取中");
    tasks.textContent = "连接插件后可查看任务"; return;
  }
  const term = $("sessionSearch").value.trim().toLowerCase();
  for (const s of dsh.items.filter(s => (s.title || s.session_id).toLowerCase().includes(term))) {
    list.append(row(s.title || s.session_id,(s.session_id === dsh.bound ? "当前绑定 · " : "") + sessionState(s)));
  }
  if (!list.children.length) list.textContent = term ? "没有匹配会话" : "暂无会话";
  for (const t of dsh.tasks) tasks.append(row(t.result_summary || t.task_id,taskStates[t.status] || "状态未知"));
  if (!tasks.children.length) {
    tasks.textContent = dsh.bound ? "小七还没有在这个会话提交任务" : "尚未绑定会话";
    if (device.desktop && dsh.bound) {
      tasks.append(element("p", "桌面直接发起的工作，请在 DSH 对应会话查看结果。等小七复述完，再说一次“确认执行”。说“取消”或超时都不会发出任务。", "muted"));
    }
  }
}
function showApproval(state) {
  const line = $("createPrompt");
  line.style.display = state ? "flex" : "none";
  line.hidden = !state;
  line.textContent = state === "waiting_answer"
    ? "小七正在等你确认 · 在验收工作区新建并绑定一个会话？请对小七说“确认执行”或“取消”。"
    : state === "reading_back" ? "即将新建并绑定一个验收会话，等小七复述结束后再回答。" : "";
}
function render() {
  showApproval(device.create_prompt);
  const current = dsh.items?.find(s => s.session_id === dsh.bound);
  text("current",dsh.status === "ok" ? current?.title || dsh.bound || "尚未绑定会话" : "等待连接 DSH");
  const attention = dsh.tasks?.find(t => t.status === "waiting_user");
  text("taskLine", attention || current?.pending_input ? "请在 DSH 查看待处理事项" :
    current ? "桌面会话" + sessionState(current) + " · 小七提交 " + dsh.tasks.length + " 个任务" :
    dsh.status === "ok" ? "尚未绑定会话" : "连接本机插件后，这里会显示当前任务与进展。");
  const primary = mem.notes.filter(n => n.role === "Primary");
  text("count",["ok","empty"].includes(mem.status) ? primary.length : "—");
  text("latest",primary[0]?.title || memoryEmpty());
  const pairs = [["桌面语音联动",device.desktop ? (device.reports ? "已连接" : "等待事件流") : "未接入桌面"],
    ["板端网关",device.ok ? "在线" : "无法连接"],
    ["小七设备",!device.ok ? "状态未知" : device.device == null ? "当前网关未上报" : device.device ? "已连接" : "未连接"],
    ["MOSS 语音",device.mode === "mock" ? "离线测试" : device.voice == null ? "状态未知" : device.voice ? "会话已建立" : "未建立"],
    ["DSH 插件",dshStates[dsh.status] || "读取中"],
    ["Qi Mem 模式",({local:"本地",deepseek:"DeepSeek",governed:"治理记忆",off:"未启用"})[device.memory] || "状态未知"]];
  $("quick").replaceChildren(...[pairs[0],pairs[1],pairs[3]].map(p => row(...p)));
  $("connections").replaceChildren(...pairs.map(p => row(...p)));
  if (!mem.notes.some(n => n.id === selected)) selected = mem.notes[0]?.id ?? null;
  showNotes();drawGraph();showSessions();
}
async function read(path,fallback) {
  try {
    const r = await fetch("/api/"+path,{headers:{"X-Qi-Workbench":"1"},signal:AbortSignal.timeout(12000)});
    if (!r.ok) throw Error();
    return await r.json();
  } catch {return fallback;}
}
let refreshPending = false;
async function refresh() {
  if (busy) { refreshPending = true; return; }
  busy=true; $("refresh").disabled=true;
  try {
    [mem,device,dsh] = await Promise.all([read("memory",{status:"error",notes:[]}),read("gateway",{}),read("sessions",{status:"error"})]);
    render();text("stamp","上次检查 "+new Date().toLocaleTimeString("zh-CN"));
  } finally {
    busy=false; $("refresh").disabled=false;
    if (refreshPending) { refreshPending=false; refresh(); }
  }
}
$("fit").onclick = () => graph?.zoomToFit(effect,35);
$("search").oninput = showNotes; $("sessionSearch").oninput = showSessions;
$("refresh").onclick = refresh; onhashchange = route;
text("today",new Intl.DateTimeFormat("zh-CN",{month:"long",day:"numeric",weekday:"long"}).format(new Date()));
const spaceApi = async (path, options = {}) => {
  const response = await fetch("/api/space" + path, { ...options, headers: { "X-Qi-Workbench":"1", ...(options.headers || {}) } });
  const result = await response.json();
  if (!response.ok || result.error) throw Error(result.error || "个人空间请求失败");
  return result;
};
const spaceNode = (tag, value, cls="") => element(tag, value, cls);
const spaceFileBody = file => new Promise((resolve, reject) => { if (!file || file.size > 5*1024*1024) return reject(Error("请选择不超过 5 MB 的资料")); const reader=new FileReader(); reader.onload=()=>resolve({filename:file.name,title:$("space-title").value.trim()||undefined,data_base64:String(reader.result).split(",")[1]}); reader.onerror=()=>reject(Error("无法读取文件")); reader.readAsDataURL(file); });
async function spaceStatus(){try{const s=await spaceApi("/api/status");text("spaceStatus",s.knowledge||s.reminders||s.candidates?"本机个人空间已连接":"个人空间服务未启用");}catch(e){text("spaceStatus",e.message);}}
async function spaceDocuments(){const box=$("space-documents-list");if(!box)return;box.replaceChildren();try{const r=await spaceApi("/api/knowledge");if(!r.documents.length){box.append(spaceNode("p","还没有资料。上传后即可检索原文","muted"));return;}for(const d of r.documents){const card=spaceNode("article","","space-item"),head=spaceNode("div","","space-item-head");head.append(spaceNode("strong",d.title),spaceNode("span",`v${d.version} · ${d.media_type}`,"muted"));const actions=spaceNode("div","","space-actions"),view=spaceNode("button","查看原文"),remove=spaceNode("button","删除");view.onclick=async()=>{const detail=await spaceApi(`/api/knowledge/${encodeURIComponent(d.document_id)}`);card.append(spaceNode("p",detail.content,"space-content"));};remove.onclick=async()=>{if(confirm(`删除“${d.title}”？`)){await spaceApi(`/api/knowledge/${encodeURIComponent(d.document_id)}`,{method:"DELETE"});spaceDocuments();}};actions.append(view,remove);card.append(head,actions);box.append(card);}}catch(e){box.append(spaceNode("p",e.message,"muted"));}}
$("space-upload").onsubmit=async e=>{e.preventDefault();try{await spaceApi("/api/knowledge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(await spaceFileBody($("space-file").files[0]))});e.target.reset();spaceDocuments();}catch(err){text("spaceStatus",err.message);}};
$("space-search").onsubmit=async e=>{e.preventDefault();const box=$("space-results");box.replaceChildren();try{const r=await spaceApi(`/api/knowledge/search?q=${encodeURIComponent($("space-query").value.trim())}`);for(const row of r.results){const item=spaceNode("div",`${row.content}\n${row.title} · ${row.chunk_id}`,"space-result");box.append(item);}if(!r.results.length)box.append(spaceNode("p","没有找到足够的原文证据","muted"));}catch(err){box.append(spaceNode("p",err.message,"muted"));}};
async function spaceReminders(){const box=$("space-reminders-list");if(!box)return;box.replaceChildren();try{const r=await spaceApi("/api/reminders");for(const item of r.reminders){const card=spaceNode("article","","space-item"),head=spaceNode("div","","space-item-head");head.append(spaceNode("strong",item.text),spaceNode("span",item.status,"muted"));card.append(head,spaceNode("p",item.display,"muted"));if(item.status==="pending_confirmation"){const b=spaceNode("button","确认并启用");b.onclick=async()=>{await spaceApi(`/api/reminders/${item.id}/confirm`,{method:"POST"});spaceReminders();};card.append(b);}box.append(card);}if(!r.reminders.length)box.append(spaceNode("p","当前没有活动提醒。","muted"));}catch(e){box.append(spaceNode("p",e.message,"muted"));}}
$("space-reminder").onsubmit=async e=>{e.preventDefault();const local=$("space-reminder-time").value;const d=new Date(local),m=-d.getTimezoneOffset(),sign=m>=0?"+":"-",a=Math.abs(m),due=`${local}:00${sign}${String(Math.floor(a/60)).padStart(2,"0")}:${String(a%60).padStart(2,"0")}`;try{await spaceApi("/api/reminders",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:$("space-reminder-text").value.trim(),due_at:due})});e.target.reset();spaceReminders();}catch(err){text("spaceStatus",err.message);}};
async function spaceCandidates() {
  const box = $("space-candidates-list");
  if (!box) return;
  box.replaceChildren();
  try {
    const r = await spaceApi("/api/candidates");
    if (!r.enabled || !r.candidates.length) {
      box.append(spaceNode("p",r.enabled ? "暂无待确认记忆" : "新版记忆治理尚未启用。","muted"));
      return;
    }
    for (const item of r.candidates) {
      const card = spaceNode("article","","space-item");
      const yes = spaceNode("button","确认记住"), no = spaceNode("button","不要记住");
      const error = spaceNode("p","","muted");
      async function decide(action) {
        yes.disabled = no.disabled = true;
        try {
          await spaceApi(`/api/candidates/${encodeURIComponent(item.id)}/${action}`,{method:"POST"});
          await Promise.all([spaceCandidates(),refresh()]);
        } catch (e) {
          error.textContent = e.message;
          yes.disabled = no.disabled = false;
        }
      }
      yes.onclick = () => decide("confirm");
      no.onclick = () => decide("reject");
      card.append(spaceNode("strong",item.content),spaceNode("p",item.reason || "未提供提取理由","muted"),yes,no,error);
      box.append(card);
    }
  } catch (e) { box.append(spaceNode("p",e.message,"muted")); }
}
document.querySelectorAll(".spaceTab").forEach(tab=>tab.onclick=()=>{document.querySelectorAll(".spaceTab").forEach(t=>t.classList.toggle("active",t===tab));document.querySelectorAll(".spacePanel").forEach(p=>p.classList.toggle("active",p.id==="space-"+tab.dataset.spaceTab));});
$("space-refresh-docs").onclick=spaceDocuments;$("space-refresh-reminders").onclick=spaceReminders;
route(); refresh();setInterval(() => {if (!document.hidden) refresh();},6000);

