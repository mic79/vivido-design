// lobby.js — PeerJS lobby / queue / bot-slot / spectator shell.
// Copied from StacksVR (DodgeVR model). DotminationVR changes: peer ids/storage keys
// prefixed dotminationvr-, idle-junk toggle repurposed as the original multiplayer start type
// (startType: 'blank' | 'half'), board-size slot = bot difficulty (4 Normal, 6 Harder),
// board seed, and matchNo so the starting player alternates every match (original rematch).
(function (global) {
  'use strict';

  var Lobby = {
    peer: null,
    conn: null,
    connections: [], // host: [{ id, conn, isMobileSpectator }]
    isHost: false,
    isMultiplayer: false,
    isSpectator: false,
    isMobileSpectator: false,
    isLobbyBotMatch: false,
    myPlayerId: null,
    /** Stable host id while hosting — survives temporary myPlayerId swaps / tests */
    hostPlayerId: null,
    lobbyState: null,
    connectionState: 'idle',
    lobbyNum: 1,
    onLobbyState: null,
    onMatchStarted: null,
    onMatchEnded: null,
    onCupEvent: null,
    onCupSnapshot: null,
    onPlayerPose: null,
    onReplayMsg: null,
    onDisconnected: null
  };

  // Survives lobby teardown so offline 4×4 choice carries into a new host session
  // DotminationVR: board-size slot = bot difficulty. 4 = Normal (original default), 6 = Harder
  var preferredBoardSize = 4;
  // Original multiplayer start: 'blank' (default) or 'half' (half-filled). Host-authored + synced
  // (same plumbing as StacksVR's idle-junk toggle).
  var preferredStartType = 'blank';
  function normalizeStartType(m) {
    return m === 'half' ? 'half' : 'blank';
  }
  try {
    var storedSplit = global.localStorage && global.localStorage.getItem('dotminationvr-start-type');
    if (storedSplit) preferredStartType = normalizeStartType(storedSplit);
  } catch (e) { /* ignore */ }

  function createLobbyState() {
    return {
      players: [],
      queue: [],
      matchPlayers: { blue: null, red: null },
      matchState: 'WAITING',
      matchStartTime: 0,
      matchScore: { blue: 0, red: 0 },
      matchGameState: null,
      spectatorSlots: [null, null, null, null],
      mobileSpectatorCount: 0,
      // Playfield XZ size — 6 (classic) or 4 (compact). Host-authored; synced to all.
      boardSize: normalizeBoardSize(preferredBoardSize),
      // DUEL (false) / RUSH (true). Host-authored; synced to all.
      startType: normalizeStartType(preferredStartType)
    };
  }

  function normalizeBoardSize(size) {
    return size === 4 ? 4 : 6;
  }

  /**
   * Host (or offline) sets board size. Broadcasts lobby-state so peers/spectators match.
   * Returns false if a non-host peer tried to change it while connected.
   */
  function setBoardSize(size) {
    size = normalizeBoardSize(size);
    if (Lobby.isMultiplayer && !Lobby.isHost) return false;
    preferredBoardSize = size;
    if (!Lobby.lobbyState) Lobby.lobbyState = createLobbyState();
    if (Lobby.lobbyState.boardSize === size) {
      global.lobbyState = Lobby.lobbyState;
      return true;
    }
    Lobby.lobbyState.boardSize = size;
    global.lobbyState = Lobby.lobbyState;
    broadcastLobbyState();
    var scene = document.querySelector('a-scene');
    if (scene) scene.emit('board-size-changed', { boardSize: size });
    return true;
  }

  function getBoardSize() {
    if (Lobby.lobbyState && Lobby.lobbyState.boardSize) {
      return normalizeBoardSize(Lobby.lobbyState.boardSize);
    }
    return normalizeBoardSize(preferredBoardSize);
  }

  /** Offline/host applies locally; peer requests host so lobby-state syncs everyone. */
  function requestBoardSize(size) {
    size = normalizeBoardSize(size);
    if (!Lobby.isMultiplayer || Lobby.isHost) return setBoardSize(size);
    if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send({ type: 'board-size', size: size });
      return true;
    }
    return false;
  }

  function setStartType(on) {
    on = normalizeStartType(on);
    if (Lobby.isMultiplayer && !Lobby.isHost) return false;
    preferredStartType = on;
    try {
      if (global.localStorage) {
        global.localStorage.setItem('dotminationvr-start-type', on);
      }
    } catch (e2) { /* ignore */ }
    if (!Lobby.lobbyState) Lobby.lobbyState = createLobbyState();
    if (normalizeStartType(Lobby.lobbyState.startType) === on) {
      global.lobbyState = Lobby.lobbyState;
      return true;
    }
    Lobby.lobbyState.startType = on;
    global.lobbyState = Lobby.lobbyState;
    broadcastLobbyState();
    var scene = document.querySelector('a-scene');
    if (scene) scene.emit('start-type-changed', { startType: on });
    return true;
  }

  function getStartType() {
    if (Lobby.lobbyState && Lobby.lobbyState.startType != null) {
      return normalizeStartType(Lobby.lobbyState.startType);
    }
    return normalizeStartType(preferredStartType);
  }

  function requestStartType(on) {
    on = normalizeStartType(on);
    if (!Lobby.isMultiplayer || Lobby.isHost) return setStartType(on);
    if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send({ type: 'start-type', enabled: on });
      return true;
    }
    return false;
  }

  /** True when a PeerJS data connection is actually usable (not a zombie open=true). */
  function isConnLive(conn) {
    if (!conn) return false;
    if (!conn.open) return false;
    try {
      var pc = conn.peerConnection;
      if (pc) {
        var st = pc.connectionState || pc.iceConnectionState;
        if (st === 'failed' || st === 'closed' || st === 'disconnected') return false;
      }
    } catch (e) { /* ignore */ }
    return true;
  }

  /** Live peer ids the host still has an open data channel to (+ host self). */
  function livePlayerIds() {
    var live = {};
    if (Lobby.isHost) {
      var hid = Lobby.hostPlayerId || Lobby.myPlayerId;
      if (hid) live[hid] = true;
    }
    for (var i = 0; i < Lobby.connections.length; i++) {
      var c = Lobby.connections[i];
      if (c && c.id && isConnLive(c.conn)) live[c.id] = true;
    }
    return live;
  }

  /**
   * DodgeVR-style membership hygiene: drop queue/seat/player entries for peers
   * that are no longer connected. Fixes ghost Q:2/Q:3 after leave+rejoin.
   */
  function pruneDisconnectedPlayers() {
    if (!Lobby.isHost || !Lobby.lobbyState) return false;
    // Drop zombie PeerJS entries so livePlayerIds cannot keep ghosts forever
    var nextConns = [];
    for (var ci = 0; ci < Lobby.connections.length; ci++) {
      var ce = Lobby.connections[ci];
      if (ce && ce.id && isConnLive(ce.conn)) nextConns.push(ce);
    }
    if (nextConns.length !== Lobby.connections.length) {
      Lobby.connections = nextConns;
    }

    var live = livePlayerIds();
    var changed = false;
    var ls = Lobby.lobbyState;

    var nextPlayers = (ls.players || []).filter(function (p) { return p && live[p.id]; });
    if (nextPlayers.length !== (ls.players || []).length) changed = true;
    ls.players = nextPlayers;

    var nextQ = (ls.queue || []).filter(function (id) { return live[id]; });
    if (nextQ.length !== (ls.queue || []).length) changed = true;
    ls.queue = nextQ;

    var mp = ls.matchPlayers || { blue: null, red: null };
    if (mp.blue && mp.blue !== '__BOT__' && !live[mp.blue]) {
      mp.blue = null;
      changed = true;
    }
    if (mp.red && mp.red !== '__BOT__' && !live[mp.red]) {
      mp.red = null;
      changed = true;
    }
    ls.matchPlayers = mp;

    if (ls.spectatorSlots) {
      for (var s = 0; s < ls.spectatorSlots.length; s++) {
        var sid = ls.spectatorSlots[s];
        if (sid && !live[sid]) {
          ls.spectatorSlots[s] = null;
          changed = true;
        }
      }
    }

    if (changed && ls.matchState !== 'PLAYING') tryAssignMatchPlayers();
    return changed;
  }

  function broadcastLobbyState() {
    if (!Lobby.isHost || !Lobby.lobbyState) return;
    pruneDisconnectedPlayers();
    reconcileSpectatorSlots();
    global.lobbyState = Lobby.lobbyState;
    for (var i = 0; i < Lobby.connections.length; i++) {
      var c = Lobby.connections[i];
      if (c.conn && c.conn.open) {
        c.conn.send({ type: 'lobby-state', state: Lobby.lobbyState });
      }
    }
    if (Lobby.onLobbyState) Lobby.onLobbyState(Lobby.lobbyState);
    var scene = document.querySelector('a-scene');
    if (scene) scene.emit('lobby-state-updated');
  }

  function assignSpectatorSlot(playerId) {
    if (!Lobby.lobbyState || !playerId || playerId === '__BOT__') return;
    for (var s = 0; s < Lobby.lobbyState.spectatorSlots.length; s++) {
      if (Lobby.lobbyState.spectatorSlots[s] === playerId) return;
    }
    for (var i = 0; i < Lobby.lobbyState.spectatorSlots.length; i++) {
      if (!Lobby.lobbyState.spectatorSlots[i]) {
        Lobby.lobbyState.spectatorSlots[i] = playerId;
        return;
      }
    }
  }

  /**
   * Every non-cup VR player gets a unique spectatorSlots index.
   * Cup-seated (blue/red humans) must not also occupy a spectator slot —
   * otherwise clients teleport everyone to the same fallback / blue spawn.
   */
  function reconcileSpectatorSlots() {
    if (!Lobby.lobbyState) return;
    var mp = Lobby.lobbyState.matchPlayers || {};
    var seated = {};
    if (mp.blue && mp.blue !== '__BOT__') seated[mp.blue] = true;
    if (mp.red && mp.red !== '__BOT__') seated[mp.red] = true;

    var slots = Lobby.lobbyState.spectatorSlots;
    if (!slots || slots.length < 4) {
      Lobby.lobbyState.spectatorSlots = [null, null, null, null];
      slots = Lobby.lobbyState.spectatorSlots;
    }

    // Drop cup-seated / missing / duplicate entries
    var seen = {};
    for (var s = 0; s < slots.length; s++) {
      var sid = slots[s];
      if (!sid || seated[sid] || seen[sid]) {
        slots[s] = null;
        continue;
      }
      seen[sid] = true;
    }

    var players = Lobby.lobbyState.players || [];
    for (var pi = 0; pi < players.length; pi++) {
      var p = players[pi];
      if (!p || !p.id || p.mobile) continue;
      if (seated[p.id]) {
        clearSpectatorSlot(p.id);
        continue;
      }
      assignSpectatorSlot(p.id);
    }
  }

  function seatOpen(id) {
    return !id || id === '__BOT__';
  }

  function clearSpectatorSlot(playerId) {
    if (!Lobby.lobbyState) return;
    for (var s = 0; s < Lobby.lobbyState.spectatorSlots.length; s++) {
      if (Lobby.lobbyState.spectatorSlots[s] === playerId) {
        Lobby.lobbyState.spectatorSlots[s] = null;
      }
    }
  }

  /**
   * Seat queued humans into open blue/red slots WITHOUT removing them from queue.
   * Queue length is the source of truth for "how many want to play" (Q:N in HUD).
   * Leaving queue removes only that player; others stay queued + seated.
   */
  function tryAssignMatchPlayers() {
    if (!Lobby.lobbyState) return;
    if (Lobby.lobbyState.matchState === 'PLAYING') return;
    if (Lobby.lobbyState.queue.length === 0) return;

    var mp = Lobby.lobbyState.matchPlayers;
    var q = Lobby.lobbyState.queue;
    // Quick rematch: a ready player waits on the side they just played
    var pref = Lobby.lobbyState.rematchOpen ? Lobby.lobbyState.lastSeats : null;
    for (var i = 0; i < q.length; i++) {
      var nextId = q[i];
      if (mp.blue === nextId || mp.red === nextId) continue;
      if (pref && pref.red === nextId && seatOpen(mp.red)) {
        mp.red = nextId;
      } else if (pref && pref.blue === nextId && seatOpen(mp.blue)) {
        mp.blue = nextId;
      } else if (seatOpen(mp.blue)) {
        mp.blue = nextId;
      } else if (seatOpen(mp.red)) {
        mp.red = nextId;
      } else {
        break;
      }
      clearSpectatorSlot(nextId);
    }
  }

  // ── Quick rematch (1–2 VR players) ───────────────────────────────────────
  // After a finished lobby match, when the lobby holds only one or two VR players
  // (mobile / flat watchers don't count — they can't play), "Play again" simply
  // joins the queue and the host starts the next match as soon as every VR player
  // is ready. No rejoining the queue + waiting for the host to press START.
  var REMATCH_MAX_VR = 2;

  function vrPlayerIds() {
    var ls = Lobby.lobbyState;
    var live = Lobby.isHost ? livePlayerIds() : null;
    var out = [];
    var ps = (ls && ls.players) || [];
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i];
      if (!p || !p.id || p.mobile || p.id === '__BOT__') continue;
      if (live && !live[p.id]) continue;
      if (out.indexOf(p.id) < 0) out.push(p.id);
    }
    return out;
  }

  /** null when no quick rematch is on offer; else { players, ready, allReady }. */
  function rematchInfo() {
    var ls = Lobby.lobbyState;
    if (!ls || !ls.rematchOpen || ls.matchState === 'PLAYING') return null;
    var ids = vrPlayerIds();
    if (ids.length < 1 || ids.length > REMATCH_MAX_VR) return null;
    var q = ls.queue || [];
    var ready = ids.filter(function (id) { return q.indexOf(id) >= 0; });
    return { players: ids, ready: ready, allReady: ready.length === ids.length };
  }

  /**
   * Seats kept after a match (1–2 VR players, see endLobbyMatch) open up once a 3rd VR player wants
   * to play: whoever sits there without being queued goes back to a spectator spot.
   */
  function releaseIdleSeats() {
    var ls = Lobby.lobbyState;
    if (!ls || ls.matchState === 'PLAYING') return;
    if (vrPlayerIds().length <= REMATCH_MAX_VR) return;
    var mp = ls.matchPlayers || {}, q = ls.queue || [];
    ['blue', 'red'].forEach(function (side) {
      var id = mp[side];
      if (!id || id === '__BOT__' || q.indexOf(id) >= 0) return;
      mp[side] = null;
      assignSpectatorSlot(id);
    });
  }

  /** Host: everyone (1–2 VR players) said Play again → start right away. */
  function maybeAutoStartRematch() {
    if (!Lobby.isHost) return false;
    var info = rematchInfo();
    if (!info || !info.allReady) return false;
    // Same prep as the menu START: stop a lobby Watch / the dual-bot filler
    try {
      if ((global.replayActive || global.replaySpectator) && global.stopMatchReplay) {
        global.stopMatchReplay({ force: true });
      }
      var gEl = document.querySelector('[dot-game],[stacks-game]');
      var gc = gEl && gEl.components && (gEl.components['dot-game'] || gEl.components['stacks-game']);
      if (gc && typeof gc.stopLocalPreview === 'function' && gc._dualBotPreview) gc.stopLocalPreview();
    } catch (e) { /* ignore */ }
    // Rematch keeps everyone on the side they just played (seats fill in queue order)
    var last = Lobby.lobbyState.lastSeats;
    if (last) {
      var rank = function (id) { return id === last.blue ? 0 : (id === last.red ? 1 : 2); };
      Lobby.lobbyState.queue = (Lobby.lobbyState.queue || []).slice().sort(function (a, b) { return rank(a) - rank(b); });
      var mpS = Lobby.lobbyState.matchPlayers;
      if (mpS) { mpS.blue = null; if (mpS.red !== '__BOT__') mpS.red = null; }
    }
    startLobbyMatch();
    return true;
  }

  function handleQueueAction(playerId, action) {
    if (!Lobby.lobbyState) return;
    // Drop ghosts before queue mutations so Q:N never includes departed peers
    pruneDisconnectedPlayers();
    if (action === 'join') {
      if (Lobby.lobbyState.queue.indexOf(playerId) < 0) {
        Lobby.lobbyState.queue.push(playerId);
      }
      releaseIdleSeats();
      tryAssignMatchPlayers();
      if (maybeAutoStartRematch()) return;
    } else if (action === 'leave') {
      // Only this player leaves — never clear the whole queue
      Lobby.lobbyState.queue = Lobby.lobbyState.queue.filter(function (id) { return id !== playerId; });
      if (Lobby.lobbyState.matchState !== 'PLAYING') {
        if (Lobby.lobbyState.matchPlayers.blue === playerId) {
          Lobby.lobbyState.matchPlayers.blue = null;
          assignSpectatorSlot(playerId);
        } else if (Lobby.lobbyState.matchPlayers.red === playerId) {
          Lobby.lobbyState.matchPlayers.red = null;
          assignSpectatorSlot(playerId);
        }
        tryAssignMatchPlayers();
      }
    }
    broadcastLobbyState();
  }

  function startLobbyMatch() {
    if (!Lobby.lobbyState) return;
    // Drop ghosts before seating — otherwise a disconnected peer still in queue
    // can block red / inflate Q and produce false bot matches.
    pruneDisconnectedPlayers();

    var live = livePlayerIds();
    // Rebuild seats from LIVE players only (the queue, plus seats kept from the last match). Stale seat
    // holders (ghost peer ids that
    // somehow survived prune) must never block red or force a fake bot match.
    Lobby.lobbyState.queue = (Lobby.lobbyState.queue || []).filter(function (id) {
      return !!live[id];
    });
    // Players still sitting in a seat kept from the last match (1–2 VR players) play again on the
    // same side without having to queue; everyone else comes from the queue.
    var keptBlue = Lobby.lobbyState.matchPlayers.blue, keptRed = Lobby.lobbyState.matchPlayers.red;
    Lobby.lobbyState.matchPlayers.blue = keptBlue && keptBlue !== '__BOT__' && live[keptBlue] ? keptBlue : null;
    Lobby.lobbyState.matchPlayers.red = keptRed && keptRed !== '__BOT__' && live[keptRed] ? keptRed : null;

    var mp = Lobby.lobbyState.matchPlayers;
    var hostId = Lobby.myPlayerId;

    // Seat ONLY from the queue. Host is NOT auto-seated — that blocked spectating
    // when the host wanted to watch PvP or dual bots without playing.
    tryAssignMatchPlayers();

    // Last pass: any remaining queued LIVE human into an open seat
    var q = Lobby.lobbyState.queue || [];
    for (var qi = 0; qi < q.length; qi++) {
      var qid = q[qi];
      if (!qid || qid === '__BOT__' || !live[qid]) continue;
      if (mp.blue === qid || mp.red === qid) continue;
      if (seatOpen(mp.blue)) {
        mp.blue = qid;
        clearSpectatorSlot(qid);
      } else if (seatOpen(mp.red)) {
        mp.red = qid;
        clearSpectatorSlot(qid);
      } else {
        break;
      }
    }

    if (mp.blue && mp.blue !== '__BOT__' && !live[mp.blue]) mp.blue = null;
    if (mp.red && mp.red !== '__BOT__' && !live[mp.red]) mp.red = null;

    var humanBlue = !!(mp.blue && mp.blue !== '__BOT__');
    var humanRed = !!(mp.red && mp.red !== '__BOT__');

    // Empty seats → bots (0 queued = dual-bot spectacle; 1 queued = human vs bot)
    if (!humanBlue) mp.blue = '__BOT__';
    if (!humanRed) mp.red = '__BOT__';

    var isPvp = humanBlue && humanRed;
    var isBotMatch = !isPvp;
    Lobby.isLobbyBotMatch = isBotMatch;
    global.isLobbyBotMatch = isBotMatch;

    // Consume seated humans from the queue (they're now playing)
    Lobby.lobbyState.queue = Lobby.lobbyState.queue.filter(function (id) {
      return id !== mp.blue && id !== mp.red;
    });
    if (mp.blue && mp.blue !== '__BOT__') clearSpectatorSlot(mp.blue);
    if (mp.red && mp.red !== '__BOT__') clearSpectatorSlot(mp.red);

    // Park everyone else (including non-queued host) as spectators
    var players = Lobby.lobbyState.players || [];
    for (var pi = 0; pi < players.length; pi++) {
      var pid = players[pi] && players[pi].id;
      if (!pid || players[pi].mobile) continue;
      if (pid === mp.blue || pid === mp.red) continue;
      assignSpectatorSlot(pid);
    }

    Lobby.lobbyState.matchState = 'PLAYING';
    Lobby.lobbyState.rematchOpen = false;
    Lobby.lobbyState.matchScore = { blue: 0, red: 0 };
    Lobby.lobbyState.matchGameState = 'PLAYING';
    // Original rematch: the starting player alternates every match
    Lobby.lobbyState.matchNo = (Lobby.lobbyState.matchNo | 0) + 1;
    var startTime = Date.now();
    Lobby.lobbyState.matchStartTime = startTime;
    // Unique per-match bag seed — both seats share the same piece sequence
    var bagSeed = (global.DotBoard && global.DotBoard.newSeed)
      ? global.DotBoard.newSeed()
      : ((Date.now() ^ (Math.random() * 0x100000000)) >>> 0);
    Lobby.lobbyState.bagSeed = bagSeed;
    Lobby.isSpectator = !(mp.blue === Lobby.myPlayerId ||
      (mp.red === Lobby.myPlayerId && mp.red !== '__BOT__'));
    global.isSpectator = Lobby.isSpectator;
    global.lobbyState = Lobby.lobbyState;
    syncWindowState();

    for (var i = 0; i < Lobby.connections.length; i++) {
      if (Lobby.connections[i].conn.open) {
        Lobby.connections[i].conn.send({
          type: 'match-started',
          matchPlayers: {
            blue: mp.blue,
            red: mp.red
          },
          startTime: startTime,
          isBotMatch: isBotMatch,
          bagSeed: bagSeed,
          boardSize: normalizeBoardSize(Lobby.lobbyState.boardSize),
          state: Lobby.lobbyState
        });
      }
    }
    broadcastLobbyState();
    if (Lobby.onMatchStarted) Lobby.onMatchStarted(mp, startTime, isBotMatch, bagSeed);
  }

  function endLobbyMatch(result) {
    if (!Lobby.lobbyState) return;
    result = result || {};
    var oldBlue = Lobby.lobbyState.matchPlayers.blue;
    var oldRed = Lobby.lobbyState.matchPlayers.red;
    // Capture BEFORE clearing seats — victory banner needs this after WAITING reset
    var wasBotMatch = result.wasBotMatch != null
      ? !!result.wasBotMatch
      : (oldRed === '__BOT__' || !!Lobby.isLobbyBotMatch);

    Lobby.isLobbyBotMatch = false;
    global.isLobbyBotMatch = false;

    Lobby.lobbyState.matchState = 'WAITING';
    Lobby.lobbyState.matchGameState = null;

    // Clear bot placeholder so next human can take red
    if (oldRed === '__BOT__') Lobby.lobbyState.matchPlayers.red = null;

    // One or two VR players in the lobby: nobody is waiting to swap in, so the players simply stay
    // in their seats (alone vs the bot too). They leave a seat themselves (LEAVE), and a 3rd player
    // joining the queue frees the idle seats (releaseIdleSeats). With more players, seated players go
    // back to spectator unless still in queue, and the queue fills the seats.
    var keepSeats = vrPlayerIds().length <= REMATCH_MAX_VR;
    var live = livePlayerIds();
    function stays(id) { return keepSeats && !!id && id !== '__BOT__' && !!live[id]; }
    function park(id) {
      if (!id || id === '__BOT__' || stays(id)) return;
      if (Lobby.lobbyState.queue.indexOf(id) < 0) assignSpectatorSlot(id);
    }
    park(oldBlue);
    park(oldRed);

    // Re-seat: kept players stay where they were, the queue fills the rest
    Lobby.lobbyState.matchPlayers.blue = stays(oldBlue) ? oldBlue : null;
    Lobby.lobbyState.matchPlayers.red = stays(oldRed) ? oldRed : null;
    if (stays(oldBlue)) clearSpectatorSlot(oldBlue);
    if (stays(oldRed)) clearSpectatorSlot(oldRed);
    tryAssignMatchPlayers();

    var endMsg = {
      type: 'match-ended',
      winner: result.winner || null,
      reason: result.reason || null,
      scores: result.scores || null,
      cancelled: !!result.cancelled || !result.winner,
      wasBotMatch: wasBotMatch,
      blueName: result.blueName || null,
      redName: result.redName || null
    };
    // A finished match offers a quick rematch (see rematchInfo); END / leave doesn't
    Lobby.lobbyState.rematchOpen = !endMsg.cancelled;
    Lobby.lobbyState.lastSeats = { blue: oldBlue || null, red: oldRed || null };
    for (var i = 0; i < Lobby.connections.length; i++) {
      if (Lobby.connections[i].conn.open) {
        Lobby.connections[i].conn.send(endMsg);
      }
    }
    broadcastLobbyState();
    if (Lobby.onMatchEnded) {
      Lobby.onMatchEnded({
        cancelled: endMsg.cancelled,
        victory: !endMsg.cancelled && !!endMsg.winner,
        winner: endMsg.winner,
        reason: endMsg.reason,
        scores: endMsg.scores,
        wasBotMatch: endMsg.wasBotMatch,
        blueName: endMsg.blueName,
        redName: endMsg.redName
      });
    }
  }

  function isHumanMatchPlayer(playerId) {
    if (!Lobby.lobbyState || !playerId) return false;
    var mp = Lobby.lobbyState.matchPlayers || {};
    if (mp.blue === playerId) return true;
    if (mp.red === playerId && mp.red !== '__BOT__') return true;
    return false;
  }

  /**
   * Who may start/end a lobby match?
   * - Host (the peer running the lobby), identified by playerId === myPlayerId while isHost
   * - Seated human match players (blue / human red)
   * NEVER: spectators, late joiners, or "__BOT__"
   *
   * IMPORTANT: do NOT use bare `Lobby.isHost` — that is true on the host machine for
   * EVERY incoming peer message and previously let spectators end the host's match.
   */
  function canControlMatch(playerId) {
    if (!playerId) return false;
    if (Lobby.isHost && playerId === Lobby.myPlayerId) return true;
    return isHumanMatchPlayer(playerId);
  }

  function handleMatchAction(playerId, action, result) {
    if (!Lobby.lobbyState) return;
    if (!canControlMatch(playerId)) {
      console.warn('[StacksLobby] ignore match-action from non-controller', playerId, action);
      return;
    }
    if (action === 'start' && Lobby.lobbyState.matchState !== 'PLAYING') {
      // Only the host may start (auto-seats / bot fill live here)
      if (!(Lobby.isHost && playerId === Lobby.myPlayerId)) return;
      startLobbyMatch();
    } else if (action === 'end' && Lobby.lobbyState.matchState === 'PLAYING') {
      endLobbyMatch(result || null);
    }
  }

  function sendMatchStartedToConn(conn) {
    if (!conn || !conn.open || !Lobby.lobbyState) return;
    if (Lobby.lobbyState.matchState !== 'PLAYING') return;
    var mp = Lobby.lobbyState.matchPlayers;
    if (!mp || !mp.blue || !mp.red) return;
    conn.send({
      type: 'match-started',
      matchPlayers: { blue: mp.blue, red: mp.red },
      startTime: Lobby.lobbyState.matchStartTime,
      isBotMatch: !!Lobby.isLobbyBotMatch || mp.red === '__BOT__',
      bagSeed: Lobby.lobbyState.bagSeed,
      boardSize: normalizeBoardSize(Lobby.lobbyState.boardSize),
      state: Lobby.lobbyState
    });
  }

  function sendSnapshotToConn(conn) {
    if (!conn || !conn.open) return;
    if (!Lobby.onRequestSnapshot) return;
    var snap = Lobby.onRequestSnapshot();
    if (snap) conn.send({ type: 'cup-snapshot', snapshot: snap });
  }

  /**
   * If the host already started an offline/local bot match, promote it into lobby
   * PLAYING so mobile spectators receive match-started + board + poses.
   * Does NOT clear cups (preserves in-progress board).
   */
  function ensureLobbyMatchPublished() {
    if (!Lobby.isHost || !Lobby.lobbyState) return false;
    var gm = document.querySelector('[dot-game]');
    var comp = gm && gm.components && gm.components['dot-game'];
    // Dual-bot idle spectacle is NOT a real lobby match — never promote it to
    // PLAYING or queue/start/control logic gets poisoned (isLobbyBotMatch false,
    // host stuck unable to place / no opponent).
    if (comp && comp._dualBotPreview) return false;
    var localPlaying = !!(comp && comp.matchActive && !comp._dualBotPreview &&
      (comp.matchState === 'PLAYING' || comp.matchState === 'COUNTDOWN'));
    if (Lobby.lobbyState.matchState === 'PLAYING' &&
        Lobby.lobbyState.matchPlayers.blue && Lobby.lobbyState.matchPlayers.red) {
      return true;
    }
    if (!localPlaying) return false;

    var mp = Lobby.lobbyState.matchPlayers;
    if (!mp.blue) mp.blue = Lobby.myPlayerId;
    if (!mp.red) mp.red = '__BOT__';
    Lobby.isLobbyBotMatch = mp.red === '__BOT__';
    global.isLobbyBotMatch = Lobby.isLobbyBotMatch;
    Lobby.lobbyState.matchState = 'PLAYING';
    Lobby.lobbyState.matchGameState = 'PLAYING';
    if (!Lobby.lobbyState.matchStartTime) {
      Lobby.lobbyState.matchStartTime = (comp && comp.modes && comp.modes.startTime) || Date.now();
    }
    if (comp && comp.modes && comp.modes.scores) {
      Lobby.lobbyState.matchScore = {
        blue: comp.modes.scores.blue || 0,
        red: comp.modes.scores.red || 0
      };
    }
    Lobby.isSpectator = !(mp.blue === Lobby.myPlayerId || mp.red === Lobby.myPlayerId);
    global.isSpectator = Lobby.isSpectator;
    global.lobbyState = Lobby.lobbyState;
    syncWindowState();
    broadcastLobbyState();
    for (var i = 0; i < Lobby.connections.length; i++) {
      if (Lobby.connections[i].conn.open) {
        sendMatchStartedToConn(Lobby.connections[i].conn);
        sendSnapshotToConn(Lobby.connections[i].conn);
      }
    }
    return true;
  }

  function removePlayer(peerId) {
    if (!Lobby.lobbyState || !peerId) return;
    Lobby.connections = Lobby.connections.filter(function (c) { return c.id !== peerId; });
    Lobby.lobbyState.players = Lobby.lobbyState.players.filter(function (p) { return p.id !== peerId; });
    Lobby.lobbyState.queue = Lobby.lobbyState.queue.filter(function (id) { return id !== peerId; });
    for (var s = 0; s < Lobby.lobbyState.spectatorSlots.length; s++) {
      if (Lobby.lobbyState.spectatorSlots[s] === peerId) Lobby.lobbyState.spectatorSlots[s] = null;
    }
    var wasPlaying = Lobby.lobbyState.matchState === 'PLAYING' &&
      (Lobby.lobbyState.matchPlayers.blue === peerId ||
        (Lobby.lobbyState.matchPlayers.red === peerId && peerId !== '__BOT__'));
    if (Lobby.lobbyState.matchPlayers.blue === peerId) Lobby.lobbyState.matchPlayers.blue = null;
    if (Lobby.lobbyState.matchPlayers.red === peerId) Lobby.lobbyState.matchPlayers.red = null;
    // Always prune any other ghosts while we're here
    pruneDisconnectedPlayers();
    if (wasPlaying) endLobbyMatch({ cancelled: true, reason: 'opponent-left' });
    else {
      tryAssignMatchPlayers();
      broadcastLobbyState();
    }
  }

  function handleData(fromId, data, isMobile) {
    if (!data || !data.type) return;

    if (Lobby.isHost) {
      if (data.type === 'queue-action') handleQueueAction(fromId, data.action);
      else if (data.type === 'match-action') handleMatchAction(fromId, data.action, data.result);
      else if (data.type === 'board-size') setBoardSize(data.size);
      else if (data.type === 'start-type') setStartType(data.enabled);
      else if (data.type === 'goodbye') {
        // Explicit leave (DodgeVR-style) — don't wait for PeerJS close which can lag/miss
        removePlayer(fromId);
      }
      else if (data.type === 'cup-event') {
        if (!data.from) data.from = fromId;
        // Rebroadcast to other peers, then apply locally on host
        for (var i = 0; i < Lobby.connections.length; i++) {
          var c = Lobby.connections[i];
          if (c.id !== fromId && c.conn.open) c.conn.send(data);
        }
        if (Lobby.onCupEvent) Lobby.onCupEvent(data);
      } else if (data.type === 'cup-snapshot') {
        for (var si = 0; si < Lobby.connections.length; si++) {
          var cs = Lobby.connections[si];
          if (cs.id !== fromId && cs.conn.open) cs.conn.send(data);
        }
        if (Lobby.onCupSnapshot) Lobby.onCupSnapshot(data);
      } else if (data.type === 'replay-started' || data.type === 'replay-state' ||
                 data.type === 'replay-ended') {
        // Never let Watch wipe a live match — drop started/state while PLAYING/COUNTDOWN
        var liveMs = Lobby.lobbyState &&
          (Lobby.lobbyState.matchState === 'PLAYING' || Lobby.lobbyState.matchState === 'COUNTDOWN');
        if (liveMs && data.type !== 'replay-ended') {
          return;
        }
        // DodgeVR parity: Watch streams to the whole lobby (WAITING only for start/state)
        if (!data.from) data.from = fromId;
        for (var ri = 0; ri < Lobby.connections.length; ri++) {
          var cr = Lobby.connections[ri];
          if (cr.id !== fromId && cr.conn.open) cr.conn.send(data);
        }
        if (Lobby.onReplayMsg) Lobby.onReplayMsg(data);
      } else if (data.type === 'player-pose') {
        for (var j = 0; j < Lobby.connections.length; j++) {
          var cj = Lobby.connections[j];
          if (cj.id !== fromId && cj.conn.open) {
            cj.conn.send(Object.assign({}, data, { from: fromId, type: 'player-pose' }));
          }
        }
        if (Lobby.onPlayerPose) Lobby.onPlayerPose(fromId, data);
        if (typeof global.applyStacksRemotePose === 'function') {
          global.applyStacksRemotePose(fromId, data);
        }
      } else if (data.type === 'mobile-spectator') {
        var entryMs = Lobby.connections.find(function (x) { return x.id === fromId; });
        if (entryMs) entryMs.isMobileSpectator = true;
        Lobby.lobbyState.mobileSpectatorCount = Lobby.connections.filter(function (c) {
          return c.isMobileSpectator;
        }).length;
        // Promote offline-in-progress host match so phone leaves WAITING
        ensureLobbyMatchPublished();
        broadcastLobbyState();
        if (entryMs && entryMs.conn) {
          sendMatchStartedToConn(entryMs.conn);
          sendSnapshotToConn(entryMs.conn);
        }
      } else if (data.type === 'hello') {
        var exists = Lobby.lobbyState.players.some(function (p) { return p.id === fromId; });
        if (!exists) {
          Lobby.lobbyState.players.push({ id: fromId, nickname: data.nickname || 'Player', mobile: !!isMobile });
        }
        if (isMobile) {
          Lobby.lobbyState.mobileSpectatorCount = Lobby.connections.filter(function (c) {
            return c.isMobileSpectator || c.id === fromId;
          }).length;
        }
        assignSpectatorSlot(fromId);
        ensureLobbyMatchPublished();
        broadcastLobbyState();
        var entry = Lobby.connections.find(function (x) { return x.id === fromId; });
        if (entry && entry.conn) {
          sendMatchStartedToConn(entry.conn);
          sendSnapshotToConn(entry.conn);
        }
      }
      return;
    }

    // Peer / mobile spectator
    if (data.type === 'lobby-state') {
      Lobby.lobbyState = data.state;
      if (Lobby.lobbyState && Lobby.lobbyState.boardSize == null) Lobby.lobbyState.boardSize = 4;
      else if (Lobby.lobbyState) Lobby.lobbyState.boardSize = normalizeBoardSize(Lobby.lobbyState.boardSize);
      if (Lobby.lobbyState) preferredBoardSize = Lobby.lobbyState.boardSize;
      if (Lobby.lobbyState && Lobby.lobbyState.startType == null) Lobby.lobbyState.startType = 'blank';
      else if (Lobby.lobbyState) {
        Lobby.lobbyState.startType = normalizeStartType(Lobby.lobbyState.startType);
        preferredStartType = Lobby.lobbyState.startType;
      }
      global.lobbyState = data.state;
      var mp = data.state.matchPlayers;
      Lobby.isSpectator = !(mp && (mp.blue === Lobby.myPlayerId || mp.red === Lobby.myPlayerId));
      global.isSpectator = Lobby.isSpectator;
      syncWindowState();
      if (Lobby.onLobbyState) Lobby.onLobbyState(data.state);
      var scene = document.querySelector('a-scene');
      if (scene) {
        scene.emit('lobby-state-updated');
        scene.emit('board-size-changed', {
          boardSize: Lobby.lobbyState ? Lobby.lobbyState.boardSize : 4
        });
      }
    } else if (data.type === 'match-started') {
      // MUST update local lobbyState here — do not wait for a later lobby-state
      // (HUD / avatar routing key off matchState === PLAYING + matchPlayers)
      Lobby.isLobbyBotMatch = !!data.isBotMatch;
      global.isLobbyBotMatch = Lobby.isLobbyBotMatch;
      if (data.state) {
        Lobby.lobbyState = data.state;
      } else if (!Lobby.lobbyState) {
        Lobby.lobbyState = createLobbyState();
      }
      if (data.matchPlayers) {
        Lobby.lobbyState.matchPlayers = {
          blue: data.matchPlayers.blue,
          red: data.matchPlayers.red
        };
      }
      Lobby.lobbyState.matchState = 'PLAYING';
      Lobby.lobbyState.matchGameState = 'PLAYING';
      Lobby.lobbyState.matchStartTime = data.startTime || Date.now();
      var bagSeed = data.bagSeed;
      if (bagSeed == null && data.state && data.state.bagSeed != null) bagSeed = data.state.bagSeed;
      if (bagSeed != null) Lobby.lobbyState.bagSeed = bagSeed >>> 0;
      if (data.boardSize != null) {
        Lobby.lobbyState.boardSize = normalizeBoardSize(data.boardSize);
      } else if (data.state && data.state.boardSize != null) {
        Lobby.lobbyState.boardSize = normalizeBoardSize(data.state.boardSize);
      } else if (Lobby.lobbyState.boardSize == null) {
        Lobby.lobbyState.boardSize = 4;
      }
      preferredBoardSize = Lobby.lobbyState.boardSize;
      global.lobbyState = Lobby.lobbyState;
      Lobby.isSpectator = !(Lobby.lobbyState.matchPlayers &&
        (Lobby.lobbyState.matchPlayers.blue === Lobby.myPlayerId ||
          Lobby.lobbyState.matchPlayers.red === Lobby.myPlayerId));
      global.isSpectator = Lobby.isSpectator;
      syncWindowState();
      if (Lobby.onMatchStarted) {
        Lobby.onMatchStarted(
          Lobby.lobbyState.matchPlayers,
          data.startTime,
          data.isBotMatch,
          Lobby.lobbyState.bagSeed
        );
      }
      var scene2 = document.querySelector('a-scene');
      if (scene2) {
        scene2.emit('lobby-state-updated');
        scene2.emit('board-size-changed', {
          boardSize: Lobby.lobbyState.boardSize || 4
        });
      }
    } else if (data.type === 'match-ended') {
      if (Lobby.lobbyState) {
        Lobby.lobbyState.matchState = 'WAITING';
        Lobby.lobbyState.matchGameState = null;
        global.lobbyState = Lobby.lobbyState;
      }
      if (Lobby.onMatchEnded) {
        Lobby.onMatchEnded({
          cancelled: !!data.cancelled || !data.winner,
          victory: !data.cancelled && !!data.winner,
          winner: data.winner || null,
          reason: data.reason || null,
          scores: data.scores || null,
          hostLeft: data.reason === 'host-left',
          wasBotMatch: !!data.wasBotMatch,
          blueName: data.blueName || null,
          redName: data.redName || null
        });
      }
      var scene3 = document.querySelector('a-scene');
      if (scene3) scene3.emit('lobby-state-updated');
      // Host announced lobby teardown — fully drop MP so we don't keep a zombie lobby
      if (data.reason === 'host-left') {
        handleHostGone('host-left');
      }
    } else if (data.type === 'host-leaving') {
      handleHostGone((data && data.reason) || 'host-left');
    } else if (data.type === 'cup-event' || data.type === 'cup-snapshot') {
      if (Lobby.onCupEvent) Lobby.onCupEvent(data);
      if (data.type === 'cup-snapshot' && Lobby.onCupSnapshot) Lobby.onCupSnapshot(data);
    } else if (data.type === 'replay-started' || data.type === 'replay-state' ||
               data.type === 'replay-ended') {
      var livePeer = Lobby.lobbyState &&
        (Lobby.lobbyState.matchState === 'PLAYING' || Lobby.lobbyState.matchState === 'COUNTDOWN');
      if (livePeer && data.type !== 'replay-ended') {
        /* ignore — do not interrupt live match cups */
      } else if (Lobby.onReplayMsg) {
        Lobby.onReplayMsg(data);
      }
    } else if (data.type === 'player-pose') {
      var poseFrom = data.from || fromId;
      if (Lobby.onPlayerPose) Lobby.onPlayerPose(poseFrom, data);
      // Direct apply — do not depend solely on mobile-spectator callback wrapping
      if (typeof global.applyStacksRemotePose === 'function') {
        global.applyStacksRemotePose(poseFrom, data);
      }
    }
  }

  // Same ICE path as DodgeVR — STUN alone fails Quest↔mobile NAT; TURN is required.
  // Proxy may be CORS-blocked on mic79.github.io / localhost; fall back to same-origin ice-servers.json.
  async function getIceServers() {
    var stunOnly = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ];
    function hasTurn(list) {
      return Array.isArray(list) && list.some(function (s) {
        var u = s && s.urls;
        var str = Array.isArray(u) ? u.join(',') : String(u || '');
        return /turn:/i.test(str);
      });
    }
    try {
      var response = await fetch('https://dotmination-turn-proxy.odd-bird-4c2c.workers.dev');
      if (response.ok) {
        var remote = await response.json();
        if (hasTurn(remote)) return remote;
      }
    } catch (e) {
      console.warn('[StacksLobby] TURN proxy fetch failed, trying local ice-servers.json');
    }
    var localTries = ['ice-servers.json'];
    if (typeof location !== 'undefined' && /\/scripts\//.test(location.pathname || '')) {
      localTries.push('../ice-servers.json');
    }
    for (var li = 0; li < localTries.length; li++) {
      try {
        var local = await fetch(localTries[li]);
        if (local.ok) {
          var fileIce = await local.json();
          if (hasTurn(fileIce)) {
            Lobby._iceSource = localTries[li];
            return fileIce;
          }
        }
      } catch (e2) {}
    }
    console.warn('[StacksLobby] No TURN config — mobile spectate across NATs will fail');
    return stunOnly;
  }

  function syncWindowState() {
    global.isMultiplayer = Lobby.isMultiplayer;
    global.isHost = Lobby.isHost;
    global.isSpectator = Lobby.isSpectator;
    // Sticky device/URL spectator mode — failed Watch must NOT clear this or
    // offline Preview orbit swipe dies (tick/onStart early-out on false).
    global.isMobileSpectator = !!(Lobby.isMobileSpectator || global._stacksDeviceMobileSpectator);
    global.isLobbyBotMatch = Lobby.isLobbyBotMatch;
    global.lobbyState = Lobby.lobbyState;
    global.myPlayerId = Lobby.myPlayerId;
    global.connectionState = Lobby.connectionState;
    global.StacksLobbyStatus = Lobby.statusText || '';
  }

  function setStatus(text) {
    Lobby.statusText = text || '';
    syncWindowState();
    var scene = document.querySelector('a-scene');
    if (scene) scene.emit('lobby-state-updated');
    if (Lobby.onStatus) Lobby.onStatus(text);
  }

  // DodgeVR semantics: true = id free, false = taken (or ambiguous timeout → try join)
  function checkPeerAvailability(id) {
    return new Promise(function (resolve) {
      var tempPeer = new Peer(id, { host: '0.peerjs.com', port: 443, secure: true });
      var timeout = setTimeout(function () {
        try { tempPeer.destroy(); } catch (e) {}
        resolve(false);
      }, 2000);
      tempPeer.on('open', function () {
        clearTimeout(timeout);
        try { tempPeer.destroy(); } catch (e) {}
        resolve(true);
      });
      tempPeer.on('error', function (err) {
        clearTimeout(timeout);
        try { tempPeer.destroy(); } catch (e) {}
        if (err && err.type === 'unavailable-id') resolve(false);
        else resolve(true);
      });
    });
  }

  // Generation token so a delayed peer.destroy from leave cannot kill a fresh rejoin
  var leaveEpoch = 0;
  var pendingLeavePeer = null;
  var pendingLeaveConn = null;
  /** Set by voluntary endMultiplayer — conn.close must not look like "host dropped us" */
  var voluntaryLeave = false;

  function destroyPeerNow(peer, conn) {
    try { if (conn) conn.close(); } catch (e) {}
    try { if (peer) peer.destroy(); } catch (e2) {}
  }

  function cleanupMultiplayer() {
    leaveEpoch += 1;
    var peer = Lobby.peer;
    var conn = Lobby.conn;
    var stalePeer = pendingLeavePeer;
    var staleConn = pendingLeaveConn;
    pendingLeavePeer = null;
    pendingLeaveConn = null;
    for (var i = 0; i < Lobby.connections.length; i++) {
      try { Lobby.connections[i].conn.close(); } catch (e2) {}
    }
    Lobby.connections = [];
    Lobby.conn = null;
    Lobby.peer = null;
    Lobby.isMultiplayer = false;
    Lobby.isHost = false;
    Lobby.isSpectator = false;
    Lobby.isMobileSpectator = false;
    Lobby.lobbyState = null;
    Lobby.myPlayerId = null;
    Lobby.hostPlayerId = null;
    Lobby.connectionState = 'idle';
    Lobby.statusText = '';
    Lobby.isLobbyBotMatch = false;
    global.isLobbyBotMatch = false;
    syncWindowState();
    // Immediate teardown for host / hard cleanup / rejoin paths
    destroyPeerNow(peer, conn);
    // Also kill a peer that endMultiplayer parked for goodbye-flush
    if (stalePeer && stalePeer !== peer) destroyPeerNow(stalePeer, staleConn);
  }

  /**
   * Peer/mobile: host connection died or host announced leave.
   * MUST clear lobbyState + end any local match — otherwise clients stare at a
   * stale PLAYING board forever (no host transfer in PeerJS model; same as DodgeVR).
   */
  var _hostGoneLock = false;
  function handleHostGone(reason) {
    if (_hostGoneLock) return;
    _hostGoneLock = true;
    // Voluntary Leave already cleaned up + notified with voluntary:true.
    // The delayed conn.close must NOT re-fire as host-left (that triggered
    // mobile auto-reconnect / felt like "Leave reconnects me").
    if (voluntaryLeave) {
      voluntaryLeave = false;
      var vp = Lobby.peer;
      var vc = Lobby.conn;
      Lobby.conn = null;
      Lobby.peer = null;
      destroyPeerNow(vp, vc);
      setTimeout(function () { _hostGoneLock = false; }, 50);
      return;
    }
    var why = reason || 'host-left';
    var wasPlaying = !!(Lobby.lobbyState && Lobby.lobbyState.matchState === 'PLAYING');
    var wasMp = Lobby.isMultiplayer;
    var peer = Lobby.peer;
    var conn = Lobby.conn;

    Lobby.conn = null;
    Lobby.peer = null;
    Lobby.connections = [];
    Lobby.isMultiplayer = false;
    Lobby.isHost = false;
    Lobby.isSpectator = false;
    // Keep device mobile-spectator sticky via syncWindowState/_stacksDeviceMobileSpectator
    Lobby.isMobileSpectator = false;
    Lobby.lobbyState = null;
    Lobby.myPlayerId = null;
    Lobby.hostPlayerId = null;
    Lobby.connectionState = 'idle';
    Lobby.isLobbyBotMatch = false;
    global.isLobbyBotMatch = false;
    global.lobbyState = null;
    syncWindowState();
    setStatus(why === 'host-left' ? 'Host left - lobby closed' : 'Disconnected from lobby');

    if (wasPlaying && Lobby.onMatchEnded) {
      try {
        Lobby.onMatchEnded({
          cancelled: true,
          victory: false,
          winner: null,
          reason: why,
          hostLeft: true
        });
      } catch (e) { /* ignore */ }
    }
    if (wasMp && Lobby.onDisconnected) {
      try { Lobby.onDisconnected({ reason: why, hostLeft: why === 'host-left' }); }
      catch (e2) { /* ignore */ }
    }

    destroyPeerNow(peer, conn);
    setTimeout(function () { _hostGoneLock = false; }, 50);
  }

  function broadcastHostLeaving() {
    if (!Lobby.isHost) return;
    var endMsg = {
      type: 'match-ended',
      cancelled: true,
      winner: null,
      reason: 'host-left',
      scores: null
    };
    var leaveMsg = { type: 'host-leaving', reason: 'host-left' };
    for (var i = 0; i < Lobby.connections.length; i++) {
      var c = Lobby.connections[i];
      if (!c || !c.conn || !c.conn.open) continue;
      try { c.conn.send(endMsg); } catch (e) { /* ignore */ }
      try { c.conn.send(leaveMsg); } catch (e2) { /* ignore */ }
    }
  }

  // A player whose game vanishes (tab closed, headset asleep, network gone) never sends 'close'.
  // Watch the WebRTC link itself: 'failed', or 'disconnected' for 8 s, counts as gone.
  function watchLink(c, onGone) {
    var pc = c && c.peerConnection;
    if (!pc || pc.__dotWatch) return;
    pc.__dotWatch = true;
    var timer = null;
    var fired = false;
    function gone() {
      if (fired) return;
      fired = true;
      if (timer) clearTimeout(timer);
      onGone();
    }
    pc.addEventListener('iceconnectionstatechange', function () {
      var st = pc.iceConnectionState;
      if (st === 'failed' || st === 'closed') gone();
      else if (st === 'disconnected') {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () { if (pc.iceConnectionState === 'disconnected') gone(); }, 8000);
      } else if (timer) { clearTimeout(timer); timer = null; }
    });
  }

  function endMultiplayer() {
    var epoch = ++leaveEpoch;
    var wasHost = Lobby.isHost;
    var wasPlaying = !!(Lobby.lobbyState && Lobby.lobbyState.matchState === 'PLAYING');
    var leavingId = Lobby.myPlayerId;
    var leavingConn = Lobby.conn;
    var leavingPeer = Lobby.peer;
    var leavingConns = Lobby.connections.slice();
    // Mark BEFORE teardown so the eventual conn.close ≠ unexpected host drop
    voluntaryLeave = true;

    // Host: warn peers BEFORE teardown so they don't sit on a stale match.
    // Peer: goodbye so host prunes queue immediately.
    try {
      if (wasHost) {
        broadcastHostLeaving();
      } else if (leavingConn && leavingConn.open) {
        leavingConn.send({ type: 'goodbye', from: leavingId });
      }
    } catch (e) { /* ignore */ }

    // Detach lobby identity immediately (UI + rejoin can start) but keep the
    // old peer alive briefly so goodbye / host-leaving can flush.
    Lobby.conn = null;
    Lobby.connections = [];
    Lobby.peer = null;
    Lobby.isMultiplayer = false;
    Lobby.isHost = false;
    Lobby.isSpectator = false;
    Lobby.isMobileSpectator = false;
    Lobby.lobbyState = null;
    Lobby.myPlayerId = null;
    Lobby.hostPlayerId = null;
    Lobby.connectionState = 'idle';
    Lobby.statusText = '';
    Lobby.isLobbyBotMatch = false;
    global.isLobbyBotMatch = false;
    global.lobbyState = null;
    pendingLeavePeer = leavingPeer;
    pendingLeaveConn = leavingConn;
    syncWindowState();
    setStatus(wasHost ? 'Lobby closed' : 'Disconnected');

    // Local match must not keep running after leaving the lobby
    if (wasPlaying && Lobby.onMatchEnded) {
      try {
        Lobby.onMatchEnded({
          cancelled: true,
          victory: false,
          winner: null,
          reason: wasHost ? 'host-left' : 'left-lobby',
          hostLeft: !!wasHost,
          voluntary: true
        });
      } catch (e3) { /* ignore */ }
    }
    if (Lobby.onDisconnected) {
      try {
        Lobby.onDisconnected({
          reason: wasHost ? 'host-left' : 'left-lobby',
          hostLeft: !!wasHost,
          voluntary: true
        });
      } catch (e4) { /* ignore */ }
    }
    // Belt-and-suspenders: clear remotes even if onDisconnected wasn't wired yet
    try {
      if (typeof global.clearStacksRemoteAvatars === 'function') {
        global.clearStacksRemoteAvatars();
      }
    } catch (e5) { /* ignore */ }

    setTimeout(function () {
      if (epoch !== leaveEpoch) return; // superseded by a newer cleanup/rejoin
      for (var i = 0; i < leavingConns.length; i++) {
        try { if (leavingConns[i].conn) leavingConns[i].conn.close(); } catch (e5) {}
      }
      destroyPeerNow(leavingPeer, leavingConn);
      if (pendingLeavePeer === leavingPeer) pendingLeavePeer = null;
      if (pendingLeaveConn === leavingConn) pendingLeaveConn = null;
    }, 280);
  }

  async function setupHost(lobbyNum) {
    cleanupMultiplayer();
    Lobby.lobbyNum = lobbyNum;
    Lobby.lobbyState = createLobbyState();
    Lobby.myPlayerId = 'dotminationvr-host-' + lobbyNum;
    Lobby.hostPlayerId = Lobby.myPlayerId;
    Lobby.lobbyState.players.push({
      id: Lobby.myPlayerId,
      nickname: (global.playerNickname || 'Host').slice(0, 12),
      mobile: false
    });
    assignSpectatorSlot(Lobby.myPlayerId);
    Lobby.isHost = false; // set true only after peer open (DodgeVR)
    Lobby.isMultiplayer = false;
    syncWindowState();
    setStatus('Creating lobby ' + lobbyNum + '...');

    var ice = await getIceServers();
    Lobby.peer = new Peer(Lobby.myPlayerId, {
      host: '0.peerjs.com', port: 443, secure: true,
      config: { iceServers: ice }
    });

    Lobby.peer.on('open', function () {
      Lobby.isMultiplayer = true;
      Lobby.isHost = true;
      Lobby.connectionState = 'connected';
      syncWindowState();
      setStatus('HOSTING Lobby ' + lobbyNum + ' - waiting for players');
      broadcastLobbyState();
    });

    Lobby.peer.on('connection', function (newConn) {
      if (Lobby.connections.length >= 13) {
        newConn.close();
        return;
      }
      var peerId = newConn.peer;
      var entry = {
        id: peerId,
        conn: newConn,
        isMobileSpectator: peerId.indexOf('dotminationvr-mspec-') === 0
      };
      newConn.on('open', function () {
        watchLink(newConn, function () {
          try { newConn.close(); } catch (e) { /* ignore */ }
          if (!Lobby.connections.some(function (c) { return c.id === peerId; })) return;
          Lobby.connections = Lobby.connections.filter(function (c) { return c.id !== peerId; });
          removePlayer(peerId);
          setStatus('HOSTING Lobby ' + lobbyNum + ' - ' + Lobby.connections.length + ' connected');
        });
        Lobby.connections.push(entry);
        newConn.send({ type: 'lobby-state', state: Lobby.lobbyState });
        setStatus('HOSTING Lobby ' + lobbyNum + ' - ' + Lobby.connections.length + ' connected');
      });
      newConn.on('data', function (data) {
        if (data && data.type === 'mobile-spectator') entry.isMobileSpectator = true;
        handleData(peerId, data, entry.isMobileSpectator);
      });
      newConn.on('close', function () {
        Lobby.connections = Lobby.connections.filter(function (c) { return c.id !== peerId; });
        removePlayer(peerId);
        setStatus('HOSTING Lobby ' + lobbyNum + ' - ' + Lobby.connections.length + ' connected');
      });
      // DodgeVR: data-channel error ≡ disconnect — don't leave ghosts in queue/seats
      newConn.on('error', function () {
        Lobby.connections = Lobby.connections.filter(function (c) { return c.id !== peerId; });
        removePlayer(peerId);
        setStatus('HOSTING Lobby ' + lobbyNum + ' - ' + Lobby.connections.length + ' connected');
      });
    });

    Lobby.peer.on('error', function (err) {
      // DodgeVR: host PeerJS error ⇒ full endMultiplayer so peers are not stuck
      console.warn('[StacksLobby] host error', err);
      setStatus('Host error: ' + (err && err.type ? err.type : 'unknown'));
      if (Lobby.isMultiplayer || Lobby.isHost) {
        try { endMultiplayer(); } catch (e) {
          try { cleanupMultiplayer(); } catch (e2) { /* ignore */ }
        }
      } else {
        Lobby.connectionState = 'idle';
        syncWindowState();
      }
    });
  }

  async function setupPeer(lobbyNum, asMobile) {
    cleanupMultiplayer();
    Lobby.lobbyNum = lobbyNum;
    Lobby.isHost = false;
    var peerIdNum = Date.now().toString(36) + Math.random().toString(36).substr(2, 4);
    Lobby.myPlayerId = asMobile ? ('dotminationvr-mspec-' + peerIdNum) : ('dotminationvr-peer-' + peerIdNum);
    Lobby.isMobileSpectator = !!asMobile;
    Lobby.isSpectator = !!asMobile;
    syncWindowState();
    setStatus(asMobile ? 'Spectating - opening peer...' : 'Joining lobby ' + lobbyNum + '...');

    var ice = await getIceServers();
    Lobby.peer = new Peer(Lobby.myPlayerId, {
      host: '0.peerjs.com', port: 443, secure: true,
      config: { iceServers: ice }
    });

    var hostId = 'dotminationvr-host-' + lobbyNum;
    return new Promise(function (resolve, reject) {
      var settled = false;
      function fail(msg) {
        if (settled) return;
        settled = true;
        Lobby.connectionState = 'idle';
        Lobby.isMultiplayer = false;
        syncWindowState();
        setStatus(msg);
        reject(new Error(msg));
      }
      function ok() {
        if (settled) return;
        settled = true;
        resolve(true);
      }

      var timer = setTimeout(function () {
        fail('Connection timed out to lobby ' + lobbyNum);
      }, 20000);

      Lobby.peer.on('open', function () {
        setStatus(asMobile ? 'Connecting to host...' : 'Connecting to host...');
        Lobby.conn = Lobby.peer.connect(hostId, { reliable: true });
        Lobby.conn.on('open', function () {
          clearTimeout(timer);
          Lobby.isMultiplayer = true;
          Lobby.isHost = false;
          Lobby.connectionState = 'connected';
          syncWindowState();
          if (asMobile) {
            Lobby.conn.send({ type: 'mobile-spectator', nickname: 'Spectator' });
            Lobby.conn.send({ type: 'hello', nickname: 'Spectator' });
            setStatus('WATCHING Lobby ' + lobbyNum);
          } else {
            Lobby.conn.send({
              type: 'hello',
              nickname: (global.playerNickname || 'Player').slice(0, 12)
            });
            setStatus('JOINED Lobby ' + lobbyNum);
          }
          ok();
        });
        Lobby.conn.on('data', function (data) { handleData(hostId, data, false); });
        var hostConn = Lobby.conn;
        hostConn.on('open', function () {
          watchLink(hostConn, function () {
            if (Lobby.conn !== hostConn) return;
            handleHostGone('connection-lost');
          });
        });
        Lobby.conn.on('error', function () {
          clearTimeout(timer);
          if (!settled) {
            fail('Connection failed to lobby ' + lobbyNum);
            return;
          }
          // Post-connect channel error — same as close (DodgeVR endMultiplayer)
          handleHostGone('host-left');
        });
        Lobby.conn.on('close', function () {
          // DodgeVR: close ⇒ full teardown. Never leave peers/spectators on a stale match.
          handleHostGone('host-left');
        });
      });
      Lobby.peer.on('error', function (err) {
        clearTimeout(timer);
        if (!settled) {
          fail('Peer error: ' + (err && err.type ? err.type : 'unknown'));
          return;
        }
        // Post-connect PeerJS error must tear down (DodgeVR always endMultiplayer)
        console.warn('[StacksLobby] peer error', err);
        handleHostGone('host-left');
      });
    });
  }

  async function connectToLobby(lobbyNum) {
    if (Lobby.isMultiplayer || Lobby.connectionState === 'connecting') return;
    voluntaryLeave = false; // explicit join clears leave suppression
    Lobby.connectionState = 'connecting';
    global.connectionState = 'connecting';
    setStatus('Connecting to lobby ' + lobbyNum + '...');
    var hostId = 'dotminationvr-host-' + lobbyNum;
    var hostTaken = !(await checkPeerAvailability(hostId));
    if (hostTaken) {
      try {
        await setupPeer(lobbyNum, false);
      } catch (e) {
        setStatus((e && e.message) || 'Join failed');
      }
    } else {
      await setupHost(lobbyNum);
    }
  }

  // DodgeVR-style mobile spectator: TURN + wait on real conn open (not a short poll).
  async function connectAsMobileSpectator(lobbyNum) {
    if (Lobby.isMultiplayer || Lobby.connectionState === 'connecting') {
      return { ok: false, error: 'Already connecting.' };
    }
    voluntaryLeave = false; // explicit Watch clears leave suppression
    Lobby.connectionState = 'connecting';
    global.connectionState = 'connecting';
    setStatus('Looking for lobby ' + lobbyNum + '...');
    var hostId = 'dotminationvr-host-' + lobbyNum;
    var hostTaken = !(await checkPeerAvailability(hostId));
    if (!hostTaken) {
      Lobby.connectionState = 'idle';
      syncWindowState();
      return { ok: false, error: 'No lobby found. Host must create it in VR first.' };
    }
    try {
      await setupPeer(lobbyNum, true);
      return { ok: true };
    } catch (e) {
      Lobby.connectionState = 'idle';
      syncWindowState();
      return { ok: false, error: (e && e.message) || 'Connect failed' };
    }
  }

  function sendQueueAction(action) {
    if (Lobby.isHost) handleQueueAction(Lobby.myPlayerId, action);
    else if (Lobby.conn && Lobby.conn.open) Lobby.conn.send({ type: 'queue-action', action: action });
  }

  function sendMatchAction(action, result) {
    if (Lobby.isHost) handleMatchAction(Lobby.myPlayerId, action, result);
    else if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send({ type: 'match-action', action: action, result: result || null });
    }
  }

  function sendCupEvent(evt) {
    evt = Object.assign({ type: 'cup-event', from: Lobby.myPlayerId }, evt);
    if (Lobby.isHost) {
      for (var i = 0; i < Lobby.connections.length; i++) {
        if (Lobby.connections[i].conn.open) Lobby.connections[i].conn.send(evt);
      }
      // Host already applied locally — do not echo through onCupEvent
    } else if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send(evt);
    }
  }

  function sendCupSnapshot(snap) {
    var msg = { type: 'cup-snapshot', snapshot: snap, from: Lobby.myPlayerId };
    if (Lobby.isHost) {
      for (var i = 0; i < Lobby.connections.length; i++) {
        if (Lobby.connections[i].conn.open) Lobby.connections[i].conn.send(msg);
      }
    } else if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send(msg);
    }
  }

  /** Broadcast lobby shared-replay messages (DodgeVR replay-state pattern). */
  function sendReplayMsg(msg) {
    if (!msg || !msg.type) return;
    msg = Object.assign({}, msg, { from: Lobby.myPlayerId });
    if (Lobby.isHost) {
      for (var i = 0; i < Lobby.connections.length; i++) {
        if (Lobby.connections[i].conn.open) Lobby.connections[i].conn.send(msg);
      }
    } else if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send(msg);
    }
  }

  function sendPlayerPose(pose) {
    var fromId = (pose && pose.from) || Lobby.myPlayerId;
    var msg = Object.assign({}, pose, { type: 'player-pose', from: fromId });
    if (Lobby.isHost) {
      for (var i = 0; i < Lobby.connections.length; i++) {
        if (Lobby.connections[i].conn.open) Lobby.connections[i].conn.send(msg);
      }
    } else if (Lobby.conn && Lobby.conn.open) {
      Lobby.conn.send(msg);
    }
  }

  function amMatchPlayer() {
    return isHumanMatchPlayer(Lobby.myPlayerId);
  }

  function canIControlMatch() {
    return canControlMatch(Lobby.myPlayerId);
  }

  function mySide() {
    if (!Lobby.lobbyState) return 'blue';
    var mp = Lobby.lobbyState.matchPlayers || {};
    // Seat assignment wins over any sticky isLobbyBotMatch from a prior match
    if (mp.red === Lobby.myPlayerId && mp.red !== '__BOT__') return 'red';
    if (mp.blue === Lobby.myPlayerId) return 'blue';
    // True vs-bot: local human always owns blue
    if (mp.red === '__BOT__' || Lobby.isLobbyBotMatch) return 'blue';
    return 'blue';
  }

  // Exports
  global.StacksLobby = Lobby;
  global.connectToLobby = connectToLobby;
  global.connectAsMobileSpectator = connectAsMobileSpectator;
  global.endMultiplayer = endMultiplayer;

  // Closing the page / app: tell the others right away instead of letting them time out
  function closeOnExit() {
    if (!Lobby.isMultiplayer) return;
    try { if (Lobby.isHost) broadcastHostLeaving(); } catch (e) { /* ignore */ }
    try { (Lobby.connections || []).forEach(function (c) { try { c.conn.close(); } catch (e2) { /* ignore */ } }); } catch (e3) { /* ignore */ }
    try { if (Lobby.conn) Lobby.conn.close(); } catch (e4) { /* ignore */ }
    try { if (Lobby.peer) Lobby.peer.destroy(); } catch (e5) { /* ignore */ }
  }
  global.addEventListener('pagehide', closeOnExit);
  global.addEventListener('beforeunload', closeOnExit);
  global.cleanupMultiplayer = cleanupMultiplayer;
  global.sendQueueAction = sendQueueAction;
  global.sendMatchAction = sendMatchAction;
  global.sendCupEvent = sendCupEvent;
  global.sendCupSnapshot = sendCupSnapshot;
  global.sendReplayMsg = sendReplayMsg;
  global.sendPlayerPose = sendPlayerPose;
  global.createLobbyState = createLobbyState;
  global.startLobbyMatch = startLobbyMatch;
  global.rematchInfo = rematchInfo;
  Lobby.rematchInfo = rematchInfo;
  global.endLobbyMatch = endLobbyMatch;
  global.broadcastLobbyState = broadcastLobbyState;
  global.setBoardSize = setBoardSize;
  global.getBoardSize = getBoardSize;
  global.setStartType = setStartType;
  global.getStartType = getStartType;
  global.requestStartType = requestStartType;
  global.getIceServers = getIceServers; // flat-compat.js (cross-play) reuses the TURN lookup
  Lobby.setStartType = setStartType;
  Lobby.getStartType = getStartType;
  Lobby.requestStartType = requestStartType;
  global.requestBoardSize = requestBoardSize;
  Lobby.setBoardSize = setBoardSize;
  Lobby.getBoardSize = getBoardSize;
  Lobby.requestBoardSize = requestBoardSize;
  Lobby.normalizeBoardSize = normalizeBoardSize;
  global.ensureLobbyMatchPublished = ensureLobbyMatchPublished;
  Lobby.ensureLobbyMatchPublished = ensureLobbyMatchPublished;
  Lobby.sendMatchStartedToConn = sendMatchStartedToConn;
  Lobby.sendSnapshotToConn = sendSnapshotToConn;
  Lobby.sendQueueAction = sendQueueAction;
  Lobby.sendMatchAction = sendMatchAction;
  Lobby.sendCupEvent = sendCupEvent;
  Lobby.sendCupSnapshot = sendCupSnapshot;
  Lobby.sendReplayMsg = sendReplayMsg;
  Lobby.sendPlayerPose = sendPlayerPose;
  Lobby.connectToLobby = connectToLobby;
  Lobby.connectAsMobileSpectator = connectAsMobileSpectator;
  Lobby.endMultiplayer = endMultiplayer;
  Lobby.amMatchPlayer = amMatchPlayer;
  Lobby.canControlMatch = canControlMatch;
  Lobby.canIControlMatch = canIControlMatch;
  Lobby.isHumanMatchPlayer = isHumanMatchPlayer;
  Lobby.pruneDisconnectedPlayers = pruneDisconnectedPlayers;
  Lobby.livePlayerIds = livePlayerIds;
  Lobby.removePlayer = removePlayer;
  Lobby.handleData = handleData;
  Lobby.handleHostGone = handleHostGone;
  Lobby.broadcastHostLeaving = broadcastHostLeaving;
  global.pruneDisconnectedPlayers = pruneDisconnectedPlayers;
  global.handleHostGone = handleHostGone;
  global.canIControlMatch = canIControlMatch;
  Lobby.mySide = mySide;
  Lobby.startLobbyMatch = startLobbyMatch;
  Lobby.endLobbyMatch = endLobbyMatch;

  global.isMultiplayer = false;
  global.isHost = false;
  global.isSpectator = false;
  global.isLobbyBotMatch = false;
  global.lobbyState = null;
  global.connectionState = 'idle';
  global.StacksLobbyStatus = '';
})(window);
