/*
 * hand-input.js — hands-only play (WebXR hand tracking) for DotminationVR and StacksVR.
 * Shared file: keep the copies in DotminationVR/ and StacksVR/ identical.
 *
 * A-Frame 1.7 binds its controller components to tracked hands but never updates their pose or
 * buttons (tracked-controls skips inputs that have `.hand`), so with hands only the #leftHand /
 * #rightHand entities freeze and no trigger ever fires. This system takes over for exactly
 * those inputs and leaves real controllers completely alone:
 *
 *   - drives #leftHand / #rightHand from the hand's grip pose (same frame tracked-controls uses);
 *   - points their raycaster along the hand's target ray (the system pointer ray);
 *   - pinch (the headset's own pinch = WebXR select; joint distance as fallback)
 *                                  → triggerdown / triggerup  (grab, place, menu click);
 *   - fist (middle, ring, pinky)   → gripdown / gripup         (StacksVR cup);
 *     while that grip pose is held (also pointing with index + thumb out) the hand's laser is
 *     hidden and stops hovering, since pinching isn't possible then;
 *   - a full fist in the air (index curled too, not grabbing the StacksVR cup) grabs the world:
 *     move that hand to pull yourself along; with both fists, also turn by rotating your
 *     hands around each other (replaces the thumbsticks). In StacksVR the controllers' grip
 *     button does the same when it isn't turning the cup (the thumbsticks still work);
 *   - DotminationVR (or ?handles=1): that fist only grabs on one of two grab handles beside you
 *     — it has to close inside a handle, and nothing moves until the hand has travelled a
 *     little — so resting or half-closed hands no longer slide you around (?handles=0: off);
 *   - a watch button on the back of the left wrist, tapped with the right index finger
 *                                  → xbuttondown on #leftHand (menu);
 *   - the menu opens as a panel in front of you (not on the wrist) and its buttons can be
 *     pressed with either index fingertip, as well as with laser + pinch;
 *   - shows the tracked hand mesh and hides your own avatar body (others still see it);
 *   - exposes real finger curls so the networked finger sync follows your fingers.
 *
 * Disable with ?hands=0 in the URL.
 */
