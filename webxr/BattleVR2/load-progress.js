/*
 * load-progress.js: download progress for the boot loading screen.
 *
 * Shows what is downloading, MB done / total, percent and time left under the game's own
 * loading bar (#loading-screen / #loading-content / #loading-fill). The game's stage line
 * (`#loading-content p`, set by UI.setBootLoadingMessage) is left alone.
 *
 * Load it as the FIRST classic <script> in <head> so it sees every request:
 *   <script src="load-progress.js?v=1"></script>
 *
 * Totals come from boot-files.json next to index.html ({"files": {"path": bytes}}), so the bar
 * knows the full size from the first second. Files the game asks for that are not in the list
 * are added to the total as soon as their size is known.
 * To regenerate the list after assets change: open the game with ?bootmanifest=1, wait for the
 * Start screen, then run  copy(__loadProgress.manifest())  in the console and save it as
 * boot-files.json.
 */
(function () {
  'use strict';
  if (window.__loadProgress) return;

  var base = new URL('.', location.href);
  var files = Object.create(null); // path -> { got, size, done, listed }
  var listedTotal = 0;
  var manifestLoaded = false;
  var started = performance.now();
  var samples = []; // [t, bytes] for speed
  var lastSpeed = 0;
  var hiddenAt = 0;
  var hidden = false;
  var ui = null;

  function keyOf(url) {
    try {
      var u = new URL(url, location.href);
      // blob: / data: URLs are textures unpacked in memory from a model, not downloads
      if (u.protocol !== base.protocol || u.origin !== base.origin) return null;
      // files of this game are keyed relative to index.html; files shared from elsewhere on the same
      // site (vivido-design.com serves RTSVR6's big assets from ../BattleVR2/) by their absolute path
      var k = u.pathname.indexOf(base.pathname) === 0
        ? decodeURIComponent(u.pathname.slice(base.pathname.length))
        : decodeURIComponent(u.pathname);
      return k === 'boot-files.json' ? null : k;
    } catch (_) { return null; }
  }

  function entry(k) {
    return files[k] || (files[k] = { got: 0, size: 0, done: false, listed: false, t0: Infinity });
  }

  function label(k) {
    var p = k.toLowerCase();
    if (/\.hdr$|\.exr$/.test(p)) return 'Sky and lighting';
    if (p.indexOf('terrain') >= 0) return 'Moon terrain';
    if (p.indexOf('cockpit') >= 0) return 'Fighter cockpit';
    if (p.indexOf('vehicles/') >= 0) return 'Hover fighter';
    if (p.indexOf('meshy_ai') >= 0) return 'Units and buildings';
    if (p.indexOf('buildings/') >= 0) return 'Defence turrets';
    if (p.indexOf('lander') >= 0) return 'Lunar lander';
    if (/character\.glb$|\.fbx$/.test(p)) return 'Player body';
    if (/\.(mp3|ogg|wav)$/.test(p)) return 'Sounds';
    if (/\.(jpg|jpeg|png|ktx2|webp)$/.test(p)) return 'Textures';
    if (/\.glb$|\.gltf$/.test(p)) return '3D models';
    if (/\.(js|mjs|wasm)$/.test(p)) return 'Game code';
    return 'Game data';
  }

  function totals() {
    var done = 0, total = 0, k, f;
    for (k in files) {
      f = files[k];
      var size = f.size || (f.done ? f.got : 0);
      total += size;
      done += f.done ? size : Math.min(f.got, size || f.got);
    }
    return { done: done, total: Math.max(total, done) };
  }

  function current() {
    // the in-flight file with the most left to download
    var best = null, left = -1, k, f;
    for (k in files) {
      f = files[k];
      if (f.done || !f.got && !f.started) continue;
      var l = (f.size || 0) - f.got;
      if (l > left) { left = l; best = k; }
    }
    return best;
  }

  function bigStarted() {
    for (var k in files) if (files[k].size > 1048576 && (files[k].started || files[k].got || files[k].done)) return true;
    return false;
  }

  function mb(b) { return (b / 1048576).toFixed(b < 10485760 ? 1 : 0); }

  function speed(now, done) {
    samples.push([now, done]);
    while (samples.length > 2 && now - samples[0][0] > 4000) samples.shift();
    var a = samples[0];
    var dt = (now - a[0]) / 1000;
    return dt > 0.8 ? (done - a[1]) / dt : 0;
  }

  function eta(sec) {
    if (!(sec > 0) || !isFinite(sec)) return '';
    if (sec < 5) return 'a few seconds left';
    if (sec < 60) return 'about ' + Math.ceil(sec / 5) * 5 + ' s left';
    var m = Math.floor(sec / 60), s = Math.round((sec % 60) / 10) * 10;
    if (s === 60) { m++; s = 0; }
    return 'about ' + m + ' min' + (s ? ' ' + s + ' s' : '') + ' left';
  }

  function ensureUi() {
    if (ui) return ui;
    var box = document.getElementById('loading-content');
    var fill = document.getElementById('loading-fill');
    if (!box || !fill) return null;
    var css = document.createElement('style');
    css.textContent =
      '#loading-fill.lp-on{animation:none!important;transform:none!important;width:0;transition:width .3s linear}' +
      '#loading-bar.lp-on{width:min(320px,80vw)!important;height:6px!important;border-radius:3px}' +
      '#lp-detail{margin-top:12px;font:13px/1.5 system-ui,sans-serif;color:#9c9;letter-spacing:0;min-height:3em}' +
      '#lp-detail b{color:#cfc;font-weight:600}' +
      '#loading-fill.lp-idle{animation:lpIdle 1.2s ease-in-out infinite!important}' +
      '@keyframes lpIdle{0%,100%{opacity:1}50%{opacity:.45}}';
    document.head.appendChild(css);
    var detail = document.createElement('div');
    detail.id = 'lp-detail';
    detail.setAttribute('aria-live', 'polite');
    box.appendChild(detail);
    fill.classList.add('lp-on');
    var bar = document.getElementById('loading-bar');
    if (bar) bar.classList.add('lp-on');
    ui = { fill: fill, detail: detail, screen: document.getElementById('loading-screen') };
    // note the exact moment the game closes the screen (timers run late in background tabs)
    if (ui.screen && window.MutationObserver) {
      var mo = new MutationObserver(function () {
        var st = ui.screen.style;
        if (!hiddenAt && (st.display === 'none' || st.opacity === '0')) { hiddenAt = performance.now(); mo.disconnect(); }
      });
      mo.observe(ui.screen, { attributes: true, attributeFilter: ['style', 'class'] });
    }
    return ui;
  }

  function render() {
    if (hidden) return;
    var u = ensureUi();
    if (!u) return;
    var sc = u.screen;
    if (sc && (sc.style.display === 'none' || sc.style.opacity === '0')) { hidden = true; if (!hiddenAt) hiddenAt = performance.now(); return; }
    var now = performance.now();
    var t = totals();
    var pct = t.total ? Math.min(100, (t.done / t.total) * 100) : 0;
    u.fill.style.width = pct.toFixed(1) + '%';
    var cur = current();
    var html;
    if (!manifestLoaded && (t.total < 1048576 || now - started < 3000)) {
      html = 'Starting download…';
    } else if (cur && t.done < t.total) {
      var f = files[cur];
      var sp = speed(now, t.done);
      if (sp > 0 && now - started > 2000) lastSpeed = sp;
      var useSp = sp > 0 && now - started > 2000 ? sp : lastSpeed;
      var left = useSp > 0 ? eta((t.total - t.done) / useSp) : 'working out time left…';
      html = 'Downloading <b>' + label(cur) + '</b>' + (f.size > 1048576 ? ' (' + mb(f.size) + ' MB)' : '') + '<br>' +
        mb(t.done) + ' of ' + mb(t.total) + ' MB · ' + Math.floor(pct) + '%' + (left ? ' · ' + left : '') +
        (sp > 0 ? '<br><span style="opacity:.7">' + (sp / 1048576).toFixed(1) + ' MB/s</span>' : '');
    } else if (!bigStarted()) {
      // first seconds: dozens of small code files, before any model or texture is asked for
      html = 'Loading game code…<br>' + mb(t.total) + ' MB of models, textures and sounds to download next';
    } else if (t.done < t.total - 65536) {
      // between batches: the game is unpacking what arrived before it asks for more
      samples = []; // don't let the pause drag the speed down when downloads resume
      var lastSp = lastSpeed || 0;
      html = mb(t.done) + ' of ' + mb(t.total) + ' MB · ' + Math.floor(pct) + '%<br>' +
        'Setting up what has arrived, ' + mb(t.total - t.done) + ' MB still to download' +
        (lastSp > 0 ? ' (' + eta((t.total - t.done) / lastSp) + ')' : '');
    } else {
      html = 'All ' + mb(t.total) + ' MB downloaded · setting up the scene…';
    }
    u.fill.classList.toggle('lp-idle', !cur || t.done >= t.total);
    if (u.detail.innerHTML !== html) u.detail.innerHTML = html;
  }

  // fetch: count body bytes as they stream in
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      var k = keyOf(url);
      var p = origFetch.apply(this, arguments);
      if (!k) return p;
      var f = entry(k);
      f.started = true;
      if (f.t0 === Infinity) f.t0 = performance.now();
      return p.then(function (res) {
        var len = +res.headers.get('content-length') || 0;
        var enc = res.headers.get('content-encoding');
        if (len && !enc && !f.listed) f.size = len;
        if (!res.ok) { f.done = true; f.missing = true; f.size = 0; f.got = 0; return res; }
        if (!res.body || !window.ReadableStream) return res;
        var reader = res.body.getReader();
        var stream = new ReadableStream({
          pull: function (ctrl) {
            return reader.read().then(function (r) {
              if (r.done) { f.done = true; f.t1 = performance.now(); if (!f.size) f.size = f.got; ctrl.close(); return; }
              f.got += r.value.byteLength;
              ctrl.enqueue(r.value);
            }, function (e) { f.done = true; ctrl.error(e); });
          },
          cancel: function (why) { f.done = true; return reader.cancel(why); }
        });
        var out = new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
        try { Object.defineProperty(out, 'url', { value: res.url }); } catch (_) {}
        try { Object.defineProperty(out, 'redirected', { value: res.redirected }); } catch (_) {}
        return out;
      });
    };
  }

  // XHR: progress events
  var XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, url) { this.__lpKey = keyOf(url); return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    var k = this.__lpKey;
    if (k) {
      var f = entry(k);
      f.started = true;
      if (f.t0 === Infinity) f.t0 = performance.now();
      this.addEventListener('progress', function (e) {
        f.got = e.loaded;
        if (e.lengthComputable && !f.listed) f.size = e.total;
      });
      var xhr = this;
      this.addEventListener('loadend', function () {
        f.done = true;
        f.t1 = performance.now();
        if (xhr.status >= 400 || xhr.status === 0) { f.missing = true; f.size = 0; f.got = 0; } else if (!f.size) f.size = f.got;
      });
    }
    return XS.apply(this, arguments);
  };

  // everything else (module scripts, <img>, ImageLoader): count when finished
  if (window.PerformanceObserver) {
    try {
      new PerformanceObserver(function (list) {
        list.getEntries().forEach(function (e) {
          var k = keyOf(e.name);
          if (!k) return;
          var f = entry(k);
          if (e.startTime < f.t0) f.t0 = e.startTime;
          if (e.responseStatus >= 400) { f.done = true; f.missing = true; f.size = 0; f.got = 0; return; }
          var b = e.decodedBodySize || e.encodedBodySize || 0;
          if (!f.size && b) f.size = b;
          if (b > f.got) f.got = b;
          if (!f.done || !f.t1) f.t1 = e.responseEnd;
          f.done = true;
        });
      }).observe({ type: 'resource', buffered: true });
    } catch (_) {}
  }

  origFetch && origFetch('boot-files.json', { cache: 'no-cache' }).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (m) {
    if (!m || !m.files) return;
    for (var k in m.files) {
      var f = entry(k);
      f.listed = true;
      if (!f.missing) f.size = m.files[k];
      listedTotal += f.size;
    }
    manifestLoaded = true;
  }).catch(function () {});

  var timer = setInterval(function () {
    render();
    if (hidden) clearInterval(timer);
  }, 250);
  document.addEventListener('DOMContentLoaded', render);

  window.__loadProgress = {
    totals: totals,
    files: files,
    // JSON for boot-files.json: everything actually downloaded so far (open with ?bootmanifest=1)
    manifest: function () {
      var out = {}, k;
      // only what had finished when the loading screen closed (record on a realistic-speed load);
      // later downloads don't hold up Start
      for (k in files) {
        var f = files[k];
        // a file the game asks for right after closing the screen (BattleVR2's physics module) must not count
        if (f.t0 === Infinity || (hiddenAt && !(f.t1 <= hiddenAt))) continue;
        if (f.done && (f.got || f.size) && !f.missing) out[k] = f.size || f.got;
      }
      return JSON.stringify({ note: 'Files downloaded before the Start screen; used for the loading bar total.', files: out }, null, 1);
    }
  };
})();
