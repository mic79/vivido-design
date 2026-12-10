/* Neon city environment: the board floats on a platform in glowing haze above a city.
 * Far:  a 360° megacity panorama (assets/city/*.jpg): six Gemini images outpainted round the circle and stitched
 *       (_environments/neon/gemini-city-pano.png, 8192x4096, then pano-to-cube.py 2048), its painted flying cars removed.
 *       assets/city/fx.png drives the life in it: rising smoke, a few slowly breathing signs, and live cars that
 *       pass behind the painted towers; assets/city/fx2.png makes the traffic light trails flow along the roads.
 * Live: dot-cluster orbs (dark, glossy, reflecting the city) with glowing stage rings and gradient halos,
 *       wide soft searchlights, falling light streaks. Near objects are hazed with the backdrop's own colour
 *       behind them, so they sink into the same atmosphere. Everything reacts to chains and wins.
 * Draw calls: backdrop 1, orbs 1, rings 1, halos 1, streaks 1, cars 1, beams 6, platform 2.
 */
(function (global) {
  'use strict';

  var PALETTE = [new THREE.Color(1.0, 0.36, 0.08), new THREE.Color(1.0, 0.12, 0.45), new THREE.Color(1.0, 0.12, 0.45), new THREE.Color(0.1, 0.86, 1.0)];

  function seeded(seed) {
    var s = seed >>> 0 || 1;
    return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }

  // Haze = the backdrop seen behind the fragment, so near objects fade into the rendered atmosphere.
  var HAZE = [
    'uniform samplerCube cube; uniform float hazeK; uniform float ready;',
    'vec3 behind(vec3 wp){ vec3 d = normalize(wp - cameraPosition); return ready > 0.5 ? textureCube(cube, d).rgb : vec3(0.12, 0.03, 0.08); }',
    'vec3 haze(vec3 c, vec3 wp, float k){ float d = length(wp - cameraPosition); return mix(c, behind(wp), 1.0 - exp(-d * k)); }'
  ].join('\n');

  function buildCity(root, sceneEl) {
    var rnd = seeded(Math.floor(Math.random() * 1e9));
    var grp = new THREE.Group(); grp.name = 'env-city'; root.add(grp);
    // The plain arena's coloured floor lamps fight this lighting: dim them while the city is shown.
    // setActive(false) (menu: BASIC background) puts the arena back exactly as it was.
    var dimmed = false;
    function dimArena(on) {
      if (on === dimmed) return;
      dimmed = on;
      root.children.forEach(function (o) {
        var u = o.userData;
        if (o.isPointLight) {
          if (on && o.intensity > 0.3) { u.baseIntensity = o.intensity; u.envDimmed = true; o.intensity *= 0.12; }
          else if (!on && u.envDimmed) { o.intensity = u.baseIntensity; u.envDimmed = false; }
        }
        // The glossy floor reflects the plain arena's baked orange/teal lamps: reflect only faintly here
        if ((o.name === 'arena-ground' || o.name === 'arena-underglow') && o.material) {
          var m = o.material;
          if (on) {
            u.envBase = { emi: m.envMapIntensity, op: m.opacity };
            if (m.envMapIntensity != null) m.envMapIntensity = 0.12;
            if (o.name === 'arena-underglow') m.opacity = 0.12;
          } else if (u.envBase) {
            if (u.envBase.emi != null) m.envMapIntensity = u.envBase.emi;
            m.opacity = u.envBase.op;
            u.envBase = null;
          }
        }
      });
    }
    grp.userData.active = true;
    grp.userData.setActive = function (on) { grp.userData.active = !!on; dimArena(!!on); };
    setTimeout(function () {   // the arena adds its lamps right after building the environment
      if (grp.userData.active) dimArena(true);
    }, 0);
    var shared = { cube: { value: null }, ready: { value: 0 }, hazeK: { value: 0.012 }, time: { value: 0 }, pulse: { value: 0 }, pulseCol: { value: new THREE.Color(1, 1, 1) } };
    var t0 = performance.now() / 1000;

    // --- Backdrop -------------------------------------------------------------
    // The painted city lives through one small effects texture (assets/city/fx.png, the panorama's city band,
    // 4096x512): R = open sky (1) vs buildings (0), G = id of a neon sign that slowly breathes (0 = none),
    // B = smoke plume. Smoke billows upward and sways; chosen signs pulse gently as a whole. All in this shader.
    shared.fx = { value: null }; shared.fxReady = { value: 0 }; shared.fx2 = { value: null }; shared.fx2Ready = { value: 0 };
    var FX_GLSL = [
      'uniform sampler2D fx; uniform float fxReady;',
      // direction -> fx band coords (same mapping as pano-to-cube.py; band = equirect rows 1601..2550 of 4096)
      'vec2 fxUv(vec3 d){ float u = 0.5 + atan(d.x, -d.z) / 6.2831853; float y = (0.5 - asin(clamp(d.y, -1.0, 1.0)) / 3.14159265) * 4096.0; return vec2(u, 1.0 - (y - 1601.0) / 949.0); }',
      'vec3 fxAt(vec3 d){ vec2 q = fxUv(d); if (fxReady < 0.5) return vec3(1.0, 0.0, 0.0); if (q.y > 1.0) return vec3(1.0, 0.0, 0.0); if (q.y < 0.0) return vec3(0.0); return texture2D(fx, q).rgb; }'
    ].join('\n');
    var skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { cube: shared.cube, ready: shared.ready, pulse: shared.pulse, pulseCol: shared.pulseCol, time: shared.time, fx: shared.fx, fxReady: shared.fxReady, fx2: shared.fx2, fx2Ready: shared.fx2Ready },
      vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      fragmentShader: [
        'uniform samplerCube cube; uniform float ready; uniform float pulse; uniform vec3 pulseCol; uniform float time; varying vec3 vD;',
        'uniform sampler2D fx2; uniform float fx2Ready;',
        'vec3 angDir(float ax, float ay){ return vec3(sin(ax) * cos(ay), sin(ay), -cos(ax) * cos(ay)); }',
        FX_GLSL,
        'float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }',
        'float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);',
        '  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y); }',
        'void main(){ vec3 d = normalize(vD); vec3 c = ready > 0.5 ? textureCube(cube, d).rgb : vec3(0.05, 0.015, 0.04);',
        '  vec3 m = fxAt(d);',
        '  vec2 rq = fxUv(d);',
        '  if (fx2Ready > 0.5 && rq.y > 0.0 && rq.y < 1.0) {',   // road traffic: slide the painted light trails along their road, two cross-faded copies
        '    vec3 f = texture2D(fx2, rq).rgb;',
        '    if (f.r > 0.02) {',
        '      float ax = atan(d.x, -d.z), ay = asin(clamp(d.y, -1.0, 1.0)), a = f.g * 6.2831853;',
        '      vec2 dir = vec2(cos(a), -sin(a)) * 0.017;',            // 1 degree sweep along the road
        '      float p0 = fract(time * (0.55 + f.b * 0.6) + f.b * 7.0), p1 = fract(p0 + 0.5), w0 = 1.0 - abs(2.0 * p0 - 1.0);',
        '      vec3 s0 = textureCube(cube, angDir(ax - dir.x * (p0 - 0.5), ay - dir.y * (p0 - 0.5))).rgb;',
        '      vec3 s1 = textureCube(cube, angDir(ax - dir.x * (p1 - 0.5), ay - dir.y * (p1 - 0.5))).rgb;',
        '      c = mix(c, s0 * w0 + s1 * (1.0 - w0), f.r);',
        '    }',
        '  }',
        '  if (m.b > 0.02) {',   // smoke: rising billows in degrees of arc, plus a slight upward-drifting warp of the plume itself
        '    float ax = atan(d.x, -d.z) * 57.2958, ay = asin(clamp(d.y, -1.0, 1.0)) * 57.2958;',
        '    vec2 p = vec2(ax * 1.6 + sin(ay * 0.8 + time * 0.35) * 0.35, ay * 1.6 - time * 0.55);',
        '    float n = vnoise(p) * 0.65 + vnoise(p * 2.3 + 7.1) * 0.35;',
        '    vec3 dw = normalize(d + vec3(cos(ax * 0.1), 0.0, sin(ax * 0.1)) * (n - 0.5) * 0.0025 * m.b + vec3(0.0, (n - 0.5) * 0.002 * m.b, 0.0));',
        '    vec3 cw = textureCube(cube, dw).rgb;',
        '    c = mix(c, cw, m.b) * (1.0 + m.b * (n - 0.5) * 0.55);',
        '  }',
        '  if (m.g > 0.0) {',     // a chosen sign breathes slowly as a whole (no dropouts)
        '    float id = floor(m.g * 255.0 + 0.5);',
        '    c *= 1.0 + 0.13 * sin(time * (0.5 + fract(id * 0.371) * 0.9) + fract(id * 0.618) * 6.2832);',
        '  }',
        '  c += pulseCol * pulse * 0.06 * smoothstep(0.3, -0.2, d.y);',
        '  gl_FragColor = vec4(c, 1.0); }'].join('\n')
    });
    var sky = new THREE.Mesh(new THREE.SphereGeometry(500, 64, 32), skyMat);
    sky.frustumCulled = false; sky.renderOrder = -5; grp.add(sky);
    new THREE.CubeTextureLoader().setPath('assets/city/').load(['px', 'nx', 'py', 'ny', 'pz', 'nz'].map(function (f) { return f + '.jpg?v=6'; }), function (cube) {   // v6: Gemini megacity panorama with its painted flying cars removed (live cars fly instead)
      cube.generateMipmaps = true; cube.minFilter = THREE.LinearMipmapLinearFilter;
      shared.cube.value = cube; shared.ready.value = 1;
    });
    new THREE.TextureLoader().load('assets/city/fx.png?v=1', function (tx) {
      tx.wrapS = THREE.RepeatWrapping; tx.wrapT = THREE.ClampToEdgeWrapping;
      tx.minFilter = THREE.NearestFilter; tx.magFilter = THREE.NearestFilter; tx.generateMipmaps = false;   // G holds ids: never blend them
      tx.colorSpace = THREE.NoColorSpace;
      shared.fx.value = tx; shared.fxReady.value = 1;
    });
    new THREE.TextureLoader().load('assets/city/fx2.png?v=1', function (tx) {   // roads: R weight, G travel direction (angle), B speed
      tx.wrapS = THREE.RepeatWrapping; tx.wrapT = THREE.ClampToEdgeWrapping;
      tx.minFilter = THREE.NearestFilter; tx.magFilter = THREE.NearestFilter; tx.generateMipmaps = false;
      tx.colorSpace = THREE.NoColorSpace;
      shared.fx2.value = tx; shared.fx2Ready.value = 1;
    });

    // --- Dot-cluster orbs -----------------------------------------------------
    var LAYOUTS = [[[0, 0]], [[0, 0], [1, 0]], [[0, 0], [1, 0], [2, 0]], [[0, 0], [1, 0], [0.5, 0.87]], [[0, 0], [1, 0], [0, 1], [1, 1]]];
    var clusters = [], orbs = [], rings = [];
    for (var k = 0; k < 34; k++) {
      var a = rnd() * Math.PI * 2;
      var r = 16 + Math.pow(rnd(), 1.3) * 125;
      var c = { a: a, r: r, y: -4 + rnd() * 10 + r * (0.04 + rnd() * 0.26), rad: 0.7 + rnd() * 1.4,
        rx: (rnd() - 0.5) * 1.6, ry: rnd() * 6.28, rz: (rnd() - 0.5) * 1.6,
        spin: (rnd() - 0.5) * 0.06, orbit: (rnd() - 0.5) * 0.004, bob: 0.3 + rnd() * 1.2, ph: rnd() * 6.28,
        col: PALETTE[Math.floor(rnd() * PALETTE.length)], stage: rnd() < 0.6 ? 1 : 2, lay: LAYOUTS[Math.floor(rnd() * LAYOUTS.length)] };
      clusters.push(c);
      c.lay.forEach(function (p) {
        var o = { c: c, local: new THREE.Vector3(p[0] * c.rad * 2.25, 0, p[1] * c.rad * 2.25) };
        orbs.push(o);
        for (var q = 0; q < c.stage; q++) {
          var t = (q - (c.stage - 1) / 2) * 0.32;
          rings.push({ c: c, o: o, dy: t * c.rad, s: Math.sqrt(Math.max(0, 1 - t * t)) * c.rad * 1.02, flash: 0, flashCol: new THREE.Color() });
        }
      });
    }

    var orbMat = new THREE.ShaderMaterial({
      fog: false,
      uniforms: { cube: shared.cube, ready: shared.ready, hazeK: shared.hazeK },
      vertexShader: 'varying vec3 vN; varying vec3 vW; void main(){ vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0); vW = wp.xyz; vN = normalize(mat3(modelMatrix * instanceMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * wp; }',
      fragmentShader: [HAZE, 'varying vec3 vN; varying vec3 vW;',
        'void main(){ vec3 n = normalize(vN); vec3 v = normalize(cameraPosition - vW);',
        '  float f = pow(1.0 - max(dot(n, v), 0.0), 3.0);',
        '  vec3 refl = ready > 0.5 ? textureCube(cube, reflect(-v, n)).rgb : vec3(0.1, 0.03, 0.06);',
        '  vec3 c = vec3(0.012, 0.010, 0.016) + refl * (0.18 + 0.75 * f);',
        '  gl_FragColor = vec4(haze(c, vW, hazeK), 1.0); }'].join('\n')
    });
    var orbMesh = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 28, 14), orbMat, orbs.length);
    orbMesh.frustumCulled = false; grp.add(orbMesh);
    var SHOW_ORBS = false;   // the floating dot clusters ("atoms") are hidden (user request); kept for a later idea
    orbMesh.visible = SHOW_ORBS;

    var ringGeo = new THREE.TorusGeometry(1, 0.02, 5, 96); ringGeo.rotateX(Math.PI / 2);
    var ringCol = new Float32Array(rings.length * 3);
    ringGeo.setAttribute('rcol', new THREE.InstancedBufferAttribute(ringCol, 3));
    var ringMat = new THREE.ShaderMaterial({
      fog: false,
      uniforms: { cube: shared.cube, ready: shared.ready, hazeK: shared.hazeK },
      vertexShader: 'attribute vec3 rcol; varying vec3 vC; varying vec3 vW; void main(){ vC = rcol; vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0); vW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }',
      fragmentShader: [HAZE, 'varying vec3 vC; varying vec3 vW;',
        'void main(){ gl_FragColor = vec4(haze(vC * 1.6, vW, hazeK * 0.6), 1.0); }'].join('\n')
    });
    var ringMesh = new THREE.InstancedMesh(ringGeo, ringMat, rings.length);
    ringMesh.frustumCulled = false; grp.add(ringMesh);
    ringMesh.visible = SHOW_ORBS;

    // Gradient halos (bloom without post-processing): camera-facing soft discs behind each orb
    var haloGeo = new THREE.InstancedBufferGeometry(); haloGeo.copy(new THREE.PlaneGeometry(1, 1)); haloGeo.instanceCount = orbs.length;
    var haloPos = new Float32Array(orbs.length * 4), haloCol = new Float32Array(orbs.length * 3);
    haloGeo.setAttribute('hpos', new THREE.InstancedBufferAttribute(haloPos, 4));
    haloGeo.setAttribute('hcol', new THREE.InstancedBufferAttribute(haloCol, 3));
    var haloMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
      uniforms: { pulse: shared.pulse },
      vertexShader: [
        'attribute vec4 hpos; attribute vec3 hcol; varying vec2 vUv; varying vec3 vC; varying float vD;',
        'void main(){ vUv = uv; vC = hcol;',
        '  vec4 mv = modelViewMatrix * vec4(hpos.xyz, 1.0); mv.xy += position.xy * hpos.w;',
        '  vD = length(mv.xyz); gl_Position = projectionMatrix * mv; }'].join('\n'),
      fragmentShader: 'varying vec2 vUv; varying vec3 vC; varying float vD; void main(){ float r = length(vUv - 0.5) * 2.0; float a = pow(max(0.0, 1.0 - r), 2.2); gl_FragColor = vec4(vC * a * 0.5 * exp(-vD * 0.005), 1.0); }'
    });
    var halos = new THREE.Mesh(haloGeo, haloMat); halos.frustumCulled = false; halos.renderOrder = 4; grp.add(halos);
    halos.visible = SHOW_ORBS;

    // --- Searchlights: wide, soft, no visible ends -----------------------------
    var beams = [];
    var beamCols = [new THREE.Color(1.0, 0.78, 0.9), new THREE.Color(1.0, 0.8, 0.92), new THREE.Color(0.82, 0.8, 1.0), new THREE.Color(1.0, 0.55, 0.7), new THREE.Color(0.85, 0.65, 1.0), new THREE.Color(0.7, 0.9, 1.0)];
    for (var b = 0; b < 6; b++) {
      var g = new THREE.CylinderGeometry(70, 3, 1400, 32, 1, true); g.translate(0, 700, 0);
      var bm = new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
        uniforms: { col: { value: beamCols[b].clone() }, a: { value: 0.11 } },
        vertexShader: 'varying float vT; varying vec3 vN; varying vec3 vW; void main(){ vT = position.y / 1400.0; vec4 wp = modelMatrix * vec4(position, 1.0); vW = wp.xyz; vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * wp; }',
        fragmentShader: [
          'uniform vec3 col; uniform float a; varying float vT; varying vec3 vN; varying vec3 vW;',
          'void main(){ vec3 v = normalize(cameraPosition - vW);',
          '  float side = pow(abs(dot(normalize(vN), v)), 2.2);',
          '  float along = smoothstep(0.0, 0.12, vT) * pow(1.0 - vT, 2.0);',
          '  gl_FragColor = vec4(col * side * along * a, 1.0); }'].join('\n')
      });
      var mesh = new THREE.Mesh(g, bm); mesh.frustumCulled = false; mesh.renderOrder = 2;
      var piv = new THREE.Group();
      var ba = (b / 6) * Math.PI * 2 + rnd() * 0.6, br = 420 + rnd() * 380;
      piv.position.set(Math.cos(ba) * br, -170, Math.sin(ba) * br); piv.add(mesh); grp.add(piv);
      beams.push({ piv: piv, mat: bm, base: beamCols[b].clone(), lean: ba + Math.PI, ph: rnd() * 6.28, sp: 0.04 + rnd() * 0.05, amp: 0.22 + rnd() * 0.15 });
    }

    // --- Falling light streaks (head leads downward, tail fades upward) ---------
    var NS = 420, sOff = new Float32Array(NS * 4), sCol = new Float32Array(NS * 3);
    var SC = [new THREE.Color(1.0, 0.42, 0.1), new THREE.Color(0.12, 0.85, 1.0), new THREE.Color(1.0, 0.16, 0.5)];
    for (var s2 = 0; s2 < NS; s2++) {
      var sr = 10 + Math.pow(rnd(), 1.2) * 130, sa = rnd() * Math.PI * 2, cc = SC[Math.floor(rnd() * 3)];
      sOff[s2 * 4] = Math.cos(sa) * sr; sOff[s2 * 4 + 1] = rnd() * 140; sOff[s2 * 4 + 2] = Math.sin(sa) * sr; sOff[s2 * 4 + 3] = 7 + rnd() * 12;
      sCol[s2 * 3] = cc.r; sCol[s2 * 3 + 1] = cc.g; sCol[s2 * 3 + 2] = cc.b;
    }
    var sg = new THREE.InstancedBufferGeometry(); sg.copy(new THREE.PlaneGeometry(1, 1)); sg.instanceCount = NS;
    sg.setAttribute('off', new THREE.InstancedBufferAttribute(sOff, 4));
    sg.setAttribute('scol', new THREE.InstancedBufferAttribute(sCol, 3));
    var streakMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
      uniforms: { time: shared.time, speed: { value: 1 } },
      vertexShader: [
        'attribute vec4 off; attribute vec3 scol; uniform float time; uniform float speed; varying vec3 vC; varying vec2 vUv; varying float vD;',
        'void main(){',
        '  vec3 c = off.xyz; c.y = 70.0 - mod(time * off.w * speed + off.y, 140.0);',
        '  vec3 toCam = cameraPosition - c; toCam.y = 0.0;',
        '  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), normalize(toCam + vec3(1e-4))));',
        '  float d = length(cameraPosition - c);',
        '  float w = 0.02 + d * 0.0013, len = 1.2 + d * 0.035 + off.w * 0.12;',
        '  vec3 wp = c + right * position.x * w + vec3(0.0, 1.0, 0.0) * (position.y + 0.5) * len;',
        '  vC = scol; vUv = uv; vD = d;',
        '  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0); }'].join('\n'),
      fragmentShader: [
        'varying vec3 vC; varying vec2 vUv; varying float vD;',
        'void main(){ float across = 1.0 - abs(vUv.x - 0.5) * 2.0;',
        '  float tail = pow(1.0 - vUv.y, 2.0);',
        '  float a = tail * across * exp(-vD * 0.012);',
        '  gl_FragColor = vec4(vC * a * 1.5, 1.0); }'].join('\n')
    });
    var streaks = new THREE.Mesh(sg, streakMat); streaks.frustumCulled = false; streaks.renderOrder = 5; grp.add(streaks);

    // --- Flying traffic: cars on straight routes through the city ---------------------------------
    // Each car flies a straight line (any heading, so some cross the view and some come toward you or fly away),
    // fades in and out at the ends, and is hidden wherever the painted city is in front of it (fx.png R),
    // so it passes behind towers and shows in the gaps. Moved entirely in the vertex shader: 1 draw call.
    var NCAR = 36, carA = new Float32Array(NCAR * 4), carB = new Float32Array(NCAR * 4);
    for (var ci = 0; ci < NCAR; ci++) {
      var cr = 230 + rnd() * 190, cth = rnd() * Math.PI * 2, cel = (-1 + rnd() * 6) * Math.PI / 180;
      var hd = rnd() * Math.PI * 2, half = 70 + rnd() * 80, spd = 14 + rnd() * 22;
      carA[ci * 4] = Math.cos(cth) * cr; carA[ci * 4 + 1] = Math.tan(cel) * cr; carA[ci * 4 + 2] = Math.sin(cth) * cr; carA[ci * 4 + 3] = hd;
      carB[ci * 4] = half; carB[ci * 4 + 1] = spd; carB[ci * 4 + 2] = rnd() * 1000; carB[ci * 4 + 3] = rnd();
    }
    var cg = new THREE.InstancedBufferGeometry(); cg.copy(new THREE.PlaneGeometry(1, 1)); cg.instanceCount = NCAR;
    cg.setAttribute('carA', new THREE.InstancedBufferAttribute(carA, 4));
    cg.setAttribute('carB', new THREE.InstancedBufferAttribute(carB, 4));
    var carMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
      uniforms: { time: shared.time, fx: shared.fx, fxReady: shared.fxReady },
      vertexShader: [
        'attribute vec4 carA; attribute vec4 carB; uniform float time;',
        'varying vec2 vUv; varying float vFade; varying float vFront; varying float vD; varying vec3 vDir; varying float vSeed;',
        'void main(){',
        '  float hl = carB.x, s = mod(time * carB.y + carB.z, 2.0 * hl) - hl;',
        '  vec3 hdg = vec3(cos(carA.w), 0.0, sin(carA.w));',
        '  vec3 c = carA.xyz + hdg * s + vec3(0.0, sin(time * 0.3 + carB.w * 20.0) * 0.8, 0.0);',
        '  vec3 toCam = normalize(cameraPosition - c);',
        '  vec3 al = hdg - toCam * dot(hdg, toCam); float side = length(al);',   // part of the heading we see sideways
        '  al = side > 0.02 ? al / side : normalize(cross(toCam, vec3(0.0, 1.0, 0.0)));',
        '  vec3 ac = normalize(cross(toCam, al));',                              // this order keeps the quad facing the camera
        '  float d = length(cameraPosition - c);',
        '  float w = 1.6 + d * 0.0026, len = w + 20.0 * side;',                 // body + engine trail; a car flying at you is just its lights
        '  vec3 wp = c + al * position.x * len + ac * position.y * w;',
        '  vec3 rd = normalize(wp - cameraPosition); float b = dot(cameraPosition, rd);',
        '  vDir = cameraPosition + rd * (-b + sqrt(b * b - dot(cameraPosition, cameraPosition) + 250000.0));',   // where this pixel's view ray meets the painted backdrop (r 500)
        '  vUv = uv; vFront = dot(hdg, toCam); vD = d; vSeed = carB.w;',
        '  vFade = smoothstep(hl, hl * 0.75, abs(s));',
        '  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0); }'].join('\n'),
      fragmentShader: [
        'uniform float time; varying vec2 vUv; varying float vFade; varying float vFront; varying float vD; varying vec3 vDir; varying float vSeed;',
        FX_GLSL,
        'void main(){',
        '  float open = fxAt(normalize(vDir)).r;',                               // per pixel: 0 where a painted building is in front
        '  if (open < 0.02) discard;',
        '  float acr = 1.0 - abs(vUv.y - 0.5) * 2.0; acr = acr * acr;',
        '  float x = vUv.x;',                                                    // 0 = rear end of the trail, 1 = nose
        '  float head = exp(-pow((x - 0.95) * 30.0, 2.0)) * clamp(0.35 + vFront, 0.15, 1.3);',
        '  float tail = exp(-pow((x - 0.88) * 34.0, 2.0)) * clamp(0.6 - vFront, 0.25, 1.2);',
        '  float trail = smoothstep(0.0, 0.85, x) * (1.0 - smoothstep(0.85, 0.9, x));',
        '  float blink = step(0.93, fract(time * 0.8 + vSeed * 7.0));',             // a short nav-light blink
        '  vec3 col = vec3(0.85, 0.92, 1.0) * head * 1.8 + vec3(1.0, 0.12, 0.08) * (tail * 1.1 + blink * exp(-pow((x - 0.9) * 20.0, 2.0)) * 1.5)',
        '            + vec3(0.25, 0.55, 1.0) * trail * trail * 0.35;',
        '  gl_FragColor = vec4(col * acr * vFade * open * exp(-vD * 0.0016), 1.0); }'].join('\n')
    });
    var cars = new THREE.Mesh(cg, carMat); cars.frustumCulled = false; cars.renderOrder = 3; grp.add(cars);

    // --- Platform: neon rim + soft gradient glow just outside the edge ----------
    // Both take the board border's colour (current player in a match, winner after, slate when idle), eased.
    var rimCol = new THREE.Color(0xff2d7a), rimTarget = rimCol.clone(), rimSrgb = new THREE.Color();
    var rim = new THREE.Mesh(new THREE.RingGeometry(7.18, 7.3, 160),
      new THREE.MeshBasicMaterial({ color: 0xff2d7a, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, fog: false }));
    rim.rotation.x = -Math.PI / 2; rim.position.y = 0.02; grp.add(rim);
    var glow = new THREE.Mesh(new THREE.RingGeometry(7.3, 9.5, 160, 1), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
      vertexShader: 'varying vec2 vP; void main(){ vP = position.xy; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      uniforms: { col: { value: new THREE.Color(1.0, 0.18, 0.48) } },
      fragmentShader: 'uniform vec3 col; varying vec2 vP; void main(){ float a = exp(-(length(vP) - 7.3) * 1.8); gl_FragColor = vec4(col * a * 0.3, 1.0); }'
    }));
    glow.rotation.x = -Math.PI / 2; glow.position.y = 0.015; grp.add(glow);

    // --- Animation -------------------------------------------------------------------
    var M = new THREE.Matrix4(), E = new THREE.Euler(), P = new THREE.Vector3(), S = new THREE.Vector3(), V = new THREE.Vector3();
    var pulse = 0, pulseAt = -9, pulseCol = new THREE.Color(1, 1, 1), boost = 0, lastT = 0, tmpC = new THREE.Color();
    function update(t) {
      var tt = t - t0, dt = Math.max(0, Math.min(0.1, t - lastT)); lastT = t;
      shared.time.value = tt;
      var pk = pulse * Math.exp(-(t - pulseAt) * 1.6);
      shared.pulse.value = pk; shared.pulseCol.value.copy(pulseCol);
      boost *= Math.exp(-dt * 0.35);
      streakMat.uniforms.speed.value = 1 + boost * 1.5;
      rimCol.lerp(rimTarget, 1 - Math.exp(-dt * 6)); rim.material.color.copy(rimCol);
      glow.material.uniforms.col.value.copy(rimSrgb.copy(rimCol).convertLinearToSRGB());   // raw shader: sRGB values, as before

      if (SHOW_ORBS) clusters.forEach(function (c) {
        var aa = c.a + tt * c.orbit;
        c.pos = (c.pos || new THREE.Vector3()).set(Math.cos(aa) * c.r, c.y + Math.sin(tt * 0.22 + c.ph) * c.bob, Math.sin(aa) * c.r);
        E.set(c.rx + Math.sin(tt * 0.1 + c.ph) * 0.15, c.ry + tt * c.spin, c.rz); c.q = (c.q || new THREE.Quaternion()).setFromEuler(E);
      });
      if (SHOW_ORBS) orbs.forEach(function (o, i) {
        P.copy(o.local).applyQuaternion(o.c.q).add(o.c.pos); S.setScalar(o.c.rad);
        M.compose(P, o.c.q, S); orbMesh.setMatrixAt(i, M);
        haloPos[i * 4] = P.x; haloPos[i * 4 + 1] = P.y; haloPos[i * 4 + 2] = P.z; haloPos[i * 4 + 3] = o.c.rad * (4.2 + pk * 2.0);
        haloCol[i * 3] = o.c.col.r; haloCol[i * 3 + 1] = o.c.col.g; haloCol[i * 3 + 2] = o.c.col.b;
      });
      if (SHOW_ORBS) rings.forEach(function (rg, i) {
        V.set(0, rg.dy, 0).add(rg.o.local).applyQuaternion(rg.c.q).add(rg.c.pos); S.setScalar(rg.s);
        M.compose(V, rg.c.q, S); ringMesh.setMatrixAt(i, M);
        rg.flash *= Math.exp(-dt * 1.4);
        tmpC.copy(rg.c.col).lerp(rg.flashCol, Math.min(1, rg.flash)).multiplyScalar(1 + rg.flash * 1.5);
        ringCol[i * 3] = tmpC.r; ringCol[i * 3 + 1] = tmpC.g; ringCol[i * 3 + 2] = tmpC.b;
      });
      if (SHOW_ORBS) {
        orbMesh.instanceMatrix.needsUpdate = true; ringMesh.instanceMatrix.needsUpdate = true;
        ringGeo.attributes.rcol.needsUpdate = true;
        haloGeo.attributes.hpos.needsUpdate = true; haloGeo.attributes.hcol.needsUpdate = true;
      }

      beams.forEach(function (bm2) {
        var s = 1 + boost * 5;
        var sway = Math.sin(tt * bm2.sp * s + bm2.ph) * bm2.amp;
        bm2.piv.rotation.set(0, 0, 0);
        bm2.piv.rotateY(-bm2.lean + Math.PI / 2);
        bm2.piv.rotateX(0.32 + sway * 0.4);
        bm2.piv.rotateZ(sway);
        bm2.mat.uniforms.col.value.copy(bm2.base).lerp(pulseCol, Math.min(1, pk * 0.7 + boost * 0.8));
        bm2.mat.uniforms.a.value = 0.11 + pk * 0.08 + boost * 0.1;
      });
    }
    var lastFrame = -1;
    sky.onBeforeRender = function () {
      var now = performance.now() / 1000;
      if (Math.abs(now - lastFrame) < 0.004) return;   // second eye of the same frame
      lastFrame = now; update(now);
    };
    update(t0);

    grp.userData.setRimColor = function (css) { if (css) rimTarget.set(css); };
    grp.userData.onBurst = function (color) {
      var t = performance.now() / 1000;
      pulse = Math.min(1.4, pulse * Math.exp(-(t - pulseAt) * 1.6) + 0.35); pulseAt = t; pulseCol.set(color);
      for (var n = 0; n < 6; n++) { var rg = rings[Math.floor(Math.random() * rings.length)]; rg.flash = 1.2; rg.flashCol.set(color); }
    };
    grp.userData.onWin = function (color) {
      // A win only tints the light; searchlights and rain keep their calm pace (no boost: user request)
      pulse = 1.6; pulseAt = performance.now() / 1000; pulseCol.set(color);
      rings.forEach(function (rg) { rg.flash = 1.4; rg.flashCol.set(color); });
    };
    return grp;
  }

  global.DotEnvironments = global.DotEnvironments || {};
  global.DotEnvironments.buildNeon = buildCity;
})(window);
