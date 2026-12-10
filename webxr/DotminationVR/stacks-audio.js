// stacks-audio.js — music + SFX (copied from StacksVR, DodgeVR sound-manager pattern).
// DotminationVR adds ping(): one pitched hit of the original Dotmination sound per burst.
// Line-clear uses Web Audio (Dotmination Howler pattern) — A-Frame sound pools
// were silently failing / still tied to the old explosion asset.
(function (global) {
  'use strict';

  var _unlocked = false;
  var _fadeTickers = {};
  var _clearBuf = null;
  var _clearBufLoading = null;
  var CLEAR_URL = 'audio/dotmination-clear.mp3';

  function el(id) {
    return document.getElementById(id);
  }

  function soundComp(node) {
    return node && node.components && node.components.sound;
  }

  function getAudioCtx() {
    var scene = document.querySelector('a-scene');
    var ctx = scene && scene.audioListener && scene.audioListener.context;
    if (!ctx && scene && scene.audioContext) ctx = scene.audioContext;
    if (!ctx && global.AudioContext) {
      try { ctx = new AudioContext(); } catch (e) { /* ignore */ }
    }
    return ctx || null;
  }

  function setVolume(node, vol) {
    var sc = soundComp(node);
    if (!sc || !sc.pool || !sc.pool.children) return;
    for (var i = 0; i < sc.pool.children.length; i++) {
      sc.pool.children[i].setVolume(vol);
    }
  }

  function setPlaybackRate(node, rate) {
    var sc = soundComp(node);
    if (!sc || !sc.pool || !sc.pool.children) return;
    var r = (rate != null && isFinite(rate)) ? Math.max(0.4, Math.min(2.5, rate)) : 1;
    for (var i = 0; i < sc.pool.children.length; i++) {
      var child = sc.pool.children[i];
      if (child && typeof child.setPlaybackRate === 'function') {
        try { child.setPlaybackRate(r); } catch (e) { /* ignore */ }
      }
    }
  }

  function isPlaying(node) {
    var sc = soundComp(node);
    if (!sc || !sc.pool || !sc.pool.children) return false;
    for (var i = 0; i < sc.pool.children.length; i++) {
      if (sc.pool.children[i].isPlaying) return true;
    }
    return false;
  }

  function ensureClearBuffer() {
    if (_clearBuf) return Promise.resolve(_clearBuf);
    if (_clearBufLoading) return _clearBufLoading;
    var ctx = getAudioCtx();
    if (!ctx || typeof fetch !== 'function') {
      return Promise.reject(new Error('no audio ctx'));
    }
    _clearBufLoading = fetch(CLEAR_URL, { cache: 'force-cache' })
      .then(function (res) {
        if (!res.ok) throw new Error('clear fetch ' + res.status);
        return res.arrayBuffer();
      })
      .then(function (ab) {
        return new Promise(function (resolve, reject) {
          ctx.decodeAudioData(ab.slice(0), resolve, reject);
        });
      })
      .then(function (buf) {
        _clearBuf = buf;
        _clearBufLoading = null;
        return buf;
      })
      .catch(function (err) {
        _clearBufLoading = null;
        console.warn('[StacksAudio] clear buffer load failed', err);
        throw err;
      });
    return _clearBufLoading;
  }

  // Dotmination showIncrementAnimation / chainReactionCounter:
  // each overtake plays one sonar at basePitch + i * pitchStep, then counter++.
  // Classic chain steps use ~0.1s delayedCall between increments.
  var CLEAR_BASE_PITCH = 1.0;
  var CLEAR_PITCH_STEP = 0.05;
  var CLEAR_STEP_S = 0.1;
  var CLEAR_MAX_TONES = 8;

  /**
   * Play Dotmination-style rising sequence: 1 line → pitch 0 only;
   * 2 lines → pitch 0 then pitch 1; etc. Never a single "final" pitch alone.
   */
  function playClearChime(layers, volume) {
    if (AudioApi.sfxEnabled === false) return;
    resumeCtx();
    var ctx = getAudioCtx();
    if (!ctx) return;
    var n = Math.max(1, Math.min(CLEAR_MAX_TONES, layers | 0));
    var vol = volume != null ? volume : 0.45;

    function fireSequence(buf) {
      try {
        if (ctx.state === 'suspended') ctx.resume();
        var t0 = ctx.currentTime;
        for (var i = 0; i < n; i++) {
          var rate = CLEAR_BASE_PITCH + i * CLEAR_PITCH_STEP;
          var src = ctx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = rate;
          var gain = ctx.createGain();
          gain.gain.value = vol;
          src.connect(gain);
          gain.connect(ctx.destination);
          src.start(t0 + i * CLEAR_STEP_S);
        }
      } catch (e) {
        console.warn('[StacksAudio] clearChime play failed', e);
      }
    }

    function fireSequenceFallback() {
      // A-Frame path: schedule each tone (no recurse into clearChime)
      var node = el('sfx-clear');
      var sc = soundComp(node);
      if (!sc) return;
      var i = 0;
      function step() {
        if (i >= n) return;
        try {
          setVolume(node, vol);
          setPlaybackRate(node, CLEAR_BASE_PITCH + i * CLEAR_PITCH_STEP);
          sc.stopSound();
          sc.playSound();
        } catch (e2) { /* ignore */ }
        i++;
        if (i < n) setTimeout(step, CLEAR_STEP_S * 1000);
      }
      step();
    }

    if (_clearBuf) {
      fireSequence(_clearBuf);
      return;
    }
    ensureClearBuffer().then(fireSequence).catch(fireSequenceFallback);
  }

  function fadeSound(node, fromVol, toVol, durationMs, onDone) {
    if (!node || !node.id) return;
    if (_fadeTickers[node.id]) clearInterval(_fadeTickers[node.id]);
    var steps = 24;
    var stepMs = Math.max(16, (durationMs || 1200) / steps);
    var current = fromVol;
    var delta = (toVol - fromVol) / steps;
    var count = 0;
    _fadeTickers[node.id] = setInterval(function () {
      count++;
      current += delta;
      if (count >= steps) {
        current = toVol;
        clearInterval(_fadeTickers[node.id]);
        delete _fadeTickers[node.id];
        if (onDone) onDone();
      }
      setVolume(node, Math.max(0, current));
    }, stepMs);
  }

  function resumeCtx() {
    var scene = document.querySelector('a-scene');
    var ctx = scene && scene.audioListener && scene.audioListener.context;
    if (!ctx && scene && scene.audioContext) ctx = scene.audioContext;
    if (ctx && ctx.state === 'suspended') {
      try { ctx.resume(); } catch (e) { /* ignore */ }
    }
  }

  var STORAGE_KEY = 'dotminationvr-music-enabled';

  function loadMusicPref() {
    try {
      var v = localStorage.getItem(STORAGE_KEY);
      if (v === '0' || v === 'false') return false;
      if (v === '1' || v === 'true') return true;
    } catch (e) { /* ignore */ }
    return true;
  }

  function saveMusicPref(on) {
    try { localStorage.setItem(STORAGE_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  function stopAllMusic() {
    if (global.StacksAudio) global.StacksAudio._savePosition();
    ['sfx-bg-music', 'sfx-match-music'].forEach(function (id) {
      if (_fadeTickers[id]) {
        clearInterval(_fadeTickers[id]);
        delete _fadeTickers[id];
      }
      var node = el(id);
      var sc = soundComp(node);
      if (sc) {
        try { sc.stopSound(); } catch (e) { /* ignore */ }
      }
      setVolume(node, 0);
    });
  }

  // ── Match songs (SETTINGS → SONG). Tempo / first beat / key measured from the files,
  // so DYNAMIC can put the chain notes on the beat and in key.
  //   scale = semitones above the key's root; the ping sample itself is a C.
  var SONGS = {
    original: { url: 'audio/match-music.mp3', bpm: 130, beat0: 0.471, root: 0, scale: [0, 2, 4, 7, 9], vol: 0.07, bars: 56 },      // C / F major
    reflections: { url: 'audio/reflections.mp3', bpm: 125, beat0: 0.247, root: 2, scale: [0, 3, 5, 7, 10], vol: 0.085, bars: 111 }, // Amaksi, Reflections: D minor (1.8 dB quieter, so a bit more)
    // Same measurements (beat comb, chroma, EBU R128 loudness matched to the original at -7.1 LUFS):
    machina: { url: 'audio/machina.mp3', bpm: 80, beat0: 0.451, root: 7, scale: [0, 3, 5, 7, 10], vol: 0.124, bars: 52 },          // Tobias Voigt, Machina: Bb major / G minor, -12.1 LUFS
    'beast-phonk': { url: 'audio/beast-phonk.mp3', bpm: 155, beat0: 0.395, root: 0, scale: [0, 2, 5, 7, 9], vol: 0.071, bars: 88 },   // Amaksi, Beast Phonk: C (no 3rd), -7.2 LUFS
    'unleashed-fury': { url: 'audio/unleashed-fury.mp3', bpm: 86, beat0: 0.703, root: 2, scale: [0, 3, 5, 7, 10], vol: 0.079, bars: 34 } // Amaksi, Unleashed Fury: D minor, -8.1 LUFS
  };
  var SONG_NAMES = Object.keys(SONGS);
  // MIX (the default): every song plays to its own end, then the next one starts (shuffled, never the
  // same one twice in a row), so the music never loops on one song.
  var _mixHistory = [];
  function pickNextSong(cur) {
    var pool = SONG_NAMES.filter(function (n) { return n !== cur && _mixHistory.indexOf(n) < 0; });
    if (!pool.length) pool = SONG_NAMES.filter(function (n) { return n !== cur; });
    return pool[Math.floor(Math.random() * pool.length)];
  }
  // DYNAMIC loops the song on whole bars from its first beat, so the beat grid never jumps:
  // match-music fades out at ~104 s (then 2 s of silence) → 56 bars; Reflections → 111 bars (outro into intro).
  Object.keys(SONGS).forEach(function (k) {
    var sg = SONGS[k];
    sg.loopStart = sg.beat0;
    sg.loopEnd = sg.beat0 + sg.bars * 4 * 60 / sg.bpm;
  });
  var POS_KEY = 'dotminationvr.songpos.v1';   // DYNAMIC: where each song was, so a reload carries on from there
  function loadPositions() { try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}') || {}; } catch (e) { return {}; } }
  // v2: a song picked before MIX existed (one song, looping) is not carried over, so everyone starts on MIX
  var SONG_KEY = 'dotminationvr.song.v2';
  var DYN_KEY = 'dotminationvr.dynamic.v1';
  function loadPref(key, ok, dflt) {
    try { var v = localStorage.getItem(key); return ok.indexOf(v) >= 0 ? v : dflt; } catch (e) { return dflt; }
  }
  function savePref(key, v) { try { localStorage.setItem(key, v); } catch (e) { /* storage blocked */ } }

  /** The THREE.Audio of the match bed that is playing (A-Frame sound pool child). */
  /** Start position for the next play of a sound's pool (DYNAMIC resumes mid-song; the rest starts at 0). */
  function setStartOffset(node, pos) {
    var sc = soundComp(node);
    if (!sc || !sc.pool) return;
    sc.pool.children.forEach(function (a) { a.offset = pos || 0; a._progress = 0; });
  }

  function playingChild(node) {
    var sc = soundComp(node);
    if (!sc || !sc.pool || !sc.pool.children) return null;
    for (var i = 0; i < sc.pool.children.length; i++) if (sc.pool.children[i].isPlaying) return sc.pool.children[i];
    return null;
  }

  // The match bed's audio is loaded here, not by the page: only the chosen song is ever put in.
  // (Before, the page preloaded match-music.mp3 while the saved song loaded too: whichever finished
  // last won, so after a restart the Quest could play the old song though Reflections was chosen.)
  var _songBufs = {}, _songLoading = {};
  function bedCtx() {
    var T = global.THREE || (global.AFRAME && global.AFRAME.THREE);
    try { if (T && T.AudioContext && T.AudioContext.getContext) return T.AudioContext.getContext(); } catch (e) { /* ignore */ }
    return getAudioCtx();
  }
  // Songs STREAM through an <audio> element instead of being decoded whole with decodeAudioData:
  // a whole song decodes to 60-80 MB of PCM and blocked frames for ~20 ms even on a laptop, on every
  // song change (MIX changes song every 1-3 min) -> FPS drops on Quest. The media pipeline decodes a
  // few ms at a time. A "buffer" here is a small handle { url, duration }.
  function loadSongBuffer(name) {
    if (_songBufs[name]) return Promise.resolve(_songBufs[name]);
    if (_songLoading[name]) return _songLoading[name];
    _songLoading[name] = new Promise(function (res, rej) {
      var probe = new Audio();
      probe.preload = 'metadata';
      var done = function (ok) {
        probe.onloadedmetadata = probe.onerror = null;
        if (!ok) { delete _songLoading[name]; rej(new Error('song ' + name)); return; }
        var h = { url: SONGS[name].url, duration: probe.duration || 0, name: name };
        probe.removeAttribute('src'); try { probe.load(); } catch (e) { /* ignore */ }
        _songBufs[name] = h; delete _songLoading[name]; res(h);
      };
      probe.onloadedmetadata = function () { done(true); };
      probe.onerror = function () { done(false); };
      probe.src = SONGS[name].url;
    });
    return _songLoading[name];
  }

  /** Stands in for the bed's THREE.Audio (same fields / methods A-Frame's sound component and this file use). */
  function makeStreamVoice(sc) {
    var T = global.THREE || (global.AFRAME && global.AFRAME.THREE);
    var ctx = sc.listener.context;
    var v = new T.Object3D();
    var media = new Audio();
    media.preload = 'auto';
    var src = ctx.createMediaElementSource(media);
    var gain = ctx.createGain();
    var out = sc.listener.getInput();
    var filter = null;
    src.connect(gain); gain.connect(out);
    v.type = 'StreamAudio';
    v._stream = media;
    v.context = ctx;
    v.buffer = null;                         // song handle
    v.source = { buffer: true };             // A-Frame's stopSound only stops voices that have a source
    v.isPlaying = false; v.isPaused = false;
    v.loop = false; v.loopStart = 0; v.loopEnd = 0;
    v.offset = 0; v._progress = 0; v._startedAt = null; v.playbackRate = 1;
    v.setBuffer = function (h) {
      v.buffer = h;
      if (h && media.getAttribute('src') !== h.url) media.src = h.url;
      return v;
    };
    v.play = function () {
      if (!v.buffer) return v;
      try { media.currentTime = v.offset || 0; } catch (e) { /* ignore */ }
      media.loop = v.loop && !(v.loopEnd > 0);
      var pr = media.play(); if (pr && pr.catch) pr.catch(function () { /* autoplay gate */ });
      v.isPlaying = true; v._startedAt = ctx.currentTime;
      return v;
    };
    v.stop = function () { media.pause(); v.isPlaying = false; v._progress = 0; return v; };
    v.pause = function () { media.pause(); v.isPlaying = false; return v; };
    v.setLoop = function (on) { v.loop = !!on; media.loop = v.loop && !(v.loopEnd > 0); return v; };
    v.setVolume = function (x) { gain.gain.setTargetAtTime(x, ctx.currentTime, 0.01); return v; };
    v.getVolume = function () { return gain.gain.value; };
    v.setPlaybackRate = function (r) { v.playbackRate = r; media.playbackRate = r; return v; };
    v.setFilter = function (f) {
      gain.disconnect();
      if (filter) { try { filter.disconnect(); } catch (e) { /* ignore */ } }
      filter = f;
      if (f) { gain.connect(f); f.connect(out); } else gain.connect(out);
      return v;
    };
    v.getFilter = function () { return filter; };
    v.streamPos = function () { return media.currentTime; };
    // DYNAMIC loops on whole bars (loopStart / loopEnd inside the file)
    setInterval(function () {
      if (!v.isPlaying || !v.loop || !(v.loopEnd > 0)) return;
      var t = media.currentTime;
      if (t >= v.loopEnd - 0.02) { try { media.currentTime = v.loopStart + Math.max(0, t - v.loopEnd); } catch (e) { /* ignore */ } }
    }, 20);
    media.addEventListener('ended', function () {
      if (v.loop) return;
      v.isPlaying = false;
      if (v.onEnded) v.onEnded();
    });
    return v;
  }

  /** The page gives the bed no src, so A-Frame doesn't build its players: build them here. */
  function ensureBedPool() {
    var sc = soundComp(el('sfx-match-music'));
    if (!sc) return null;
    if (!sc.pool || !sc.pool.children || !sc.pool.children.length) {
      if (!sc.el.sceneEl || !sc.el.sceneEl.hasLoaded) return null;
      sc.setupSound();
      var onEnded = sc.pool.children[0] && sc.pool.children[0].onEnded;
      while (sc.pool.children.length) sc.pool.remove(sc.pool.children[0]);
      var voice = makeStreamVoice(sc);
      voice.onEnded = onEnded;
      sc.pool.add(voice);
      sc.pool.children.forEach(function (a) { a.setLoop(true); a.setVolume(0); });
    }
    return sc;
  }

  /** Keep at most the playing song and the next one decoded (a decoded song is ~50 MB on the Quest). */
  function dropBuffersExcept(keep) {
    Object.keys(_songBufs).forEach(function (n) { if (keep.indexOf(n) < 0) delete _songBufs[n]; });
  }

  /** Resolves once the chosen song's buffer is in the match bed (stops the bed if it held another). */
  function bedReady() {
    var name = AudioApi.song;
    return loadSongBuffer(name).then(function (buf) {
      var sc = ensureBedPool();
      if (!sc || AudioApi.song !== name) throw new Error('stale');
      sc.pool.children.forEach(function (a) {
        if (a.buffer === buf) return;
        if (a.isPlaying) { try { a.stop(); } catch (e) { /* ignore */ } }
        a.setBuffer(buf);
      });
      sc.loaded = true;
      applyLoopMode();
      if (AudioApi.choice === 'mix') {                  // fetch the next one early: no gap when this one ends
        if (!AudioApi._next || AudioApi._next === name) AudioApi._next = pickNextSong(name);
        dropBuffersExcept([name, AudioApi._next]);
        loadSongBuffer(AudioApi._next).catch(function () { /* offline: picked again at the end */ });
      } else dropBuffersExcept([name]);
      return buf;
    });
  }
  function bedHasSong() {
    var sc = soundComp(el('sfx-match-music'));
    var buf = _songBufs[AudioApi.song];
    return !!(buf && sc && sc.pool && sc.pool.children.length && sc.pool.children.every(function (a) { return a.buffer === buf; }));
  }

  /** One chosen song loops (DYNAMIC: on whole bars); MIX plays each song through to its end. */
  function applyLoopMode() {
    var sc = soundComp(el('sfx-match-music'));
    if (!sc || !sc.pool) return;
    var song = SONGS[AudioApi.song] || SONGS.original;
    var loop = AudioApi.choice !== 'mix';
    sc.pool.children.forEach(function (a) {
      a.loopStart = AudioApi.dynamic ? song.loopStart : 0;
      a.loopEnd = AudioApi.dynamic ? song.loopEnd : 0;
      if (a.loop !== loop) a.setLoop(loop);
    });
  }

  var _slotCount = {};   // ping count per 16th-note slot (a big chain doesn't stack 10 notes on one tick)

  var AudioApi = {
    // Keep beds under dialogue/SFX — users reported prior 0.28/0.32 as too loud
    bgVol: 0.06,
    matchVol: 0.07,
    choice: loadPref(SONG_KEY, SONG_NAMES.concat(['mix']), 'mix'),   // SETTINGS → SONG: 'mix' or one song
    song: null,                                                         // the song in the bed now
    dynamic: loadPref(DYN_KEY, ['1', '0'], '0') === '1',
    _intensity: 1,

    getSong: function () { return AudioApi.choice; },
    getPlaying: function () { return AudioApi.song; },
    songNames: function () { return SONG_NAMES.slice(); },
    isDynamic: function () { return !!AudioApi.dynamic; },

    /** SETTINGS → SONG: 'mix' or one song. Switching to MIX keeps the song that is playing. */
    setSong: function (name) {
      if (name !== 'mix' && !SONGS[name]) name = 'mix';
      AudioApi.choice = name;
      savePref(SONG_KEY, name);
      if (name === 'mix') {
        AudioApi._next = null;
        if (bedHasSong()) { bedReady().catch(function () {}); AudioApi._savePosition(); return; }
        name = AudioApi.song || pickNextSong(null);
      }
      AudioApi._switchTo(name);
    },

    /** Put another song in the bed; starts it (from where it was) if music is playing. */
    _switchTo: function (name, fromTop) {
      if (name === AudioApi.song && bedHasSong()) { applyLoopMode(); return; }
      var mm = el('sfx-match-music');
      var wasOn = AudioApi.isMusicEnabled() && _unlocked && (AudioApi.dynamic || !!global._stacksMatchMusic);
      if (AudioApi.song) AudioApi._savePosition();
      AudioApi.song = name;
      AudioApi.matchVol = SONGS[name].vol;
      if (fromTop) { var all = loadPositions(); all[name] = 0; try { localStorage.setItem(POS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ } }
      AudioApi._savePosition(true);
      if (mm && soundComp(mm)) { try { soundComp(mm).stopSound(); } catch (e) { /* ignore */ } }
      bedReady().then(function () {
        if (!wasOn || !AudioApi.isMusicEnabled()) return;
        if (AudioApi.dynamic) AudioApi._dynBed();
        else if (global._stacksMatchMusic) AudioApi.toMatch();
      }).catch(function () { /* stale / offline */ });
    },

    /** MIX: the song played to its end: on to the next one. */
    _songEnded: function () {
      if (AudioApi.choice !== 'mix' || !AudioApi.song) return;
      _mixHistory.push(AudioApi.song); if (_mixHistory.length > 2) _mixHistory.shift();
      var all = loadPositions(); all[AudioApi.song] = 0;     // finished: next time from the top
      try { localStorage.setItem(POS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
      var next = AudioApi._next && AudioApi._next !== AudioApi.song ? AudioApi._next : pickNextSong(AudioApi.song);
      AudioApi._next = null;
      AudioApi.song = null;                                   // (nothing to save for the finished one)
      var mm = el('sfx-match-music');
      var playing = AudioApi.isMusicEnabled() && (AudioApi.dynamic || !!global._stacksMatchMusic);
      AudioApi.song = next;
      AudioApi.matchVol = SONGS[next].vol;
      all = loadPositions(); all[next] = 0; all._mix = next;
      try { localStorage.setItem(POS_KEY, JSON.stringify(all)); } catch (e) { /* ignore */ }
      bedReady().then(function () {
        if (!playing || !AudioApi.isMusicEnabled() || isPlaying(mm)) return;
        setStartOffset(mm, 0);
        setVolume(mm, AudioApi.matchVol);                     // the new song brings its own intro
        try { soundComp(mm).playSound(); } catch (e) { /* ignore */ }
        AudioApi._applyFilter(true);
      }).catch(function () {});
    },

    setDynamic: function (on) {
      AudioApi.dynamic = !!on;
      savePref(DYN_KEY, on ? '1' : '0');
      AudioApi.setIntensity(1, true);
      applyLoopMode();
      if (!AudioApi.isMusicEnabled() || !_unlocked) return;
      if (on) AudioApi._dynBed();
      else if (global._stacksMatchMusic) { var bg = el('sfx-bg-music'); if (bg && isPlaying(bg)) fadeSound(bg, AudioApi.bgVol, 0, 900); }
      else AudioApi.toIdle();
    },

    /**
     * DYNAMIC: one song runs through menu and matches. It's never restarted between matches
     * (only muffled / opened by setIntensity) and picks up where it was after a reload.
     */
    _dynBed: function () {
      var bg = el('sfx-bg-music');
      var mm = el('sfx-match-music');
      var sc = soundComp(mm);
      if (!sc || !sc.pool || !sc.pool.children) return;
      if (bg && isPlaying(bg)) {
        fadeSound(bg, AudioApi.bgVol, 0, 1500, function () { var b = soundComp(bg); if (b && AudioApi.dynamic) { try { b.stopSound(); } catch (e) { /* ignore */ } } });
      }
      var song = SONGS[AudioApi.song] || SONGS.original;
      applyLoopMode();
      if (!isPlaying(mm)) {
        if (!bedHasSong()) {   // chosen song not in yet: start once it is
          bedReady().then(function () { if (AudioApi.dynamic && AudioApi.isMusicEnabled() && !isPlaying(mm)) AudioApi._dynBed(); }).catch(function () {});
          return;
        }
        setStartOffset(mm, AudioApi._resumePos());
        setVolume(mm, 0);
        try { sc.playSound(); } catch (e2) { /* ignore */ }
        AudioApi._applyFilter(true);
        fadeSound(mm, 0, AudioApi.matchVol, 2500);
      } else {
        // already running (maybe mid fade-out from a non-dynamic toIdle): bring it back to full level
        var a = playingChild(mm);
        var cur = a && a.getVolume ? a.getVolume() : AudioApi.matchVol;
        if (_fadeTickers[mm.id] || Math.abs(cur - AudioApi.matchVol) > 0.001) fadeSound(mm, cur, AudioApi.matchVol, 1200);
      }
    },

    _savePosition: function (onlyCurrent) {
      if (!AudioApi.song) return;
      var clk = onlyCurrent ? null : AudioApi.songClock();
      var all = loadPositions();
      if (clk) all[AudioApi.song] = Math.round(clk.pos * 100) / 100;
      if (AudioApi.choice === 'mix') all._mix = AudioApi.song;
      try { localStorage.setItem(POS_KEY, JSON.stringify(all)); } catch (e) { /* storage blocked */ }
    },

    /** Where to start the bed: DYNAMIC and MIX carry on where the song was; a single song in a match starts at the top. */
    _resumePos: function () {
      if (!AudioApi.dynamic && AudioApi.choice !== 'mix') return 0;
      var song = SONGS[AudioApi.song] || SONGS.original;
      var pos = +loadPositions()[AudioApi.song] || 0;
      var buf = _songBufs[AudioApi.song];
      var end = AudioApi.choice === 'mix' ? (buf ? buf.duration : song.loopEnd) - 1 : song.loopEnd;   // MIX plays to the file's end
      return pos >= 0 && pos < end ? pos : 0;
    },

    /** Where the match song is now: { pos (s in the file), at (ctx time) } or null if it isn't playing. */
    songClock: function () {
      var a = playingChild(el('sfx-match-music'));
      if (!a || !a.buffer || !a.context || a._startedAt == null) return null;
      var at = a.context.currentTime;
      var pos = a.streamPos ? a.streamPos() : (at - a._startedAt) * (a.playbackRate || 1) + (a._progress || 0) + (a.offset || 0);
      var d = a.buffer.duration;
      var ls = a.loopStart || 0, le = a.loopEnd > 0 ? Math.min(a.loopEnd, d) : d;
      if (a.loop && le > ls && pos >= le) pos = ls + ((pos - ls) % (le - ls));
      return { pos: pos, at: at, ctx: a.context };
    },

    /**
     * DYNAMIC chain note: the k-th note of this move walks up the song's scale (two octaves,
     * then back down), and starts on the next 16th note of the song so it plays along.
     */
    musicalPing: function (k, volume) {
      if (AudioApi.sfxEnabled === false) return;
      var song = SONGS[AudioApi.song] || SONGS.original;
      var len = song.scale.length, span = len * 2;           // two octaves of the scale
      var w = k % (span * 2);
      var step = w <= span ? w : span * 2 - w;                // up, then back down
      var semis = song.root + song.scale[step % len] + 12 * Math.floor(step / len);
      var rate = Math.pow(2, semis / 12);
      var clk = AudioApi.songClock();
      var when = 0;
      if (clk) {
        var grid = 60 / song.bpm / 4;
        var slot = Math.ceil((clk.pos - song.beat0) / grid - 0.02);
        var tGrid = song.beat0 + slot * grid;
        when = clk.at + Math.max(0, tGrid - clk.pos);
        var key = Math.round(when * 1000);                     // this tick in audio-clock ms
        if (Object.keys(_slotCount).length > 64) _slotCount = {};
        _slotCount[key] = (_slotCount[key] || 0) + 1;
        if (_slotCount[key] > 3) return;                       // already a chord on this tick
      }
      AudioApi.ping(rate, volume, when);
    },

    /** DYNAMIC: 0 = muffled (calm), 1 = full song. The match bed opens up as the match heats up. */
    setIntensity: function (x, instant) {
      x = AudioApi.dynamic ? Math.max(0, Math.min(1, x)) : 1;
      var closing = x < AudioApi._intensity - 0.001;
      AudioApi._intensity = x;
      AudioApi._applyFilter(instant, closing ? 1.6 : 0.35);   // settles down slowly, opens up quickly
    },

    _applyFilter: function (instant, tau) {
      var mm = el('sfx-match-music');
      var sc = soundComp(mm);
      if (!sc || !sc.pool || !sc.pool.children) return;
      var ctx = getAudioCtx();
      if (!ctx) return;
      var freq = 380 * Math.pow(2, AudioApi._intensity * 5.85);   // ~380 Hz .. ~22 kHz
      for (var i = 0; i < sc.pool.children.length; i++) {
        var a = sc.pool.children[i];
        if (!a._dotLowpass) {
          try {
            var f = ctx.createBiquadFilter();
            f.type = 'lowpass';
            f.Q.value = 0.9;
            f.frequency.value = freq;
            a.setFilter(f);
            a._dotLowpass = f;
          } catch (e) { continue; }
        }
        var fq = a._dotLowpass.frequency;
        if (instant) fq.setValueAtTime(freq, ctx.currentTime);
        else fq.setTargetAtTime(freq, ctx.currentTime, tau || 0.35);
      }
    },
    sfxEnabled: true,
    musicEnabled: loadMusicPref(),

    isMusicEnabled: function () {
      return AudioApi.musicEnabled !== false && global._musicEnabled !== false;
    },

    setMusicEnabled: function (on) {
      on = !!on;
      AudioApi.musicEnabled = on;
      global._musicEnabled = on;
      saveMusicPref(on);
      if (!on) {
        stopAllMusic();
        return;
      }
      // Resume whichever bed fits current state
      AudioApi.unlock();
      if (global._stacksMatchMusic) AudioApi.toMatch();
      else AudioApi.toIdle();
    },

    toggleMusic: function () {
      AudioApi.setMusicEnabled(!AudioApi.isMusicEnabled());
      return AudioApi.isMusicEnabled();
    },

    unlock: function () {
      resumeCtx();
      if (_unlocked) return;
      _unlocked = true;
      if (!AudioApi.isMusicEnabled()) return;
      if (AudioApi.dynamic) { AudioApi._dynBed(); return; }
      var bg = el('sfx-bg-music');
      if (bg && soundComp(bg) && !isPlaying(bg) && !global._stacksMatchMusic) {
        setVolume(bg, AudioApi.bgVol);
        try { soundComp(bg).playSound(); } catch (e) { /* ignore */ }
        global._bgMusicStarted = true;
      }
    },

    /**
     * Play a one-shot SFX by entity id suffix: grab, place, clear, garbage, win, ui, rotate.
     * NEVER play boom/explosion — remapped or dropped (user request, repeated).
     * opts.rate — playbackRate. opts.volume — one-shot level.
     * Prefer clearChime() for line clears — not this path.
     */
    sfx: function (name, opts) {
      opts = opts || {};
      if (AudioApi.sfxEnabled === false) return;
      if (name === 'clear') {
        playClearChime(opts.layers != null ? opts.layers : 1, opts.volume);
        return;
      }
      // Hard ban on explosion assets (boom.mp3 / attack.mp3 were the offenders)
      if (name === 'boom' || name === 'attack') {
        name = 'garbage';
      }
      // Soft thud for incoming garbage lines — place click, not a blast
      if (name === 'garbage') {
        name = 'place';
        if (opts.volume == null) opts.volume = 0.22;
        if (opts.rate == null) opts.rate = 0.85;
      }
      AudioApi.unlock();
      var node = el('sfx-' + name);
      var sc = soundComp(node);
      if (!sc) return;
      try {
        var rate = opts.rate != null ? opts.rate : 1;
        if (opts.volume != null) setVolume(node, opts.volume);
        setPlaybackRate(node, rate);
        sc.stopSound();
        sc.playSound();
        setPlaybackRate(node, rate);
      } catch (e) { /* ignore */ }
    },

    clearChime: function (layers, volume) {
      playClearChime(layers, volume);
    },

    /** Single pitched Dotmination tone (chain bursts rise in pitch). */
    ping: function (rate, volume, when) {
      if (AudioApi.sfxEnabled === false) return;
      resumeCtx();
      var ctx = getAudioCtx();
      if (!ctx) return;
      function fire(buf) {
        try {
          if (ctx.state === 'suspended') ctx.resume();
          var src = ctx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = rate || 1;
          var gain = ctx.createGain();
          gain.gain.value = volume != null ? volume : 0.35;
          src.connect(gain);
          gain.connect(ctx.destination);
          src.start(when && when > ctx.currentTime ? when : 0);
        } catch (e) { /* ignore */ }
      }
      if (_clearBuf) { fire(_clearBuf); return; }
      ensureClearBuffer().then(fire).catch(function () { /* ignore */ });
    },

    preloadClear: function () {
      resumeCtx();
      ensureClearBuffer().catch(function () { /* ignore */ });
    },

    toMatch: function () {
      if (!AudioApi.isMusicEnabled()) return;
      AudioApi.unlock();
      global._stacksMatchMusic = true;
      if (AudioApi.dynamic) { AudioApi._dynBed(); return; }   // same song carries on; the game opens it up
      var bg = el('sfx-bg-music');
      var mm = el('sfx-match-music');
      if (mm && soundComp(mm) && !bedHasSong()) {
        if (bg) fadeSound(bg, AudioApi.bgVol, 0, 1800);
        bedReady().then(function () { if (global._stacksMatchMusic && !AudioApi.dynamic && AudioApi.isMusicEnabled()) AudioApi.toMatch(); }).catch(function () {});
        return;
      }
      if (mm && soundComp(mm)) {
        if (!isPlaying(mm)) {
          setStartOffset(mm, AudioApi._resumePos());
          setVolume(mm, 0);
          try { soundComp(mm).playSound(); } catch (e) { /* ignore */ }
        }
        fadeSound(mm, 0, AudioApi.matchVol, 1800);
        AudioApi._applyFilter(true);
      }
      if (bg) fadeSound(bg, AudioApi.bgVol, 0, 1800);
    },

    toIdle: function () {
      if (!AudioApi.isMusicEnabled()) return;
      AudioApi.unlock();
      global._stacksMatchMusic = false;
      if (AudioApi.dynamic) { AudioApi._dynBed(); return; }   // no switch to the menu song: it just calms down
      var bg = el('sfx-bg-music');
      var mm = el('sfx-match-music');
      if (bg && soundComp(bg)) {
        if (!isPlaying(bg)) {
          setVolume(bg, 0);
          try { soundComp(bg).playSound(); } catch (e) { /* ignore */ }
        }
        fadeSound(bg, 0, AudioApi.bgVol, 1800);
      }
      if (mm) {
        AudioApi._savePosition();
        fadeSound(mm, AudioApi.matchVol, 0, 1800, function () {
          var sc = soundComp(mm);
          if (sc) {
            try { sc.stopSound(); } catch (e2) { /* ignore */ }
          }
        });
      }
    }
  };

  global._musicEnabled = AudioApi.musicEnabled;
  global.StacksAudio = AudioApi;

  // DYNAMIC: remember where the song is (every 3 s and when the page is hidden / closed)
  // (and MIX: which song of the mix it was)
  function keepsPlace() { return AudioApi.dynamic || AudioApi.choice === 'mix'; }
  setInterval(function () { if (keepsPlace()) AudioApi._savePosition(); }, 3000);
  document.addEventListener('visibilitychange', function () { if (keepsPlace()) AudioApi._savePosition(); });
  global.addEventListener('pagehide', function () { if (keepsPlace()) AudioApi._savePosition(); });

  // Chosen song: swap the match bed's file once the scene's sound component exists
  if (AudioApi.choice !== 'mix') AudioApi.song = AudioApi.choice;
  else { var last = loadPositions()._mix; AudioApi.song = SONGS[last] ? last : pickNextSong(null); }
  (function applySavedSong() {
    AudioApi.matchVol = (SONGS[AudioApi.song] || SONGS.original).vol;
    if (!ensureBedPool()) { setTimeout(applySavedSong, 300); return; }
    var mmEl = el('sfx-match-music');
    if (mmEl && !mmEl._dotEndHook) { mmEl._dotEndHook = true; mmEl.addEventListener('sound-ended', function () { AudioApi._songEnded(); }); }
    bedReady().catch(function () { setTimeout(applySavedSong, 2000); });
  })();

  // Unlock on first pointer / VR enter / key
  function bindUnlock() {
    var once = function () {
      AudioApi.unlock();
      window.removeEventListener('pointerdown', once);
      window.removeEventListener('keydown', once);
      window.removeEventListener('touchstart', once);
    };
    window.addEventListener('pointerdown', once);
    window.addEventListener('keydown', once);
    window.addEventListener('touchstart', once, { passive: true });
    var scene = document.querySelector('a-scene');
    if (scene) {
      scene.addEventListener('enter-vr', function () {
        AudioApi.unlock();
        AudioApi.preloadClear();
      });
      scene.addEventListener('loaded', function () {
        AudioApi.preloadClear();
        // Do NOT playSound()/pauseSound() to "warm" pools — that blasted every
        // SFX (including boom/win) on page open. Decode-only preload is enough.
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindUnlock);
  } else {
    bindUnlock();
  }
})(window);
