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
const dshStates = {ok:"已连接",unconfigured:"尚未配置",unavailable:"无法读取插件",changing:"绑定正在切换",error:"读取失败"};
let mem = {status:"loading",notes:[]}, device = {}, dsh = {};
let selected = null, graph, signature, busy = false;
const effect = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 400;
function route() {
  const name = ["memory","sessions","devices"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "home";
  document.querySelectorAll("main section").forEach(s => s.hidden = s.id !== name);
  document.querySelectorAll("nav a").forEach(a => {
    if (a.hash === "#" + name) a.setAttribute("aria-current","page");
    else a.removeAttribute("aria-current");
  });
  if (name === "memory") drawGraph();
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
  field("当前表述",n.title); field("记录时间",n.time?.replace("T"," ").slice(0,19));
  if (n.atom !== n.title) field("原始事实",n.atom);
  field("来源原话",n.source);
  for (const h of n.history) field("关系记录", [h.at,h.relation].filter(Boolean).join(" · "));
}
function memoryEmpty() {
  return ({error:"存档读取失败",loading:"正在读取…"})[mem.status] || "暂无已保存的记忆";
}
let localMode = false, hover = null, neighbors = new Map();
const dayPrefix = "date/";
function dayOf(time) {
  const match = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(time || "");
  return match && match.slice(1).join("-");
}
function buildMap() {
  const nodes = mem.notes.map(n => ({id:n.id, title:n.title}));
  const ids = new Set(nodes.map(n => n.id));
  const days = new Map(), seen = new Set(), links = [];
  const connect = (a,b,calendar) => {
    const key = JSON.stringify([a,b].sort());
    if (a === b || seen.has(key)) return;
    seen.add(key); links.push({source:a,target:b,calendar});
  };
  for (const n of mem.notes) {
    for (const other of n.links) if (ids.has(other)) connect(n.id,other,false);
    const day = dayOf(n.time);
    if ($("dates").checked && day) {
      if (!days.has(day)) {
        let id = dayPrefix + day;
        while (ids.has(id)) id += "/";
        days.set(day,id); nodes.push({id,title:day,calendar:true});
      }
      connect(n.id,days.get(day),true);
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
  const r = n.calendar ? 5 : Math.min(8, 4+Math.sqrt(neighbors.get(n.id)?.size || 0));
  ctx.save(); ctx.translate(n.x,n.y); ctx.globalAlpha = near ? 1 : .30;
  if (active) {
    ctx.beginPath();ctx.arc(0,0,r+4,0,Math.PI*2);
    ctx.strokeStyle="#b7a2ff";ctx.lineWidth=1/scale;ctx.stroke();
  }
  ctx.fillStyle=n.calendar ? "#66caba" : active ? "#c5adff" : "#b5b5c9";
  ctx.beginPath();
  if (n.calendar) {ctx.moveTo(0,-r-1);ctx.lineTo(r+1,0);ctx.lineTo(0,r+1);ctx.lineTo(-r-1,0);ctx.closePath();}
  else ctx.arc(0,0,r,0,Math.PI*2);
  ctx.fill();
  if (scale>.55 || active || n.id===hover) {
    ctx.font=(12/scale)+"px system-ui";ctx.textAlign="center";
    const title=Array.from(n.title),label=title.length>15 ? title.slice(0,14).join("")+"…" : n.title;
    ctx.lineWidth=4/scale;ctx.strokeStyle="#22232c";ctx.strokeText(label,0,r+17/scale);
    ctx.fillStyle=n.calendar ? "#9adacf" : "#ebe8f5";ctx.fillText(label,0,r+17/scale);
  }
  ctx.restore();
}
function drawGraph() {
  if ($("memory").hidden) return;
  const el = $("graph");
  if (!graph) {
    graph = new ForceGraph(el).backgroundColor("transparent").nodeLabel(() => "")
      .nodeCanvasObject(paintNode).nodeRelSize(7).linkWidth(1)
      .linkLineDash(l => l.calendar ? [3,4] : null)
      .linkColor(l => !hover || l.source.id===hover || l.target.id===hover ? (l.calendar ? "#59827f" : "#a598c5") : "#44444d")
      .onNodeHover(n => {hover=n?.id;graph.nodeCanvasObject(paintNode);})
      .onNodeClick(n => {if (!n.calendar) choose(n.id,true);})
      .cooldownTicks(85);
    graph.d3Force("link").distance(90);
    graph.d3Force("charge").strength(-330);
    new ResizeObserver(() => {
      if (el.clientWidth) graph.width(el.clientWidth).height(el.clientHeight);
    }).observe(el);
  }
  graph.width(el.clientWidth).height(el.clientHeight);
  const key = JSON.stringify([mem.notes.map(n => [n.id,n.title,n.time,n.links]),$("dates").checked,localMode,localMode && selected]);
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
$("dates").onchange=drawGraph;
function showSessions() {
  const list = $("sessionList"), tasks = $("tasks");
  list.replaceChildren(); tasks.replaceChildren();
  if (dsh.status !== "ok") {
    list.textContent = "DSH 插件 · " + (dshStates[dsh.status] || "读取中");
    tasks.textContent = "连接插件后可查看任务"; return;
  }
  const term = $("sessionSearch").value.trim().toLowerCase();
  for (const s of dsh.items.filter(s => (s.title || s.session_id).toLowerCase().includes(term))) {
    list.append(row(s.title || s.session_id,s.session_id === dsh.bound ? "当前绑定" : s.running ? "运行中" : "空闲"));
  }
  if (!list.children.length) list.textContent = term ? "没有匹配会话" : "暂无会话";
  for (const t of dsh.tasks) tasks.append(row(t.result_summary || t.task_id,taskStates[t.status] || "状态未知"));
  if (!tasks.children.length) tasks.textContent = dsh.bound ? "暂无已记录任务" : "尚未绑定会话";
}
function render() {
  const current = dsh.items?.find(s => s.session_id === dsh.bound);
  text("current",dsh.status === "ok" ? current?.title || dsh.bound || "尚未绑定会话" : "等待连接 DSH");
  const attention = dsh.tasks?.find(t => t.status === "waiting_user");
  text("taskLine",attention ? "有任务等待你决定" : dsh.status === "ok" ? "本次读取到 "+dsh.tasks.length+" 个绑定任务" : "连接本机插件后，这里会显示当前任务与进展。");
  const primary = mem.notes.filter(n => n.role === "Primary");
  text("count",mem.status === "error" ? "—" : primary.length);
  text("latest",primary[0]?.title || memoryEmpty());
  const pairs = [["板端网关",device.ok ? "在线" : "无法连接"],
    ["小七设备",!device.ok ? "状态未知" : device.device == null ? "当前网关未上报" : device.device ? "已连接" : "未连接"],
    ["MOSS 语音",device.mode === "mock" ? "离线测试" : device.voice == null ? "状态未知" : device.voice ? "会话已建立" : "未建立"],
    ["DSH 插件",dshStates[dsh.status] || "读取中"],
    ["Qi Mem 模式",({local:"本地",deepseek:"DeepSeek",off:"未启用"})[device.memory] || "状态未知"]];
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
async function refresh() {
  if (busy) return;
  busy=true; $("refresh").disabled=true;
  try {
    [mem,device,dsh] = await Promise.all([read("memory",{status:"error",notes:[]}),read("gateway",{}),read("sessions",{status:"error"})]);
    render();text("stamp","上次检查 "+new Date().toLocaleTimeString("zh-CN"));
  } finally {busy=false;$("refresh").disabled=false;}
}
$("fit").onclick = () => graph?.zoomToFit(effect,35);
$("search").oninput = showNotes; $("sessionSearch").oninput = showSessions;
$("refresh").onclick = refresh; onhashchange = route;
text("today",new Intl.DateTimeFormat("zh-CN",{month:"long",day:"numeric",weekday:"long"}).format(new Date()));
route(); refresh();setInterval(() => {if (!document.hidden) refresh();},6000);

