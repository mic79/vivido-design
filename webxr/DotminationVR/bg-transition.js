// bg-transition.js — a polished change of background (Menu → SETTINGS → BACKGROUND).
//   1. Sweep out: a dark veil rises from the floor to overhead all round the player (14 m away, so the board, menu,
//      bodies and the arena floor stay in front of it), its edge glowing softly in the player's colour.
//   2. Hold: while fully covered the old scene is taken down and the new one built; the veil waits until every
//      texture / model the new scene asked for has loaded and been on screen a few frames (GPU upload hitch hidden).
//   3. Iris in: the new scene opens out from where the player is looking, with the same glowing edge.
// Picking again mid-way just changes the target. In passthrough (no backdrop shown) the switch is instant.
// Driven from an A-Frame system tick (runs in XR too); no render-loop changes.
(function (global) {
  'use strict';
  if (!global.AFRAME || !AFRAME.components['dot-game']) {
    console.error('[bg-transition] dot-game must load first');
    return;
  }
  var C = AFRAME.components['dot-game'].Component.prototype;

  // ---- count what THREE's loaders still have in flight (TextureLoader, CubeTextureLoader, GLTFLoader...) ----
  var pending = 0;
  (function () {
    var m = THREE.DefaultLoadingManager;
    if (!m || m.__bgCount) return;
    m.__bgCount = true;
    var s = m.itemStart, e = m.itemEnd, er = m.itemError;
    m.itemStart = function (u) { pending++; return s.call(this, u); };
    m.itemEnd = function (u) { pending = Math.max(0, pending - 1); return e.call(this, u); };
    m.itemError = function (u) { return er.call(this, u); };   // itemEnd follows an error too
  })();

  var COVER = 0.7, REVEAL = 0.95, MIN_HOLD = 0.15, MAX_HOLD = 8, SETTLE_FRAMES = 3, RADIUS = 14;

  function ease(t) { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); }

  function makeVeil() {
    var mat = new THREE.ShaderMaterial({
      side: THREE.BackSide, transparent: true, depthWrite: true, depthTest: true, fog: false, toneMapped: false,
      uniforms: {
        uMode: { value: 0 }, uP: { value: 0 }, uDir: { value: new THREE.Vector3(0, 0, -1) },
        uEdge: { value: new THREE.Color(1, 0.2, 0.5) }, uTime: { value: 0 }, uHold: { value: 0 }
      },
      vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform float uMode; uniform float uP; uniform vec3 uDir; uniform vec3 uEdge; uniform float uTime; uniform float uHold; varying vec3 vD;',
        'float h31(vec3 p){ return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }',
        'float vnoise(vec3 p){ vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);',
        '  return mix(mix(mix(h31(i), h31(i + vec3(1,0,0)), f.x), mix(h31(i + vec3(0,1,0)), h31(i + vec3(1,1,0)), f.x), f.y),',
        '             mix(mix(h31(i + vec3(0,0,1)), h31(i + vec3(1,0,1)), f.x), mix(h31(i + vec3(0,1,1)), h31(i + vec3(1,1,1)), f.x), f.y), f.z); }',
        'void main(){',
        '  vec3 d = normalize(vD);',
        '  float n = (vnoise(d * 4.0 + vec3(0.0, uTime * 0.5, 0.0)) - 0.5) * 0.06 + (vnoise(d * 9.0 - uTime * 0.3) - 0.5) * 0.015;',
        '  float cov, dist;',
        '  if (uMode < 0.5) {',   // sweep out: covered below a rising line (elevation -1..1)
        '    float s = asin(clamp(d.y, -1.0, 1.0)) / 1.5707963 + n;',
        '    float h = mix(-0.32, 1.15, uP);',   // starts just under the horizon (the floor hides anything lower)
        '    cov = smoothstep(h + 0.025, h - 0.025, s); dist = abs(s - h);',
        '  } else {',              // iris in: open within an angle round the gaze
        '    float a = acos(clamp(dot(d, uDir), -1.0, 1.0)) / 3.14159265 + n * 0.6;',
        '    float r = mix(-0.12, 1.12, uP);',
        '    cov = smoothstep(r - 0.025, r + 0.025, a); dist = abs(a - r);',
        '  }',
        '  float edge = exp(-dist * 110.0) * 0.85 + 0.16 * exp(-dist * 22.0);',   // a fine bright line with a faint halo
        '  float live = step(0.001, uP) * step(uP, 0.999);',
        '  edge *= live;',
        '  float sheen = vnoise(d * 3.0 + vec3(uTime * 0.15)) * 0.025;',
        '  vec3 veil = mix(vec3(0.012, 0.03, 0.04), vec3(0.03, 0.065, 0.075), d.y * 0.5 + 0.5) + sheen;',
        '  vec3 ec = mix(uEdge, vec3(1.0), 0.3);',
        // while the new scene loads: a faint glow breathing along the horizon, so the wait reads as progress
        '  float hz = uHold * (0.55 + 0.45 * sin(uTime * 3.2)) * exp(-abs(d.y) * 9.0) * 0.16;',
        '  vec3 col = veil * cov + ec * (edge * 0.8 + hz * cov);',
        '  float al = clamp(max(cov, edge * 0.85), 0.0, 1.0);',
        '  if (al < 0.01) discard;',   // nothing drawn (and no depth written) where the scene shows
        '  gl_FragColor = vec4(col / max(al, 0.001), al);',
        '}'].join('\n')
    });
    var m = new THREE.Mesh(new THREE.SphereGeometry(RADIUS, 48, 24), mat);
    m.name = 'bg-transition-veil'; m.frustumCulled = false; m.renderOrder = -3; m.visible = false;
    return m;
  }

  /** Change background with the veil; returns the target id at once (for the menu highlight). */
  C.transitionBackground = function (id) {
    if (!id) return this.getBackground();
    var pt = global.StacksPassthrough && global.StacksPassthrough.enabled;
    var sys = this.el.sceneEl.systems['bg-transition'];
    if (pt || !sys) { this._bgTarget = null; return this.setBackground(id); }
    if (!sys.state && id === this.getBackground()) return id;
    this._bgTarget = id;
    sys.start(this);
    return id;
  };

  AFRAME.registerSystem('bg-transition', {
    init: function () { this.state = null; this.veil = null; this._v = new THREE.Vector3(); },

    start: function (comp) {
      this.comp = comp;
      if (!this.veil) { this.veil = makeVeil(); this.el.object3D.add(this.veil); }
      if (this.state === 'reveal') { this.queued = true; return; }   // after this reveal, go again
      if (this.state) return;                                          // covering / holding: the target just changed
      var css = comp._sideColorCss ? comp._sideColorCss('blue') : '#ff2d7a';
      try { this.veil.material.uniforms.uEdge.value.set(css); } catch (e) { /* keep */ }
      this.state = 'cover'; this.t = 0; this.veil.visible = true;
    },

    tick: function (time, dt) {
      if (!this.state) return;
      var s = Math.min(0.25, (dt || 16) / 1000);   // real time, so a slow frame does not stretch the transition
      var u = this.veil.material.uniforms, cam = this.el.camera;
      u.uTime.value = time / 1000;
      if (cam) { cam.getWorldPosition(this._v); this.veil.position.copy(this._v); }
      this.t += s;
      var comp = this.comp;
      if (this.state === 'cover') {
        u.uMode.value = 0; u.uP.value = ease(this.t / COVER);
        if (this.t >= COVER) {
          u.uP.value = 1;
          // fully covered: take the old scene down, build the new one
          var id = comp._bgTarget;
          if (id && id !== comp.getBackground()) {
            try { comp.setBackground(id); } catch (e) { console.warn('[bg-transition] switch failed', e); }
          }
          this.swapped = id; this.state = 'hold'; this.t = 0; this.settle = 0;
        }
      } else if (this.state === 'hold') {
        if (comp._bgTarget && comp._bgTarget !== this.swapped) {   // picked again while covered
          this.swapped = comp._bgTarget;
          try { comp.setBackground(this.swapped); } catch (e) { console.warn('[bg-transition] switch failed', e); }
          this.t = 0; this.settle = 0;
        }
        this.settle = pending > 0 ? 0 : this.settle + 1;
        u.uHold.value = Math.min(1, u.uHold.value + s * 3);
        if ((this.t >= MIN_HOLD && this.settle >= SETTLE_FRAMES) || this.t >= MAX_HOLD) {
          // open from where the player looks (kept fairly level, so the iris centres on the scene, not the floor)
          if (cam) {
            var f = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()));
            f.y = Math.max(-0.2, Math.min(0.35, f.y)); u.uDir.value.copy(f.normalize());
          }
          this.state = 'reveal'; this.t = 0;
        }
      } else if (this.state === 'reveal') {
        u.uMode.value = 1; u.uP.value = ease(this.t / REVEAL); u.uHold.value = Math.max(0, u.uHold.value - s * 4);
        if (this.t >= REVEAL) {
          this.veil.visible = false; this.state = null; u.uP.value = 0; u.uHold.value = 0;
          if (this.queued && comp._bgTarget && comp._bgTarget !== comp.getBackground()) { this.queued = false; this.start(comp); }
          else { this.queued = false; comp._bgTarget = null; }
          var menu = document.querySelector('[vr-menu]'), mc = menu && menu.components && menu.components['vr-menu'];
          if (mc && mc._setBackgroundButton) mc._setBackgroundButton();
        }
      }
    }
  });
})(typeof window !== 'undefined' ? window : globalThis);
