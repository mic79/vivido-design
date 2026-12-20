// v1.0.7
// Singleplayer modes are stable.
// Multiplayer mode is working, peerJS setup with TURN server.
// Partially divided into modules.
// Added experimental RTS mode.

// Import Tutorial Module
import * as tutorial from './modules/tutorial.js?v=2026112001';

// In-game notices instead of alert()/confirm(): browser popups are blocked inside a Discord
// Activity (and interrupt play elsewhere), so players never saw e.g. "Opponent has left".
function showNotice(message, opts) {
  opts = opts || {};
  $('.game-notice').remove();
  var $n = $('<div class="game-notice" role="alertdialog" aria-live="assertive"><div class="game-notice-card">' +
    '<p class="game-notice-text"></p><div class="game-notice-actions"></div></div></div>');
  $n.find('.game-notice-text').text(message);
  var $actions = $n.find('.game-notice-actions');
  var close = function () { $n.remove(); };
  if (opts.confirm) {
    $('<button type="button" class="game-notice-btn secondary"></button>').text(opts.noLabel || 'No')
      .on('click', function () { close(); if (opts.onNo) opts.onNo(); }).appendTo($actions);
    $('<button type="button" class="game-notice-btn"></button>').text(opts.yesLabel || 'Yes')
      .on('click', function () { close(); if (opts.onYes) opts.onYes(); }).appendTo($actions);
  } else {
    $('<button type="button" class="game-notice-btn"></button>').text(opts.okLabel || 'OK')
      .on('click', function () { close(); if (opts.onClose) opts.onClose(); }).appendTo($actions);
    if (opts.autoClose) setTimeout(function () { if ($.contains(document, $n[0])) close(); }, opts.autoClose);
  }
  $('body').append($n);
  $n.find('.game-notice-btn').last().trigger('focus');
}
window.showNotice = showNotice;

// ── Opponent disconnects: say what happened and offer clear next steps ──
var dropTimer = null;
var reconnectingAfterDrop = false;
var resumeMatch = false;      // peer: next 'ready' asks the host to continue the same board
var matchBoardLive = false;   // a match is on the board; reconnect must restore it, not start over
var pendingCatchUp = [];      // peer moves the host has not confirmed yet: { turn, dotIndex }
var opponentAway = false;     // opponent switched to another tab/app (they told us)
var RETURN_WAIT_MS = 60000;   // a dropped opponent gets this long to come back
var AWAY_WAIT_MS = 180000;    // …or this long when they said they switched away

var linkDropped = false;      // the game link died silently (network / device asleep), not a clean close
var lastVisibleAt = Date.now();
var wasHiddenAt = 0;

// How long to wait for the opponent to come back after the link ended:
// - either of us switched away (tab/app in the background): long
// - the link died silently (network drop, phone asleep): medium
// - clean close (page reload / tab closed without saying goodbye): short, as before
function returnWait() {
  var meAway = document.hidden || (wasHiddenAt && Date.now() - lastVisibleAt < 20000);
  if (opponentAway || meAway) return AWAY_WAIT_MS;
  if (linkDropped) return RETURN_WAIT_MS;
  return isHost ? 30000 : 15000;
}

function isSignallingError(t) {
  return t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed' || t === 'disconnected';
}

// The matchmaking server link (not the game link) can drop while a tab is in the background
// (timers are slowed, heartbeats stop). The match itself keeps running; the host just signs
// back in so the opponent can find it again if their link drops later.
// Not with PeerJS's peer.reconnect(): in 1.4.7 that makes every later connection attempt arrive
// twice, which breaks reconnecting. A fresh Peer under the same id is clean; the old one keeps
// the running game link until that ends.
var signalRetry = null;
var signalPending = null;
var hostSignal = null;        // { onConnection(c, viaPeer), config } set by setupHost
var retiredPeers = [];
function reconnectSignalling() {
  if (signalRetry) return;
  signalRetry = setTimeout(function () {
    signalRetry = null;
    // Peers sign in fresh on every reconnect attempt; only a host needs to stay reachable
    if (!isHost || !hostSignal || signalPending) return;
    if (!peer || peer.destroyed || !peer.disconnected) return;
    var old = peer;
    var np = new Peer(sessionID, { host: "0.peerjs.com", port: 443, secure: true, config: hostSignal.config });
    signalPending = np;
    np.on('open', function () {
      signalPending = null;
      if (peer !== old) { try { np.destroy(); } catch (e) {} return; }  // match ended meanwhile
      console.log('Signed back in to the matchmaking server as', sessionID);
      peer = np;
      retiredPeers.push(old);   // still carries the running game link
      wireHostSignal(np);
    });
    np.on('error', function (err) {
      // 'unavailable-id': the server still holds our id from the dropped link; it frees it shortly
      console.warn('Matchmaking sign-in failed, retrying:', err && err.type);
      if (signalPending === np) signalPending = null;
      try { np.destroy(); } catch (e) {}
    });
  }, 1500);
}

function wireHostSignal(p) {
  p.on('connection', function (c) { if (hostSignal) hostSignal.onConnection(c, p); });
  p.on('disconnected', function () { if (peer === p) reconnectSignalling(); });
  p.on('error', function (err) {
    console.warn('Matchmaking server error:', err && err.type);
    if (peer === p) reconnectSignalling();
  });
}

function destroyRetiredPeers() {
  var list = retiredPeers;
  retiredPeers = [];
  list.forEach(function (p) { if (p !== peer) { try { p.destroy(); } catch (e) {} } });
}

// Connection-setup messages; while reconnecting, the "trying to reconnect" message stays put
function setupStatus(msg) {
  if (!reconnectingAfterDrop) updateConnectingOverlay(msg);
}

// Peer reconnecting: try again every few seconds until the host answers or the wait runs out.
// A loop (not error callbacks) because an attempt made while offline can stall without an error.
var peerRetryAt = 0;
var peerRetryTimer = null;
function peerRetryLoop(slotNumber) {
  if (peerRetryTimer) clearInterval(peerRetryTimer);
  peerRetryAt = 0;
  peerRetryTimer = setInterval(function () {
    if (!reconnectingAfterDrop || hasConnected) { clearInterval(peerRetryTimer); peerRetryTimer = null; return; }
    if (Date.now() < peerRetryAt) return;
    peerRetryAt = Date.now() + 10000;   // give each attempt up to 10 s
    setupPeer(slotNumber);
  }, 1000);
}

// Safety net: during a match (or while waiting for the opponent to return) keep re-joining the
// matchmaking server whenever it dropped us, even if an attempt stalled without any event
setInterval(function () {
  if (hostSignal && peer && !peer.destroyed && peer.disconnected) reconnectSignalling();
}, 5000);

// ── Play while you wait: hosting keeps running in the background during a solo game ──
var bgHosting = false;        // host is signed in and waiting, while the player plays solo
var bgStartType = 'blank';
var bgAsking = null;
var hostDeclined = false;      // joiner: the host said "Not now"          // countdown timer of the "opponent joined" prompt

function startTypeLabel(t) { return t === 'half-filled' ? 'Half-Filled' : 'Blank'; }

// Shown in the waiting screen as soon as the host is signed in
function offerPlayWhileWaiting() {
  if (!isHost || hasConnected) return;
  var $card = $('.connecting-overlay .connecting-card');
  if (!$card.length || $card.find('.play-while-waiting').length) return;
  var $box = $('<div class="play-while-waiting">' +
    '<button type="button" class="play-while-waiting-btn">Play while you wait</button>' +
    '<p>Play a level or against the bot. You\'ll be asked as soon as someone joins.</p></div>');
  $box.find('button').on('click', startBgHosting);
  $card.find('.cancel-connection-btn').before($box);
}

function startBgHosting() {
  bgHosting = true;
  bgStartType = multiplayerStartType;
  isMultiplayer = false;          // the solo game runs as normal; the host link stays open
  gameMode = 'regular';
  $('.connecting-overlay').remove();
  $('.turn-indicator').remove();
  $('body').removeClass('mode-multiplayer mode-random mode-realTimeResource').addClass('mode-regular');
  $('.main-menu-modal [data-mode]').removeClass('selected');
  $('.main-menu-modal [data-mode="regular"]').addClass('selected');
  try { window.history.replaceState({}, document.title, window.location.pathname + '?mode=regular'); } catch (e) { /* not allowed here */ }
  showBgBanner();
  startAnim();
  openMainMenu('mode-regular');
}

function showBgBanner() {
  $('.bg-wait').remove();
  var $b = $('<div class="bg-wait" role="status"><span class="bg-wait-dot"></span>' +
    '<span class="bg-wait-text"></span><button type="button" class="bg-wait-cancel">Cancel</button></div>');
  $b.find('.bg-wait-text').text('Waiting for an opponent · ' + startTypeLabel(bgStartType));
  $b.find('.bg-wait-cancel').on('click', function () {
    showNotice('Stop waiting for an opponent? Your current game continues.', {
      confirm: true, yesLabel: 'Stop waiting', noLabel: 'Keep waiting', onYes: stopBgHosting
    });
  });
  $('body').append($b);
}

function stopBgHosting() {
  if (bgAsking) { clearInterval(bgAsking); bgAsking = null; }
  bgHosting = false;
  $('.bg-wait').remove();
  cleanup();
  clearSessionInfo();
  isHost = false;
}

// Someone joined while the host plays solo: ask, with a short countdown that starts the match
// (a joining player gives up after a few seconds without a board)
function askToStartBgMatch() {
  if (bgAsking) return;
  var left = 6;
  showNotice('An opponent joined your ' + startTypeLabel(bgStartType) + ' match! Your current game will end.', {
    confirm: true,
    yesLabel: 'Play now (' + left + ')',
    noLabel: 'Not now',
    onYes: acceptBgMatch,
    onNo: declineBgMatch
  });
  bgAsking = setInterval(function () {
    left--;
    var $yes = $('.game-notice .game-notice-btn').last();
    if (!$yes.length) { clearInterval(bgAsking); bgAsking = null; return; }
    $yes.text('Play now (' + Math.max(0, left) + ')');
    if (left <= 0) $yes.trigger('click');
  }, 1000);
}

function acceptBgMatch() {
  if (bgAsking) { clearInterval(bgAsking); bgAsking = null; }
  bgHosting = false;
  $('.bg-wait').remove();
  if (!conn || !conn.open) { showNotice('The player who joined left again.', { autoClose: 4000 }); stopBgHosting(); return; }
  if (gameMode === 'realTimeResource') { try { rtrMode.stopRealTimeResourceGame(); } catch (e) { /* ignore */ } }
  // Stop the solo game cleanly
  gsap.killTweensOf(incrementDotStage);
  $('.dot.increment').removeClass('increment');
  $('.field').removeClass('animating');
  $('.end.overlay, .game-notice').remove();
  $('.modal').removeClass('active');
  $('body').removeClass('modal-open mode-regular mode-random mode-realTimeResource').addClass('mode-multiplayer');
  isMultiplayer = true;
  isHost = true;
  gameMode = 'multiplayer';
  multiplayerStartType = bgStartType;
  try { window.history.replaceState({}, document.title, window.location.pathname + '?mode=multiplayer'); } catch (e) { /* ignore */ }
  hostSendOpeningBoard();
  try { updateTurnIndicator(); } catch (e) { /* ignore */ }
}

function declineBgMatch() {
  if (bgAsking) { clearInterval(bgAsking); bgAsking = null; }
  // 'declined' lets newer clients explain it; 'modeSwitch' ends the match on every client
  try { if (conn && conn.open) { conn.send({ type: 'declined' }); conn.send({ type: 'modeSwitch' }); } } catch (e) { /* ignore */ }
  setTimeout(function () {
    stopBgHosting();
    showNotice('Stopped waiting for opponents. Pick Multiplayer in Game Modes to host again.', { autoClose: 5000 });
  }, 150);
}

function showOpponentAway(on) {
  $('.opponent-away').remove();
  if (on) $('body').append('<div class="opponent-away" role="status">Your opponent switched away from the game. Waiting for them to come back…</div>');
}

// Tell the opponent when this tab goes to the background / comes back, and re-join the
// matchmaking server if it dropped us meanwhile
document.addEventListener('visibilitychange', function () {
  var away = document.hidden;
  if (away) wasHiddenAt = Date.now(); else lastVisibleAt = Date.now();
  if (conn && conn.open && hasConnected) {
    try { conn.send({ type: away ? 'away' : 'back' }); } catch (e) { /* link already gone */ }
  }
  if (!away) {
    reconnectSignalling();
    // The link often dies while the app is backgrounded, and that close is easy to miss.
    resumePeerIfDropped();
  }
});

// Peer came back to a match whose link is already gone: rejoin the same seat and board.
function resumePeerIfDropped() {
  if (!isMultiplayer || hasConnected || reconnectingAfterDrop || !matchBoardLive) return;
  var session = getSessionInfo();
  if (!session || session.role !== 'peer') return;
  resumeMatch = true;
  multiplayerStartType = session.startType || multiplayerStartType;
  isHost = false;
  connectionState = CONNECTION_STATES.CONNECTING;
  showOpponentAway(false);
  showConnectingOverlay();
  updateConnectingOverlay("Lost the connection to your opponent. Trying to reconnect…");
  watchForReturn(returnWait());
  peerRetryLoop(session.slotNumber);
}

function friendlyConnectionError(type) {
  switch (type) {
    case 'peer-unavailable':
      return "Couldn't reach the other player. They may have left.";
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return "Can't reach the matchmaking server. Check your internet connection and try again.";
    case 'unavailable-id':
      return 'That game slot was just taken. Please try again.';
    case 'browser-incompatible':
    case 'webrtc':
      return "This browser can't connect directly to other players.";
    default:
      return 'Something went wrong while connecting. Please try again.';
  }
}

function clearDropWatch() {
  if (dropTimer) clearTimeout(dropTimer);
  dropTimer = null;
  reconnectingAfterDrop = false;
}

// Give the opponent `ms` to come back (longer when they said they switched away), then tell
// the player they left
function watchForReturn(ms) {
  if (dropTimer) clearTimeout(dropTimer);
  reconnectingAfterDrop = true;
  dropTimer = setTimeout(opponentGone, ms);
}

function opponentGone() {
  if (!reconnectingAfterDrop) return;
  var startType = multiplayerStartType;
  clearDropWatch();
  resumeMatch = false;
  opponentAway = false;
  showOpponentAway(false);
  hasConnected = false;
  resetMultiplayerState();
  $('.connecting-overlay').remove();
  showNotice('Your opponent left the game.', {
    confirm: true,
    yesLabel: 'Find a new opponent',
    noLabel: 'Single player',
    onYes: function () {
      cleanup();
      clearSessionInfo();
      multiplayerStartType = startType;
      gameMode = 'multiplayer';
      showConnectingOverlay();
      updateConnectingOverlay('Looking for a new opponent…');
      startMultiplayerConnection();
    },
    onNo: goSinglePlayer
  });
}

function goSinglePlayer() {
  clearDropWatch();
  hasConnected = false;
  resetMultiplayerState();
  $('.connecting-overlay').remove();
  isMultiplayer = false;
  isHost = false;
  gameMode = 'regular';
  $('body').removeClass('mode-multiplayer mode-random').addClass('mode-regular');
  $('.main-menu-modal [data-mode]').removeClass('selected');
  $('.main-menu-modal [data-mode="regular"]').addClass('selected');
  var params = new URLSearchParams(window.location.search);
  params.set('mode', 'regular');
  try { window.history.replaceState({}, document.title, window.location.pathname + '?' + params.toString()); } catch (e) { /* not allowed here */ }
  startAnim();
}

// "Last updated" in the menu: the date this page was actually published (its Last-Modified
// header, via document.lastModified) plus the build number, so you can see which version runs.
(function showLastUpdated() {
  var el = document.getElementById('last-updated');
  if (!el) { document.addEventListener('DOMContentLoaded', showLastUpdated, { once: true }); return; }
  var d = new Date(document.lastModified);
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var when = isNaN(d.getTime()) ? '' : d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  var build = el.getAttribute('data-build') || '';
  if (when) el.textContent = 'Last updated: ' + when + (build ? ' (build ' + build + ')' : '');
})();
// Import Timer Utilities and getStageNumber
import { isEven, hexToRgb, showTimer, resetTimer, startTimer, stopTimer, getStageNumber, recordMove, lastMoveMs, freezeTimerAtLastMove } from './modules/utils.js?v=2026112001';
// Import Bot Logic
import { getBotMove, cancelBotChoice } from './modules/botLogic.js?v=20261211g';
// Import Real-Time Resource Mode Module
import * as rtrMode from './modules/realTimeResourceMode.js?v=20261220m';

// Assume other modules will be imported later if needed
// import * as state from './modules/state.js';
// import * as ui from './modules/ui.js';
// import * as gameLogic from './modules/gameLogic.js';
// import * as storage from './modules/storage.js';
// import * as audio from './modules/audio.js';
// import { isEven, resetTimer, stopTimer, startTimer, showTimer } from './modules/utils.js?v=2026112001';

// Dark Mode
function screenTest(e) {
  if (e.matches) {
    $('body').addClass('dark-mode');
  } else {
    $('body').removeClass('dark-mode');
  }
}

$( document ).ready(function() {
  var isDarkMode = window.matchMedia('(prefers-color-scheme:dark)')[0];
  if(isDarkMode) {
    isDarkMode.addEventListener('change', screenTest);
  }
});
// END Dark Mode

// Multiplayer Connection Management
const CONNECTION_STATES = {
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected'
};

let peer, conn, sessionID;
const MAX_LOBBIES = 10;
let hasConnected = false;
let connectionState = CONNECTION_STATES.DISCONNECTED;

// Session persistence
function saveSessionInfo(slotNumber, role) {
  localStorage.setItem('dotminationSession', JSON.stringify({
    slotNumber,
    role,
    startType: multiplayerStartType, // <<< Save start type
    timestamp: Date.now()
  }));
}

