/* Deep-sea environment (?env=deepsea): the board floats in open water 20 m down over a California kelp reef.
 * Far:  a 360 degree panorama (assets/deepsea/*.jpg): six photoreal Gemini images outpainted round the circle as one
 *       underwater photograph and stitched, with the eye level at 0 deg (_environments/deepsea/v3-photo/: loop.py,
 *       equi_d3.py, then pano-to-cube.py 2048). Everything in it is 30 m or more away.
 * Live: in the backdrop shader (driven by assets/deepsea/fx.png): kelp sways, sun caustics play over the sand, light
 *       shafts drift, and the surface overhead moves (wave shimmer and Snell's window, projected on the surface plane).
 *       As real 3D sprites (one instanced draw each): marine snow in three depth layers, a bubble seep from a rock crevice,
 *       anthias over the sea fans, fish shoals weaving through the kelp and along the rocks, and a bloom of moon jellyfish.
 * Draw calls: backdrop 1, life 5, platform 2.
 */
(function (global) {
  'use strict';

  function buildDeepSea(root, sceneEl) {
    var grp = new THREE.Group(); grp.name = 'env-deepsea'; root.add(grp);
    // Same as the city and the mountains: dim the plain arena's coloured lamps while this backdrop is shown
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

    var shared = { cube: { value: null }, ready: { value: 0 }, time: { value: 0 }, pulse: { value: 0 }, pulseCol: { value: new THREE.Color(1, 1, 1) },
      fx: { value: null }, fxReady: { value: 0 } };
    var t0 = performance.now() / 1000;

    // --- Backdrop -------------------------------------------------------------
    // One effects texture (assets/deepsea/fx.png, the panorama's band, 4096x512, made by _environments/deepsea/v3-photo/fxbuild_d3.py):
    //   R = bubble streams (rise)
    //   G = sunlit sand (sun caustics play over it)
    //   B = 0.02..0.49 drifters: moon jellyfish, the fish school (bob, drift); 0.51..1 kelp (sway, 0 at the holdfasts, 1 at the tips)
    //   (RGB only: browsers drop the colour channels wherever a PNG's alpha is 0.)
    // The band is equirect rows 1620..2569 of 4096 (equi_d3.py); open water, surface and the dark below are outside it.
    var skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, fog: false,
      uniforms: { cube: shared.cube, ready: shared.ready, pulse: shared.pulse, pulseCol: shared.pulseCol, time: shared.time, fx: shared.fx, fxReady: shared.fxReady },
      vertexShader: 'varying vec3 vD; void main(){ vD = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      fragmentShader: [
        'uniform samplerCube cube; uniform float ready; uniform float pulse; uniform vec3 pulseCol; uniform float time; varying vec3 vD;',
        'uniform sampler2D fx; uniform float fxReady;',
        'const float DEG = 0.01745329;',
        'vec3 angDir(float ax, float ay){ return vec3(sin(ax) * cos(ay), sin(ay), -cos(ax) * cos(ay)); }',
        'vec2 fxUv(vec3 d){ float u = 0.5 + atan(d.x, -d.z) / 6.2831853; float y = (0.5 - asin(clamp(d.y, -1.0, 1.0)) / 3.14159265) * 4096.0; return vec2(u, 1.0 - (y - 1620.0) / 949.0); }',
        'float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }',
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
        // Lookups inside branches use gradients taken once at the top: where neighbouring pixels take different
        // branches, implicit derivatives are garbage and the texture drops to a random mip level (dark seams).
        'vec3 gX, gY;',
        'vec3 tex(float ax, float ay){ return textureGrad(cube, angDir(ax, ay), gX, gY).rgb; }',
        'void main(){ vec3 d = normalize(vD); gX = dFdx(d); gY = dFdy(d); vec3 c = ready > 0.5 ? textureCube(cube, d).rgb : vec3(0.005, 0.015, 0.03);',
        '  vec2 q = fxUv(d);',
        '  vec3 m = (q.y > 1.0 || q.y < 0.0 || fxReady < 0.5) ? vec3(0.0) : texture2D(fx, q).rgb;',
        '  float ax = atan(d.x, -d.z), ay = asin(clamp(d.y, -1.0, 1.0)); float axd = ax / DEG, ayd = ay / DEG;',
        '  if (ready > 0.5) {',
        '    float kind = m.b;',
        '    if (kind > 0.5) {',   // kelp: tips sway in a slow swell, holdfasts stay put
        '      float kw = clamp((kind - 0.51) / 0.49, 0.0, 1.0);',
        '      float sw = sin(time * 0.55 + axd * 0.9 + ayd * 0.25) * 0.7 + sin(time * 0.23 + axd * 0.35) * 0.3;',
        '      c = mix(c, tex(ax - sw * kw * 0.28 * DEG, ay), smoothstep(0.0, 0.08, kw));',
        '    }',
        '    if (m.g > 0.02 && d.y < -0.005) {',   // sun caustics: a bright moving net on the sand, on the seabed plane so it foreshortens
        '      vec2 gp = d.xz / -d.y * 0.22;',
        '      float n1 = 1.0 - abs(snoise(gp * 3.1 + vec2(time * 0.21, time * 0.13)));',
        '      float n2 = 1.0 - abs(snoise(gp * 4.3 - vec2(time * 0.17, -time * 0.19)));',
        '      float ca = pow(n1, 7.0) + pow(n2, 7.0);',
        '      c *= 1.0 + m.g * (ca * 0.75 - 0.08);',
        '    }',
        // the surface overhead, seen from 20 m down, on its own plane: wave crests catch the light and drift; straight
        // up Snell's window (the sky squeezed into a 97 degree cone) shines, its rim wobbling with the waves
        '    if (d.y > 0.26) {',
        '      vec2 su = d.xz / d.y;',
        '      vec2 wv = su * 2.2 + vec2(snoise(su * 0.7 + time * 0.04), snoise(su * 0.7 - time * 0.05 + 7.0)) * 0.6;',
        '      float w1 = 1.0 - abs(snoise(wv + vec2(time * 0.18, time * 0.11)));',
        '      float w2 = 1.0 - abs(snoise(wv * 1.9 - vec2(time * 0.15, -time * 0.21)));',
        '      float crest = pow(w1, 2.5) * 0.6 + pow(w2, 3.0) * 0.4;',   // soft: from 20 m down the waves are a hazy shimmer
        '      float rr = snoise(su * 1.3 + vec2(time * 0.06, -time * 0.04));',
        '      float win = smoothstep(0.56, 0.80, d.y + rr * 0.03);',   // rim near 41 deg elevation, softened by the haze
        '      float fin = smoothstep(0.30, 0.50, d.y);',
        '      c = mix(c, vec3(0.36, 0.55, 0.59) * (0.94 + 0.12 * rr), win * 0.85);',
        '      c *= 1.0 + fin * (crest * 0.22 - 0.07);',
        '    }',
        // light shafts: soft slanting bands from the surface that drift and fade. The noise runs round a circle
        // (cos/sin of the azimuth), so there is no seam where the azimuth wraps from +180 to -180 degrees.
        '    float sa = ax + ayd * 0.35 * DEG;',
        '    vec2 cs = vec2(cos(sa), sin(sa));',
        '    float sh = snoise(cs * 2.6 + vec2(time * 0.03, 0.0)) * 0.7 + snoise(cs * 6.3 + vec2(3.0, time * 0.05)) * 0.3;',
        '    float shaft = smoothstep(0.2, 0.9, sh) * smoothstep(-4.0, 14.0, ayd) * smoothstep(48.0, 26.0, ayd);',
        '    c += vec3(0.035, 0.075, 0.09) * shaft;',
        // marine snow, farthest layer: fine faint specks in the haze (the nearer layers are real 3D particles, below)
        '    if (abs(ayd) < 45.0) {',
        '      vec2 g = vec2(axd * 2.2, ayd * 2.2 + time * 0.10);',
        '      vec2 cell = floor(g), f = fract(g) - 0.5; float hh = h21(cell + 5.0);',
        '      f += vec2(sin(time * 0.4 + hh * 30.0), cos(time * 0.3 + hh * 20.0)) * 0.15;',
        '      float sn = step(0.80, hh) * smoothstep(0.13, 0.03, length(f)) * smoothstep(45.0, 25.0, abs(ayd));',
        '      c += vec3(0.035, 0.05, 0.055) * sn;',
        '    }',
        '  }',
        '  c += pulseCol * pulse * 0.05 * smoothstep(0.3, -0.2, d.y);',
        '  gl_FragColor = vec4(c, 1.0);',
        '  #include <colorspace_fragment>',   // the cube is decoded from sRGB on sampling: encode back, so it shows as painted
        '}'].join('\n')
    });
    var sky = new THREE.Mesh(new THREE.SphereGeometry(500, 64, 32), skyMat);
    sky.frustumCulled = false; sky.renderOrder = -5; grp.add(sky);
    // Turn the reef so the quiet sand flat sits behind the board (which covers about 26 degrees each way for the player at
    // the blue seat, looking down -z): the moon jellyfish just left of it and the kelp forest further left, the bubble
    // seeps just right and the fish school over the sea fans further right. The shader works in the sphere's own space, so the masks turn with it.
    sky.rotation.y = (6800 / 11328 - 0.5) * Math.PI * 2;
    new THREE.CubeTextureLoader().setPath('assets/deepsea/').load(['px', 'nx', 'py', 'ny', 'pz', 'nz'].map(function (f) { return f + '.jpg?v=7'; }), function (cube) {
      cube.generateMipmaps = true; cube.minFilter = THREE.LinearMipmapLinearFilter;
      shared.cube.value = cube; shared.ready.value = 1;
    });
    new THREE.TextureLoader().load('assets/deepsea/fx.png?v=6', function (tx) {
      tx.wrapS = THREE.RepeatWrapping; tx.wrapT = THREE.ClampToEdgeWrapping;
      tx.generateMipmaps = false; tx.minFilter = THREE.LinearFilter; tx.magFilter = THREE.LinearFilter;
      tx.colorSpace = THREE.NoColorSpace;
      shared.fx.value = tx; shared.fxReady.value = 1;
    });

    // --- Life in the water: real 3D sprites ----------------------------------------------------------------
    // The photographed jellyfish, fish school and bubble streams were painted out of the panorama (inpaint.py): here
    // they live as camera-facing quads in one instanced draw each, 20-32 m away among the scenery. Marine snow fills three depth layers (4-10, 10-22, 22-45 m), so it
    // has real stereo depth in the headset. The group turns with the panorama; its origin is at eye height.
    var life = new THREE.Group(); life.name = 'deepsea-life'; life.rotation.y = sky.rotation.y; life.position.y = 1.6; grp.add(life);
    function at(x, row, dist) {   // a point of the strip (loop.png x / row) at a horizontal distance, in the group's space
      var th = (x / 11328 - 0.5) * Math.PI * 2, el = (2048 - (1620 + row * 949 / 1312)) / 4096 * Math.PI;
      return new THREE.Vector3(Math.sin(th) * dist, Math.tan(el) * dist, -Math.cos(th) * dist);
    }
    var rnd = (function () { var x = 1234567; return function () { x = (x * 16807) % 2147483647; return x / 2147483647; }; })();
    // Every sprite can be set behind the photographed scenery: fx.png's red channel marks where rock, reef, the arch,
    // the pinnacles, the cliff and the kelp stalks stand in front of the water (_environments/deepsea/v3-photo/
    // solidbuild.py, traced by hand). A sprite with "behind" > 0 is hidden per pixel there, looked up along the real
    // view ray from the eye (and following the kelp's sway), so fish slip behind stalks, rocks and pillars and show
    // through the arch, the swim-through and the gaps, the way the city's cars pass behind its towers.
    var VS_HEAD = [
      'uniform float time; uniform samplerCube cube; attribute vec4 a; attribute vec4 b; attribute vec4 lp;',
      'varying vec2 vUv; varying float vF; varying vec3 vBg; varying vec4 vB; varying float vK; varying vec3 vDir; varying float vBh;',
      // the water colour behind a sprite, for haze (the cube is decoded to linear on sampling: back to sRGB)
      'vec3 bgAt(vec3 c){ return pow(textureLod(cube, normalize(c), 4.0).rgb, vec3(0.4545)); }',
      // call with the final view-space corner: the panorama direction behind it, and how far behind the scenery it is
      'void occl(vec4 mvCorner, float behind){ vec3 wp = (inverse(modelViewMatrix) * mvCorner).xyz;',
      '  vDir = wp - (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz; vBh = behind; }',
      // like the city's cars: put the sprite out on the backdrop. Its corner is scaled away from the eye position (this
      // group's origin, where at() measures the strip's directions from) so that it keeps its angle and size, but it now
      // lies 450 m out, just inside the r 500 backdrop: moving the head no longer shifts it against the painted rocks
      // (no parallax). The panorama's centre is 1.6 m lower, under 0.2 deg of difference at that range.
      'void place(vec4 mvCorner, vec3 anchor, float behind){ vec3 o = vec3(0.0);',
      '  vec3 p = (inverse(modelViewMatrix) * mvCorner).xyz; p = o + (p - o) * (450.0 / length(anchor - o));',
      '  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0); vDir = p - o; vBh = behind; }'
    ].join('\n');
    var FS_HEAD = [
      'uniform float time; uniform sampler2D fx; uniform samplerCube cube;',
      'varying vec2 vUv; varying float vF; varying vec3 vBg; varying vec4 vB; varying float vK; varying vec3 vDir; varying float vBh;',
      // the backdrop right behind this pixel of a sprite (sRGB), to light and haze it like its surroundings
      'vec3 bgPix(float lod){ return pow(textureLod(cube, normalize(vDir), lod).rgb, vec3(0.4545)); }',
      // 1 where this pixel of a sprite is hidden by the scenery in front of it, 0 where it shows
      'float hidden(){',
      '  if (vBh < 0.001) return 0.0;',
      '  vec3 d = normalize(vDir); float az = atan(d.x, -d.z), el = asin(clamp(d.y, -1.0, 1.0));',
      '  float u = 0.5 + az / 6.2831853, v = 1.0 - ((0.5 - el / 3.14159265) * 4096.0 - 1620.0) / 949.0;',
      '  if (v < 0.0 || v > 1.0) return 0.0;',
      '  vec3 m = texture2D(fx, vec2(u, v)).rgb;',
      '  if (m.b > 0.5) {',   // the kelp sways in the backdrop: look up the mask where the swaying stalk is now
      '    float kw = clamp((m.b - 0.51) / 0.49, 0.0, 1.0), axd = az / 0.01745329, ayd = el / 0.01745329;',
      '    float sw = sin(time * 0.55 + axd * 0.9 + ayd * 0.25) * 0.7 + sin(time * 0.23 + axd * 0.35) * 0.3;',
      '    m = texture2D(fx, vec2(u - sw * kw * 0.28 / 360.0, v)).rgb;',
      '  }',
      '  return vBh * smoothstep(0.35, 0.65, m.r);',
      '}'
    ].join('\n');
    function sprites(n, fill, vsBody, fsBody, uniforms, additive) {
      var g = new THREE.InstancedBufferGeometry(), q = new THREE.PlaneGeometry(1, 1);
      g.index = q.index; g.setAttribute('position', q.getAttribute('position')); g.setAttribute('uv', q.getAttribute('uv'));
      var A = new Float32Array(n * 4), B = new Float32Array(n * 4), C = new Float32Array(n * 4);
      for (var i = 0; i < n; i++) fill(i, A, B, C);
      g.setAttribute('a', new THREE.InstancedBufferAttribute(A, 4)); g.setAttribute('b', new THREE.InstancedBufferAttribute(B, 4)); g.setAttribute('lp', new THREE.InstancedBufferAttribute(C, 4));
      g.instanceCount = n;
      var u = { time: shared.time, cube: shared.cube, fx: shared.fx };
      var decl = '';
      for (var k in uniforms) { u[k] = uniforms[k]; decl += 'uniform ' + (uniforms[k].value.isVector3 ? 'vec3 ' : 'float ') + k + ';\n'; }
      var m = new THREE.ShaderMaterial({
        uniforms: u, transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide,   // a mirrored fish flips its winding: never cull
        blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
        vertexShader: VS_HEAD + '\n' + decl + 'void main(){ vUv = uv; vK = 0.0; vBh = 0.0; vDir = vec3(0.0, 0.0, -1.0);\n' + vsBody + '\n}',
        fragmentShader: FS_HEAD + '\n' + decl + 'void main(){\n' + fsBody + '\n}'
      });
      var mesh = new THREE.Mesh(g, m); mesh.frustumCulled = false; mesh.renderOrder = -4; life.add(mesh); return mesh;
    }

    // Marine snow in three depth layers: near flecks are bigger, softer (out of focus) and dimmer; far ones fine and hazy
    sprites(1100, function (i, A, B) {
      A.set([rnd(), rnd(), rnd(), rnd()], i * 4); B.set([rnd(), rnd(), rnd(), rnd()], i * 4);
    }, [
      'float lay = a.w < 0.22 ? 0.0 : (a.w < 0.55 ? 1.0 : 2.0);',
      'float r = lay < 0.5 ? mix(4.0, 10.0, a.y) : (lay < 1.5 ? mix(10.0, 22.0, a.y) : mix(22.0, 45.0, a.y));',
      'float th = a.x * 6.2831853;',
      'float hy = mod(a.z * 24.0 - time * mix(0.04, 0.11, b.y), 24.0) - 9.0;',   // sinking, eye level at 0
      'vec3 c = vec3(sin(th) * r + sin(time * 0.31 + b.z * 20.0) * 0.18, hy, -cos(th) * r + cos(time * 0.27 + b.w * 20.0) * 0.18);',
      'float size = (lay < 0.5 ? 0.045 : (lay < 1.5 ? 0.06 : 0.11)) * mix(0.6, 1.4, b.x);',
      'vF = smoothstep(-9.0, -7.0, hy) * smoothstep(15.0, 12.0, hy) * (lay < 0.5 ? 0.42 : (lay < 1.5 ? 0.6 : 0.45)) * mix(0.6, 1.0, b.w);',
      'vK = lay < 0.5 ? 1.0 : 0.0;',
      'vec4 mv = modelViewMatrix * vec4(c, 1.0); mv.xy += position.xy * size; gl_Position = projectionMatrix * mv;',
      'if (lay > 1.5) occl(mv, 1.0);'   // the far layer is out among the rocks: hidden where they stand
    ].join('\n'), [
      'float d = length(vUv - 0.5) * 2.0;',
      'float al = vK > 0.5 ? exp(-d * d * 2.5) * (1.0 - smoothstep(0.75, 1.0, d)) : smoothstep(1.0, 0.25, d);',
      'gl_FragColor = vec4(vec3(0.62, 0.72, 0.72) * al * vF * (1.0 - hidden()), 1.0);'
    ].join('\n'), {}, true);

    function atEl(x, elDeg, dist) {   // a direction of the strip (loop.png x) at an elevation in degrees, at a horizontal distance
      var th = (x / 11328 - 0.5) * Math.PI * 2;
      return new THREE.Vector3(Math.sin(th) * dist, Math.tan(elDeg * Math.PI / 180) * dist, -Math.cos(th) * dist);
    }

    // Bubble seeps on the rock pair right of the board: the vents are behind the rocks (in the crevice between them and
    // behind the left rock's crest), so each stream appears from behind the rock edge and rises clear of it. Small at
    // first, they rise faster, spread, wobble and grow, and fade towards the surface.
    var bub0 = at(7745, 540, 26), bub1 = at(7772, 560, 26), bub2 = at(7360, 450, 28), topY = 16.0;
    sprites(300, function (i, A, B) {
      A.set([i % 5 === 4 ? 1 : (i % 5 === 3 ? 2 : 0), rnd(), rnd() * 2 - 1, rnd() * 2 - 1], i * 4); B.set([rnd(), rnd(), rnd(), rnd()], i * 4);
    }, [
      'vec3 base = a.x < 0.5 ? base0 : (a.x < 1.5 ? base1 : base2); float H = topY - base.y;',
      'float t = fract(time * mix(0.055, 0.085, b.x) + a.y);',
      'float y = H * t * (0.45 + 0.55 * t);',
      'float spread = 0.03 + t * t * 1.4;',
      'vec3 c = base + vec3(a.z * spread + sin(time * 2.6 + b.y * 30.0) * 0.07 * (0.2 + t), y, a.w * spread + cos(time * 2.2 + b.z * 30.0) * 0.07 * (0.2 + t));',
      'float size = mix(0.05, 0.14, b.w * b.w) * (0.55 + 1.1 * t) * (a.x < 0.5 ? 1.0 : 0.75);',
      'vF = smoothstep(0.0, 0.02, t) * (1.0 - smoothstep(0.75, 1.0, t)) * (a.x < 0.5 ? 1.0 : 0.7);',
      'vec4 mv = modelViewMatrix * vec4(c, 1.0); mv.xy += position.xy * size;',
      'place(mv, base, 1.0);'
    ].join('\n'), [
      'vec2 p = vUv - 0.5; float d = length(p) * 2.0;',
      'float ring = smoothstep(0.5, 0.88, d) * smoothstep(1.0, 0.9, d);',
      'float spec = smoothstep(0.35, 0.0, length(p - vec2(-0.16, 0.18)) * 2.0);',
      'float al = (ring * 0.8 + (1.0 - d) * 0.15 + spec * 0.7) * step(d, 1.0) * vF * (1.0 - hidden());',
      'gl_FragColor = vec4(vec3(0.72, 0.86, 0.9) * al * 0.55, 1.0);'
    ].join('\n'), { base0: { value: bub0 }, base1: { value: bub1 }, base2: { value: bub2 }, topY: { value: topY } }, true);

    // Reef fish: small orange anthias living in among the sea fans and rock heads, not above them. Each cloud is anchored
    // just under the reef's top edge (traced skyline + ~14 rows) and the fish drift forwards and back through the reef:
    // in front of it they show against the coral, behind it the coral hides them. They take their light and haze from
    // the backdrop pixel right behind them, and the ones behind the reef front are fainter, as they would be.
    var reefSpots = [[7250, 412, 26], [7500, 402, 26], [7900, 449, 26], [8100, 464, 26], [8650, 557, 27], [8800, 524, 27],
      [8950, 569, 27], [9230, 569, 27], [9420, 582, 28], [9560, 648, 28], [10850, 638, 30], [11050, 589, 30]];
    sprites(reefSpots.length * 20, function (i, A, B) {
      var s = reefSpots[i % reefSpots.length], p = at(s[0] + (rnd() - 0.5) * 70, s[1] + (rnd() - 0.5) * 16, s[2]);
      A.set([p.x, p.y, p.z, rnd()], i * 4); B.set([rnd(), rnd(), rnd(), rnd()], i * 4);
    }, [
      'vec3 T = normalize(vec3(-a.z, 0.0, a.x)), Rd = normalize(vec3(a.x, 0.0, a.z));',
      'vec3 P0, P1;',
      'for (int k = 0; k < 2; k++) {',
      '  float t = time + float(k) * 0.3;',
      '  vec3 o = T * sin(t * 0.4 * (0.6 + b.x) + b.y * 40.0) * 0.7 + Rd * cos(t * 0.3 * (0.6 + b.w) + b.x * 40.0) * 0.9',
      '         + vec3(0.0, sin(t * 0.33 + b.z * 40.0) * 0.16, 0.0);',
      '  o += (T * sin(t * 1.9 + a.w * 50.0) + Rd * cos(t * 1.6 + a.w * 60.0)) * 0.12;',
      '  if (k == 0) P0 = a.xyz + o; else P1 = a.xyz + o;',
      '}',
      'vec4 m0 = modelViewMatrix * vec4(P0, 1.0), m1 = modelViewMatrix * vec4(P1, 1.0);',
      'vec2 dv = m1.xy - m0.xy; float fore = clamp(length(dv) / max(length(m1.xyz - m0.xyz), 1e-4), 0.35, 1.0);',
      'vec2 ax = length(dv) > 1e-5 ? normalize(dv) : vec2(1.0, 0.0);',
      'vec2 up = vec2(-ax.y, ax.x) * (ax.x < 0.0 ? -1.0 : 1.0);',
      'float L = 0.2 * mix(0.8, 1.2, b.w);',
      'm0.xy += ax * position.x * L * fore + up * position.y * L * 0.36;',
      'vB = b;',
      'place(m0, a.xyz, smoothstep(-0.3, 0.3, dot(P0 - a.xyz, Rd)));'   // behind the reef front: the coral covers it
    ].join('\n'), [
      'vec2 u = vUv;',
      'float ex = (u.x - 0.58) / 0.42, ey = (u.y - 0.5) / 0.42; float body = 1.0 - smoothstep(0.6, 1.0, ex * ex + ey * ey);',
      'float tx = (0.2 - u.x) / 0.2;',
      'float tail = step(0.0, tx) * step(tx, 1.0) * (1.0 - smoothstep(0.0, 0.06, abs(u.y - 0.5) - 0.06 - tx * 0.3));',
      'float al = max(body, tail) * (1.0 - hidden());',
      'if (al < 0.02) discard;',
      'vec3 bg = bgPix(1.5); float lum = dot(bg, vec3(0.3, 0.5, 0.2));',
      'vec3 col = mix(vec3(0.95, 0.5, 0.36), vec3(0.98, 0.6, 0.62), vB.y) * (0.4 + 1.2 * lum);',   // lit like the water it is in
      'col = mix(col, bg, mix(0.35, 0.6, vBh));',
      'gl_FragColor = vec4(col, al * mix(0.9, 0.55, vBh));'
    ].join('\n'), {}, false);

    // Fish shoals living in the scenery. Each mills on a loop (lp = its half-widths across and in depth, period, spread)
    // that takes it in front of the scenery one way and behind it the other: through the kelp stalks, low along the
    // fan reef, behind the arch (showing through its opening), and round and round the cone-shaped pinnacle by the
    // cliff. Their colour is the backdrop pixel behind them, darkened on the back and lifted on the belly, so in the
    // bright sunlit haze of the kelp they are pale low-contrast shapes and in the deep blue darker ones; the far side of
    // a loop is softer and fainter, so the fish fade into the depth before the scenery covers them. Fish too small to
    // resolve keep a minimum on-screen size and fade by the same area, so none flicker at a distance.
    var shoals = [   // x, row, distance, half-width across, half-depth, seconds per loop, spread across
      [3760, 330, 24, 4.0, 2.5, 50, 3.2], [4260, 250, 26, 4.0, 2.5, 50, 3.2], [4820, 390, 23, 4.0, 2.5, 50, 3.2],   // the kelp forest
      [8930, 556, 27, 3.0, 1.8, 46, 2.4],                                                                           // low along the fan reef
      [10222, 705, 30, 4.0, 2.5, 50, 2.6],                                                                          // through the arch
      [565, 520, 32, 2.3, 2.3, 34, 1.2]];                                                                           // circling the cone pinnacle
    sprites(shoals.length * 55, function (i, A, B, C) {
      var s = shoals[i % shoals.length], p = at(s[0], s[1], s[2]);
      A.set([p.x, p.y, p.z, (i % shoals.length) * 1.7], i * 4); B.set([rnd(), rnd(), rnd(), rnd()], i * 4); C.set([s[3], s[4], s[5], s[6]], i * 4);
    }, [
      'vec3 T = normalize(vec3(-a.z, 0.0, a.x)), Rd = normalize(vec3(a.x, 0.0, a.z));',
      'vec3 P0, P1;',
      'for (int k = 0; k < 2; k++) {',
      '  float t = time + float(k) * 0.35;',
      '  float ph = t * 6.2831853 / lp.z + a.w;',
      '  vec3 sc = a.xyz + T * sin(ph) * lp.x + Rd * cos(ph) * lp.y + vec3(0.0, sin(ph * 2.0 + a.w) * 0.25, 0.0);',
      '  vec3 o = T * (b.x - 0.5) * lp.w + vec3(0.0, (b.y - 0.5) * 1.0, 0.0) + Rd * (b.z - 0.5) * lp.w * 0.5;',
      '  o += vec3(sin(t * 0.9 + b.w * 40.0), sin(t * 0.7 + b.x * 40.0) * 0.4, cos(t * 0.8 + b.y * 40.0)) * 0.3;',
      '  if (k == 0) P0 = sc + o; else P1 = sc + o;',
      '}',
      'vec4 m0 = modelViewMatrix * vec4(P0, 1.0), m1 = modelViewMatrix * vec4(P1, 1.0);',
      'vec2 dv = m1.xy - m0.xy; float fore = clamp(length(dv) / max(length(m1.xyz - m0.xyz), 1e-4), 0.35, 1.0);',
      'vec2 ax = length(dv) > 1e-4 ? normalize(dv) : vec2(1.0, 0.0);',
      'vec2 up = vec2(-ax.y, ax.x) * (ax.x < 0.0 ? -1.0 : 1.0);',
      'float L = 0.3 * mix(0.8, 1.2, b.w), Hh = 0.1 * mix(0.8, 1.2, b.w);',
      'float sz = max(1.0, 0.0028 / (Hh / max(-m0.z, 0.1)));',   // keep at least ~0.16 deg tall, fade by the same area
      'm0.xy += (ax * position.x * L * fore + up * position.y * Hh) * sz;',
      'vB = b;',
      'place(m0, a.xyz, smoothstep(-0.25, 0.25, dot(P0 - a.xyz, Rd) / lp.y));',   // the far half of the loop: behind the scenery, hazier
      'vF = 1.0 / (sz * sz);',
      'vK = 0.5 + 0.5 * sin(time * 0.8 + b.y * 30.0);'
    ].join('\n'), [
      'vec2 u = vUv;',
      'float soft = 0.25 + 0.2 * vBh;',   // softer outlines, more so deeper in
      'float wag = sin(time * 8.0 + vB.x * 30.0) * 0.07;',
      'float ex = (u.x - 0.6) / 0.4, ey = (u.y - 0.5) / 0.4;',
      'float body = 1.0 - smoothstep(1.0 - soft * 1.6, 1.0, ex * ex + ey * ey);',
      'float tx = (0.24 - u.x) / 0.22, ty = u.y - 0.5 - wag * (1.0 - u.x * 3.0);',
      'float tail = step(0.0, tx) * step(tx, 1.0) * (1.0 - smoothstep(0.0, soft * 0.3, abs(abs(ty) - tx * 0.32) - tx * 0.12));',
      'float al = max(body, tail) * vF * (1.0 - hidden());',
      'if (al < 0.01) discard;',
      'vec3 bg = bgPix(1.5); float lum = dot(bg, vec3(0.3, 0.5, 0.2));',
      'float shade = mix(1.3, 0.62, smoothstep(0.38, 0.7, u.y)) * (0.94 + 0.12 * vK);',   // silver belly, darker back
      'float con = mix(0.7, 0.32, vBh) * mix(1.0, 0.5, smoothstep(0.25, 0.6, lum));',     // deeper or in bright haze: less contrast
      'gl_FragColor = vec4(bg * (1.0 + (shade - 1.0) * con), al * mix(0.95, 0.6, vBh));'
    ].join('\n'), {}, false);

    // Moon jellyfish: a loose bloom drifting high in the sunlit water over the open blue (right of the reef), well away
    // from the reef and the platform. Bells contract every few seconds and push themselves up a little each beat.
    sprites(14, function (i, A, B) {
      var p = atEl(9850 + rnd() * 900, 9 + rnd() * 24, 20 + rnd() * 12);
      A.set([p.x, p.y, p.z, rnd()], i * 4); B.set([rnd(), rnd(), rnd(), rnd()], i * 4);
    }, [
      'float P = mix(2.6, 3.8, b.y);',
      'float cyc = time / P + a.w * 7.0, ph = fract(cyc);',
      'float k = smoothstep(0.0, 0.14, ph) * (1.0 - smoothstep(0.14, 0.5, ph));',   // quick contraction, slow relax
      'float rise = mod((floor(cyc) + smoothstep(0.05, 0.45, ph)) * 0.07, 3.0);',
      'vec3 c = a.xyz + vec3(sin(time * 0.05 + b.z * 6.28) * 0.8, rise, cos(time * 0.04 + b.w * 6.28) * 0.8);',
      'float D = mix(0.45, 0.65, b.x);',
      'vF = smoothstep(0.0, 0.4, rise) * smoothstep(3.0, 2.6, rise); vK = k; vB = b;',
      'vec4 mv = modelViewMatrix * vec4(c, 1.0); mv.xy += position.xy * vec2(D, D * 1.7); place(mv, a.xyz, 0.0);',
      'vBg = bgAt(c);'
    ].join('\n'), [
      'float w = 1.0 - 0.17 * vK, h = 1.0 + 0.13 * vK;',
      'float bx = (vUv.x - 0.5) / (0.46 * w), by = (vUv.y - 0.64) * 1.7 / (0.36 * h);',
      'float e = bx * bx + max(by, 0.0) * max(by, 0.0);',
      'float bell = smoothstep(1.0, 0.82, e) * smoothstep(-0.22, 0.02, by + 0.12 * (1.0 - bx * bx));',
      'float al = bell * (0.07 + 0.16 * smoothstep(0.35, 0.95, e) + 0.1 * smoothstep(0.2, 0.9, by));',
      'float gon = 0.0;',
      'for (int i = 0; i < 4; i++) { float gx = (float(i) - 1.5) * 0.24; vec2 g = vec2(bx - gx, (by - 0.3) * 1.3); gon += exp(-dot(g, g) / 0.03) * 0.7; }',
      'gon = min(gon, 1.0) * bell;',
      'al += gon * 0.22;',
      'float fr = (0.6 + 0.4 * sin(bx * 60.0 + time)) * smoothstep(-0.5, -0.12, by) * smoothstep(0.0, -0.1, by) * smoothstep(1.05, 0.8, abs(bx));',
      'al += fr * 0.05;',
      'float arms = 0.0;',
      'for (int i = 0; i < 4; i++) { float gx = (float(i) - 1.5) * 0.13;',
      '  float x = gx + 0.06 * sin(by * 3.5 + time * 1.1 + float(i) * 1.7) * (-by);',
      '  arms += smoothstep(0.08, 0.0, abs(bx - x)) * (0.65 + 0.35 * sin(by * 18.0 + float(i) * 2.0)); }',
      'al += min(arms, 1.0) * 0.1 * smoothstep(-1.9, -0.5, by) * smoothstep(0.0, -0.12, by);',
      'if (al < 0.006) discard;',
      'vec3 col = mix(vec3(0.8, 0.9, 0.94), vec3(0.86, 0.78, 0.92), gon * 0.7) * (0.9 + 0.25 * smoothstep(0.0, 1.0, by));',
      'col = mix(col, vBg, 0.3);',
      'gl_FragColor = vec4(col, clamp(al, 0.0, 0.6) * vF);'
    ].join('\n'), {}, false);

    // --- Platform: soft teal rim + gradient glow, taking the board border's colour ---------
    var rimCol = new THREE.Color(0x7fd8ff), rimTarget = rimCol.clone(), rimSrgb = new THREE.Color();
    var rim = new THREE.Mesh(new THREE.RingGeometry(7.18, 7.3, 160),
      new THREE.MeshBasicMaterial({ color: 0x7fd8ff, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, fog: false }));
    rim.rotation.x = -Math.PI / 2; rim.position.y = 0.02; grp.add(rim);
    var glow = new THREE.Mesh(new THREE.RingGeometry(7.3, 9.5, 160, 1), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
      vertexShader: 'varying vec2 vP; void main(){ vP = position.xy; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
      uniforms: { col: { value: new THREE.Color(0.5, 0.85, 1.0) } },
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
  global.DotEnvironments.buildDeepSea = buildDeepSea;
})(window);