(function (global) {
  'use strict';

  if (typeof AFRAME === 'undefined') return;

  var params = new URLSearchParams(global.location.search);
  var ENABLED = params.get('hands') !== '0';

  var SIDES = ['left', 'right'];
  var ENTITY = { left: 'leftHand', right: 'rightHand' };

  var FINGER_JOINTS = {
    thumb: ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'],
    index: ['index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate',
      'index-finger-phalanx-distal', 'index-finger-tip'],
    middle: ['middle-finger-metacarpal', 'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate',
      'middle-finger-phalanx-distal', 'middle-finger-tip'],
    ring: ['ring-finger-metacarpal', 'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate',
      'ring-finger-phalanx-distal', 'ring-finger-tip'],
    pinky: ['pinky-finger-metacarpal', 'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate',
      'pinky-finger-phalanx-distal', 'pinky-finger-tip']
  };
  var FINGERS = ['thumb', 'index', 'middle', 'ring', 'pinky'];
  // Total bend (radians) that counts as fully curled
  var FULL_BEND = { thumb: 1.5, index: 3.6, middle: 3.8, ring: 3.8, pinky: 3.6 };

  // Fallback pinch from joints, only used when the runtime sends no select events. Tip joints
  // sit inside the fingertips, so touching fingers still measure ~1.5-2.5 cm apart.
  var PINCH_ON = 0.026;   // thumb tip <-> index tip (m)
  var PINCH_OFF = 0.04;
  var BTN_PRESS = 0.004;  // fingertip past a menu button's face (m)
  var BTN_REARM = 0.015;
  var BTN_HOVER = 0.05;
  var GRAB_ON = 0.62;     // mean curl of middle/ring/pinky
  var GRAB_OFF = 0.42;
  var DRAG_INDEX_ON = 0.55;  // index curl that turns a grip into a full fist (air grab)
  var DRAG_INDEX_OFF = 0.4;
  // Grab handles (hands-only movement): two short bars beside you, at about waist height
  var HANDLE_SIDE = 0.42;      // left / right of the head (m)
  var HANDLE_FWD = 0.1;        // a little in front of the head
  var HANDLE_DROP = 0.6;       // handle centre below the eyes
  var HANDLE_LEN = 0.26;       // bar length
  var HANDLE_ZONE = 0.09;      // palm ↔ bar distance where a closing fist takes the handle
  var HANDLE_HOVER_OUT = 0.12; // glow off again past this (hysteresis)
  var HANDLE_DEADZONE = 0.015; // the held hand moves this far before you do
  var HANDLE_YAW_FOLLOW = 1.75; // ~100°: handles turn with you only when you turn around, not to look
  var HANDLE_Y_MIN = -0.6;     // pulling on a handle also lifts / lowers you (seated play):
  var HANDLE_Y_MAX = 1.2;      //   #player height stays within this range (m)
  var HANDLE_LEASH = 0.3;      // the head can move this far (lean, look) before the handles follow
  var WATCH_PRESS = 0.026; // right index tip ↔ watch button centre (m)
  var WATCH_REARM = 0.06;
  var WATCH_COOLDOWN_MS = 600;

  function newSide() {
    return {
      active: false,       // a tracked hand (not a controller) is the input for this side
      tracked: false,      // joints available this frame
      joints: {},          // name -> { p: Vector3, q: Quaternion } in rig-local (reference space) coords
      pinch: false,
      grab: false,
      curls: { thumb: 0.15, index: 0.2, middle: 0.25, ring: 0.3, pinky: 0.3 },
      savedRay: null,      // controller raycaster origin/direction to restore
      hiddenMeshes: [],
      sysSelect: false,    // runtime sends select events for this hand -> use them for pinch
      btnArmed: true,      // fingertip menu-button press
      btnHover: null,
      pointerHidden: false, // laser hidden while in the grip / pointing pose
      ctrlGrip: false,     // controller grip button held (StacksVR grip-to-move)
      drag: false,         // grabbing the air to move yourself
      anchor: null,        // world point the fist holds on to
      cur: null,
      fistOn: false,       // full fist last frame (rising edge = a new grab)
      handle: -1,          // grab handle this fist closed on (-1: none, so no movement)
      hover: -1,           // handle the open hand is near (glow)
      engaged: false       // past the handle dead zone: moving
    };
  }

  // After writing raycaster origin / direction directly: A-Frame tests hits with these, but draws
  // its laser line along a direction it only caches on setAttribute (unitLineEndVec3). Without
  // this the line you see points along the grip while the hit test uses the real pointer ray.
  function syncRay(rc) {
    if (rc.updateOriginDirection) rc.updateOriginDirection();
    if (rc.unitLineEndVec3) rc.unitLineEndVec3.copy(rc.data.direction).normalize();
  }

  var api = {
    enabled: ENABLED,
    sides: { left: newSide(), right: newSide() },
    /** True when this side ('left' | 'right' | 'leftHand' | 'rightHand') is a tracked hand. */
    isHand: function (side) {
      side = side === 'leftHand' ? 'left' : side === 'rightHand' ? 'right' : side;
      var s = this.sides[side];
      return !!(s && s.active);
    },
    /** True while this hand's laser pointer should be hidden: grip / pointing pose with hands,
     *  grip button held with controllers. */
    pointerHidden: function (side) {
      side = side === 'leftHand' ? 'left' : side === 'rightHand' ? 'right' : side;
      var s = this.sides[side];
      if (!s) return false;
      return s.active ? !!s.grab : !!s.ctrlGrip;
    },
    /** Any hand-only input active. */
    anyHand: function () { return this.sides.left.active || this.sides.right.active; },
    /** Finger curls {thumb..pinky} from the real joints, or null. */
    curls: function (side) {
      var s = this.sides[side];
      return s && s.active && s.tracked ? s.curls : null;
    },
    /** World position of a joint (e.g. 'index-finger-tip'), or null. */
    jointWorld: function (side, name, out) {
      side = side === 'leftHand' ? 'left' : side === 'rightHand' ? 'right' : side;
      var s = this.sides[side];
      var j = s && s.active && s.tracked && s.joints[name];
      var parent = rigParent(side);
      if (!j || !parent) return null;
      out = out || new THREE.Vector3();
      parent.updateWorldMatrix(true, false);
      return out.copy(j.p).applyMatrix4(parent.matrixWorld);
    }
  };
  global.HandInput = api;

  function visibleChain(el) {
    // Rendered 3D parents, not the DOM: the menu's 3D object lives on the board while its
    // element stays under #leftHand (hidden when no controller is held)
    var node = el && el.object3D;
    while (node) {
      if (!node.visible) return false;
      if (node.isScene) return true;
      node = node.parent;
    }
    return false;
  }

  // Grip-to-move with controllers: StacksVR only (grip already is an action there; in
  // DotminationVR the grip button is unused and resting on it could slide you around)
  function ctrlDragEnabled() {
    return !!document.querySelector('[stacks-game]');
  }

  // Grab handles: DotminationVR only (StacksVR keeps the free air grab); ?handles=0/1 overrides
  function handlesEnabled() {
    var q = params.get('handles');
    if (q === '0') return false;
    if (q === '1') return true;
    return !!document.querySelector('[dot-game]');
  }

  // StacksVR: a grip at the cup turns the cup — that hand is not grabbing the air
  function gripTaken(hand) {
    var sg = document.querySelector('[stacks-game]');
    var c = sg && sg.components && sg.components['stacks-game'];
    return !!(c && c._cupGrab && c._cupGrab.handEl === hand);
  }

  function rigParent(side) {
    var el = document.getElementById(ENTITY[side]);
    return el && el.object3D && el.object3D.parent;
  }

  var _v1 = new THREE.Vector3();
  var _v2 = new THREE.Vector3();
  var _v3 = new THREE.Vector3();
  var _m1 = new THREE.Matrix4();
  var _m2 = new THREE.Matrix4();
  var _q1 = new THREE.Quaternion();

  function fingerCurl(s, finger) {
    var names = FINGER_JOINTS[finger];
    var bend = 0;
    for (var i = 0; i + 2 < names.length; i++) {
      var a = s.joints[names[i]], b = s.joints[names[i + 1]], c = s.joints[names[i + 2]];
      if (!a || !b || !c) return null;
      _v1.subVectors(b.p, a.p);
      _v2.subVectors(c.p, b.p);
      if (_v1.lengthSq() < 1e-8 || _v2.lengthSq() < 1e-8) continue;
      bend += _v1.angleTo(_v2);
    }
    return Math.max(0, Math.min(1.2, bend / FULL_BEND[finger]));
  }

  AFRAME.registerSystem('hand-input', {
    init: function () {
      this.watch = null;
      this.watchArmed = true;
      this.watchLastAt = 0;
      this.meshEls = {};
      this.bodyHidden = false;
      var self = this;
      this.el.addEventListener('exit-vr', function () { self.deactivateAll(); });
      this.el.addEventListener('loaded', function () { self.ensureMeshes(); self.patchMenu(); });
      if (this.el.hasLoaded) { this.ensureMeshes(); this.patchMenu(); }
      this.bindControllerGrip();
      this._session = null;
      this._onSelectStart = function (e) { self.onSelect(e, true); };
      this._onSelectEnd = function (e) { self.onSelect(e, false); };
    },

    // Controller grip button (not our synthetic hand events) for grip-to-move in StacksVR
    bindControllerGrip: function () {
      var self = this;
      SIDES.forEach(function (side) {
        (function bind() {
          var hand = document.getElementById(ENTITY[side]);
          if (!hand) { setTimeout(bind, 300); return; }
          hand.addEventListener('gripdown', function (e) {
            if (e && e.detail && e.detail.handInput) return;
            api.sides[side].ctrlGrip = true;
            self.updatePointer(side);   // no laser while the grip is held
          });
          hand.addEventListener('gripup', function (e) {
            if (e && e.detail && e.detail.handInput) return;
            api.sides[side].ctrlGrip = false;
            self.updatePointer(side);
          });
        })();
      });
      this.el.addEventListener('exit-vr', function () {
        SIDES.forEach(function (side) { api.sides[side].ctrlGrip = false; self.updatePointer(side); });
      });
    },

    // Pinch from the headset's own gesture recogniser (WebXR select events)
    bindSession: function (session) {
      if (!session || session === this._session || !session.addEventListener) return;
      if (this._session && this._session.removeEventListener) {
        this._session.removeEventListener('selectstart', this._onSelectStart);
        this._session.removeEventListener('selectend', this._onSelectEnd);
      }
      this._session = session;
      session.addEventListener('selectstart', this._onSelectStart);
      session.addEventListener('selectend', this._onSelectEnd);
    },

    onSelect: function (e, down) {
      var src = e && e.inputSource;
      if (!src || !src.hand) return;
      var side = src.handedness;
      var st = api.sides[side];
      if (!st || !st.active) return;
      st.sysSelect = true;
      var hand = document.getElementById(ENTITY[side]);
      if (!hand) return;
      if (down && !st.pinch && !st.grab) {
        st.pinch = true;
        hand.emit('triggerdown', { handInput: true });
      } else if (!down && st.pinch) {
        st.pinch = false;
        hand.emit('triggerup', { handInput: true });
      }
    },

    // Menu: opens as a panel in front of you, with hands and with controllers alike
    patchMenu: function () {
      var menuEl = document.querySelector('[vr-menu]');
      var comp = menuEl && menuEl.components && menuEl.components['vr-menu'];
      if (!comp) { setTimeout(this.patchMenu.bind(this), 500); return; }
      if (comp._handInputPatched || typeof comp._attachMenuToLeftHand !== 'function') return;
      comp._handInputPatched = true;
      this.menu = comp;
      var self = this;
      // The menu places itself on the board now (game-menu.js _placeOnBoard), for hands too
    },

    placeMenuInFront: function () {
      var root = document.getElementById('vr-menu-root');
      var cam = this.el.camera;
      if (!root || !cam) return;
      // Move only the 3D object into world space. Moving the element in the DOM makes A-Frame
      // re-initialise every component of the menu (its text then throws on update).
      if (root.object3D.parent !== this.el.object3D) this.el.object3D.add(root.object3D);
      var head = new THREE.Vector3();
      cam.getWorldPosition(head);
      var fwd = new THREE.Vector3();
      cam.getWorldDirection(fwd);
      fwd.y = 0;
      if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
      fwd.normalize();
      var pos = head.clone().addScaledVector(fwd, 0.45);
      pos.y -= 0.16;
      var yaw = Math.atan2(-fwd.x, -fwd.z) * 180 / Math.PI;
      root.setAttribute('position', { x: pos.x, y: pos.y, z: pos.z });
      root.setAttribute('rotation', { x: -22, y: yaw, z: 0 });
      root.setAttribute('scale', '0.55 0.55 0.55');
    },

    // Tracked hand mesh (A-Frame hand-tracking-controls). It only shows while that hand is the
    // active input, so it never appears next to real controllers.
    ensureMeshes: function () {
      if (!ENABLED) return;
      var self = this;
      SIDES.forEach(function (side) {
        if (self.meshEls[side]) return;
        var hand = document.getElementById(ENTITY[side]);
        var parent = hand && hand.parentNode;
        if (!parent) return;
        var el = document.createElement('a-entity');
        el.id = side + 'HandMesh';
        el.setAttribute('hand-tracking-controls', { hand: side, modelStyle: 'mesh', modelColor: '#ffd9cc' });
        parent.appendChild(el);
        self.meshEls[side] = el;
      });
    },

    referenceSpace: function () {
      var tc = this.el.systems['tracked-controls'];
      if (tc && tc.referenceSpace) return tc.referenceSpace;
      var xr = this.el.renderer && this.el.renderer.xr;
      return xr && xr.getReferenceSpace ? xr.getReferenceSpace() : null;
    },

    tick: function (time) {
      if (!ENABLED) return;
      var scene = this.el;
      var frame = api._testFrame || scene.frame;
      // The games enter XR as immersive-ar on Quest (so passthrough can toggle live): A-Frame
      // then sets 'ar-mode', not 'vr-mode'. Either one means we're in a headset session.
      var inXR = scene.is('vr-mode') || scene.is('ar-mode') || (!!api._testFrame && !api._testNoForce);
      if (!inXR || !frame) {
        if (api.anyHand()) this.deactivateAll();
        return;
      }
      var ref = api._testRef || this.referenceSpace();
      var session = frame.session;
      if (!ref || !session) return;
      this.bindSession(session);

      var sources = session.inputSources || [];
      for (var k = 0; k < SIDES.length; k++) {
        var side = SIDES[k];
        var src = null;
        for (var i = 0; i < sources.length; i++) {
          if (sources[i].handedness === side) { src = sources[i]; break; }
        }
        var isHand = !!(src && src.hand);
        var st = api.sides[side];
        if (isHand && !st.active) this.activate(side);
        else if (!isHand && st.active) this.deactivate(side);
        if (isHand) this.updateSide(side, src, frame, ref);
        this.updatePointer(side);
      }
      this.updateDrag();
      this.updateHandles();

      this.updateBody();
      this.updateWatch(time);
      this.updateMenuPoke();
    },

    activate: function (side) {
      var st = api.sides[side];
      st.active = true;
      st.pinch = false;
      st.grab = false;
      var hand = document.getElementById(ENTITY[side]);
      if (hand) {
        var rc = hand.components && hand.components.raycaster;
        if (rc && rc.data) {
          st.savedRay = {
            origin: { x: rc.data.origin.x, y: rc.data.origin.y, z: rc.data.origin.z },
            direction: { x: rc.data.direction.x, y: rc.data.direction.y, z: rc.data.direction.z }
          };
        }
      }
      this.el.emit('hand-input-changed', { side: side, active: true });
    },

    deactivate: function (side) {
      var st = api.sides[side];
      var hand = document.getElementById(ENTITY[side]);
      // Never leave a press hanging when tracking switches back to controllers
      if (hand) {
        if (st.pinch) hand.emit('triggerup', { handInput: true });
        if (st.grab) hand.emit('gripup', { handInput: true });
        var rc = hand.components && hand.components.raycaster;
        if (rc && rc.data && st.savedRay) {
          rc.data.origin.x = st.savedRay.origin.x; rc.data.origin.y = st.savedRay.origin.y; rc.data.origin.z = st.savedRay.origin.z;
          rc.data.direction.x = st.savedRay.direction.x; rc.data.direction.y = st.savedRay.direction.y;
          rc.data.direction.z = st.savedRay.direction.z;
          syncRay(rc);
        }
      }
      if (st.pointerHidden) { st.grab = false; this.updatePointer(side); }
      st.hiddenMeshes.forEach(function (o) { o.visible = true; });
      st.hiddenMeshes = [];
      st.active = false;
      st.tracked = false;
      st.pinch = false;
      st.grab = false;
      st.savedRay = null;
      st.sysSelect = false;
      st.drag = false;
      st.anchor = null;
      // Lost tracking mid-grab: let go of the handle too (else it stays pinned and lit)
      if (this.handles) this.handles.bars.forEach(function (b) { if (b.held === side) b.held = null; });
      st.fistOn = false;
      st.handle = -1;
      st.hover = -1;
      st.engaged = false;
      if (st.btnHover) { st.btnHover.emit('mouseleave'); st.btnHover = null; }
      st.btnArmed = true;
      this.el.emit('hand-input-changed', { side: side, active: false });
    },

    deactivateAll: function () {
      var self = this;
      SIDES.forEach(function (s) { if (api.sides[s].active) self.deactivate(s); });
      this.updateBody();
      if (this.handles) this.handles.group.visible = false;
      if (this.watch) this.watch.visible = false;
    },

    updateSide: function (side, src, frame, ref) {
      var st = api.sides[side];
      var hand = document.getElementById(ENTITY[side]);
      if (!hand) return;

      // Joints
      var tracked = false;
      if (src.hand && frame.getJointPose) {
        tracked = true;
        var names = ['wrist'];
        for (var f = 0; f < FINGERS.length; f++) names = names.concat(FINGER_JOINTS[FINGERS[f]]);
        for (var n = 0; n < names.length; n++) {
          var space = src.hand.get ? src.hand.get(names[n]) : null;
          var jp = space ? frame.getJointPose(space, ref) : null;
          if (!jp) { if (names[n] === 'wrist' || /tip$/.test(names[n])) tracked = false; continue; }
          var j = st.joints[names[n]] || (st.joints[names[n]] = { p: new THREE.Vector3(), q: new THREE.Quaternion() });
          j.p.set(jp.transform.position.x, jp.transform.position.y, jp.transform.position.z);
          j.q.set(jp.transform.orientation.x, jp.transform.orientation.y, jp.transform.orientation.z,
            jp.transform.orientation.w);
        }
      }
      st.tracked = tracked;

      // Hand entity pose: grip space (what controllers use), wrist as fallback
      var grip = src.gripSpace ? frame.getPose(src.gripSpace, ref) : null;
      var o3 = hand.object3D;
      if (grip) {
        o3.position.set(grip.transform.position.x, grip.transform.position.y, grip.transform.position.z);
        o3.quaternion.set(grip.transform.orientation.x, grip.transform.orientation.y, grip.transform.orientation.z,
          grip.transform.orientation.w);
      } else if (tracked && st.joints.wrist) {
        o3.position.copy(st.joints.wrist.p);
        o3.quaternion.copy(st.joints.wrist.q);
      }
      if (grip || tracked) {
        o3.visible = true;
        o3.updateMatrix();
      }

      // Hide the controller-style hand models on this entity (keep game UI children such as the menu)
      if (!st.hiddenMeshes.length) {
        var hide = [];
        var mesh = hand.getObject3D && hand.getObject3D('mesh');
        if (mesh && mesh.visible) hide.push(mesh);
        var gen = hand.components && hand.components['generic-tracked-controller-controls'];
        if (gen && gen.modelEl && gen.modelEl.object3D && gen.modelEl.object3D.visible) hide.push(gen.modelEl.object3D);
        hide.forEach(function (o) { o.visible = false; });
        st.hiddenMeshes = hide.length ? hide : [{ visible: true }];
      }

      // Raycaster along the system pointer ray, expressed in the hand entity's local frame
      var rc = hand.components && hand.components.raycaster;
      var ray = src.targetRaySpace ? frame.getPose(src.targetRaySpace, ref) : null;
      if (rc && rc.data && ray && (grip || tracked)) {
        _m1.compose(o3.position, o3.quaternion, _v3.set(1, 1, 1)).invert();
        _m2.fromArray(ray.transform.matrix);
        _m1.multiply(_m2);
        _v1.setFromMatrixPosition(_m1);
        _q1.setFromRotationMatrix(_m1);
        _v2.set(0, 0, -1).applyQuaternion(_q1).normalize();
        rc.data.origin.x = _v1.x; rc.data.origin.y = _v1.y; rc.data.origin.z = _v1.z;
        rc.data.direction.x = _v2.x; rc.data.direction.y = _v2.y; rc.data.direction.z = _v2.z;
        syncRay(rc);
      }

      // Gestures
      if (!tracked) {
        if (st.pinch) { st.pinch = false; hand.emit('triggerup', { handInput: true }); }
        if (st.grab) { st.grab = false; hand.emit('gripup', { handInput: true }); }
        return;
      }
      for (var c = 0; c < FINGERS.length; c++) {
        var v = fingerCurl(st, FINGERS[c]);
        if (v != null) st.curls[FINGERS[c]] = v;
      }
      var grabCurl = (st.curls.middle + st.curls.ring + st.curls.pinky) / 3;
      var tipT = st.joints['thumb-tip'], tipI = st.joints['index-finger-tip'];
      var pinchDist = tipT && tipI ? tipT.p.distanceTo(tipI.p) : 1;

      if (!st.grab && grabCurl > GRAB_ON && !st.pinch) {
        st.grab = true;
        hand.emit('gripdown', { handInput: true });
      } else if (st.grab && grabCurl < GRAB_OFF) {
        st.grab = false;
        hand.emit('gripup', { handInput: true });
      }
      if (st.sysSelect) return; // the headset reports pinches itself (onSelect)
      if (!st.pinch && !st.grab && pinchDist < PINCH_ON) {
        st.pinch = true;
        hand.emit('triggerdown', { handInput: true });
      } else if (st.pinch && pinchDist > PINCH_OFF) {
        st.pinch = false;
        hand.emit('triggerup', { handInput: true });
      }
    },

    // Hide the menu laser (A-Frame raycaster line) and stop its hovering while the hand is in the
    // grip / pointing pose. Games that draw their own lasers ask HandInput.pointerHidden().
    updatePointer: function (side) {
      var st = api.sides[side];
      var hand = document.getElementById(ENTITY[side]);
      var rc = hand && hand.components && hand.components.raycaster;
      var hide = api.pointerHidden(side);
      if (!hide && !st.pointerHidden) return;
      if (rc && rc.raycaster && rc.data) rc.raycaster.far = hide ? 0.0001 : rc.data.far;
      var line = hand && hand.getObject3D && hand.getObject3D('line');
      if (line) line.visible = hide ? false : !!(rc && rc.data && rc.data.showLine);
      st.pointerHidden = hide;
    },

    // Grab the air to move yourself (hands-only replacement for the thumbsticks).
    // The fist's world point stays put and #player moves so your hand stays on it.
    updateDrag: function () {
      if (global.isMobileSpectator) return;
      var player = document.getElementById('player');
      if (!player || !player.object3D || player.object3D.parent !== this.el.object3D) return;
      var dragging = [];
      var useHandles = handlesEnabled();
      for (var k = 0; k < SIDES.length; k++) {
        var side = SIDES[k];
        var st = api.sides[side];
        var hand = document.getElementById(ENTITY[side]);
        var p = null;
        if (st.active) {
          // Hands: a full fist (index curled too) that isn't holding the cup
          var fist = st.tracked && st.grab && !gripTaken(hand) &&
            st.curls.index > (st.drag || st.fistOn ? DRAG_INDEX_OFF : DRAG_INDEX_ON);
          var wantHand = fist;
          if (useHandles) {
            // Only a fist that closes on a handle moves you; it keeps hold until the hand opens
            if (fist && !st.fistOn) {
              st.handle = this.handleAt(side, HANDLE_ZONE);
              st.engaged = false;
              if (st.handle >= 0) this.handleGrabbed(side, st.handle);
            }
            if (!fist && st.handle >= 0) this.handleReleased(side, st.handle);
            if (!fist) st.handle = -1;
            wantHand = fist && st.handle >= 0;
          }
          st.fistOn = fist;
          if (wantHand) p = api.jointWorld(side, 'wrist', new THREE.Vector3());
        } else if (st.ctrlGrip && hand && hand.object3D && ctrlDragEnabled() && !gripTaken(hand) &&
          (this.el.is('vr-mode') || this.el.is('ar-mode'))) {
          // Controllers (StacksVR): grip button in the air
          hand.object3D.updateWorldMatrix(true, false);
          p = hand.object3D.getWorldPosition(new THREE.Vector3());
        }
        if (p) {
          if (!st.drag) { st.drag = true; st.anchor = p.clone(); st.engaged = !(st.active && useHandles); }
          st.cur = p;
          if (!st.engaged) {
            // Dead zone: a twitch of the held hand doesn't move you. Once past it, the anchor
            // follows by the dead zone so the pull starts smoothly instead of jumping.
            var dx = p.x - st.anchor.x, dy = p.y - st.anchor.y, dz = p.z - st.anchor.z;
            var dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (dl < HANDLE_DEADZONE) continue;
            st.anchor.x += dx / dl * HANDLE_DEADZONE;
            st.anchor.y += dy / dl * HANDLE_DEADZONE;
            st.anchor.z += dz / dl * HANDLE_DEADZONE;
            st.engaged = true;
          }
          dragging.push(st);
        } else if (st.drag) {
          st.drag = false;
          st.anchor = null;
          st.engaged = false;
        }
      }
      if (!dragging.length) return;
      var po = player.object3D;
      // Handles: pulling down lifts you, pushing up lowers you (the fist stays on the bar)
      if (useHandles && dragging[0].handle >= 0) {
        var vy = 0;
        for (var n = 0; n < dragging.length; n++) vy += dragging[n].anchor.y - dragging[n].cur.y;
        po.position.y = Math.min(HANDLE_Y_MAX, Math.max(HANDLE_Y_MIN, po.position.y + vy / dragging.length));
      }
      if (dragging.length === 1) {
        var d = dragging[0];
        po.position.x += d.anchor.x - d.cur.x;
        po.position.z += d.anchor.z - d.cur.z;
      } else {
        var a = dragging[0], b = dragging[1];
        var angA = Math.atan2(b.anchor.x - a.anchor.x, b.anchor.z - a.anchor.z);
        var angC = Math.atan2(b.cur.x - a.cur.x, b.cur.z - a.cur.z);
        var dyaw = angA - angC;
        while (dyaw > Math.PI) dyaw -= 2 * Math.PI;
        while (dyaw < -Math.PI) dyaw += 2 * Math.PI;
        var cx = (a.cur.x + b.cur.x) / 2, cz = (a.cur.z + b.cur.z) / 2;
        var ax = (a.anchor.x + b.anchor.x) / 2, az = (a.anchor.z + b.anchor.z) / 2;
        // Turn around the hands' midpoint, then move that midpoint back onto the anchors
        var rx = po.position.x - cx, rz = po.position.z - cz;
        var cs = Math.cos(dyaw), sn = Math.sin(dyaw);
        po.position.x = cx + rx * cs + rz * sn + (ax - cx);
        po.position.z = cz - rx * sn + rz * cs + (az - cz);
        po.rotation.y += dyaw;
      }
      po.updateMatrixWorld(true);
    },

    // ── Grab handles (hands-only movement in DotminationVR) ───────────────────
    // Two short glowing bars beside you. They follow your head's position and turn with you
    // once you've turned well away (not with every glance). A held handle stays put in the
    // world under your fist while you pull yourself along it, then glides back to your side.
    ensureHandles: function () {
      if (this.handles) return this.handles;
      var group = new THREE.Group();
      group.name = 'hand-grab-handles';
      var bars = [];
      for (var i = 0; i < 2; i++) {
        var g = new THREE.Group();
        var core = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, HANDLE_LEN, 12),
          new THREE.MeshBasicMaterial({ color: 0x12dace, transparent: true, opacity: 0.55, toneMapped: false }));
        var glow = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, HANDLE_LEN + 0.02, 16, 1, true),
          new THREE.MeshBasicMaterial({ color: 0x12dace, transparent: true, opacity: 0.08, depthWrite: false,
            blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false }));
        var capGeo = new THREE.SphereGeometry(0.018, 12, 8);
        var capA = new THREE.Mesh(capGeo, core.material), capB = new THREE.Mesh(capGeo, core.material);
        capA.position.y = HANDLE_LEN / 2; capB.position.y = -HANDLE_LEN / 2;
        g.add(core, glow, capA, capB);
        group.add(g);
        bars.push({ g: g, core: core, glow: glow, held: null, placed: false, level: -1 });
      }
      group.visible = false;
      this.el.object3D.add(group);
      this.handles = { group: group, bars: bars, yaw: null };
      return this.handles;
    },

    // Index of the handle whose bar is within `zone` of this hand's palm, or -1
    handleAt: function (side, zone) {
      var h = this.handles;
      if (!h || !h.group.visible) return -1;
      var wrist = api.jointWorld(side, 'wrist', _v1);
      var knuckle = api.jointWorld(side, 'middle-finger-phalanx-proximal', _v2);
      if (!wrist || !knuckle) return -1;
      var palm = _v3.addVectors(wrist, knuckle).multiplyScalar(0.5);
      var best = -1, bestD = zone;
      for (var i = 0; i < h.bars.length; i++) {
        var c = h.bars[i].g.position;
        // Distance to the vertical bar segment
        var dy = Math.max(-HANDLE_LEN / 2, Math.min(HANDLE_LEN / 2, palm.y - c.y));
        var d = Math.sqrt((palm.x - c.x) * (palm.x - c.x) + (palm.z - c.z) * (palm.z - c.z) +
          (palm.y - c.y - dy) * (palm.y - c.y - dy));
        if (d < bestD) { bestD = d; best = i; }
      }
      return best;
    },

    handleGrabbed: function (side, i) {
      if (this.handles) this.handles.bars[i].held = side;
      if (global.StacksAudio && typeof global.StacksAudio.sfx === 'function') global.StacksAudio.sfx('click', { volume: 0.35 });
    },

    handleReleased: function (side, i) {
      var b = this.handles && this.handles.bars[i];
      if (b && b.held === side) b.held = null;
    },

    updateHandles: function () {
      var on = handlesEnabled() && api.anyHand() && !global.isMobileSpectator;
      if (!on) { if (this.handles) this.handles.group.visible = false; return; }
      var h = this.ensureHandles();
      var cam = this.el.camera;
      if (!cam) return;
      h.group.visible = true;
      // Everything in #player space: pulling yourself along (moves #player) carries the handles,
      // while looking around or leaning toward one doesn't move them (body point on a leash).
      var player = document.getElementById('player');
      var po = player && player.object3D;
      if (!po) return;
      po.updateMatrixWorld(true);
      var head = po.worldToLocal(cam.getWorldPosition(new THREE.Vector3()));
      var fwd = cam.getWorldDirection(new THREE.Vector3())
        .applyQuaternion(po.getWorldQuaternion(_q1).invert());
      fwd.y = 0;
      var yaw = fwd.lengthSq() > 1e-6 ? Math.atan2(fwd.x, fwd.z) : (h.yaw || 0);
      if (!h.body) h.body = { x: head.x, y: head.y, z: head.z };
      var bdx = head.x - h.body.x, bdz = head.z - h.body.z, bd = Math.sqrt(bdx * bdx + bdz * bdz);
      if (bd > HANDLE_LEASH) { h.body.x += bdx * (bd - HANDLE_LEASH) / bd; h.body.z += bdz * (bd - HANDLE_LEASH) / bd; }
      // Height from your standing eye height: rises quickly, drops slowly (looking down / ducking)
      h.body.y += (head.y - h.body.y) * (head.y > h.body.y ? 0.1 : 0.005);
      if (h.yaw == null) h.yaw = yaw;
      var dyaw = yaw - h.yaw;
      while (dyaw > Math.PI) dyaw -= 2 * Math.PI;
      while (dyaw < -Math.PI) dyaw += 2 * Math.PI;
      if (Math.abs(dyaw) > HANDLE_YAW_FOLLOW) h.turning = true;
      if (h.turning) { h.yaw += dyaw * 0.12; if (Math.abs(dyaw) < 0.05) h.turning = false; }
      var fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);       // forward
      var rx = -fz, rz = fx;                               // right
      var y = Math.max(0.7, h.body.y - HANDLE_DROP);
      for (var i = 0; i < h.bars.length; i++) {
        var b = h.bars[i], s = i === 0 ? -1 : 1;
        if (b.held) continue;                              // stays under the fist
        _v2.set(h.body.x + rx * HANDLE_SIDE * s + fx * HANDLE_FWD, y, h.body.z + rz * HANDLE_SIDE * s + fz * HANDLE_FWD);
        po.localToWorld(_v2);
        var p = b.g.position;
        if (!b.placed || p.distanceToSquared(_v2) > 1) { p.copy(_v2); b.placed = true; }
        else p.lerp(_v2, 0.25);
      }
      // Glow: idle · a hand near it · held
      var near = [-1, -1];
      for (var k = 0; k < SIDES.length; k++) {
        var st = api.sides[SIDES[k]];
        if (!st.active || !st.tracked) { st.hover = -1; continue; }
        var at = this.handleAt(SIDES[k], st.hover >= 0 ? HANDLE_HOVER_OUT : HANDLE_ZONE);
        st.hover = at;
        if (at >= 0) near[at] = 1;
      }
      for (var j = 0; j < h.bars.length; j++) {
        var bar = h.bars[j], lvl = bar.held ? 2 : near[j] > 0 ? 1 : 0;
        if (lvl === bar.level) continue;
        bar.level = lvl;
        bar.core.material.color.setHex(lvl === 2 ? 0xe11168 : 0x12dace);
        bar.glow.material.color.setHex(lvl === 2 ? 0xe11168 : 0x12dace);
        bar.core.material.opacity = lvl === 0 ? 0.55 : 1;
        bar.glow.material.opacity = lvl === 0 ? 0.08 : lvl === 1 ? 0.3 : 0.45;
      }
    },

    // Your own avatar model is hidden while you play with hands (other players still see you).
    // Only the model is touched, so the game's own show/hide of #player-body keeps working.
    updateBody: function () {
      var body = document.getElementById('player-body');
      var mb = body && body.components && body.components['mixamo-body'];
      var model = mb && mb.model;
      if (!model) return;
      if (api.anyHand()) {
        model.visible = false;
        this.bodyHidden = true;
      } else if (this.bodyHidden) {
        model.visible = true;
        this.bodyHidden = false;
      }
    },

    // Press menu buttons with an index fingertip (either hand)
    updateMenuPoke: function () {
      var menu = this.menu;
      var root = document.getElementById('vr-menu-root');
      var open = !!(menu && menu.menuVisible && root && visibleChain(root));
      SIDES.forEach(function (side) {
        var st = api.sides[side];
        var tip = open && st.active && st.tracked ? api.jointWorld(side, 'index-finger-tip', new THREE.Vector3()) : null;
        var best = null;
        if (tip) {
          var btns = root.querySelectorAll('.menu-btn');
          for (var i = 0; i < btns.length; i++) {
            var el = btns[i];
            if (!el.object3D || !visibleChain(el)) continue;
            var g = el.getAttribute('geometry');
            if (!g || !g.width || !g.height) continue;
            el.object3D.updateWorldMatrix(true, false);
            var local = el.object3D.worldToLocal(tip.clone());
            if (Math.abs(local.x) > g.width / 2 + 0.004 || Math.abs(local.y) > g.height / 2 + 0.004) continue;
            el.object3D.getWorldScale(_v2);
            var dz = (local.z - (g.depth || 0) / 2) * _v2.z; // metres in front of the face
            if (dz > BTN_HOVER || dz < -0.04) continue;
            if (!best || Math.abs(dz) < Math.abs(best.dz)) best = { el: el, dz: dz };
          }
        }
        var hand = document.getElementById(ENTITY[side]);
        var hoverEl = best ? best.el : null;
        if (hoverEl !== st.btnHover) {
          if (st.btnHover) st.btnHover.emit('mouseleave');
          if (hoverEl) hoverEl.emit('mouseenter', { cursorEl: hand });
          st.btnHover = hoverEl;
        }
        if (!best || best.dz > BTN_REARM) st.btnArmed = true;
        if (best && st.btnArmed && best.dz < BTN_PRESS) {
          st.btnArmed = false;
          best.el.emit('click', { cursorEl: hand, handInput: true });
        }
      });
    },

    // Watch button on the back of the left wrist → menu (replaces the X button)
    buildWatch: function () {
      var g = new THREE.Group();
      var ring = new THREE.Mesh(new THREE.TorusGeometry(0.016, 0.0022, 8, 32),
        new THREE.MeshBasicMaterial({ color: 0x12dace, toneMapped: false }));
      var disc = new THREE.Mesh(new THREE.CircleGeometry(0.0145, 32),
        new THREE.MeshBasicMaterial({ color: 0x0b1f24, transparent: true, opacity: 0.85, toneMapped: false }));
      disc.position.z = -0.0005;
      g.add(ring);
      g.add(disc);
      var barGeo = new THREE.PlaneGeometry(0.014, 0.0024);
      var barMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
      [-0.005, 0, 0.005].forEach(function (y) {
        var b = new THREE.Mesh(barGeo, barMat);
        b.position.set(0, y, 0.0005);
        g.add(b);
      });
      g.visible = false;
      g.userData.ring = ring;
      this.el.object3D.add(g);
      this.watch = g;
    },

    updateWatch: function (time) {
      var L = api.sides.left, R = api.sides.right;
      if (!L.active || !L.tracked || !L.joints.wrist) {
        if (this.watch) this.watch.visible = false;
        return;
      }
      if (!this.watch) this.buildWatch();
      var parent = rigParent('left');
      if (!parent) return;
      parent.updateWorldMatrix(true, false);

      // Wrist frame in world space
      var wrist = L.joints.wrist;
      var wp = _v1.copy(wrist.p).applyMatrix4(parent.matrixWorld);
      parent.getWorldQuaternion(_q1);
      var wq = _q1.multiply(wrist.q);
      var up = new THREE.Vector3(0, 1, 0).applyQuaternion(wq);       // out of the back of the hand
      var toArm = new THREE.Vector3(0, 0, 1).applyQuaternion(wq);    // from wrist towards the elbow
      var cam = this.el.camera;
      var head = new THREE.Vector3();
      if (cam) cam.getWorldPosition(head);
      // Face the watch towards your eyes, whichever way the wrist is turned
      if (up.dot(_v2.copy(head).sub(wp)) < 0) up.negate();
      var pos = wp.clone().addScaledVector(up, 0.028).addScaledVector(toArm, 0.045);
      this.watch.position.copy(pos);
      this.watch.lookAt(head);
      this.watch.visible = true;

      // Press with the right index fingertip
      var tip = R.active ? api.jointWorld('right', 'index-finger-tip', _v3) : null;
      var d = tip ? tip.distanceTo(pos) : 1;
      this.watch.scale.setScalar(d < 0.07 ? 1.25 : 1);
      this.watch.userData.ring.material.color.setHex(d < 0.07 ? 0xffffff : 0x12dace);
      if (!this.watchArmed && d > WATCH_REARM) this.watchArmed = true;
      if (this.watchArmed && d < WATCH_PRESS && (time - this.watchLastAt) > WATCH_COOLDOWN_MS) {
        this.watchArmed = false;
        this.watchLastAt = time;
        var leftHand = document.getElementById('leftHand');
        if (leftHand) leftHand.emit('xbuttondown', { handInput: true });
        if (global.StacksAudio && global.StacksAudio.sfx) {
          try { global.StacksAudio.sfx('ui'); } catch (e) { /* no audio */ }
        }
      }
    }
  });
})(window);