function getSessionInfo() {
  try {
    const session = JSON.parse(localStorage.getItem('dotminationSession'));
    // Ensure session exists and has a startType
    if (!session || !session.startType) return null; 

    // Check if session is not too old (e.g., 5 minutes)
    if (Date.now() - session.timestamp > 5 * 60 * 1000) {
      localStorage.removeItem('dotminationSession');
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

function clearSessionInfo() {
  localStorage.removeItem('dotminationSession');
}

// LocalStorage
var myStorage = window.localStorage;

Storage.prototype.setObj = function(key, obj) {
  var data = this.setItem(key, JSON.stringify(obj));
  return data;
};

Storage.prototype.getObj = function(key) {
  var data = JSON.parse(this.getItem(key));
  return data;
};

//myStorage.clear();

var myDotmination = (myStorage.getObj("myDotmination") !== null) ? myStorage.getObj("myDotmination") : {'level': 1, 'levels': {'level1': {time:null}}};

// END LocalStorage

let level = (myDotmination !== null) ? myDotmination.level : 1,
    gameMode = 'regular',
    stage_amount = 5,
    dot_size = 64,
    dots, // This will be our main jQuery collection of all dot elements
    winW,
    winH,
    dotRows,
    dotCols;

$('body').addClass('mode-'+gameMode);
$('.main-menu-modal [data-mode="' + gameMode + '"]').addClass('selected');

$('.level-value').html(level);

var maxRows = 9;
var maxCols = 5;

var playerArray = ["player--1", "player--2"];
var randomNumber = Math.floor(Math.random() * playerArray.length);
var currentPlayer = "player--1"; //playerArray[randomNumber];
var moveAmount = 0;
var levelsArray = (myDotmination !== null && myDotmination.levels) ? myDotmination.levels : {'level0': {}};
var timeBest;
var timeDiff;
var delayedCall;
var botDifficulty = 'random'; // Options: 'random', 'smart'
let recentBotMoves = []; // Array to keep track of recent bot moves

// Variables for sound pitch progression
let chainReactionCounter = 0;
let chainAnchor = 0;
let chainJobs = 0;
let schedulingDepth = 0;
let chainStepShown = 0;
let lastChainStepEl = null;
let dotNeighbors = [];
let chainStyle = "ripple";
const cellStyleOrder = ["dot", "atom", "blob"];
let cellStyle = "dot";
let showStageNumbers = false;
let hapticEnabled = true;
let localHapticClick = false;
try {
  const savedChain = localStorage.getItem("dotmination-chain");
  if (savedChain === "classic" || savedChain === "ripple") chainStyle = savedChain;
  const savedCells = localStorage.getItem("dotmination-cells");
  if (cellStyleOrder.indexOf(savedCells) !== -1) cellStyle = savedCells;
  showStageNumbers = localStorage.getItem("dotmination-numbers") === "1";
  hapticEnabled = localStorage.getItem("dotmination-haptics") !== "0";
} catch (e) {}
const basePitch = 1.0;
const pitchStep = 0.05; // Increase pitch by 5% each time
const HAPTIC_TAP = 10;
const HAPTIC_BURST = [10, 10, 10];

// Add after your existing variables
let isMultiplayer = false;
let isHost = false;
let multiplayerStartType = 'blank'; // Default start type
let processingOpponentMove = false; // Flag to track opponent move processing
let initialSyncComplete = false; // Flag for client initial sync
let initialUrlCheckComplete = false; // <<< Add this flag
let matchStarter = "player--1"; // Player who starts the current match
let hostReadyForRematch = false;
let peerReadyForRematch = false;

// Remove all existing click handlers for .end
$("body").off("click", ".end, .end *");

// Single consolidated click handler for end overlay actions
$("body").on("click", ".end .card p", function(e) {
  e.preventDefault();
  e.stopPropagation();
  
  if ($(this).hasClass('retry')) {
    // Retry current map/level
    if (isMultiplayer) {
      // --- Multiplayer Rematch Logic ---
      if (conn) {
        // 1. Send ready signal for rematch
        console.log("Sending rematchReady signal");
        conn.send({ type: 'rematchReady' });
        
        // 2. Set local readiness
        if (isHost) {
          hostReadyForRematch = true;
        } else {
          peerReadyForRematch = true;
        }
        
        // 3. Clear the overlay and say what happens next
        $(".end").remove();
        const oppReady = isHost ? peerReadyForRematch : hostReadyForRematch;
        if (!oppReady) showRematchStatus('Rematch requested. Waiting for your opponent to accept…');

        // 4. Check if opponent is already ready
        if (isHost && peerReadyForRematch) {
          console.log("Both players ready for rematch (Host perspective)");
          // If peer was already ready, host initiates the game start
          hostInitiateRematchStart();
        } else if (!isHost && hostReadyForRematch) {
          console.log("Both players ready for rematch (Peer perspective)");
          // Peer just waits for host to send game state
          // Reset local flags - host will send game state which triggers UI updates
          hostReadyForRematch = false;
          peerReadyForRematch = false;
          initialSyncComplete = false; // <<< ADD THIS LINE
        }
      }
      // Return here to prevent single-player logic execution
      return; 
      // --- End Multiplayer Rematch Logic ---
    }
    
    // --- Single Player Retry Logic ---
    if (gameMode === 'random') {
      var urlParams = new URLSearchParams(window.location.search);
      var map = urlParams.get('map');
      if (map) {
        // Preserve the current map
        setDots();
        buildMapFromString(map);
        dots = $(".dot");
        currentPlayer = "player--2";
        $(".field").addClass(currentPlayer);
        $(".end").remove();
        showTimer(); // Use imported function
        resetTimer(); // Use imported function
        startTimer(); // Use imported function
        updatePlayerScoresUI(); // <<< Update scores here
        return;
      }
    } else if (gameMode === 'regular') {
      // For regular mode, just restart current level
      var newUrl = window.location.pathname + '?mode=regular&level=' + level;
      window.history.replaceState({}, document.title, newUrl);
    }
    startAnim();
  } 
  else if ($(this).hasClass('new-map')) {
    // Generate new random map
    var newUrl = window.location.pathname + '?mode=random';
    window.history.replaceState({}, document.title, newUrl);
    startAnim();
  }
  else if (gameMode === 'regular') {
    // Next level - increment here
    if (level < 200) { // <<< Changed from 100 to 200
      level++;
    } else {
      level = 1;
    }
    var newUrl = window.location.pathname + '?mode=regular&level=' + level;
    window.history.replaceState({}, document.title, newUrl);
    startAnim();
  }
});

// Prevent clicks on overlay and card from triggering actions
$("body").on("click", ".end, .end .card", function(e) {
  if ($(e.target).hasClass('end') || $(e.target).hasClass('card')) {
    e.preventDefault();
    e.stopPropagation();
  }
});

$(".field").off("click", ".dot").on("click", ".dot", function(e) {
  let clickedDot = $(this);
  // Solo vs the bot: a real click during the bot's turn (it "thinks" for 1 s) must not play
  // the bot's move. The bot's own moves are synthetic clicks (isTrusted false).
  if (!isMultiplayer && gameMode !== 'realTimeResource' && !tutorial.isTutorialActive() &&
      currentPlayer === playerArray[0] && e && e.originalEvent && e.originalEvent.isTrusted) {
    return;
  }
  let clickedIndex = clickedDot.index();

  // <<< TUTORIAL CHECK: Call module function >>>
  if (tutorial.isTutorialActive()) {
    // Let the tutorial module handle/ignore the click first
    if (tutorial.handleTutorialDotClick(clickedIndex)) {
      // If tutorial handled (ignored) the click, stop here.
      //console.log("Dot click handled (ignored) by tutorial module.");
      return;
    }
    // If tutorial didn't handle it (returned false), proceed below.
  }
  // <<< END TUTORIAL CHECK >>>

  if (gameMode === 'realTimeResource') {
    localHapticClick = true;
    rtrMode.handleRealTimeDotClick(clickedDot, playerArray[1]);
    localHapticClick = false;
    return; // RTR mode handles its own logic post-click
  }

  // Multiplayer turn check
  if (isMultiplayer) {
    const isMyTurn = (isHost && currentPlayer === "player--1") || (!isHost && currentPlayer === "player--2");
    if (!isMyTurn) {
      console.log("Not your turn");
      haptic(HAPTIC_TAP);
      return;
    }
  }
  
  if (!$(this).closest(".field").hasClass("animating") &&
      ($(this).hasClass(currentPlayer) || !$(this).is('[class*="player--"]'))) {
    
    // Reset the pitch counter at the start of a new move/chain
    chainReactionCounter = 0;
    if (!isMultiplayer && gameMode !== 'realTimeResource') recordMove(); // match time = last move
    
    // If it's multiplayer, send the move to opponent before processing it.
    // The turn number lets the host ignore a repeat and lets us resend a move
    // it missed while its app was in the background.
    if (isMultiplayer && !isHost) {
      pendingCatchUp.push({ turn: moveAmount, dotIndex: clickedIndex });
      if (conn && conn.open) {
        try { conn.send({ type: 'move', dotIndex: clickedIndex, turn: moveAmount }); } catch (e) { /* resend when the host is back */ }
      }
    } else if (isMultiplayer && conn && conn.open) {
      try { conn.send({ type: 'move', dotIndex: clickedIndex, turn: moveAmount }); } catch (e) { /* link down */ }
    }
    
    $(this).closest(".field").addClass("animating");
    $(this)
      .attr("data-increment", parseInt($(this).attr("data-increment")) + 1)
      .addClass("increment");
    // Pass the initiating player (currentPlayer) to incrementDotStage
    localHapticClick = true;
    incrementDotStage($(this), currentPlayer);
    localHapticClick = false;
  } else {
    haptic(HAPTIC_TAP);
  }
});

function sendCatchUp() {
  if (isHost || !conn || !conn.open || !pendingCatchUp.length) return;
  pendingCatchUp.forEach(function (m) {
    try { conn.send({ type: 'move', dotIndex: m.dotIndex, turn: m.turn }); } catch (e) { /* try again on the next signal */ }
  });
}

function nextPlayer() {
  console.log("nextPlayer called. isMultiplayer:", isMultiplayer, "gameMode:", gameMode, "currentPlayer:", currentPlayer);

  $(".field").removeClass(currentPlayer);
  if (currentPlayer == playerArray[0]) { // Bot's turn (Player 1)
    currentPlayer = playerArray[1];
    gsap.to("html", 0, {"--color-current": 'var(--color-2)'});
  } else { // User's turn or other player in MP
    currentPlayer = playerArray[0];
    gsap.to("html", 0, {"--color-current": 'var(--color-1)'});
    if(delayedCall) {
      delayedCall.kill();
    }
    cancelBotChoice();
    // Only schedule bot action if not in multiplayer and not in tutorial steps 1-4
    if (!isMultiplayer && !(tutorial.isTutorialActive() && window.tutorialStep < 5) && gameMode !== 'realTimeResource') { 
      console.log("Scheduling bot action. Difficulty:", botDifficulty);
      
      // Prepare gameState for the bot
      const currentGameState = {
          dots: $(".dot"), // All dots
          player1Dots: $(".dot.player--1"), // Bot's dots
          player2Dots: $(".dot.player--2"), // Opponent's dots (user)
          targets: $(".dot:not(.player--2)") // Dots bot can click (empty or its own)
          // hitTest, recentMoves, visualFeedbackDelay will be passed directly to getBotMove
      };

      // The actual call to getBotMove, which will then internally call the appropriate bot action
      // Draggable.hitTest is passed directly as it's a global from a library
      // BOT_CONSTANTS.VISUAL_FEEDBACK_DELAY was 1000
      // 0.1s to choose, then the dashed ring shows for 0.9s, then the tap. Same 1s think as before.
      delayedCall = gsap.delayedCall(0.1, getBotMove, [currentGameState, botDifficulty, recentBotMoves, Draggable.hitTest, 900]);
    }
  }
  $(".field").addClass(currentPlayer);
  moveAmount++;

  // Update turn indicator locally first for responsiveness
  // Only update if not in tutorial steps 1-4 OR if it's multiplayer
  // <<< FIX: Check tutorial state using the module >>>
  if (isMultiplayer || !tutorial.isTutorialActive() || tutorialStep >= 5) {
      updateTurnIndicator();
  }

  // Send authoritative game state update from host instead of just turn info
  if (isMultiplayer && isHost && conn) { // Only host sends state after their turn
    console.log("Host sending gameState after turn completion");
    conn.send({
      type: 'gameState',
      currentPlayer: currentPlayer, // The NEW current player (opponent)
      moveAmount: moveAmount,
      mapString: generateMapString(), // Current board state
      fieldClasses: $('.field').attr('class') // Reflects new current player
    });
  } else if (gameMode === 'realTimeResource') {
    // In RTR mode, there are no "turns" like this.
    // Bot actions are handled by rtrMode.runBotLogic interval.
    // Player actions are direct.
  }
}
//nextPlayer();

function playerClassClear() {
  return playerArray.join(" ");
}

function incrementDotStage(trgt, player = currentPlayer, fromQueue = false, distance = 0) {
  // Blitz is built on the ripple chain (simultaneous bursts, blocked cells), so it always uses it.
  if (chainStyle === "ripple" || gameMode === "realTimeResource") {
    incrementDotStageRipple(trgt, player, fromQueue, distance);
    return;
  }
  incrementDotStageClassic(trgt, player);
}

function incrementDotStageClassic(trgt, player = currentPlayer) {
  const dotIndex = trgt.index();
  let isStage4 = trgt.hasClass('stage--4');

  // --- Tutorial Step 2 Check (before stage changes) ---
  let justCompletedStep2 = false;
  if (window.isTutorialMode && window.tutorialStep === 2 && isStage4 && dotIndex === window.tutorialTargetDotIndex && player === 'player--2') {
    console.log("Tutorial Step 2: Player is about to explode the target dot.");
    justCompletedStep2 = true; // Mark completion, check will happen after animation
    console.log("Tutorial Step 2: justCompletedStep2 flag SET to true"); // <<< ADD LOG
  }
  // --- End Tutorial Step 2 Check ---

  // If a player is explicitly passed (for handling opponent moves),
  // use that player. Otherwise, use the global currentPlayer.
  const effectivePlayer = player;
  console.log(`incrementDotStage called for index: ${trgt.index()} by effectivePlayer: ${effectivePlayer}`);

  // console.log('>> index: ' + trgt.index());
  trgt.attr("data-increment", parseInt(trgt.attr("data-increment")) - 1);
  if (parseInt(trgt.attr("data-increment")) <= 0) {
    trgt.removeClass("increment");
  }
  if (!trgt.is('[class*="stage--"]')) {
    trgt.addClass("stage--1 " + effectivePlayer);
    showIncrementAnimation(trgt, 1, effectivePlayer); // <<< Pass effectivePlayer to animation
    updatePlayerScoresUI(); // <<< Update score here
  } else {
    for (let i = 1; i <= stage_amount; i++) {
      var currStage = trgt.is('[class*="stage--' + i + '"]');
      if (currStage && i < stage_amount) {
        trgt
          .removeClass("stage--" + i)
          .removeClass(playerClassClear)
          .addClass("stage--" + (i + 1) + " " + effectivePlayer);
        showIncrementAnimation(trgt, 1, effectivePlayer); // <<< Pass effectivePlayer to animation
        updatePlayerScoresUI(); // <<< Update score here
        if (gameMode === 'realTimeResource') {
          animateNextDot(effectivePlayer); // Always pass effectivePlayer in RTR mode
        } else {
          animateNextDot(); // Use default for other modes
        }
        return;
      } else if (currStage && i == stage_amount) {
        trgt.removeClass("stage--" + i).removeClass(playerClassClear);
        updatePlayerScoresUI(); // <<< Update score here (dot became neutral)
        haptic(HAPTIC_BURST);
        let k = dots.length;
        while (--k > -1) {
          if (
            Draggable.hitTest(dots[k], trgt.find(".hitarea")) &&
            k != trgt.index()
          ) {
            var neighborDot = $(dots[k]); // Store neighbor dot in variable
            neighborDot.addClass("increment");
            neighborDot.filter(function () {
              $(this).attr(
                "data-increment",
                parseInt($(this).attr("data-increment")) + 1
              );
            });
            showIncrementAnimation(neighborDot, 1, effectivePlayer); 
          }
        }
      }
    }
  }
  if (gameMode === 'realTimeResource') {
    animateNextDot(effectivePlayer, justCompletedStep2); // Always pass effectivePlayer in RTR mode
  } else {
    animateNextDot(undefined, justCompletedStep2); // Use default for other modes
  }
}

function animateNextDot(player = currentPlayer, justCompletedStep2) {
  if (chainStyle === "ripple" || gameMode === "realTimeResource") {
    animateNextDotRipple(player, justCompletedStep2);
    return;
  }
  animateNextDotClassic(player, justCompletedStep2);
}

function animateNextDotClassic(player = currentPlayer, justCompletedStep2) {
  const effectivePlayer = player;

  if ($(".dot.increment").length > 0) {
    var next = $(".dot.increment").eq(0);
    // For RTS mode, resolve chain instantly (no delay). For other modes, keep original delay.
    if (gameMode === 'realTimeResource') {
      gsap.delayedCall(0, incrementDotStage, [next, effectivePlayer]); 
    } else {
      gsap.delayedCall(0.1, incrementDotStage, [next]); 
    }
  } else {
    $(".field").removeClass("animating");

    // --- RTS MODE: Clear chain lock when chain is finished ---
    if (gameMode === 'realTimeResource' && typeof rtrMode.clearActiveChainPlayerLock === 'function') {
      rtrMode.clearActiveChainPlayerLock();
    }

    // <<< FIX: Call tutorial module completion check >>>
    if (tutorial.isTutorialActive()) {
        // Check if tutorial info was stored by handleTutorialDotClick
        if (window.tutorialCheckInfo && typeof tutorial.handleTutorialCompletionCheck === 'function') {
            console.log(`Animation complete, calling tutorial check for Step: ${window.tutorialCheckInfo.step}, Index: ${window.tutorialCheckInfo.index}`);
            // Pass the stored step and index
            tutorial.handleTutorialCompletionCheck(window.tutorialCheckInfo.step, window.tutorialCheckInfo.index);
            // Clear the info after use
            window.tutorialCheckInfo = null; // <<< ADD THIS LINE TO CLEAR INFO AFTER USE
        } else {
             console.log("Animation complete, but no tutorial check info found or function missing.");
        }
    }

    /* Commented out original logic
    if (isTutorialMode) {
        updateTutorialFeedback();
        checkTutorialStepCompletion();
    }
    */

    const shouldCheckState = !isMultiplayer || isHost || !processingOpponentMove;

    if (shouldCheckState) {
       // In RTR mode, checkDotmination might still be relevant after an explosion sequence completes.
       checkDotmination();
    }

    if (processingOpponentMove) {
      processingOpponentMove = false;
    }
  }
}

function haptic(pattern) {
  if (!hapticEnabled || pattern == null) return false;
  try {
    const native = navigator.notification && navigator.notification.vibrate;
    if (typeof native === "function") {
      native.call(navigator.notification, pattern);
      return true;
    }
  } catch (e) {}
  try {
    if (typeof navigator.vibrate === "function") return navigator.vibrate(pattern);
  } catch (e) {}
  return false;
}

function rippleBounce(dot) {
  if (chainStyle !== "ripple" || typeof gsap === "undefined" || gameMode === "realTimeResource") return;
  const el = dot.get(0);
  if (!el) return;
  const target = (cellStyle === "blob") ? blobPipFor(el) : el;
  if (!target) return;
  gsap.killTweensOf(target);
  target.classList.add("pip-bounce");
  gsap.fromTo(target, { "--pip-scale": 1 }, {
    "--pip-scale": 0.9,
    duration: 0.2,
    ease: "power2.inOut",
    yoyo: true,
    repeat: 1,
    overwrite: true,
    onComplete: function () {
      target.classList.remove("pip-bounce");
      target.style.removeProperty("--pip-scale");
    }
  });
}

function showChainStep(step, player) {
  if (chainStyle !== "ripple" || gameMode === "realTimeResource" || typeof gsap === "undefined") return;
  const field = document.querySelector(".field");
  if (!field) return;
  const el = document.createElement("div");
  el.className = "chain-step";
  el.textContent = "Chain x" + step;
  el.style.color = player === "player--1" ? "var(--color-1)" : "var(--color-2)";
  field.appendChild(el);
  lastChainStepEl = el;
  gsap.fromTo(el, { xPercent: -50, y: 0, opacity: 1 }, {
    xPercent: -50,
    y: -220,
    opacity: 0,
    duration: 1.4,
    ease: "power1.out",
    onComplete: function () {
      el.remove();
      if (lastChainStepEl === el) lastChainStepEl = null;
    }
  });
}

function holdLastChainStep() {
  const el = lastChainStepEl;
  if (!el || !el.isConnected || typeof gsap === "undefined") return;
  const y = Number(gsap.getProperty(el, "y")) || 0;
  gsap.killTweensOf(el);
  gsap.set(el, { opacity: 1 });
  gsap.to(el, { y: y - 80, duration: 2.2, ease: "power1.out" });
  gsap.to(el, {
    opacity: 0,
    duration: 0.8,
    delay: 1.2,
    ease: "power1.in",
    onComplete: function () {
      el.remove();
      if (lastChainStepEl === el) lastChainStepEl = null;
    }
  });
}

function clearChainSchedule() {
  if (typeof gsap !== "undefined") {
    gsap.killTweensOf(incrementDotStage);
    $(".dot").each(function () {
      gsap.killTweensOf(this);
      this.classList.remove("pip-bounce");
      this.style.removeProperty("--pip-scale");
    });
    gsap.killTweensOf(".chain-step");
  }
  $(".chain-step").remove();
  chainAnchor = 0;
  chainJobs = 0;
  schedulingDepth = 0;
  chainStepShown = 0;
  lastChainStepEl = null;
}

function delayForHop(distance, indexInRing) {
  if (distance <= 0) return 0;
  // The click and the first cell it sets off happen together. The wave
  // then runs outward as a short cascade, so a ring flows instead of
  // popping as one block after a pause. Real-time mode runs it faster,
  // but still slow enough to follow.
  const rtr = gameMode === "realTimeResource";
  const hop = rtr ? 0.12 : 0.18;
  const stagger = rtr ? 0.03 : 0.07;
  if (distance === 1 && indexInRing === 0) return 0;
  if (typeof gsap === "undefined") return hop;
  const elapsed = gsap.globalTimeline.time() - chainAnchor;
  const target = (distance - 1) * hop + indexInRing * stagger;
  const remaining = target - elapsed;
  return remaining > 0.02 ? remaining : stagger;
}

function buildDotNeighbors() {
  const boxes = [];
  dots.each(function () {
    const left = parseFloat(this.style.left);
    const top = parseFloat(this.style.top);
    boxes.push({ l: left, r: left + dot_size, t: top, b: top + dot_size });
  });
  const inset = dot_size * 0.005;
  // Blitz can block cells: they take no part in chains.
  const blocked = dots.map(function () { return this.classList.contains("rtr-blocked"); }).get();
  dotNeighbors = boxes.map((origin, index) => {
    if (blocked[index]) return [];
    const hit = { l: origin.l - inset, r: origin.r + inset, t: origin.t - inset, b: origin.b + inset };
    const list = [];
    for (let k = 0; k < boxes.length; k++) {
      if (k === index || blocked[k]) continue;
      const box = boxes[k];
      if (!(box.r < hit.l || box.l > hit.r || box.b < hit.t || box.t > hit.b)) list.push(k);
    }
    return list;
  });
}

function enqueueExplosionNeighbors(trgt, effectivePlayer, distanceFromStart) {
  const originIndex = trgt.index();
  const nextDistance = distanceFromStart + 1;
  if (!dotNeighbors || dotNeighbors.length !== dots.length) buildDotNeighbors();
  const neighbors = (dotNeighbors[originIndex] || []).map((index) => $(dots[index]));
  schedulingDepth++;
  neighbors.forEach((neighbor, indexInRing) => {
    const pending = parseInt(neighbor.attr("data-increment"), 10);
    neighbor.attr("data-increment", (Number.isFinite(pending) ? pending : 0) + 1);
    neighbor.addClass("increment");
    chainJobs++;
    const delay = delayForHop(nextDistance, indexInRing);
    gsap.delayedCall(delay, incrementDotStage, [neighbor, effectivePlayer, true, nextDistance]);
  });
  schedulingDepth--;
}

// Blitz: several 5-dot cells burst at the same moment, so a counter
// is a fair exchange instead of a race. Each empties, then their waves spread
// side by side.
function burstTogether(list) {
  clearChainSchedule();
  chainAnchor = (typeof gsap !== "undefined") ? gsap.globalTimeline.time() : 0;
  $(".field").addClass("animating");
  haptic(HAPTIC_BURST);
  schedulingDepth++;
  list.forEach(function (item) {
    item.dot.removeClass("stage--" + stage_amount).removeClass(playerClassClear);
  });
  list.forEach(function (item) {
    enqueueExplosionNeighbors(item.dot, item.player, 0);
  });
  schedulingDepth--;
  updatePlayerScoresUI();
  animateNextDot(list[0].player);
}

function incrementDotStageRipple(trgt, player = currentPlayer, fromQueue = false, distance = 0) {
  if (!fromQueue) {
    clearChainSchedule();
    chainAnchor = (typeof gsap !== "undefined") ? gsap.globalTimeline.time() : 0;
    $(".dot.increment").not(trgt).attr("data-increment", "0").removeClass("increment");
  } else if (chainJobs > 0) {
    chainJobs--;
  }
  rippleBounce(trgt);

  const dotIndex = trgt.index();
  let isStage4 = trgt.hasClass("stage--4");
  let justCompletedStep2 = false;
  if (window.isTutorialMode && window.tutorialStep === 2 && isStage4 && dotIndex === window.tutorialTargetDotIndex && player === "player--2") {
    justCompletedStep2 = true;
  }
  const effectivePlayer = player;
  const chainStep = distance - 1;
  if (fromQueue && chainStep > chainStepShown) {
    chainStepShown = chainStep;
    showChainStep(chainStep, effectivePlayer);
  }
  trgt.attr("data-increment", parseInt(trgt.attr("data-increment")) - 1);
  if (parseInt(trgt.attr("data-increment")) <= 0) trgt.removeClass("increment");
  if (!trgt.is('[class*="stage--"]')) {
    trgt.addClass("stage--1 " + effectivePlayer);
    showIncrementAnimation(trgt, 1, effectivePlayer);
    updatePlayerScoresUI();
  } else {
    for (let i = 1; i <= stage_amount; i++) {
      var currStage = trgt.is('[class*="stage--' + i + '"]');
      if (currStage && i < stage_amount) {
        trgt.removeClass("stage--" + i).removeClass(playerClassClear).addClass("stage--" + (i + 1) + " " + effectivePlayer);
        showIncrementAnimation(trgt, 1, effectivePlayer);
        updatePlayerScoresUI();
        if (!fromQueue && localHapticClick) haptic(HAPTIC_TAP);
        animateNextDot(effectivePlayer);
        return;
      } else if (currStage && i == stage_amount) {
        trgt.removeClass("stage--" + i).removeClass(playerClassClear);
        updatePlayerScoresUI();
        haptic(HAPTIC_BURST);
        if (cellStyle === "blob" && blobSplat) blobSplat.play();
        enqueueExplosionNeighbors(trgt, effectivePlayer, distance);
      }
    }
  }
  if (!fromQueue && localHapticClick && trgt.is('[class*="stage--"]')) haptic(HAPTIC_TAP);
  animateNextDot(gameMode === "realTimeResource" ? effectivePlayer : undefined, justCompletedStep2);
}

function animateNextDotRipple(player = currentPlayer, justCompletedStep2) {
  if (schedulingDepth > 0 || chainJobs > 0) return;
  $(".field").removeClass("animating");
  holdLastChainStep();
  if (gameMode === "realTimeResource" && typeof rtrMode.clearActiveChainPlayerLock === "function") {
    rtrMode.clearActiveChainPlayerLock();
  }
  if (tutorial.isTutorialActive() && window.tutorialCheckInfo && typeof tutorial.handleTutorialCompletionCheck === "function") {
    tutorial.handleTutorialCompletionCheck(window.tutorialCheckInfo.step, window.tutorialCheckInfo.index);
    window.tutorialCheckInfo = null;
  }
  if (!isMultiplayer || isHost || !processingOpponentMove) checkDotmination();
  if (processingOpponentMove) processingOpponentMove = false;
}

function showIncrementAnimation(targetDot, incrementValue = 1, player = currentPlayer) {
  const effectivePlayer = player;
  const animationText = `+${incrementValue}`;
  const $field = $('.field');
  const fieldOffset = $field.offset();
  const dotOffset = targetDot.offset();
  const dotSize = targetDot.width();

  const startX = dotOffset.left - fieldOffset.left + (dotSize / 2);
  const startY = dotOffset.top - fieldOffset.top + (dotSize / 2);

  const animationColor = (effectivePlayer === 'player--1') ? 'var(--color-1)' : 'var(--color-2)';

  const $animationElement = $('<div class="increment-animation"></div>')
    .text(animationText)
    .css({
      left: startX + 'px',
      top: startY + 'px',
      color: animationColor,
      transform: 'translate(-50%, -50%)'
    })
    .appendTo($field);

  // Set animation duration: 0 for RTS mode, 0.8 for others
  const animationDuration = (gameMode === 'realTimeResource') ? 0 : 0.8;

  gsap.to($animationElement, {
    duration: animationDuration,
    y: '-=40',
    opacity: 0,
    ease: 'power1.out',
    onComplete: function() {
      $animationElement.remove();
    }
  });

  if (incrementSound) {
    let currentPitch = basePitch + (chainReactionCounter * pitchStep);
    // Blitz chains can run 60+ steps late in a match: stop rising at one octave.
    if (gameMode === 'realTimeResource') currentPitch = Math.min(currentPitch, 2);
    incrementSound.rate(currentPitch);
    incrementSound.play();
    chainReactionCounter++;
  }
}

function checkDotmination() {
  // <<< FIX: Use tutorial module check >>>
  if (tutorial.isTutorialActive()) { 
    return; 
  }

  // For RTR mode, game over might be slightly different (e.g., one player has 0 dots, or a resource-based timeout)
  // For now, we'll use the existing logic but ensure nextPlayer() isn't called if it's an RTR game over.
  const isGameOverRTR = gameMode === 'realTimeResource' && ($('.dot.player--1').length === 0 || $('.dot.player--2').length === 0);
  const isGameOverClassic = !(moveAmount < 2 || ($('.dot.player--1').length > 0 && $('.dot.player--2').length > 0));
  const isGameOver = (gameMode === 'realTimeResource') ? isGameOverRTR : isGameOverClassic;


  if (!isMultiplayer) {
    if (!isGameOver) {
      if (gameMode !== 'realTimeResource') {
        nextPlayer();
      }
    } else {
      if (gameMode === 'realTimeResource') {
        rtrMode.stopRealTimeResourceGame(); // Stop RTR intervals
        stopTimer();
        sound.play();
        // Determine winner
        let winner = null;
        if ($('.dot.player--1').length > 0 && $('.dot.player--2').length === 0) {
          winner = 'player--1';
        } else if ($('.dot.player--2').length > 0 && $('.dot.player--1').length === 0) {
          winner = 'player--2';
        }
        if (winner) {
          rtrMode.showGameOverOverlay(winner);
        }
        return;
      }
      stopTimer(); 
      freezeTimerAtLastMove(); // time of the winning move, not the end of its animation
      sound.play();
      
      console.log("CHECKDOTMINATION: Game Over. Current Player:", currentPlayer, "Game Mode:", gameMode, "Level:", level);

      if (currentPlayer == "player--2") { 
          console.log("CHECKDOTMINATION: User (Player 2) won.");
          if (gameMode === 'random') {
            console.log("CHECKDOTMINATION: Random mode win detected."); // <<< NEW LOG
            var timeHtml = $('#time').html();
            console.log("CHECKDOTMINATION: Time HTML for random mode: ", timeHtml); // <<< NEW LOG
            
            let goalMoves = '';
            let goalTime = '';
            try {
                if(moment.duration('00:'+timeHtml).asSeconds() != 0 && moment.duration('00:'+timeHtml).asSeconds() < 120) {
                    goalMoves = 'active';
                }
                if(moment.duration('00:'+timeHtml).asSeconds() != 0 && moment.duration('00:'+timeHtml).asSeconds() < 60) {
                    goalTime = 'active';
                }
                console.log("CHECKDOTMINATION: Star calculation successful. goalMoves:", goalMoves, "goalTime:", goalTime); // <<< NEW LOG
            } catch (e) {
                console.error("CHECKDOTMINATION: Error during star calculation for random mode:", e); // <<< NEW LOG
            }
            
            const overlayHTML = 
              '<div class="end overlay noselect ' + currentPlayer + '">' +
                '<div class="card">' +
                  '<h1>Dotmination!</h1>' +
                  '<span class="level-goals">' +
                    '<i class="fas fa-star level-goals-won active"></i>' +
                    '<i class="fas fa-star level-goals-moves ' + goalMoves + '"></i>' +
                    '<i class="fas fa-star level-goals-time ' + goalTime + '"></i>' +
                  '</span>' +
                  '<p class="retry">Retry <i class="fas fa-undo"></i></p>' +
                  '<p class="new-map">Next <i class="fas fa-random"></i></p>' +
                '</div>' +
              '</div>';
            console.log("CHECKDOTMINATION: Appending random win overlay HTML..."); // <<< NEW LOG
            $("body .container").append(overlayHTML);
            console.log("CHECKDOTMINATION: Random win overlay HTML appended. Overlay card count:", $('.overlay > .card').length); // <<< NEW LOG
            
            if (typeof gsap !== 'undefined') {
              gsap.fromTo($('.overlay > .card'), {alpha: 0, scale: 0}, {duration: 2, alpha: 1, scale: 1, ease:"elastic.out(1, 0.3)"});
              console.log("CHECKDOTMINATION: GSAP animation initiated for random win overlay."); // <<< NEW LOG
            } else if (typeof TweenMax !== 'undefined') {
              TweenMax.fromTo($('.overlay > .card'), 2, {alpha: 0, scale: 0}, {alpha: 1, scale: 1, ease:Elastic.easeOut});
              console.log("CHECKDOTMINATION: TweenMax animation initiated for random win overlay."); // <<< NEW LOG
            } else {
              console.error("CHECKDOTMINATION: No animation library (GSAP or TweenMax) found for random win overlay!");
              $('.overlay > .card').css({alpha: 1, transform: 'scale(1)'}); 
            }

          } else if (level < 200) { 
            console.log("Regular mode win, level < 200.");
            if($('body').hasClass('mode-regular')) {
              console.log("Body has class mode-regular. Preparing to show win overlay.");
              var levelObj = {'level': level};
              myDotmination['level'] = level;
              
              timeBest = (levelsArray['level' + level] !== undefined) ? levelsArray['level' + level].time : null;
              let timeBestDuration = timeBest ? moment.duration('00:'+timeBest) : moment.duration(0);
              timeDiff = moment.duration('00:'+$('#time').html()).subtract(timeBestDuration).asMilliseconds();
              
              $('.timediff').remove();
              
              if(timeBest === null || timeDiff < 0) {
                levelsArray['level' + level] = {'time': $('#time').html()};
                myDotmination['levels'] = levelsArray;
              }
              
              if (level < 200 && !levelsArray['level' + (level + 1)]) { 
                levelsArray['level' + (level + 1)] = {'time': null};
                myDotmination['levels'] = levelsArray;
              }
              
              myStorage.setObj("myDotmination", myDotmination);
              updateLevelList();
              
              var hasTime = levelsArray['level' + level] && levelsArray['level' + level].time && levelsArray['level' + level].time !== null;
              var wonStarClass = hasTime ? 'active' : '';
              var goalMoves = (moment.duration('00:'+$('#time').html()).asSeconds() != 0 && moment.duration('00:'+$('#time').html()).asSeconds() < 120) ? 'active' : '';
              var goalTime = (moment.duration('00:'+$('#time').html()).asSeconds() != 0 && moment.duration('00:'+$('#time').html()).asSeconds() < 60) ? 'active' : '';
              
              const overlayHTML = 
                '<div class="end overlay noselect ' + currentPlayer + '">' +
                  '<div class="card">' +
                    '<h1>Dotmination!</h1>' +
                    '<span class="level-goals">' +
                      '<i class="fas fa-star level-goals-won ' + wonStarClass + '"></i>' +
                      '<i class="fas fa-star level-goals-moves ' + goalMoves + '"></i>' +
                      '<i class="fas fa-star level-goals-time ' + goalTime + '"></i>' +
                    '</span>' +
                    '<p>Next Level <i class="fas fa-arrow-right"></i></p>' +
                  '</div>' +
                '</div>';
              console.log("Appending overlay HTML...");
              $("body .container").append(overlayHTML);
              submitWorldTime(level, lastMoveMs() != null ? lastMoveMs() : moment.duration('00:' + $('#time').html()).asMilliseconds());
              console.log("Overlay HTML appended. Overlay card count:", $('.overlay > .card').length);
              
              // Use gsap for animation if TweenMax is being phased out, otherwise ensure TweenMax is loaded and working
              if (typeof gsap !== 'undefined') {
                gsap.fromTo($('.overlay > .card'), {alpha: 0, scale: 0}, {duration: 2, alpha: 1, scale: 1, ease:"elastic.out(1, 0.3)"});
                console.log("GSAP animation initiated for overlay.");
              } else if (typeof TweenMax !== 'undefined') {
                TweenMax.fromTo($('.overlay > .card'), 2, {alpha: 0, scale: 0}, {alpha: 1, scale: 1, ease:Elastic.easeOut});
                console.log("TweenMax animation initiated for overlay.");
              } else {
                console.error("No animation library (GSAP or TweenMax) found for overlay!");
                $('.overlay > .card').css({alpha: 1, transform: 'scale(1)'}); // Fallback to just show it
              }
            } else {
              console.log("Body does NOT have class mode-regular. Win overlay not shown for regular mode.");
            }
          } else { // <<< Level 200 win (loop back) >>>
            level = 1;
            $("body .container").append(
              '<div class="end overlay noselect ' + currentPlayer + '">' +
                '<div class="card">' +
                  '<h1>Dotmination!</h1>' +
                  '<p>Next Level <i class="fas fa-undo"></i></p>' +
                '</div>' +
              '</div>'
            );
            TweenMax.fromTo($('.overlay > .card'), 2, {alpha: 0, scale: 0}, {alpha: 1, scale: 1, ease:Elastic.easeOut});
          }
      } else { // Player 1 (usually Bot) is the one who made the winning move -> User Lost
          console.log("CHECKDOTMINATION: Bot (Player 1) won / User lost. Game Mode:", gameMode); // <<< MODIFIED LOG
          
          const overlayHTML = 
            '<div class="end overlay noselect ' + currentPlayer + '">' +
              '<div class="card">' +
                '<h1>Dotmination!</h1>' +
                '<span class="level-goals">' +
                  '<i class="fas fa-star"></i>' +
                  '<i class="fas fa-star"></i>' +
                  '<i class="fas fa-star"></i>' +
                '</span>' +
                '<p class="retry">Retry <i class="fas fa-undo"></i></p>' +
                (gameMode === 'random' ? '<p class="new-map">Next <i class="fas fa-random"></i></p>' : '') +
              '</div>' +
            '</div>';
          
          console.log("CHECKDOTMINATION: Appending 'User Lost' overlay HTML..."); 
          $("body .container").append(overlayHTML);
          console.log("CHECKDOTMINATION: 'User Lost' overlay HTML appended. Overlay card count:", $('.overlay > .card').length);
          
          if (typeof gsap !== 'undefined') {
            gsap.fromTo($('.overlay > .card'), {alpha: 0, scale: 0}, {duration: 2, alpha: 1, scale: 1, ease:"elastic.out(1, 0.3)"});
            console.log("CHECKDOTMINATION: GSAP animation initiated for 'User Lost' overlay.");
          } else if (typeof TweenMax !== 'undefined') {
            TweenMax.fromTo($('.overlay > .card'), 2, {alpha: 0, scale: 0}, {alpha: 1, scale: 1, ease:Elastic.easeOut});
            console.log("CHECKDOTMINATION: TweenMax animation initiated for 'User Lost' overlay.");
          } else {
            console.error("CHECKDOTMINATION: No animation library (GSAP or TweenMax) found for 'User Lost' overlay!");
            $('.overlay > .card').css({alpha: 1, transform: 'scale(1)'}); 
          }
      }
    }
  } else { // --- Multiplayer Logic ---
    if (isGameOver) {
       // MP Game Over Handling (Host Driven)
       if (isHost) {
         // Determine winner (the one who still has dots)
         const winner = $(".dot.player--1").length > 0 ? "player--1" : "player--2";

         // Send gameOver message to peer
         if (conn) {
           // <<< Send final map state WITH the gameOver message >>>
           const finalMapString = generateMapString();
           conn.send({
             type: 'gameOver',
             winner: winner,
             mapString: finalMapString // <<< Include final state
           });
         }

         // Show overlay locally for host
         showMultiplayerGameOverOverlay(winner);
       }
       // Peer waits for gameOver message
       // TODO: Peer should handle gameOver message and display overlay
    } else {
      // MP Turn Switch (Host Driven)
      if (isHost) {
        // Only the host calls nextPlayer to switch turn and send update
        nextPlayer();
      }
      // Peer does nothing here, waits for turnUpdate message
    }
  }
}

function setDots() {
  clearChainSchedule();
  /*winW = $(window).width();
  winH = $(window).height();
  dotRows = Math.floor(winH / (dot_size / 1.25));
  dotCols = Math.floor(winW / dot_size);*/
  
  //if (dotRows > maxRows && dotCols > maxCols) {
    dotRows = maxRows; //level;
    dotCols = maxCols;
    winW = dotCols * dot_size;
    winH = dotRows * dot_size;
  //}

  var dotIndex = 0;

  $(".field")
    .html("")
    .removeClass(playerClassClear)
    .height(dotRows * (dot_size / 1.25))
    .width(dotCols * dot_size);
  
  if (dotCols && dotRows) {
    // <<< FIX: Declare loop variable 'i' with let >>>
    for (let i = 0; i < dotRows; i++) { 
      var newY = (dot_size * i) / 1.25;
      let colsInThisRow; // <<< FIX: Use separate variable for columns in this row >>>
      if (isEven(i)) {
        colsInThisRow = dotCols -1; // Calculate for even rows
      } else {
        colsInThisRow = dotCols; // Use original dotCols for odd rows
      }
      // <<< FIX: Declare loop variable 'j' with let >>>
      for (let j = 0; j < colsInThisRow; j++) { 
        if (isEven(i)) {
          var newX = dot_size * j + dot_size / 2;
        } else {
          var newX = dot_size * j;
        }
        $(".field").append(
          '<div class="dot rippled" data-index="' +
            dotIndex +
            '" data-increment="0"><div class="atom" aria-hidden="true"><div class="blob"></div><div class="blob"></div><div class="blob"></div><div class="blob"></div><div class="blob"></div><div class="blob"></div></div><span class="stage-num"></span><div class="hitarea"></div></div>'
        );
        $(".dot:last").css({ top: newY, left: newX });
        dotIndex++;
      }
    }
  }
  dots = $(".dot"); // Assign to global dots variable
  buildDotNeighbors();
  syncBlobLayer();
}
//setDots();

// Rippled
$("body").on("click", ".rippled", function (e) {
  if (!$(this).hasClass("disabled")) {
    const blobClick = cellStyle === "blob" && $(this).hasClass("dot");
    const host = blobClick ? $(".blob-layer") : $(this);
    if (!host.length) return;
    const ripple = $('<div class="ripple ripple-animate"></div>');
    if (blobClick) ripple.css({ left: this.style.left, top: this.style.top });
    host.append(ripple);
    setTimeout(function () {
      ripple.remove();
    }, blobClick ? 1400 : 400);
  }
});
// END Rippled

/*function isEven(n) {
  return n % 2 == 0;
}*/

$(window).on("resize", function () {
  setDots();
});

function updatePlayerIcons() {
  if (!isMultiplayer) {
    // Determine Player 1 icon
    let player1Icon = 'fa-robot'; // Default for regular mode or normal random bot
    if (gameMode === 'random' && botDifficulty === 'smart') {
      player1Icon = 'fa-brain'; // Harder bot in random mode
    } else if (gameMode === 'random' && botDifficulty === 'hardest') {
      player1Icon = 'fa-skull-crossbones'; // Hardest bot in random mode
    }
    $('.player.player--1 i').removeClass('fa-user-secret fa-robot fa-brain fa-skull-crossbones').addClass(player1Icon);

    // Set Player 2 icon
    $('.player.player--2 i').removeClass('fa-robot fa-brain fa-skull-crossbones').addClass('fa-user-secret');

    $('.player-indicator').remove(); // Remove any leftover MP indicators
    $('.turn-indicator').remove();   // Remove turn indicator (might be re-added by MP logic)
  } else {
    // Multiplayer: Both icons are fa-user-secret (this logic might be duplicated from updatePlayerIndicators, consider consolidating later)
    $('.player.player--1 i').removeClass('fa-robot fa-brain fa-skull-crossbones').addClass('fa-user-secret');
    $('.player.player--2 i').removeClass('fa-robot fa-brain fa-skull-crossbones').addClass('fa-user-secret');
  }
}

function startAnim() {
  cancelBotChoice();
  moveAmount = 0;
  randomNumber = Math.floor(Math.random() * playerArray.length);
  // currentPlayer = "player--2"; // Original line, might need adjustment based on mode

  // Explicitly set botDifficulty for regular mode
  if (gameMode === 'regular') {
    botDifficulty = 'random';
    console.log("startAnim: Regular mode detected. Bot difficulty set to 'random'.");
    // User starts (as in DotminationVR): the board fills with the bot "on turn", then the
    // delayed nextPlayer() after populate hands the first move to the user
    currentPlayer = "player--1";
  } else if (gameMode === 'random') {
    currentPlayer = "player--1"; // User starts, see above
  } else if (gameMode === 'multiplayer') {
    // currentPlayer is determined by host/peer logic and game state sync
    // For a fresh multiplayer game start (before connection), P1 might be default.
    // This will be overwritten by game state from host anyway.
    currentPlayer = "player--1"; 
  } else if (gameMode === 'realTimeResource') {
    currentPlayer = playerArray[1]; // Human player in RTR is Player 2
    // Bot (Player 1) is handled by rtrMode
  }

  updatePlayerIcons(); // Call the new function here
  
  $('.level-value').html(level);
  // Stop any existing RTR game before starting a new animation/mode
  if (gameMode !== 'realTimeResource') { // If changing FROM RTR or it was never RTR
      rtrMode.stopRealTimeResourceGame(); 
  }

  setDots();
  $(".end").remove();
  $(".dot").removeClass(playerClassClear);
  
  var populate = null;
  if (gameMode == 'regular') {
    populate = fieldPopulateByLevel;
  } else if (gameMode == 'random') {
    populate = fieldPopulateRandom;
  } // For realTimeResource, leave as null
  
  TweenMax.staggerTo(
    $(".dot"),
    0.1,
    {
      className: "dot rippled stage--1",
      repeat: 1,
      yoyo: true,
      repeatDelay: 0.2
    },
    0.01,
    function() {
      // Final score update after animation completes
      if (gameMode !== 'realTimeResource') {
        updatePlayerScoresUI(); 
      }
      if (gameMode === 'realTimeResource') {
        rtrMode.startRealTimeResourceGame(); // RTR mode handles its own population and resource display
      } else if (typeof populate === 'function') {
        populate(); // Only call if function
      }
    }
  );
}

// Add this function to generate a unique string representation of the map
function generateMapString() {
  var mapString = "";
  $(".field .dot").each(function() {
    var stage = 0;
    var player = 0;
    
    // Get stage (1-5)
    for (var i = 1; i <= stage_amount; i++) {
      if ($(this).hasClass("stage--" + i)) {
        stage = i;
        break;
      }
    }
    
    // Get player (1-2)
    if ($(this).hasClass("player--1")) {
      player = 1;
    } else if ($(this).hasClass("player--2")) {
      player = 2;
    }
    
    // Encode as a single character (0-9, A-Z)
    // 0 = empty, 1-5 = player 1 stage 1-5, 6-A = player 2 stage 1-5
    var code = stage;
    if (player === 2) {
      code += 5;
    }
    
    mapString += code.toString(16).toUpperCase(); // Convert to hex
  });
  
  return mapString;
}

// Add this function to build a map from a string
function buildMapFromString(mapString) {
  if (!mapString || mapString.length !== $(".field .dot").length) {
    console.error("Invalid map string length");
    return false;
  }
  
  $(".field .dot").each(function(index) {
    // Clear existing classes
    $(this).removeClass(function(index, className) {
      return (className.match(/(^|\s)stage--\S+/g) || []).join(' ');
    }).removeClass(playerClassClear);
    
    if (index < mapString.length) {
      var code = parseInt(mapString[index], 16); // Parse hex
      
      if (code > 0) {
        var stage = code;
        var player = 1;
        
        if (code > 5) {
          stage = code - 5;
          player = 2;
        }
        
        if (stage >= 1 && stage <= 5) {
          $(this).addClass("stage--" + stage + " player--" + player);
        }
      }
    }
  });
  
  return true;
}

// Modify the fieldPopulateRandom function to use URL parameters
function fieldPopulateRandom() {
  $(".field .dot").each(function (index) {
    var randomStage = Math.floor(Math.random() * (stage_amount + 1));
    var randomPlayerNumber = Math.floor(Math.random() * playerArray.length) + 1;
    
    if (randomStage == 0) {
    } else {
      $(this).addClass(
        "stage--" + randomStage + " player--" + randomPlayerNumber
      );
    }
  });
  dots = $(".dot");

  // Update URL with new random map state using hex format
  if (gameMode === 'random') {
    var mapString = generateMapString();
    var newUrl = window.location.pathname + '?mode=random&map=' + mapString + '&difficulty=' + botDifficulty;
    window.history.replaceState({}, document.title, newUrl);
  }
  if (gameMode !== 'realTimeResource') { // nextPlayer not used in RTR
    // The clock starts when the user can make the first move (as in DotminationVR)
    gsap.delayedCall(1, function () { nextPlayer(); startTimer(); });
  }
  // <<< FIX: Use imported timer functions >>>
  showTimer();
  resetTimer();
  updatePlayerScoresUI(); // <<< Update scores after random population
}

function fieldPopulateByLevel() {
  //level = 0;
  //console.log('fieldPopulateByLevel', level);
  var dotsAmount = $(".field .dot").length;
  $(".field .dot").each(function (index) {
    if(level == 0) {
      var dotStage = 5;
      if(index < 4) {
        dotStage = 0;
      }
      var dotPlayerNumber = 2;
    } else {
      var piString = (Math.PI * (index + 1) * level).toString();
      
      // Default values in case of NaN
      var defaultStage = (index + level) % 5; // Range 0-4
      var defaultPlayer = (index % 2) + 1; // Range 1-2

      // Calculate dotStage with NaN check
      var stageChar = piString[7];
      var stageNum = Number(stageChar);
      var dotStage = (stageChar === undefined || isNaN(stageNum)) 
                     ? defaultStage 
                     : Math.floor(stageNum / 10 * 5); // Original calculation produces 0-4

      // Calculate dotPlayerNumber with NaN check
      var playerChar = piString[5];
      var playerNum = Number(playerChar);
      var dotPlayerNumber = (playerChar === undefined || isNaN(playerNum)) 
                            ? defaultPlayer 
                            : Math.floor(playerNum / 10 * 2) + 1; // Original calculation produces 1-2
    }
    
    //console.log('---');
    //console.log('index', index);
    //console.log('stage', dotStage);
    //console.log('player', dotPlayerNumber);
    if (dotStage == 0) {
      // Dot remains empty
    } else {
      // Ensure stage is within bounds (though calculations should handle this)
      dotStage = Math.max(0, Math.min(5, dotStage)); // Clamp stage 0-5 (level 0 uses 5)
      // Ensure player is valid
      dotPlayerNumber = (dotPlayerNumber === 1 || dotPlayerNumber === 2) ? dotPlayerNumber : defaultPlayer; 

      $(this).addClass(
        "stage--" + dotStage + " player--" + dotPlayerNumber
      );
    }
  });
  dots = $(".dot");

  if (gameMode !== 'realTimeResource') { // nextPlayer not used in RTR
    // The clock starts when the user can make the first move (as in DotminationVR)
    gsap.delayedCall(1, function () { nextPlayer(); startTimer(); });
  }
  // <<< FIX: Use imported timer functions >>>
  showTimer();
  resetTimer();
  updatePlayerScoresUI(); // <<< Update scores after level population
}

var colorNeutral = "#7F7F7F";
var colorsArr = [["#12DACE", "#E11168"], ["#1100FF", "#FF3F00"], ["#FF00FF", "#0000FF"], ["#5158af", "#af5160"]];
var colorsIndex = 0;

function incrementColorsIndex() {
  if (colorsArr.length > 0) {
    if (colorsIndex + 1 >= colorsArr.length) {
      colorsIndex = 0;
    } else {
      colorsIndex++;
    }
  }
}

function paintColorGroup() {
  // Get the HEX colors
  const hex1 = colorsArr[colorsIndex][0];
  const hex2 = colorsArr[colorsIndex][1];

  // Convert HEX to RGB using the utility function
  const rgb1 = hexToRgb(hex1); 
  const rgb2 = hexToRgb(hex2);

  // Update main colors
  gsap.to("html", {duration: 0, "--color-1": hex1});
  gsap.to("html", {duration: 0, "--color-2": hex2});

  // Update RGBA variables for color 1 using RGB values
  gsap.to("html", {duration: 0, "--color-1-rgba-0": `rgba(${rgb1[0]},${rgb1[1]},${rgb1[2]},0.75)`});
  gsap.to("html", {duration: 0, "--color-1-rgba-1": `rgba(${rgb1[0]},${rgb1[1]},${rgb1[2]},0.4)`});
  gsap.to("html", {duration: 0, "--color-1-rgba-2": `rgba(${rgb1[0]},${rgb1[1]},${rgb1[2]},0.3)`});
  gsap.to("html", {duration: 0, "--color-1-rgba-3": `rgba(${rgb1[0]},${rgb1[1]},${rgb1[2]},0.2)`});
  gsap.to("html", {duration: 0, "--color-1-rgba-4": `rgba(${rgb1[0]},${rgb1[1]},${rgb1[2]},0.1)`});
  gsap.to("html", {duration: 0, "--color-1-rgba-5": `rgba(${rgb1[0]},${rgb1[1]},${rgb1[2]},0)`});

  // Update RGBA variables for color 2 using RGB values
  gsap.to("html", {duration: 0, "--color-2-rgba-0": `rgba(${rgb2[0]},${rgb2[1]},${rgb2[2]},0.75)`});
  gsap.to("html", {duration: 0, "--color-2-rgba-1": `rgba(${rgb2[0]},${rgb2[1]},${rgb2[2]},0.4)`});
  gsap.to("html", {duration: 0, "--color-2-rgba-2": `rgba(${rgb2[0]},${rgb2[1]},${rgb2[2]},0.3)`});
  gsap.to("html", {duration: 0, "--color-2-rgba-3": `rgba(${rgb2[0]},${rgb2[1]},${rgb2[2]},0.2)`});
  gsap.to("html", {duration: 0, "--color-2-rgba-4": `rgba(${rgb2[0]},${rgb2[1]},${rgb2[2]},0.1)`});
  gsap.to("html", {duration: 0, "--color-2-rgba-5": `rgba(${rgb2[0]},${rgb2[1]},${rgb2[2]},0)`});
  
  var currentColor;
  if($('.field').hasClass('player--1')) {
    currentColor = 1;
  } else {
    currentColor = 2;
  }
  // Update the current color (use original HEX)
  gsap.to("html", {duration: 0, "--color-current": colorsArr[colorsIndex][currentColor - 1]});
  markSettingsSelection();
}

function changeColors() {
  incrementColorsIndex();
  paintColorGroup();
}

function selectColorGroup(index) {
  if (index === colorsIndex || index < 0 || index >= colorsArr.length) return;
  colorsIndex = index;
  paintColorGroup();
}

//listen to shake event
var shakeEvent = new Shake({ threshold: 15 });
shakeEvent.start();
window.addEventListener(
  "shake",
  function() {
    changeColors();
  },
  false
);

$('.players .player--1').on('click', function() {
  changeColors();
});

// Modal
$('div[data-modal]').on('click', function() {
  $('.modal').removeClass('active');
  $($(this).data('modal')).addClass('active');
  // REMOVED: $('body').addClass('modal-open'); 
});

$('.modal .wrapper').on('click', function(e) {
  e.stopImmediatePropagation();
});

$('.modal-close').on('click', function() {
  $(this).closest('.modal').removeClass('active');
  $('body').removeClass('modal-open'); // <<< ADD THIS LINE BACK
});
// END Modal

// --- Main Menu Modal Logic ---
function markSettingsSelection() {
  $(".color-swatch").removeClass("selected").attr("aria-pressed", "false");
  $(".color-swatch[data-colors='" + colorsIndex + "']").addClass("selected").attr("aria-pressed", "true");
  $(".cell-preview").removeClass("selected").attr("aria-pressed", "false");
  $(".cell-preview[data-cells='" + cellStyle + "']").addClass("selected").attr("aria-pressed", "true");
  $(".chain-choice").removeClass("selected").attr("aria-pressed", "false");
  $(".chain-choice[data-chain='" + chainStyle + "']").addClass("selected").attr("aria-pressed", "true");
  $(".setting-switch[data-action='numbers']").toggleClass("on", showStageNumbers).attr("aria-pressed", showStageNumbers ? "true" : "false");
  $(".setting-switch[data-action='haptics']").toggleClass("on", hapticEnabled).attr("aria-pressed", hapticEnabled ? "true" : "false");
}

function buildColorSwatches() {
  const row = document.querySelector(".setting-colors");
  if (!row || row.childElementCount) return;
  colorsArr.forEach(function (pair, index) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "color-swatch";
    button.dataset.colors = String(index);
    button.style.setProperty("--swatch-1", pair[0]);
    button.style.setProperty("--swatch-2", pair[1]);
    button.setAttribute("aria-label", "Color set " + (index + 1));
    row.appendChild(button);
  });
}

function applyCellSettings() {
  $("body").toggleClass("cells-atom", cellStyle === "atom");
  $("body").toggleClass("cells-blob", cellStyle === "blob");
  $("body").toggleClass("show-stage-numbers", showStageNumbers);
  markSettingsSelection();
  syncBlobLayer();
}

function blobPipFor(dotEl) {
  if (!dotEl) return null;
  const dotsNow = document.querySelectorAll(".field > .dot");
  const index = Array.prototype.indexOf.call(dotsNow, dotEl);
  if (index < 0) return null;
  const pips = document.querySelectorAll(".blob-layer > .blob-pip");
  return pips[index] || null;
}

let blobSyncing = false;
function syncBlobLayer() {
  if (blobSyncing) return;
  const field = document.querySelector(".field");
  if (!field) return;
  blobSyncing = true;
  try {
    let layer = field.querySelector(":scope > .blob-layer");
    if (cellStyle !== "blob") {
      if (layer) layer.remove();
      return;
    }
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "blob-layer";
      field.appendChild(layer);
    }
    const dotEls = field.querySelectorAll(":scope > .dot");
    let pips = layer.querySelectorAll(":scope > .blob-pip");
    if (pips.length !== dotEls.length) {
      layer.replaceChildren();
      dotEls.forEach(function () {
        const pip = document.createElement("div");
        pip.className = "blob-pip";
        pip.appendChild(document.createElement("i"));
        layer.appendChild(pip);
      });
      pips = layer.querySelectorAll(":scope > .blob-pip");
    }
    dotEls.forEach(function (dot, i) {
      const pip = pips[i];
      if (pip.style.left !== dot.style.left) pip.style.left = dot.style.left;
      if (pip.style.top !== dot.style.top) pip.style.top = dot.style.top;
      let stage = "0";
      for (let n = 1; n <= 5; n++) {
        if (dot.classList.contains("stage--" + n)) stage = String(n);
      }
      if (pip.dataset.stage !== stage) pip.dataset.stage = stage;
      const p1 = dot.classList.contains("player--1");
      const p2 = dot.classList.contains("player--2");
      if (pip.classList.contains("player--1") !== p1) pip.classList.toggle("player--1", p1);
      if (pip.classList.contains("player--2") !== p2) pip.classList.toggle("player--2", p2);
    });
  } finally {
    blobSyncing = false;
  }
}

const blobObserver = new MutationObserver(function () {
  if (cellStyle === "blob") syncBlobLayer();
});
const blobField = document.querySelector(".field");
if (blobField) {
  blobObserver.observe(blobField, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
}

function showMenuView(view) {
  const titles = {
    main: "Menu",
    settings: "Settings",
    "mode-regular": "Levels",
    "mode-random": "Random",
    "mode-multiplayer": "Multiplayer",
    "mode-blitz": "Blitz"
  };
  $(".main-menu-modal .menu-view").removeClass("active");
  const viewEl = $(".main-menu-modal .menu-view-" + view);
  viewEl.addClass("active");
  viewEl.find(".bot-difficulty, .list--mode-regular, .multiplayer-start-options").css("display", "");
  $(".main-menu-modal h2").first().text(titles[view] || "Menu");
  $(".main-menu-modal").toggleClass("submenu", view !== "main");
}

function openMainMenu(view) {
  const modal = $(".main-menu-modal");
  const next = view || "main";
  const already = modal.hasClass("active") && $(".menu-view-" + next).hasClass("active");
  $(".modal").removeClass("active");
  if (already) {
    $("body").removeClass("modal-open");
    return;
  }
  showMenuView(next);
  modal.addClass("active");
  $("body").addClass("modal-open");
  if (next === "mode-regular") updateLevelList();
}

buildColorSwatches();
applyCellSettings();

document.addEventListener("click", function (e) {
  if (e.target.closest(".field")) return;
  let el = e.target.nodeType === 1 ? e.target : e.target.parentElement;
  while (el && el !== document.documentElement) {
    if (el.classList.contains("disabled") || el.disabled) return;
    const style = getComputedStyle(el);
    const before = getComputedStyle(el, "::before");
    const pressed = el.tagName === "BUTTON" || el.tagName === "A" || el.getAttribute("role") === "button"
      || style.cursor === "pointer"
      || (before.cursor === "pointer" && before.pointerEvents !== "none");
    if (pressed) {
      haptic(HAPTIC_TAP);
      return;
    }
    el = el.parentElement;
  }
}, true);

$(".main-menu-modal .menu-back").on("click", function () { showMenuView("main"); });

$(".menu-view-settings").on("click", ".color-swatch", function () {
  selectColorGroup(Number($(this).data("colors")));
});

$(".menu-view-settings").on("click", ".cell-preview", function () {
  const next = $(this).data("cells");
  if (cellStyleOrder.indexOf(next) === -1 || next === cellStyle) return;
  cellStyle = next;
  try { localStorage.setItem("dotmination-cells", cellStyle); } catch (e) {}
  applyCellSettings();
});

$(".menu-view-settings").on("click", ".chain-choice", function () {
  const next = $(this).data("chain");
  if (next !== "ripple" && next !== "classic" || next === chainStyle) return;
  chainStyle = next;
  try { localStorage.setItem("dotmination-chain", chainStyle); } catch (e) {}
  clearChainSchedule();
  markSettingsSelection();
});

$(".menu-view-settings").on("click", ".setting-switch", function () {
  const action = $(this).data("action");
  if (action === "numbers") {
    showStageNumbers = !showStageNumbers;
    try { localStorage.setItem("dotmination-numbers", showStageNumbers ? "1" : "0"); } catch (e) {}
    applyCellSettings();
  } else if (action === "haptics") {
    hapticEnabled = !hapticEnabled;
    try { localStorage.setItem("dotmination-haptics", hapticEnabled ? "1" : "0"); } catch (e) {}
    applyCellSettings();
    if (hapticEnabled) haptic(HAPTIC_TAP);
  }
});

$('#main-menu-btn').on('click', function(e) {
  e.stopPropagation();
  $('.modal').removeClass('active');
  showMenuView("main");
  $('.main-menu-modal').addClass('active');
  $('body').addClass('modal-open');
});

$('.main-menu-modal .btn-main-menu').on('click', function() {
  const action = $(this).data('action');
  if (action === 'how-to-play') {
    $('.main-menu-modal').removeClass('active');
    tutorial.startTutorialFlow();
  } else if (action === 'profile') {
    $('.main-menu-modal').removeClass('active');
    $('body').removeClass('modal-open');
    setTimeout(() => {
      $('.profile-modal').addClass('active');
      $('body').addClass('modal-open');
      if ($('body').hasClass('modal-open')) updateBestTime();
    }, 100);
  } else if (action === 'rankings') {
    $('.main-menu-modal').removeClass('active');
    setTimeout(openRankings, 100);
  } else if (action === 'settings') {
    showMenuView("settings");
  }
});

// Add backdrop click handler specifically for the main menu modal
$('.main-menu-modal .backdrop').on('click', function() {
  $(this).closest('.modal').removeClass('active');
  $('body').removeClass('modal-open');
});

// --- END Main Menu Modal Logic ---

// Profile modal
$('.player.player--2, .profile-modal .backdrop').on('click', function(e) {
  e.stopPropagation();
  $('body').toggleClass('modal-open');
  
  if($('body').hasClass('modal-open')) {
    updateBestTime();
  }
});

$('.profile-modal .wrapper').on('click', '.card', function(e) {
  if($(this)[0].hasAttribute('data-level')) {
    level = $(this).attr('data-level');
    gameMode = 'regular';
    $(this).closest('.modal').find('.modal-close').click();
    //$(this).closest('.row').find('.card').removeClass('selected');
    //$(this).addClass('selected');

    $('body')
      .removeClass('mode-random mode-regular modal-open')
      .addClass('mode-'+gameMode);
    startAnim();
  }
});

function updateBestTime() {
  var bestTimeAsSeconds,
      bestTimeIndex;
  var worstTimeAsSeconds,
      worstTimeIndex;

  // Initialize bestTimeAsSeconds to Infinity to ensure first valid time is always lower
  bestTimeAsSeconds = Infinity; 
  bestTimeIndex = -1; // Initialize bestTimeIndex to an invalid value

  // Initialize worstTime with the first valid time found
  worstTimeAsSeconds = undefined;
  worstTimeIndex = -1;
  
  $(Object.keys(levelsArray)).each(function(index) {
    var currentLevelKey = 'level' + (index + 1);
    var currentTime = levelsArray[currentLevelKey] ? levelsArray[currentLevelKey].time : null;
    
    // Ensure the level exists and has a time before processing
    if (currentTime !== null && currentTime !== undefined) { 
      var itemTimeAsSeconds = moment.duration('00:' + currentTime).asSeconds();
      
      // Check Best Time (only compare if time is valid)
      if (itemTimeAsSeconds < bestTimeAsSeconds) {
        bestTimeAsSeconds = itemTimeAsSeconds;
        bestTimeIndex = index;
      }

      // Check Worst Time (initialize if undefined, then compare)
      if (worstTimeAsSeconds === undefined || itemTimeAsSeconds > worstTimeAsSeconds) {
        worstTimeAsSeconds = itemTimeAsSeconds;
        worstTimeIndex = index;
      }
    }
  });

  // Update Best Time display
  if (bestTimeIndex !== -1) { // Check if a valid best time was found
    $('.profile-modal .best-time').attr('data-level', bestTimeIndex + 1);
    $('.profile-modal .best-time h1').html(levelsArray['level' + (bestTimeIndex + 1)].time);
    $('.profile-modal .best-time .time-level').html('Level ' + (bestTimeIndex + 1));
  } else {
    $('.profile-modal .best-time').removeAttr('data-level');
    $('.profile-modal .best-time h1').html('None');
    $('.profile-modal .best-time .time-level').html('');
  }

  // Update Worst Time display
  if (worstTimeIndex !== -1) { // Check if a valid worst time was found
    $('.profile-modal .worst-time').attr('data-level', worstTimeIndex + 1);
    $('.profile-modal .worst-time h1').html(levelsArray['level' + (worstTimeIndex + 1)].time);
    $('.profile-modal .worst-time .time-level').html('Level ' + (worstTimeIndex + 1));
  } else {
    $('.profile-modal .worst-time').removeAttr('data-level');
    $('.profile-modal .worst-time h1').html('None');
    $('.profile-modal .worst-time .time-level').html('');
  }
}
// END Profile modal

// Mode Modal
// Include .multiplayer footer button in this selector
$('.level, .random, .multiplayer, .rts, .mode-modal .backdrop').on('click', function(e) {
  if ($(this).hasClass('backdrop')) {
    $('body').removeClass('modal-open');
    return;
  }
  e.stopPropagation();
  e.stopImmediatePropagation();
  const view = $(this).hasClass('level') ? 'mode-regular'
    : $(this).hasClass('random') ? 'mode-random'
    : $(this).hasClass('multiplayer') ? 'mode-multiplayer'
    : $(this).hasClass('rts') ? 'mode-blitz'
    : 'main';
  openMainMenu(view);
  if (view === 'mode-blitz') renderBlitzOptions();
});

// Update difficulty option handler to match level selection pattern
$('body').on('click', '.difficulty-option', function(e) {
  e.preventDefault();
  e.stopPropagation();
  
  // Update visual selection
  $('.difficulty-option').removeClass('selected');
  $(this).addClass('selected');
  
  // Update bot difficulty setting
  botDifficulty = $(this).data('difficulty');

  // Close the modal and update game mode
  leaveOngoingMatch('random');
  $('body').removeClass('modal-open');
  gameMode = 'random';
  $('.main-menu-modal [data-mode]').removeClass('selected');
  $('.main-menu-modal [data-mode="random"]').addClass('selected');
  
  // Update body classes
  $('body')
    .removeClass('mode-regular mode-multiplayer')
    .addClass('mode-random');
  
  // Start the game using the standard animation
  startAnim();
});

function updateLevelList() {
  var list = $('.list--mode-regular');
  var listWrapper = list.find('ul');

  // Make sure the list wrapper exists
  if (listWrapper.length === 0) {
    list.append('<ul></ul>');
    listWrapper = list.find('ul');
  }

  listWrapper.empty();

  $.each(levelsArray, function(key, value) {
    if (key !== 'level0') {
      var goalMoves = (moment.duration('00:'+value.time).asSeconds() != 0 &&
                      moment.duration('00:'+value.time).asSeconds() < 120) ? 'active' : '';

      var goalTime = (moment.duration('00:'+value.time).asSeconds() != 0 &&
                     moment.duration('00:'+value.time).asSeconds() < 60) ? 'active' : '';
      
      var wonStar = (value.time && value.time !== null) ? 'active' : '';
      
      listWrapper.append(
        '<li class="card btn btn-level" data-level="' + key.split('level')[1] + '">' +
          '<h2 class="level-number">' + key.split('level')[1] + '</h2>' +
          '<span class="level-time">' + value.time + '</span>' +
          '<span class="level-goals">' +
            '<i class="fas fa-star level-goals-won ' + wonStar + '"></i>' +
            '<i class="fas fa-star level-goals-moves ' + goalMoves + '"></i>' +
            '<i class="fas fa-star level-goals-time ' + goalTime + '"></i>' +
          '</span>' +
        '</li>'
      );
    }
  });
  
  // Highlight current level
  listWrapper.find('li[data-level="'+ level +'"]').addClass('selected');
}
// END Mode Modal

// Time modal
$('.time, .time-modal .backdrop').on('click', function(e) {
  e.stopPropagation();
  timeBest = (levelsArray['level' + (level)] !== undefined) ? levelsArray['level' + (level)].time : null;
  $('body').toggleClass('modal-open');
  
  if(timeBest === null) {
    $('.time-modal .best-time h1').html('None');
  } else {
    $('.time-modal .best-time h1').html(timeBest);
  }
  // World best for this level (Levels mode only), from the world rankings
  var $wb = $('.time-modal .world-best').prop('hidden', true);
  if (gameMode === 'regular' && level > 0 && typeof loadWorldLevels === 'function') {
    var lvlNow = level;
    loadWorldLevels().then(function (levels) {
      if (!levels || lvlNow !== level) return;
      var r = levels.filter(function (x) { return x.level === lvlNow; })[0];
      var secs = r ? Math.round(r.best / 1000) : 0;   // same 00:44 style as your best time
      $wb.find('h1').text(r ? ('0' + Math.floor(secs / 60)).slice(-2) + ':' + ('0' + (secs % 60)).slice(-2) : 'None');
      $wb.find('.wb-holder').text(r ? (r.meBest ? 'you' : (r.nick || 'Player')) : '');
      $wb.prop('hidden', false);
    });
  }
});

$('.time-modal .wrapper').on('click', '.card', function(e) {
  if($(this).hasClass('restart')) {
    $('body').removeClass('modal-open');
    // Preserve current map in random mode
    if (gameMode === 'random') {
      var urlParams = new URLSearchParams(window.location.search);
      var map = urlParams.get('map');
      if (map) {
        // Preserve the current map
        setDots();
        buildMapFromString(map);
        dots = $(".dot");
        currentPlayer = "player--2";
        $(".field").addClass(currentPlayer);
        $(".end").remove();
        // <<< FIX: Use imported timer functions >>>
        showTimer(); 
        resetTimer();
        startTimer();
        updatePlayerScoresUI(); // <<< Update scores here
        return;
      }
    }
    // Update URL to current level for regular mode
    if (gameMode === 'regular') {
      var newUrl = window.location.pathname + '?mode=regular&level=' + level;
      window.history.replaceState({}, document.title, newUrl);
    }
    startAnim();
  }
});
// END Time modal

// Intro
var sound = new Howl({
  src: [
    "./sounds/submarine-sonar.mp3"
  ]
});

// Add sound for dot increment
var incrementSound = new Howl({
  src: [
    "./sounds/submarine-sonar-38243-once.mp3"
  ],
  volume: 0.25 // Adjust volume as needed
});

var blobSplat = new Howl({
  src: ["./sounds/blob-splat.mp3"],
  volume: 0.55
});

var logoRings = CSSRulePlugin.getRule(".intro .logo:before");

$(".intro").on("click", ".logo:not(.disabled)", function() {
  $(this).addClass("disabled");
  sound.play();
  logoAnim();
});

function logoAnim() {
  gsap.to(logoRings, 6, {
    cssRule: {
      boxShadow:
          "0 0 0 10rem rgba(127, 127, 127,0), 0 0 0 20rem rgba(127, 127, 127,0), 0 0 0 30rem rgba(127, 127, 127,0), 0 0 0 40rem rgba(127, 127, 127,0), 0 0 0 1.25rem rgba(127, 127, 127,0.4), 0 0 0 2.5rem rgba(127, 127, 127,0.2), 0 0 0 3.75rem rgba(127, 127, 127,0.1), 0 0 0 5rem rgba(127, 127, 127,0.05)"
    },
    startAt: {
      cssRule: {
        boxShadow:
            "0 0 0 1.25rem rgba(127, 127, 127,0.4), 0 0 0 2.5rem rgba(127, 127, 127,0.2), 0 0 0 3.75rem rgba(127, 127, 127,0.1), 0 0 0 5rem rgba(127, 127, 127,0.05)"
      }
    },
    ease: Expo.easeOut,
    onComplete: endLogoAnim
  });
}

function endLogoAnim() {
  $(".logo").removeClass("disabled");
}

function signinAnim() {
  gsap.to($('.logo-typo, .intro .btn-signin, .madeby'), 1, {
    autoAlpha: 0,
    ease: Expo.easeIn
  });
  gsap.to($('.logo-wrapper'), 4, {
    css:{backgroundColor:'rgba(127,127,127,0)'},
    ease: Expo.easeIn,
    delay: 2
  });
  gsap.to(logoRings, 3, {
    cssRule: {
      boxShadow:
          "0 0 0 0.01rem rgba(127, 127, 127,0.4), 0 0 0 0.01rem rgba(127, 127, 127,0.2), 0 0 0 0.01rem rgba(127, 127, 127,0.1), 0 0 0 0.01rem rgba(127, 127, 127,0.05)"
    },
    startAt: {
      cssRule: {
        boxShadow:
            "0 0 0 1.25rem rgba(127, 127, 127,0.4), 0 0 0 2.5rem rgba(127, 127, 127,0.2), 0 0 0 3.75rem rgba(127, 127, 127,0.1), 0 0 0 5rem rgba(127, 127, 127,0.05)"
      }
    },
    ease: Expo.easeOut
  });
  gsap.to($('.logo'), 1, {
    autoAlpha: 0,
    scale: 0,
    ease: Expo.easeIn,
    delay: 0.5
  });
  gsap.to('.intro', {duration: 0.3, delay:2, autoAlpha: 0, 
    onComplete: function() {
      var urlParams = new URLSearchParams(window.location.search);
      var mode = urlParams.get('mode');
      var map = urlParams.get('map');

      if (mode === 'random') {
        gameMode = 'random'; 
        if (map) {
          console.log("Intro onComplete: mode=random with map. Relying on document.ready map load.");
          $('body').removeClass('mode-regular mode-multiplayer').addClass('mode-random');
          $('.main-menu-modal [data-mode]').removeClass('selected');
          $('.main-menu-modal [data-mode="random"]').addClass('selected');
        } else {
          startAnim(); // New random game
        }
      } else if (mode === 'multiplayer') {
        gameMode = 'multiplayer'; 
        checkUrlParameters(); // This will call startAnim() internally for MP and open modal
        console.log("Intro onComplete: mode=multiplayer. Called checkUrlParameters.");
      } else if (mode === 'realTimeResource') {
        gameMode = 'realTimeResource';
        $('body')
          .removeClass('mode-regular mode-multiplayer mode-random')
          .addClass('mode-realTimeResource');
        $('.main-menu-modal [data-mode]').removeClass('selected');
        $('.main-menu-modal [data-mode="realTimeResource"]').addClass('selected');
        startAnim();
        console.log("Intro onComplete: mode=realTimeResource from URL. Started RTS mode.");
      } else if (mode === 'regular') { // Explicit regular mode from URL
        gameMode = 'regular'; 
        checkUrlParameters(); // Sets up level if present
        startAnim();
        console.log("Intro onComplete: mode=regular from URL. Called checkUrlParameters & startAnim.");
      } else if (hasPlayedBefore) { // Returning player, no specific mode in URL
        gameMode = 'regular'; // Default for returning player
        checkUrlParameters(); // To pick up any stored level
        startAnim(); // Start default regular game
        console.log("Intro onComplete: Returning player, no URL mode. Defaulted to regular. Called checkUrlParameters & startAnim.");
      }
      // If !hasPlayedBefore and no mode in URL, nothing happens here.
      // tutorial.checkStartTutorial() at the end of script.js will handle it.
    }
  });
}

$('.intro').on('click', '.btn-signin:not(.disabled)', function() {
  $(this).addClass('disabled');
  signinAnim();
});

// Startup
var firstrun = true;
function startup() {
  gsap.set($('.logo-wrapper'), {css:{backgroundColor:'rgba(127,127,127,0.02)'}});
  if(firstrun === false) {
    gsap.to($('.intro .logo'), 4, {autoAlpha: 1, scale: 1, immediateRender: true, ease: Expo.easeOut, startAt:{autoAlpha: 0.01, scale: 0.01}});
  }
  firstrun = false;
  gsap.to($('.logo-typo'), 4, {autoAlpha: 1, delay: 2, immediateRender: true, ease: Expo.easeOut, startAt:{autoAlpha: 0}});
  gsap.to($('.btn-signin'), 4, {autoAlpha: 1, delay: 4, immediateRender: true, ease: Expo.easeOut, startAt:{autoAlpha: 0}});
  gsap.to($('.madeby'), 4, {y:0, autoAlpha: 1, delay: 3, immediateRender: true, ease: Expo.easeOut, startAt:{y:40, autoAlpha: 0}});
  logoAnim();
  $('.btn-signin').removeClass('disabled');
}
startup();

// Rippled click effect
$('.intro').on('click', '.rippled:not(.disabled)', function(e) {
  e.stopPropagation();
  $(this).append('<div class="ripple ripple-animate"></div>');
  var ripple = $(this).find('.ripple').last();
  ripple.removeClass('ripple-animate');
  var x = parseInt(e.pageX - $(this).offset().left) - (ripple.width() / 2);
  var y = parseInt(e.pageY - $(this).offset().top) - (ripple.height() / 2);
  ripple.css({
    top: y,
    left: x
  }).addClass('ripple-animate');
  setTimeout(function() {
    ripple.remove();
  }, 1000);
});
// END Intro

// Check URL parameters on page load
$(document).ready(function() {
  var urlParams = new URLSearchParams(window.location.search);
  var mode = urlParams.get('mode');
  var map = urlParams.get('map');
  var difficulty = urlParams.get('difficulty'); // Capture difficulty from URL
  console.log("-------------------------------> mode:", mode);
  
  // This is likely the area around the original line 1486 mentioned in the error
  if (mode === 'random' && map) {
    gameMode = 'random';
    botDifficulty = difficulty || 'random'; 
    
    $('body')
      .removeClass('mode-regular mode-multiplayer') 
      .addClass('mode-random');
    
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $('.main-menu-modal [data-mode="random"]').addClass('selected');
    $('.difficulty-option').removeClass('selected');
    $('.difficulty-option[data-difficulty="' + botDifficulty + '"]').addClass('selected');

    updatePlayerIcons(); // <<< ENSURE THIS CALL IS PRESENT HERE
    
    setDots();
    buildMapFromString(map);
    dots = $(".dot");
    currentPlayer = "player--2"; 
    $(".field").addClass(currentPlayer);
    showTimer();
    resetTimer();
    startTimer();
    updatePlayerScoresUI(); 
  } else if (mode === 'realTimeResource') {
    gameMode = 'realTimeResource';
    $('body')
      .removeClass('mode-regular mode-multiplayer mode-random')
      .addClass('mode-realTimeResource');
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $('.main-menu-modal [data-mode="realTimeResource"]').addClass('selected');
    startAnim();
  } else {
    // Tutorial.checkStartTutorial() handles other startup scenarios including calling startAnim if needed
  }
  // ... (rest of document.ready, including the tutorial.initialize block) ...
});

// Add a function to check URL parameters on page load
function checkUrlParameters() {
  // Only run this entire check once on initial page load
  if (initialUrlCheckComplete) {
    return;
  }
  initialUrlCheckComplete = true;

  var urlParams = new URLSearchParams(window.location.search);
  var mode = urlParams.get('mode');
  var difficultyParam = urlParams.get('difficulty'); // Get difficulty from URL
  
  if (mode) {
    // Set the game mode based on URL
    gameMode = mode;
    $('body')
      .removeClass('mode-random mode-regular mode-multiplayer')
      .addClass('mode-'+gameMode);
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $('.main-menu-modal [data-mode="' + gameMode + '"]').addClass('selected');
    console.log("-------------------------------> set selected.");
    
    if (mode === 'regular') {
      // Check for level parameter
      var levelParam = urlParams.get('level');
      if (levelParam) {
        level = parseInt(levelParam);
        $('.level-value').html(level);
      }
    } 
    else if (mode === 'random') {
      // Set botDifficulty from URL param, or default to 'random' if not present
      botDifficulty = difficultyParam || 'random'; 
      console.log("checkUrlParameters: Random mode detected, botDifficulty set to:", botDifficulty);
      // Update UI for difficulty selection in modal
      $('.difficulty-option').removeClass('selected');
      $('.difficulty-option[data-difficulty="' + botDifficulty + '"]').addClass('selected');
      updatePlayerIcons(); // <<< CALL HERE
    }
    else if (mode === 'multiplayer') {
      // Only run this direct-load-to-multiplayer logic if we are not already connecting/connected
      if (connectionState === CONNECTION_STATES.DISCONNECTED) {
        isHost = true; // Assume hosting if loading directly into MP mode
        
        openMainMenu('mode-multiplayer');
         
        // Deprecated joining via URL ID - The UI for starting/joining a multiplayer game 
        // is now primarily driven by user interaction with the modal after 
        // 'multiplayer' mode is selected. No specific code for joining by URL ID remains here.
        
        // <<< ADDED: Ensure game UI is initialized for multiplayer mode from URL >>>
        startAnim(); 
        console.log("checkUrlParameters: Multiplayer mode from URL, called startAnim(). Modal should be open.");
      }
    }
  }
} 

// Add a share button to the UI for random maps
function addShareButton() {
  if ($('.share-map-btn').length === 0) {
    $('footer').append('<div class="share-map random"><i class="fas fa-share-alt"></i></div>');
    
    // Add click handler for the share button
    $('.share-map').on('click', function() {
      // Generate the current map URL
      var mapString = generateMapString();
      var shareUrl = window.location.origin + window.location.pathname + '?mode=random&map=' + mapString;
      
      // Try to use the Web Share API if available
      if (navigator.share) {
        navigator.share({
          title: 'Dotmination Map',
          text: 'Check out this Dotmination map!',
          url: shareUrl
        }).catch(console.error);
      } else {
        // Fallback: copy to clipboard
        var tempInput = document.createElement('input');
        tempInput.value = shareUrl;
        document.body.appendChild(tempInput);
        tempInput.select();
        document.execCommand('copy');
        document.body.removeChild(tempInput);
        
        // Show a notification
        showNotice('Map link copied to the clipboard.', { autoClose: 2500 });
      }
    });
  }
}

// Add CSS for the share button
var shareButtonStyle = `
.share-map {
  display: none;
  cursor: pointer;
}

.mode-random .share-map.random {
  display: block;
}
`;

// Add the style to the document
function addShareButtonStyle() {
  var styleElement = document.createElement('style');
  styleElement.textContent = shareButtonStyle;
  document.head.appendChild(styleElement);
}

// Initialize everything on document ready
$(document).ready(function() {
  // Add the share button style
  addShareButtonStyle();
  
  // Add the share button to the UI
  addShareButton();
  
  // Check URL parameters
  checkUrlParameters();
  
  // Add the multiplayer button and options to the modal
  if ($('.main-menu-modal [data-mode="multiplayer"]').length === 0) {
    console.log("Adding multiplayer button to modal");
    
    // Get styling from an existing button
    var $existingButton = $('.main-menu-modal [data-mode="random"]');
    var buttonClass = $existingButton.attr('class');
    
    // Create the button with matching styling
    var $newButton = $('<div class="' + buttonClass + '" data-mode="multiplayer"><h1><i class="fas fa-users"></i></h1><p class="text-center">Multiplayer<br><!--<span class="x-small" style="position: absolute; transform: translateX(-50%);">on same WIFI</span>--></p></div>');
    
    // Add it after the random button
    $('.main-menu-modal [data-mode="random"]').after($newButton);

    if(gameMode === 'multiplayer') {
      $('.main-menu-modal [data-mode="multiplayer"]').addClass('selected');
    }
  }

  // Add handler for Start Type selection buttons
  $('.btn-start-type').on('click', function(e) {
    e.preventDefault();
    e.stopPropagation();

    // <<< Force cleanup before starting new connection process >>>
    console.log("Forcing cleanup before start type selection...");
    cleanup();
    hasSentGameState = false; // <<< Reset this flag during cleanup
    matchBoardLive = false;
    clearSessionInfo(); // Also clear session info here just in case
 
    multiplayerStartType = $(this).data('start-type');
    console.log("Start type selected:", multiplayerStartType);

    $('.main-menu-modal, .mode-modal').removeClass('active');
    $('body').removeClass('modal-open');

    // Set state *after* cleanup and type selection
    if (bgHosting) { bgHosting = false; $('.bg-wait').remove(); }
    leaveOngoingMatch('multiplayer');
    isMultiplayer = true;
    isHost = true;
    gameMode = 'multiplayer';
    $('body').removeClass('mode-regular mode-random mode-realTimeResource').addClass('mode-multiplayer');
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $('.main-menu-modal [data-mode="multiplayer"]').addClass('selected');
    
    // Update URL for multiplayer mode
    var newUrl = window.location.pathname + '?mode=multiplayer';
    window.history.replaceState({}, document.title, newUrl);

    // Show overlay immediately, but delay the connection attempt slightly
    showConnectingOverlay(); 
    console.log("Showing connecting overlay, delaying connection start...");

    setTimeout(() => {
        console.log("Attempting startMultiplayerConnection after delay.");
        startMultiplayerConnection(); // This will handle finding slot and setting up host/peer
    }, 100); // 100ms delay
 
    // Update UI: Show Game ID display if HOST (handled inside setupHost)
    // $('.game-id-display').show(); 
  });
});

// Add a function to show waiting overlay
function showWaitingOverlay() {
  console.log("Showing waiting overlay");
  
  // Remove any existing overlay
  $('.waiting-overlay').remove();
  
  // Create the overlay with a placeholder for the game ID
  $('body').append(`
    <div class="waiting-overlay">
      <div class="waiting-card">
        <h2>Waiting for opponent...</h2>
        <p>Share this ID with your opponent:</p>
        <div class="game-id-container">
          <div class="game-id-display" id="overlay-game-id">Generating ID...</div>
          <button class="copy-id-btn">Copy ID</button>
        </div>
        <button class="cancel-waiting-btn">Cancel</button>
      </div>
    </div>
  `);
  
  // Update the game ID when it's available
  function updateGameId() {
    if (peer && peer.id) {
      $('#overlay-game-id').text(peer.id);
    } else {
      setTimeout(updateGameId, 500);
    }
  }
  updateGameId();
  
  // Add click handler for the copy button
  $('.copy-id-btn').on('click', function() {
    const gameId = $('#overlay-game-id').text();
    if (gameId && gameId !== "Generating ID...") {
      navigator.clipboard.writeText(gameId).then(function() {
        // Show feedback
        $('.copy-id-btn').text('Copied!');
        setTimeout(() => {
          $('.copy-id-btn').text('Copy ID');
        }, 2000);
      }).catch(function(err) {
        // Fallback for older browsers
        const tempInput = document.createElement('input');
        tempInput.value = gameId;
        document.body.appendChild(tempInput);
        tempInput.select();
        document.execCommand('copy');
        document.body.removeChild(tempInput);
        
        // Show feedback
        $('.copy-id-btn').text('Copied!');
        setTimeout(() => {
          $('.copy-id-btn').text('Copy ID');
        }, 2000);
      });
    }
  });
  
  // Add click handler for the cancel button
  $('.cancel-waiting-btn').on('click', function() {
    showNotice('Stop waiting for an opponent?', { confirm: true, yesLabel: 'Stop waiting', noLabel: 'Keep waiting', onYes: cancelWaiting });
  });
  function cancelWaiting() {
    {
      resetMultiplayer();
      
      // Reset the game mode to regular
      gameMode = 'regular';
      
      // Update the UI to reflect the mode change - ensure proper selection in modal
      $('.main-menu-modal [data-mode]').removeClass('selected');
      $('.main-menu-modal [data-mode="regular"]').addClass('selected');
      
      // Update body classes
      $('body')
        .removeClass('mode-multiplayer')
        .addClass('mode-regular');
      
      // Update URL
      var newUrl = window.location.pathname + '?mode=regular';
      window.history.replaceState({}, document.title, newUrl);
      
      // Start a new single player game
      startAnim();
    }
  }
}

// Add function to start multiplayer animation
function startMultiplayerAnim() {
  console.log("Starting multiplayer game with empty field");
  
  // Reset game state
  moveAmount = 0;
  currentPlayer = "player--1"; // Always start with player 1
  
  // Clear the field
  $(".end").remove();
  
  // Remove all stage and player classes from dots
  $(".dot").each(function() {
    $(this)
      .removeClass(function(index, className) {
        return (className.match(/(^|\s)stage--\S+/g) || []).join(' ');
      })
      .removeClass(function(index, className) {
        return (className.match(/(^|\s)player--\S+/g) || []).join(' ');
      })
      .removeClass(playerClassClear)
      .attr("data-increment", "0");
  });
  
  // Initialize the field
  dots = $(".dot");
  
  // Set the current player
  $(".field").removeClass(playerClassClear).addClass(currentPlayer);
  
  // Set the color
  TweenMax.to("html", 0, {"--color-current": 'var(--color-1)'});
  
  // Show the field
  show();
  reset();
  start();
  
  // Set waiting state based on player
  waitingForMove = !isHost;
}

// Add back the player indicator functions
function updatePlayerIndicators() {
  // Remove any existing indicators and icons
  $('.player-indicator').remove();
  $('.players .player i').removeClass('fa-robot fa-user-secret');

  if (isMultiplayer) {
    // Multiplayer: Both icons are fa-user-secret
    $('.player.player--1 i').addClass('fa-user-secret');
    $('.player.player--2 i').addClass('fa-user-secret');
  } else {
    // Single Player: Set standard icons
    $('.player.player--1 i').addClass('fa-robot');
    $('.player.player--2 i').addClass('fa-user-secret');
  }
}

function updateTurnIndicator() {
  // Remove any existing indicators
  $('.turn-indicator').remove();
  // Remove existing current class from player icons
  $('.players .player').removeClass('current');

  // Only add the indicator if in multiplayer mode
  if (isMultiplayer) {
    // Add the turn indicator text
    if ((currentPlayer === 'player--1' && isHost) || (currentPlayer === 'player--2' && !isHost)) {
      // It's your turn
      $('header').append('<div class="turn-indicator your-turn">Your Turn</div>');
    } else {
      // It's opponent's turn
      $('header').append('<div class="turn-indicator opponent-turn">Opponent\'s Turn</div>');
    }

    // Add 'current' class to the active player icon
    if (currentPlayer === 'player--1') {
      $('.players .player.player--1').addClass('current');
    } else {
      $('.players .player.player--2').addClass('current');
    }
  }
}

// Modify the checkGameEnd function to handle multiplayer
function checkGameEnd() {
  console.log('checkGameEnd called, isMultiplayer:', isMultiplayer);
  
  if (isMultiplayer) {
    // Check if any dots can still be clicked
    var gameEnded = true;
    $(".dot").each(function() {
      if (!$(this).is('[class*="player--"]') || $(this).hasClass(currentPlayer)) {
        if (!$(this).is('[class*="stage--"' + (stage_amount - 1) + '"]')) {
          gameEnded = false;
          return false;
        }
      }
    });
    
    if (gameEnded) {
      console.log('Multiplayer game ended, winner:', currentPlayer);
    }
    
    return gameEnded;
  } else {
    // Existing single-player game end check
    return $(".dot[class*='stage--" + (stage_amount - 1) + "']").length == dots.length;
  }
}

// Update the click handler to only update URL with current level
$("body").on("click", ".end:not(.player--1)", function(e) {
  if (!$(e.target).closest('.retry, .new-map').length) {
    // Update URL with current level (already incremented)
    var newUrl = window.location.pathname + '?mode=regular&level=' + level;
    window.history.replaceState({}, document.title, newUrl);
    startAnim();
  }
});

// Add this new function for automatic multiplayer connection
async function startMultiplayerConnection() { // Added async
  // Note: isHost is determined *by* findAvailableSlot now
  console.log("startMultiplayerConnection called. Desired startType:", multiplayerStartType); 
   
  connectionState = CONNECTION_STATES.CONNECTING;
   
  try { // Wrapped in try-catch for better error handling during setup
    const slot = await findAvailableSlot(multiplayerStartType); // findAvailableSlot is already async
    if (!slot) {
      updateConnectingOverlay("No available game slots for type '" + multiplayerStartType + "'. Please try again.");
      showRetryButton();
      connectionState = CONNECTION_STATES.DISCONNECTED;
      return;
    }

    console.log('slot.role:', slot.role);
    if (slot.role === 'peer') {
      if (matchBoardLive) resumeMatch = true;
      await setupPeer(slot.slotNumber); // Added await
    } else {
      await setupHost(slot.slotNumber); // Added await
    }
  } catch (error) {
    console.error("Error during multiplayer connection setup:", error);
    updateConnectingOverlay(`Connection setup failed: ${error.message}. Please retry.`);
    showRetryButton();
    connectionState = CONNECTION_STATES.DISCONNECTED;
    cleanup(); // Ensure cleanup on setup failure
    clearSessionInfo();
  }
}

// PeerJS ids for a lobby slot. Slots 1..MAX_LOBBIES are the public lobbies shared by the
// web game, the app and DotminationVR. Slot 0 (DC_SLOT) is the private room of a Discord
// Activity session (modules/discord.js), so people in the same Activity always find each other.
const DC_SLOT = 0;
function mpId(role, startType, slot) {
  if (slot === DC_SLOT && window.DOT_DISCORD) return `dot-${role}-dc-${window.DOT_DISCORD.room}`;
  return `dot-${role}-${startType}-${slot}`;
}

// Discord: "Friends only" keeps matchmaking inside the Activity (no public lobbies)
function dcFriendsOnly() {
  try { return localStorage.getItem('dotDiscordFriendsOnly') === '1'; } catch { return false; }
}
let dcAliasPeer = null; // Discord host: second PeerJS id (the Activity room) next to the public one

async function checkPeerAvailability(id) {
  return new Promise((resolve) => {
    const tempPeer = new Peer(id, { host: "0.peerjs.com", port: 443, secure: true });

    const timeout = setTimeout(() => {
      tempPeer.destroy();
      resolve(false); // Timeout, assume ID is taken
    }, 2000);

    tempPeer.on("open", () => {
      // Successfully created peer with this ID
      clearTimeout(timeout);
      tempPeer.destroy();
      resolve(true); // ID is available
    });

    tempPeer.on("error", (err) => {
      clearTimeout(timeout);
      tempPeer.destroy();
      // Check specifically for unavailable ID error
      if (err.type === 'unavailable-id') {
        resolve(false); // ID is taken
      } else {
        // For other errors (network, etc), assume ID might be available
        resolve(true);
      }
    });
  });
}

async function findAvailableSlot(desiredStartType) { // <<< Accept desiredStartType
  updateConnectingOverlay("Searching for '" + desiredStartType + "' game slots...");

  // First try to reconnect to previous session
  const previousSession = getSessionInfo();
  if (previousSession) {
    // Check if previous session matches desired start type
    if (previousSession.startType === desiredStartType) {
      const slotNumber = previousSession.slotNumber;
      const hostId = mpId('host', desiredStartType, slotNumber);
      const peerId = mpId('peer', desiredStartType, slotNumber);

      // Verify if the previous slot is still valid for the desired type
      if (previousSession.role === 'host') {
        const hostAvailable = await checkPeerAvailability(hostId);
        if (hostAvailable) {
          console.log(`Reconnecting as host for type ${desiredStartType} in slot ${slotNumber}`);
          return { slotNumber: slotNumber, role: 'host' }; // Start type is implicitly matched
        }
      } else { // Previous role was peer
        const hostExists = !(await checkPeerAvailability(hostId)); // Check if HOST for desired type exists
        if (hostExists) { 
          const peerAvailable = await checkPeerAvailability(peerId); // Check if PEER ID for desired type is free
          if (peerAvailable) {
            console.log(`Reconnecting as peer for type ${desiredStartType} in slot ${slotNumber}`);
            return { slotNumber: slotNumber, role: 'peer' }; // Start type is implicitly matched
          }
        }
      }
      // If previous session slot is not valid, clear the session
      clearSessionInfo();
    }
  }

  // Discord: a friend already waiting in this Activity comes first
  if (window.DOT_DISCORD) {
    const dcHostFree = await checkPeerAvailability(mpId('host', desiredStartType, DC_SLOT));
    if (!dcHostFree && await checkPeerAvailability(mpId('peer', desiredStartType, DC_SLOT))) {
      console.log('[Discord] Friend waiting in this Activity, joining them');
      return { slotNumber: DC_SLOT, role: 'peer' };
    }
    if (dcFriendsOnly()) {
      return dcHostFree ? { slotNumber: DC_SLOT, role: 'host' } : null;
    }
  }

  // If no valid previous session, search for new slot (public lobbies, crossplay)
  for (let i = 1; i <= MAX_LOBBIES; i++) {
    const hostId = mpId('host', desiredStartType, i); // ID for host with desired type
    const peerId = mpId('peer', desiredStartType, i); // ID for peer with desired type
    
    // Check if a host for the desired type already exists
    const hostAvailable = await checkPeerAvailability(hostId);
    
    if (hostAvailable) {
      // No host for this type exists, we can become the host
      console.log(`No host found for type ${desiredStartType} in slot ${i}, becoming host`);
      return { slotNumber: i, role: 'host' };
    } else {
      // A host for this type exists, try to become a peer
      console.log(`Host found for type ${desiredStartType} in slot ${i}, attempting to become peer`);
      const peerAvailable = await checkPeerAvailability(peerId);
      if (peerAvailable) {
        return { slotNumber: i, role: 'peer' };
      }
    }
  }

  return null; // No slots available
}

let setupPeerGen = 0;
async function setupPeer(slotNumber) { // Added async
  const gen = ++setupPeerGen;
  cleanup();
  isHost = false;
  isMultiplayer = true;
  // Generate ID based on the chosen start type
  sessionID = mpId('peer', multiplayerStartType, slotNumber);
  let iceServersConfig;
  let fetchSuccess = false;

  try {
    setupStatus("Fetching network configuration...");
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const abortT = setTimeout(() => { if (ctrl) ctrl.abort(); }, 6000);
    const response = await fetch("https://dotmination-turn-proxy.odd-bird-4c2c.workers.dev", ctrl ? { signal: ctrl.signal } : undefined)
      .finally(() => clearTimeout(abortT));
    if (!response.ok) {
      throw new Error(`Metered.ca API Error: ${response.status} ${response.statusText}`);
    }
    iceServersConfig = await response.json(); // This is the array of ICE server objects
    console.log("Fetched ICE Servers from Metered.ca:", iceServersConfig);
    fetchSuccess = true;
  } catch (error) {
    console.error("Failed to fetch ICE servers from Metered.ca:", error);
    setupStatus(`Network config error. Using fallback.`);
    // Fallback to default STUN servers if Metered.ca fails
    iceServersConfig = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ];
  }
  // A newer attempt started while this one waited: let that one continue alone
  if (gen !== setupPeerGen) return;
  cleanup();

  peer = new Peer(sessionID, {
    host: "0.peerjs.com",
    port: 443,
    secure: true,
    config: {
      'iceServers': iceServersConfig // Use fetched or fallback
    }
  });

  peer.on("open", function() {
    // if (hasConnected) return; // This hasConnected check might be too early or managed by cleanup()

    console.log("Peer PeerJS object opened with ID:", sessionID, "attempt", gen);
    setupStatus(`Connecting to host...`);
    if (!fetchSuccess) {
        console.warn("Using fallback STUN servers for P2P connection.");
    }

    if (gen !== setupPeerGen) return;
    // Connect to the host ID matching the chosen start type.
    // Handlers go on before the channel opens, so the host's board can't arrive unheard.
    const hostID = mpId('host', multiplayerStartType, slotNumber);
    conn = peer.connect(hostID);
    saveSessionInfo(slotNumber, 'peer');
    setupConnectionHandlers(conn);
  });

  peer.on("disconnected", function () { if (hasConnected) reconnectSignalling(); });

  peer.on("error", function(err) {
    console.error("Peer peer error:", err);
    const t = err && err.type;
    // Mid-match: only the matchmaking server link dropped, the game link still works
    if (hasConnected && !reconnectingAfterDrop && isSignallingError(t)) { reconnectSignalling(); return; }
    // Reconnecting: the host may not be back yet, or the server still holds our old id. Keep trying.
    if (reconnectingAfterDrop) { peerRetryAt = Math.min(peerRetryAt, Date.now() + 3000); return; }
    updateConnectingOverlay(friendlyConnectionError(err && err.type));
    cleanup();
    // A live match keeps its seat, so Retry rejoins that game instead of finding a new one.
    if (!(matchBoardLive && isMultiplayer)) clearSessionInfo();
    showRetryButton();
  });
}

async function setupHost(slotNumber) { // Added async
  cleanup();
  isHost = true;
  isMultiplayer = true;
  // Generate ID based on the chosen start type
  sessionID = mpId('host', multiplayerStartType, slotNumber);
  let iceServersConfig;
  let fetchSuccess = false;

  try {
    setupStatus("Fetching network configuration...");
    const response = await fetch("https://dotmination-turn-proxy.odd-bird-4c2c.workers.dev/");
    if (!response.ok) {
      throw new Error(`Metered.ca API Error: ${response.status} ${response.statusText}`);
    }
    iceServersConfig = await response.json();
    console.log("Fetched ICE Servers from Metered.ca:", iceServersConfig);
    fetchSuccess = true;
  } catch (error) {
    console.error("Failed to fetch ICE servers from Metered.ca:", error);
    setupStatus(`Network config error. Using fallback.`);
    iceServersConfig = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ];
  }

  peer = new Peer(sessionID, {
    host: "0.peerjs.com",
    port: 443,
    secure: true,
    config: {
      'iceServers': iceServersConfig // Use fetched or fallback
    }
  });

  peer.on("open", function() {
    // if (hasConnected) return; // This hasConnected check might be too early

    console.log("Host PeerJS object opened with ID:", sessionID);
    updateConnectingOverlay(`Waiting for opponent to join...`);
    offerPlayWhileWaiting();
     if (!fetchSuccess) {
        console.warn("Using fallback STUN servers for P2P connection.");
    }
    saveSessionInfo(slotNumber, 'host');

    const hostPeer = peer;
    const onHostConnection = function(newConn, viaPeer, viaSlot) {
      console.log("Received connection attempt", newConn.peer, newConn.connectionId);
      
      if (conn && conn.open && hasConnected) {
        console.log("Already connected, rejecting new connection");
        newConn.close();
      } else {
        // A previous attempt that never finished opening (e.g. sent while the player was
        // offline) must not block the player's newer attempt
        if (conn) {
          console.log("Replacing a connection attempt that never opened");
          const stale = conn;
          conn = null;
          try { stale.close(); } catch (e) { /* ignore */ }
        }
        conn = newConn;
        // Listen before "open", then the returning player's board is sent from that open.
        setupConnectionHandlers(conn);
        // Discord host listening on two ids: keep the one this player used, drop the other
        if (dcAliasPeer) {
          const other = viaPeer === dcAliasPeer ? hostPeer : dcAliasPeer;
          peer = viaPeer;
          dcAliasPeer = null;
          if (viaSlot !== slotNumber) {
            sessionID = mpId('host', multiplayerStartType, viaSlot);
            saveSessionInfo(viaSlot, 'host');
          }
          setTimeout(() => { try { other.destroy(); } catch (e) {} }, 0);
        }
      }
    };
    hostPeer.on("connection", (c) => onHostConnection(c, hostPeer, slotNumber));
    hostSignal = { config: { 'iceServers': iceServersConfig }, onConnection: (c, via) => onHostConnection(c, via, slotNumber) };

    // Discord + public lobby: also wait under this Activity's room id, so a friend who
    // opens the Activity later still finds us while strangers can take the public seat.
    if (window.DOT_DISCORD && slotNumber !== DC_SLOT && !dcAliasPeer) {
      const alias = new Peer(mpId('host', multiplayerStartType, DC_SLOT), {
        host: "0.peerjs.com", port: 443, secure: true,
        config: { 'iceServers': iceServersConfig }
      });
      dcAliasPeer = alias;
      alias.on("open", (id) => console.log("[Discord] Also waiting for friends as", id));
      alias.on("connection", (c) => onHostConnection(c, alias, DC_SLOT));
      alias.on("error", (err) => {
        console.warn("[Discord] Activity room id unavailable:", err && err.type);
        if (dcAliasPeer === alias) dcAliasPeer = null;
        try { alias.destroy(); } catch (e) {}
      });
    }
  });

  const firstPeer = peer;
  peer.on("disconnected", function () { if (peer === firstPeer && hostSignal) reconnectSignalling(); });

  peer.on("error", function(err) {
    console.error("Host peer error:", err);
    const t = err && err.type;
    // Once signed in (waiting, playing, or waiting for a return): a server hiccup must not end it
    if (peer === firstPeer && hostSignal && (isSignallingError(t) || t === 'peer-unavailable')) { reconnectSignalling(); return; }
    if (peer !== firstPeer && retiredPeers.indexOf(firstPeer) >= 0) return; // old link's sign-in, replaced
    updateConnectingOverlay(friendlyConnectionError(err && err.type));
    cleanup();
    clearSessionInfo();
    showRetryButton();
  });
}

