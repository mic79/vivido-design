/* Observatory environment (prototype): glass-domed observatory at night around the board.
 * Far: baked equirect nebula sky (assets/observatory-sky.jpg, see _environments/observatory/bake-sky.py).
 * Near: procedural iron dome, stone wall, brass floor inlay, armillary sphere and telescope.
 * Everything is built in code (no model downloads); each part is one merged mesh to keep draw calls low.
 * Usage: DotEnvironments.buildObservatory(rootGroup, sceneEl) → THREE.Group. Disable with ?env=void.
 */
(function (global) {
  'use strict';

  // Which 3D background to build: the one just picked in the menu (BACKGROUND page), else ?env=, else the one remembered
  // in localStorage (dot-game.js BG_KEY; the old value '3d' meant the city), else the city.
  function choice() {
    if (global.DotEnvironments && global.DotEnvironments.selected) return global.DotEnvironments.selected;
    try {
      var q = new URLSearchParams(location.search).get('env');
      if (q) return q;
      var s = localStorage.getItem('dotminationvr-background');
      if (s && s !== 'basic' && s !== '3d') return s;
    } catch (e) { /* ignore */ }
    return 'city';
  }

  // Merge geometries (each with its own matrix) into one non-indexed BufferGeometry.
  function merge(parts) {
    var pos = [], nor = [], uv = [];
    parts.forEach(function (p) {
      var g = p.geo.index ? p.geo.toNonIndexed() : p.geo;
      if (p.matrix) g.applyMatrix4(p.matrix);
      var a = g.attributes;
      Array.prototype.push.apply(pos, a.position.array);
      Array.prototype.push.apply(nor, a.normal.array);
      if (a.uv) Array.prototype.push.apply(uv, a.uv.array);
      else for (var i = 0; i < a.position.count; i++) uv.push(0, 0);
    });
    var out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    return out;
  }
  function M() { return new THREE.Matrix4(); }
  function TRS(x, y, z, rx, ry, rz, s) {
    var m = new THREE.Matrix4();
    m.compose(new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx || 0, ry || 0, rz || 0, 'YXZ')),
      new THREE.Vector3(s || 1, s || 1, s || 1));
    return m;
  }
  // Cylinder between two points.
  function rod(a, b, r0, r1, seg) {
    var A = new THREE.Vector3().fromArray(a), B = new THREE.Vector3().fromArray(b);
    var len = A.distanceTo(B);
    var g = new THREE.CylinderGeometry(r1 == null ? r0 : r1, r0, len, seg || 8, 1);
    var q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), B.clone().sub(A).normalize());
    var m = new THREE.Matrix4().compose(A.clone().add(B).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1));
    return { geo: g, matrix: m };
  }

  function envFromSky(renderer, skyTex) {
    if (!renderer || !THREE.PMREMGenerator) return null;
    var bake = new THREE.Scene();
    var sky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), skyTex);
    bake.add(sky);
    // Warm lamp glow + a soft floor bounce so the brass reads as brass, not black.
    [[0xffc890, 3, 2.2, 1, 0.9], [0xffc890, -3, 2.2, -1, 0.9], [0x6a3a7a, 0, -3, 0, 4], [0xffe6cc, 0, 7, 0, 1.2]]
      .forEach(function (o) {
        var m = new THREE.Mesh(new THREE.SphereGeometry(o[4], 12, 12), new THREE.MeshBasicMaterial({ color: o[0] }));
        m.position.set(o[1], o[2], o[3]); bake.add(m);
      });
    var pmrem = new THREE.PMREMGenerator(renderer);
    var rt = pmrem.fromScene(bake, 0.04);
    pmrem.dispose();
    bake.traverse(function (o) { if (o.geometry) o.geometry.dispose(); if (o.material && o !== sky) o.material.dispose(); });
    return rt.texture;
  }

  function floorInlayTexture() {
    var S = 2048, c = document.createElement('canvas'); c.width = c.height = S;
    var g = c.getContext('2d'), C = S / 2, R = S / 2 - 4;
    g.clearRect(0, 0, S, S);
    g.strokeStyle = '#fff'; g.fillStyle = '#fff'; g.lineCap = 'round';
    function ring(r, w) { g.lineWidth = w; g.beginPath(); g.arc(C, C, r * R, 0, Math.PI * 2); g.stroke(); }
    ring(0.995, 10); ring(0.965, 3); ring(0.80, 6); ring(0.78, 2); ring(0.44, 5); ring(0.425, 2); ring(0.13, 3);
    // Degree ticks between the two outer rings
    for (var i = 0; i < 360; i += 2) {
      var a = i * Math.PI / 180, l = i % 30 === 0 ? 0.06 : (i % 10 === 0 ? 0.035 : 0.018);
      g.lineWidth = i % 30 === 0 ? 4 : 2;
      g.beginPath(); g.moveTo(C + Math.cos(a) * 0.965 * R, C + Math.sin(a) * 0.965 * R);
      g.lineTo(C + Math.cos(a) * (0.965 - l) * R, C + Math.sin(a) * (0.965 - l) * R); g.stroke();
    }
    // Compass rose: 8 long points + 8 short, outlined
    function point(a, r0, r1, wdt) {
      g.beginPath();
      g.moveTo(C + Math.cos(a) * r1 * R, C + Math.sin(a) * r1 * R);
      g.lineTo(C + Math.cos(a + wdt) * r0 * R, C + Math.sin(a + wdt) * r0 * R);
      g.lineTo(C + Math.cos(a - wdt) * r0 * R, C + Math.sin(a - wdt) * r0 * R);
      g.closePath(); g.stroke();
    }
    g.lineWidth = 3;
    for (var k = 0; k < 16; k++) {
      var aa = k * Math.PI / 8;
      if (k % 2 === 0) point(aa, 0.16, k % 4 === 0 ? 0.76 : 0.55, 0.06);
      else point(aa, 0.16, 0.36, 0.08);
    }
    // Small star dots in the outer band (like constellation markers)
    var rnd = 7;
    function rr() { rnd = (rnd * 16807) % 2147483647; return rnd / 2147483647; }
    for (var s = 0; s < 70; s++) {
      var ang = rr() * Math.PI * 2, rad = 0.81 + rr() * 0.14;
      g.beginPath(); g.arc(C + Math.cos(ang) * rad * R, C + Math.sin(ang) * rad * R, 3 + rr() * 5, 0, Math.PI * 2); g.fill();
    }
    var t = new THREE.CanvasTexture(c);
    t.anisotropy = 8;
    return t;
  }

  // ---------------------------------------------------------------------------
  // Living sky: things that change over seconds, minutes and with the game.
  // All animation is computed from absolute time, so the per-eye onBeforeRender
  // calls in VR stay consistent.
  // ---------------------------------------------------------------------------
  function seeded(seed) {
    var s = seed >>> 0 || 1;
    return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }

  var BODY_VS = 'varying vec3 vN; varying vec3 vW; varying vec2 vUv; void main(){ vUv = uv; vec4 wp = modelMatrix*vec4(position,1.0); vW = wp.xyz; vN = normalize(mat3(modelMatrix)*normal); gl_Position = projectionMatrix*viewMatrix*wp; }';
  function bodyMaterial(map, color, rim) {
    return new THREE.ShaderMaterial({
      fog: false,
      uniforms: { map: { value: map }, useMap: { value: map ? 1 : 0 }, col: { value: new THREE.Color(color || 0xffffff) },
        sun: { value: new THREE.Vector3(1, 0.3, 0).normalize() }, rim: { value: new THREE.Color(rim || 0x9a7cff) } },
      vertexShader: BODY_VS,
      fragmentShader: [
        'uniform sampler2D map; uniform float useMap; uniform vec3 col; uniform vec3 sun; uniform vec3 rim;',
        'varying vec3 vN; varying vec3 vW; varying vec2 vUv;',
        'void main(){',
        '  vec3 n = normalize(vN); vec3 v = normalize(cameraPosition - vW);',
        '  vec3 base = useMap > 0.5 ? texture2D(map, vUv).rgb : col;',
        '  base = pow(base, vec3(2.2));',
        '  float l = dot(n, sun); float lit = smoothstep(-0.08, 0.35, l);',
        '  float f = pow(1.0 - max(dot(n, v), 0.0), 3.0);',
        '  vec3 c = base * (0.015 + 1.05 * lit) + rim * f * (0.15 + 0.9 * smoothstep(-0.3, 0.4, l));',
        '  gl_FragColor = vec4(pow(c, vec3(1.0/2.2)), 1.0);',
        '}'].join('\n')
    });
  }

  function dotTexture() {
    var c = document.createElement('canvas'); c.width = c.height = 64;
    var g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.35, 'rgba(255,255,255,0.5)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    return new THREE.CanvasTexture(c);
  }

  function buildLiving(grp, sky, o) {
    var rnd = seeded(Math.floor(Math.random() * 1e9));   // a different sky arrangement each visit
    var tOff = 0;   // ?envT=300 previews the scene as it looks after 300 s (testing)
    try { tOff = +(new URLSearchParams(location.search).get('envT') || 0) || 0; } catch (e) { /* ignore */ }
    var t0 = performance.now() / 1000 - tOff;
    var Y = new THREE.Vector3(0, 1, 0);

    // --- Giant ringed planet, rising over the wall during the first minutes ---
    var pAz = Math.atan2(-0.8, -0.6) + (rnd() - 0.5) * 0.5;   // front-left of the blue seat
    var PD = 150, PR = 36;
    var planet = new THREE.Group(); planet.name = 'obs-planet'; grp.add(planet);
    // Real Saturn (Solar System Scope, CC BY 4.0): oblate, real ring structure, ring shadow on the globe
    var tl = new THREE.TextureLoader();
    function tex(url, cb) { var t = tl.load(url, cb); t.anisotropy = 4; return t; }
    var R0 = PR * 1.24, R1 = PR * 2.33;
    var ringTex = tex('assets/saturn-ring.png');
    var pMat = new THREE.ShaderMaterial({
      fog: false,
      uniforms: { map: { value: tex('assets/saturn-4k.jpg') }, ringMap: { value: ringTex }, sun: { value: new THREE.Vector3(1, 0, 0) },
        pc: { value: new THREE.Vector3() }, ringN: { value: new THREE.Vector3(0, 1, 0) }, r0: { value: R0 }, r1: { value: R1 } },
      vertexShader: BODY_VS,
      fragmentShader: [
        'uniform sampler2D map; uniform sampler2D ringMap; uniform vec3 sun; uniform vec3 pc; uniform vec3 ringN; uniform float r0; uniform float r1;',
        'varying vec3 vN; varying vec3 vW; varying vec2 vUv;',
        'void main(){',
        '  vec3 n = normalize(vN); vec3 v = normalize(cameraPosition - vW);',
        '  vec3 base = pow(texture2D(map, vUv).rgb, vec3(2.2));',
        '  float l = dot(n, sun); float lit = smoothstep(-0.04, 0.22, l) * (0.35 + 0.65 * max(l, 0.0));',
        '  float limb = pow(max(dot(n, v), 0.0), 0.28);',
        '  float dn = dot(sun, ringN); float sh = 1.0;',
        '  if (abs(dn) > 1e-4) { float t = dot(pc - vW, ringN) / dn; if (t > 0.0) { float rr = length(vW + sun * t - pc);',
        '    if (rr > r0 && rr < r1) sh = 1.0 - 0.88 * texture2D(ringMap, vec2((rr - r0) / (r1 - r0), 0.5)).a; } }',
        '  vec3 c = base * (0.003 + 1.15 * lit * limb * sh);',
        '  float f = pow(1.0 - max(dot(n, v), 0.0), 4.0);',
        '  c += vec3(0.9, 0.75, 0.5) * f * 0.12 * smoothstep(-0.2, 0.3, l);',
        '  gl_FragColor = vec4(pow(c, vec3(1.0/2.2)), 1.0);',
        '}'].join('\n')
    });
    var ball = new THREE.Mesh(new THREE.SphereGeometry(PR, 96, 48), pMat); ball.frustumCulled = false;
    ball.scale.y = 0.902;   // Saturn's real flattening
    var tilt = new THREE.Group(); tilt.rotation.set(0.32 + rnd() * 0.2, 0, -0.38 - rnd() * 0.25); planet.add(tilt);
    tilt.add(ball);
    var ringMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
      uniforms: { map: { value: ringTex }, sun: { value: new THREE.Vector3(1, 0, 0) }, pc: { value: new THREE.Vector3() }, pr: { value: PR }, ringN: { value: new THREE.Vector3(0, 1, 0) }, r0: { value: R0 }, r1: { value: R1 } },
      vertexShader: 'varying vec3 vW; varying vec3 vL; void main(){ vL = position; vec4 wp = modelMatrix*vec4(position,1.0); vW = wp.xyz; gl_Position = projectionMatrix*viewMatrix*wp; }',
      fragmentShader: [
        'uniform sampler2D map; uniform vec3 sun; uniform vec3 pc; uniform float pr; uniform vec3 ringN; uniform float r0; uniform float r1;',
        'varying vec3 vW; varying vec3 vL;',
        'void main(){',
        '  float t = (length(vL.xy) - r0) / (r1 - r0); if (t < 0.0 || t > 1.0) discard;',
        '  vec4 tx = texture2D(map, vec2(t, 0.5));',
        '  vec3 d = vW - pc; float b = dot(d, sun); vec3 perp = d - b*sun;',
        '  float shadow = (b < 0.0 && length(perp) < pr) ? 0.03 : 1.0;',
        '  float sideS = dot(ringN, sun), sideV = dot(ringN, cameraPosition - vW);',
        '  float face = sideS * sideV > 0.0 ? 1.0 : 0.28 * (1.0 - tx.a);',
        '  vec3 c = pow(tx.rgb, vec3(2.2)) * shadow * face * 1.1;',
        '  gl_FragColor = vec4(pow(c, vec3(1.0/2.2)), tx.a);',
        '}'].join('\n')
    });
    var ring = new THREE.Mesh(new THREE.RingGeometry(R0, R1, 256, 1), ringMat);
    ring.rotation.x = Math.PI / 2; ring.frustumCulled = false; ring.renderOrder = 1;
    tilt.add(ring);
    // Moons: a cratered moon (real lunar map) and a hazy orange Titan-like moon
    var moons = [
      { r: PR * 3.0, s: 2.6, p: 140, ph: rnd() * 6.28, inc: 0.12, mat: bodyMaterial(tex('assets/moon-2k.jpg'), null, 0x222222) },
      { r: PR * 4.1, s: 4.2, p: 330, ph: rnd() * 6.28, inc: -0.2, mat: bodyMaterial(null, 0xc89a52, 0xe6b06a) }
    ];
    moons.forEach(function (m) {
      m.mesh = new THREE.Mesh(new THREE.SphereGeometry(m.s, 48, 32), m.mat); m.mesh.frustumCulled = false;
      tilt.add(m.mesh);
    });
    var ringWorldN = new THREE.Vector3(), tiltQ = new THREE.Quaternion();
    var sunDir = new THREE.Vector3();
    var planetPos = new THREE.Vector3();
    function placePlanet(t) {
      var rise = Math.min(1, Math.max(0, (t - 6) / 200));          // up over the wall in ~3.5 min
      rise = rise * rise * (3 - 2 * rise);
      var el = (-16 + 40 * rise) * Math.PI / 180;
      var az = pAz + t * 0.0004;
      planetPos.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(PD);
      planet.position.copy(planetPos);
      // Sun from the upper side: a thick crescent that slowly widens
      var side = new THREE.Vector3().crossVectors(Y, planetPos).normalize();
      sunDir.copy(side).multiplyScalar(0.95).addScaledVector(Y, 0.35).addScaledVector(planetPos.clone().normalize(), -0.15 - 0.25 * rise).normalize();
      pMat.uniforms.sun.value.copy(sunDir);
      ringMat.uniforms.sun.value.copy(sunDir);
      ringMat.uniforms.pc.value.copy(planetPos);
      planet.updateMatrixWorld(true); tilt.getWorldQuaternion(tiltQ);
      ringWorldN.set(0, 1, 0).applyQuaternion(tiltQ);
      ringMat.uniforms.ringN.value.copy(ringWorldN);
      pMat.uniforms.ringN.value.copy(ringWorldN);
      tilt.getWorldPosition(pMat.uniforms.pc.value);
      ball.rotation.y = t * 0.01;
      moons.forEach(function (m) {
        var a = m.ph + t / m.p * Math.PI * 2;
        m.mesh.position.set(Math.cos(a) * m.r, Math.sin(a) * m.r * m.inc, Math.sin(a) * m.r);
        m.mat.uniforms.sun.value.copy(sunDir);
      });
    }

    // Telescope follows the planet
    function aimTelescope() {
      var tp = o.tel.position, dx = planetPos.x - tp.x, dz = planetPos.z - tp.z;
      o.tel.rotation.y = Math.atan2(dx, dz);
    }

    // --- Orrery hanging from the oculus ------------------------------------
    var orr = new THREE.Group(); orr.position.set(0, 4.5, 0); grp.add(orr);
    var brass = new THREE.MeshStandardMaterial({ color: 0xc8963e, metalness: 1, roughness: 0.3 });
    var topY = o.WALL + Math.sin(80 * Math.PI / 180) * o.R - 4.5;
    orr.add(new THREE.Mesh(merge([rod([0, 0, 0], [0, topY, 0], 0.018), { geo: new THREE.TorusGeometry(0.28, 0.012, 6, 48), matrix: TRS(0, 0.02, 0, Math.PI / 2) }]), brass));
    var sunOrb = new THREE.Mesh(new THREE.SphereGeometry(0.15, 24, 16), new THREE.MeshBasicMaterial({ color: 0xffc27a, toneMapped: false }));
    orr.add(sunOrb);
    var halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: 0xffb060, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.6 }));
    halo.scale.set(0.9, 0.9, 1); orr.add(halo);
    var orrPlanets = [
      { r: 0.55, dy: -0.08, s: 0.045, p: 11, c: 0xb8aa98 },
      { r: 0.85, dy: -0.16, s: 0.07, p: 23, c: 0xf0c47c },
      { r: 1.2, dy: -0.24, s: 0.075, p: 41, c: 0x3f8fe0, moon: true },
      { r: 1.6, dy: -0.32, s: 0.06, p: 77, c: 0xe0754e },
      { r: 2.1, dy: -0.42, s: 0.13, p: 140, c: 0xe8cf9a, ring: true },
      { r: 2.55, dy: -0.5, s: 0.1, p: 260, c: 0x8fe3d8 }
    ];
    orrPlanets.forEach(function (pl, idx) {
      pl.g = new THREE.Group(); pl.g.rotation.y = rnd() * 6.28; orr.add(pl.g);
      var parts = [rod([0, -0.02 - idx * 0.012, 0], [pl.r, -0.02 - idx * 0.012, 0], 0.007), rod([pl.r, -0.02 - idx * 0.012, 0], [pl.r, pl.dy + pl.s, 0], 0.005)];
      if (pl.ring) parts.push({ geo: new THREE.TorusGeometry(pl.s * 1.8, pl.s * 0.18, 4, 40), matrix: TRS(pl.r, pl.dy, 0, Math.PI / 2 - 0.4) });
      pl.g.add(new THREE.Mesh(merge(parts), brass));
      var ballM = new THREE.Mesh(new THREE.SphereGeometry(pl.s, 20, 14), new THREE.MeshStandardMaterial({ color: pl.c, roughness: 0.55, metalness: 0.1, emissive: pl.c, emissiveIntensity: 0.12 }));
      ballM.position.set(pl.r, pl.dy, 0); pl.g.add(ballM);
      if (pl.moon) {
        pl.mg = new THREE.Group(); pl.mg.position.set(pl.r, pl.dy, 0); pl.g.add(pl.mg);
        var mm = new THREE.Mesh(new THREE.SphereGeometry(0.022, 12, 8), new THREE.MeshStandardMaterial({ color: 0xdddddd, roughness: 0.7 }));
        mm.position.set(0.16, 0, 0); pl.mg.add(mm);
      }
    });
    var orrBoost = 0, orrPhase = 0, lastT = 0;

    // --- Dust motes drifting in the room -----------------------------------
    var N = 380, dp = new Float32Array(N * 3);
    for (var i = 0; i < N; i++) {
      var a = rnd() * 6.28, r = Math.sqrt(rnd()) * 5.2;
      dp[i * 3] = Math.cos(a) * r; dp[i * 3 + 1] = 0.2 + rnd() * 4.2; dp[i * 3 + 2] = Math.sin(a) * r;
    }
    var dg = new THREE.BufferGeometry(); dg.setAttribute('position', new THREE.BufferAttribute(dp, 3));
    var dust = new THREE.Points(dg, new THREE.PointsMaterial({ size: 0.022, map: dotTexture(), color: 0xffd8a8, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true }));
    dust.frustumCulled = false; grp.add(dust);

    // --- Shooting stars ----------------------------------------------------
    var streakMat = function () {
      return new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
        uniforms: { col: { value: new THREE.Color(0xffffff) }, a: { value: 0 } },
        vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
        fragmentShader: 'uniform vec3 col; uniform float a; varying vec2 vUv; void main(){ float head = pow(vUv.x, 3.0); float w = 1.0 - abs(vUv.y - 0.5) * 2.0; w = pow(w, 1.5 + 6.0*(1.0-vUv.x)); gl_FragColor = vec4(col * head * w * a * 1.6, 1.0); }'
      });
    };
    var streaks = [];
    for (var s = 0; s < 16; s++) {
      var sm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), streakMat());
      sm.visible = false; sm.frustumCulled = false; sm.renderOrder = -3; grp.add(sm); streaks.push({ m: sm, until: 0 });
    }
    var nextStar = t0 + 4 + rnd() * 6;
    function launch(t, color, big) {
      var st = null;
      for (var k = 0; k < streaks.length; k++) if (streaks[k].until < t) { st = streaks[k]; break; }
      if (!st) return;
      var az = rnd() * 6.28, el = (20 + rnd() * 50) * Math.PI / 180, D = 220;
      var p0 = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
      var tang = new THREE.Vector3().crossVectors(p0, Y).normalize();
      tang.applyAxisAngle(p0, (rnd() - 0.5) * 1.6 - 0.5);   // mostly sloping downwards
      st.p0 = p0.multiplyScalar(D); st.dir = tang; st.start = t; st.dur = big ? 2.2 : 0.7 + rnd() * 0.6;
      st.speed = big ? 55 : 90 + rnd() * 60; st.len = big ? 110 : 40 + rnd() * 30; st.w = big ? 4.2 : 1.5;
      st.until = t + st.dur; st.m.visible = true;
      st.m.material.uniforms.col.value.set(color || 0xffffff);
    }
    var tmpQ = new THREE.Quaternion(), tmpM = new THREE.Matrix4(), xA = new THREE.Vector3(), yA = new THREE.Vector3(), zA = new THREE.Vector3();
    function updateStreaks(t) {
      if (t > nextStar) {
        var big = rnd() < 0.12;
        launch(t, big ? (rnd() < 0.5 ? 0xff9ec6 : 0x9ffff4) : 0xffffff, big);
        nextStar = t + 5 + rnd() * 13;
      }
      streaks.forEach(function (st) {
        if (!st.m.visible) return;
        var k = (t - st.start) / st.dur;
        if (k >= 1 || k < 0) { st.m.visible = false; return; }
        var head = st.p0.clone().addScaledVector(st.dir, st.speed * (t - st.start));
        var len = st.len * Math.min(1, k * 4);
        var mid = head.clone().addScaledVector(st.dir, -len / 2);
        zA.copy(mid).negate().normalize(); xA.copy(st.dir); yA.crossVectors(zA, xA).normalize(); xA.crossVectors(yA, zA).normalize();
        tmpM.makeBasis(xA, yA, zA); tmpQ.setFromRotationMatrix(tmpM);
        st.m.position.copy(mid); st.m.quaternion.copy(tmpQ); st.m.scale.set(len, st.w, 1);
        st.m.material.uniforms.a.value = Math.sin(Math.min(1, k) * Math.PI) * (st.w > 1 ? 1.2 : 1);
      });
    }

    // --- Game reactions: floor light waves, inlay + dome glow --------------
    var waves = [];
    for (var w = 0; w < 10; w++) {
      var wm = new THREE.Mesh(new THREE.RingGeometry(0.9, 1, 96),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
      wm.rotation.x = -Math.PI / 2; wm.position.y = 0.02; wm.visible = false; grp.add(wm);
      waves.push({ m: wm, start: -9 });
    }
    var glow = new THREE.Color(0, 0, 0), glowAmt = 0, glowAt = 0;
    var inlayBase = o.inlay.material.emissive.clone(), ironBase = new THREE.Color(0, 0, 0);
    var burstTimes = [];
    function wave(t, color, big) {
      var wv = waves.reduce(function (a, b) { return a.start < b.start ? a : b; });
      wv.start = t; wv.big = big; wv.m.visible = true; wv.m.material.color.set(color);
    }
    function updateWaves(t) {
      waves.forEach(function (wv) {
        var k = (t - wv.start) / (wv.big ? 2.6 : 1.7);
        if (k < 0 || k >= 1) { wv.m.visible = false; return; }
        var r = 0.3 + k * 5.6; wv.m.scale.set(r, r, 1);
        wv.m.material.opacity = (1 - k) * (1 - k) * (wv.big ? 0.9 : 0.45);
      });
      var g = glowAmt * Math.exp(-(t - glowAt) * 1.6);
      o.inlay.material.emissive.copy(inlayBase).lerp(glow, Math.min(0.85, g));
      o.iron.emissive.copy(ironBase).lerp(glow, Math.min(0.16, g * 0.14));
    }

    function update(t) {
      var dt = Math.max(0, Math.min(0.1, t - lastT)); lastT = t;
      var tt = t - t0;
      sky.rotation.y = 0.6 + tt * 0.0025;
      sky.rotation.x = 0.06 * Math.sin(tt * 0.004);
      placePlanet(tt); aimTelescope();
      orrBoost *= Math.exp(-dt * 0.5);
      orrPhase += dt * (1 + orrBoost * 12);
      orrPlanets.forEach(function (pl) {
        pl.g.rotation.y += dt * (1 + orrBoost * 12) * Math.PI * 2 / pl.p;
        if (pl.mg) pl.mg.rotation.y = orrPhase * 1.4;
      });
      halo.material.opacity = 0.5 + 0.1 * Math.sin(tt * 1.3) + 0.3 * Math.min(1, orrBoost);
      dust.rotation.y = tt * 0.012;
      dust.position.y = Math.sin(tt * 0.15) * 0.08;
      updateStreaks(t); updateWaves(t);
    }

    var lastFrame = -1;
    sky.onBeforeRender = function (r) {
      var now = performance.now() / 1000;
      if (Math.abs(now - lastFrame) < 0.004) return;   // second eye of the same frame
      lastFrame = now; update(now);
    };
    update(t0);

    grp.userData.onBurst = function (color) {
      var t = performance.now() / 1000;
      wave(t, color, false);
      glow.set(color); glowAmt = Math.min(1.2, glowAmt * Math.exp(-(t - glowAt) * 1.6) + 0.35); glowAt = t;
      burstTimes.push(t); burstTimes = burstTimes.filter(function (x) { return t - x < 2; });
      if (burstTimes.length === 6) { launch(t, color, true); orrBoost = Math.max(orrBoost, 0.6); }
    };
    grp.userData.onWin = function (color) {
      var t = performance.now() / 1000;
      wave(t, color, true); glow.set(color); glowAmt = 1.4; glowAt = t;
      orrBoost = 1.5;
      for (var m = 0; m < 14; m++) {
        (function (d, c) { setTimeout(function () { launch(performance.now() / 1000, c, d % 4 === 0); }, d * 280 + Math.random() * 200); })(m, m % 3 === 0 ? 0xffffff : color);
      }
    };
  }

  function buildObservatory(root, sceneEl) {
    if (choice() === 'void') return null;
    if ((choice() === 'city' || choice() === 'neon') && global.DotEnvironments.buildNeon) return global.DotEnvironments.buildNeon(root, sceneEl);
    if (choice() === 'mountains' && global.DotEnvironments.buildMountains) return global.DotEnvironments.buildMountains(root, sceneEl);
    if (choice() === 'deepsea' && global.DotEnvironments.buildDeepSea) return global.DotEnvironments.buildDeepSea(root, sceneEl);
    var renderer = sceneEl && sceneEl.renderer;
    var grp = new THREE.Group(); grp.name = 'env-observatory';
    root.add(grp);

    // --- Far: night sky ---------------------------------------------------
    // Real sky: NASA SVS Deep Star Maps 2020 (Gaia DR2 / Hipparcos-2 / Tycho-2), as 6 cube faces
    var skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide, fog: false, depthWrite: false,
      uniforms: { cube: { value: null }, gain: { value: 0 } },
      vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      fragmentShader: 'uniform samplerCube cube; uniform float gain; varying vec3 vD; void main(){ gl_FragColor = vec4(textureCube(cube, normalize(vD)).rgb * gain, 1.0); }'
    });
    var sky = new THREE.Mesh(new THREE.SphereGeometry(400, 64, 32), skyMat);
    sky.frustumCulled = false;
    sky.name = 'obs-sky'; sky.renderOrder = -5;
    sky.rotation.y = 0.6;
    grp.add(sky);

    // --- Materials ----------------------------------------------------------
    var brass = new THREE.MeshStandardMaterial({ color: 0xc8963e, metalness: 1.0, roughness: 0.32 });
    var iron = new THREE.MeshStandardMaterial({ color: 0x1b1a22, metalness: 0.85, roughness: 0.42 });
    var stone = new THREE.MeshStandardMaterial({ color: 0x15121b, metalness: 0.1, roughness: 0.62, side: THREE.BackSide });
    var lacquer = new THREE.MeshStandardMaterial({ color: 0x14203a, metalness: 0.6, roughness: 0.3 });
    var mats = [brass, iron, stone, lacquer];

    new THREE.CubeTextureLoader().setPath('assets/sky/').load(['px.jpg', 'nx.jpg', 'py.jpg', 'ny.jpg', 'pz.jpg', 'nz.jpg'], function (cube) {
      cube.generateMipmaps = true; cube.minFilter = THREE.LinearMipmapLinearFilter;
      skyMat.uniforms.cube.value = cube; skyMat.uniforms.gain.value = 1;
      var env = envFromSky(renderer, skyMat);
      if (env) { mats.env = env; mats.forEach(function (m) { m.envMap = env; m.envMapIntensity = 1.4; m.needsUpdate = true; }); }
    });

    // --- Dome ---------------------------------------------------------------
    var R = 6.0, WALL = 1.1, RIBS = 20, TOP = 80 * Math.PI / 180;
    var domeParts = [];
    for (var i = 0; i < RIBS; i++) {
      var az = i / RIBS * Math.PI * 2, pts = [];
      for (var k = 0; k <= 24; k++) {
        var el = k / 24 * TOP;
        pts.push(new THREE.Vector3(Math.cos(az) * Math.cos(el) * R, WALL + Math.sin(el) * R, Math.sin(az) * Math.cos(el) * R));
      }
      domeParts.push({ geo: new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 24, 0.035, 5, false) });
      // Arched window frame between ribs, low on the dome
      var az2 = (i + 0.5) / RIBS * Math.PI * 2, arch = [];
      for (var j = 0; j <= 12; j++) {
        var t = j / 12, w = (t - 0.5) * (Math.PI * 2 / RIBS) * 0.92;
        var e = 0.33 + Math.sin(t * Math.PI) * 0.12;
        arch.push(new THREE.Vector3(Math.cos(az2 + w) * Math.cos(e) * R, WALL + Math.sin(e) * R, Math.sin(az2 + w) * Math.cos(e) * R));
      }
      domeParts.push({ geo: new THREE.TubeGeometry(new THREE.CatmullRomCurve3(arch), 12, 0.022, 4, false) });
    }
    [0.0, 0.33, 0.62, 0.95, 1.22, TOP].forEach(function (el) {
      domeParts.push({ geo: new THREE.TorusGeometry(Math.cos(el) * R, el === 0 ? 0.05 : 0.03, 5, 120), matrix: TRS(0, WALL + Math.sin(el) * R, 0, Math.PI / 2) });
    });
    var dome = new THREE.Mesh(merge(domeParts), iron); dome.name = 'obs-dome';
    grp.add(dome);

    // Faint glass: fresnel sheen only (cheap additive shell, no refraction)
    var glass = new THREE.Mesh(
      new THREE.SphereGeometry(R - 0.02, 48, 20, 0, Math.PI * 2, 0, Math.PI / 2),
      new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, side: THREE.BackSide, blending: THREE.AdditiveBlending, fog: false,
        uniforms: { col: { value: new THREE.Color(0x8a70b8) } },
        vertexShader: 'varying vec3 vN; varying vec3 vV; void main(){ vec4 wp = modelMatrix*vec4(position,1.0); vN = normalize(mat3(modelMatrix)*normal); vV = normalize(cameraPosition - wp.xyz); gl_Position = projectionMatrix*viewMatrix*wp; }',
        fragmentShader: 'uniform vec3 col; varying vec3 vN; varying vec3 vV; void main(){ float f = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 4.0); gl_FragColor = vec4(col * (0.025 + 0.22*f), 1.0); }'
      }));
    glass.position.y = WALL; glass.name = 'obs-glass'; glass.renderOrder = 2;
    grp.add(glass);

    // Stone wall up to the dome + brass rim
    var wall = new THREE.Mesh(new THREE.CylinderGeometry(R, R, WALL, 96, 1, true), stone);
    wall.position.y = WALL / 2; wall.name = 'obs-wall'; wall.receiveShadow = true;
    grp.add(wall);
    var rim = new THREE.Mesh(merge([
      { geo: new THREE.TorusGeometry(R - 0.03, 0.045, 6, 128), matrix: TRS(0, WALL, 0, Math.PI / 2) },
      { geo: new THREE.TorusGeometry(R - 0.02, 0.03, 6, 128), matrix: TRS(0, 0.06, 0, Math.PI / 2) }
    ]), brass);
    grp.add(rim);

    // --- Floor inlay (brass lines on the existing glossy floor) -------------
    var inlayTex = floorInlayTexture();
    var inlay = new THREE.Mesh(new THREE.CircleGeometry(R - 0.05, 96),
      new THREE.MeshStandardMaterial({
        color: 0x8a6430, metalness: 1.0, roughness: 0.45, alphaMap: inlayTex, transparent: true,
        depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, emissive: 0x140c05, emissiveMap: inlayTex
      }));
    inlay.rotation.x = -Math.PI / 2; inlay.position.y = 0.006; inlay.name = 'obs-inlay'; inlay.receiveShadow = true;
    mats.push(inlay.material);
    grp.add(inlay);

    // --- Armillary sphere (front-right of the blue seat, front-right of red's by symmetry) ---
    var arm = new THREE.Group(); arm.position.set(2.5, 0, -2.1); grp.add(arm);
    var prof = [[0, 0], [0.34, 0], [0.36, 0.05], [0.24, 0.1], [0.12, 0.16], [0.07, 0.3], [0.05, 0.72], [0.09, 0.78], [0.06, 0.84], [0.035, 0.98], [0, 0.98]]
      .map(function (p) { return new THREE.Vector2(p[0], p[1]); });
    var base = new THREE.Mesh(merge([
      { geo: new THREE.LatheGeometry(prof, 32) },
      { geo: new THREE.TorusGeometry(0.47, 0.018, 6, 64), matrix: TRS(0, 1.42, 0) },      // fixed meridian
      rod([0, 0.98, 0], [0, 0.95 + 0.0, 0], 0.03),
      { geo: new THREE.TorusGeometry(0.5, 0.02, 6, 64), matrix: TRS(0, 1.42, 0, Math.PI / 2) } // horizon ring
    ]), brass);
    base.castShadow = true; arm.add(base);
    // Support arms from the column to the horizon ring
    var arms = new THREE.Mesh(merge([
      rod([0, 0.96, 0], [0.42, 1.42, 0], 0.014), rod([0, 0.96, 0], [-0.42, 1.42, 0], 0.014),
      rod([0, 0.96, 0], [0, 1.42, 0.42], 0.014), rod([0, 0.96, 0], [0, 1.42, -0.42], 0.014)
    ]), brass);
    arm.add(arms);
    var spin = new THREE.Group(); spin.position.y = 1.42; spin.rotation.z = 23.4 * Math.PI / 180; arm.add(spin);
    var rings = new THREE.Mesh(merge([
      { geo: new THREE.TorusGeometry(0.42, 0.014, 6, 64), matrix: TRS(0, 0, 0, Math.PI / 2) },          // equator
      { geo: new THREE.TorusGeometry(0.42, 0.012, 6, 64) },                                              // colure
      { geo: new THREE.TorusGeometry(0.42, 0.012, 6, 64), matrix: TRS(0, 0, 0, 0, Math.PI / 2) },        // colure 2
      { geo: new THREE.TorusGeometry(0.385, 0.01, 6, 64), matrix: TRS(0, 0.16, 0, Math.PI / 2) },        // tropic
      { geo: new THREE.TorusGeometry(0.385, 0.01, 6, 64), matrix: TRS(0, -0.16, 0, Math.PI / 2) },       // tropic
      { geo: new THREE.TorusGeometry(0.42, 0.03, 4, 64, Math.PI * 2), matrix: TRS(0, 0, 0, Math.PI / 2 + 0.41, 0, 0, 1) }, // ecliptic band
      rod([0, -0.55, 0], [0, 0.55, 0], 0.008)
    ]), brass);
    rings.castShadow = true; spin.add(rings);
    var core = new THREE.Mesh(new THREE.SphereGeometry(0.075, 24, 16),
      new THREE.MeshBasicMaterial({ color: 0x12dace, toneMapped: false }));
    spin.add(core);
    var coreGlow = new THREE.PointLight(0x12dace, 0.5, 2.2, 2); spin.add(coreGlow);
    var t0 = performance.now();
    core.onBeforeRender = function () { spin.rotation.y = (performance.now() - t0) * 0.00012; };

    // --- Telescope (diagonally opposite) ------------------------------------
    var tel = new THREE.Group(); tel.position.set(-2.5, 0, 2.1); tel.rotation.y = Math.PI * 0.8; grp.add(tel);
    var head = [0, 1.05, 0], legs = [];
    for (var L = 0; L < 3; L++) {
      var la = L / 3 * Math.PI * 2;
      legs.push(rod(head, [Math.cos(la) * 0.5, 0, Math.sin(la) * 0.5], 0.022, 0.018, 6));
      legs.push(rod([Math.cos(la) * 0.2, 0.55, Math.sin(la) * 0.2], [Math.cos(la + 2.09) * 0.2, 0.55, Math.sin(la + 2.09) * 0.2], 0.008, 0.008, 5));
    }
    legs.push({ geo: new THREE.CylinderGeometry(0.06, 0.07, 0.1, 16), matrix: TRS(0, 1.07, 0) });
    var tri = new THREE.Mesh(merge(legs), brass); tri.castShadow = true; tel.add(tri);
    var pitch = 38 * Math.PI / 180, dir = new THREE.Vector3(0, Math.sin(pitch), Math.cos(pitch));
    var c0 = new THREE.Vector3(0, 1.18, 0);
    function at(s) { return c0.clone().addScaledVector(dir, s).toArray(); }
    var tube = new THREE.Mesh(merge([
      rod(at(-0.55), at(1.05), 0.085, 0.105, 24)
    ]), lacquer);
    tube.castShadow = true; tel.add(tube);
    var trim = new THREE.Mesh(merge([
      rod(at(1.0), at(1.12), 0.118, 0.118, 24), rod(at(-0.58), at(-0.5), 0.09, 0.09, 24),
      rod(at(0.1), at(0.16), 0.1, 0.1, 24), rod(at(0.5), at(0.56), 0.106, 0.106, 24),
      rod(at(-0.75), at(-0.56), 0.025, 0.03, 12),
      rod([0, 1.1, 0], at(0.0), 0.035, 0.035, 10),
      // Finder scope
      rod(c0.clone().add(new THREE.Vector3(0.13, 0.04, 0)).addScaledVector(dir, 0.15).toArray(),
          c0.clone().add(new THREE.Vector3(0.13, 0.04, 0)).addScaledVector(dir, 0.55).toArray(), 0.022, 0.026, 10)
    ]), brass);
    trim.castShadow = true; tel.add(trim);

    // Warm lamps that sell the brass (small range, no shadows)
    var lampA = new THREE.PointLight(0xffb878, 0.55, 2.0, 2); lampA.position.set(2.15, 1.9, -1.7); grp.add(lampA);
    var lampB = new THREE.PointLight(0xffb878, 0.55, 2.0, 2); lampB.position.set(-2.15, 1.9, 1.7); grp.add(lampB);

    // Museum scans replace the code-built props once loaded (Virtual Museums of Małopolska, CC BY):
    // armillary sphere by Franciszek Ślupski (1771) and a comet seeker telescope.
    function loadScan(url, parent, hide, yaw) {
      if (!THREE.GLTFLoader) return;
      new THREE.GLTFLoader().load(url, function (g) {
        var s = g.scene;
        s.rotation.y = yaw || 0;
        s.traverse(function (m) {
          if (!m.isMesh) return;
          m.castShadow = true; m.receiveShadow = true;
          var mt = m.material;
          if (mt && mt.isMeshStandardMaterial) { mats.push(mt); if (mats.env) { mt.envMap = mats.env; mt.envMapIntensity = 1.4; } mt.needsUpdate = true; }
        });
        hide.forEach(function (h) { h.visible = false; });
        parent.add(s);
      }, undefined, function (e) { console.warn('[env] scan failed', url, e); });
    }
    loadScan('assets/models/armillary.glb', arm, [base, arms, spin], -0.6);
    loadScan('assets/models/comet-seeker.glb', tel, [tri, tube, trim], 0);

    buildLiving(grp, sky, { iron: iron, inlay: inlay, tel: tel, armSpin: spin, R: R, WALL: WALL });
    return grp;
  }

  global.DotEnvironments = global.DotEnvironments || {};
  global.DotEnvironments.buildObservatory = buildObservatory;
  global.DotEnvironments.choice = choice;
})(window);
