// dot-blitz.js — Blitz: the flat game's real-time "beat" mode (modules/realTimeResourceMode.js,
// beat style), solo against the bot. Each beat both sides pick a cell; the picks are shown,
// then land one after the other (who goes first alternates). A move is lost if its cell changed
// hands before it landed. Chains use the fast ripple. Options (opening, board, pie rule, head
// start) are shared with the flat game through localStorage 'dotmination.blitzOptions'.
// Blitz is level -1 in the level strip. Extends the dot-game component (loads after dot-ui.js).
(function (global) {
  'use strict';
  if (!global.AFRAME || !AFRAME.components['dot-game']) {
    console.error('[dot-blitz] dot-game must load first');
    return;
  }
  var C = AFRAME.components['dot-game'].Component.prototype;
  var R = global.DotRules;

  // Same timings as the flat game's CONFIG (beat style)
  var CFG = {
    BEAT_MS: 3000,       // time to pick a cell each beat
    QUICK_MS: 600,       // once you have picked, the beat ends this soon
    REVEAL_MS: 700,      // both picks are shown this long before they land
    GAP_MS: 250,         // pause between the first and the second move
    PLACE_MS: 500,       // placement opening: the bot answers after this
    PIE_MS: 1400         // pie rule: how long the bot's choice is shown
  };
  (function urlOverrides() {
    try {
      var p = new URLSearchParams(global.location.search);
      var map = { rtBeat: 'BEAT_MS', rtQuick: 'QUICK_MS', rtReveal: 'REVEAL_MS' };
      Object.keys(map).forEach(function (k) {
        var v = parseFloat(p.get(k));
        if (isFinite(v) && v >= 0) CFG[map[k]] = v;
      });
    } catch (e) { /* keep the defaults */ }
  })();

  // ── Options (same keys and values as the flat game) ─────────────────────
  var OPTIONS_KEY = 'dotmination.blitzOptions';
  var VALUES = {
    opening: ['classic', 'random', 'placement'],
    board: ['open', 'blocked', 'prefilled'],
    pie: [false, true],
    handicap: [-1, 0, 1, 2],
    fill: [10, 15, 25, 40, 60]
  };
  var DEFAULTS = { opening: 'classic', board: 'open', pie: false, handicap: 0, fill: 15 };
  var NAMES = {
    opening: { classic: 'Classic', random: 'Random', placement: 'Placement' },
    board: { open: 'Open', blocked: 'Blocked', prefilled: 'Pre-filled' },
    pie: { 'false': 'Off', 'true': 'On' },
    handicap: { '-1': 'Bot +1', '0': 'None', '1': 'You +1', '2': 'You +2' },
    fill: { 10: '10%', 15: '15%', 25: '25%', 40: '40%', 60: '60%' }
  };
  function clean(key, v) {
    if (key === 'pie') v = v === true || v === 'true' || v === '1' || v === 1;
    if (key === 'handicap' || key === 'fill') v = Number(v);
    return VALUES[key].indexOf(v) >= 0 ? v : undefined;
  }
  function loadOptions() {
    var o = Object.assign({}, DEFAULTS);
    try {
      var saved = JSON.parse(global.localStorage.getItem(OPTIONS_KEY) || '{}');
      Object.keys(DEFAULTS).forEach(function (k) { var v = clean(k, saved[k]); if (v !== undefined) o[k] = v; });
    } catch (e) { /* keep the defaults */ }
    try {
      var p = new URLSearchParams(global.location.search);
      var url = { opening: p.get('rtOpening'), board: p.get('rtBoard'), pie: p.get('rtPie'), handicap: p.get('rtHandicap'), fill: p.get('rtFill') };
      Object.keys(url).forEach(function (k) {
        if (url[k] === null) return;
        var v = clean(k, url[k]);
        if (v !== undefined) o[k] = v;
      });
    } catch (e) { /* ignore */ }
    return o;
  }
  function saveOptions(o) {
    try {
      // Keep keys the flat game may add later
      var saved = JSON.parse(global.localStorage.getItem(OPTIONS_KEY) || '{}');
      global.localStorage.setItem(OPTIONS_KEY, JSON.stringify(Object.assign(saved, o)));
    } catch (e) { /* ignore */ }
  }
  C.blitzOptions = function () { return loadOptions(); };

  // ── Fast simulation for the bot (flat simulateIncrement: breadth-first) ──
  var STAGE_MAX = R.STAGES || 5;
  var YOU = 1, BOT = 2, GREY = 3;   // owner codes: blue = you, red = bot
  function simulate(owner, stage, nbs, idx, who) {
    var queue = [idx], head = 0, steps = 0;
    while (head < queue.length && steps < 2000) {
      steps++;
      var i = queue[head++];
      if (stage[i] < STAGE_MAX) { stage[i]++; owner[i] = who; }
      else {
        stage[i] = 0; owner[i] = 0;
        var n = nbs[i];
        for (var k = 0; k < n.length; k++) queue.push(n[k]);
      }
    }
  }
  function touches(owner, nbs, i, who) {
    var n = nbs[i];
    for (var k = 0; k < n.length; k++) if (owner[n[k]] === who) return true;
    return false;
  }
  // The bot's material (flat material()): cells, more for dots on the front line
  function material(owner, stage, nbs) {
    var mine = 0, theirs = 0, mc = 0, tc = 0;
    for (var i = 0; i < owner.length; i++) {
      var o = owner[i];
      if (o !== YOU && o !== BOT) continue;
      var front = touches(owner, nbs, i, o === BOT ? YOU : BOT);
      var v = 1 + stage[i] * (front ? 0.3 : 0.05);
      if (o === BOT) { mc++; mine += v; } else { tc++; theirs += v; }
    }
    if (tc === 0) return 1000;
    if (mc === 0) return -1000;
    return mine - theirs;
  }
  function pickable(owner, stage, i, who) {
    if (owner[i] === who) return true;
    return owner[i] === 0 && stage[i] === 0;   // grey and blocked cells: only a burst takes them
  }
  // Flat botChoose: one beat ahead, how good is this move and how bad your best answer
  function botChoose(state) {
    var nbs = state.nbs(), n = state.owner.length, best = -1, bestScore = -Infinity;
    var o1 = new Uint8Array(n), s1 = new Uint8Array(n), o2 = new Uint8Array(n), s2 = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      if (!pickable(state.owner, state.stage, i, BOT)) continue;
      o1.set(state.owner); s1.set(state.stage);
      simulate(o1, s1, nbs, i, BOT);
      var now = material(o1, s1, nbs), worst = now;
      if (Math.abs(now) < 1000) {
        for (var j = 0; j < n; j++) {
          if (!pickable(o1, s1, j, YOU)) continue;
          o2.set(o1); s2.set(s1);
          simulate(o2, s2, nbs, j, YOU);
          var v = material(o2, s2, nbs);
          if (v < worst) worst = v;
        }
      }
      var score = 0.5 * now + 0.5 * worst + Math.random() * 0.05;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    return best;
  }
  function botPlace(state, placeStage) {
    var nbs = state.nbs(), n = state.owner.length, best = -1, bestV = -Infinity;
    var o1 = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      if (state.owner[i] !== 0 || state.stage[i] !== 0) continue;
      o1.set(state.owner); o1[i] = BOT;
      var s1 = new Uint8Array(state.stage); s1[i] = placeStage;
      var v = material(o1, s1, nbs);
      for (var k = 0; k < nbs[i].length; k++) {
        var nb = nbs[i][k];
        if (state.owner[nb] === BOT) v += 0.15;
        if (state.owner[nb] === YOU && state.stage[nb] >= STAGE_MAX - 1) v -= 0.6;
      }
      v += Math.random() * 0.2;
      if (v > bestV) { bestV = v; best = i; }
    }
    return best;
  }

  // ── Board set-up (flat setUpBoard): point-symmetric, cell i mirrors count-1-i ──
  C._blitzSetUpBoard = function (state, opts, seed) {
    var rnd = R.rng((seed >>> 0) ^ 0x5bd1e995);
    function shuffled(list) {
      var a = list.slice();
      for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(rnd() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; }
      return a;
    }
    var n = state.owner.length, half = Math.floor(n / 2);
    var mirror = function (i) { return n - 1 - i; };
    var nbs0 = state.layout.neighbors;
    state.clear();
    var set = function (i, st, who) { state.stage[i] = st; state.owner[i] = st > 0 ? who : 0; };
    var topHalf = [];
    for (var i = 0; i < half; i++) topHalf.push(i);
    var used = {};
    var take = function (i) { used[i] = true; used[mirror(i)] = true; };
    // Opening: the bot's start (top) and yours (its mirror), full cells
    var botStart = 6;
    if (opts.opening === 'random') botStart = shuffled(topHalf.filter(function (k) { return k < 13; }))[0];
    take(botStart);
    set(botStart, 5, BOT);
    set(mirror(botStart), 5, YOU);
    if (opts.opening === 'random') {
      shuffled(topHalf.filter(function (k) { return !used[k]; })).slice(0, 2).forEach(function (k) {
        var st = 1 + Math.floor(rnd() * 3);
        take(k);
        set(k, st, BOT);
        set(mirror(k), st, YOU);
      });
    }
    // Board: blocked cells or grey pre-filled cells, kept off the starts and their neighbours
    var near = {};
    [botStart, mirror(botStart)].forEach(function (s) { near[s] = true; nbs0[s].forEach(function (k) { near[k] = true; }); });
    var free = shuffled(topHalf.filter(function (k) { return !used[k] && !near[k]; }));
    if (opts.board === 'blocked') {
      var blocked = [];
      free.slice(0, 2).forEach(function (k) { take(k); blocked.push(k, mirror(k)); });
      state.setBlocked(blocked);
    } else if (opts.board === 'prefilled') {
      var pairs = Math.max(1, Math.round(n * opts.fill / 100 / 2));
      free.slice(0, pairs).forEach(function (k) {
        var st = 1 + Math.floor(rnd() * 3);
        take(k);
        state.stage[k] = st; state.owner[k] = GREY;
        state.stage[mirror(k)] = st; state.owner[mirror(k)] = GREY;
      });
    }
    // Head start: extra 3-dot cells next to one side's start
    if (opts.handicap !== 0) {
      var who = opts.handicap > 0 ? YOU : BOT;
      var start = who === BOT ? botStart : mirror(botStart);
      state.nbs()[start].filter(function (k) { return state.owner[k] === 0 && state.stage[k] === 0; })
        .slice(0, Math.abs(opts.handicap))
        .forEach(function (k) { set(k, 3, who); });
    }
  };

  // ── Match hooks ─────────────────────────────────────────────────────────
  C._isBlitzEligible = function () {
    return !global.isMultiplayer && !this._dualBotPreview && !this._tutorial && this.level === -1;
  };

  var origPrep = C._prepBoardsForMatch;
  C._prepBoardsForMatch = function (seed) {
    var r = origPrep.apply(this, arguments);
    this._blitzStop();
    this._blitzMatch = this._isBlitzEligible();
    if (this._blitzMatch) {
      var b = this.boards.shared;
      var opts = loadOptions();
      this._blitzSetUpBoard(b.state, opts, this.bagSeed);
      b.turn = 'blue';
      b.view.syncFrom(b.state);
      this._blitz = { opts: opts, phase: 'idle', n: 0, first: 'blue', pick: { blue: -1, red: -1 }, endAt: 0,
        dueAt: Infinity, due: null, queue: [], placed: { blue: 0, red: 0 }, label: 'Blitz', pieMove: false, move: null };
      this._refreshScores();
    }
    return r;
  };

  var origBegin = C._beginLivePlay;
  C._beginLivePlay = function () {
    var r = origBegin.apply(this, arguments);
    if (this._blitzMatch && this._blitz) {
      var bz = this._blitz;
      if (bz.opts.opening === 'placement') this._blitzStartPlacement();
      else this._blitzWaitFirst();
      if (!this._blitzHintShown) {
        this._blitzHintShown = true;
        this._showNotice('Blitz: you both pick a cell each beat. A move is lost if its cell changes hands first.', 7000);
      }
    }
    return r;
  };

  var origEnded = C.onMatchEnded;
  C.onMatchEnded = function (opts) {
    this._blitzStop();
    return origEnded.apply(this, arguments);
  };

  C._blitzStop = function () {
    this._blitz = null;
    var b = this.boards && this.boards.shared;
    if (b && b.view) {
      if (b.view.setMarks) b.view.setMarks([]);
      if (b.view.setBeat) b.view.setBeat(null);
    }
  };

  C._blitzLive = function () {
    return !!(this._blitzMatch && this._blitz && this.matchActive && this.matchState === 'PLAYING' &&
      !this._endingMatch && !this._endPending);
  };

  var origMyBoard = C._myActionBoard;
  C._myActionBoard = function () {
    if (this._blitzMatch && this._blitz) {
      if (!this._blitzLive() || global.replayActive) return null;
      var ph = this._blitz.phase;
      return (ph === 'pick' || ph === 'wait' || ph === 'place') ? this.boards.shared : null;
    }
    return origMyBoard.apply(this, arguments);
  };

  var origTap = C._tryHumanTap;
  C._tryHumanTap = function (board, idx, handEl) {
    if (!(this._blitzMatch && this._blitz) || this._tutorial) return origTap.apply(this, arguments);
    var mine = this._myActionBoard();
    if (!mine || mine !== board) { this._pulseHaptic(handEl, 0.15, 25); return false; }
    var ok = this._blitzTap(idx);
    this._pulseHaptic(handEl, ok ? 0.55 : 0.2, ok ? 35 : 30);
    if (!ok) this._sfx('rotate', { volume: 0.15, rate: 0.6 });
    return ok;
  };

  var origDrivers = C._tickDrivers;
  C._tickDrivers = function (now) {
    if (!(this._blitzMatch && this._blitz)) return origDrivers.apply(this, arguments);
    if (!this._blitzLive() || global.replayActive) { this._easeBotHand(now); return; }
    this._blitzTick(now);
    this._easeBotHand(now);
  };

  // ── Beat machine (tick-driven, flat startBeat / endBeat / runNextMove) ───
  C._blitzLater = function (fn, ms) {
    this._blitz.due = fn;
    this._blitz.dueAt = performance.now() + ms;
  };

  C._blitzTick = function (now) {
    var bz = this._blitz, b = this.boards.shared;
    // A landing move: wait for its chain to finish animating
    if (bz.phase === 'resolve' && bz.move) {
      if (b.view.busy()) { this._blitzBar(now); return; }
      var mv = bz.move; bz.move = null;
      this._blitzAfterChain(mv);
      if (!this._blitz) return;
    }
    if (bz.phase === 'pick') {
      if (bz.pick.red >= 0) {
        b._dueAt = bz.endAt;
        this._botReach(b, bz.pick.red, now, 'red');
      }
      if (now >= bz.endAt) this._blitzEndBeat();
    }
    if (this._blitz && this._blitz.due && now >= this._blitz.dueAt) {
      var fn = this._blitz.due;
      this._blitz.due = null; this._blitz.dueAt = Infinity;
      fn.call(this);
    }
    this._blitzBar(now);
  };

  // The beat panel under the field (flat .rtr-beat): bar + text in the colour of whoever moves
  // first this beat; grey and pulsing while the moves land (taps don't count then).
  C._blitzBar = function (now) {
    var bz = this._blitz, b = this.boards.shared;
    if (!bz || !b.view.setBeat) return;
    var o = { frac: 1, text: bz.label };
    if (bz.phase === 'pick') {
      o.color = this._sideColorCss(bz.first);
      o.frac = (bz.endAt - now) / CFG.BEAT_MS;
      // short pulse when the pick opens
      var age = now - (bz.pickAt || 0);
      if (age < 350) o.alpha = 0.95 - 0.5 * Math.sin(Math.PI * age / 350);
    } else if (bz.phase === 'wait' || bz.phase === 'place' || bz.phase === 'placing') {
      o.color = this._sideColorCss('blue');
    } else {
      o.color = '#b4b4b4';
      o.alpha = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(now / 700 * Math.PI));
      o.textColor = bz.passed ? '#999999' : '#b4b4b4';
    }
    b.view.setBeat(o);
  };

  C._blitzSetLabel = function (text) {
    if (!this._blitz) return;
    this._blitz.label = text;
    this._updateBoardLabels(performance.now(), true);
  };

  C._blitzMarks = function () {
    var bz = this._blitz, b = this.boards.shared, list = [];
    if (!bz) { b.view.setMarks([]); return; }
    if (bz.phase === 'pick') {
      if (bz.pick.blue >= 0) list.push({ i: bz.pick.blue, color: this._sideColorCss('blue'), label: 'Picked' });
    } else if (bz.phase === 'reveal' || bz.phase === 'resolve') {
      // 1 and 2: the order the moves land in
      bz.queue.forEach(function (m) {
        list.push({ i: m.idx, color: this._sideColorCss(m.side), order: m.order, label: m.side === 'blue' ? 'You' : 'Bot' });
      }, this);
    } else if (bz.placeMark) {
      list.push({ i: bz.placeMark.i, color: this._sideColorCss(bz.placeMark.side), label: bz.placeMark.side === 'blue' ? 'You' : 'Bot' });
    }
    b.view.setMarks(list);
  };

  C._blitzWaitFirst = function () {
    var bz = this._blitz;
    bz.phase = 'wait';
    bz.placeMark = null;
    this._blitzMarks();
    this._blitzSetLabel(bz.opts.pie ? 'First move (pie rule)' : 'Pick a cell to start');
  };

  var PLACEMENTS = 2, PLACE_STAGE = 2;
  C._blitzStartPlacement = function () {
    var bz = this._blitz;
    bz.phase = 'place';
    this._blitzSetLabel('Place a starting cell (' + (bz.placed.blue + 1) + ' of ' + PLACEMENTS + ')');
  };
  C._blitzPlace = function (side, idx) {
    var b = this.boards.shared;
    b.state.stage[idx] = PLACE_STAGE;
    b.state.owner[idx] = R.code(side);
    b.view.syncFrom(b.state);
    b.view.flashCells([idx]);
    this._blitz.placed[side]++;
    this._blitz.placeMark = { i: idx, side: side };
    this._blitzMarks();
    this._sfx('rotate', { volume: 0.3 });
    this._refreshScores();
  };

  C._blitzTap = function (idx) {
    var bz = this._blitz, st = this.boards.shared.state;
    if (idx == null || idx < 0 || idx >= st.owner.length) return false;
    var o = st.owner[idx];
    if (o === 4) return false;                                       // blocked
    if (bz.phase === 'place') {
      if (o !== 0 || st.stage[idx] !== 0) { this._blitzSay('Pick an empty cell'); return false; }
      bz.phase = 'placing';
      this._blitzPlace('blue', idx);
      this._blitzLater(function () {
        var bi = botPlace(this.boards.shared.state, PLACE_STAGE);
        if (bi >= 0) this._blitzPlace('red', bi);
        this._blitzLater(this._blitz.placed.blue < PLACEMENTS ? this._blitzStartPlacement : this._blitzWaitFirst, CFG.PLACE_MS);
      }, CFG.PLACE_MS);
      return true;
    }
    if (o === 3 || (o === 0 && st.stage[idx] > 0)) { this._blitzSay('Take it with a burst'); return false; }
    if (o === 2) { this._blitzSay('Not yours'); return false; }
    if (bz.phase === 'wait') return this._blitzFirstMove(idx);
    if (bz.phase !== 'pick') return false;   // taps while moves land don't carry over
    if (bz.pick.blue === idx) return true;
    this._blitzSetPick(idx);
    return true;
  };

  C._blitzSay = function (text, side) {
    this._showChainPopup(this.boards.shared, text, this._sideColorCss(side || 'blue'));
  };

  C._blitzFirstMove = function (idx) {
    var bz = this._blitz;
    // The clock starts with your first move
    if (this.modes) this.modes.matchStart = Date.now();
    if (!bz.opts.pie) {
      bz.n = 0;
      this._blitzStartBeat();
      this._blitzSetPick(idx);
      return true;
    }
    bz.phase = 'reveal';
    bz.pieMove = true;
    bz.queue = [{ side: 'blue', idx: idx, owner: this.boards.shared.state.owner[idx], order: 1 }];
    this._blitzMarks();
    this._blitzSetLabel('Your first move…');
    this._blitzLater(this._blitzRunNext, CFG.REVEAL_MS);
    return true;
  };

  C._blitzStartBeat = function () {
    var bz = this._blitz;
    if (!bz) return;
    bz.n++;
    bz.first = bz.n % 2 === 1 ? 'blue' : 'red';   // you go first on odd beats
    bz.phase = 'pick';
    bz.pick = { blue: -1, red: -1 };
    bz.queue = [];
    bz.passed = false;
    bz.placeMark = null;
    bz.pickAt = performance.now();
    bz.pick.red = botChoose(this.boards.shared.state);
    bz.endAt = performance.now() + CFG.BEAT_MS;
    this._blitzMarks();
    this._blitzSetLabel(bz.first === 'blue' ? 'Your pick · you go first' : 'Your pick · bot goes first');
    this._sfx('rotate', { volume: 0.12, rate: 1.4 });
  };

  C._blitzSetPick = function (idx) {
    var bz = this._blitz;
    bz.pick.blue = idx;
    this._blitzMarks();
    // Picked: no need to wait out the whole beat
    var left = bz.endAt - performance.now();
    if (CFG.QUICK_MS > 0 && left > CFG.QUICK_MS) bz.endAt = performance.now() + CFG.QUICK_MS;
  };

  C._blitzEndBeat = function () {
    var bz = this._blitz, st = this.boards.shared.state;
    bz.phase = 'reveal';
    var order = bz.first === 'blue' ? ['blue', 'red'] : ['red', 'blue'];
    // Remember who owned each picked cell: a move only lands if that is still true
    var moves = order.filter(function (s) { return bz.pick[s] >= 0; })
      .map(function (s, k) { return { side: s, idx: bz.pick[s], owner: st.owner[bz.pick[s]], order: k + 1 }; });
    bz.passed = bz.pick.blue < 0;
    if (moves.length === 2 && moves[0].idx === moves[1].idx) moves[1].clash = true;
    bz.queue = moves;
    this._blitzMarks();
    this._blitzSetLabel(bz.pick.blue < 0 ? 'You passed · moves landing…' : 'Moves landing…');
    var reach = global.botReactionTarget;
    if (reach) reach._releaseAt = performance.now() + 150;
    this._blitzLater(this._blitzRunNext, moves.length ? CFG.REVEAL_MS : 300);
  };

  C._blitzRunNext = function () {
    var bz = this._blitz, b = this.boards.shared;
    if (!bz) return;
    var m = bz.queue[0];
    if (!m) { this._blitzFinishBeat(); return; }
    bz.phase = 'resolve';
    if (b.state.owner[m.idx] !== m.owner || !b.state.canTap(m.side, m.idx)) {
      bz.queue.shift();
      this._blitzMarks();
      var text = m.clash ? (m.side === 'blue' ? 'Same cell, bot was first' : 'Same cell, you were first') : 'Lost it';
      this._blitzSay(text, m.side);
      if (m.clash) this._blitzSetLabel(text);
      if (bz.queue.length) this._blitzLater(this._blitzRunNext, CFG.GAP_MS + 300);
      else this._blitzLater(this._blitzFinishBeat, 300);
      return;
    }
    var before = new Uint8Array(b.state.owner);
    bz.queue.shift();
    this._blitzMarks();
    var res = this._blitzPerform(b, m.side, m.idx);
    bz.move = { side: m.side, idx: m.idx, before: before, res: res };
  };

  /** _performMove with Blitz's fast ripple chain. */
  C._blitzPerform = function (board, actor, idx) {
    var turnNo = board.turnNo;
    var res = board.state.apply(actor, idx, { chain: 'ripple', fast: true });
    if (!res) return null;
    board.turnNo++;
    board.rev++;
    board.turn = actor === 'blue' ? 'red' : 'blue';
    board.turnStartedAt = performance.now();
    board._pitch = 0;
    board.view.play(res, board.state);
    this._afterMove(board, actor, idx, res, { local: true, turnNo: turnNo });
    return res;
  };

  C._blitzAfterChain = function (mv) {
    var bz = this._blitz, st = this.boards.shared.state;
    if (!bz) return;
    var me = R.code(mv.side), captured = 0;
    for (var i = 0; i < st.owner.length; i++) {
      if (st.owner[i] === me && mv.before[i] !== me && mv.before[i] !== 0 && mv.before[i] !== GREY) captured++;
    }
    if (captured) this._blitzSay((mv.side === 'red' ? 'Bot took ' : 'Took ') + captured, mv.side);
    this._refreshScores();
    if (bz.queue.length) this._blitzLater(this._blitzRunNext, CFG.GAP_MS);
    else this._blitzFinishBeat();
  };

  C._blitzFinishBeat = function () {
    var bz = this._blitz;
    if (!bz) return;
    bz.phase = 'idle';
    bz.queue = [];
    this._blitzMarks();
    this._refreshScores();
    if (bz.pieMove) { bz.pieMove = false; this._blitzPie(); return; }
    this._blitzStartBeat();
  };

  // Pie rule: after your first move the bot takes whichever side looks better
  C._blitzPie = function () {
    var bz = this._blitz, b = this.boards.shared, st = b.state;
    var keep = material(st.owner, st.stage, st.nbs());
    var swapped = -keep > keep + 0.3;
    if (swapped) {
      for (var i = 0; i < st.owner.length; i++) {
        if (st.owner[i] === YOU) st.owner[i] = BOT;
        else if (st.owner[i] === BOT) st.owner[i] = YOU;
      }
      b.view.syncFrom(st);
      this._refreshScores();
    }
    this._blitzSetLabel(swapped ? 'The bot took your side!' : 'The bot kept its side');
    this._blitzSay(swapped ? 'Swapped!' : 'Kept', 'red');
    // Whoever did not make the first move goes first next
    bz.n = swapped ? 0 : 1;
    this._blitzLater(this._blitzStartBeat, CFG.PIE_MS);
  };

  // ── Board label and tint ────────────────────────────────────────────────
  var origLabels = C._updateBoardLabels;
  C._updateBoardLabels = function (now, force) {
    var b = this.boards && this.boards.shared;
    if (!(this._blitzMatch && this._blitz && this.matchActive && this.matchState === 'PLAYING' && b && b.label)) {
      return origLabels.apply(this, arguments);
    }
    if (force) b.label.last = '';
    var NEUTRAL = '#8a9bb0';
    var started = this._blitz.n > 0 || this._blitz.pieMove;
    var segs = [
      { t: String(this.modes.scores.blue | 0), c: this._sideColorCss('blue') },
      { t: '  ·  ', c: NEUTRAL },
      { t: String(this.modes.scores.red | 0), c: this._sideColorCss('red') }
    ];
    if (started) segs.push({ t: '   ' + fmtTime(Date.now() - (this.modes.matchStart || Date.now())), c: NEUTRAL });
    var ph = this._blitz.phase;
    var color = ph === 'pick' ? this._sideColorCss(this._blitz.first)
      : (ph === 'wait' || ph === 'place' ? this._sideColorCss('blue') : '#9fb3c8');
    this._drawLabel(b.label, [this._blitz.label.toUpperCase(), segs], color);
  };
  function fmtTime(ms) {
    var s = Math.floor(Math.max(0, ms) / 1000);
    return ('0' + Math.floor(s / 60)).slice(-2) + ':' + ('0' + (s % 60)).slice(-2);
  }

  var origTint = C._updateTurnTint;
  C._updateTurnTint = function () {
    if (!(this._blitzMatch && this._blitz && this.matchActive)) return origTint.apply(this, arguments);
    var b = this.boards.shared, bz = this._blitz;
    // Rim: whoever moves first while you pick, the mover while a move lands, dim while picks show
    var side = bz.phase === 'pick' ? bz.first : (bz.phase === 'resolve' && bz.move ? bz.move.side
      : (bz.phase === 'reveal' ? null : 'blue'));
    b.view.setTurnColor(R.code('blue'));   // empty dots: where you can pick
    b.view.setRim(side ? R.code(side) : null, 0);
    if (this._envGroup && this._envGroup.userData.setRimColor) this._envGroup.userData.setRimColor(b.view._rimTarget);
  };

  // The Menu pill under the field moves down below the beat panel during Blitz
  var origFootPos = C._footPos;
  if (origFootPos) {
    C._footPos = function (side) {
      var p = origFootPos.apply(this, arguments);
      if (this._blitzMatch && this._blitz && this.matchActive) p.y -= (global.DotBoard && global.DotBoard.View && global.DotBoard.View.BEAT_PANEL_H) || 0.085;
      return p;
    };
  }

  // ── Options card (flat Blitz options view) ──────────────────────────────
  var origStart = C.startOfflineBotMatch;
  C.startOfflineBotMatch = function (o) {
    if (this.level === -1 && !(o && o.skipBlitzCard) && !global.isMultiplayer && !global.isMobileSpectator &&
      !(global.StacksLobby && global.StacksLobby.isHost)) {
      this._showBlitzOptions();
      return;
    }
    return origStart.apply(this, arguments);
  };

  C._showBlitzOptions = function () {
    if (!this._uiReady) this._uiInit();
    if (!this._blitzCard) {
      this._blitzCard = this._uiCard('blitz', 0.5, 0.52, this._drawBlitzCard.bind(this), this._onBlitzCard.bind(this));
    }
    this._blitzCardOpts = loadOptions();
    if (this._endCard) this._uiHide(this._endCard);
    this._uiShow(this._blitzCard, this._uiFrontPos(0.03));
  };

  var ROWS = [
    { key: 'opening', label: 'Opening' },
    { key: 'board', label: 'Board' },
    { key: 'fill', label: 'Pre-filled', when: function (o) { return o.board === 'prefilled'; } },
    { key: 'pie', label: 'Pie rule' },
    { key: 'handicap', label: 'Head start' }
  ];

  C._drawBlitzCard = function (ctx, card) {
    var U = global.DotUI, W = card.cw, pink = this._sideColorCss('blue');
    var o = this._blitzCardOpts || loadOptions();
    this._uiPanel(ctx, card);
    ctx.textAlign = 'center';
    ctx.fillStyle = pink;
    ctx.font = '700 66px ' + U.FONT;
    ctx.fillText('Blitz', W / 2, 88);
    ctx.fillStyle = '#b4c8c8';
    ctx.font = '400 27px ' + U.FONT;
    ctx.fillText('Both pick a cell each beat, then the moves land in turn.', W / 2, 140);
    var y = 190, rowH = 78;
    ROWS.forEach(function (r) {
      if (r.when && !r.when(o)) return;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 38px ' + U.FONT;
      ctx.fillText(r.label, 70, y + 34);
      ctx.textAlign = 'center';
      this._uiButton(ctx, card, { id: 'opt-' + r.key, x: W - 70 - 300, y: y, w: 300, h: 66,
        label: NAMES[r.key][String(o[r.key])], size: 34 });
      y += rowH;
    }, this);
    var by = card.ch - 128;
    this._uiButton(ctx, card, { id: 'close', x: 70, y: by, w: 200, h: 80, label: 'Close', size: 36 });
    this._uiButton(ctx, card, { id: 'play', x: W - 70 - 340, y: by, w: 340, h: 80, label: 'Play Blitz', icon: 'bolt', primary: true, size: 40 });
  };

  C._onBlitzCard = function (id) {
    var o = this._blitzCardOpts || loadOptions();
    if (id.indexOf('opt-') === 0) {
      var key = id.slice(4), list = VALUES[key];
      var k = list.indexOf(o[key]);
      o[key] = list[(k + 1) % list.length];
      this._blitzCardOpts = o;
      saveOptions(o);
      this._blitzCard.dirty = true;
      this._sfx('rotate', { volume: 0.2 });
      return;
    }
    this._uiHide(this._blitzCard);
    if (id === 'play') {
      saveOptions(o);
      if (this.level !== -1) this.setLevel(-1);
      if (this.matchActive && !this._dualBotPreview) this.onMatchEnded({ cancelled: true, voluntary: true });
      this.startOfflineBotMatch({ skipBlitzCard: true });
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