function cleanup() {
  hostSignal = null;
  clearRematchStatus();
  hostReadyForRematch = false;
  peerReadyForRematch = false;
  if (bgHosting) { bgHosting = false; $('.bg-wait').remove(); }
  if (signalPending) { try { signalPending.destroy(); } catch (e) {} signalPending = null; }
  destroyRetiredPeers();
  if (conn) {
    // Forget the link before closing it, so its 'close' event isn't taken for a dropped
    // opponent (which would start reconnecting in the background)
    const c = conn;
    conn = null;
    try { c.close(); } catch (e) { /* already closed */ }
  }
  if (peer) {
    peer.destroy();
    peer = null;
  }
  if (dcAliasPeer) {
    try { dcAliasPeer.destroy(); } catch (e) {}
    dcAliasPeer = null;
  }
  hasConnected = false;
  connectionState = CONNECTION_STATES.DISCONNECTED;
}

// Add window unload handler
// iOS often skips beforeunload: also close on pagehide so the opponent is told right away
// Closing the game on purpose: tell the opponent first, so they don't wait for a return
// PeerJS 1.4.7 packs messages into a Blob and converts it asynchronously before sending, so a
// message sent while the page closes never leaves. Pack 'leaving' ahead of time and hand the
// bytes straight to the data channel, which sends synchronously.
let leavingBytes = null;
try {
  window.peerjs.util.pack({ type: 'leaving' }).arrayBuffer().then((b) => { leavingBytes = b; });
} catch (e) { /* older browser: fall back to conn.send */ }
function sayLeaving() {
  try {
    if (!(conn && conn.open && hasConnected)) return;
    if (leavingBytes && conn.dataChannel && conn.dataChannel.readyState === 'open') conn.dataChannel.send(leavingBytes);
    else conn.send({ type: 'leaving' });
  } catch (e) { /* ignore */ }
}
window.addEventListener('pagehide', (e) => {
  // A backgrounded app can be frozen and restored. That is not the player leaving.
  if (e.persisted) return;
  sayLeaving();
  try { cleanup(); } catch (err) { /* ignore */ }
});
window.addEventListener('pageshow', function () { resumePeerIfDropped(); });
window.addEventListener('beforeunload', () => {
  sayLeaving();
  // Don't clear session info on page reload
  cleanup();
});

