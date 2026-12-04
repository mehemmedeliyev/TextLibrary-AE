/* Colour picker in the panel's own style (instead of the system dialog):
   saturation / brightness square, hue strip, HEX field, recent + preset swatches.
   TLColor.open({ color: [r, g, b] (0..1), title, okLabel, onLive(rgb), onPick(rgb), onCancel() }) */
(function () {
  'use strict';

  var LS_RECENT = 'tl.colors.recent';
  var PRESETS = ['#ffffff', '#000000', '#2a2a2e', '#8d8d96', '#ff5d5d', '#ff9f43', '#ffd84d', '#5ee87a',
    '#4fd1c5', '#4f8cff', '#9b8cf0', '#ff7ac6'];

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function hsvToRgb(h, s, v) { // h 0..360, s / v 0..1 -> [r, g, b] 0..1
    var c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c, r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; } else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
    return [r + m, g + m, b + m];
  }
  function rgbToHsv(c) {
    var r = c[0], g = c[1], b = c[2], mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, h = 0;
    if (d) {
      if (mx === r) h = 60 * (((g - b) / d) % 6);
      else if (mx === g) h = 60 * ((b - r) / d + 2);
      else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    return { h: h, s: mx ? d / mx : 0, v: mx };
  }
  function toHex(c) {
    return '#' + c.map(function (v) { return ('0' + Math.round(clamp(v, 0, 1) * 255).toString(16)).slice(-2); }).join('');
  }
  function fromHex(s) {
    s = String(s).trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(s)) s = s.replace(/(.)/g, '$1$1');
    if (!/^[0-9a-f]{6}$/i.test(s)) return null;
    return [0, 2, 4].map(function (i) { return parseInt(s.substr(i, 2), 16) / 255; });
  }

  function recent() {
    try { return JSON.parse(localStorage.getItem(LS_RECENT) || '[]') || []; } catch (e) { return []; }
  }
  function remember(hex) {
    var list = recent().filter(function (h) { return h !== hex; });
    list.unshift(hex);
    try { localStorage.setItem(LS_RECENT, JSON.stringify(list.slice(0, 8))); } catch (e) {}
  }

  var el = null, cur = null; // cur: { h, s, v, opts }

  function build() {
    el = document.createElement('div');
    el.className = 'modal-back cp-back';
    el.hidden = true;
    el.innerHTML =
      '<div class="modal cp">' +
      '  <div class="cp-head"><h3 class="cp-title"></h3><span class="cp-preview"></span></div>' +
      '  <div class="cp-sv"><div class="cp-sv-white"></div><div class="cp-sv-black"></div><span class="cp-knob"></span></div>' +
      '  <div class="cp-hue"><span class="cp-hue-knob"></span></div>' +
      '  <div class="cp-fields">' +
      '    <label class="cp-hex"><span>HEX</span><input type="text" maxlength="7" spellcheck="false"></label>' +
      '    <label class="cp-rgb"><span>R</span><input type="number" min="0" max="255" data-i="0"></label>' +
      '    <label class="cp-rgb"><span>G</span><input type="number" min="0" max="255" data-i="1"></label>' +
      '    <label class="cp-rgb"><span>B</span><input type="number" min="0" max="255" data-i="2"></label>' +
      '  </div>' +
      '  <div class="cp-label">Recent</div><div class="cp-swatches cp-recent"></div>' +
      '  <div class="cp-label">Colours</div><div class="cp-swatches cp-presets"></div>' +
      '  <div class="modal-actions"><button class="pill-btn cp-cancel">Cancel</button><button class="cta cp-ok">OK</button></div>' +
      '</div>';
    document.body.appendChild(el);

    var sv = el.querySelector('.cp-sv'), hue = el.querySelector('.cp-hue');
    function drag(area, fn) {
      area.addEventListener('mousedown', function (e) {
        e.preventDefault();
        var move = function (ev) {
          var r = area.getBoundingClientRect();
          fn(clamp((ev.clientX - r.left) / r.width, 0, 1), clamp((ev.clientY - r.top) / r.height, 0, 1));
        };
        var up = function () { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
        move(e);
      });
    }
    drag(sv, function (x, y) { cur.s = x; cur.v = 1 - y; update(true); });
    drag(hue, function (x) { cur.h = x * 359.9; update(true); });

    var hex = el.querySelector('.cp-hex input');
    hex.addEventListener('input', function () {
      var c = fromHex(hex.value);
      if (c) { setRgb(c, true, 'hex'); }
    });
    Array.prototype.forEach.call(el.querySelectorAll('.cp-rgb input'), function (inp) {
      inp.addEventListener('input', function () {
        var c = rgb(), i = +inp.getAttribute('data-i'), v = parseFloat(inp.value);
        if (isNaN(v)) return;
        c[i] = clamp(v, 0, 255) / 255;
        setRgb(c, true, 'rgb');
      });
    });

    el.querySelector('.cp-ok').addEventListener('click', ok);
    el.querySelector('.cp-cancel').addEventListener('click', cancel);
    el.addEventListener('mousedown', function (e) { if (e.target === el) cancel(); });
    document.addEventListener('keydown', function (e) {
      if (el.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      if (e.key === 'Enter') { e.preventDefault(); ok(); }
    });
  }

  function rgb() { return hsvToRgb(cur.h, cur.s, cur.v); }
  function setRgb(c, live, from) {
    var hsv = rgbToHsv(c);
    if (hsv.s > 0 && hsv.v > 0) cur.h = hsv.h; // keep the hue on greys / black
    cur.s = hsv.s;
    cur.v = hsv.v;
    update(live, from);
  }

  var liveTimer = null;
  function update(live, from) {
    var c = rgb(), hx = toHex(c);
    var sv = el.querySelector('.cp-sv');
    sv.style.background = toHex(hsvToRgb(cur.h, 1, 1));
    var k = el.querySelector('.cp-knob');
    k.style.left = (cur.s * 100) + '%';
    k.style.top = ((1 - cur.v) * 100) + '%';
    k.style.background = hx;
    el.querySelector('.cp-hue-knob').style.left = (cur.h / 360 * 100) + '%';
    el.querySelector('.cp-preview').style.background = hx;
    if (from !== 'hex') el.querySelector('.cp-hex input').value = hx.toUpperCase();
    if (from !== 'rgb') {
      Array.prototype.forEach.call(el.querySelectorAll('.cp-rgb input'), function (inp, i) { inp.value = Math.round(c[i] * 255); });
    }
    if (live && cur.opts.onLive && !liveTimer) {
      liveTimer = setTimeout(function () { liveTimer = null; if (cur) cur.opts.onLive(rgb()); }, 120);
    }
  }

  function swatches(box, list) {
    box.innerHTML = '';
    list.forEach(function (hx) {
      var b = document.createElement('button');
      b.className = 'cp-sw';
      b.style.background = hx;
      b.title = hx.toUpperCase();
      b.addEventListener('click', function () { setRgb(fromHex(hx), true); });
      b.addEventListener('dblclick', ok);
      box.appendChild(b);
    });
  }

  function close() {
    el.hidden = true;
    clearTimeout(liveTimer);
    liveTimer = null;
  }
  function ok() {
    if (!cur) return;
    var c = rgb(), o = cur.opts;
    remember(toHex(c));
    close();
    cur = null;
    if (o.onPick) o.onPick(c);
  }
  function cancel() {
    if (!cur) return;
    var o = cur.opts;
    close();
    cur = null;
    if (o.onCancel) o.onCancel();
  }

  window.TLColor = {
    open: function (opts) {
      if (!el) build();
      var start = opts.color && opts.color.length >= 3 ? opts.color : [1, 1, 1];
      var hsv = rgbToHsv(start);
      cur = { h: hsv.h, s: hsv.s, v: hsv.v, opts: opts };
      el.querySelector('.cp-title').textContent = opts.title || 'Colour';
      el.querySelector('.cp-ok').textContent = opts.okLabel || 'OK';
      var rec = recent();
      swatches(el.querySelector('.cp-recent'), rec);
      el.querySelector('.cp-recent').hidden = el.querySelector('.cp-recent').previousElementSibling.hidden = !rec.length;
      swatches(el.querySelector('.cp-presets'), PRESETS);
      update(false);
      el.hidden = false;
    },
    toHex: toHex,
    fromHex: fromHex
  };
})();
