/* Text Library - panel logic (CEP, Chromium 61+ compatible: no ?. / ??) */
(function () {
  'use strict';

  var nodeRequire = (window.cep_node && window.cep_node.require) || window.require;
  var fs = nodeRequire('fs');
  var path = nodeRequire('path');

  var CATEGORY_DEFAULTS = ['Text Animation/Simple', 'Text Animation/Complex'];
  var LS_LIB = 'tl.libPath';

  var state = {
    lib: '',
    cats: [],
    presets: {},       // category -> [preset]
    currentCat: null,
    query: '',
    saveType: 'simple'
  };

  var $ = function (id) { return document.getElementById(id); };

  /* ------------------------------------------------------------------ */
  /* CEP / ExtendScript bridge                                           */
  /* ------------------------------------------------------------------ */

  function systemPath(type) {
    var p = decodeURI(window.__adobe_cep__.getSystemPath(type));
    if (/^file:\/\/\/[A-Za-z]:/.test(p)) return p.replace('file:///', '');
    return p.replace('file://', '');
  }

  // JS value -> ExtendScript literal (non-ASCII escaped so Azerbaijani letters survive the bridge)
  function lit(v) {
    return JSON.stringify(v).replace(/[\u007f-￿]/g, function (c) {
      return '\\u' + ('0000' + c.charCodeAt(0).toString(16)).slice(-4);
    });
  }

  function evalScript(code) {
    return new Promise(function (resolve) {
      window.__adobe_cep__.evalScript(code, resolve);
    });
  }

  function host(fn) {
    var args = Array.prototype.slice.call(arguments, 1).map(lit).join(',');
    return evalScript('TL.' + fn + '(' + args + ')').then(function (raw) {
      try { return JSON.parse(raw); } catch (e) { return { ok: false, error: 'After Effects response: ' + raw }; }
    });
  }

  /* ------------------------------------------------------------------ */
  /* File system helpers                                                 */
  /* ------------------------------------------------------------------ */

  function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }

  function mkdirp(p) {
    if (isDir(p)) return;
    mkdirp(path.dirname(p));
    fs.mkdirSync(p);
  }

  function rmrf(p) {
    if (!fs.existsSync(p)) return;
    if (isDir(p)) {
      fs.readdirSync(p).forEach(function (f) { rmrf(path.join(p, f)); });
      fs.rmdirSync(p);
    } else {
      fs.unlinkSync(p);
    }
  }

  function sanitize(name) {
    var s = String(name).replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
    return s.replace(/[. ]+$/, '') || 'Preset';
  }

  function uniqueDir(base) {
    var p = base, n = 2;
    while (fs.existsSync(p)) p = base + ' ' + (n++);
    return p;
  }

  function fileUrl(p) {
    var s = p.replace(/\\/g, '/');
    if (s.charAt(0) !== '/') s = '/' + s;
    return 'file://' + s.split('/').map(function (seg) {
      return /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg);
    }).join('/');
  }

  function frameName(i) { return ('0000' + i).slice(-4) + '.png'; }

  /* ------------------------------------------------------------------ */
  /* Library                                                             */
  /* ------------------------------------------------------------------ */

  // The library lives in the repo ("library" next to the panel code) so it travels with git push/pull.
  function repoLib() { return path.join(systemPath('extension'), 'library'); }
  function legacyLib() { return path.join(systemPath('myDocuments'), 'TextLibrary'); }

  function defaultLib() {
    return isDir(repoLib()) ? repoLib() : legacyLib();
  }

  /* ------------------------------------------------------------------ */
  /* GitHub sync of the library (git must be installed)                  */
  /* ------------------------------------------------------------------ */

  var childProcess = nodeRequire('child_process');
  var gitState = { repo: false, chain: Promise.resolve() };

  function gitExe() {
    var p = 'C:\\Program Files\\Git\\cmd\\git.exe';
    return fs.existsSync(p) ? p : 'git';
  }

  // run git inside the library folder
  function git(args) {
    return new Promise(function (resolve) {
      childProcess.execFile(gitExe(), ['-C', state.lib].concat(args), { windowsHide: true, timeout: 120000 },
        function (err, stdout, stderr) {
          resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || (err && err.message) || '') });
        });
    });
  }

  // git calls run one after another
  function gitQueue(fn) {
    gitState.chain = gitState.chain.then(fn, fn);
    return gitState.chain;
  }

  function detectRepo() {
    return git(['rev-parse', '--is-inside-work-tree']).then(function (r) {
      gitState.repo = r.ok && r.out.trim() === 'true';
      $('btnSync').hidden = !gitState.repo;
      return gitState.repo;
    });
  }

  function firstLine(s) { return String(s).split(/\r?\n/).filter(Boolean)[0] || 'unknown error'; }

  // commit + push only the library folder (code changes are left alone)
  function syncPush(message) {
    if (!gitState.repo) return Promise.resolve();
    return gitQueue(function () {
      setSyncing(true);
      return git(['add', '-A', '--', '.'])
        .then(function () { return git(['commit', '-m', message, '--', '.']); })
        .then(function (c) {
          if (!c.ok) return { ok: true, nothing: true }; // nothing to commit
          return git(['push', '-q']);
        })
        .then(function (r) {
          setSyncing(false);
          if (!r.ok) status('Saved locally, but GitHub sync failed: ' + firstLine(r.err), 'warn');
        });
    });
  }

  // bring in presets added/deleted on the other computer
  function syncPull(quiet) {
    if (!gitState.repo) return Promise.resolve();
    return gitQueue(function () {
      setSyncing(true);
      return git(['pull', '--ff-only', '-q']).then(function (r) {
        setSyncing(false);
        if (!r.ok) {
          if (!quiet) status('GitHub sync failed: ' + firstLine(r.err), 'warn');
          return;
        }
        loadLibrary();
        render();
        if (!quiet) status('Library synced with GitHub.', 'success');
      });
    });
  }

  function setSyncing(on) { $('btnSync').classList.toggle('spinning', on); }

  /*
   * Categories are folders and can be nested ("Text Animation/Simple"). A folder with meta.json
   * is a preset, any other folder is a category. Category ids are paths relative to the library.
   */
  function isPresetDir(dir) { return fs.existsSync(path.join(dir, 'meta.json')); }

  /* custom category order (drag & drop), stored in the library so it syncs: { "<parent id>": [names] } */
  function orderFile() { return path.join(state.lib, 'categories.json'); }

  function loadOrder() {
    try { state.order = JSON.parse(fs.readFileSync(orderFile(), 'utf8')).order || {}; } catch (e) { state.order = {}; }
  }

  function saveOrder() {
    fs.writeFileSync(orderFile(), JSON.stringify({ order: state.order }, null, 2), 'utf8');
  }

  function sortByOrder(rel, names) {
    var ord = state.order[rel] || [];
    return names.sort(function (a, b) {
      var ia = ord.indexOf(a), ib = ord.indexOf(b);
      if (ia < 0 && ib < 0) return a.localeCompare(b);
      if (ia < 0) return 1;
      if (ib < 0) return -1;
      return ia - ib;
    });
  }

  function scanCategories(rel, depth, out) {
    var dir = rel ? path.join(state.lib, rel) : state.lib;
    var nodes = [];
    sortByOrder(rel, fs.readdirSync(dir).filter(function (f) {
      return f.charAt(0) !== '.' && isDir(path.join(dir, f)) && !isPresetDir(path.join(dir, f));
    })).forEach(function (f) {
      var id = rel ? rel + '/' + f : f;
      var node = { id: id, name: f, depth: depth, children: [] };
      out.push(id);
      state.presets[id] = readCategory(id);
      node.children = scanCategories(id, depth + 1, out);
      nodes.push(node);
    });
    return nodes;
  }

  function loadLibrary() {
    mkdirp(state.lib);
    loadOrder();
    state.presets = {};
    var ids = [];
    state.tree = scanCategories('', 0, ids);
    if (!ids.length) {
      CATEGORY_DEFAULTS.forEach(function (c) {
        mkdirp(path.join(state.lib, c));
        fs.writeFileSync(path.join(state.lib, c, '.keep'), '');
      });
      state.presets = {};
      ids = [];
      state.tree = scanCategories('', 0, ids);
    }
    state.cats = ids;
    if (state.cats.indexOf(state.currentCat) < 0) state.currentCat = state.cats[0] || null;
    expandTo(state.currentCat);
  }

  // presets of a category and all categories inside it
  function presetsUnder(id) {
    var out = [];
    state.cats.forEach(function (c) {
      if (c === id || c.indexOf(id + '/') === 0) out = out.concat(state.presets[c]);
    });
    return out;
  }

  function catLabel(id) { return String(id).split('/').join(' / '); }

  /* expanded folders are remembered between sessions */
  var LS_EXPANDED = 'tl.expanded';
  var expanded = {};
  try { expanded = JSON.parse(localStorage.getItem(LS_EXPANDED) || '{}') || {}; } catch (e) { expanded = {}; }

  function saveExpanded() { try { localStorage.setItem(LS_EXPANDED, JSON.stringify(expanded)); } catch (e) {} }

  function expandTo(id) {
    if (!id) return;
    var parts = id.split('/');
    for (var i = 1; i < parts.length; i++) expanded[parts.slice(0, i).join('/')] = true;
  }

  function parentOf(id) { var i = id.lastIndexOf('/'); return i < 0 ? '' : id.slice(0, i); }
  function baseOf(id) { return id.slice(id.lastIndexOf('/') + 1); }

  function findNode(id, nodes) {
    nodes = nodes || state.tree;
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].id === id) return nodes[i];
      var r = findNode(id, nodes[i].children);
      if (r) return r;
    }
    return null;
  }

  function childNames(parent) {
    var list = parent ? (findNode(parent) || { children: [] }).children : state.tree;
    return list.map(function (n) { return n.name; });
  }

  // replace an id prefix (category moved) in a map keyed by category id
  function renameKeys(map, from, to) {
    Object.keys(map).forEach(function (k) {
      if (k === from || k.indexOf(from + '/') === 0) {
        var v = map[k];
        delete map[k];
        map[to + k.slice(from.length)] = v;
      }
    });
  }

  /* Drag & drop: zone 'before' / 'after' = reorder next to target, 'inside' = becomes its sub-category */
  function moveCategory(src, target, zone) {
    if (!src || !target || src === target) return;
    if (target.indexOf(src + '/') === 0) return status('A category can\'t be moved into itself.', 'error');

    var newParent = zone === 'inside' ? target : parentOf(target);
    var name = baseOf(src);
    var dest = newParent ? newParent + '/' + name : name;

    if (dest !== src) {
      if (fs.existsSync(path.join(state.lib, dest))) {
        return status('"' + catLabel(newParent || 'top level') + '" already has a category named "' + name + '".', 'error');
      }
      try {
        stopPlayback();
        fs.renameSync(path.join(state.lib, src), path.join(state.lib, dest));
      } catch (e) {
        return status('Could not move the category: ' + e.message, 'error');
      }
      // old parent no longer lists it; ids under the moved folder change
      var oldSibs = state.order[parentOf(src)];
      if (oldSibs) state.order[parentOf(src)] = oldSibs.filter(function (n) { return n !== name; });
      renameKeys(state.order, src, dest);
      renameKeys(state.order, ITEMS_KEY + src, ITEMS_KEY + dest); // the preset order of the moved categories
      renameKeys(expanded, src, dest);
      if (state.currentCat && (state.currentCat === src || state.currentCat.indexOf(src + '/') === 0)) {
        state.currentCat = dest + state.currentCat.slice(src.length);
      }
    }

    // new position among the siblings
    var sibs = childNames(newParent).filter(function (n) { return n !== name; });
    if (zone === 'inside') {
      sibs.push(name);
      expanded[target] = true;
    } else {
      var at = sibs.indexOf(baseOf(target));
      sibs.splice(zone === 'after' ? at + 1 : at, 0, name);
    }
    state.order[newParent] = sibs;
    saveOrder();
    saveExpanded();
    loadLibrary();
    render();
    status('Category "' + name + '" moved' + (zone === 'inside' ? ' into "' + catLabel(target) + '"' : '') + '.', 'success');
    syncPush(dest === src
      ? 'Library: reorder categories in "' + (newParent || 'top level') + '"'
      : 'Library: move category "' + src + '" -> "' + dest + '"');
  }

  var dragCat = null;

  function dropZone(e, li) {
    var r = li.getBoundingClientRect(), y = (e.clientY - r.top) / r.height;
    return y < 0.28 ? 'before' : (y > 0.72 ? 'after' : 'inside');
  }

  function clearDropMarks() {
    Array.prototype.forEach.call($('cats').children, function (x) {
      x.classList.remove('drop-before', 'drop-after', 'drop-inside');
    });
  }

  function makeDraggable(li, id) {
    li.draggable = true;
    li.addEventListener('dragstart', function (e) {
      dragCat = id;
      li.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', id); } catch (err) {}
    });
    li.addEventListener('dragend', function () {
      dragCat = null;
      li.classList.remove('dragging');
      clearDropMarks();
    });
    li.addEventListener('dragover', function (e) {
      if (dragPreset) {
        if (dragPreset.cat === id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        clearDropMarks();
        li.classList.add('drop-inside');
        return;
      }
      if (!dragCat || dragCat === id || id.indexOf(dragCat + '/') === 0) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearDropMarks();
      li.classList.add('drop-' + dropZone(e, li));
    });
    li.addEventListener('dragleave', function () {
      li.classList.remove('drop-before', 'drop-after', 'drop-inside');
    });
    li.addEventListener('drop', function (e) {
      e.preventDefault();
      clearDropMarks();
      if (dragPreset) {
        var p = dragPreset;
        dragPreset = null;
        return movePreset(p, id);
      }
      var src = dragCat, zone = dropZone(e, li);
      dragCat = null;
      moveCategory(src, id, zone);
    });
  }

  /* presets (and sounds) are moved by dragging their card onto a category */
  var dragPreset = null;

  /* ...and reordered by dragging them onto another card of the same category (left / right half) */
  var ITEMS_KEY = 'items:'; // state.order key prefix for preset order inside a category
  var dragCard = null, dragOrderChanged = false;

  function makePresetDraggable(card, p) {
    card.draggable = true;
    card.setAttribute('data-id', path.basename(p.dir));
    card._preset = p;
    card.addEventListener('dragstart', function (e) {
      dragPreset = p;
      dragCard = card;
      dragOrderChanged = false;
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', p.name); } catch (err) {}
    });
    card.addEventListener('dragend', function () {
      dragPreset = null;
      dragCard = null;
      card.classList.remove('dragging');
      clearDropMarks();
      if (dragOrderChanged) saveCardOrder(p.cat);
    });
    card.addEventListener('dragover', function (e) {
      if (!dragCard || dragCard === card || state.query || !card._preset || card._preset.cat !== dragPreset.cat) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      var r = card.getBoundingClientRect();
      var after = $('grid').classList.contains('list') ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2;
      var ref = after ? card.nextElementSibling : card;
      if (ref === dragCard || dragCard.nextElementSibling === ref) return; // already there
      slideCards(function () { card.parentNode.insertBefore(dragCard, ref); });
      dragOrderChanged = true;
    });
    card.addEventListener('drop', function (e) { if (dragCard && dragOrderChanged) e.preventDefault(); });
  }

  // move cards in the DOM and let the others slide to their new places (FLIP)
  function slideCards(change) {
    var cards = Array.prototype.slice.call($('grid').children);
    var from = cards.map(function (c) { return c.getBoundingClientRect(); });
    change();
    cards.forEach(function (c, i) {
      var to = c.getBoundingClientRect(), dx = from[i].left - to.left, dy = from[i].top - to.top;
      if (!dx && !dy) return;
      c.style.transition = 'none';
      c.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
      void c.offsetWidth;
      c.style.transition = 'transform .28s cubic-bezier(.2, .9, .25, 1)';
      c.style.transform = '';
    });
  }

  function saveCardOrder(cat) {
    var ids = Array.prototype.slice.call($('grid').children)
      .filter(function (c) { return c._preset && c._preset.cat === cat; })
      .map(function (c) { return c.getAttribute('data-id'); });
    state.order[ITEMS_KEY + cat] = ids;
    try { saveOrder(); } catch (e) { return status('Could not save the order: ' + e.message, 'error'); }
    state.presets[cat] = readCategory(cat);
    syncPush('Library: reorder presets in "' + cat + '"');
  }

  function movePreset(p, cat) {
    if (!p || !cat || p.cat === cat) return;
    stopPlayback();
    stopSound();
    var dest = uniqueDir(path.join(state.lib, cat, path.basename(p.dir)));
    try {
      fs.renameSync(p.dir, dest);
    } catch (e) {
      return status('Could not move "' + p.name + '": ' + e.message, 'error');
    }
    loadLibrary();
    render();
    status('"' + p.name + '" moved to "' + catLabel(cat) + '".', 'success');
    syncPush('Library: move "' + p.name + '" -> "' + cat + '"');
  }

  // a category is deleted with everything inside it (sub-categories, presets, sounds)
  function deleteCategory(id) {
    var n = presetsUnder(id).length;
    confirmAction('Remove category',
      '"' + catLabel(id) + '"' + (n ? ' and the ' + n + ' item' + (n === 1 ? '' : 's') + ' inside it' : '') + ' will be permanently removed from the library and from disk. This cannot be undone.',
      function () {
        stopPlayback();
        stopSound();
        try {
          rmrf(path.join(state.lib, id));
        } catch (e) {
          return status('Could not delete: ' + e.message, 'error');
        }
        var par = parentOf(id);
        if (state.order[par]) state.order[par] = state.order[par].filter(function (x) { return x !== baseOf(id); });
        Object.keys(state.order).forEach(function (k) { if (k === id || k.indexOf(id + '/') === 0) delete state.order[k]; });
        saveOrder();
        if (state.currentCat === id || String(state.currentCat).indexOf(id + '/') === 0) state.currentCat = par || null;
        loadLibrary();
        render();
        status('Category "' + catLabel(id) + '" deleted.', 'success');
        syncPush('Library: delete category "' + id + '"');
      }, 'Remove');
  }

  function readCategory(cat) {
    var dir = path.join(state.lib, cat), list = [];
    fs.readdirSync(dir).forEach(function (f) {
      var pdir = path.join(dir, f);
      var metaFile = path.join(pdir, 'meta.json');
      if (!isDir(pdir) || !fs.existsSync(metaFile)) return;
      try {
        var meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        // a sound keeps its audio file, every other preset its preset.aep
        if (!fs.existsSync(path.join(pdir, meta.type === 'sound' ? String(meta.file) : 'preset.aep'))) return;
        meta.dir = pdir;
        meta.cat = cat;
        list.push(meta);
      } catch (e) { /* broken preset - ignore */ }
    });
    // the order set by dragging cards (stored with the category order, so it syncs); new ones go last, by name
    var ord = state.order[ITEMS_KEY + cat] || [];
    list.sort(function (a, b) {
      var ia = ord.indexOf(path.basename(a.dir)), ib = ord.indexOf(path.basename(b.dir));
      if (ia < 0 && ib < 0) return String(a.name).localeCompare(String(b.name));
      if (ia < 0) return 1;
      if (ib < 0) return -1;
      return ia - ib;
    });
    return list;
  }

  function thumbUrl(p) {
    return fileUrl(path.join(p.dir, 'frames', frameName(p.thumb || 1))) + '?v=' + (p.created || 0);
  }

  /* ------------------------------------------------------------------ */
  /* UI: status / busy / modals                                          */
  /* ------------------------------------------------------------------ */

  // status: a small notice at the bottom that fades out (errors stay a little longer; hover keeps it)
  var toast = { timer: 0 };
  function status(msg, kind) {
    var el = $('status'), bar = el.parentNode;
    el.innerHTML = '';
    var span = document.createElement('span');
    if (kind) span.className = kind;
    span.textContent = msg;
    el.title = msg; // long messages are cut off - hover shows the full text
    el.appendChild(span);
    bar.setAttribute('data-kind', kind || '');
    bar.classList.add('show');
    clearTimeout(toast.timer);
    var hide = function () {
      if (bar.matches(':hover')) { toast.timer = setTimeout(hide, 800); return; }
      bar.classList.remove('show');
    };
    toast.timer = setTimeout(hide, kind === 'error' || kind === 'warn' ? 6000 : 2600);
  }

  function busy(text) {
    $('busyText').textContent = text || '';
    $('busy').hidden = !text;
  }

  function openModal(id) { $(id).hidden = false; }
  function closeModal(id) { $(id).hidden = true; }

  Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (b) {
    b.addEventListener('click', function () {
      var m = b.closest('.modal-back');
      if (m) m.hidden = true;
    });
  });

  /* ------------------------------------------------------------------ */
  /* UI: sidebar + grid                                                  */
  /* ------------------------------------------------------------------ */

  // Each category gets its own colour (cycled), like the coloured icon circles on dashboard cards
  var CAT_COLORS = [
    ['#0a84ff', '10, 132, 255'],
    ['#ffd60a', '255, 214, 10'],
    ['#ff9f0a', '255, 159, 10'],
    ['#30d158', '48, 209, 88'],
    ['#bf5af2', '191, 90, 242'],
    ['#ff375f', '255, 55, 95'],
    ['#64d2ff', '100, 210, 255']
  ];
  var CAT_ICON = '<svg class="ic" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  var TEXT_ICON = '<svg class="ic" viewBox="0 0 24 24"><path d="M5 6V5h14v1M12 5v14M9.5 19h5"/></svg>';
  var MOTION_ICON = '<svg class="ic" viewBox="0 0 24 24"><circle cx="15" cy="12" r="5"/><path d="M3 9h4M2 12h5M3 15h4"/></svg>';
  var SOUND_ICON = '<svg class="ic" viewBox="0 0 24 24"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/></svg>';
  var MORE_ICON = '<svg class="ic" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="19" cy="12" r="1.2" fill="currentColor"/></svg>';
  // a top-level folder shows what it holds: text animations, motions, sounds, or a plain folder; sub-folders are folders
  function catIcon(node) {
    if (node.depth > 0) return CAT_ICON;
    var list = presetsUnder(node.id);
    if (!list.length) return CAT_ICON;
    if (list.every(function (p) { return p.type === 'sound'; })) return SOUND_ICON;
    return list.every(function (p) { return p.type === 'motion'; }) ? MOTION_ICON : TEXT_ICON;
  }

  var CHEVRON = '<svg class="ic" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>';

  // folder tree: top-level folders get a colour, sub-folders inherit it
  function renderCats() {
    var ul = $('cats');
    ul.innerHTML = '';
    var add = function (node, color) {
      var li = document.createElement('li');
      var hasKids = node.children.length > 0;
      var open = !!expanded[node.id];
      if (node.id === state.currentCat && !state.query) li.classList.add('active');
      if (node.depth > 0) li.classList.add('sub');
      li.style.paddingLeft = (8 + node.depth * 18) + 'px';
      li.style.setProperty('--cat', color[0]);
      li.style.setProperty('--cat-rgb', color[1]);
      li.innerHTML =
        '<span class="chev' + (hasKids ? '' : ' none') + (open ? ' open' : '') + '">' + (hasKids ? CHEVRON : '') + '</span>' +
        '<span class="cat-icon">' + catIcon(node) + '</span><span class="label"></span><span class="count"></span>';
      li.querySelector('.label').textContent = node.name;
      li.querySelector('.label').title = catLabel(node.id);
      li.querySelector('.count').textContent = presetsUnder(node.id).length;
      makeDraggable(li, node.id);
      li.addEventListener('contextmenu', function (e) { openCatMenu(e, node.id); });

      li.querySelector('.chev').addEventListener('click', function (e) {
        if (!hasKids) return;
        e.stopPropagation();
        expanded[node.id] = !open;
        saveExpanded();
        renderCats();
      });
      li.addEventListener('click', function () {
        showLibEdit(false);
        state.currentCat = node.id;
        state.query = '';
        $('search').value = '';
        if (hasKids && !open) { expanded[node.id] = true; saveExpanded(); }
        render();
      });
      ul.appendChild(li);
      if (open) node.children.forEach(function (c) { add(c, color); });
    };
    state.tree.forEach(function (node, i) { add(node, CAT_COLORS[i % CAT_COLORS.length]); });
  }

  function currentList() {
    if (!state.query) return state.currentCat ? presetsUnder(state.currentCat) : [];
    var q = state.query.toLocaleLowerCase();
    var out = [];
    state.cats.forEach(function (cat) {
      state.presets[cat].forEach(function (p) {
        if (String(p.name).toLocaleLowerCase().indexOf(q) >= 0) out.push(p);
      });
    });
    return out;
  }

  function renderGrid() {
    var grid = $('grid'), list = currentList();
    stopSound();
    stopPlayback();
    grid.innerHTML = '';
    // title line: the category (or the search) and how many items it holds
    var head = $('contentHead');
    head.children[0].textContent = state.query ? 'Results' : (state.currentCat ? state.currentCat.split('/').pop() : '');
    head.children[1].textContent = list.length + (list.length === 1 ? ' item' : ' items');
    head.hidden = !state.query && !state.currentCat;
    grid.classList.toggle('list', list.length > 0 && list.every(function (p) { return p.type === 'sound'; })); // sounds: rows

    $('empty').hidden = list.length > 0;
    if (!list.length) {
      $('empty').innerHTML = state.query
        ? 'Nothing found.'
        : 'This category is empty.<br>Select a text layer or open a composition in the timeline, then press <b>Save to Library</b>.<br>For sound effects press <b>Import sounds</b>.';
    }

    list.forEach(function (p) { grid.appendChild(p.type === 'sound' ? makeSoundCard(p) : makeCard(p)); });
  }

  /* ---------- sound effects: waveform card, play in the panel, Add to the comp ---------- */

  var SOUND_EXT = /\.(wav|mp3|aif|aiff|m4a|aac)$/i;
  var sound = null; // {audio, card, raf}

  function fmtLen(s) {
    s = Math.max(0, s || 0);
    return s < 60 ? (Math.round(s * 10) / 10) + 's' : Math.floor(s / 60) + ':' + ('0' + Math.round(s % 60)).slice(-2);
  }

  // the panel is resized: waveforms are drawn again at their new width (not stretched)
  var waveObserver = window.ResizeObserver ? new ResizeObserver(function (entries) {
    entries.forEach(function (en) {
      var cv = en.target;
      if (!cv.isConnected) return waveObserver.unobserve(cv);
      if (sound && sound.card.contains(cv)) return; // the playing one redraws every frame
      drawWave(cv, cv.__peaks, 0);
    });
  }) : null;

  function drawWave(cv, peaks, played) {
    var dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    var g = cv.getContext('2d'), n = peaks && peaks.length ? peaks.length : 64, bw = w / n;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    var css = getComputedStyle(document.documentElement);
    var on = css.getPropertyValue('--accent').trim() || '#3d8bff', off = '#636366';
    for (var i = 0; i < n; i++) {
      var a = peaks && peaks.length ? peaks[i] : 0.08, bh = Math.max(2, a * h), w1 = Math.max(1.5, Math.min(3, bw - 2));
      g.fillStyle = (i + 0.5) / n <= played ? on : off;
      g.fillRect(i * bw + (bw - w1) / 2, (h - bh) / 2, w1, bh);
    }
  }

  function stopSound() {
    if (!sound) return;
    sound.audio.pause();
    cancelAnimationFrame(sound.raf);
    sound.card.classList.remove('playing');
    drawWave(sound.card.querySelector('canvas'), sound.p.peaks, 0);
    sound = null;
  }

  // at: 0..1 - start from that point of the sound (a click on the waveform); without it a second click stops
  function playSound(card, p, at) {
    var same = sound && sound.card === card;
    if (same && at != null) {
      if (sound.audio.duration) sound.audio.currentTime = at * sound.audio.duration;
      return;
    }
    stopSound();
    if (same) return;
    var audio = new Audio(fileUrl(path.join(p.dir, p.file)));
    if (at) audio.addEventListener('loadedmetadata', function () { audio.currentTime = at * audio.duration; });
    sound = { audio: audio, card: card, p: p, raf: 0 };
    card.classList.add('playing');
    var cv = card.querySelector('canvas');
    var tick = function () {
      if (!sound || sound.audio !== audio) return;
      drawWave(cv, p.peaks, audio.duration ? audio.currentTime / audio.duration : 0);
      sound.raf = requestAnimationFrame(tick);
    };
    audio.addEventListener('ended', stopSound);
    audio.play().then(tick, function () { stopSound(); status('Could not play "' + p.name + '".', 'error'); });
  }

  function addSound(p) {
    host('addSound', path.join(p.dir, p.file), p.name).then(function (r) {
      if (!r.ok) return status(r.error, 'error');
      status('"' + p.name + '" added at the current time.', 'success');
    });
  }

  function makeSoundCard(p) {
    var card = document.createElement('div');
    card.className = 'card sound-card';
    card.innerHTML =
      '<button class="sound-play" title="Play / stop"><svg class="ic i-play" viewBox="0 0 24 24"><path d="M8 5.5v13a1 1 0 0 0 1.5.9l10-6.5a1 1 0 0 0 0-1.7l-10-6.5A1 1 0 0 0 8 5.5z"/></svg>' +
      '<svg class="ic i-stop" viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg></button>' +
      '<span class="name"></span><canvas class="wave"></canvas><span class="cat"></span>' +
      '<button class="card-act primary-act" title="Add to the active composition at the current time">Add</button>' +
      '<span class="sound-len"></span>' +
      '<button class="menu-btn" title="More">' + MORE_ICON + '</button>';
    card.querySelector('.name').textContent = p.name;
    card.querySelector('.name').title = p.name;
    card.querySelector('.sound-len').textContent = fmtLen(p.duration);
    if (state.query || p.cat !== state.currentCat) card.querySelector('.cat').textContent = p.cat.split('/').pop();
    var cv = card.querySelector('canvas');
    cv.__peaks = p.peaks;
    requestAnimationFrame(function () { drawWave(cv, p.peaks, 0); });
    if (waveObserver) waveObserver.observe(cv);

    card.querySelector('.sound-play').addEventListener('click', function (e) { e.stopPropagation(); playSound(card, p); });
    card.querySelector('.card-act').addEventListener('click', function (e) { e.stopPropagation(); addSound(p); });
    card.addEventListener('click', function () { playSound(card, p); });
    // click on the waveform: play from that second
    cv.addEventListener('click', function (e) {
      e.stopPropagation();
      var r = cv.getBoundingClientRect();
      playSound(card, p, Math.max(0, Math.min(0.999, (e.clientX - r.left) / r.width)));
    });
    // drag the card onto a category in the sidebar to move it there
    makePresetDraggable(card, p);
    card.querySelector('.menu-btn').addEventListener('click', function (e) { e.stopPropagation(); openCardMenu(this, p); });
    return card;
  }

  // waveform bars (0..1) and length of an audio file - decoded in the panel
  var audioCtx = null;
  function analyseSound(file) {
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return Promise.resolve({}); }
    var b = fs.readFileSync(file), ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    return new Promise(function (res) {
      audioCtx.decodeAudioData(ab, function (buf) {
        var d = buf.getChannelData(0), N = 64, step = Math.max(1, Math.floor(d.length / N)), peaks = [], max = 0;
        for (var i = 0; i < N; i++) {
          var m = 0;
          for (var j = i * step, e = Math.min(d.length, j + step); j < e; j += 4) m = Math.max(m, Math.abs(d[j]));
          peaks.push(m); max = Math.max(max, m);
        }
        res({ duration: buf.duration, peaks: peaks.map(function (v) { return max ? Math.round(v / max * 100) / 100 : 0; }) });
      }, function () { res({}); });
    });
  }

  // Import sounds: files of the chosen folder go into the current category, sub-folders become sub-categories
  function importSounds() {
    if (!state.currentCat) return status('Choose a category first.', 'error');
    host('pickFolder', 'Choose a folder of sound effects').then(function (r) {
      if (!r.ok || !r.path) return;
      var jobs = [];
      (function walk(dir, cat) {
        fs.readdirSync(dir).forEach(function (f) {
          var full = path.join(dir, f);
          if (f.charAt(0) === '.') return;
          if (isDir(full)) walk(full, cat + '/' + sanitize(f));
          else if (SOUND_EXT.test(f)) jobs.push({ src: full, cat: cat, name: f.replace(/\.[^.]+$/, '') });
        });
      })(r.path, state.currentCat);
      if (!jobs.length) return status('No sound files (wav, mp3, aif, m4a) in this folder.', 'error');

      var added = 0, skipped = 0, i = 0;
      var next = function () {
        if (i >= jobs.length) {
          busy(null);
          loadLibrary();
          render();
          status(added + ' sound' + (added === 1 ? '' : 's') + ' imported' + (skipped ? ', ' + skipped + ' already in the library' : '') + '.', 'success');
          if (added) syncPush('Library: import ' + added + ' sounds');
          return;
        }
        var j = jobs[i++], catDir = path.join(state.lib, j.cat), dir = path.join(catDir, sanitize(j.name));
        busy('Importing sounds... ' + i + ' / ' + jobs.length);
        if (fs.existsSync(path.join(dir, 'meta.json'))) { skipped++; return next(); }
        try {
          mkdirp(catDir);
          if (!fs.existsSync(path.join(catDir, '.keep'))) fs.writeFileSync(path.join(catDir, '.keep'), '');
          dir = uniqueDir(dir);
          mkdirp(dir);
          var file = 'sound' + path.extname(j.src).toLowerCase();
          fs.writeFileSync(path.join(dir, file), fs.readFileSync(j.src));
        } catch (e) { skipped++; return next(); }
        analyseSound(path.join(dir, file)).then(function (a) {
          fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
            name: j.name, type: 'sound', file: file, duration: a.duration || 0, peaks: a.peaks || null, created: Date.now()
          }, null, 2), 'utf8');
          added++;
          next();
        });
      };
      next();
    });
  }

  function makeCard(p) {
    var card = document.createElement('div');
    card.className = 'card';
    // text animations: In / Out (Remove is in the Edit area that opens after them); compositions: Apply
    var actions = p.type === 'complex'
      ? '<button class="card-act primary-act" data-mode="apply" title="Add as a precomp at the current time">Apply</button>'
      : '<button class="card-act primary-act" data-mode="in" title="Add to the start of the selected layers">In</button>' +
        '<button class="card-act primary-act" data-mode="out" title="Add to the end of the selected layers (played in reverse)">Out</button>' +
        '<button class="card-act primary-act" data-mode="inout" title="Add to the start and the end of the selected layers">In·Out</button>';
    // animations: a small corner button takes every Text Library animation off the selected layers
    var removeBtn = p.type === 'complex' ? ''
      : '<button class="card-remove" title="Remove animation from the selected layers (the preset stays in the library)">' +
        '<svg class="ic" viewBox="0 0 24 24"><path d="M9.5 3.5h5M4 6.5h16M6 6.5v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-12M10 10.5v6M14 10.5v6"/></svg></button>';
    card.innerHTML =
      '<div class="thumb"><img alt="">' + removeBtn + '<div class="card-actions">' + actions + '</div></div>' +
      '<div class="meta"><span class="name"></span><span class="cat"></span>' +
      '<button class="menu-btn" title="More">' + MORE_ICON + '</button></div>';

    var img = card.querySelector('img');
    img.src = thumbUrl(p);
    card.querySelector('.name').textContent = p.name;
    card.querySelector('.name').title = p.name;
    card.querySelector('.cat').textContent = p.cat.split('/').pop();
    card.querySelector('.cat').title = p.type === 'complex' ? 'Composition - added as a precomp'
      : p.type === 'motion' ? 'Motion - applied to any selected layer' : 'Text animation - applied to the selected text layers';

    // a click marks the card (its buttons stay visible)
    card.addEventListener('click', function () {
      Array.prototype.forEach.call(card.parentNode.children, function (c) { c.classList.toggle('sel', c === card); });
    });
    card.addEventListener('mouseenter', function () { startPlayback(img, p); });
    card.addEventListener('mouseleave', function () { stopPlayback(); img.src = thumbUrl(p); });
    Array.prototype.forEach.call(card.querySelectorAll('.card-act'), function (b) {
      b.addEventListener('click', function (e) { e.stopPropagation(); applyPreset(p, b.getAttribute('data-mode')); });
      b.addEventListener('dblclick', function (e) { e.stopPropagation(); });
    });
    card.addEventListener('dblclick', function () { applyPreset(p, p.type === 'complex' ? 'apply' : 'in'); });
    var rb = card.querySelector('.card-remove');
    if (rb) {
      rb.addEventListener('click', function (e) { e.stopPropagation(); applyPreset(p, 'remove'); });
      rb.addEventListener('dblclick', function (e) { e.stopPropagation(); });
    }
    card.querySelector('.menu-btn').addEventListener('click', function (e) {
      e.stopPropagation();
      openCardMenu(this, p);
    });
    card.querySelector('.menu-btn').addEventListener('dblclick', function (e) { e.stopPropagation(); });
    makePresetDraggable(card, p);
    return card;
  }

  /* ------------------------------------------------------------------ */
  /* Card menu / delete                                                  */
  /* ------------------------------------------------------------------ */

  var menuPreset = null;

  // show a menu under (or above) a rect, kept inside the window
  function placeMenu(menu, r) {
    menu.hidden = false;
    var left = Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8);
    var top = r.bottom + 4;
    if (top + menu.offsetHeight > window.innerHeight - 8) top = r.top - menu.offsetHeight - 4;
    menu.style.left = Math.max(8, left) + 'px';
    menu.style.top = Math.max(8, top) + 'px';
  }

  function openCardMenu(anchor, p) {
    closeMenus();
    menuPreset = p;
    anchor.classList.add('open');
    placeMenu($('cardMenu'), anchor.getBoundingClientRect());
  }

  // "Move to": every category in tree order; the preset's own category is greyed out
  function openMoveMenu(p, r) {
    var menu = $('moveMenu');
    menu.innerHTML = '<div class="menu-title">Move to</div>';
    var add = function (node) {
      var b = document.createElement('button');
      b.textContent = node.name;
      b.title = catLabel(node.id);
      b.style.paddingLeft = (12 + node.depth * 14) + 'px';
      if (node.id === p.cat) b.disabled = true;
      b.addEventListener('click', function (e) { e.stopPropagation(); closeMenus(); movePreset(p, node.id); });
      menu.appendChild(b);
      node.children.forEach(add);
    };
    state.tree.forEach(add);
    placeMenu(menu, r);
  }

  function closeCardMenu() {
    closeMenus();
  }

  function closeMenus() {
    ['cardMenu', 'moveMenu', 'catMenu'].forEach(function (id) { $(id).hidden = true; });
    Array.prototype.forEach.call(document.querySelectorAll('.menu-btn.open'), function (b) { b.classList.remove('open'); });
  }

  document.addEventListener('click', function (e) {
    var inside = ['cardMenu', 'moveMenu', 'catMenu'].some(function (id) { return !$(id).hidden && $(id).contains(e.target); });
    if (!inside) closeMenus();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeMenus(); });
  // a click outside the cards (empty space, sidebar...) takes the blue outline off the marked card
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('.card, #cardMenu, #moveMenu')) return;
    Array.prototype.forEach.call(document.querySelectorAll('.card.sel'), function (c) { c.classList.remove('sel'); });
  });

  // right click on a category: Remove
  var menuCat = null;
  function openCatMenu(e, id) {
    e.preventDefault();
    closeMenus();
    menuCat = id;
    var m = $('catMenu');
    m.hidden = false; // measured before placing
    placeMenu(m, { left: e.clientX, right: e.clientX + m.offsetWidth, top: e.clientY, bottom: e.clientY });
  }

  /* ------------------------------------------------------------------ */
  /* Motion tab                                                          */
  /* ------------------------------------------------------------------ */

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  // run a host call and report the result in the status bar
  function motion(fn, args, done) {
    host.apply(null, [fn].concat(args || [])).then(function (r) {
      if (!r.ok) return status(r.error, 'error');
      status(done(r), 'success');
    });
  }

  Array.prototype.forEach.call($('anchorPad').querySelectorAll('button'), function (b) {
    b.addEventListener('click', function () {
      var pad = $('anchorPad');
      Array.prototype.forEach.call(pad.querySelectorAll('button'), function (x) { x.classList.remove('active'); });
      b.classList.add('active');
      motion('setAnchor', [+b.getAttribute('data-ax'), +b.getAttribute('data-ay')], function (r) {
        return 'Anchor moved on ' + plural(r.done, 'layer') + (r.skipped ? ' (' + r.skipped + ' skipped)' : '') + '.';
      });
    });
  });

  Array.prototype.forEach.call($('alignPad').querySelectorAll('button'), function (b) {
    b.addEventListener('click', function () {
      motion('alignLayers', [b.getAttribute('data-align')], function (r) {
        return plural(r.count, 'layer') + ' aligned to the ' + r.target + '.';
      });
    });
  });

  // info icons: the explanation opens on hover / focus (CSS); a click keeps it open until the next click
  Array.prototype.forEach.call(document.querySelectorAll('.info-tip'), function (t) {
    t.addEventListener('click', function (e) { e.stopPropagation(); t.classList.toggle('open'); });
  });
  document.addEventListener('click', function () {
    Array.prototype.forEach.call(document.querySelectorAll('.info-tip.open'), function (t) { t.classList.remove('open'); });
  });

  function propCount(n) { return n + (n === 1 ? ' property' : ' properties'); }

  $('mElastic').addEventListener('click', function () {
    motion('addMotionExpression', ['elastic'], function (r) { return 'Elastic added to ' + propCount(r.count) + '.'; });
  });
  $('mBounce').addEventListener('click', function () {
    motion('addMotionExpression', ['bounce'], function (r) { return 'Bounce added to ' + propCount(r.count) + '.'; });
  });

  var seqReverse = false;
  Array.prototype.forEach.call($('seqDir').children, function (b) {
    b.addEventListener('click', function () {
      seqReverse = b.getAttribute('data-rev') === '1';
      Array.prototype.forEach.call($('seqDir').children, function (x) { x.classList.toggle('active', x === b); });
    });
  });

  // -/+ buttons next to the number fields
  Array.prototype.forEach.call(document.querySelectorAll('[data-num]'), function (b) {
    b.addEventListener('click', function (e) {
      e.preventDefault();
      var input = $(b.getAttribute('data-num'));
      var min = input.min !== '' ? +input.min : -9999;
      input.value = Math.max(min, (parseInt(input.value, 10) || 0) + (+b.getAttribute('data-d')));
    });
  });

  $('mSequence').addEventListener('click', function () {
    var offset = parseInt($('seqOffset').value, 10) || 0;
    var step = Math.max(1, parseInt($('seqStep').value, 10) || 1);
    motion('sequenceLayers', [offset, step, seqReverse], function (r) {
      return plural(r.count, 'layer') + ' sequenced - ' + (offset * step) + ' frames between layers (' + offset + ' x ' + step + ').';
    });
  });

  function created(r) { return r.name ? '"' + r.name + '" created.' : 'No layer created.'; }
  Array.prototype.forEach.call(document.querySelectorAll('[data-new]'), function (b) {
    b.addEventListener('click', function () {
      var type = b.getAttribute('data-new');
      if (type !== 'solid') return motion('newLayer', [type], created);
      // solid: pick the colour in the panel's picker first (starts on the last solid colour)
      var last = null;
      try { last = JSON.parse(localStorage.getItem('tl.solidColor') || 'null'); } catch (e) {}
      window.TLColor.open({
        title: 'New solid',
        okLabel: 'Add solid',
        color: last || [1, 1, 1],
        onPick: function (rgb) {
          try { localStorage.setItem('tl.solidColor', JSON.stringify(rgb)); } catch (e) {}
          motion('newLayer', ['solid', rgb], created);
        }
      });
    });
  });

  /* Move: one step per click, repeats while the button is held. Only one call to After Effects
     is in flight at a time - repeats that come in meanwhile are dropped, so holding never piles up. */
  var MV_UNITS = { pos: 'px', rot: '°', scale: '%', opacity: '%' };
  var mvBusy = false;

  function moveStep(b, e) {
    if (mvBusy) return;
    var step = Math.abs(parseFloat($('mvStep').value)) || 1;
    if (e.shiftKey) step *= 10;
    if (e.altKey) step /= 10;
    var kind = b.getAttribute('data-mv');
    var v = b.getAttribute('data-v').split(',').map(function (x) { return +x * step; });
    mvBusy = true;
    host.apply(null, ['moveLayers', kind].concat(v)).then(function (r) {
      mvBusy = false;
      if (!r.ok) return status(r.error, 'error');
      var amount = (+step.toFixed(2)) + MV_UNITS[kind];
      status(r.selection
        ? plural(r.keys, 'selected keyframe') + ' moved ' + amount + ' - other keyframes stay.'
        : plural(r.done, 'layer') + ' moved ' + amount + ' - no keyframes added.', 'success');
    });
  }

  Array.prototype.forEach.call(document.querySelectorAll('[data-mv]'), function (b) {
    var delay = 0, timer = 0, mods = null;
    function stop() { clearTimeout(delay); clearInterval(timer); delay = timer = 0; }
    b.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      mods = { shiftKey: e.shiftKey, altKey: e.altKey };
      moveStep(b, mods);
      stop();
      delay = setTimeout(function () { timer = setInterval(function () { moveStep(b, mods); }, 90); }, 380);
    });
    b.addEventListener('mouseup', stop);
    b.addEventListener('mouseleave', stop);
  });

  /* drag to reorder: grab an item and drag it - it lifts and follows the mouse, the other items
     slide out of the way. A plain click still works, dragging starts only after the mouse moves.
     The order is remembered between sessions. */
  function makeSortable(box, itemSel, handleSel, idAttr, storeKey) {
    var drag = null;

    function items() { return Array.prototype.slice.call(box.querySelectorAll(itemSel)); }

    function save() {
      var ids = items().map(function (c) { return c.getAttribute(idAttr); });
      try { localStorage.setItem(storeKey, JSON.stringify(ids)); } catch (e) {}
    }

    (function restore() {
      var ids = [];
      try { ids = JSON.parse(localStorage.getItem(storeKey) || '[]') || []; } catch (e) { ids = []; }
      ids.forEach(function (id) {
        var c = box.querySelector(itemSel + '[' + idAttr + '="' + id + '"]');
        if (c) box.appendChild(c);
      });
    })();

    // mouse position relative to the box's offset parent (same space as offsetLeft / offsetTop of the items)
    function point(e) {
      var par = items()[0].offsetParent, r = par.getBoundingClientRect();
      return { x: e.clientX - r.left - par.clientLeft + par.scrollLeft, y: e.clientY - r.top - par.clientTop + par.scrollTop };
    }

    // move an item in the DOM and slide the others from where they were to their new place (FLIP)
    function move(item, ref) {
      var others = items().filter(function (c) { return c !== item; });
      others.forEach(function (c) { c._from = c.getBoundingClientRect(); });
      var oldX = item.offsetLeft, oldY = item.offsetTop;
      box.insertBefore(item, ref);
      // keep the dragged item visually where it is, its layout slot just changed
      drag.x += oldX - item.offsetLeft;
      drag.y += oldY - item.offsetTop;
      others.forEach(function (c) {
        c.style.transition = 'none';
        c.style.transform = '';
        var to = c.getBoundingClientRect(), dx = c._from.left - to.left, dy = c._from.top - to.top;
        if (!dx && !dy) { c.style.transition = ''; return; }
        c.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        void c.offsetWidth;
        c.style.transition = '';
        c.style.transform = '';
      });
    }

    // find the slot under the mouse: first half of an item -> before it, second half -> after it
    // (top / bottom halves for full-width items, left / right for tiles)
    function reorderAt(p) {
      var list = items();
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c === drag.item) continue;
        if (p.x < c.offsetLeft || p.x > c.offsetLeft + c.offsetWidth || p.y < c.offsetTop || p.y > c.offsetTop + c.offsetHeight) continue;
        var first = c.offsetWidth > box.clientWidth * 0.6 ? p.y < c.offsetTop + c.offsetHeight / 2 : p.x < c.offsetLeft + c.offsetWidth / 2;
        var ref = first ? c : c.nextElementSibling;
        if (ref !== drag.item && ref !== drag.item.nextElementSibling) move(drag.item, ref);
        return;
      }
    }

    // follow the mouse with a little lag, tilt by speed, scale up on pick-up
    function tick() {
      var tx = drag.p.x - drag.gx - drag.item.offsetLeft;
      var ty = drag.p.y - drag.gy - drag.item.offsetTop;
      drag.x += (tx - drag.x) * 0.35;
      drag.y += (ty - drag.y) * 0.35;
      drag.r += (Math.max(-7, Math.min(7, (tx - drag.x) * 0.12)) - drag.r) * 0.2;
      drag.s += (1.05 - drag.s) * 0.25;
      drag.item.style.transform = 'translate(' + drag.x.toFixed(2) + 'px,' + drag.y.toFixed(2) + 'px) rotate(' + drag.r.toFixed(2) + 'deg) scale(' + drag.s.toFixed(3) + ')';
      drag.raf = requestAnimationFrame(tick);
    }

    // the click that ends a drag must not also press the button underneath
    function swallowClick(e) { e.stopPropagation(); e.preventDefault(); }

    function onMove(e) {
      drag.p = point(e);
      if (!drag.on) {
        if (Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 5) return;
        drag.on = true;
        drag.item.classList.add('lifted');
        box.classList.add('sorting');
        document.body.classList.add('item-dragging');
        drag.raf = requestAnimationFrame(tick);
      }
      reorderAt(drag.p);
    }

    function onUp() {
      var d = drag;
      drag = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (!d.on) return;
      cancelAnimationFrame(d.raf);
      var item = d.item;
      // let the item spring back into its slot
      item.classList.remove('lifted');
      item.classList.add('settling');
      item.style.transform = '';
      box.classList.remove('sorting');
      document.body.classList.remove('item-dragging');
      setTimeout(function () { item.classList.remove('settling'); }, 450);
      document.addEventListener('click', swallowClick, true);
      setTimeout(function () { document.removeEventListener('click', swallowClick, true); }, 0);
      save();
    }

    items().forEach(function (item) {
      item.classList.add('sort-item');
      var handle = handleSel ? item.querySelector(handleSel) : item;
      handle.addEventListener('mousedown', function (e) {
        if (e.button !== 0 || drag) return;
        e.preventDefault();
        var p = point(e);
        drag = {
          item: item, on: false, p: p, sx: e.clientX, sy: e.clientY,
          gx: p.x - item.offsetLeft, gy: p.y - item.offsetTop,
          x: 0, y: 0, r: 0, s: 1, raf: 0
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    });
  }

  // cards are dragged by their header, new-layer tiles by the whole tile
  Array.prototype.forEach.call(document.querySelectorAll('.motion-deck'), function (deck) {
    makeSortable(deck, '.m-card', '.m-head', 'data-card', deck.getAttribute('data-order'));
  });

  // sections fold with a click on their header; remembered per section
  var folded = {};
  try { folded = JSON.parse(localStorage.getItem('tl.folded') || '{}') || {}; } catch (e) {}
  Array.prototype.forEach.call(document.querySelectorAll('.m-card[data-card]'), function (card) {
    var id = card.getAttribute('data-card'), btn = card.querySelector('.m-fold');
    card.classList.toggle('folded', !!folded[id]);
    if (!btn) return;
    btn.addEventListener('mousedown', function (e) { e.stopPropagation(); }); // not a drag
    card.querySelector('.m-head').addEventListener('click', function () { // (a drag swallows its click)
      folded[id] = !folded[id];
      card.classList.toggle('folded', folded[id]);
      try { localStorage.setItem('tl.folded', JSON.stringify(folded)); } catch (e2) {}
    });
  });
  makeSortable(document.querySelector('.m-layers'), '.m-layer', null, 'data-new', 'tl.newLayerOrder');

  /* ------------------------------------------------------------------ */
  /* Duration popover                                                    */
  /* ------------------------------------------------------------------ */

  var DUR_CHIPS = [5, 10, 15, 20, 30, 60];
  var dur = { fps: 25, old: 0 };

  function timecode(sec, fps) {
    var f = Math.round(fps) || 25;
    var frames = Math.round(sec * fps);
    var ff = frames % f, s = Math.floor(frames / f);
    var pad = function (n) { return ('0' + n).slice(-2); };
    return Math.floor(s / 3600) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60) + ':' + pad(ff);
  }

  function fmtSec(v) { return (Math.round(v * 100) / 100) + 's'; }

  function durValue() { return parseFloat($('durInput').value); }

  function durUpdate() {
    var v = durValue();
    $('durTc').textContent = v > 0 ? timecode(v, dur.fps) : '—';
    Array.prototype.forEach.call($('durChips').children, function (c) {
      c.classList.toggle('active', +c.getAttribute('data-sec') === v);
    });
    $('durOk').disabled = !(v > 0);
  }

  function durSet(v) {
    $('durInput').value = Math.max(0.1, Math.round(v * 100) / 100);
    durUpdate();
  }

  DUR_CHIPS.forEach(function (s) {
    var c = document.createElement('button');
    c.className = 'dur-chip';
    c.setAttribute('data-sec', s);
    c.textContent = s + 's';
    c.addEventListener('click', function () { durSet(s); });
    $('durChips').appendChild(c);
  });

  Array.prototype.forEach.call(document.querySelectorAll('.dur-step'), function (b) {
    b.addEventListener('click', function (e) {
      var step = +b.getAttribute('data-step') * (e.shiftKey ? 0.5 : 1);
      durSet((durValue() || 0) + step);
    });
  });

  $('durInput').addEventListener('input', durUpdate);
  $('durInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') durApply(); });
  $('durOk').addEventListener('click', durApply);

  // Shown in the Edit tab for the comp currently loaded there (r = getTexts result)
  function durShow(r) {
    dur.target = r;
    dur.fps = r.fps;
    dur.old = r.duration;
    $('durOld').textContent = 'now ' + fmtSec(r.duration);
    durSet(r.duration);
    sizeShow(r.width, r.height);
    $('durBox').hidden = false;
  }

  /* ------------------------------------------------------------------ */
  /* Composition size (Edit tab)                                         */
  /* ------------------------------------------------------------------ */

  var size = { w: 0, h: 0, linked: false };

  function gcd(a, b) { return b ? gcd(b, a % b) : a; }

  function ratioText(w, h) {
    if (!(w > 0 && h > 0)) return '';
    var g = gcd(w, h), rw = w / g, rh = h / g;
    return rw <= 32 && rh <= 32 ? rw + ':' + rh : (w / h).toFixed(3);
  }

  function sizeShow(w, h) {
    size.w = w;
    size.h = h;
    $('sizeW').value = w;
    $('sizeH').value = h;
    $('sizeOld').textContent = 'now ' + w + '×' + h;
    sizeUpdate();
  }

  function sizeVals() { return [Math.round(parseFloat($('sizeW').value)), Math.round(parseFloat($('sizeH').value))]; }

  function sizeUpdate() {
    var v = sizeVals();
    var valid = v[0] >= 4 && v[0] <= 30000 && v[1] >= 4 && v[1] <= 30000;
    $('sizeRatio').textContent = valid ? ratioText(v[0], v[1]) : '—';
    $('sizeOk').disabled = !valid || (v[0] === size.w && v[1] === size.h);
  }

  $('sizeW').addEventListener('input', function () {
    var w = parseFloat(this.value);
    if (size.linked && w > 0 && size.w) $('sizeH').value = Math.round(w * size.h / size.w);
    sizeUpdate();
  });
  $('sizeH').addEventListener('input', function () {
    var h = parseFloat(this.value);
    if (size.linked && h > 0 && size.h) $('sizeW').value = Math.round(h * size.w / size.h);
    sizeUpdate();
  });
  ['sizeW', 'sizeH'].forEach(function (id) {
    $(id).addEventListener('keydown', function (e) { if (e.key === 'Enter') sizeApply(); });
  });

  $('sizeLink').addEventListener('click', function () {
    size.linked = !size.linked;
    this.classList.toggle('active', size.linked);
  });

  $('sizeSwap').addEventListener('click', function () {
    var w = $('sizeW').value;
    $('sizeW').value = $('sizeH').value;
    $('sizeH').value = w;
    sizeUpdate();
  });

  $('sizeOk').addEventListener('click', sizeApply);

  function sizeApply() {
    var v = sizeVals(), t = dur.target;
    if (!t || $('sizeOk').disabled) return;
    host('setCompSize', t.compId, v[0], v[1]).then(function (r) {
      if (!r.ok) return status(r.error, 'error');
      status('"' + r.name + '" ' + size.w + '×' + size.h + ' → ' + r.width + '×' + r.height, 'success');
      sizeShow(r.width, r.height);
      readSelection(); // layer positions changed - refresh the fields
    });
  }

  function durApply() {
    var v = durValue(), t = dur.target;
    if (!(v > 0) || !t) return;
    host('setDuration', v, t.compId, t.outerId, t.layerIndex).then(function (r) {
      if (!r.ok) return status(r.error, 'error');
      status('"' + r.name + '" ' + fmtSec(dur.old) + ' → ' + fmtSec(r.duration) + ' (' + r.layers + ' layer' + (r.layers === 1 ? '' : 's') + ' extended)', 'success');
      dur.old = r.duration;
      $('durOld').textContent = 'now ' + fmtSec(r.duration);
      durSet(r.duration);
    });
  }

  Array.prototype.forEach.call($('cardMenu').querySelectorAll('button'), function (b) {
    b.addEventListener('click', function () {
      var p = menuPreset, action = b.getAttribute('data-action');
      var r = $('cardMenu').getBoundingClientRect();
      closeCardMenu();
      if (!p) return;
      if (action === 'move') {
        // opened from this click - keep the document click handler from closing it right away
        setTimeout(function () { openMoveMenu(p, { left: r.left, right: r.right, top: r.top, bottom: r.top - 4 }); }, 0);
      }
      if (action === 'reveal') host('revealFolder', p.dir);
      if (action === 'delete') {
        confirmAction('Delete preset', '"' + p.name + '" will be permanently removed from the library and from disk. This cannot be undone.', function () {
          deletePreset(p);
        });
      }
    });
  });

  var confirmCallback = null;

  // okLabel: text of the confirm button (default "Delete", shown in red)
  function confirmAction(title, text, cb, okLabel) {
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('btnConfirmOk').textContent = okLabel || 'Delete';
    $('btnConfirmOk').classList.toggle('danger', !okLabel);
    confirmCallback = cb;
    openModal('confirmModal');
  }

  $('btnConfirmOk').addEventListener('click', function () {
    closeModal('confirmModal');
    var cb = confirmCallback;
    confirmCallback = null;
    if (cb) cb();
  });

  function deletePreset(p) {
    stopPlayback();
    stopSound();
    try {
      rmrf(p.dir);
    } catch (e) {
      status('Could not delete: ' + e.message, 'error');
      return;
    }
    loadLibrary();
    render();
    status('"' + p.name + '" deleted.', 'success');
    syncPush('Library: delete "' + p.name + '"');
  }

  /* ------------------------------------------------------------------ */
  /* Deep copy                                                           */
  /* ------------------------------------------------------------------ */

  $('btnCropPre').addEventListener('click', function (e) {
    var whole = e.shiftKey;
    busy('Crop precomp...');
    host('cropPrecomp', whole).then(function (r) {
      busy(null);
      if (!r.ok) return status(r.error, 'error');
      var notes = [];
      if (r.leaves) notes.push('the animation leaves this box at other times - undo and Shift-click to fit all of it');
      if (r.glow) notes.push('glow / shadow / blur past the edge is cut');
      status('"' + r.name + '" - ' + r.width + ' x ' + r.height + ', ' + plural(r.layers, 'layer') + (notes.length ? '. Note: ' + notes.join('; ') : '') + '.', notes.length ? 'warn' : 'success');
    });
  });

  $('btnDeepCopy').addEventListener('click', function () {
    busy('Deep Copy...');
    host('deepCopy').then(function (r) {
      busy(null);
      if (!r.ok) return status(r.error, 'error');
      status('"' + r.name + '" created - ' + r.comps + ' composition' + (r.comps === 1 ? '' : 's') + ' copied independently.', 'success');
      if (!$('view-edit').hidden) readSelection();
    });
  });

  function render() {
    renderCats();
    renderGrid();
  }

  /* ------------------------------------------------------------------ */
  /* Hover preview playback                                              */
  /* ------------------------------------------------------------------ */

  var player = null;

  function startPlayback(img, p) {
    stopPlayback();
    var n = p.frames || 1;
    if (n < 2) return;
    var urls = [];
    for (var i = 1; i <= n; i++) {
      urls.push(fileUrl(path.join(p.dir, 'frames', frameName(i))) + '?v=' + (p.created || 0));
    }
    // preload so playback is smooth after the first loop
    var cache = urls.map(function (u) { var im = new Image(); im.src = u; return im; });
    // frame chosen from the clock on every screen refresh: steady timing, no drift or bursts
    var me = { cache: cache, raf: 0 }, t0 = performance.now(), shown = 0, fps = p.fps || 15;
    function tick(now) {
      if (player !== me) return;
      var idx = Math.floor((now - t0) * fps / 1000) % urls.length;
      // wait for a frame that is still loading instead of flashing an empty image
      if (idx !== shown && cache[idx].complete) {
        shown = idx;
        img.src = urls[idx];
      }
      me.raf = requestAnimationFrame(tick);
    }
    player = me;
    me.raf = requestAnimationFrame(tick);
  }

  function stopPlayback() {
    if (player) {
      cancelAnimationFrame(player.raf);
      player = null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Apply                                                               */
  /* ------------------------------------------------------------------ */

  /* Edit area above the cards: opens after In / Out with the text layers the animation went on -
     text, colour, size... (the same editor as Layer > Composition) and Remove for the animation */
  /* Motion presets: 8 arrows around a ball (shown on hover) - the side the In comes from,
     the Out goes back there; Distance scales the move. Changes the selected layers live. */
  var DIRS = [
    [-135, 'Top left'], [-90, 'Top'], [-45, 'Top right'], [180, 'Left'],
    [0, 'Right'], [135, 'Bottom left'], [90, 'Bottom'], [45, 'Bottom right']
  ];
  var dirState = { dir: -999, dist: 100, ni: 90 };
  var ARROW = '<svg class="ic" viewBox="0 0 24 24"><path d="M5 12h13M13 7l5 5-5 5"/></svg>';
  (function buildDirStage() {
    var stage = $('dirStage');
    DIRS.forEach(function (d) {
      var b = document.createElement('button');
      var a = d[0] * Math.PI / 180;
      b.className = 'dir-btn';
      b.setAttribute('data-dir', d[0]);
      b.title = 'From ' + d[1].toLowerCase();
      b.style.left = (50 + 37 * Math.cos(a)) + '%';
      b.style.top = (50 + 37 * Math.sin(a)) + '%';
      b.innerHTML = ARROW;
      // the arrow points at the ball: the way the layer moves in
      b.querySelector('svg').style.transform = 'rotate(' + (d[0] + 180) + 'deg)';
      b.addEventListener('click', function () { setDir(d[0], dirState.dist); });
      stage.appendChild(b);
    });
  })();
  function snapDir(deg) {
    var best = DIRS[0], bd = 1e9;
    DIRS.forEach(function (d) {
      var diff = Math.abs(((deg - d[0]) % 360 + 540) % 360 - 180);
      if (diff < bd) { bd = diff; best = d; }
    });
    return best;
  }
  function paintDir() {
    var active = snapDir(dirState.dir > -998 ? dirState.dir : dirState.ni);
    Array.prototype.forEach.call(document.querySelectorAll('.dir-btn'), function (b) {
      b.classList.toggle('on', +b.getAttribute('data-dir') === active[0]);
    });
    $('dirName').textContent = 'From ' + active[1].toLowerCase() + (dirState.dir > -998 ? '' : ' (saved)');
    $('dirDist').value = Math.min(300, dirState.dist);
    $('dirDistNum').value = Math.round(dirState.dist);
    window.TLUi.paint($('dirDist'));
    $('dirReset').classList.toggle('changed', dirState.dir > -998 || dirState.dist !== 100);
  }
  function setDir(dir, dist) {
    // picking the saved side again = as saved
    if (dir > -998 && snapDir(dirState.ni)[0] === dir && Math.abs(dirState.ni - dir) < 23) dir = -999;
    dirState.dir = dir;
    dirState.dist = dist;
    paintDir();
    host('motionDirection', dir, dist).then(function (r) {
      if (!r.ok) return status(r.error, 'error');
      if (!r.count) return status('Select the layers the motion went on.', 'error');
    });
  }
  var distTimer = null;
  function distFrom(v) {
    v = Math.max(1, Math.min(1000, +v || 100));
    dirState.dist = v;
    paintDir();
    clearTimeout(distTimer);
    distTimer = setTimeout(function () { setDir(dirState.dir, v); }, 180);
  }
  $('dirDist').addEventListener('input', function () { distFrom(this.value); });
  $('dirDistNum').addEventListener('change', function () { distFrom(this.value); });
  $('dirReset').addEventListener('click', function () { setDir(-999, 100); });

  function showLibDir(isMotion) {
    $('libDir').hidden = true;
    if (!isMotion) return Promise.resolve();
    return host('motionDirection', null, 0).then(function (r) {
      if (!r.ok || !r.count) return;
      dirState = { dir: r.dir, dist: r.dist, ni: r.ni };
      paintDir();
      $('libDir').hidden = false;
    });
  }

  function openLibEdit(presetName, applied, isMotion) {
    Promise.all([host('selectedTexts'), showLibDir(isMotion)]).then(function (res) {
      var r = res[0];
      var texts = r.ok ? r.texts : [];
      if (!texts.length && !applied) return;
      var list = $('libEditList');
      list.innerHTML = '';
      texts.forEach(function (t) { list.appendChild(makeEditItem(t)); });
      $('libEditSub').textContent = presetName + ' · ' + plural(texts.length || applied, 'layer');
      showLibEdit(true);
    });
  }
  // the Edit area fills the content (cards hidden) until it is closed
  function showLibEdit(on) {
    $('libEdit').hidden = !on;
    document.querySelector('.content').classList.toggle('editing', on);
    if (on) document.querySelector('.content').scrollTop = 0;
  }
  $('libEditClose').addEventListener('click', function () { showLibEdit(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('libEdit').hidden && !document.querySelector('.modal-back:not([hidden])')) showLibEdit(false); });
  $('libEditRemove').addEventListener('click', function () {
    busy('Removing animation...');
    host('removePreset', '').then(function (r) {
      busy(null);
      if (!r.ok) return status(r.error, 'error');
      showLibEdit(false);
      status('Animation removed - ' + plural(r.layers, 'layer') + ' back to static.', 'success');
    });
  });

  // mode: 'apply' (composition) | 'in' | 'out' | 'remove' (text animation)
  function applyPreset(p, mode) {
    var aep = path.join(p.dir, 'preset.aep');
    if (mode === 'remove') {
      busy('Removing animation...');
      host('removePreset', p.name).then(function (r) {
        busy(null);
        if (!r.ok) return status(r.error, 'error');
        status('Animation removed - ' + r.layers + ' layer' + (r.layers === 1 ? '' : 's') + ' back to static.', 'success');
      });
    } else if (p.type === 'complex') {
      busy('Adding composition...');
      host('applyComplex', aep, p.compName, p.name).then(function (r) {
        busy(null);
        if (!r.ok) return status(r.error, 'error');
        status('"' + p.name + '" added. Edit its texts in the Edit tab.', 'success');
        readSelection();
      });
    } else {
      busy('Applying animation...');
      host('applySimple', aep, p.compName, mode, p.name).then(function (r) {
        busy(null);
        if (!r.ok) return status(r.error, 'error');
        if (!r.applied) return status('None of the selected layers is a text layer.', 'error');
        openLibEdit(p.name, r.applied, true);
        var msg = '"' + p.name + '" (' + (mode === 'out' ? 'Out' : mode === 'inout' ? 'In + Out' : 'In') + ') applied to ' + r.applied + ' layer' + (r.applied === 1 ? '' : 's') + '.';
        if (r.skipped) msg += ' (' + r.skipped + ' non-text layer' + (r.skipped === 1 ? '' : 's') + ' skipped)';
        if (r.warnings && r.warnings.length) {
          status(msg + ' Problems: ' + r.warnings.join(' | '), 'warn');
        } else {
          status(msg, 'success');
        }
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Save                                                                */
  /* ------------------------------------------------------------------ */

  var TYPE_HINTS = {
    simple: 'Select ONE animated text layer in the timeline. Keyframes, text animators, effects and masks are saved.',
    motion: 'Select ONE animated layer (e.g. a shape) in the timeline. Its keyframes, expressions and effects are saved and can go on any layer; the preview shows a ball.',
    complex: 'The composition open in the timeline is saved as a whole. The preview is rendered from its work area.'
  };

  function setSaveType(t) {
    state.saveType = t;
    Array.prototype.forEach.call($('saveType').children, function (b) {
      b.classList.toggle('active', b.getAttribute('data-type') === t);
    });
    $('saveTypeHint').textContent = TYPE_HINTS[t];
  }

  function openSave() {
    var sel = $('saveCat');
    sel.innerHTML = '';
    state.cats.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c;
      o.textContent = catLabel(c);
      sel.appendChild(o);
    });
    if (state.currentCat) sel.value = state.currentCat;
    var cur = String(state.currentCat || '').toLowerCase();
    if (/complex/.test(cur)) setSaveType('complex');
    else if (/motion/.test(cur)) setSaveType('motion');
    else if (/simple/.test(cur)) setSaveType('simple');
    else setSaveType(state.saveType);
    $('saveName').value = '';
    openModal('saveModal');
    $('saveName').focus();
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // Frames are written by After Effects possibly asynchronously - wait until they exist on disk.
  function waitForFrames(dir, total) {
    var started = Date.now(), lastChange = Date.now(), lastCount = -1;
    function count() {
      var c = 0;
      while (c < total && fs.existsSync(path.join(dir, frameName(c + 1)))) c++;
      return c;
    }
    function tick() {
      var c = count();
      if (c !== lastCount) { lastCount = c; lastChange = Date.now(); }
      busy('Rendering preview... ' + c + ' / ' + total);
      if (c >= total) return sleep(300).then(function () { return c; });
      if (Date.now() - lastChange > 20000 || Date.now() - started > 180000) return Promise.resolve(c);
      return sleep(250).then(tick);
    }
    return tick();
  }

  function doSave() {
    var name = $('saveName').value.trim();
    var cat = $('saveCat').value;
    var type = state.saveType;
    if (!name) { $('saveName').focus(); return; }
    if (!cat) return;

    closeModal('saveModal');
    var dest = uniqueDir(path.join(state.lib, cat, sanitize(name)));
    var info = null;

    busy('Saving project...');
    host('saveBegin', type, dest)
      .then(function (r) {
        if (!r.ok) throw new Error(r.error);
        info = r;
        return waitForFrames(path.join(dest, 'frames'), r.frames);
      })
      .then(function (got) {
        info.framesGot = got;
        busy('Writing to library...');
        return host('saveFinish');
      })
      .then(function (r) {
        if (!r.ok) throw new Error(r.error);
        var frames = Math.max(1, info.framesGot);
        var meta = {
          name: name,
          type: type,
          compName: info.compName,
          frames: frames,
          fps: info.fps,
          thumb: Math.min(info.thumb, frames),
          width: info.width,
          height: info.height,
          created: Date.now()
        };
        fs.writeFileSync(path.join(dest, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
        busy(null);
        state.currentCat = cat;
        state.query = '';
        $('search').value = '';
        loadLibrary();
        render();
        status('"' + name + '" saved to the library.', 'success');
        syncPush('Library: add "' + name + '"');
      })
      .catch(function (e) {
        busy(null);
        try { rmrf(dest); } catch (ignore) {}
        status('Not saved: ' + e.message, 'error');
      });
  }

  /* ------------------------------------------------------------------ */
  /* Categories                                                          */
  /* ------------------------------------------------------------------ */

  function openAddCat() {
    var sel = $('catParent');
    sel.innerHTML = '<option value="">(top level)</option>';
    state.cats.forEach(function (c) {
      var o = document.createElement('option');
      o.value = c;
      o.textContent = catLabel(c);
      sel.appendChild(o);
    });
    sel.value = state.currentCat || '';
    $('catName').value = '';
    openModal('catModal');
    $('catName').focus();
  }

  function doAddCat() {
    var name = sanitize($('catName').value);
    if (!$('catName').value.trim()) { $('catName').focus(); return; }
    var parent = $('catParent').value;
    var id = parent ? parent + '/' + name : name;
    var p = path.join(state.lib, id);
    if (isDir(p)) { status('A category with this name already exists here.', 'error'); return; }
    mkdirp(p);
    fs.writeFileSync(path.join(p, '.keep'), ''); // git does not track empty folders
    closeModal('catModal');
    state.currentCat = id;
    state.query = '';
    $('search').value = '';
    expandTo(id);
    saveExpanded();
    loadLibrary();
    render();
    status('Category "' + catLabel(id) + '" created.', 'success');
    syncPush('Library: add category "' + id + '"');
  }

  /* ------------------------------------------------------------------ */
  /* Edit tab                                                            */
  /* ------------------------------------------------------------------ */

  function toUi(t) { return String(t).replace(/\r\n|\r|\u0003/g, '\n'); }
  function toAe(t) { return String(t).replace(/\r\n|\n/g, '\r'); }

  var editLoaded = false;

  function readSelection() {
    return host('getTexts').then(function (r) {
      // Nothing suitable selected: keep showing what was loaded before
      if (!r.ok) {
        if (!editLoaded) {
          $('editTitle').textContent = r.error;
          $('durBox').hidden = true;
        }
        return;
      }
      editLoaded = true;
      var list = $('editList');
      list.innerHTML = '';
      $('editTitle').textContent = r.name;
      durShow(r);
      if (!r.texts.length) {
        list.innerHTML = '<p class="hint">No text layers found in this composition.</p>';
        return;
      }
      r.texts.forEach(function (t) { list.appendChild(makeEditItem(t)); });
    });
  }

  // Watch the After Effects selection while the Edit tab is open and load the new comp automatically.
  var selPoll = { timer: null, key: null, busy: false };

  function pollSelection() {
    if (selPoll.busy || document.hidden) return;
    selPoll.busy = true;
    evalScript('TL.selectionKey()').then(function (key) {
      if (typeof key !== 'string' || key.indexOf('EvalScript') === 0) return;
      if (!key) { selPoll.key = ''; return; } // nothing selected: keep the view, reload when something is picked again
      if (key === selPoll.key) return;
      selPoll.key = key;
      return readSelection();
    }).then(function () { selPoll.busy = false; }, function () { selPoll.busy = false; });
  }

  function watchSelection(on) {
    clearInterval(selPoll.timer);
    selPoll.timer = null;
    if (!on) return;
    selPoll.key = null; // force a load when the tab opens
    pollSelection();
    selPoll.timer = setInterval(pollSelection, 700);
  }

  // icon instead of a written label (the name is in the tooltip); drag the icon left / right to change
  var TEXT_PROPS = [
    { key: 'fontSize', label: 'Font Size', min: 1, step: 1,
      icon: '<svg viewBox="0 0 16 16"><path d="M2 4V3h7v1M5.5 3v10M4 13h3"/><path d="M10 8V7.2h4.5V8M12.25 7.2V13M11.2 13h2.1"/></svg>' },
    { key: 'tracking', label: 'Letter Spacing', min: -1000, step: 1,
      icon: '<svg viewBox="0 0 16 16"><path d="M3 9l2-6 2 6M3.7 7h2.6M9 9l2-6 2 6M9.7 7h2.6"/><path d="M2.5 13h11M2.5 13l1.5-1.2M2.5 13l1.5 1.2M13.5 13L12 11.8M13.5 13L12 14.2"/></svg>' },
    { key: 'leading', label: 'Line Spacing', min: 0, step: 1,
      icon: '<svg viewBox="0 0 16 16"><path d="M7 4h7M7 8h7M7 12h7"/><path d="M3 2.5v11M3 2.5L1.8 4M3 2.5L4.2 4M3 13.5L1.8 12M3 13.5L4.2 12"/></svg>' },
    { key: 'x', label: 'Move X', min: -100000, step: 1, move: true, title: 'Left / right (px)',
      icon: '<svg viewBox="0 0 16 16"><path d="M2 8h12M2 8l2.5-2.5M2 8l2.5 2.5M14 8l-2.5-2.5M14 8l-2.5 2.5"/></svg>' },
    { key: 'y', label: 'Move Y', min: -100000, step: 1, move: true, title: 'Up / down (px)',
      icon: '<svg viewBox="0 0 16 16"><path d="M8 2v12M8 2L5.5 4.5M8 2l2.5 2.5M8 14l-2.5-2.5M8 14l2.5-2.5"/></svg>' }
  ];

  function roundNum(v) { return Math.round(v * 10) / 10; }

  function fieldValue(def, state) {
    if (def.key === 'leading' && (state.autoLeading || !state.leading)) return null; // Auto
    return typeof state[def.key] === 'number' ? state[def.key] : null;
  }

  function makeEditItem(t) {
    var wrap = document.createElement('div');
    wrap.className = 'edit-item';
    wrap.innerHTML =
      '<label><b></b> <span></span><button class="reset" title="Reset text to its original">&#x21BA;</button></label>' +
      '<textarea spellcheck="false"></textarea><div class="text-props"></div>';
    wrap.querySelector('b').textContent = t.layer;
    wrap.querySelector('span').textContent = '· ' + t.compName;
    wrap._t = t;

    // All calls for this layer run one after another so moves/resets never overlap.
    var chain = Promise.resolve(), flashTimer = null;
    function call(fn, arg, updateFields) {
      chain = chain.then(function () {
        return host(fn, t.compId, t.index, arg).then(function (r) {
          if (!r.ok) return status(r.error, 'error');
          if (r.warning) status(r.warning, 'warn');
          wrap.classList.add('saved');
          clearTimeout(flashTimer);
          flashTimer = setTimeout(function () { wrap.classList.remove('saved'); }, 600);
          if (updateFields) applyState(r.state);
        });
      });
    }

    // text
    var ta = wrap.querySelector('textarea');
    ta.value = toUi(t.text);
    ta.rows = Math.min(6, ta.value.split('\n').length);
    var lastText = ta.value, textTimer = null;
    function pushText() {
      clearTimeout(textTimer);
      if (ta.value === lastText) return;
      lastText = ta.value;
      ta.rows = Math.min(6, lastText.split('\n').length);
      call('setTextProps', { text: toAe(lastText) });
    }
    ta.addEventListener('input', function () {
      clearTimeout(textTimer);
      textTimer = setTimeout(pushText, 600);
    });
    ta.addEventListener('blur', pushText);
    wrap.querySelector('.reset').addEventListener('click', function () {
      clearTimeout(textTimer);
      call('resetTextProp', 'text', true);
    });

    // numeric fields
    var row = wrap.querySelector('.text-props');
    var fields = {};
    TEXT_PROPS.forEach(function (def) {
      var f = makePropField(def, fieldValue(def, t), function (v, prev) {
        var p = {};
        if (def.move) p.move = def.key === 'x' ? [v - prev, 0] : [0, v - prev];
        else p[def.key] = v;
        call('setTextProps', p);
      }, function () {
        call('resetTextProp', def.key, true);
      }, def.key === 'leading' ? function () {
        // Auto leading in AE = font size * 1.2
        var fs = fields.fontSize && fields.fontSize.get();
        return fs ? Math.round(fs * 1.2) : 0;
      } : null);
      fields[def.key] = f;
      row.appendChild(f.el);
    });

    var align = makeAlignField(t.justification, function (v) {
      call('setTextProps', { justification: v });
    }, function () {
      call('resetTextProp', 'justification', true);
    });
    row.appendChild(align.el);

    var color = makeColorField(t.fillColor, function (rgb) {
      call('setTextProps', { fillColor: rgb });
    }, function () {
      call('resetTextProp', 'fillColor', true);
    });
    row.appendChild(color.el);

    function applyState(s) {
      if (!s) return;
      TEXT_PROPS.forEach(function (def) { fields[def.key].set(fieldValue(def, s)); });
      align.set(s.justification);
      color.set(s.fillColor);
      if (document.activeElement !== ta) {
        ta.value = lastText = toUi(s.text);
        ta.rows = Math.min(6, ta.value.split('\n').length);
      }
    }
    return wrap;
  }

  // Fill colour: a swatch that opens the colour picker; changes go to AE while picking (a little throttled)
  function hexOf(c) {
    if (!c) return '#ffffff';
    return '#' + c.slice(0, 3).map(function (v) { return ('0' + Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16)).slice(-2); }).join('');
  }
  function makeColorField(value, onChange, onReset) {
    var box = document.createElement('div');
    box.className = 'prop color';
    box.innerHTML = '<button class="swatch" title="Text colour - click to pick"></button>' +
      '<button class="reset" title="Reset to original">&#x21BA;</button>';
    var sw = box.querySelector('.swatch'), last = null; // last: the colour in AE, 0..1
    function show(c) { sw.style.background = hexOf(c); }
    // the panel's colour picker: the text follows live while picking, Cancel puts the old colour back
    sw.addEventListener('click', function () {
      var before = last;
      window.TLColor.open({
        title: 'Text colour',
        color: last,
        onLive: function (rgb) { show(rgb); onChange(rgb); },
        onPick: function (rgb) { last = rgb; show(rgb); onChange(rgb); },
        onCancel: function () { show(before); if (before) onChange(before); }
      });
    });
    box.querySelector('.reset').addEventListener('click', onReset);
    function set(c) { last = c || null; show(c); }
    set(value);
    return { el: box, set: set };
  }

  // Paragraph alignment: left / center / right
  var ALIGN_ICONS = {
    left: [[2, 14], [2, 10], [2, 14], [2, 8]],
    center: [[3, 13], [5, 11], [3, 13], [6, 10]],
    right: [[2, 14], [6, 14], [2, 14], [8, 14]]
  };
  var ALIGN_TITLES = { left: 'Align left', center: 'Align center', right: 'Align right' };

  function alignIcon(kind) {
    var lines = ALIGN_ICONS[kind].map(function (l, i) {
      var y = 3.5 + i * 3;
      return '<line x1="' + l[0] + '" y1="' + y + '" x2="' + l[1] + '" y2="' + y + '"/>';
    }).join('');
    return '<svg viewBox="0 0 16 16" width="14" height="14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">' + lines + '</svg>';
  }

  function makeAlignField(value, onChange, onReset) {
    var box = document.createElement('div');
    box.className = 'prop align';
    box.innerHTML = '<div class="align-btns" title="Paragraph alignment"></div>' +
      '<button class="reset" title="Reset to original">&#x21BA;</button>';
    var btns = box.querySelector('.align-btns');
    var current = null;

    ['left', 'center', 'right'].forEach(function (kind) {
      var b = document.createElement('button');
      b.className = 'align-btn';
      b.setAttribute('data-align', kind);
      b.title = ALIGN_TITLES[kind];
      b.innerHTML = alignIcon(kind);
      b.addEventListener('click', function () {
        if (current === kind) return;
        set(kind);
        onChange(kind);
      });
      btns.appendChild(b);
    });
    box.querySelector('.reset').addEventListener('click', onReset);

    function set(v) {
      current = v;
      Array.prototype.forEach.call(btns.children, function (b) {
        b.classList.toggle('active', b.getAttribute('data-align') === v);
      });
    }
    set(value);
    return { el: box, set: set };
  }

  // value null = no explicit value (Line Spacing "Auto")
  function makePropField(def, value, onChange, onReset, autoStart) {
    var box = document.createElement('div');
    box.className = 'prop';
    box.innerHTML =
      '<span class="scrub"></span><input type="number">' +
      '<button class="reset" title="Reset to original">&#x21BA;</button>';
    var label = box.querySelector('.scrub');
    var input = box.querySelector('input');
    if (def.icon) { label.innerHTML = def.icon; box.classList.add('has-icon'); } else label.textContent = def.label;
    box.title = def.label + (def.title ? ' - ' + def.title : '') + ' - drag left / right or up / down to change (Shift: x10), click to type';
    input.step = def.step;
    input.min = def.min;
    input.placeholder = def.key === 'leading' ? 'Auto' : '—';
    box.querySelector('.reset').addEventListener('click', onReset);

    var last = null, timer = null;
    function set(v) {
      clearTimeout(timer);
      last = (typeof v === 'number') ? roundNum(v) : null;
      input.value = last === null ? '' : last;
    }
    set(value);

    function commit(delay) {
      clearTimeout(timer);
      timer = setTimeout(function () {
        var v = parseFloat(input.value);
        if (isNaN(v)) { input.value = last === null ? '' : last; return; }
        v = Math.max(def.min, roundNum(v));
        input.value = v;
        if (v === last) return;
        var prev = last === null ? 0 : last;
        last = v;
        onChange(v, prev);
      }, delay);
    }
    input.addEventListener('input', function () { commit(350); });
    input.addEventListener('change', function () { commit(0); });

    // drag anywhere on the field to change the value, like After Effects: right / up = more,
    // left / down = less. A click on the number without dragging opens it for typing.
    box.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || e.target.closest('.reset')) return;
      if (e.target === input && document.activeElement === input) return; // already typing: normal text editing
      e.preventDefault();
      var startX = e.clientX, startY = e.clientY, startV = parseFloat(input.value), moved = false;
      if (isNaN(startV)) startV = autoStart ? autoStart() : 0;
      function move(ev) {
        var d = (ev.clientX - startX) - (ev.clientY - startY);
        if (!moved) {
          if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 3) return;
          moved = true;
          if (document.activeElement === input) input.blur();
          document.body.classList.add('scrubbing');
        }
        var mult = ev.shiftKey ? 10 : 1;
        var v = Math.max(def.min, roundNum(startV + Math.round(d / 2) * def.step * mult));
        input.value = v;
        commit(60);
      }
      function up() {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.classList.remove('scrubbing');
        if (moved) return commit(0);
        input.focus();  // a plain click: type a value
        input.select();
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    return { el: box, set: set, get: function () { return last; } };
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  // four tabs, each with its pages (views) in the sub-nav; a tab reopens the page it was left on
  var GROUPS = { library: ['browse'], animate: ['flow'], layer: ['layer', 'edit'], effects: ['tools'] };
  var VIEWS = ['browse', 'flow', 'layer', 'edit', 'tools'];
  function groupOf(view) {
    for (var g in GROUPS) if (GROUPS[g].indexOf(view) >= 0) return g;
    return 'library';
  }
  function lastPage(group) {
    var v = null;
    try { v = localStorage.getItem('tl.page.' + group); } catch (e) {}
    return GROUPS[group].indexOf(v) >= 0 ? v : GROUPS[group][0];
  }

  function switchTab(tab) {
    if (VIEWS.indexOf(tab) < 0) tab = 'browse';
    var group = groupOf(tab);
    try { localStorage.setItem('tl.page.' + group, tab); localStorage.setItem('tl.group', group); } catch (e) {}
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-group') === group);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.subnav-group'), function (g) {
      g.hidden = g.getAttribute('data-group') !== group;
    });
    Array.prototype.forEach.call(document.querySelectorAll('.subnav button.sub'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tab);
    });
    $('subnav').hidden = group !== 'effects' && GROUPS[group].length < 2; // one page: nothing to choose (effects list their tools there)
    document.body.setAttribute('data-tab', tab);
    VIEWS.forEach(function (v) { $('view-' + v).hidden = v !== tab; });
    $('btnSave').hidden = tab !== 'browse'; // saving presets belongs to the library only
    watchSelection(tab === 'edit');
    if (window.TLFlow) window.TLFlow.setVisible(tab === 'flow');
    if (window.TLTools) window.TLTools.setVisible(tab === 'tools');
  }

  // Shared helpers for flow.js
  window.TLApp = {
    host: host,
    status: status,
    openModal: openModal,
    closeModal: closeModal,
    confirmAction: confirmAction,
    lib: function () { return state.lib; },
    sync: syncPush,
    fs: fs,
    path: path,
    mkdirp: mkdirp
  };

  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
    b.addEventListener('click', function () { switchTab(lastPage(b.getAttribute('data-group'))); });
  });
  Array.prototype.forEach.call(document.querySelectorAll('.subnav button.sub'), function (b) {
    b.addEventListener('click', function () { switchTab(b.getAttribute('data-tab')); });
  });
  document.addEventListener('DOMContentLoaded', function () { // reopen where the panel was left (after flow.js / tools.js load)
    var g = null;
    try { g = localStorage.getItem('tl.group'); } catch (e) {}
    switchTab(lastPage(GROUPS[g] ? g : 'library'));
  });

  $('search').addEventListener('input', function () {
    state.query = this.value.trim();
    render();
  });

  $('btnSave').addEventListener('click', openSave);
  $('btnDoSave').addEventListener('click', doSave);
  $('saveName').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSave(); });
  Array.prototype.forEach.call($('saveType').children, function (b) {
    b.addEventListener('click', function () { setSaveType(b.getAttribute('data-type')); });
  });

  $('btnAddCat').addEventListener('click', openAddCat);
  $('btnImportSounds').addEventListener('click', importSounds);
  $('catRemove').addEventListener('click', function () { var id = menuCat; closeMenus(); if (id) deleteCategory(id); });
  $('btnDoAddCat').addEventListener('click', doAddCat);
  $('catName').addEventListener('keydown', function (e) { if (e.key === 'Enter') doAddCat(); });

  $('btnRefresh').addEventListener('click', function () {
    loadLibrary();
    render();
    status('Library refreshed.');
  });

  $('btnSync').addEventListener('click', function () {
    syncPull(false).then(function () { return syncPush('Library: sync'); });
  });

  $('btnSettings').addEventListener('click', function () {
    $('libPath').value = state.lib;
    openModal('settingsModal');
  });
  $('btnPickLib').addEventListener('click', function () {
    host('pickFolder', state.lib).then(function (r) {
      if (!r.ok || !r.path) return;
      state.lib = r.path;
      try { localStorage.setItem(LS_LIB, r.path); } catch (e) {}
      $('libPath').value = r.path;
      state.currentCat = null;
      loadLibrary();
      render();
      detectRepo();
    });
  });
  $('btnOpenLib').addEventListener('click', function () { host('revealFolder', state.lib); });


  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      closeCardMenu();
      Array.prototype.forEach.call(document.querySelectorAll('.modal-back'), function (m) { m.hidden = true; });
    }
  });

  /* ------------------------------------------------------------------ */
  /* Init                                                                */
  /* ------------------------------------------------------------------ */

  function init() {
    var saved = null;
    try { saved = localStorage.getItem(LS_LIB); } catch (e) {}
    // the old Documents library was moved into the repo - prefer the repo copy
    if (saved && path.resolve(saved) === path.resolve(legacyLib()) && isDir(repoLib())) {
      saved = null;
      try { localStorage.removeItem(LS_LIB); } catch (e) {}
    }
    state.lib = saved || defaultLib();

    try {
      loadLibrary();
    } catch (e) {
      status('Could not open library: ' + e.message, 'error');
    }
    render();

    // (Re)load the host script so edits are picked up without restarting After Effects.
    var hostFile = path.join(systemPath('extension'), 'jsx', 'host.jsx').replace(/\\/g, '/');
    evalScript('$.evalFile(' + lit(hostFile) + ')').then(function () {
      return host('ping');
    }).then(function (r) {
      if (r.ok) status('Ready - After Effects ' + r.version);
      else status('Host script failed to load: ' + r.error, 'error');
    });

    // pull presets added / deleted on the other computer
    detectRepo().then(function (isRepo) { if (isRepo) syncPull(true); });
  }

  init();
})();