// Add handleOpponentMove function
function handleOpponentMove(dotIndex) {
  console.log("Handling opponent move at index:", dotIndex);
  
  // Set flag to indicate we are processing an opponent move
  processingOpponentMove = true;

  // Determine which player's move this is. 
  // If we received a move, it MUST be the *other* player.
  const actingPlayer = isHost ? playerArray[1] : playerArray[0]; 
  console.log(`Processing move for opponent actingPlayer: ${actingPlayer}`);

  // Find the dot that was clicked
  const clickedDot = $(".dot").eq(dotIndex);
  
  if (clickedDot.length && !clickedDot.closest(".field").hasClass("animating") &&
      (clickedDot.hasClass(actingPlayer) || !clickedDot.is('[class*="player--"]'))) {
    
    // Apply the opponent's move
    clickedDot.closest(".field").addClass("animating");
    clickedDot
      .attr("data-increment", parseInt(clickedDot.attr("data-increment")) + 1)
      .addClass("increment");
      
    // Process the move, passing the correct acting player
    incrementDotStage(clickedDot, actingPlayer);
  }
}

// A peer that vanishes without closing (tab killed, phone asleep, network gone) never sends
// 'close'. Watch the WebRTC link itself: 'failed', or 'disconnected' for 8 s, counts as gone.
// Works with any client version (no extra messages on the wire).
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

