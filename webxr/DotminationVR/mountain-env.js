/* Moonlit mountains environment (test: ?env=mountains): the board floats on a platform above a wild valley at night.
 * Far:  a 360° panorama (assets/mountains/*.jpg): six Gemini images outpainted round the circle and stitched,
 *       sky and stars added above (_environments/mountains/, equi_m.py, then pano-to-cube.py 2048).
 * Live: all inside the backdrop shader, driven by assets/mountains/fx.png: falls and rapids flow, spray billows up,
 *       fog banks drift, the lakes ripple and the moon's reflection glitters, stars twinkle, thin clouds drift past
 *       the moon, and now and then a shooting star crosses the sky.
 * Draw calls: backdrop 1, platform 2.
 */
(function (global) {
  'use strict';

  function buildMountains(root, sceneEl) {
    var grp = new THREE.Group(); grp.name = 'env-mountains'; root.add(grp);
    // Same as the city: dim the plain arena's coloured lamps while this backdrop is shown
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
    setTimeout(function () { if (grp.userData.active) dimArena(true); }, 0);

    var shared = { cube: { value: null }, ready: { value: 0 }, time: { value: 0 }, pulse: { value: 0 }, pulseCol: { value: new THREE.Color(1, 1, 1) } };
    var t0 = performance.now() / 1000;

    // --- Backdrop -------------------------------------------------------------
    // The painted valley lives through one effects texture (assets/mountains/fx.png, the panorama's band, 4096x512,
    // made by _environments/mountains/fxbuild.py):
    //   R = water. G (where R>0): slow flow 0.48*angle/2pi, falls 0.5+0.48*angle/2pi, 1 = still lake (shimmer).
    //   B = mist. G (where R=0): 0 = spray that billows upward, 0.5 = fog bank that drifts sideways,
    //   1 = open sky: stars twinkle, thin clouds drift past the moon, now and then a shooting star.
    //   (RGB only: browsers drop the colour channels wherever a PNG's alpha is 0.)
    shared.fx = { value: null }; shared.fxReady = { value: 0 };
    var MOON = { ax: (1790 / 11328 - 0.5) * Math.PI * 2, ay: (0.5 - (1620 + 383 * 949 / 1312) / 4096) * Math.PI };   // the painted moon
    var skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { cube: shared.cube, ready: shared.ready, pulse: shared.pulse, pulseCol: shared.pulseCol, time: shared.time, fx: shared.fx, fxReady: shared.fxReady,
        moonDir: { value: new THREE.Vector3(Math.sin(MOON.ax) * Math.cos(MOON.ay), Math.sin(MOON.ay), -Math.cos(MOON.ax) * Math.cos(MOON.ay)) } },
      vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      fragmentShader: [
        'uniform samplerCube cube; uniform float ready; uniform float pulse; uniform vec3 pulseCol; uniform float time; varying vec3 vD;',
        'uniform sampler2D fx; uniform float fxReady; uniform vec3 moonDir;',
        'const float DEG = 0.01745329;',
        'vec3 angDir(float ax, float ay){ return vec3(sin(ax) * cos(ay), sin(ay), -cos(ax) * cos(ay)); }',
        // direction -> fx band coords (band = equirect rows 1620..2569 of 4096, same mapping as pano-to-cube.py)
        'vec2 fxUv(vec3 d){ float u = 0.5 + atan(d.x, -d.z) / 6.2831853; float y = (0.5 - asin(clamp(d.y, -1.0, 1.0)) / 3.14159265) * 4096.0; return vec2(u, 1.0 - (y - 1620.0) / 949.0); }',
        'float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }',
        'float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);',
        '  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y); }',
        // 2D simplex noise (Stefan Gustavson / Ashima Arts, MIT): smooth, no grid look. Returns -1..1.
        'vec3 perm3(vec3 x){ return mod(((x * 34.0) + 1.0) * x, 289.0); }',
        'float snoise(vec2 v){ const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);',
        '  vec2 i = floor(v + dot(v, C.yy)); vec2 x0 = v - i + dot(i, C.xx);',
        '  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);',
        '  vec4 x12 = x0.xyxy + C.xxzz; x12.xy -= i1; i = mod(i, 289.0);',
        '  vec3 p = perm3(perm3(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));',
        '  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0); m = m * m; m = m * m;',
        '  vec3 x = 2.0 * fract(p * C.www) - 1.0; vec3 h = abs(x) - 0.5; vec3 ox = floor(x + 0.5); vec3 a0 = x - ox;',
        '  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);',
        '  vec3 g; g.x = a0.x * x0.x + h.x * x0.y; g.yz = a0.yz * x12.xz + h.yz * x12.yw; return 130.0 * dot(m, g); }',
        // Every lookup inside the branches below uses gradients taken once up here: where neighbouring pixels take
        // different branches (the foot of a fall, the edge of a pool) implicit derivatives are garbage and the
        // texture drops to a random mip level, which drew dark dotted seams.
        'vec3 gX, gY;',
        'vec3 tex(float ax, float ay){ return textureGrad(cube, angDir(ax, ay), gX, gY).rgb; }',
        'vec3 blurTex(vec3 d, float k){ return textureGrad(cube, d, gX * k, gY * k).rgb; }',
        'void main(){ vec3 d = normalize(vD); gX = dFdx(d); gY = dFdy(d); vec3 c = ready > 0.5 ? textureCube(cube, d).rgb : vec3(0.01, 0.03, 0.07);',
        '  vec2 q = fxUv(d);',
        '  vec3 m3 = q.y > 1.0 ? vec3(0.0, 1.0, 0.0) : (q.y < 0.0 || fxReady < 0.5 ? vec3(0.0) : texture2D(fx, q).rgb);',
        '  vec4 m = vec4(m3, smoothstep(0.72, 0.95, m3.g) * step(m3.r, 0.02));',   // a = open sky
        '  float ax = atan(d.x, -d.z), ay = asin(clamp(d.y, -1.0, 1.0));',
        '  if (m.r > 0.02 && ready > 0.5) {',
        '    if (m.g > 0.97) {',   // still lake: soft horizontal ripples bend the reflection; the moon's glitter sparkles
        '      float w = sin(ay / DEG * 22.0 + time * 1.7 + sin(ax / DEG * 1.3 + time * 0.6) * 2.0);',
        '      vec3 cr = tex(ax + w * 0.06 * DEG, ay);',
        '      float L = dot(cr, vec3(0.33));',
        '      float sp = step(0.93, h21(floor(vec2(ax / DEG * 40.0, ay / DEG * 90.0)) + floor(time * 7.0)));',
        '      c = mix(c, cr * (1.0 + sp * smoothstep(0.25, 0.6, L) * 1.6), m.r);',
        '    } else if (m.g > 0.49) {',   // waterfall: the painted fall slides down (two cross-faded copies) under falling streaks
        '      float fast = 1.0; float a = (m.g - 0.5) / 0.48 * 6.2831853;',
        '      vec2 f = vec2(cos(a), sin(a)); vec2 pp = vec2(-f.y, f.x);',
        '      float len = mix(0.5, 1.2, fast) * DEG, rate = mix(0.55, 1.1, fast);',
        '      float p0 = fract(time * rate), p1 = fract(p0 + 0.5), w0 = 1.0 - abs(2.0 * p0 - 1.0);',
        '      vec3 s0 = tex(ax - f.x * len * (p0 - 0.5), ay - f.y * len * (p0 - 0.5));',
        '      vec3 s1 = tex(ax - f.x * len * (p1 - 0.5), ay - f.y * len * (p1 - 0.5));',
        '      vec2 P = vec2(ax, ay) / DEG; float al = dot(P, f), ac = dot(P, pp);',
        '      float n = vnoise(vec2(ac * mix(3.0, 9.0, fast), al * mix(2.5, 0.9, fast) - time * mix(2.2, 7.0, fast)));',
        '      n = n * 0.6 + vnoise(vec2(ac * 14.0, al * 4.0 - time * mix(4.0, 11.0, fast))) * 0.4;',
        '      vec3 cw = (s0 * w0 + s1 * (1.0 - w0)) * (1.0 + (n - 0.5) * mix(0.55, 0.8, fast));',
        '      c = mix(c, cw, m.r);',
        '    } else {',            // river, rapids, pools: the picture stays put; only its white water glints, the glints drift downstream
        '      float a = m.g / 0.48 * 6.2831853; vec2 f = vec2(cos(a), sin(a));',
        '      vec2 P = vec2(ax, ay) / DEG; float al = dot(P, f), ac = dot(P, vec2(-f.y, f.x));',
        '      float n = snoise(vec2(ac * 7.0, al * 3.0 - time * 1.6)) * 0.6 + snoise(vec2(ac * 16.0, al * 7.0 - time * 2.8)) * 0.4;',
        // a slight shimmer of the painted water itself (a texel or two, carried downstream by the noise), so it flows
        '      float n2 = snoise(vec2(ac * 11.0, al * 5.0 - time * 2.4));',
        '      vec3 cs = tex(ax + (f.x * n + f.y * n2) * 0.06 * DEG, ay + (f.y * n - f.x * n2) * 0.06 * DEG);',
        '      float foam = smoothstep(0.1, 0.4, dot(cs, vec3(0.33)));',
        '      c = mix(c, cs * (1.0 + foam * n * 0.55), m.r);',
        '    }',
        '  }',
        '  if (m.b > 0.02 && ready > 0.5) {',   // mist: spray billows up from the falls, fog banks drift slowly sideways
        '    float fog = step(0.25, m.g) * step(m.g, 0.75) * step(m.r, 0.02);',
        '    float axd = ax / DEG, ayd = ay / DEG;',
        '    vec2 p = mix(vec2(axd * 0.9, ayd * 0.9 - time * 0.45), vec2(axd * 0.35 - time * 0.12, ayd * 1.1), fog);',
        '    float n = snoise(p) * 0.65 + snoise(p * 2.1 + vec2(5.2, -time * mix(0.3, 0.05, fog))) * 0.35;',
        '    vec3 mistCol = blurTex(d, 16.0) * 1.15 + vec3(0.03, 0.04, 0.055);',
        '    c = mix(c, mistCol, clamp(m.b * (0.5 + 0.5 * n) * 0.4, 0.0, 1.0));',
        '  }',
        '  if (m.a > 0.02 && ready > 0.5) {',
        // stars: what stands out from the blurred sky twinkles, each at its own pace
        '    float md = acos(clamp(dot(d, moonDir), -1.0, 1.0));',
        '    vec3 hp = c - blurTex(d, 5.66);',
        '    float st = smoothstep(0.03, 0.12, dot(hp, vec3(0.33))) * smoothstep(3.0 * DEG, 5.0 * DEG, md);',   // not the moon's own detail
        '    float hs = h21(floor(vec2(ax / DEG * 22.0, ay / DEG * 22.0)));',
        '    c += hp * st * m.a * (sin(time * (1.5 + hs * 4.0) + hs * 40.0) * 0.55 - 0.1);',
        // thin clouds drifting past the moon, lit silver when they cross it
        '    float axd = ax / DEG, ayd = ay / DEG;',
        '    float cl = 0.0;',
        '    if (d.y > 0.0 && d.y < 0.7) {',
        '      vec2 cp = d.xz / (d.y + 0.08) * 0.55 + vec2(time * 0.018, time * 0.006);',
        '      cp += vec2(snoise(cp * 0.45 + 11.0), snoise(cp * 0.45 - 4.0)) * 0.12;',   // warp: wispy, uneven edges
        '      vec2 cq = vec2(cp.x * 0.75, cp.y * 1.25);',                               // stretched into long thin wisps
        '      float v = snoise(cq) * 0.55 + snoise(cq * 2.03 + 1.7) * 0.28 + snoise(cq * 4.1 - 3.1) * 0.12 + snoise(cq * 8.3 + 7.7) * 0.05;',
        '      cl = smoothstep(0.15, 0.7, v) * smoothstep(0.7, 0.3, d.y) * smoothstep(0.0, 0.06, d.y);',
        '    }',
        '    float lit = exp(-md / (5.0 * DEG)) * 1.6 + exp(-md / (25.0 * DEG)) * 0.25;',
        '    vec3 cloudCol = vec3(0.035, 0.05, 0.08) + vec3(0.55, 0.62, 0.75) * lit;',
        '    c = mix(c, cloudCol, cl * 0.45 * m.a);',
        // a shooting star every few seconds, somewhere in the upper sky
        '    float P = 6.5, k = floor(time / P), ph = time - k * P;',
        '    if (ph < 0.9) {',
        '      float h1 = h21(vec2(k, 1.3)), h2 = h21(vec2(k, 7.1)), h3 = h21(vec2(k, 3.7));',
        '      vec2 s0 = vec2(h1 * 360.0 - 180.0, 22.0 + h2 * 30.0);',
        '      float da = (-0.25 - h3 * 0.5) * 3.14159; vec2 sd = vec2(cos(da) * (h3 > 0.5 ? 1.0 : -1.0), sin(da));',
        '      vec2 hd = s0 + sd * ph * 22.0;',
        '      vec2 rel = vec2(mod(axd - hd.x + 180.0, 360.0) - 180.0, ayd - hd.y); rel.x *= cos(ay);',
        '      float al = -dot(rel, sd), ac = abs(dot(rel, vec2(-sd.y, sd.x)));',
        '      float tail = smoothstep(7.0, 0.0, al) * step(-0.15, al);',
        '      float fade = smoothstep(0.0, 0.15, ph) * smoothstep(0.9, 0.55, ph);',
        '      c += vec3(0.75, 0.85, 1.0) * tail * fade * smoothstep(0.09, 0.0, ac) * m.a * 1.4;',
        '    }',
        '  }',
        '  c += pulseCol * pulse * 0.05 * smoothstep(0.3, -0.2, d.y);',
        '  gl_FragColor = vec4(c, 1.0);',
        '  #include <colorspace_fragment>',   // the cube is decoded from sRGB on sampling: encode back, so it shows as painted
        '}'].join('\n')
    });
    var sky = new THREE.Mesh(new THREE.SphereGeometry(500, 64, 32), skyMat);
    sky.frustumCulled = false; sky.renderOrder = -5; grp.add(sky);
    // Turn the valley so the moon over its lake sits just right of the board (which covers about 26 degrees each way) for the player at the blue seat
    // (looking down -z): straight ahead the board and the opponent would hide it. The shader works in the sphere's
    // own space, so the masks and the moon direction turn with it.
    var LAKE_AX = (1780 / 11328 - 0.5) * Math.PI * 2, VIEW_AX = THREE.MathUtils.degToRad(38);
    sky.rotation.y = LAKE_AX - VIEW_AX;
    new THREE.CubeTextureLoader().setPath('assets/mountains/').load(['px', 'nx', 'py', 'ny', 'pz', 'nz'].map(function (f) { return f + '.jpg?v=1'; }), function (cube) {
      cube.generateMipmaps = true; cube.minFilter = THREE.LinearMipmapLinearFilter;
      shared.cube.value = cube; shared.ready.value = 1;
    });
    new THREE.TextureLoader().load('assets/mountains/fx.png?v=3', function (tx) {
      tx.wrapS = THREE.RepeatWrapping; tx.wrapT = THREE.ClampToEdgeWrapping;
      tx.generateMipmaps = false; tx.minFilter = THREE.LinearFilter; tx.magFilter = THREE.LinearFilter;
      tx.colorSpace = THREE.NoColorSpace;
      shared.fx.value = tx; shared.fxReady.value = 1;
    });

    // --- Platform: soft moonlit rim + gradient glow, taking the board border's colour ---------
    var rimCol = new THREE.Color(0x9fc4ff), rimTarget = rimCol.clone(), rimSrgb = new THREE.Color();
    var rim = new THREE.Mesh(new THREE.RingGeometry(7.18, 7.3, 160),
      new THREE.MeshBasicMaterial({ color: 0x9fc4ff, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, fog: false }));
    rim.rotation.x = -Math.PI / 2; rim.position.y = 0.02; grp.add(rim);
    var glow = new THREE.Mesh(new THREE.RingGeometry(7.3, 9.5, 160, 1), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
      vertexShader: 'varying vec2 vP; void main(){ vP = position.xy; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      uniforms: { col: { value: new THREE.Color(0.6, 0.75, 1.0) } },
      fragmentShader: 'uniform vec3 col; varying vec2 vP; void main(){ float a = exp(-(length(vP) - 7.3) * 1.8); gl_FragColor = vec4(col * a * 0.3, 1.0); }'
    }));
    glow.rotation.x = -Math.PI / 2; glow.position.y = 0.015; grp.add(glow);

    // --- Animation -------------------------------------------------------------------
    var pulse = 0, pulseAt = -9, pulseCol = new THREE.Color(1, 1, 1), lastT = 0;
    function update(t) {
      var dt = Math.max(0, Math.min(0.1, t - lastT)); lastT = t;
      shared.time.value = t - t0;
      shared.pulse.value = pulse * Math.exp(-(t - pulseAt) * 1.6); shared.pulseCol.value.copy(pulseCol);
      rimCol.lerp(rimTarget, 1 - Math.exp(-dt * 6)); rim.material.color.copy(rimCol);
      glow.material.uniforms.col.value.copy(rimSrgb.copy(rimCol).convertLinearToSRGB());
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
    };
    grp.userData.onWin = function (color) { pulse = 1.6; pulseAt = performance.now() / 1000; pulseCol.set(color); };
    return grp;
  }

  global.DotEnvironments = global.DotEnvironments || {};
  global.DotEnvironments.buildMountains = buildMountains;
})(window);
