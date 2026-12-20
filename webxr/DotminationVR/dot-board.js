// dot-board.js — VR view of the original Dotmination field.
// Draws the phone game's look onto a canvas texture (white field, dots with CSS-style
// halo rings per stage, empty dots tinted in the current player's colour, tap ripples,
// floating "+1"s, 0.1s step animation) and puts it on a vertical double-sided panel.
// Seen from behind the field is mirrored, exactly like a real glass board.
(function (global) {
  'use strict';

  var R = global.DotRules;
  var K = 2.4;           // canvas px per original CSS px
  var M = 26;            // margin around the field (CSS px)
  var METERS_PER_PX = 0.00186; // 64px dot spacing ≈ 12 cm
  var STEP_MS = 100;     // original gsap.delayedCall(0.1, incrementDotStage)
  // Original palette (style.css). Owner code 1 = blue seat = you = original player--2 (#E11168),
  // code 2 = red seat = bot / opponent = original player--1 (#12DACE). Neutral #7f7f7f.
  // Code 3 = grey pre-filled dots (Blitz "Pre-filled" board), code 4 = blocked cell (Blitz "Blocked").
  var DEFAULT_COLORS = { 0: '#7f7f7f', 1: '#E11168', 2: '#12DACE', 3: '#9a9a9a', 4: '#2c323b' };
  // .dot.stage--N box-shadow rings: [spread px, alpha] — drawn largest first
  var RINGS = {
    1: [[19.2, 0.1], [14.4, 0.2], [9.6, 0.3], [4.8, 0.4]],
    2: [[14.4, 0.1], [9.6, 0.2], [4.8, 0.3]],
    3: [[9.6, 0.1], [4.8, 0.2]],
    4: [[4.8, 0.1]],
    5: []
  };

  function hexRgb(hex) {
    var h = String(hex).replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function rgba(hex, a) { var c = hexRgb(hex); return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')'; }
  // transition: 0.3s cubic-bezier(0, 1.4, 1, 1) — springy overshoot
  function springEase(u) {
    if (u >= 1) return 1;
    var lo = 0, hi = 1, t = u;
    for (var k = 0; k < 18; k++) {
      t = (lo + hi) / 2;
      var x = 3 * (1 - t) * t * t + t * t * t; // P1.x=0, P2.x=1
      if (x < u) lo = t; else hi = t;
    }
    return 3 * (1 - t) * (1 - t) * t * 1.4 + 3 * (1 - t) * t * t + t * t * t;
  }

  function View(opts) {
    opts = opts || {};
    this.layout = R.layoutFor(opts.rows, opts.cols);
    this.colors = Object.assign({}, DEFAULT_COLORS, opts.colors || {});
    this.turnColor = this.colors[2];
    this.rimColor = '#3c4756';
    this._rimTarget = this.rimColor;
    this._threat = 0;
    this.speed = opts.stepMs != null ? opts.stepMs : STEP_MS;
    var n = this.layout.count;
    this.dispOwner = new Uint8Array(n);
    this.dispStage = new Uint8Array(n);
    this._size = new Float32Array(n);     // animated stage (float)
    this._from = new Float32Array(n);
    this._t0 = new Float64Array(n);
    this._flash = new Float32Array(n);
    this._hover = [-1, -1];
    this._botChoice = -1;
    this._highlights = [];  // tutorial: pulsing "tap here" rings
    this._marks = [];       // Blitz: picked cells [{ i, color, dashed }]
    this._bar = null;       // Blitz: beat bar { frac, color }
    this._barMesh = this._barTrack = this._markRings = this._beatLabel = this._markGeo = null;   // rebuilt with the field
    this._queue = [];
    this._stepAt = 0;
    this._fx = [];       // ripples + floating texts
    this.onStep = null;
    this._build();
  }

  View.prototype._build = function () {
    var L = this.layout;
    this.pxW = L.width + 2 * M;
    this.pxH = L.height + 2 * M;
    this.canvas = document.createElement('canvas');
    this.canvas.width = Math.round(this.pxW * K);
    this.canvas.height = Math.round(this.pxH * K);
    this.ctx = this.canvas.getContext('2d');
    this.tex = new THREE.CanvasTexture(this.canvas);
    // Mipmaps: the board is seen from far away by spectators; plain linear filtering shimmers
    // Dynamic texture: no mipmaps (regenerating them on every upload cost several ms per frame on Quest)
    this.tex.minFilter = THREE.LinearFilter;
    this.tex.generateMipmaps = false;
    this.tex.anisotropy = 4;
    this._lastCanvasDraw = 0;
    if ('colorSpace' in this.tex && THREE.SRGBColorSpace) this.tex.colorSpace = THREE.SRGBColorSpace;
    else if (THREE.sRGBEncoding) this.tex.encoding = THREE.sRGBEncoding;
    this.width = this.pxW * METERS_PER_PX;
    this.height = this.pxH * METERS_PER_PX;
    this.root = new THREE.Group();
    this.root.name = 'dot-board';
    this.panel = new THREE.Mesh(
      new THREE.PlaneGeometry(this.width, this.height),
      new THREE.MeshBasicMaterial({
        map: this.tex, transparent: true, side: THREE.DoubleSide, toneMapped: false, depthWrite: false
      })
    );
    this.panel.renderOrder = 2;
    this.root.add(this.panel);
    // No separate frame: the rounded rim (current player's colour) outlines the board.
    this._build3D();
    this._buildOverlay();
    this._canvasDrawn = false;
    this._dirty = true;
    this._draw(performance.now());
  };

  // ── Stereo depth: each owned dot is a stepped cone of discs ─────────────
  // The original's halo is always ~25.6 px wide: the core grows (5.12 px per stage) while
  // the rings shrink. Every circle sits on one shallow cone by its radius: the outermost
  // ring lies in the glass, smaller rings step out toward the dot's OWNER and the solid
  // core is nearest the owner. Stage 1 (small core, 4 rings) stands tallest; stage 5
  // (core fills the halo) lies flat in the glass, ready to burst.
  var HALO_PX = 25.6;          // outer radius of every dot's halo (CSS px)
  var STACK_DEPTH = 0.055;     // metres from glass to the tip of a stage-1 stack
  var MAX_RINGS = 4;

  View.prototype._build3D = function () {
    var n = this.layout.count;
    var geo = new THREE.CircleGeometry(1, 40);
    // Rings: one instanced layer per original ring alpha (0.1 / 0.2 / 0.3 / 0.4), normal
    // blending. Same-colour translucent layers composite identically in any order, so this
    // matches the app's colours from either side without sorting (additive went magenta).
    this._ringMeshes = [];
    for (var a = 0; a < MAX_RINGS; a++) {
      var rm = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, opacity: (a + 1) / 10, depthWrite: false,
        side: THREE.DoubleSide, toneMapped: false
      }), n);
      rm.renderOrder = 4;
      rm.frustumCulled = false;
      this._ringMeshes.push(rm);
    }
    // Cores: solid, write depth so rings behind a core (seen from its owner) are hidden
    this._coreMesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 1, depthWrite: true,
      side: THREE.DoubleSide, toneMapped: false
    }), n);
    // Drawn after the glass (renderOrder 2): dots behind the glass keep full brightness
    this._coreMesh.renderOrder = 3;
    this._coreMesh.frustumCulled = false;
    this._m4 = new THREE.Matrix4();
    this._q0 = new THREE.Quaternion();
    this._v3 = new THREE.Vector3();
    this._s3 = new THREE.Vector3();
    this._c3 = new THREE.Color();
    this._w3 = new THREE.Color(0xffffff);
    var zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (var j = 0; j < n; j++) {
      this._coreMesh.setMatrixAt(j, zero);
      this._coreMesh.setColorAt(j, this._c3.setRGB(1, 1, 1));
      for (var b = 0; b < MAX_RINGS; b++) {
        this._ringMeshes[b].setMatrixAt(j, zero);
        this._ringMeshes[b].setColorAt(j, this._c3.setRGB(1, 1, 1));
      }
    }
    // Which way each owner's stacks point (board local z): blue seat (code 1) at +z
    // Grey and blocked cells lie flat (0), facing both players alike.
    this.sideSign = { 1: 1, 2: -1, 3: 0, 4: 0 };
    this.root.add(this._coreMesh);
    for (var m = 0; m < MAX_RINGS; m++) this.root.add(this._ringMeshes[m]);
  };

  // ── Ripples + floating "+1" as instanced 3D quads (animate every frame, no canvas uploads) ──
  var PLUS_TEX = null;
  function plusTexture() {
    if (PLUS_TEX) return PLUS_TEX;
    var c = document.createElement('canvas'); c.width = 128; c.height = 80;
    var g = c.getContext('2d');
    g.font = 'bold 60px Roboto, Arial, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = 'rgba(0,0,0,0.7)'; g.fillText('+1', 66, 43);    // baked offset shadow
    g.fillStyle = '#ffffff'; g.fillText('+1', 63, 40);            // white: tinted per owner by the material
    PLUS_TEX = new THREE.CanvasTexture(c);
    if ('colorSpace' in PLUS_TEX && THREE.SRGBColorSpace) PLUS_TEX.colorSpace = THREE.SRGBColorSpace;
    return PLUS_TEX;
  }
  // One instanced mesh per effect kind: a big chain used to add up to 88 separate meshes (one draw call
  // each, twice in stereo), which dropped frames on Quest. Now: 2 draw calls, whatever the chain size.
  var PLUS_MAX = 64, RIPPLE_MAX = 24;
  /** MeshBasicMaterial + a per-instance alpha (instanceColor already gives per-instance colour). */
  function fxMaterial(opts) {
    var m = new THREE.MeshBasicMaterial(Object.assign({ transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }, opts));
    m.onBeforeCompile = function (sh) {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float fxAlpha;\nvarying float vFxAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFxAlpha = fxAlpha;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vFxAlpha;')
        .replace('#include <alphamap_fragment>', '#include <alphamap_fragment>\ndiffuseColor.a *= vFxAlpha;');
    };
    m.customProgramCacheKey = function () { return 'dotfx'; };
    return m;
  }
  View.prototype._fxMesh = function (kind) {
    var key = kind === 'plus' ? '_plusIM' : '_rippleIM';
    if (this[key]) return this[key];
    var geo, mat, max, im;
    if (kind === 'plus') {
      var h = 24 * 1.4 * METERS_PER_PX;
      geo = new THREE.PlaneGeometry(h * 1.6, h); mat = fxMaterial({ map: plusTexture() }); max = PLUS_MAX;
    } else {
      geo = new THREE.CircleGeometry(1, 40); mat = fxMaterial({}); max = RIPPLE_MAX;
    }
    im = new THREE.InstancedMesh(geo, mat, max);
    im.geometry.setAttribute('fxAlpha', new THREE.InstancedBufferAttribute(new Float32Array(max), 1));
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (var j = 0; j < max; j++) im.setColorAt(j, (this._c3 || new THREE.Color()).setRGB(1, 1, 1));
    im.instanceColor.setUsage(THREE.DynamicDrawUsage);
    im.renderOrder = kind === 'plus' ? 5 : 2;
    im.frustumCulled = false; im.count = 0; im.visible = false;
    this.root.add(im);
    return (this[key] = im);
  };
  View.prototype._tickFx3D = function (now) {
    if (!this._fx.length && !this._fxShown) return;
    var keep = [], v = this._fxV || (this._fxV = new THREE.Vector3());
    var plus = this._fxMesh('plus'), rip = this._fxMesh('ripple'), np = 0, nr = 0;
    var pa = plus.geometry.attributes.fxAlpha.array, ra = rip.geometry.attributes.fxAlpha.array;
    var m4 = this._fxM4 || (this._fxM4 = new THREE.Matrix4()), c = this._fxC || (this._fxC = new THREE.Color());
    for (var i = 0; i < this._fx.length; i++) {
      var e = this._fx[i], age = now - e.t0;
      var life = e.kind === 'plus' ? 800 : 400;
      if (age > life) continue;
      var u = Math.max(0, age / life);
      this.cellLocal(e.i, v);
      if (e.kind === 'plus') {
        if (np >= PLUS_MAX) continue;
        var ease = 1 - (1 - u) * (1 - u);
        m4.makeTranslation(v.x, v.y + 40 * METERS_PER_PX * ease, 0.0015);
        plus.setMatrixAt(np, m4); plus.setColorAt(np, c.set(this.colors[e.o] || '#ffffff'));
        pa[np++] = 1 - ease;
      } else {
        if (nr >= RIPPLE_MAX) continue;
        var rr = Math.max(1e-4, 50 * 1.5 * u * METERS_PER_PX);
        m4.makeScale(rr, rr, 1).setPosition(v.x, v.y, 0.0005);
        rip.setMatrixAt(nr, m4); rip.setColorAt(nr, c.set(e.warn ? 0xffb300 : 0xc8c8c8));
        ra[nr++] = 0.5 * (1 - u);
      }
      keep.push(e);
    }
    this._fx = keep;
    [[plus, np], [rip, nr]].forEach(function (p) {
      var im = p[0], n = p[1];
      im.count = n; im.visible = n > 0;
      if (n) {
        im.instanceMatrix.needsUpdate = true; im.instanceColor.needsUpdate = true;
        im.geometry.attributes.fxAlpha.needsUpdate = true;
      }
    });
    this._fxShown = np + nr > 0;
  };

  View.prototype._place = function (mesh, idx, x, y, z, r) {
    this._v3.set(x, y, z);
    this._s3.set(r, r, r);
    this._m4.compose(this._v3, this._q0, this._s3);
    mesh.setMatrixAt(idx, this._m4);
  };

  View.prototype._update3D = function () {
    if (!this._coreMesh) return;
    var mpp = METERS_PER_PX;
    var zero = 0;
    for (var i = 0; i < this.layout.count; i++) {
      var c = this.layout.cells[i];
      var x = (M + c.x - this.pxW / 2) * mpp;
      var y = (this.pxH / 2 - (M + c.y)) * mpp;
      var o = this.dispOwner[i];
      var size = this._size[i];
      var k;
      if (o === 4) {   // blocked cell: a flat dark disc, no rings
        this._coreMesh.setColorAt(i, this._c3.set(this.colors[4]));
        this._place(this._coreMesh, i, x, y, 0.0006, 11 * mpp);
        for (k = 0; k < MAX_RINGS; k++) this._place(this._ringMeshes[k], i, x, y, 0, zero);
        continue;
      }
      if (o === 0 || size <= 0.05) {
        this._place(this._coreMesh, i, x, y, 0, zero);
        for (k = 0; k < MAX_RINGS; k++) this._place(this._ringMeshes[k], i, x, y, 0, zero);
        continue;
      }
      var sign = this.sideSign[o] != null ? this.sideSign[o] : 1;
      var coreCss = 5.12 * Math.max(0, size);
      var col = this.colors[o] || this.colors[0];
      var zOf = function (rCss) { return sign * STACK_DEPTH * Math.max(0, 1 - rCss / HALO_PX); };
      // Core (+ the original white burst flash)
      this._c3.set(col);
      if (this._flash[i] > 0) this._c3.lerp(this._w3, 0.55 * this._flash[i]);
      this._coreMesh.setColorAt(i, this._c3);
      this._place(this._coreMesh, i, x, y, zOf(coreCss) + sign * 0.0006, coreCss * mpp);
      var rings = RINGS[this.dispStage[i]] || [];
      var used = [false, false, false, false];
      this._c3.set(col);
      for (k = 0; k < rings.length; k++) {
        var lvl = Math.max(0, Math.min(MAX_RINGS - 1, Math.round(rings[k][1] * 10) - 1)); // alpha layer
        var rCss = coreCss + rings[k][0];
        used[lvl] = true;
        this._ringMeshes[lvl].setColorAt(i, this._c3);
        this._place(this._ringMeshes[lvl], i, x, y, zOf(rCss), rCss * mpp);
      }
      for (k = 0; k < MAX_RINGS; k++) if (!used[k]) this._place(this._ringMeshes[k], i, x, y, 0, zero);
    }
    this._coreMesh.instanceMatrix.needsUpdate = true;
    if (this._coreMesh.instanceColor) this._coreMesh.instanceColor.needsUpdate = true;
    for (k = 0; k < MAX_RINGS; k++) {
      this._ringMeshes[k].instanceMatrix.needsUpdate = true;
      if (this._ringMeshes[k].instanceColor) this._ringMeshes[k].instanceColor.needsUpdate = true;
    }
  };

  View.prototype.dispose = function () {
    this.root.traverse(function (o) {
      if (o.geometry) o.geometry.dispose();
      if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
    });
  };

  View.prototype.setColors = function (map) {
    Object.assign(this.colors, map || {});
    this._dirty = true;
  };

  /** Empty dots take the current player's colour (original .field.player--N rule). */
  View.prototype.setTurnColor = function (code) {
    var c = this.colors[code] || this.colors[0];
    if (c !== this.turnColor) { this.turnColor = c; this._dirty = true; }
  };

  View.prototype.setRim = function (code, threat) {
    var c = code == null ? '#3c4756' : (this.colors[code] || '#3c4756'); // idle: dim slate, not white
    if (c !== this._rimTarget || (threat || 0) !== this._threat) {
      this._rimTarget = c;
      this._threat = threat || 0;
      this._dirty = true;
    }
  };

  View.prototype._px = function (i) {
    var c = this.layout.cells[i];
    return { x: (M + c.x) * K, y: (M + c.y) * K };
  };

  View.prototype.cellLocal = function (i, out) {
    var c = this.layout.cells[i];
    out = out || new THREE.Vector3();
    return out.set((M + c.x - this.pxW / 2) * METERS_PER_PX, (this.pxH / 2 - (M + c.y)) * METERS_PER_PX, 0);
  };

  View.prototype.cellWorld = function (i, out) {
    out = this.cellLocal(i, out);
    this.root.updateWorldMatrix(true, false);
    return this.root.localToWorld(out);
  };

  View.prototype._setDot = function (i, o, s, now) {
    if (this.dispStage[i] !== s) {
      this._from[i] = this._size[i];
      this._t0[i] = now;
    }
    this.dispOwner[i] = o;
    this.dispStage[i] = s;
    this._dirty = true;
  };

  View.prototype.syncFrom = function (state) {
    if (state.layout !== this.layout) {
      // Different field size: rebuild in place
      var parent = this.root.parent, pos = this.root.position.clone(), q = this.root.quaternion.clone();
      if (parent) parent.remove(this.root);
      this.dispose();
      View.call(this, { rows: state.layout.rows, cols: state.layout.cols, colors: this.colors });
      this.root.position.copy(pos); this.root.quaternion.copy(q);
      if (parent) parent.add(this.root);
    }
    this._queue = [];
    this._stepAt = 0;
    var now = performance.now();
    for (var i = 0; i < this.layout.count; i++) {
      this.dispOwner[i] = state.owner[i];
      this.dispStage[i] = state.stage[i];
      this._size[i] = state.stage[i];
      this._t0[i] = 0;
    }
    this._dirty = true;
    this._draw(now);
  };

  /** Queue the original one-increment-at-a-time animation; resync to finalState at the end. */
  View.prototype.play = function (res, finalState, opts) {
    opts = opts || {};
    var now = performance.now();
    if (res && res.steps) {
      this._fx.push({ kind: 'ripple', i: res.cell, t0: now });
      // Ripple steps carry t (ms after the tap) and play at that time; classic ones 0.1 s apart
      for (var k = 0; k < res.steps.length; k++) this._queue.push({ step: res.steps[k], first: k === 0, t: res.steps[k].t });
    }
    if (finalState) this._queue.push({ sync: finalState.serialize() });
    if (!this._stepAt) this._stepAt = now;
    if (opts.instant) this._flushQueue(now);
  };

  View.prototype._flushQueue = function (now) {
    while (this._queue.length) this._runStep(this._queue.shift(), now, true);
    this._stepAt = 0;
  };

  View.prototype._runStep = function (item, now, quiet) {
    if (item.sync) {
      for (var i = 0; i < this.layout.count && i < item.sync.o.length; i++) {
        this._setDot(i, item.sync.o.charCodeAt(i) - 48, item.sync.s.charCodeAt(i) - 48, now);
      }
      return null;
    }
    var st = item.step;
    this._setDot(st.i, st.o, st.s, now);
    if (!quiet) {
      if (st.kind === 'grow') this._float(st.i, st.o, now);
      else if (st.nb) for (var k = 0; k < st.nb.length; k++) this._float(st.nb[k], st.by, now);
    }
    this._flash[st.i] = 1;
    if (this.onStep) this.onStep(st.kind, st, quiet);
    return st;
  };

  View.prototype._float = function (i, owner, now) {
    this._fx.push({ kind: 'plus', i: i, o: owner, t0: now });
    if (this._fx.length > 120) {
      this._fx.splice(0, this._fx.length - 120);
    }
  };

  View.prototype.busy = function () { return this._queue.length > 0; };

  /** Blitz: rings on the cells each side picked this beat. list: [{ i, color, dashed }] */
  View.prototype.setMarks = function (list) {
    this._marks = (list || []).slice();
    this._dirty = true;
  };
  /** A canvas-textured plane (Blitz beat label and mark badges). */
  function canvasPlane(wM, hM, cw, ch) {
    var c = document.createElement('canvas'); c.width = cw; c.height = ch;
    var tex = new THREE.CanvasTexture(c);
    if ('colorSpace' in tex && THREE.SRGBColorSpace) tex.colorSpace = THREE.SRGBColorSpace;
    var mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    var mesh = new THREE.Mesh(new THREE.PlaneGeometry(wM, hM), mat);
    mesh.renderOrder = OV_ORDER + 0.2; mesh.frustumCulled = false;
    return { mesh: mesh, canvas: c, ctx: c.getContext('2d'), tex: tex, key: '' };
  }
  var BEAT_FONT = "'Roboto Condensed', 'Arial Narrow', Arial, sans-serif";
  /** Height (m) the Blitz beat panel takes under the field: things below it move down by this. */
  View.BEAT_PANEL_H = 0.095;

  /**
   * Blitz beat panel under the field, like the flat game's: a bar in the colour of whoever moves
   * first this beat (empties as the pick time runs out), and the beat's text in that colour below.
   * o: { frac 0..1, color, text, textColor, alpha } — null hides it.
   */
  View.prototype.setBeat = function (o) {
    if (!o) {
      this._bar = null;
      if (this._barMesh) this._barMesh.visible = this._barTrack.visible = this._beatLabel.mesh.visible = false;
      return;
    }
    this._bar = o;
    if (!this._barMesh) {
      var W = (this.pxW - 2 * M) * METERS_PER_PX, h = 0.016;
      var y = -(this.pxH / 2 + 12) * METERS_PER_PX;
      var geo = new THREE.PlaneGeometry(1, 1);
      geo.translate(0.5, 0, 0);           // grows from the left edge
      this._barTrack = new THREE.Mesh(geo, ovMat(0.22));
      this._barMesh = new THREE.Mesh(geo, ovMat(0.95));
      [this._barTrack, this._barMesh].forEach(function (m, k) {
        m.position.set(-W / 2, y, OV_Z + k * 0.0002); m.renderOrder = OV_ORDER; m.frustumCulled = false;
        this.root.add(m);
      }, this);
      this._barTrack.scale.set(W, h, 1);
      this._barW = W; this._barH = h;
      var lab = this._beatLabel = canvasPlane(W, W * 116 / 1024, 1024, 116);
      lab.mesh.position.set(0, y - h / 2 - 0.004 - (W * 116 / 1024) / 2, OV_Z);
      this.root.add(lab.mesh);
    }
    this._barTrack.visible = this._barMesh.visible = this._beatLabel.mesh.visible = true;
    var frac = Math.max(0, Math.min(1, o.frac == null ? 1 : o.frac));
    this._barMesh.scale.set(Math.max(1e-4, this._barW * frac), this._barH, 1);
    this._barMesh.material.color.set(o.color || '#ffffff');
    this._barMesh.material.opacity = o.alpha == null ? 0.95 : o.alpha;
    var L = this._beatLabel, key = (o.text || '') + '|' + (o.textColor || o.color);
    if (L.key !== key) {
      L.key = key;
      var g = L.ctx, cw = L.canvas.width, ch = L.canvas.height;
      g.clearRect(0, 0, cw, ch);
      g.textAlign = 'center'; g.textBaseline = 'middle';
      var size = 84;
      g.font = '700 ' + size + 'px ' + BEAT_FONT;
      while (size > 30 && g.measureText(o.text || '').width > cw - 40) { size -= 4; g.font = '700 ' + size + 'px ' + BEAT_FONT; }
      g.lineJoin = 'round'; g.lineWidth = 10; g.strokeStyle = 'rgba(10,16,22,0.85)';
      g.strokeText(o.text || '', cw / 2, ch / 2 + 2);
      g.fillStyle = o.textColor || o.color || '#ffffff';
      g.fillText(o.text || '', cw / 2, ch / 2 + 2);
      L.tex.needsUpdate = true;
    }
  };
  View.prototype.setBar = function (frac, color) { this.setBeat(frac == null ? null : { frac: frac, color: color, text: '' }); };

  View.prototype.setHighlights = function (list) {
    this._highlights = (list || []).slice();
    this._dirty = true;
  };
  /** Score as currently drawn (sum of displayed stages): counts along with the chain. */
  View.prototype.displayScore = function (code) {
    var t = 0;
    for (var i = 0; i < this.dispOwner.length; i++) if (this.dispOwner[i] === code) t += this.dispStage[i];
    return t;
  };

  /** ms left in the queued animation. */
  View.prototype.remainingMs = function () {
    var ms = 0, base = null, now = performance.now();
    for (var k = 0; k < this._queue.length; k++) {
      var it = this._queue[k];
      if (it.t == null) { ms += this.speed; continue; }
      if (it.first) base = ms;
      // a started move counts from when it began
      var startAt = base != null ? base : (this._t0Move || now) - now;
      var end = startAt + it.t;
      if (end > ms) ms = end;
    }
    return ms;
  };

  View.prototype.flashCells = function (cells) {
    var now = performance.now();
    for (var i = 0; i < cells.length; i++) {
      this._flash[cells[i]] = 1;
      this._fx.push({ kind: 'ripple', i: cells[i], t0: now, warn: true });
    }
    this._dirty = true;
  };

  View.prototype.setHover = function (slot, i) {
    i = i == null ? -1 : i;
    if (this._hover[slot | 0] !== i) { this._hover[slot | 0] = i; this._dirty = true; }
  };

  /** Original bot "visual feedback": highlight the dot the bot is about to tap. */
  View.prototype.setBotChoice = function (i) {
    i = i == null ? -1 : i;
    if (this._botChoice !== i) { this._botChoice = i; this._dirty = true; }
  };

  View.prototype.tick = function (now, dt) {
    now = now || performance.now();
    while (this._queue.length) {
      var item = this._queue[0];
      if (item.t != null) {
        if (item.first) { if (now < this._stepAt) break; this._t0Move = now; }
        if (now < this._t0Move + item.t) break;
      } else if (now < this._stepAt) break;
      this._queue.shift();
      var st = this._runStep(item, now, false);
      this._stepAt = st ? now + this.speed : now; // original: 0.1 s per increment
    }
    if (!this._queue.length) this._stepAt = 0;
    var animating = false;
    for (var i = 0; i < this.layout.count; i++) {
      var target = this.dispStage[i];
      if (this._t0[i]) {
        var u = Math.min(1, (now - this._t0[i]) / 300);
        this._size[i] = this._from[i] + (target - this._from[i]) * springEase(u);
        if (u >= 1) { this._t0[i] = 0; this._size[i] = target; }
        animating = true;
      }
      if (this._flash[i] > 0) {
        this._flash[i] = Math.max(0, this._flash[i] - (dt || 16) / 350);
        animating = true;
      }
    }
    this._tickFx3D(now);
    if (this._dirty) this._draw(now);
    else if (animating) this._update3D();
    if (this._threat > 0 || this._highlights.length || this._hlShown) {   // tutorial pulse / RUSH warning
      this._animOverlay(now); this._hlShown = this._highlights.length > 0;
    }
    return this.busy();
  };

  View.prototype._draw = function (now) {
    // The canvas holds only the field card + grid, which never change: drawn and uploaded once.
    // Everything that changes lives in the 3D overlay (_syncOverlay) and the 3D dots (_update3D).
    if (!this._canvasDrawn) {
      var ctx = this.ctx, W = this.canvas.width, H = this.canvas.height;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(this._buildBg(W, H, 22 * K), 0, 0);
      this.tex.needsUpdate = true;
      this._canvasDrawn = true;
    }
    this._syncOverlay();
    this._animOverlay(now || performance.now());
    this._dirty = false;
    this._lastCanvasDraw = now;
    this._update3D();
  };

  View.prototype._buildBg = function (W, H, r) {
    var bg = document.createElement('canvas'); bg.width = W; bg.height = H;
    var ctx = bg.getContext('2d');
    // Field card: dark glass (original dark mode) instead of the app's white body, so it
    // doesn't glare in a headset; faint diagonal grid from the svg kept as a hint of the surface.
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(r, 0); ctx.arcTo(W, 0, W, H, r); ctx.arcTo(W, H, 0, H, r); ctx.arcTo(0, H, 0, 0, r); ctx.arcTo(0, 0, W, 0, r);
    ctx.closePath();
    ctx.fillStyle = 'rgba(8,12,18,0.8)';
    ctx.fill();
    ctx.clip();
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1.5;
    for (var g = -H; g < W + H; g += 60 * K) {
      ctx.beginPath(); ctx.moveTo(g, 0); ctx.lineTo(g + H * 0.577, H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(g, H); ctx.lineTo(g + H * 0.577, 0); ctx.stroke();
    }
    ctx.restore();
    return bg;
  };

  // ── Overlay: rim, empty-dot markers, hover / bot / tutorial rings as 3D meshes ──
  // These change with every move, turn, chain step and hover. Drawn on the canvas, each change
  // re-uploaded the whole ~900x1260 board texture (several ms on Quest: dropped frames). As meshes a
  // change only touches a colour or a tiny instance buffer; the canvas is drawn and uploaded once.
  var OV_Z = 0.0004, OV_ORDER = 2.5;
  function ovMat(opacity) {
    return new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: opacity, depthWrite: false,
      side: THREE.DoubleSide, toneMapped: false });
  }
  function roundRect(Ctor, w, h, rad) {
    var s = new Ctor(), x = -w / 2, y = -h / 2;
    s.moveTo(x + rad, y); s.lineTo(x + w - rad, y); s.absarc(x + w - rad, y + rad, rad, -Math.PI / 2, 0, false);
    s.lineTo(x + w, y + h - rad); s.absarc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2, false);
    s.lineTo(x + rad, y + h); s.absarc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI, false);
    s.lineTo(x, y + rad); s.absarc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5, false);
    return s;
  }
  function dashedRingGeo(rIn, rOut, dash, gap) {
    var circ = Math.PI * (rIn + rOut), n = Math.max(1, Math.round(circ / (dash + gap)));
    var seg = 2 * Math.PI / n, dashA = seg * dash / (dash + gap), pos = [], idx = [], STEPS = 4;
    for (var k = 0; k < n; k++) {
      var base = pos.length / 3;
      for (var s = 0; s <= STEPS; s++) {
        var a = k * seg + dashA * s / STEPS, c = Math.cos(a), sn = Math.sin(a);
        pos.push(c * rIn, sn * rIn, 0, c * rOut, sn * rOut, 0);
        if (s < STEPS) { var b = base + s * 2; idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2); }
      }
    }
    var g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx);
    return g;
  }

  View.prototype._buildOverlay = function () {
    var cp = METERS_PER_PX / K;                       // metres per canvas px
    var W = this.canvas.width * cp, H = this.canvas.height * cp, r = 22 * K * cp, lw = 7 * K * cp;
    var outer = roundRect(THREE.Shape, W, H, r + lw / 2);
    outer.holes.push(roundRect(THREE.Path, W - 2 * lw, H - 2 * lw, Math.max(1e-4, r - lw / 2)));
    var add = function (m) { m.position.z = OV_Z; m.renderOrder = OV_ORDER; m.frustumCulled = false; this.root.add(m); return m; }.bind(this);
    this._rimMesh = add(new THREE.Mesh(new THREE.ShapeGeometry(outer, 10), ovMat(1)));
    this._emptyMesh = new THREE.InstancedMesh(new THREE.CircleGeometry(1, 20), ovMat(0.4), this.layout.count);
    add(this._emptyMesh); this._emptyMesh.position.z = 0;
    // Unit rings (radius 1 = 26 canvas-px ring, 2 px line), scaled to each ring's radius
    var ringGeo = this._ovRingGeo = new THREE.RingGeometry(25 / 26, 27 / 26, 48);
    this._hoverRings = [add(new THREE.Mesh(ringGeo, ovMat(0.5))), add(new THREE.Mesh(ringGeo, ovMat(0.5)))];
    this._botRing = add(new THREE.Mesh(dashedRingGeo(28.75 * K * cp, 31.25 * K * cp, 6 * K * cp, 5 * K * cp), ovMat(0.9)));
    this._hoverRings[0].visible = this._hoverRings[1].visible = this._botRing.visible = false;
    this._hlRings = [];
  };

  View.prototype._cellXY = function (i) {
    var c = this.layout.cells[i];
    this._xy = this._xy || { x: 0, y: 0 };
    this._xy.x = (M + c.x - this.pxW / 2) * METERS_PER_PX; this._xy.y = (this.pxH / 2 - (M + c.y)) * METERS_PER_PX;
    return this._xy;
  };

  /** Everything that used to be redrawn on the canvas: now only colours, positions and visibility. */
  View.prototype._syncOverlay = function () {
    if (!this._rimMesh) return;
    var cp = METERS_PER_PX / K;
    this._rimMesh.material.color.set(this._rimTarget);
    var em = this._emptyMesh;
    em.material.color.set(this.turnColor);
    for (var i = 0; i < this.layout.count; i++) {
      var p = this._cellXY(i), o = this.dispOwner[i];
      var hovered = this._hover[0] === i || this._hover[1] === i;
      // Empty: 5% dot (15% on hover), tinted in the current player's colour, opacity 0.4
      var rad = (o !== 4 && (o === 0 || this._size[i] <= 0.05)) ? Math.max(64 * (hovered ? 0.15 : 0.05) / 2 * K, 1.6 * K) * cp : 0;
      this._place(em, i, p.x, p.y, OV_Z, rad);
    }
    em.instanceMatrix.needsUpdate = true;
    for (var s = 0; s < 2; s++) {
      var ring = this._hoverRings[s], hi = this._hover[s];
      ring.visible = hi >= 0 && hi < this.layout.count;
      if (!ring.visible) continue;
      var q = this._cellXY(hi), ho = this.dispOwner[hi], R;
      if (ho === 0 || this._size[hi] <= 0.05) { R = 26 * K; ring.material.color.set(this.turnColor); ring.material.opacity = 0.5; }
      else {
        R = Math.max(64 * 0.16 * Math.max(0, this._size[hi]) / 2 * K * 1.2 + 6 * K, 26 * K);
        ring.material.color.set(this.colors[ho] || this.colors[0]); ring.material.opacity = 0.6;
      }
      ring.position.set(q.x, q.y, OV_Z); ring.scale.setScalar(R * cp);
    }
    // Blitz picks: a thick ring in the picker's colour, a 1 / 2 badge (landing order) and a name,
    // like the flat game's .rtr-mark
    this._markRings = this._markRings || [];
    if (!this._markGeo) this._markGeo = new THREE.RingGeometry(0.84, 1, 48);
    var mk;
    for (mk = 0; mk < this._marks.length; mk++) {
      var mm = this._marks[mk], mr = this._markRings[mk];
      if (!mr) {
        mr = this._markRings[mk] = { ring: new THREE.Mesh(this._markGeo, ovMat(0.95)), tag: canvasPlane(0.17, 0.17, 256, 256) };
        mr.ring.renderOrder = OV_ORDER; mr.ring.frustumCulled = false;
        this.root.add(mr.ring); this.root.add(mr.tag.mesh);
      }
      var mp = this._cellXY(mm.i), off = mk * 0.00005, ok = mm.i >= 0 && mm.i < this.layout.count;
      var col = mm.color || '#ffffff';
      mr.ring.visible = mr.tag.mesh.visible = ok;
      mr.ring.position.set(mp.x, mp.y, OV_Z + off);
      mr.ring.scale.setScalar((mk && this._marks[0].i === mm.i ? 40 : 34) * K * cp);  // two picks on one cell stay visible
      mr.ring.material.color.set(col);
      mr.ring.material.opacity = mm.dim ? 0.5 : 0.95;
      var shift = mk && this._marks[0].i === mm.i ? 0.012 : 0;
      mr.tag.mesh.position.set(mp.x + shift, mp.y - shift, OV_Z + 0.0003 + off);
      var tkey = (mm.order || '') + '|' + (mm.label || '') + '|' + col;
      if (mr.tag.key !== tkey) {
        mr.tag.key = tkey;
        var g = mr.tag.ctx;
        g.clearRect(0, 0, 256, 256);
        g.textAlign = 'center'; g.textBaseline = 'middle';
        if (mm.order) {          // badge at the ring's top right
          g.beginPath(); g.arc(198, 58, 36, 0, Math.PI * 2);
          g.fillStyle = col; g.fill();
          g.lineWidth = 6; g.strokeStyle = '#ffffff'; g.stroke();
          g.fillStyle = '#ffffff'; g.font = '700 50px ' + BEAT_FONT;
          g.fillText(String(mm.order), 198, 61);
        }
        if (mm.label) {          // name under the ring
          g.font = '700 44px ' + BEAT_FONT;
          g.lineJoin = 'round'; g.lineWidth = 9; g.strokeStyle = '#ffffff';
          g.strokeText(mm.label, 128, 230);
          g.fillStyle = col; g.fillText(mm.label, 128, 230);
        }
        mr.tag.tex.needsUpdate = true;
      }
    }
    for (; mk < this._markRings.length; mk++) this._markRings[mk].ring.visible = this._markRings[mk].tag.mesh.visible = false;
    var bc = this._botChoice;
    this._botRing.visible = bc >= 0 && bc < this.layout.count;
    if (this._botRing.visible) {
      var bpos = this._cellXY(bc);
      this._botRing.position.set(bpos.x, bpos.y, OV_Z);
      this._botRing.material.color.set(this.turnColor);      // in the moving bot's colour
    }
  };

  /** Per-frame bits: RUSH warning pulse on the rim, tutorial "tap here" rings. */
  View.prototype._animOverlay = function (now) {
    if (!this._rimMesh) return;
    if (this._threat > 0) {
      var th = 0.5 + 0.5 * Math.sin(now * 0.02);
      this._rimMesh.material.color.set(th * this._threat > 0.35 ? '#ffb300' : this._rimTarget);
    }
    var cp = METERS_PER_PX / K, h;
    for (h = 0; h < this._highlights.length; h++) {
      var rg = this._hlRings[h];
      if (!rg) {
        rg = this._hlRings[h] = new THREE.Mesh(this._ovRingGeo, ovMat(1));
        rg.renderOrder = OV_ORDER; rg.frustumCulled = false; this.root.add(rg);
      }
      var pulse = 0.5 + 0.5 * Math.sin(now * 0.006 + h * 0.9), p = this._cellXY(this._highlights[h]);
      rg.visible = true;
      rg.position.set(p.x, p.y, OV_Z);
      rg.scale.setScalar((29 + 4 * pulse) * K * cp * (26 / 26));
      rg.material.color.set(this.turnColor); rg.material.opacity = 0.45 + 0.5 * pulse;
    }
    for (; h < this._hlRings.length; h++) this._hlRings[h].visible = false;
  };

  // ── Picking ───────────────────────────────────────────────────────────
  View.prototype._toCss = function (lx, ly) {
    return { x: lx / METERS_PER_PX + this.pxW / 2 - M, y: this.pxH / 2 - ly / METERS_PER_PX - M };
  };

  View.prototype._nearest = function (lx, ly, maxPx) {
    var p = this._toCss(lx, ly);
    var best = -1, bestD = maxPx * maxPx;
    for (var i = 0; i < this.layout.count; i++) {
      var c = this.layout.cells[i];
      var dx = c.x - p.x, dy = c.y - p.y, d2 = dx * dx + dy * dy;
      if (d2 < bestD) { bestD = d2; best = i; }
    }
    return best;
  };

  View.prototype.pickRay = function (origin, dir) {
    var inv = View._inv || (View._inv = new THREE.Matrix4());
    this.root.updateWorldMatrix(true, false);
    inv.copy(this.root.matrixWorld).invert();
    var o = (View._o || (View._o = new THREE.Vector3())).copy(origin).applyMatrix4(inv);
    var e = (View._e || (View._e = new THREE.Vector3())).copy(origin).add(dir).applyMatrix4(inv);
    var dz = e.z - o.z;
    if (Math.abs(dz) < 1e-6) return { index: -1 };
    var t = -o.z / dz;
    if (t < 0) return { index: -1 };
    var hx = o.x + (e.x - o.x) * t, hy = o.y + (e.y - o.y) * t;
    return { index: this._nearest(hx, hy, 34), dist: t * dir.length() };
  };

  View.prototype.pokePoint = function (worldPoint) {
    var inv = View._inv2 || (View._inv2 = new THREE.Matrix4());
    this.root.updateWorldMatrix(true, false);
    inv.copy(this.root.matrixWorld).invert();
    var p = (View._pp || (View._pp = new THREE.Vector3())).copy(worldPoint).applyMatrix4(inv);
    return { index: this._nearest(p.x, p.y, 30), depth: Math.abs(p.z), z: p.z };
  };

  global.DotBoard = {
    STACK_DEPTH: STACK_DEPTH,   // how far the dots stand out of the board (sheet dimmers go in front)
    View: View,
    COLORS: DEFAULT_COLORS,
    METERS_PER_PX: METERS_PER_PX,
    newSeed: R.newSeed // lobby.js seeds matches through DotBoard.newSeed
  };
})(typeof window !== 'undefined' ? window : globalThis);