// Host: hand the current board back. Does not clear the field. Safe to call twice.
function hostSendResumeState(connection) {
  if (!connection || connection.__dotResumed || !connection.open) return;
  connection.__dotResumed = true;
  console.log("Host restoring the match for the returning player");
  try {
    connection.send({
      type: 'gameState',
      currentPlayer: currentPlayer,
      moveAmount: moveAmount,
      mapString: generateMapString(),
      fieldClasses: $('.field').attr('class'),
      startType: multiplayerStartType,
      matchStarter: matchStarter
    });
  } catch (e) {
    connection.__dotResumed = false;
    return;
  }
  hasConnected = true;
  connectionState = CONNECTION_STATES.CONNECTED;
  matchBoardLive = true;
  clearDropWatch();
  opponentAway = false;
  showOpponentAway(false);
  $('.connecting-overlay').remove();
  updatePlayerScoresUI();
  try { updateTurnIndicator(); } catch (e2) { /* indicator not ready */ }
}

// Host: start the match by sending the opening board to the player who joined
function hostSendOpeningBoard() {
  console.log("Host sending initial game state to peer");
  hasSentGameState = true; // Mark that initial state is sent
  matchBoardLive = true;

  // Clear the host's board FIRST using the chosen start type
  clearPlayfield(multiplayerStartType, matchStarter); // <<< PASS THE matchStarter (should be player--1 initially) >>>

  // <<< Re-read global start type just in case >>>
  const currentStartType = multiplayerStartType; 

  // Send complete game state REFLECTING THE CLEARED BOARD and including startType
  conn.send({
    type: 'gameState',
    currentPlayer: currentPlayer, 
    moveAmount: moveAmount,     
    mapString: generateMapString(), 
    fieldClasses: $('.field').attr('class'),
    startType: currentStartType, // <<< Send current start type
    matchStarter: matchStarter, // <<< Send who started this match
    fresh: true
  });

  // Update host UI after clearing
  updatePlayerScoresUI();

  // Remove connecting overlay for host now that game state is sent
  $('.connecting-overlay').remove();
}

