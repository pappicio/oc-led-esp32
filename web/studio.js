/* OC WLED Studio: page logic. The project (steps) is the source; render.js compiles and simulates it. */
(function () {
  "use strict";
  const S = window.OCStudio;
  const $ = id => document.getElementById(id);

  /* step types offered to the user, with the fields each one shows */
  const KINDS = {
    solid:    { label: "Solid colour",     fields: ["color"] },
    gradient: { label: "Gradient",         fields: ["colors", "scale", "speed"] },
    rainbow:  { label: "Rainbow",          fields: ["scale", "speed"] },
    breathe:  { label: "Breathe",          fields: ["color", "period_s", "floor"] },
    flash:    { label: "Flash / strobe",   fields: ["color", "hz", "duty"] },
    chase:    { label: "Chase (comet)",    fields: ["colors", "speed", "width", "count", "bounce", "link"] },
    sparkle:  { label: "Sparkle",          fields: ["colors", "density", "speed"] },
    fill:     { label: "Fill (progress)",  fields: ["colors"] },
    wait:     { label: "Wait (nothing)",   fields: [] },
  };
  const FIELD = {
    speed:    { label: "speed", min: 0, max: 10, step: 0.05 },
    scale:    { label: "repeats", min: 0.1, max: 20, step: 0.1 },
    width:    { label: "width (LEDs)", min: 1, max: 200, step: 1 },
    count:    { label: "comets", min: 1, max: 16, step: 1 },
    period_s: { label: "period s", min: 0.2, max: 60, step: 0.1 },
    floor:    { label: "min %", min: 0, max: 100, step: 1 },
    hz:       { label: "flashes/s", min: 0.1, max: 20, step: 0.1 },
    duty:     { label: "on %", min: 1, max: 99, step: 1 },
    density:  { label: "density %", min: 1, max: 100, step: 1 },
  };
  const DEFAULTS = {
    solid: { color: "#ff3b30" },
    gradient: { colors: ["#ff3b30", "#0a84ff"], scale: 1, speed: 0.2 },
    rainbow: { scale: 1, speed: 0.15 },
    breathe: { color: "#0a84ff", period_s: 2, floor: 10 },
    flash: { color: "#ffffff", hz: 4, duty: 30 },
    chase: { colors: ["#ffd60a", "#ff3b30"], speed: 0.5, width: 6, count: 1, bounce: false, link: "same" },
    sparkle: { colors: ["#ffffff", "#0a84ff"], density: 15, speed: 1 },
    fill: { colors: ["#34c759", "#0a84ff"] },
    wait: {},
  };
  const TARGETS = [["all", "All"], ["x1", "X1"], ["y", "Y"], ["x2", "X2"], ["x1+x2", "X1+X2"]];
  const STATE_LABEL = { idle: "Idle", heating: "Heating", ready: "Ready", printing: "Printing", paused: "Paused",
    complete: "Complete", cancelled: "Cancelled", cooldown: "Cooldown", error: "Error" };

  /* fallback geometry until oc-wled answers: the stock C (22 + 21 + 22 LEDs) */
  const FALLBACK_CFG = { wled: { led_count: 65 }, states: { printing: { segments_enabled: true, reverse_x: false, reverse_y: false,
    segments: { x1: { enabled: true, start: 0, count: 22 }, y: { enabled: true, start: 22, count: 21 }, x2: { enabled: true, start: 43, count: 22 } } } } };

  let cfg = FALLBACK_CFG, cfgLive = false, states = Object.keys(STATE_LABEL);
  let project = newProject(), effect = S.compile(project);
  let playing = true, now = 0, lastTs = 0, dragFrom = -1;

  function newProject() {
    return { format: "oc-wled-studio/1", name: "My sequence", author: "", description: "", effect_id: "",
      background: { enabled: false, color: "#200000", brightness: 20 },
      steps: [
        step("solid", { target: "x1", color: "#ff3b30", duration: 1, fade: 0.2 }),
        step("solid", { target: "y", color: "#ffd60a", duration: 1, fade: 0.2 }),
        step("solid", { target: "x2", color: "#34c759", duration: 1, fade: 0.2 }),
        step("chase", { target: "all", duration: 3 }),
      ] };
  }
  function step(type, extra) {
    return Object.assign({ type, target: "all", duration: 2, fade: 0, with_previous: false, brightness: 100,
      reverse: false, blend: "replace" }, JSON.parse(JSON.stringify(DEFAULTS[type] || {})), extra || {});
  }

  /* ----- helpers */
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (k === "class") e.className = v;
      else if (k === "value") e.value = v;
      else if (k === "checked") e.checked = !!v;
      else e.setAttribute(k, v === true ? "" : v);
    }
    for (const k of kids) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
    return e;
  }
  let toastTimer = 0;
  function toast(msg, bad) {
    const t = $("toast");
    t.textContent = msg;
    t.className = "show" + (bad ? " bad" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = ""), bad ? 6000 : 2500);
  }
  async function api(path, body) {
    const r = await fetch(path, body === undefined ? { cache: "no-store" } : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || ("HTTP " + r.status));
    return d;
  }
  const store = {
    get() { try { return JSON.parse(localStorage.getItem("oc-wled-studio") || "null"); } catch (_) { return null; } },
    set(p) { try { localStorage.setItem("oc-wled-studio", JSON.stringify(p)); } catch (_) { /* preview tabs */ } },
  };
  const slug = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "sequence";
  const stepColor = s => (s.type === "wait" ? "#475569" : s.type === "rainbow" ? "#bf5af2" : (s.colors && s.colors[0]) || s.color || "#3487e8");

  /* ----- project changes */
  function changed(redraw) {
    effect = S.compile(project);
    const used = effect.layers.length;
    $("count").textContent = `${used} / ${S.MAX_LAYERS} layers · ${effect.duration_s.toFixed(2)} s`;
    $("addStep").disabled = used >= S.MAX_LAYERS;
    store.set(project);
    if (redraw) renderSteps();
    else updateWhen();
  }

  function renderHeader() {
    $("name").value = project.name || "";
    $("author").value = project.author || "";
    $("description").value = project.description || "";
    const bg = project.background || (project.background = { enabled: false, color: "#200000", brightness: 20 });
    $("bgOn").checked = !!bg.enabled;
    $("bgColor").value = bg.color || "#200000";
    $("bgBri").value = bg.brightness ?? 20;
    $("effectId").textContent = project.effect_id ? `saved as ${project.effect_id}` : "not saved yet";
    renderAssigned();
  }

  function numberField(s, key) {
    const f = FIELD[key];
    return el("label", {}, f.label, el("input", { type: "number", min: f.min, max: f.max, step: f.step, value: s[key],
      oninput: e => { const v = parseFloat(e.target.value); if (!isNaN(v)) { s[key] = v; changed(); } } }));
  }

  function colorsField(s) {
    const box = el("span", { class: "colors" });
    if (!Array.isArray(s.colors) || !s.colors.length) s.colors = ["#ffffff"];
    s.colors.forEach((c, k) => box.append(el("input", { type: "color", value: c, title: `colour ${k + 1}`,
      oninput: e => { s.colors[k] = e.target.value; changed(); paintStripe(s, e.target); } })));
    if (s.colors.length < 6) box.append(el("button", { class: "small", title: "add colour",
      onclick: () => { s.colors.push(s.colors[s.colors.length - 1]); changed(true); } }, "+"));
    if (s.colors.length > 1) box.append(el("button", { class: "small", title: "remove colour",
      onclick: () => { s.colors.pop(); changed(true); } }, "−"));
    return el("label", {}, "colours", box);
  }
  function paintStripe(s, input) {
    const card = input.closest(".step");
    if (card) card.style.setProperty("--step", stepColor(s));
  }

  function renderSteps() {
    const box = $("steps");
    box.textContent = "";
    const tm = S.timing(project);
    project.steps.forEach((s, k) => {
      const kind = KINDS[s.type] || KINDS.solid;
      const card = el("div", { class: "step", draggable: "true", "data-k": k });
      card.style.setProperty("--step", stepColor(s));
      card.addEventListener("dragstart", e => { dragFrom = k; card.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; });
      card.addEventListener("dragend", () => { card.classList.remove("dragging"); dragFrom = -1; });
      card.addEventListener("dragover", e => { e.preventDefault(); card.classList.add("over"); });
      card.addEventListener("dragleave", () => card.classList.remove("over"));
      card.addEventListener("drop", e => {
        e.preventDefault();
        card.classList.remove("over");
        if (dragFrom < 0 || dragFrom === k) return;
        const [m] = project.steps.splice(dragFrom, 1);
        project.steps.splice(k, 0, m);
        changed(true);
      });
      const type = el("select", { onchange: e => {
        const t = e.target.value;
        Object.assign(s, JSON.parse(JSON.stringify(DEFAULTS[t])), { type: t });
        changed(true);
      } }, ...Object.entries(KINDS).map(([v, d]) => el("option", { value: v }, d.label)));
      type.value = s.type in KINDS ? s.type : "solid";
      const head = el("div", { class: "step-head" },
        el("span", { class: "grip", title: "drag to move" }, "⋮⋮"),
        el("span", { class: "num" }, String(k + 1)),
        type,
        el("label", { title: "start together with the step above" },
          el("input", { type: "checkbox", checked: k > 0 && s.with_previous, disabled: k === 0,
            onchange: e => { s.with_previous = e.target.checked; changed(); } }), "with previous"),
        el("span", { class: "when", "data-when": k }, `${tm.steps[k].start.toFixed(2)} → ${tm.steps[k].end.toFixed(2)} s`),
        el("button", { class: "small", title: "up", disabled: k === 0, onclick: () => move(k, -1) }, "↑"),
        el("button", { class: "small", title: "down", disabled: k === project.steps.length - 1, onclick: () => move(k, 1) }, "↓"),
        el("button", { class: "small", title: "duplicate", onclick: () => { project.steps.splice(k + 1, 0, JSON.parse(JSON.stringify(s))); changed(true); } }, "⧉"),
        el("button", { class: "small danger", title: "delete", onclick: () => { project.steps.splice(k, 1); changed(true); } }, "✕"));
      const body = el("div", { class: "step-body" });
      body.append(el("label", {}, "seconds", el("input", { type: "number", min: 0.1, max: 600, step: 0.1, value: s.duration,
        oninput: e => { const v = parseFloat(e.target.value); if (v > 0) { s.duration = v; changed(); } } })));
      if (s.type !== "wait") {
        const tg = el("span", { class: "targets" });
        for (const [v, label] of TARGETS)
          tg.append(el("button", { class: s.target === v ? "on" : null, title: v === "all" ? "the whole strip" : `segment ${label}`,
            onclick: () => { s.target = v; changed(true); } }, label));
        body.append(tg);
        for (const f of kind.fields) {
          if (f === "color") body.append(el("label", {}, "colour", el("input", { type: "color", value: s.color || "#ffffff",
            oninput: e => { s.color = e.target.value; changed(); paintStripe(s, e.target); } })));
          else if (f === "colors") body.append(colorsField(s));
          else if (f === "bounce") body.append(el("label", {}, el("input", { type: "checkbox", checked: s.bounce,
            onchange: e => { s.bounce = e.target.checked; changed(); } }), "back and forth"));
          else if (f === "link") {
            if (s.target === "x1+x2") {
              const sel = el("select", { onchange: e => { s.link = e.target.value; changed(); } },
                el("option", { value: "same" }, "same way"), el("option", { value: "mirror" }, "mirrored"));
              sel.value = s.link || "same";
              body.append(el("label", { title: "X1 and X2 together, or in opposite directions" }, "X1/X2", sel));
            }
          } else body.append(numberField(s, f));
        }
        body.append(el("label", {}, "fade s", el("input", { type: "number", min: 0, max: 60, step: 0.1, value: s.fade || 0,
          oninput: e => { const v = parseFloat(e.target.value); if (v >= 0) { s.fade = v; changed(); } } })));
        body.append(el("label", {}, "brightness %", el("input", { type: "number", min: 0, max: 100, step: 1, value: s.brightness ?? 100,
          oninput: e => { const v = parseFloat(e.target.value); if (v >= 0) { s.brightness = v; changed(); } } })));
        body.append(el("label", {}, el("input", { type: "checkbox", checked: s.reverse,
          onchange: e => { s.reverse = e.target.checked; changed(); } }), "reverse"));
        const blend = el("select", { title: "how this step mixes with what is below it",
          onchange: e => { s.blend = e.target.value; changed(); } },
          el("option", { value: "replace" }, "covers"), el("option", { value: "add" }, "adds light"), el("option", { value: "multiply" }, "tints"));
        blend.value = s.blend || "replace";
        body.append(el("label", {}, "mix", blend));
      }
      card.append(head, body);
      box.append(card);
    });
    updateWhen();
  }

  function move(k, d) {
    const j = k + d;
    if (j < 0 || j >= project.steps.length) return;
    [project.steps[k], project.steps[j]] = [project.steps[j], project.steps[k]];
    changed(true);
  }

  function updateWhen() {
    const tm = S.timing(project);
    document.querySelectorAll("[data-when]").forEach(e => {
      const t = tm.steps[+e.dataset.when];
      if (t) e.textContent = `${t.start.toFixed(2)} → ${t.end.toFixed(2)} s`;
    });
  }

  /* ----- drawing the C */
  function ledPositions(n, W, H) {
    const g = S.geometry(cfg), pos = new Array(n).fill(null), mirror = $("mirror").checked;
    const pad = 46, left = pad, right = W - pad, top = 50, bottom = H - 50;
    const place = (seg, fn) => { if (seg) for (let i = 0; i < seg.count; i++) pos[seg.start + i] = fn(i, seg.count); };
    if (g.segOn && (g.x1 || g.y || g.x2)) {
      /* the strip as a C: X1 along the top (from the right), Y down the side, X2 along the bottom */
      place(g.x1, (i, c) => [right - (right - left - 30) * (c > 1 ? i / (c - 1) : 0.5), top]);
      place(g.y, (i, c) => [left - 6, top + 30 + (bottom - top - 60) * (c > 1 ? i / (c - 1) : 0.5)]);
      place(g.x2, (i, c) => [left + 30 + (right - left - 30) * (c > 1 ? i / (c - 1) : 0.5), bottom]);
      let extra = 0;
      const free = pos.filter(p => !p).length;
      for (let i = 0; i < n; i++) if (!pos[i]) pos[i] = [left + 60 + (right - left - 120) * (free > 1 ? extra++ / (free - 1) : 0.5), H / 2];
    } else {
      for (let i = 0; i < n; i++) pos[i] = [left + (right - left) * (n > 1 ? i / (n - 1) : 0.5), H / 2];
    }
    return mirror ? pos.map(p => [W - p[0], p[1]]) : pos;
  }

  function drawStrip(frame) {
    const c = $("strip"), ctx = c.getContext("2d"), W = c.width, H = c.height, n = frame.length;
    ctx.fillStyle = "#05070a";
    ctx.fillRect(0, 0, W, H);
    if (!n) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "16px system-ui";
      ctx.fillText("No LEDs: set the LED count in Settings.", 40, H / 2);
      return;
    }
    const pos = ledPositions(n, W, H), g = S.geometry(cfg);
    const r = Math.max(3, Math.min(9, 600 / n));
    /* segment labels */
    ctx.font = "12px system-ui";
    ctx.fillStyle = "#64748b";
    const label = (seg, text) => {
      if (!seg || !g.segOn) return;
      const a = pos[seg.start], b = pos[seg.start + seg.count - 1];
      if (!a || !b) return;
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      const vertical = Math.abs(a[0] - b[0]) < 10;
      ctx.fillText(`${text} (${seg.count})`, vertical ? mx + 16 : mx - 20, vertical ? my : my + (my < H / 2 ? -18 : 28));
    };
    label(g.x1, "X1"); label(g.y, "Y"); label(g.x2, "X2");
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < n; i++) {
      const [x, y] = pos[i], [R, G, B] = frame[i], lum = Math.max(R, G, B) / 255;
      if (lum > 0.02) {
        const grad = ctx.createRadialGradient(x, y, 0, x, y, r * 4);
        grad.addColorStop(0, `rgba(${R | 0},${G | 0},${B | 0},${0.55 * lum})`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = grad;
        ctx.fillRect(x - r * 4, y - r * 4, r * 8, r * 8);
      }
    }
    ctx.globalCompositeOperation = "source-over";
    for (let i = 0; i < n; i++) {
      const [x, y] = pos[i], [R, G, B] = frame[i];
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = `rgb(${Math.max(18, R) | 0},${Math.max(20, G) | 0},${Math.max(26, B) | 0})`;
      ctx.fill();
    }
    /* index of the first LED, to match the real wiring */
    if (pos[0]) { ctx.fillStyle = "#94a3b8"; ctx.fillText("#0", pos[0][0] - 8, pos[0][1] - r - 6); }
  }

  function drawTimeline() {
    const c = $("timeline"), ctx = c.getContext("2d"), W = c.width, H = c.height;
    const tm = S.timing(project), total = effect.duration_s || tm.total, steps = project.steps;
    ctx.fillStyle = "#05070a";
    ctx.fillRect(0, 0, W, H);
    const x0 = 8, x1 = W - 8, sx = t => x0 + (x1 - x0) * (t / total);
    /* rows: each step on its own lane, packed */
    const lanes = [];
    const laneOf = steps.map((s, k) => {
      const t = tm.steps[k];
      let lane = lanes.findIndex(end => end <= t.start + 1e-6);
      if (lane < 0) { lanes.push(0); lane = lanes.length - 1; }
      lanes[lane] = t.end;
      return lane;
    });
    const lh = Math.max(12, Math.min(26, (H - 24) / Math.max(1, lanes.length)));
    ctx.font = "11px system-ui";
    steps.forEach((s, k) => {
      const t = tm.steps[k], y = 4 + laneOf[k] * lh;
      ctx.fillStyle = stepColor(s);
      ctx.globalAlpha = s.type === "wait" ? 0.35 : 0.85;
      ctx.fillRect(sx(t.start) + 1, y, Math.max(2, sx(t.end) - sx(t.start) - 2), lh - 3);
      ctx.globalAlpha = 1;
      ctx.fillStyle = "#0b0f14";
      const txt = `${k + 1} ${s.type === "wait" ? "wait" : s.target}`;
      if (sx(t.end) - sx(t.start) > 40) ctx.fillText(txt, sx(t.start) + 5, y + lh / 2 + 1);
    });
    /* seconds */
    ctx.fillStyle = "#475569";
    const stepS = total > 30 ? 5 : total > 10 ? 2 : total > 4 ? 1 : 0.5;
    for (let t = 0; t <= total + 1e-6; t += stepS) {
      ctx.fillRect(sx(t), H - 14, 1, 5);
      ctx.fillText(`${+t.toFixed(1)}s`, sx(t) + 2, H - 3);
    }
    const ph = sx(((now % total) + total) % total);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(ph - 1, 0, 2, H - 16);
  }

  function markPlaying() {
    const tm = S.timing(project), total = effect.duration_s, t = ((now % total) + total) % total;
    document.querySelectorAll(".step").forEach(e => {
      const s = tm.steps[+e.dataset.k];
      e.classList.toggle("playing", !!s && t >= s.start && t < s.end && project.steps[+e.dataset.k].type !== "wait");
    });
  }

  function frame(ts) {
    const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0;
    lastTs = ts;
    if (playing) now += dt;
    const pv = +$("progress").value;
    const out = S.render(effect, cfg, { now, state: $("state").value || "idle", progress: pv < 0 ? null : pv / 100,
      levelOn: $("levelOn").checked });
    drawStrip(out);
    drawTimeline();
    markPlaying();
    $("clock").textContent = `${(((now % effect.duration_s) + effect.duration_s) % effect.duration_s).toFixed(2)} / ${effect.duration_s.toFixed(2)} s`;
    requestAnimationFrame(frame);
  }

  /* ----- oc-wled on the Creator */
  async function loadCreator() {
    try {
      const fx = await api("/api/effects"), st = await api("/api/status");
      $("version").textContent = "v" + st.version;
      if (Array.isArray(fx.states)) states = fx.states;
      const sel = $("state");
      sel.textContent = "";
      for (const s of states) sel.append(el("option", { value: s }, STATE_LABEL[s] || s));
      const c = await api("/api/config");
      cfg = c.config;
      cfgLive = true;
      $("link").textContent = `strip: ${S.geometry(cfg).n} LEDs`;
      $("link").className = "link ok";
      if (!S.geometry(cfg).segOn) toast("oc-wled has the 3 virtual segments off: X1 / Y / X2 steps light the whole strip", true);
      renderAssigned();
      await loadEffectsList();
    } catch (e) {
      cfgLive = false;
      $("link").textContent = "device not reachable: simulation with a stock C (22+21+22 LEDs)";
      $("link").className = "link bad";
      toast(e.message, true);
    }
  }
  async function loadEffectsList() {
    const d = await api("/api/effects");
    const sel = $("fromCreator");
    sel.textContent = "";
    sel.append(el("option", { value: "" }, "— effects on the device —"));
    for (const e of d.effects || []) sel.append(el("option", { value: e.id }, `${e.builtin ? "★ " : ""}${e.name} (${e.layers})`));
  }
  function renderAssigned() {
    const box = $("assigned");
    box.textContent = "";
    if (!cfgLive || !project.effect_id) return;
    for (const s of states) {
      const st = cfg.states && cfg.states[s];
      if (st && st.custom === project.effect_id) box.append(el("span", {}, STATE_LABEL[s] || s));
    }
    if (!box.childNodes.length) box.append(el("small", { class: "muted" }, "not used by any state yet"));
  }

  async function saveToCreator() {
    if (!cfgLive) throw new Error("the device is not reachable");
    const body = { effect };
    if (project.effect_id && project.effect_id.startsWith("u:")) body.id = project.effect_id;
    const r = await api("/api/effects/save", body);
    project.effect_id = r.id;
    store.set(project);
    renderHeader();
    loadEffectsList().catch(() => {});
    return r.id;
  }

  /* the device replaces its whole config on POST: read it, change the state's effect, send it back */
  async function assign(state, id) {
    const c = (await api("/api/config")).config;
    c.states[state] = c.states[state] || {};
    c.states[state].custom = id;
    if ("enabled" in c.states[state]) c.states[state].enabled = true;
    return api("/api/config", c);
  }

  /* ----- projects on the device */
  async function loadProjects() {
    try {
      const d = await api("/api/projects"), sel = $("projects");
      sel.textContent = "";
      sel.append(el("option", { value: "" }, "— projects —"));
      for (const p of d.projects) sel.append(el("option", { value: p.file }, `${p.name} (${p.steps} steps)`));
    } catch (_) { /* the page still works */ }
  }
  function useProject(p) {
    if (!p || p.format !== "oc-wled-studio/1" || !Array.isArray(p.steps)) throw new Error("not an OC WLED Studio project");
    project = p;
    now = 0;
    renderHeader();
    changed(true);
  }

  /* ----- wiring */
  function bind() {
    $("addType").append(...Object.entries(KINDS).map(([v, d]) => el("option", { value: v }, d.label)));
    $("addStep").onclick = () => {
      const t = $("addType").value;
      project.steps.push(step(t, project.steps.length ? {} : { with_previous: false }));
      changed(true);
      $("steps").lastElementChild?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    };
    $("play").onclick = () => { playing = !playing; $("play").textContent = playing ? "⏸ Pause" : "▶ Play"; };
    $("rewind").onclick = () => { now = 0; };
    $("timeline").onclick = e => {
      const r = e.target.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * e.target.width;
      now = Math.max(0, (x - 8) / (e.target.width - 16)) * effect.duration_s;
    };
    $("progress").oninput = e => { $("progressv").textContent = +e.target.value < 0 ? "off" : e.target.value + "%"; };
    $("name").oninput = e => { project.name = e.target.value; changed(); };
    $("author").oninput = e => { project.author = e.target.value; changed(); };
    $("description").oninput = e => { project.description = e.target.value; changed(); };
    $("bgOn").onchange = e => { project.background.enabled = e.target.checked; changed(); };
    $("bgColor").oninput = e => { project.background.color = e.target.value; changed(); };
    $("bgBri").oninput = e => { const v = parseFloat(e.target.value); if (v >= 0) { project.background.brightness = v; changed(); } };
    $("mirror").onchange = () => { try { localStorage.setItem("oc-wled-studio-mirror", $("mirror").checked ? "1" : ""); } catch (_) { /* */ } };
    $("state").onchange = () => renderAssigned();

    $("test").onclick = async () => {
      try { await api("/api/test", { state: $("state").value || "idle", custom: effect }); toast("Playing on the strip"); now = 0; }
      catch (e) { toast(e.message, true); }
    };
    $("stop").onclick = async () => {
      try { await api("/api/test/stop", {}); toast("Stopped"); } catch (e) { toast(e.message, true); }
    };
    $("save").onclick = async () => {
      try { const id = await saveToCreator(); toast(`Saved as ${id}`); } catch (e) { toast(e.message, true); }
    };
    $("assign").onclick = async () => {
      const st = $("state").value;
      try {
        const id = await saveToCreator();
        const r = await assign(st, id);
        cfg = r.config || cfg;
        renderAssigned();
        toast(`${STATE_LABEL[st] || st} now plays “${project.name}”`);
      } catch (e) { toast(e.message, true); }
    };
    $("unassign").onclick = async () => {
      const st = $("state").value;
      try {
        const r = await assign(st, "");
        cfg = r.config || cfg;
        renderAssigned();
        toast(`${STATE_LABEL[st] || st} is back to its built-in effect`);
      } catch (e) { toast(e.message, true); }
    };

    $("new").onclick = () => { if (confirm("Start a new sequence? Unsaved changes are lost.")) useProject(newProject()); };
    $("saveLocal").onclick = async () => {
      const file = slug(project.name);
      try { await api("/api/projects", { file, project }); toast(`Saved on the device as ${file}.json`); loadProjects(); }
      catch (e) { toast(e.message, true); }
    };
    $("load").onclick = async () => {
      const f = $("projects").value;
      if (!f) return;
      try { useProject(await api("/api/projects/" + encodeURIComponent(f))); toast("Opened " + f); } catch (e) { toast(e.message, true); }
    };
    $("delLocal").onclick = async () => {
      const f = $("projects").value;
      if (!f || !confirm(`Delete the project ${f}? (the saved effect stays)`)) return;
      try { await api("/api/projects/delete", { file: f }); loadProjects(); toast("Deleted"); } catch (e) { toast(e.message, true); }
    };
    $("export").onclick = () => {
      const blob = new Blob([JSON.stringify({ project, effect }, null, 2)], { type: "application/json" });
      const a = el("a", { href: URL.createObjectURL(blob), download: slug(project.name) + ".oc-wled-studio.json" });
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    };
    $("import").onchange = async e => {
      const f = e.target.files[0];
      e.target.value = "";
      if (!f) return;
      try {
        const d = JSON.parse(await f.text());
        if (d.project) useProject(d.project);                        /* studio export */
        else if (d.format === "oc-wled-studio/1") useProject(d);       /* bare project */
        else if (Array.isArray(d.layers)) useProject(S.fromEffect(d)); /* any oc-wled effect */
        else throw new Error("unknown file");
        project.effect_id = "";
        renderHeader();
        toast("Imported " + (project.name || f.name));
      } catch (err) { toast("Import: " + err.message, true); }
    };
    $("loadCreator").onclick = async () => {
      const id = $("fromCreator").value;
      if (!id) return;
      try {
        const ef = await api("/api/effects/get", { id });
        useProject(S.fromEffect(ef.effect || ef));
        project.effect_id = id.startsWith("u:") ? id : "";
        renderHeader();
        toast("Loaded " + id + (id.startsWith("b:") ? " (built-in: saving makes a copy)" : ""));
      } catch (e) { toast(e.message, true); }
    };
  }

  /* ----- start */
  bind();
  try { $("mirror").checked = localStorage.getItem("oc-wled-studio-mirror") === "1"; } catch (_) { /* */ }
  const saved = store.get();
  if (saved && saved.format === "oc-wled-studio/1" && Array.isArray(saved.steps)) project = saved;
  if (!project.background) project.background = { enabled: false, color: "#200000", brightness: 20 };
  renderHeader();
  changed(true);
  loadCreator();
  loadProjects();
  requestAnimationFrame(frame);
})();
