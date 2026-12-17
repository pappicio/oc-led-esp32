/* OC WLED Studio: compile a project into an oc-wled effect, and render it like oc-wled does.
 *
 * render() is a line by line port of custom_draw() / ce_render_layer() in oc-wled (src/custom.inc), so the
 * simulation on the page shows what the strip will show. Keep the two in step when oc-wled changes.
 * Works in the browser (window.OCStudio) and in node (module.exports) for the tests. */
(function (root) {
  "use strict";

  const TARGETS = ["all", "x1", "y", "x2", "x1+x2"];
  const TYPES = ["solid", "gradient", "rainbow", "breathe", "flash", "chase", "sparkle", "fill", "carriage"];
  const BLENDS = ["replace", "add", "multiply"];
  const D_SPEED = [0, 0, 0.15, 0, 0, 0.5, 1, 0, 0];
  const D_WIDTH = [6, 6, 6, 6, 6, 6, 6, 6, 10];
  const D_PERIOD = [0, 0, 0, 2, 0, 0, 0, 0, 0];
  const MAX_LAYERS = 32;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const clamp01 = v => clamp(v, 0, 1);
  const fmod = (a, b) => a % b; /* C fmod: sign of a */
  const num = (v, def, lo, hi) => (typeof v === "number" && isFinite(v) ? clamp(v, lo, hi) : def);
  const isColor = s => typeof s === "string" && /^#[0-9a-fA-F]{6}$/.test(s);

  function hexc(s) {
    if (!isColor(s)) return [0, 0, 0];
    return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
  }
  const scalec = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
  function mixc(a, b, t) {
    t = clamp01(t);
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  }
  function gradient(stops, t) {
    t = clamp01(t);
    if (stops.length === 1) return stops[0];
    const pos = t * (stops.length - 1), index = Math.floor(pos);
    if (index >= stops.length - 1) return stops[stops.length - 1];
    return mixc(stops[index], stops[index + 1], pos - index);
  }
  function hsv1(h) {
    let i = Math.trunc(h * 6.0);
    const f = h * 6.0 - i, p = 0, q = 1 - f, t = f;
    i %= 6;
    switch (i) {
      case 0: return [1, t, p];
      case 1: return [q, 1, p];
      case 2: return [p, 1, t];
      case 3: return [p, q, 1];
      case 4: return [t, p, 1];
      default: return [1, p, q];
    }
  }
  function tri(x) { x -= Math.floor(x); return 1.0 - Math.abs(2.0 * x - 1.0); }
  function h32(x) {
    x = x >>> 0;
    x ^= x >>> 16; x = Math.imul(x, 0x7feb352d) >>> 0;
    x ^= x >>> 15; x = Math.imul(x, 0x846ca68b) >>> 0;
    x ^= x >>> 16;
    return x >>> 0;
  }
  function rnd(i, slot, salt) {
    return (h32((h32((i + 0x9e3779b9) >>> 0) ^ Math.imul(slot >>> 0, 2654435761) ^ salt) >>> 0)) / 4294967296;
  }

  /* the same defaults and clamps as ce_layer() in oc-wled */
  function normLayer(L) {
    const ti = Math.max(0, TYPES.indexOf(L.type));
    const target = TARGETS.includes(L.target) ? L.target : "all";
    let period = num(L.period_s, D_PERIOD[ti], 0, 60);
    if (period > 0 && period < 0.2) period = 0.2;
    const colors = Array.isArray(L.colors) && L.colors.length >= 1 && L.colors.length <= 6 && L.colors.every(isColor)
      ? L.colors.map(c => c.toLowerCase()) : ["#ff0000", "#0000ff"];
    return {
      type: TYPES[ti], target,
      drive: L.drive === "progress" || L.drive === "time" ? L.drive : (TYPES[ti] === "fill" ? "progress" : "time"),
      link: L.link === "mirror" ? "mirror" : "same",
      blend: BLENDS.includes(L.blend) ? L.blend : "replace",
      axis: L.axis === "x" || L.axis === "y" ? L.axis : (target === "y" ? "y" : "x"),
      opacity: num(L.opacity, 100, 0, 100), brightness: num(L.brightness, 100, 0, 100),
      speed: num(L.speed, D_SPEED[ti], 0, 10), width: num(L.width, D_WIDTH[ti], 1, 200), scale: num(L.scale, 1, 0.1, 20),
      period_s: period, hz: num(L.hz, 2.5, 0.1, 20), duty: num(L.duty, 50, 1, 99), density: num(L.density, 15, 1, 100),
      floor: num(L.floor, 15, 0, 100), count: Math.round(num(L.count, 1, 1, 16)),
      reverse: L.reverse === true, bounce: L.bounce === true,
      from_s: num(L.from_s, 0, 0, 600), to_s: num(L.to_s, 0, 0, 600), fade_s: num(L.fade_s, 0, 0, 60),
      color: isColor(L.color) ? L.color.toLowerCase() : "#ffffff", colors,
    };
  }

  function phase(L, x) {
    if (L.drive === "progress") {
      if (x.has_p) return clamp01(x.p);
      let period = L.period_s;
      if (period <= 0) period = x.duration;
      return fmod(x.now / (period > 0.1 ? period : 0.1), 1.0);
    }
    return fmod(x.now * L.speed, 1.0);
  }

  /* one layer into px[0..cnt): [[r,g,b], alpha] */
  function renderLayer(L, x, cnt, flip) {
    const ti = TYPES.indexOf(L.type), bri = L.brightness / 100.0, width = L.width;
    const color = scalec(hexc(L.color), bri), stops = L.colors.map(hexc);
    const px = [];
    let i;
    for (i = 0; i < cnt; i++) px.push([[0, 0, 0], 0]);
    switch (ti) {
      case 0:
        for (i = 0; i < cnt; i++) px[i] = [color, 1];
        break;
      case 1: {
        const scroll = x.now * L.speed;
        for (i = 0; i < cnt; i++) {
          const t = (i + 0.5) / cnt * L.scale + scroll;
          const pos = (L.scale <= 1.0 && L.speed === 0) ? clamp01(t) : tri(t);
          px[i] = [scalec(gradient(stops, pos), bri), 1];
        }
        break;
      }
      case 2: {
        const scroll = x.now * L.speed;
        for (i = 0; i < cnt; i++) {
          const h = fmod(i / cnt * L.scale + scroll, 1.0), c = hsv1(h < 0 ? h + 1 : h);
          px[i] = [[c[0] * 255 * bri, c[1] * 255 * bri, c[2] * 255 * bri], 1];
        }
        break;
      }
      case 3: {
        let level;
        if (L.drive === "progress") level = phase(L, x);
        else {
          const period = L.period_s, fl = L.floor / 100.0;
          const wave = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * x.now / (period > 0.2 ? period : 2.0));
          level = fl + (1.0 - fl) * wave;
        }
        for (i = 0; i < cnt; i++) px[i] = [scalec(color, level), 1];
        break;
      }
      case 4: {
        const on = fmod(x.now * L.hz, 1.0) < L.duty / 100.0;
        for (i = 0; i < cnt; i++) px[i] = [color, on ? 1 : 0];
        break;
      }
      case 5: {
        const raw = phase(L, x), sigma = width / 2.5 > 0.5 ? width / 2.5 : 0.5;
        const heads = Math.max(1, L.count);
        for (i = 0; i < cnt; i++) {
          let best = 0, bd = 1e9;
          for (let h = 0; h < heads; h++) {
            const ph = fmod(raw + h / heads, 1.0);
            const pos = L.bounce ? tri(ph) * (cnt - 1 > 0 ? cnt - 1 : 0) : ph * cnt;
            let d = Math.abs(i - pos);
            if (!L.bounce && d > cnt / 2.0) d = cnt - d;
            const k = Math.exp(-0.5 * (d / sigma) * (d / sigma));
            if (k > best) { best = k; bd = d; }
          }
          px[i] = [scalec(gradient(stops, clamp01(bd / width)), bri), best];
        }
        break;
      }
      case 6: {
        let rate = L.speed * 8.0;
        const dens = L.density / 100.0;
        if (rate < 0.5) rate = 0.5;
        const slotf = Math.floor(x.now * rate), frac = x.now * rate - slotf;
        const slot = slotf - Math.floor(slotf / 4294967296) * 4294967296;
        for (i = 0; i < cnt; i++) {
          if (rnd(i, slot, 0x5bd1e995) < dens) {
            const pick = rnd(i, slot, 0x1b873593);
            px[i] = [scalec(gradient(stops, pick), bri), Math.sin(Math.PI * frac)];
          }
        }
        break;
      }
      case 7: {
        const lit = phase(L, x) * cnt;
        for (i = 0; i < cnt; i++) px[i] = [scalec(gradient(stops, (i + 0.5) / cnt), bri), clamp01(lit - i)];
        break;
      }
      case 8: {
        /* the real carriage is only known on the printer: in the simulation it sweeps like oc-wled's own test */
        const axis = L.axis === "y";
        let u = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * x.now / (axis ? 4.3 : 6.0));
        if (flip) u = 1.0 - u;
        const pos = u * (cnt - 1 > 0 ? cnt - 1 : 0), sigma = width / 2.5 > 0.5 ? width / 2.5 : 0.5;
        for (i = 0; i < cnt; i++) {
          const d = (i - pos) / sigma;
          px[i] = [color, Math.exp(-0.5 * d * d)];
        }
        return { px, applied: true };
      }
    }
    return { px, applied: false };
  }

  /* strip geometry from oc-wled's config ("states.printing"), like seg_geom() */
  function geometry(cfg) {
    const w = (cfg && cfg.wled) || {}, pr = (cfg && cfg.states && cfg.states.printing) || {};
    let n = Math.round(Number(w.led_count) || 0);
    const segs = pr.segments || {};
    const seg = name => {
      const s = segs[name];
      if (!s || s.enabled === false) return null;
      let start = Math.max(0, Math.round(Number(s.start) || 0)), count = Math.round(Number(s.count) || 0);
      if (start > n) start = n;
      if (count > n - start) count = n - start;
      return count > 0 ? { start, count } : null;
    };
    return {
      n, segOn: pr.segments_enabled === true, rx: pr.reverse_x === true, ry: pr.reverse_y === true,
      x1: seg("x1"), y: seg("y"), x2: seg("x2"),
    };
  }

  /* one frame of the effect: n x [r,g,b] (0..255). opts: now (s), state, progress (0..1 or null), levelOn */
  function render(effect, cfg, opts) {
    const g = geometry(cfg), n = g.n, out = [];
    for (let i = 0; i < n; i++) out.push([0, 0, 0]);
    const layers = (effect && Array.isArray(effect.layers) ? effect.layers : []).slice(0, MAX_LAYERS).map(normLayer);
    const x = {
      now: opts.now, duration: Number(effect.duration_s) > 0 ? Number(effect.duration_s) : 6.0,
      p: opts.progress == null ? 0 : opts.progress, has_p: opts.progress != null,
    };
    for (const L of layers) {
      const ti = TARGETS.indexOf(L.target), same = L.link === "same", blend = BLENDS.indexOf(L.blend);
      let op = L.opacity / 100.0, from = L.from_s, to = L.to_s;
      const xl = Object.assign({}, x);
      if (from > 0 || to > 0) {
        let t = fmod(x.now, x.duration);
        if (t < 0) t += x.duration;
        if (to <= 0 || to > x.duration) to = x.duration;
        if (t < from || t >= to) continue;
        if (L.fade_s > 0) {
          const w = (t - from) / L.fade_s, w2 = (to - t) / L.fade_s;
          op *= clamp01(w < w2 ? w : w2);
        }
        xl.now = t - from;
      }
      const reg = [];
      if (ti <= 0 || !g.segOn) reg.push({ start: 0, count: n, flip: L.reverse });
      else {
        if ((ti === 1 || ti === 4) && g.x1) reg.push({ start: g.x1.start, count: g.x1.count, flip: L.reverse !== g.rx });
        if (ti === 2 && g.y) reg.push({ start: g.y.start, count: g.y.count, flip: L.reverse !== g.ry });
        if ((ti === 3 || ti === 4) && g.x2) reg.push({ start: g.x2.start, count: g.x2.count, flip: (L.reverse !== g.rx) !== same });
      }
      for (const r of reg) {
        const cnt = Math.min(r.count, 2048), res = renderLayer(L, xl, cnt, r.flip);
        for (let i = 0; i < cnt; i++) {
          const j = (!res.applied && r.flip) ? cnt - 1 - i : i;
          const a = clamp01(res.px[i][1] * op), c = res.px[i][0];
          if (a <= 0 || r.start + j >= n) continue;
          const d = out[r.start + j];
          if (blend === 1) { d[0] += c[0] * a; d[1] += c[1] * a; d[2] += c[2] * a; }
          else if (blend === 2) out[r.start + j] = mixc(d, [d[0] * c[0] / 255, d[1] * c[1] / 255, d[2] * c[2] / 255], a);
          else out[r.start + j] = mixc(d, c, a);
        }
      }
    }
    const st = cfg && cfg.states && cfg.states[opts.state];
    const level = opts.levelOn && st && typeof st.brightness === "number" ? st.brightness / 100 : 1;
    return out.map(c => [clamp(c[0] * level, 0, 255), clamp(c[1] * level, 0, 255), clamp(c[2] * level, 0, 255)]);
  }

  /* ----- project (steps) -> oc-wled effect */

  const STEP_FIELDS = ["type", "target", "color", "colors", "brightness", "speed", "width", "scale", "period_s", "hz",
    "duty", "density", "floor", "count", "bounce", "reverse", "link", "blend", "opacity", "drive"];

  /* start and end of every step: a step starts when the previous one ends, or with it ("with_previous") */
  function timing(project) {
    const out = [];
    let cursor = 0, prevStart = 0;
    for (const s of project.steps || []) {
      const dur = num(s.duration, 2, 0.1, 600);
      const start = s.with_previous && out.length ? prevStart : cursor;
      out.push({ start, end: start + dur });
      prevStart = start;
      cursor = Math.max(cursor, start + dur);
    }
    return { steps: out, total: Math.max(0.5, cursor) };
  }

  function compile(project) {
    const tm = timing(project), layers = [];
    const bg = project.background;
    if (bg && bg.enabled && isColor(bg.color))
      layers.push({ type: "solid", target: "all", color: bg.color, brightness: num(bg.brightness, 20, 0, 100) });
    (project.steps || []).forEach((s, k) => {
      if (s.type === "wait") return;  /* only takes time */
      const L = {};
      for (const f of STEP_FIELDS) if (s[f] !== undefined) L[f] = s[f];
      L.from_s = Math.round(tm.steps[k].start * 1000) / 1000;
      L.to_s = Math.round(tm.steps[k].end * 1000) / 1000;
      if (s.fade > 0) L.fade_s = num(s.fade, 0, 0, 60);
      layers.push(L);
    });
    return {
      format: "oc-wled-effect/1",
      name: String(project.name || "Sequence").slice(0, 60),
      author: String(project.author || "").slice(0, 40),
      description: String(project.description || "Made with OC WLED Studio").slice(0, 200),
      duration_s: Math.round(Math.min(600, tm.total) * 1000) / 1000,
      layers,
    };
  }

  /* an oc-wled effect -> steps (import): a layer with a time window becomes a timed step */
  function fromEffect(ef) {
    let layers = Array.isArray(ef.layers) ? ef.layers : [];
    const dur = Number(ef.duration_s) > 0 ? Number(ef.duration_s) : 6, steps = [];
    /* an always-on solid on the whole strip at the bottom is the background */
    let background = { enabled: false, color: "#200000", brightness: 20 };
    if (layers.length > 1) {
      const b = normLayer(layers[0]);
      if (b.type === "solid" && b.target === "all" && !b.from_s && !b.to_s && b.blend === "replace" && b.opacity === 100) {
        background = { enabled: true, color: b.color, brightness: b.brightness };
        layers = layers.slice(1);
      }
    }
    let cursor = 0;
    for (const raw of layers) {
      const L = normLayer(raw), s = {};
      for (const f of STEP_FIELDS) s[f] = L[f];
      const from = L.from_s, to = L.to_s > 0 ? Math.min(L.to_s, dur) : dur;
      if (from > cursor + 1e-6) {  /* a gap: a "wait" step fills it */
        steps.push({ type: "wait", duration: from - cursor, with_previous: false });
        cursor = from;
      }
      s.duration = Math.max(0.1, to - from);
      s.fade = L.fade_s;
      s.with_previous = steps.length > 0 && from < cursor - 1e-6;
      steps.push(s);
      cursor = Math.max(cursor, to);
    }
    return { format: "oc-wled-studio/1", name: ef.name || "Imported", author: ef.author || "", description: ef.description || "",
      background, steps };
  }

  const api = { render, compile, timing, geometry, normLayer, fromEffect, TYPES, TARGETS, MAX_LAYERS };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.OCStudio = api;
})(typeof window !== "undefined" ? window : globalThis);