function setupConnectionHandlers(connection) {
  linkDropped = false;
  watchLink(connection, function () {
    if (conn !== connection) return;
    linkDropped = true;
    try { connection.close(); } catch (e) { /* ignore */ }
    // close() normally fires 'close' → handleDisconnection; make sure it happens once
    setTimeout(function () { if (conn === connection) handleDisconnection(); }, 300);
  });
  console.log("Setting up connection handlers. isMultiplayer:", isMultiplayer, "isHost:", isHost);
  
  conn = connection;
  initialSyncComplete = false; // Reset sync flag on new connection setup

  conn.on("open", function() {
    if (conn !== connection) return;
    console.log("Connection opened. isMultiplayer:", isMultiplayer, "isHost:", isHost);
    connectionState = CONNECTION_STATES.CONNECTED;
    hasConnected = true;
    opponentAway = false;
    showOpponentAway(false);

    // Match already started: the host sends the board itself. Waiting for 'ready'
    // dropped the rejoin, because that message can arrive before this listener exists
    // and a plain ready was ignored once the board had been sent.
    if (isHost && hasSentGameState) {
      hostSendResumeState(connection);
      return;
    }
    clearDropWatch();
    if (!isHost) {
      const resume = resumeMatch;
      resumeMatch = false;
      if (resume) updateConnectingOverlay("Reconnected. Restoring the match…");
      else $('.connecting-overlay').remove();
      try { connection.send(resume ? { type: 'ready', resume: true } : { type: 'ready' }); } catch (e) { /* channel gone */ }
      sendCatchUp();
    }
  });

  conn.on("data", function(data) {
    console.log("Received data:", data);

    if (data.type === 'leaving') {
      // Opponent closed the game: no point waiting for a return
      console.log("Opponent closed the game");
      if (conn === connection) { conn = null; try { connection.close(); } catch (e) { /* ignore */ } }
      reconnectingAfterDrop = true;
      opponentGone();
      return;
    }

    if (data.type === 'away' || data.type === 'back') {
      opponentAway = data.type === 'away';
      showOpponentAway(opponentAway && !reconnectingAfterDrop);
      if (data.type === 'back') sendCatchUp();
      return;
    }

    if (data.type === 'ready') {
      console.log("Received ready signal");

      // Backup for the open-handler send. A ready during a live match never starts a new board.
      if (isHost && hasSentGameState && (data.resume || reconnectingAfterDrop)) {
        hostSendResumeState(conn);
        return;
      }

      // Only handle ready signal if we're the host and haven't sent game state yet
      if (isHost && !hasSentGameState && bgHosting) {
        askToStartBgMatch();   // host is playing solo meanwhile: ask first
      } else if (isHost && !hasSentGameState) {
        hostSendOpeningBoard();
      }
    }
    // --- Handle Rematch Ready ---
    else if (data.type === 'rematchReady') {
      console.log("Received rematchReady signal");
      const iAmReady = isHost ? hostReadyForRematch : peerReadyForRematch;
      if (!iAmReady) showRematchInvite();
      if (isHost) {
        peerReadyForRematch = true;
        if (hostReadyForRematch) {
          console.log("Both players ready for rematch (Host perspective on receive)");
          hostInitiateRematchStart(); // Host resets flags inside this function
        }
      } else { // Peer received ready from host
        hostReadyForRematch = true;
        if (peerReadyForRematch) {
          console.log("Both players ready for rematch (Peer perspective on receive)");
          // Peer resets flags HERE and waits for host's gameState
          hostReadyForRematch = false;
          peerReadyForRematch = false;
          initialSyncComplete = false; // Reset sync flag for rematch game state
        }
      }
    }
    // --- End Handle Rematch Ready ---
    else if (data.type === 'gameState') {
      console.log("Received game state");
      matchBoardLive = true;
      clearDropWatch();
      $('.connecting-overlay').remove();
      // A board from before a move we already played (the host was away) must not
      // wipe that move. Send the move again; the host's next board will include it.
      if (!data.fresh && !isHost && pendingCatchUp.some(function (m) { return m.turn >= data.moveAmount; })) {
        console.log("Host is behind a move already played here");
        sendCatchUp();
        return;
      }
      pendingCatchUp = data.fresh ? [] : pendingCatchUp.filter(function (m) { return m.turn >= data.moveAmount; });
      clearRematchStatus();

      // --- FIX: Stop any ongoing client-side simulation before applying authoritative state ---
      console.log("Stopping client-side simulation due to incoming gameState");
      // Use gsap.killTweensOf instead of TweenMax.killDelayedCallsTo
      gsap.killTweensOf(incrementDotStage); 
      $(".dot.increment").removeClass("increment");
      $(".field").removeClass("animating");
      // --- End Fix ---

      // <<< ADD EXPLICIT VISUAL RESET >>>
      // Force-remove all player/stage classes before applying authoritative state
      $(".dot").removeClass(function(index, className) {
        return (className.match(/(^|\s)(stage--|player--)\S+/g) || []).join(' ');
      });
      // <<< END EXPLICIT VISUAL RESET >>>

      // Restore game state (handles initial sync, rematch, and post-host-turn sync)
      // Per-turn syncs don't carry these; keep the known values (the reconnect address uses the start type)
      if (data.startType) multiplayerStartType = data.startType;
      if (data.matchStarter) matchStarter = data.matchStarter;
      currentPlayer = data.currentPlayer;
      moveAmount = data.moveAmount;
      buildMapFromString(data.mapString);
      $('.field').attr('class', data.fieldClasses);

      // Update color variable based on received state
      const currentTurnColor = (currentPlayer === 'player--1') ? 'var(--color-1)' : 'var(--color-2)';
      TweenMax.to("html", 0, {"--color-current": currentTurnColor});
      
      updatePlayerScoresUI(); // Update scores based on received state
      updateTurnIndicator(); // Update turn indicator based on received state

      // <<< ADD TIMER RESET/START FOR CLIENT >>>
      // Peer confirms initial game state received (or rematch state) and resets timer
      if (!isHost && !initialSyncComplete) {
          console.log("Peer confirming initial game state received and resetting timer");
          resetTimer(); 
          startTimer();
          // Send confirmation
          conn.send({ type: 'ready' });
          initialSyncComplete = true; // Set flag after confirming
      }
      // Rematch flags are now reset in 'rematchReady' handler or hostInitiateRematchStart
    }
    else if (data.type === 'move') {
      // turn matches the board this click was made on. A repeat from a resend is ignored.
      if (typeof data.turn === 'number' && data.turn !== moveAmount) return;
      var theirTurn = isHost ? currentPlayer === 'player--2' : currentPlayer === 'player--1';
      if (!theirTurn) return;
      handleOpponentMove(data.dotIndex);
    }
    // REMOVED 'turnUpdate' handler block
    else if (data.type === 'gameOver') {
      console.log("Received gameOver message", data);
      // Client needs to stop animations and show overlay
      if (!isHost) { 
        console.log("Client stopping animations on game over...");

        // <<< Apply final board state received from host >>>
        // Note: This function also implicitly updates the UI for dots
        if (data.mapString) {
          buildMapFromString(data.mapString);
        } else {
          console.warn("gameOver message received without mapString!");
        }

        // <<< Recalculate scores based on final board state applied above >>>
        updatePlayerScoresUI(); // <<< MOVED HERE

        // Stop any ongoing dot animations
        gsap.killTweensOf(incrementDotStage);
        $(".dot.increment").removeClass("increment");
        $(".field").removeClass("animating");

        // Peer shows overlay based on received winner
        showMultiplayerGameOverOverlay(data.winner);
      }
      // Host also stops local animations if they were running (e.g., simultaneous game end)
      else { 
        console.log("Host stopping animations on game over...");
        gsap.killTweensOf(incrementDotStage);
        $(".dot.increment").removeClass("increment");
        $(".field").removeClass("animating");
        // Host overlay is shown earlier in checkDotmination
      } 
    }
    // Handle mode switch signal from host
    else if (data.type === 'declined') {
      hostDeclined = true;
    }
    else if (data.type === 'modeSwitch') {
       console.log("Received modeSwitch signal");
       if (!isHost) {
         showNotice(hostDeclined
           ? "That player can't start a match right now. You're back in single player; pick Multiplayer to find another opponent."
           : "The host changed the game mode, so this match ended. You're back in single player.");
         hostDeclined = false;
         resetMultiplayerState(); // Includes cleanup and clearing session

         // Reset the game mode to regular
         gameMode = 'regular';

         // Update the UI to reflect the mode change
         $('body').removeClass('mode-multiplayer mode-random').addClass('mode-regular');
         $('.main-menu-modal [data-mode]').removeClass('selected');
         $('.main-menu-modal [data-mode="regular"]').addClass('selected');
         $('.list--mode-regular').show(); // Ensure level list is visible if modal opens
         $('.bot-difficulty, .multiplayer-options, .game-id-display, .game-id-input').hide(); // Hide other mode sections
         $('.turn-indicator').remove(); // Remove turn indicator


         // Update URL
         var newUrl = window.location.pathname + '?mode=regular';
         window.history.replaceState({}, document.title, newUrl);

         // Start a new single player game
         startAnim();
       }
     }

  });

  conn.on("close", function() {
    console.log("Connection closed");
    if (conn !== connection) return; // an old link we already replaced or closed ourselves
    handleDisconnection(); // Existing disconnection logic
  });
}

