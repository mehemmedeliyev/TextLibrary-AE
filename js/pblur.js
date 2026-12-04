/* Progressive Blur: preview with two draggable Start / End pairs + Add / Remove (TL.progressiveBlurAdd in host.jsx) */
(function () {
  'use strict';

  var App = window.TLApp;
  var $ = function (id) { return document.getElementById(id); };
  var LS_KEY = 'tl.pblur.v2';
  var LEVELS = 8; // the preview stacks this many blur steps along the ramp
  var COLORS = ['#0a84ff', '#ff9f0a'];

  // two blurs, each with start / end: 0..1 across the layer (0,0 = top left), like the PB Start / PB End nulls in AE.
  // Blur 2 is off until turned on; with both on, Add puts both on the layer (e.g. top and bottom).
  var state = {
    pb: [
      { start: [0.5, 0.55], end: [0.5, 0.95], blur: 120, on: true },
      { start: [0.5, 0.45], end: [0.5, 0.05], blur: 120, on: false }
    ],
    visible: false, drag: null
  };
  try {
    var saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (!saved) { // older version: one blur
      var v1 = JSON.parse(localStorage.getItem('tl.pblur.v1') || '{}');
      if (v1.start) saved = [{ start: v1.start, end: v1.end, blur: v1.blur }];
    }
    (saved || []).forEach(function (p, i) {
      if (!state.pb[i] || !p) return;
      ['start', 'end', 'blur', 'on'].forEach(function (k) { if (p[k] !== undefined) state.pb[i][k] = p[k]; });
    });
  } catch (e) {}
  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state.pb)); } catch (e) {}
  }
  function active() { return state.pb.filter(function (p) { return p.on; }); }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  var canvas = $('pbCanvas'), ctx = canvas.getContext('2d');
  var art = document.createElement('canvas'), actx = art.getContext('2d'); // the sample layer, sharp
  var tmp = document.createElement('canvas'), tctx = tmp.getContext('2d'); // one blur step, masked
  var artKey = '';

  function roundRect(c, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    c.beginPath();
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  // the sample layer: a small poster with detail, so the blur reads
  function box(W, H) {
    var h = Math.max(20, Math.min(200, H - 40)), w = Math.max(15, Math.min(W - 24, h * 0.75));
    return { x: (W - w) / 2, y: (H - h) / 2, w: w, h: h };
  }

  function paintArt(b) {
    var g = actx.createLinearGradient(0, b.y, 0, b.y + b.h);
    g.addColorStop(0, '#3b3a6e');
    g.addColorStop(0.45, '#7a4a7a');
    g.addColorStop(0.7, '#d0697a');
    g.addColorStop(1, '#f09a7a');
    var k = b.h / 200;
    actx.save();
    roundRect(actx, b.x, b.y, b.w, b.h, 12);
    actx.clip();
    actx.fillStyle = g;
    actx.fillRect(b.x, b.y, b.w, b.h);
    actx.fillStyle = '#fde3c2';
    actx.beginPath();
    actx.arc(b.x + b.w / 2, b.y + b.h * 0.38 + 28 * k, 28 * k, 0, Math.PI * 2);
    actx.fill();
    // the mountain: the lower 52 %
    var my = b.y + b.h * 0.48, mh = b.h * 0.52;
    actx.fillStyle = '#231c33';
    actx.beginPath();
    [[0, 0.3], [0.35, 0], [0.55, 0.3], [0.75, 0.1], [1, 0.35], [1, 1], [0, 1]].forEach(function (p, i) {
      actx[i ? 'lineTo' : 'moveTo'](b.x + p[0] * b.w, my + p[1] * mh);
    });
    actx.closePath();
    actx.fill();
    actx.fillStyle = '#fff';
    actx.font = '700 ' + (15 * k).toFixed(1) + 'px Segoe UI, sans-serif';
    actx.textAlign = 'center';
    actx.fillText('TEXT', b.x + b.w / 2, b.y + 28 * k);
    actx.restore();
  }

  function pt(b, f) { return [b.x + f[0] * b.w, b.y + f[1] * b.h]; }

  function draw() {
    var r = canvas.parentNode.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    var W = Math.max(10, Math.round(r.width)), H = Math.max(10, Math.round(r.height));
    [canvas, art, tmp].forEach(function (c) {
      if (c.width !== W * dpr || c.height !== H * dpr) { c.width = W * dpr; c.height = H * dpr; }
    });
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    var b = box(W, H);
    var key = W + 'x' + H + '@' + dpr;
    if (key !== artKey) {
      artKey = key;
      actx.setTransform(dpr, 0, 0, dpr, 0, 0);
      actx.clearRect(0, 0, W, H);
      paintArt(b);
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(art, 0, 0);

    // progressive blur: each step is a stronger blur shown from its slice of the ramp onwards
    var scale = b.h / 1080; // the Blur value is in AE pixels of a ~1080 px tall layer
    state.pb.forEach(function (p) {
      var s = pt(b, p.start), e = pt(b, p.end);
      if (!p.on || p.blur <= 0 || (s[0] === e[0] && s[1] === e[1])) return;
      for (var k = 1; k <= LEVELS; k++) {
        tctx.setTransform(1, 0, 0, 1, 0, 0);
        tctx.clearRect(0, 0, tmp.width, tmp.height);
        tctx.globalCompositeOperation = 'source-over';
        tctx.filter = 'blur(' + (p.blur * scale * k / LEVELS * dpr).toFixed(2) + 'px)';
        tctx.drawImage(art, 0, 0);
        tctx.filter = 'none';
        tctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        var g = tctx.createLinearGradient(s[0], s[1], e[0], e[1]);
        g.addColorStop(0, 'rgba(0,0,0,0)');
        g.addColorStop((k - 1) / LEVELS, 'rgba(0,0,0,0)');
        g.addColorStop(k / LEVELS, '#000');
        g.addColorStop(1, '#000');
        tctx.globalCompositeOperation = 'destination-in';
        tctx.fillStyle = g;
        tctx.fillRect(0, 0, W, H);
        ctx.drawImage(tmp, 0, 0);
      }
    });

    // the ramps: dashed line, Start (hollow = sharp) and End (filled = blurred); numbered when both are on
    var two = active().length > 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.pb.forEach(function (p, i) {
      if (!p.on) return;
      var s = pt(b, p.start), e = pt(b, p.end), n = two ? ' ' + (i + 1) : '';
      ctx.strokeStyle = 'rgba(255, 255, 255, .7)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(s[0], s[1]);
      ctx.lineTo(e[0], e[1]);
      ctx.stroke();
      ctx.setLineDash([]);
      handle(s, null, 'Start' + n);
      handle(e, COLORS[i], 'End' + n);
    });
  }

  function handle(p, color, label) { // color: filled (the blurred end), null: hollow
    ctx.beginPath();
    ctx.arc(p[0], p[1], 7.75, 0, Math.PI * 2);
    ctx.fillStyle = color || '#1c1c1e';
    ctx.shadowColor = 'rgba(0, 0, 0, .5)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.font = '600 11px Segoe UI, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(0, 0, 0, .6)';
    ctx.fillText(label, p[0] + 13, p[1] + 5);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, p[0] + 13, p[1] + 4);
  }

  var raf = 0;
  function redraw() {
    if (!state.visible || raf) return;
    raf = requestAnimationFrame(function () { raf = 0; draw(); });
  }

  /* ---------- dragging Start / End ---------- */

  function local(ev) {
    var r = canvas.getBoundingClientRect(), b = box(r.width, r.height);
    return { b: b, f: [(ev.clientX - r.left - b.x) / b.w, (ev.clientY - r.top - b.y) / b.h], x: ev.clientX - r.left, y: ev.clientY - r.top };
  }

  canvas.addEventListener('mousedown', function (ev) {
    var l = local(ev), best = null, bestD = Infinity;
    // grab the nearest handle of the blurs that are on (a click anywhere moves it there)
    state.pb.forEach(function (p, i) {
      if (!p.on) return;
      ['start', 'end'].forEach(function (k) {
        var q = pt(l.b, p[k]), d = Math.hypot(l.x - q[0], l.y - q[1]);
        if (d < bestD) { bestD = d; best = { i: i, k: k }; }
      });
    });
    if (!best) return;
    state.drag = best;
    canvas.parentNode.classList.add('grab');
    move(ev);
    ev.preventDefault();
  });
  function move(ev) {
    if (!state.drag) return;
    var f = local(ev).f;
    state.pb[state.drag.i][state.drag.k] = [clamp(f[0], -0.25, 1.25), clamp(f[1], -0.25, 1.25)];
    redraw();
  }
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', function () {
    if (!state.drag) return;
    state.drag = null;
    canvas.parentNode.classList.remove('grab');
    save();
  });

  /* ---------- Blur 1 / Blur 2 ---------- */

  var SFX = ['', '2'];
  function setBlur(i, v) {
    v = clamp(Math.round(+v || 0), 0, 500);
    state.pb[i].blur = v;
    save();
    $('pbBlur' + SFX[i]).value = v;
    window.TLUi.paint($('pbBlur' + SFX[i]));
    $('pbBlurReset' + SFX[i]).classList.toggle('changed', v !== 120);
    $('pbBlurNum' + SFX[i]).value = v;
    redraw();
  }
  function setOn(i, on) {
    state.pb[i].on = !!on;
    $('pbOn' + SFX[i]).checked = !!on;
    document.querySelector('.pb-row[data-pb="' + (i + 1) + '"]').classList.toggle('off', !on);
    save();
    redraw();
  }
  SFX.forEach(function (sfx, i) {
    $('pbBlur' + sfx).addEventListener('input', function () { setBlur(i, this.value); });
    $('pbBlurReset' + sfx).addEventListener('click', function () { setBlur(i, 120); });
    $('pbBlurNum' + sfx).addEventListener('change', function () { setBlur(i, this.value); });
    $('pbOn' + sfx).addEventListener('change', function () { setOn(i, this.checked); });
    setBlur(i, state.pb[i].blur);
    setOn(i, state.pb[i].on);
  });

  /* ---------- Add / Remove ---------- */

  $('pbApply').addEventListener('click', function () {
    var list = active();
    if (!list.length) return App.status('Turn on Blur 1 or Blur 2 first.', 'error');
    App.host('progressiveBlurAdd', list.map(function (p) { return [p.start, p.end, p.blur]; })).then(function (r) {
      if (!r.ok) return App.status(r.error, 'error');
      var what = list.length > 1 ? list.length + ' Progressive Blurs' : 'Progressive Blur';
      App.status(what + ' added' + (r.count > 1 ? ' to ' + r.count + ' layers' : '') + ' - move PB Start / PB End in AE to adjust.', 'success');
    });
  });
  $('pbRemove').addEventListener('click', function () {
    App.host('progressiveBlurRemove').then(function (r) {
      if (!r.ok) return App.status(r.error, 'error');
      App.status((r.count === 1 ? 'Progressive Blur removed.' : r.count + ' Progressive Blurs removed.'), 'success');
    });
  });

  window.addEventListener('resize', redraw);

  window.TLPBlur = {
    setVisible: function (v) {
      state.visible = v;
      if (v) redraw();
    }
  };
})();