// Add this at the top with other state variables
let hasSentGameState = false;

// Host: keep our game id and the board, and wait for the opponent to reconnect. The original
// 'connection' listener from setupHost accepts them once conn is free and hasConnected is reset.
function hostWaitForReturn() {
  connectionState = CONNECTION_STATES.CONNECTING;
  showOpponentAway(false);
  showConnectingOverlay();
  updateConnectingOverlay(opponentAway
    ? "Your opponent switched away from the game. Waiting for them to come back…"
    : "Your opponent disconnected. Waiting for them to come back…");
  watchForReturn(returnWait());
  if (conn) {
    const old = conn;
    conn = null;
    try { old.close(); } catch (e) { /* already closed */ }
  }
  hasConnected = false;
  destroyRetiredPeers();   // the old sign-in only carried the link that just ended
  reconnectSignalling();
}

function handleDisconnection() {
  console.log("Handling disconnection");
  
  // If we're in the middle of a game restart, don't handle disconnection
  if (connectionState === CONNECTION_STATES.CONNECTED && !hasConnected) {
    return;
  }
  
  // Host playing solo while waiting: the player who joined left before the match started
  if (bgHosting) {
    if (bgAsking) { clearInterval(bgAsking); bgAsking = null; $('.game-notice').remove(); }
    conn = null;
    hasConnected = false;
    connectionState = CONNECTION_STATES.CONNECTING;
    return;
  }

  // If we're not in multiplayer mode, don't handle disconnection
  if (!isMultiplayer) {
    return;
  }
  
  // Check if this is a mode switch by looking at the URL
  const urlParams = new URLSearchParams(window.location.search);
  const currentMode = urlParams.get('mode');
  const isModeSwitch = currentMode !== 'multiplayer';
  
  if (isModeSwitch) {
    // This is a mode switch, handle it appropriately
    if (isHost) {
      // Host should show reconnection overlay
      hostWaitForReturn();
    } else {
      // Peer should show alert and reset state
      showNotice("Your opponent left the game. You're back in single player; pick Multiplayer to find a new match.");
      resetMultiplayerState();
      
      // Reset the game mode to regular
      gameMode = 'regular';
      $('body')
        .removeClass('mode-multiplayer')
        .addClass('mode-regular');
      
      // Update URL
      var newUrl = window.location.pathname + '?mode=regular';
      window.history.replaceState({}, document.title, newUrl);
      
      // Start a new single player game
      startAnim();
    }
  } else {
    // This is likely a page reload, handle reconnection
    console.log("Detected page reload, handling reconnection");
    
    if (isHost) {
      // Host should show reconnection overlay
      hostWaitForReturn();
    } else {
      // Peer should attempt to reconnect
      connectionState = CONNECTION_STATES.CONNECTING;
      showOpponentAway(false);
      showConnectingOverlay();
      updateConnectingOverlay(opponentAway
        ? "Your opponent switched away from the game. Reconnecting when they're back…"
        : "Lost the connection to your opponent. Trying to reconnect…");
      watchForReturn(returnWait());

      // Reset connection state for reconnection
      if (conn) {
        const old = conn;
        conn = null;
        try { old.close(); } catch (e) { /* already closed */ }
      }
      hasConnected = false;

      // Attempt to reconnect using saved session info, continuing the same board
      const sessionInfo = getSessionInfo();
      if (sessionInfo) {
        resumeMatch = true;
        peerRetryLoop(sessionInfo.slotNumber);
      } else {
        // If no session info, show retry button
        showRetryButton();
      }
    }
  }
}

function startMultiplayerGame() {
  console.log("Starting multiplayer game. isMultiplayer:", isMultiplayer, "isHost:", isHost);
  
  // Reset game state
  if (!hasConnected) {
    resetMultiplayerState();
  }
  
  // Clear the field
  clearPlayfield();
  
  // Initialize game elements
  $('.field').addClass('player--1');
  currentPlayer = 'player--1';
  moveAmount = 0;
  
  // Double check multiplayer flag is set
  isMultiplayer = true;
  
  // Set up the initial game state
  fieldPopulateRandom();
  
  // Update turn indicator at game start
  updateTurnIndicator();
  
  // Send initial game state to peer
  if (isHost && conn) {
    console.log("Host sending initial game state");
    hasSentGameState = true;
    conn.send({
      type: 'gameState',
      currentPlayer: currentPlayer,
      moveAmount: moveAmount,
      mapString: generateMapString(),
      fieldClasses: $('.field').attr('class'),
      fresh: true
    });
  }
  
  // Remove connecting overlay
  $('.connecting-overlay').remove();
}

function resetMultiplayerState() {
  console.log("Resetting multiplayer state");
  
  cleanup();
  clearSessionInfo();
  matchBoardLive = false;
  resumeMatch = false;
  pendingCatchUp = [];
  
  // Remove any overlays
  $('.connecting-overlay, .waiting-overlay').remove();
  
  // Only reset flags if we're not in a game restart
  if (!hasConnected) {
    // Reset flags
    multiplayerStartType = 'blank'; // <<< Reset start type
    isHost = false;
    isMultiplayer = false;
  }
  
  // Show retry button if overlay is still visible
  showRetryButton();
}

function showConnectingOverlay() {
  // Remove any existing overlay
  $('.connecting-overlay').remove();
  
  // Create new connecting overlay with retry button
  $('body').append(`
    <div class="connecting-overlay">
      <div class="connecting-card">
        <h2>Connecting to game...</h2>
        <div class="connecting-status">Searching for available games...</div>
        <div class="connecting-spinner"></div>
        <button class="cancel-connection-btn">Cancel</button>
        <button class="retry-connection-btn" style="display: none;">Retry</button>
      </div>
    </div>
  `);
  
  // Add cancel button handler
  $('.cancel-connection-btn').on('click', function() {
    // Hide connecting overlay
    $('.connecting-overlay').hide();

    // Hide multiplayer options
    $('.multiplayer-start-options').hide();
    
    // <<< ADD MULTIPLAYER STATE RESET >>>
    cleanup(); // Close PeerJS connections
    clearSessionInfo(); // Clear any saved session
    matchBoardLive = false;
    isMultiplayer = false; // Explicitly set to false
    isHost = false; // Explicitly set to false
    multiplayerStartType = 'blank'; // <<< Reset start type
    // <<< END MULTIPLAYER STATE RESET >>>
    
    // Reset game mode to regular and update UI
    gameMode = 'regular';
    $('body')
      .removeClass('mode-random mode-multiplayer')
      .addClass('mode-regular');
    
    // Update mode selection in modal
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $('.main-menu-modal [data-mode="regular"]').addClass('selected');
    
    openMainMenu('mode-regular');
    updateLevelList(); // <<< ADD THIS CALL
    
    // Hide bot difficulty section
    $('.bot-difficulty').hide();
    
    // Update URL
    window.history.replaceState({}, '', window.location.pathname);
  });

  // Add retry button handler
  $('.retry-connection-btn').on('click', function() {
    $(this).hide();
    $('.connecting-spinner').show();
    // Rejoin the match that was in progress. A fresh search looks connected on this
    // side and leaves the host on the waiting screen.
    if (matchBoardLive && getSessionInfo() && getSessionInfo().role === 'peer') {
      reconnectingAfterDrop = false;
      resumePeerIfDropped();
      return;
    }
    startMultiplayerConnection();
  });
}

function showRetryButton() {
  $('.connecting-spinner').hide();
  $('.retry-connection-btn').show();
}

function updateConnectingOverlay(message) {
  $('.connecting-status').text(message);
}

// Add new function to clear playfield
function clearPlayfield(startType, starter) { // <<< Accept starter argument
  console.log(`Clearing playfield. Type: ${startType}, Starter: ${starter}`);
  
  // Remove any existing win/loss overlay
  $(".end.overlay").remove();

  // Reset game state variables
  moveAmount = 0;
  // Set the currentPlayer based on who should start this match
  currentPlayer = starter;

  // Clear the field completely (remove dots)
  $(".field").empty();

  // Reinitialize the field with empty dots based on current layout settings
  setDots(); // Creates new empty dot elements

  // Populate dots for multiplayer start
  dots = $(".dot"); // Update dots reference

  if (startType === 'half-filled') {
    const totalDots = dots.length;
    const midPoint = Math.ceil(totalDots / 2);

    dots.each(function(index) {
      if (index < midPoint) {
        // Assign to player 1
        $(this).addClass("stage--3 player--1");
      } else {
        // Assign to player 2
        $(this).addClass("stage--3 player--2");
      }
    });
  } // If startType is 'blank', we just leave the dots empty after setDots()
  
  // Clear any existing player classes from the field itself and set the current player
  $(".field").removeClass(playerClassClear).addClass(starter); // Use starter here

  // Set the color theme for player 1
  // Set the color theme based on the starting player
  const startColor = (starter === 'player--1') ? 'var(--color-1)' : 'var(--color-2)';
  TweenMax.to("html", 0, { "--color-current": startColor });

  // Initialize timer
  showTimer(); // Show timer element
  resetTimer(); // Reset timer value
  startTimer(); // Start timer ticking

  // Update scores (should reflect new population), turn indicator, and player icons
  updatePlayerScoresUI();
  updateTurnIndicator();
  updatePlayerIndicators(); // <<< ADD THIS CALL
}

// Function to calculate player score based on dot stages
function calculatePlayerScore(playerClass) { // e.g., "player--1"
  let score = 0;
  $(".dot." + playerClass).each(function() {
    score += getStageNumber($(this)); // Ensure this uses the imported getStageNumber
  });
  return score;
}

// Function to update the scores in the UI (ensure this calls the corrected calculatePlayerScore)
function updatePlayerScoresUI() {
  if (gameMode === 'realTimeResource') return;
  const score1 = calculatePlayerScore("player--1");
  const score2 = calculatePlayerScore("player--2");
  $('#player-1-score').text(score1);
  $('#player-2-score').text(score2);
}

// Function to display the multiplayer game over overlay
function showMultiplayerGameOverOverlay(winner) {
  stopTimer(); // Stop timer for both players
  // Determine if the local player won
  const localPlayerWon = (isHost && winner === 'player--1') || (!isHost && winner === 'player--2');
  const message = localPlayerWon ? "You Win!" : "You Lose!";
  const winnerClass = winner; // Use winner directly for overlay class

  // Basic overlay structure - can be enhanced later
  const overlayHtml = `
    <div class="end overlay noselect ${winnerClass}">
      <div class="card">
        <h1>${message}</h1>
        <p class="retry">Rematch <i class="fas fa-undo"></i></p>
        </div>
    </div>
  `;

  // Ensure no duplicates
  $(".end.overlay").remove(); 
  $("body .container").append(overlayHtml);

  // The opponent may already have asked for a rematch
  if (isHost ? peerReadyForRematch : hostReadyForRematch) showRematchInvite();

  // Animation
  TweenMax.fromTo($('.overlay > .card'), 2, { alpha: 0, scale: 0 }, { alpha: 1, scale: 1, ease: Elastic.easeOut });
}

// ── Rematch messages ──
function showRematchStatus(text) {
  $('.rematch-status').remove();
  $('<div class="rematch-status" role="status"></div>').text(text).appendTo('body');
}
function clearRematchStatus() {
  $('.rematch-status, .rematch-invite').remove();
  $('.end .retry').removeClass('rematch-wanted');
}
// The other player asked for a rematch: show it on the end card (or as a status line)
function showRematchInvite() {
  const $card = $('.end.overlay > .card').last();
  if ($card.length) {
    if (!$card.find('.rematch-invite').length) {
      $('<div class="rematch-invite"></div>').text('Your opponent wants a rematch!').insertBefore($card.find('.retry').first());
    }
    $card.find('.retry').addClass('rematch-wanted');
  } else {
    showRematchStatus('Your opponent wants a rematch!');
  }
}

// Add new function for host to start the rematch
function hostInitiateRematchStart() {
  console.log("Host initiating rematch start");
  clearRematchStatus();
  // Determine who starts the *next* match
  const nextStarter = (matchStarter === playerArray[0]) ? playerArray[1] : playerArray[0];
  matchStarter = nextStarter; // Update the global starter for the *new* match
  console.log(`Rematch will be started by: ${matchStarter}`);

  // Clear playfield, setting currentPlayer based on the new matchStarter
  clearPlayfield(multiplayerStartType, matchStarter); 

  // Send the fresh game state to the peer
  if (conn) {
    conn.send({
      type: 'gameState',
      currentPlayer: currentPlayer, // player--1 after clearPlayfield
      moveAmount: moveAmount,     // 0 after clearPlayfield
      mapString: generateMapString(), 
      fieldClasses: $('.field').attr('class'),
      startType: multiplayerStartType, // <<< Also send startType
      matchStarter: matchStarter, // <<< Send the updated starter
      fresh: true
    });
  }

  updatePlayerScoresUI(); // Update host score UI
  updateTurnIndicator(); // Show it's host's turn

  // Reset flags
  hostReadyForRematch = false;
  peerReadyForRematch = false;
}

// Add direct click handlers for difficulty buttons
$('.difficulty-option[data-difficulty="random"], .difficulty-option[data-difficulty="smart"], .difficulty-option[data-difficulty="hardest"]').on('click', function(e) {
  console.log('Direct click handler - Difficulty button clicked:', $(this).data('difficulty'));
  e.preventDefault();
  e.stopPropagation();

  // Update visual selection
  $('.difficulty-option').removeClass('selected');
  $(this).addClass('selected');

  // Update bot difficulty setting
  botDifficulty = $(this).data('difficulty');

  // Close the modal and update game mode
  leaveOngoingMatch('random');
  $('body').removeClass('modal-open');
  $('.main-menu-modal, .mode-modal').removeClass('active');
  gameMode = 'random';
  $('.main-menu-modal [data-mode]').removeClass('selected');
  $('.main-menu-modal [data-mode="random"]').addClass('selected');

  // Update body classes
  $('body')
    .removeClass('mode-regular mode-multiplayer')
    .addClass('mode-random');

  // Update URL with mode and difficulty
  var newUrl = window.location.pathname + '?mode=random&difficulty=' + botDifficulty;
  window.history.replaceState({}, document.title, newUrl);

  // Start the game using the standard animation
  startAnim();
});

// A submenu only shows its choices. The match in progress stays as it is until a level,
// a difficulty, or a multiplayer start type is actually chosen.
function leaveOngoingMatch(nextMode) {
  if (gameMode === 'realTimeResource' && nextMode !== 'realTimeResource') {
    try { rtrMode.stopRealTimeResourceGame(); } catch (e) {}
  }
  if (!bgHosting && isMultiplayer && nextMode !== 'multiplayer') {
    if (conn) {
      try { conn.send({ type: 'modeSwitch' }); } catch (e) {}
    }
    setTimeout(function () {
      cleanup();
      clearSessionInfo();
      $('.connecting-overlay, .waiting-overlay').remove();
    }, 100);
    multiplayerStartType = 'blank';
    isHost = false;
  }
  if (nextMode !== 'multiplayer') {
    $('.turn-indicator').remove();
    isMultiplayer = false;
  }
}

// --- REFACTORED MODE MODAL HANDLERS --- 

// Handler specifically for Mode Selection Buttons (Regular, Random, Multiplayer, RealTimeResource)
$('.main-menu-modal .menu-view').on('click', 'div[data-mode]', function(e) {
  const newMode = $(this).data('mode');
  console.log("Mode button clicked (div[data-mode]):", newMode);

  if (newMode === 'multiplayer') {
    e.preventDefault();
    e.stopPropagation();
    showMenuView('mode-multiplayer');
    return false;
  } else if (newMode === 'regular') {
    showMenuView('mode-regular');
    updateLevelList();
    return;
  } else if (newMode === 'random') {
    showMenuView('mode-random');
    return;
  } else if (newMode === 'realTimeResource') {
    // Blitz: show its options first; "Play Blitz" starts the match.
    // The match in progress keeps running until then.
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $(this).addClass('selected');
    showMenuView('mode-blitz');
    renderBlitzOptions();
    return;
  }
});

// --- Blitz options -----------------------------------------------------------
function renderBlitzOptions() {
  const opts = rtrMode.getBlitzOptions();
  $('.blitz-options .blitz-opt').each(function () {
    const key = $(this).data('key');
    const value = String($(this).data('value'));
    $(this).toggleClass('selected', String(opts[key]) === value);
  });
  $('.blitz-options .blitz-group--fill').toggle(opts.board === 'prefilled');
  $('.blitz-options .blitz-group').each(function () {
    const sel = $(this).find('.blitz-opt.selected');
    $(this).find('.blitz-note').text(sel.data('note') || '');
  });
}

$('.main-menu-modal .menu-view-mode-blitz').on('click', '.blitz-opt', function (e) {
  e.preventDefault();
  e.stopPropagation();
  rtrMode.setBlitzOption($(this).data('key'), String($(this).data('value')));
  renderBlitzOptions();
});

$('.main-menu-modal .menu-view-mode-blitz').on('click', '.btn-play-blitz', function (e) {
  e.preventDefault();
  e.stopPropagation();
  leaveOngoingMatch('realTimeResource');
  gameMode = 'realTimeResource';
  $('body')
    .removeClass('mode-regular mode-random mode-multiplayer modal-open')
    .addClass('mode-realTimeResource');
  $('.main-menu-modal [data-mode]').removeClass('selected');
  $('.main-menu-modal [data-mode="realTimeResource"]').addClass('selected');
  $('.main-menu-modal, .mode-modal').removeClass('active');
  var newUrl = window.location.pathname + '?mode=realTimeResource';
  window.history.replaceState({}, document.title, newUrl);
  rtrMode.stopRealTimeResourceGame();
  startAnim(); // This will trigger rtrMode.startRealTimeResourceGame()
});

// Handler specifically for Level Selection Buttons
$('.main-menu-modal .menu-view').on('click', '.btn-level', function(e) {
  console.log("Level button clicked:", $(this).data('level'));
  leaveOngoingMatch('regular');
  gameMode = 'regular';
  $('.main-menu-modal [data-mode]').removeClass('selected');
  $('.main-menu-modal [data-mode="regular"]').addClass('selected');
  level = $(this).data('level');
  $('.level-value').html(level);
  
  var newUrl = window.location.pathname + '?mode=regular&level=' + level;
  window.history.replaceState({}, document.title, newUrl);
  
  $('.btn-level').removeClass('selected');
  $(this).addClass('selected');

  // Set correct body class for regular mode
  $('body').removeClass('mode-random mode-multiplayer modal-open').addClass('mode-regular');
  $('.main-menu-modal, .mode-modal').removeClass('active');
  
  startAnim();
});

// --- END REFACTORED MODE MODAL HANDLERS ---

// Register Service Worker for PWA
if ('serviceWorker' in navigator && !window.DOT_DISCORD) { // no offline cache inside Discord's proxy
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then(registration => {
        console.log('Service Worker registered: ', registration);
      })
      .catch(registrationError => {
        console.log('Service Worker registration failed: ', registrationError);
      });
  });
}

// << ADD NEW TUTORIAL EVENT LISTENERS VIA MODULE >>
$(document).ready(function() {
  // <<< REMOVE THIS INITIALIZATION BLOCK >>>
  /*
  tutorial.initialize({
      checkUrlParametersFunc: checkUrlParameters,
      startAnimFunc: startAnim,
      clearPlayfieldFunc: clearPlayfield,
      setDotsFunc: setDots,
      buildMapFromStringFunc: buildMapFromString,
      updatePlayerScoresUIFunc: updatePlayerScoresUI,
      updatePlayerIndicatorsFunc: updatePlayerIndicators,
      getStageNumberFunc: getStageNumber,
      dotsRef: dots, 
      currentPlayerRef: currentPlayer, 
      playerArrayRef: playerArray,
      delayedCallRef: delayedCall, 
      gameModeRef: gameMode, 
      levelRef: level 
  });
  */

  // Keep existing ready handlers...
  var urlParams = new URLSearchParams(window.location.search);
  var mode = urlParams.get('mode');
  var map = urlParams.get('map');
  
  if (mode === 'random' && map) {
    // ... (existing random map load) ...
  } else if (!initialUrlCheckComplete) { // Only call startAnim if not loading map/multiplayer via checkUrlParameters
    // Avoid calling startAnim if checkStartTutorial will handle it or start tutorial
    // startAnim(); // <<< Temporarily disable initial startAnim here
  }

  // Add handlers for tutorial buttons to call module functions
  $('.welcome-tutorial-modal .btn-start-tutorial').on('click', tutorial.handleWelcomeStartClick);
  // Note: Skip/Close logic for welcome modal might be handled internally by startTutorialFlow/checkStartTutorial
  // or might need explicit handlers here if startTutorialFlow doesn't cover it.
  $('.welcome-tutorial-modal .btn-skip-tutorial').on('click', function() {
      // Basic skip logic (similar to original, but calls module end)
      localStorage.setItem('hasPlayedBefore', 'true');
      tutorial.endTutorial(); // Module function to clean up tutorial state/UI
      transitionToLevel1AfterTutorial();
  });
   $('.welcome-tutorial-modal .backdrop, .welcome-tutorial-modal .modal-close').on('click', function() {
       localStorage.setItem('hasPlayedBefore', 'true');
       // Decide what happens on close - maybe just close modal, don't start game?
       $('.welcome-tutorial-modal').removeClass('active');
       $('body').removeClass('modal-open no-backdrop');
  });

  $('#btn-quit-tutorial').on('click', function() {
    console.log("Quit tutorial button clicked.");
    try {
      tutorial.quitTutorial(); // This calls tutorial.endTutorial() internally
    } catch (e) {
      console.warn('Quit tutorial failed, closing it anyway', e);
      try { tutorial.endTutorial(); } catch (e2) { /* already closed */ }
    }
    transitionToLevel1AfterTutorial();
  });
  $('#btn-start-level-1').on('click', function() {
    console.log("#btn-start-level-1 clicked. Attempting to end tutorial and transition to Level 1.");
    tutorial.endTutorial(); // Module function to clean up tutorial state/UI
    transitionToLevel1AfterTutorial();
  });

});

// ========================================
// Helper function to transition to Level 1
// ========================================
function transitionToLevel1AfterTutorial() {
    level = 1;
    gameMode = 'regular';
    // Keep Discord's Activity params (frame_id, instance_id, …) in the URL when switching to Level 1
    var params = new URLSearchParams(window.location.search);
    params.set('mode', 'regular');
    params.set('level', '1');
    try { window.history.replaceState({}, document.title, window.location.pathname + '?' + params.toString()); } catch (e) { /* not allowed here */ }
    $('body').removeClass('mode-random mode-multiplayer').addClass('mode-regular');
    $('.level-value').html(level);
    $('.main-menu-modal [data-mode]').removeClass('selected');
    $('.main-menu-modal [data-mode="regular"]').addClass('selected');
    startAnim();
    console.log("Transitioned to Level 1 after tutorial action.");
}

// ========================================
// INITIALIZE TUTORIAL MODULE (at end of script)
// ========================================
try {
    tutorial.initialize({
        checkUrlParametersFunc: checkUrlParameters,
        startAnimFunc: startAnim,
        clearPlayfieldFunc: clearPlayfield,
        setDotsFunc: setDots,
        buildMapFromStringFunc: buildMapFromString,
        updatePlayerScoresUIFunc: updatePlayerScoresUI,
        updatePlayerIndicatorsFunc: updatePlayerIndicators,
        getStageNumberFunc: getStageNumber, 
        incrementDotStageFunc: incrementDotStage, 
        animateNextDotFunc: animateNextDot, // Added this reference
        dotsRef: dots, 
        currentPlayerRef: { get value() { return currentPlayer; }, set value(v) { currentPlayer = v; } },
        playerArrayRef: playerArray, 
        delayedCallRef: { get value() { return delayedCall; }, set value(v) { delayedCall = v; } }, 
        gameModeRef: { get value() { return gameMode; }, set value(v) { gameMode = v; } },
        levelRef: { get value() { return level; }, set value(v) { level = v; } },
        botDifficultyRef: { get value() { return botDifficulty; }, set value(v) { botDifficulty = v; } },
        cleanupFunc: cleanup,
        resetMultiplayerStateFunc: resetMultiplayerState
    });

    // Initialize Real-Time Resource Mode Module
    rtrMode.initialize({
        incrementDotStageFunc: incrementDotStage,
        updatePlayerScoresUIFunc: updatePlayerScoresUI, // The rtrMode will use this to update resource display
        getStageNumberFunc: getStageNumber,
        dotsRef: dots, // Pass a function to get current dots, as it can change
        playerArrayRef: playerArray,
        // botGetMove: getBotMove, // For future adaptation of the smart bot
        isEvenFunc: isEven,
        checkDotminationFunc: checkDotmination,
        showTimerFunc: showTimer,
        resetTimerFunc: resetTimer,
        startTimerFunc: startTimer,
        stopTimerFunc: stopTimer,
        animateNextDotFunc: animateNextDot,
        setDotsFunc: setDots,
        buildMapFromStringFunc: buildMapFromString,
        burstTogetherFunc: burstTogether,
        rebuildDotNeighborsFunc: buildDotNeighbors,
        resetChainSoundFunc: function () { chainReactionCounter = 0; }, // each move's sound starts at the base pitch
        getDotNeighborsFunc: function () {
          if (dotNeighbors.length !== dots.length) buildDotNeighbors();
          return dotNeighbors;
        }
    });

    // Ensure a game state is loaded BEFORE checking for the tutorial, 
    // unless a specific URL parameter-driven game load has already occurred.
    const urlParamsFinal = new URLSearchParams(window.location.search);
    const modeFromUrlFinal = urlParamsFinal.get('mode');
    const mapFromUrlFinal = urlParamsFinal.get('map');

    let gameAlreadyLoadedOrSpecificMode = 
        (modeFromUrlFinal === 'random' && mapFromUrlFinal) || // Random map from URL has its own setup
        (modeFromUrlFinal === 'multiplayer') || // Multiplayer from URL calls startAnim in checkUrlParameters
        (modeFromUrlFinal === 'realTimeResource') || // <-- Added this line!
        ($('.field .dot').length > 0 && hasPlayedBefore && modeFromUrlFinal !== null); // Game possibly loaded by signinAnim for returning player with specific mode

    if (!gameAlreadyLoadedOrSpecificMode && !window.isTutorialMode) {
        // If no specific game was loaded by URL, and not already in tutorial mode (e.g. from signinAnim error path),
        // and not a returning player whose game might have been started by signinAnim onComplete.
        // This primarily targets the case of a NEW USER (hasPlayedBefore=false) with NO URL parameters.
        console.log("End of script: No specific game loaded by URL and not a returning player with game started. Ensuring default game state via startAnim() before tutorial check.");
        if (gameMode !== 'regular' && gameMode !== 'random') { // If gameMode is something like 'multiplayer' but didn't fully init from URL
            gameMode = 'regular'; // Default to regular
        }
        if (gameMode === 'regular') {
            level = 1; // Ensure level 1 for default regular mode start
        }
        // Ensure body class is set correctly before startAnim if it wasn't by checkUrlParameters
        if (!$('body').hasClass('mode-' + gameMode)) {
            $('body').removeClass('mode-random mode-regular mode-multiplayer').addClass('mode-' + gameMode);
        }
        startAnim(); 
    }

    tutorial.checkStartTutorial(); // Now, check if tutorial should overla

} catch (e) {
    console.error("Error initializing or starting tutorial module:", e);
    // Handle error appropriately, maybe show a message to the user
}

// ========================================
// Live activity + World Rankings (optional extras via lib/vivido-hub.js).
// If the service is unreachable or paused, these simply stay hidden.
// ========================================
var Hub = window.VividoHub || null;

// Only what's really happening: picking Multiplayer in the menu is not "waiting" yet
function hubState() {
  if (isMultiplayer && (hasConnected || reconnectingAfterDrop)) return 'playing';
  if ((isMultiplayer || bgHosting) && isHost && hostSignal && !hasConnected) {
    // Hosting and signed in (also while playing solo meanwhile): others can join,
    // unless Discord "only people in this call" is on
    const t = bgHosting ? bgStartType : multiplayerStartType;
    const isPublic = !(window.DOT_DISCORD && dcFriendsOnly());
    const known = t === 'blank' || t === 'half-filled';
    return isPublic && known ? 'waiting:' + t : 'searching';
  }
  return 'solo';
}

const START_TYPE_LABEL = { 'blank': 'Blank Start', 'half-filled': 'Half-Filled Start' };

// Join the waiting player: the same steps as Game Modes → Multiplayer → start type
function joinWaitingMatch(type) {
  openMainMenu('main');
  $('.main-menu-modal [data-mode="multiplayer"]').first().trigger('click');
  setTimeout(function () {
    $('.start-type-option[data-start-type="' + type + '"]').first().trigger('click');
  }, 150);
}

function submitWorldTime(lvl, ms) {
  if (!Hub || !(ms > 0)) return;
  Hub.submitScore(lvl, ms).then(function (r) {
    if (!r || !r.rank) return;
    loadWorldLevels(true);   // a new world best shows right away in the Time panel / rankings
    var $card = $('.end.overlay > .card').last();
    if (!$card.length) return;
    $card.find('.world-rank').remove();
    $('<p class="world-rank"></p>')
      .text('World rank #' + r.rank + ' of ' + r.total + ' on level ' + lvl)
      .insertAfter($card.find('.level-goals').first());
  });
}

var rankTab = 'level';      // 'level' (list of levels / one level) or 'all' (most levels)
var rankLevel = 0;          // 0 = the list of levels, N = level N's top 10

// World best per level (only levels somebody has finished), cached 2 min; also used by the Time panel
var worldLevels = null, worldLevelsAt = 0, worldLevelsReq = null;
function loadWorldLevels(force) {
  if (!Hub || !Hub.levels) return Promise.resolve(null);
  if (!force && worldLevels && Date.now() - worldLevelsAt < 120000) return Promise.resolve(worldLevels);
  if (worldLevelsReq) return worldLevelsReq;
  worldLevelsReq = Hub.levels().then(function (j) {
    worldLevelsReq = null;
    if (j && j.levels) { worldLevels = j.levels; worldLevelsAt = Date.now(); }
    return j && j.levels ? worldLevels : null;
  });
  return worldLevelsReq;
}

// A level you can play now: every level up to your furthest unlocked one (as in the level list)
function levelUnlocked(n) {
  return n === 1 || !!(levelsArray && levelsArray['level' + n] !== undefined);
}

function playLevelFromRankings(n) {
  if (isMultiplayer || !levelUnlocked(n)) return;
  $('.rankings-modal').removeClass('active');
  gameMode = 'regular';
  level = n;
  $('.level-value').html(level);
  window.history.replaceState({}, document.title, window.location.pathname + '?mode=regular&level=' + level);
  $('body').removeClass('mode-random mode-multiplayer modal-open').addClass('mode-regular');
  startAnim();
}

function playButton(n) {
  if (isMultiplayer) return $('<span class="rank-lv-play"></span>');
  if (!levelUnlocked(n)) return $('<span class="rank-lv-play rank-locked"><i class="fas fa-lock"></i></span>');
  return $('<button type="button" class="rank-lv-play" aria-label="Play level ' + n + '"><i class="fas fa-play"></i></button>')
    .on('click', function (e) { e.stopPropagation(); playLevelFromRankings(n); });
}

function renderRankList(rows, mine, fmtRow) {
  var $list = $('.rankings-modal .rank-list').empty();
  rows.forEach(function (r, i) {
    $('<li></li>').toggleClass('me', !!r.me)
      .append($('<span class="rank-pos"></span>').text('#' + (i + 1)))
      .append($('<span class="rank-name"></span>').text(r.nick || 'Player'))
      .append($('<span class="rank-val"></span>').text(fmtRow(r)))
      .appendTo($list);
  });
  if (mine && !rows.some(function (r) { return r.me; })) {
    $('<li class="me gap"></li>')
      .append($('<span class="rank-pos"></span>').text('#' + mine.rank))
      .append($('<span class="rank-name"></span>').text('You'))
      .append($('<span class="rank-val"></span>').text(fmtRow(mine)))
      .appendTo($list);
  }
}

function renderLevelsList(levels) {
  var $ul = $('.rankings-modal .rank-levels').empty();
  levels.forEach(function (r) {
    var $li = $('<li class="rank-lv"></li>').toggleClass('selected', gameMode === 'regular' && r.level === level)
      .append($('<span class="rank-lv-num"></span>').text(r.level))
      .append($('<span class="rank-lv-best"></span>')
        .append($('<b></b>').text(Hub.fmtMs(r.best)))
        .append($('<small></small>').text(r.meBest ? 'you' : (r.nick || 'Player'))))
      .append($('<span class="rank-lv-you"></span>').toggleClass('me', r.mine != null)
        .text(r.mine != null ? Hub.fmtMs(r.mine) + ' #' + r.rank : '–'))
      .append(playButton(r.level))
      .on('click', function () { rankLevel = r.level; loadRankings(); });
    $ul.append($li);
  });
}

function loadRankings() {
  var $m = $('.rankings-modal');
  var $status = $m.find('.rank-status').text('Loading…');
  var list = rankTab === 'level' && !rankLevel;
  $m.find('.rank-list, .rank-levels').empty();
  $m.find('.rank-levels-head').prop('hidden', true);
  $m.find('.rank-level-head').prop('hidden', !(rankTab === 'level' && rankLevel));
  $m.find('.rank-level-label').text('Level ' + rankLevel);
  $m.find('.rank-play').replaceWith(rankLevel && !isMultiplayer && levelUnlocked(rankLevel)
    ? $('<button type="button" class="rank-play">Play <i class="fas fa-arrow-right"></i></button>')
        .on('click', function () { playLevelFromRankings(rankLevel); })
    : $('<span class="rank-play"></span>').text(rankLevel && !isMultiplayer ? 'Locked' : ''));
  if (!Hub) { $status.text("World rankings aren't available right now."); return; }
  var req = list ? loadWorldLevels(true) : rankTab === 'level' ? Hub.top(rankLevel) : Hub.overall();
  req.then(function (j) {
    if (!j) {
      $status.text(Hub.paused
        ? 'World rankings are resting until tomorrow (free daily limit reached).'
        : "World rankings aren't available right now. Try again later.");
      return;
    }
    if (list) {
      renderLevelsList(j);
      $m.find('.rank-levels-head').prop('hidden', !j.length);
      $status.text(j.length ? 'Tap a level for its top 10.' : 'No times yet. Win a level to be the first!');
    } else if (rankTab === 'level') {
      renderRankList(j.top || [], j.me, function (r) { return Hub.fmtMs(r.ms); });
      $status.text(j.total ? (j.total + (j.total === 1 ? ' player has' : ' players have') + ' finished this level')
        : 'No times yet for this level. Be the first!');
    } else {
      renderRankList(j.top || [], j.me, function (r) { return r.levels + (r.levels === 1 ? ' level' : ' levels'); });
      $status.text(j.players ? (j.players + ' players in the rankings') : 'No one in the rankings yet. Win a level to get in!');
    }
  });
}

function openRankings() {
  $('.modal').removeClass('active');
  rankLevel = 0;
  $('#rank-nick-input').val(Hub ? Hub.getNick() : '');
  $('.rankings-modal').addClass('active');
  $('body').addClass('modal-open');
  loadRankings();
}

$('.rankings-modal .rank-tab').on('click', function () {
  rankTab = $(this).data('tab');
  rankLevel = 0;
  $('.rankings-modal .rank-tab').removeClass('active');
  $(this).addClass('active');
  loadRankings();
});
$('.rankings-modal .rank-back').on('click', function () { rankLevel = 0; loadRankings(); });
$('.rankings-modal .rank-nick-save').on('click', function () {
  if (!Hub) return;
  var n = String($('#rank-nick-input').val() || '').trim();
  if (n.length < 2) { $('.rankings-modal .rank-status').text('Use at least 2 characters.'); return; }
  Hub.setNick(n).then(function (r) {
    $('.rankings-modal .rank-status').text(r ? 'Saved. Your name shows in the rankings.' : 'Saved on this device; it will be sent with your next time.');
    if (r) loadRankings();
  });
});
$('.rankings-modal .backdrop').on('click', function () {
  $('.rankings-modal').removeClass('active');
  $('body').removeClass('modal-open');
});

if (Hub) {
  Hub.init('dotmination');
  setInterval(function () { Hub.setState(hubState()); }, 2000);
  Hub.onChange(function (c) {
    var text = c ? Hub.liveText(c) : '';
    $('.hub-live').text(text).prop('hidden', !text);
    // Someone is hosting a match you can join right now (and you're not in one yourself)
    var open = c ? Hub.joinable(c) : {};
    var free = false;
    try { free = hubState() === 'solo' && !(window.DOT_DISCORD && dcFriendsOnly()); } catch (e) { /* state not ready yet */ }
    var types = Object.keys(open).sort(function (a, b) { return open[b] - open[a]; });
    var best = free ? types[0] : null;
    if (best) {
      var n = open[best];
      $('.hub-invite-text').text((n === 1 ? 'A player is' : n + ' players are') + ' waiting for a ' +
        (START_TYPE_LABEL[best] || best) + ' match.');
      $('.hub-join-btn').data('start-type', best);
    }
    $('.hub-invite').prop('hidden', !best);
    // Start Type cards: show where someone is waiting
    $('.start-type-option').each(function () {
      var t = $(this).data('start-type');
      var $b = $(this).find('.waiting-badge');
      if (!$b.length) $b = $('<span class="waiting-badge" hidden></span>').appendTo(this);
      $b.text(open[t] ? (open[t] === 1 ? '1 player waiting' : open[t] + ' players waiting') : '').prop('hidden', !open[t]);
    });
  });
  // Bound on the button itself: the menu stops clicks from bubbling up to document
  $('.hub-join-btn').on('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    var t = $(this).data('start-type');
    if (t) joinWaitingMatch(t);
  });
  // Opening the menu or Game Modes: get fresh numbers so the invite is current
  $('#main-menu-btn, .main-menu-modal .btn-main-menu[data-action="mode"]').on('click', function () { Hub.refresh(); });
}
