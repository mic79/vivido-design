// Dotmination - Blitz mode (called Real-Time before v51; the code and the URL still say realTimeResource)
//
// Two styles. The default is "beat" (see the Beat section below): the game
// runs on a steady clock, both sides pick one cell per beat, and the moves
// land together when the bar runs out, so there is nothing to race for.
// The older "energy" style is still here: add &rtStyle=energy to the URL.
//
// Energy style. Speed alone should not win. The rules:
//  1. Every tap costs energy. Fuller cells cost more (1/1/1/2/2/3).
//  2. A full cell you set off glows for a moment, then bursts. If the other
//     side answers by setting off a full cell next to it (a counter), that
//     cell glows too and both burst at the same moment. Neither side wins
//     the exchange by tapping faster.
//  3. Whoever has fewer cells refills energy faster (catch-up).
//  4. A burst that takes 2+ enemy cells pays energy back.
// The numbers came out of a few thousand simulated matches: with these,
// the lead changes hands about 6 times a game, the losing side comes back
// in most games, and tapping fast does not beat tapping well.
//
// All the numbers live in CONFIG below. Most can also be tried without a
// code change by adding them to the URL, for example:
//   ?mode=realTimeResource&rtCap=5&rtRegen=1000&rtFuse=1500

// --- Configuration ----------------------------------------------------------
const CONFIG = {
    STYLE: 'beat',               // 'beat' or 'energy' (&rtStyle=energy)
    BEAT_MS: 3000,               // time to pick a cell each beat (&rtBeat=)
    BEAT_QUICK_MS: 600,          // once you have picked, the beat ends this soon (0 = always wait the full beat)
    BEAT_REVEAL_MS: 700,         // both picks are shown this long before they land
    BEAT_GAP_MS: 250,            // pause between the first and the second move
    BEAT_NEXT_MS: 0,             // pause after a beat before the next one starts
    ENERGY_CAP: 5,               // most energy a player can hold
    START_ENERGY: 4,             // energy at the start of a match
    REGEN_MS: 1000,              // time to regain 1 energy
    CATCHUP: 0.75,               // behind by share d of the cells -> refill (1 + CATCHUP * d) times faster
    COUNTER_ENABLED: true,       // a full cell set off next to an enemy glow syncs with it
    COUNTER_GLOW_MS: 400,        // a counter glows at least this long
    SYNC_MS: 500,                // glows next to each other that end this close together burst together
    // Cost of one move by the dots already in the cell (index = dots, 0..5).
    // A click on a 5-dot cell sets it off.
    CELL_COST_BY_DOTS: [1, 1, 1, 2, 2, 3],
    FAR_COST_MULTIPLIER: 1,      // empty cell that touches none of your cells (1 = no extra)
    FUSE_MS: 1200,               // how long a set-off cell burns before it bursts
    DEFUSE_ENABLED: false,       // off for now; turn on with &rtDefuse=1
    DEFUSE_COST: 3,              // tap an enemy cell while it burns
    DEFUSE_DOTS_REMOVED: 1,      // dots the defused cell loses (it stays theirs)
    REFUND_MIN_CAPTURE: 2,       // a burst must take at least this many enemy cells...
    REFUND_PER_EXTRA_CELL: 1,    // ...and pays back this much per cell beyond the first
    // Bot: it follows the same energy, cost, fuse and defuse rules.
    BOT_THINK_MS: 300,           // how often the bot looks at the board
    BOT_REACTION_MS: 500,        // a glow must burn this long before the bot answers it
    BOT_AIM_MS: 300,             // bot shows its dashed target ring this long before it taps
    BOT_PATIENCE: 1.5,           // a move must be at least this good unless energy is full
    HINT_MS: 9000                // how long the rules hint shows at the start
};

(function applyUrlOverrides() {
    try {
        const p = new URLSearchParams(window.location.search);
        const num = (key) => {
            const v = parseFloat(p.get(key));
            return Number.isFinite(v) && v >= 0 ? v : null;
        };
        const map = {
            rtCap: 'ENERGY_CAP', rtStart: 'START_ENERGY', rtRegen: 'REGEN_MS',
            rtFar: 'FAR_COST_MULTIPLIER', rtFuse: 'FUSE_MS', rtDefuseCost: 'DEFUSE_COST',
            rtBotThink: 'BOT_THINK_MS', rtCounterGlow: 'COUNTER_GLOW_MS', rtSync: 'SYNC_MS', rtBotAim: 'BOT_AIM_MS', rtBotReact: 'BOT_REACTION_MS', rtCatchup: 'CATCHUP',
            rtBotPatience: 'BOT_PATIENCE', rtBeat: 'BEAT_MS', rtQuick: 'BEAT_QUICK_MS', rtReveal: 'BEAT_REVEAL_MS'
        };
        if (p.get('rtStyle') === 'energy' || p.get('rtStyle') === 'beat') CONFIG.STYLE = p.get('rtStyle');
        Object.keys(map).forEach((key) => {
            const v = num(key);
            if (v !== null) CONFIG[map[key]] = v;
        });
        if (p.get('rtCounter') !== null) CONFIG.COUNTER_ENABLED = p.get('rtCounter') === '1';
        if (p.get('rtDefuse') !== null) CONFIG.DEFUSE_ENABLED = p.get('rtDefuse') === '1';
        const costs = p.get('rtCosts'); // e.g. rtCosts=1,2,3,4,4,4
        if (costs) {
            const list = costs.split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 0);
            if (list.length === 6) CONFIG.CELL_COST_BY_DOTS = list;
        }
    } catch (e) { /* keep the defaults */ }
})();

// --- Blitz options (beat style) -------------------------------------------------
// Picked in the menu (Blitz) and remembered; the URL can override them:
//   &rtOpening=classic|random|placement  &rtBoard=open|blocked|prefilled
//   &rtPie=1  &rtHandicap=-1|0|1|2  &rtFill=10|15|25|40|60 (percent pre-filled)
const OPTION_VALUES = {
    opening: ['classic', 'random', 'placement'],
    board: ['open', 'blocked', 'prefilled'],
    pie: [false, true],
    handicap: [-1, 0, 1, 2],
    fill: [10, 15, 25, 40, 60]
};
const OPTION_DEFAULTS = { opening: 'classic', board: 'open', pie: false, handicap: 0, fill: 15 };
const OPTIONS_KEY = 'dotmination.blitzOptions';
const options = Object.assign({}, OPTION_DEFAULTS);

function cleanOption(key, value) {
    if (key === 'pie') value = value === true || value === 'true' || value === '1' || value === 1;
    if (key === 'handicap' || key === 'fill') value = Number(value);
    return OPTION_VALUES[key].includes(value) ? value : undefined;
}

(function loadOptions() {
    try {
        const saved = JSON.parse(localStorage.getItem(OPTIONS_KEY) || '{}');
        Object.keys(OPTION_DEFAULTS).forEach((k) => {
            const v = cleanOption(k, saved[k]);
            if (v !== undefined) options[k] = v;
        });
    } catch (e) { /* keep the defaults */ }
    try {
        const p = new URLSearchParams(window.location.search);
        const url = { opening: p.get('rtOpening'), board: p.get('rtBoard'), pie: p.get('rtPie'), handicap: p.get('rtHandicap'), fill: p.get('rtFill') };
        Object.keys(url).forEach((k) => {
            if (url[k] === null) return;
            const v = cleanOption(k, url[k]);
            if (v !== undefined) options[k] = v;
        });
    } catch (e) { /* ignore */ }
})();

export function getBlitzOptions() {
    return Object.assign({}, options);
}

export function setBlitzOption(key, value) {
    const v = cleanOption(key, value);
    if (v === undefined) return getBlitzOptions();
    options[key] = v;
    try { localStorage.setItem(OPTIONS_KEY, JSON.stringify(options)); } catch (e) { /* ignore */ }
    return getBlitzOptions();
}

const STAGE_MAX = 5;
const TICK_MS = 100;
const NONE = 0, BOT = 1, HUMAN = 2, BLOCK = 3; // owners on the board model (BOT = player--1); BLOCK = a blocked cell

// --- State --------------------------------------------------------------------
let running = false;
let energy = [0, 0];               // [player--1 (bot), player--2 (you)]
let tickId = null;
let botId = null;
let botBusy = false;
let botAimTimeout = null;
let hintTimeout = null;
let fuses = {};                    // dot index -> { owner: 0|1, start, timeoutId }
let chainInProgress = false;
let pendingAction = null;          // { actor, before: owners[], idx }
let queued = [null, null];         // a tap made during a chain, run when it ends
let regenMult = [1, 1];
let hoverIdx = -1;

// --- References from script.js --------------------------------------------
let mainIncrementDotStage = null;
let mainGetStageNumber = null;
let mainDots = null;
let mainPlayerArray = null;
let mainShowTimer = null;
let mainResetTimer = null;
let mainStartTimer = null;
let mainStopTimer = null;
let mainSetDots = null;
let mainGetDotNeighbors = null;
let mainBurstTogether = null;
let mainRebuildNeighbors = null;
let mainResetChainSound = null;

let $player1ScoreDisplay = null;
let $player2ScoreDisplay = null;

// --- Setup ------------------------------------------------------------------------

export function initialize(refs) {
    mainIncrementDotStage = refs.incrementDotStageFunc;
    mainGetStageNumber = refs.getStageNumberFunc;
    mainDots = refs.dotsRef;
    mainPlayerArray = refs.playerArrayRef;
    mainShowTimer = refs.showTimerFunc;
    mainResetTimer = refs.resetTimerFunc;
    mainStartTimer = refs.startTimerFunc;
    mainStopTimer = refs.stopTimerFunc;
    mainSetDots = refs.setDotsFunc;
    mainGetDotNeighbors = refs.getDotNeighborsFunc;
    mainBurstTogether = refs.burstTogetherFunc;
    mainRebuildNeighbors = refs.rebuildDotNeighborsFunc;
    mainResetChainSound = refs.resetChainSoundFunc;
    $player1ScoreDisplay = $('#player-1-score');
    $player2ScoreDisplay = $('#player-2-score');
}

export function startRealTimeResourceGame() {
    resetModeState();

    if (typeof mainSetDots === 'function') mainSetDots();
    mainDots = $('.dot');
    if (!mainDots.length) return;

    mainDots.removeClass(function (index, className) {
        return (className.match(/(^|\s)(stage--|player--)\S+/g) || []).join(' ');
    }).removeClass('rtr-blocked').attr('data-increment', '0');

    if (CONFIG.STYLE === 'beat') setUpBoard();
    else {
        mainDots.eq(6).addClass('stage--5 ' + mainPlayerArray[0]);
        mainDots.eq(33).addClass('stage--5 ' + mainPlayerArray[1]);
    }

    $('.field').removeClass(mainPlayerArray.join(' ')).addClass(mainPlayerArray[1]);
    if (typeof gsap !== 'undefined') {
        gsap.to('html', 0, { '--color-current': 'var(--color-2)' });
    } else {
        document.documentElement.style.setProperty('--color-current', 'var(--color-2)');
    }

    if (CONFIG.STYLE === 'beat') { startBeatGame(); return; }

    energy = [CONFIG.START_ENERGY, CONFIG.START_ENERGY];
    buildEnergyHud();
    renderEnergy();

    running = true;
    tickId = setInterval(tick, TICK_MS);
    botId = setInterval(runBot, CONFIG.BOT_THINK_MS);
    bindHover();
    showRulesHint();

    if (typeof mainResetTimer === 'function') mainResetTimer();
    if (typeof mainStartTimer === 'function') mainStartTimer();
    if (typeof mainShowTimer === 'function') mainShowTimer();
}

export function stopRealTimeResourceGame() {
    resetModeState();
    if (typeof mainStopTimer === 'function') mainStopTimer();
}

function resetModeState() {
    running = false;
    if (tickId) clearInterval(tickId);
    if (botId) clearInterval(botId);
    if (botAimTimeout) clearTimeout(botAimTimeout);
    if (hintTimeout) clearTimeout(hintTimeout);
    tickId = botId = botAimTimeout = hintTimeout = null;
    botBusy = false;
    Object.keys(fuses).forEach((idx) => clearFuse(Number(idx)));
    fuses = {};
    chainInProgress = false;
    pendingAction = null;
    queued = [null, null];
    regenMult = [1, 1];
    resetBeat();
    if ($('.dot.rtr-blocked').length) {
        $('.dot').removeClass('rtr-blocked');
        if (typeof mainRebuildNeighbors === 'function') mainRebuildNeighbors();
    }
    $('.dot').removeClass('rtr-aim');
    $('.rtr-hint, .rtr-cost, .rtr-float').remove();
    unbindHover();
    $('body').removeClass('rtr-active rtr-beat-style');
}

// --- Board model ---------------------------------------------------------------

function neighborsOf(idx) {
    const list = typeof mainGetDotNeighbors === 'function' ? mainGetDotNeighbors() : null;
    return (list && list[idx]) || [];
}

function readBoard() {
    const owner = [], stage = [];
    mainDots.each(function () {
        const $d = $(this);
        owner.push($d.hasClass('rtr-blocked') ? BLOCK : $d.hasClass(mainPlayerArray[0]) ? BOT : ($d.hasClass(mainPlayerArray[1]) ? HUMAN : NONE));
        stage.push(mainGetStageNumber($d) || 0);
    });
    return { owner, stage };
}

function cloneBoard(b) {
    return { owner: b.owner.slice(), stage: b.stage.slice() };
}

// Same rules as incrementDotStage in script.js: a cell below 5 gains a dot and
// joins the player; a 5-dot cell empties and adds a dot to every neighbour.
function simulateIncrement(b, idx, who) {
    const queue = [idx];
    let steps = 0;
    while (queue.length && steps < 2000) {
        steps++;
        const i = queue.shift();
        if (b.stage[i] < STAGE_MAX) {
            b.stage[i]++;
            b.owner[i] = who;
        } else {
            b.stage[i] = 0;
            b.owner[i] = NONE;
            const n = neighborsOf(i);
            for (let k = 0; k < n.length; k++) queue.push(n[k]);
        }
    }
    return b;
}

// Several 5-dot cells burst at once: all empty first, then the waves spread
// side by side.
function simulateTogether(b, list) { // list of [idx, who]
    list.forEach(([i]) => { b.stage[i] = 0; b.owner[i] = NONE; });
    const rings = list.map(([i, who]) => neighborsOf(i).map((n) => [n, who]));
    const longest = Math.max(...rings.map((r) => r.length));
    const queue = [];
    for (let k = 0; k < longest; k++) rings.forEach((r) => { if (r[k]) queue.push(r[k]); });
    let steps = 0;
    while (queue.length && steps < 2000) {
        steps++;
        const [i, who] = queue.shift();
        if (b.stage[i] < STAGE_MAX) { b.stage[i]++; b.owner[i] = who; }
        else { b.stage[i] = 0; b.owner[i] = NONE; neighborsOf(i).forEach((n) => queue.push([n, who])); }
    }
    return b;
}

function touchesOwn(b, idx, who) {
    const n = neighborsOf(idx);
    for (let k = 0; k < n.length; k++) if (b.owner[n[k]] === who) return true;
    return false;
}

// Cost of a normal move (own or empty cell) for owner `who`.
function moveCost(b, idx, who) {
    const table = CONFIG.CELL_COST_BY_DOTS;
    let cost = table[Math.min(b.stage[idx], table.length - 1)];
    if (b.owner[idx] !== who && !touchesOwn(b, idx, who)) cost *= CONFIG.FAR_COST_MULTIPLIER;
    return cost;
}

const ownerOf = (playerIndex) => (playerIndex === 0 ? BOT : HUMAN);

// --- Player actions ---------------------------------------------------------

export function handleRealTimeDotClick(clickedDot, actingPlayer) {
    const actor = mainPlayerArray.indexOf(actingPlayer);
    if (actor < 0) return false;
    if (CONFIG.STYLE === 'beat') return beatTap(actor, clickedDot);
    return tryAction(actor, clickedDot);
}

function tryAction(actor, $dot) {
    if (!running) return false;
    if (chainInProgress) { queued[actor] = $dot; return false; }
    const idx = mainDots.index($dot);
    if (idx < 0) return false;
    const me = ownerOf(actor);
    const b = readBoard();

    // A burning cell: the owner waits, the other side can defuse it.
    if (fuses[idx] && fuses[idx].owner === actor) return false;
    if (fuses[idx] && CONFIG.DEFUSE_ENABLED) {
        if (energy[actor] < CONFIG.DEFUSE_COST) { notAffordable(actor, idx, CONFIG.DEFUSE_COST); return false; }
        spend(actor, CONFIG.DEFUSE_COST);
        clearFuse(idx);
        const newStage = Math.max(1, b.stage[idx] - CONFIG.DEFUSE_DOTS_REMOVED);
        $dot.removeClass('stage--1 stage--2 stage--3 stage--4 stage--5').addClass('stage--' + newStage);
        floatText(idx, 'Defused −' + CONFIG.DEFUSE_COST, actor, 'rtr-float--defuse');
        return true;
    }

    if (b.owner[idx] !== me && b.owner[idx] !== NONE) {
        if (actor === 1) floatText(idx, '✕', actor, 'rtr-float--bad');
        return false;
    }

    const cost = moveCost(b, idx, me);
    if (energy[actor] < cost) { notAffordable(actor, idx, cost); return false; }
    spend(actor, cost);
    floatText(idx, '−' + cost, actor, 'rtr-float--cost');

    if (b.stage[idx] >= STAGE_MAX) {
        const enemyGlows = counterTargets(idx, actor);
        if (CONFIG.FUSE_MS <= 0) {
            applyIncrement(idx, actor);
        } else if (enemyGlows.length) {
            // Glow too, and end together with the enemy glow.
            const fireAt = Math.max(Math.min(...enemyGlows.map((n) => fuses[n].fireAt)), Date.now() + CONFIG.COUNTER_GLOW_MS);
            floatText(idx, 'Counter!', actor, 'rtr-float--counter');
            lightFuse(idx, actor, fireAt);
        } else {
            lightFuse(idx, actor);
        }
    } else {
        applyIncrement(idx, actor);
    }
    return true;
}

// Enemy glows next to this cell: setting it off now is a counter.
function counterTargets(idx, actor) {
    if (!CONFIG.COUNTER_ENABLED) return [];
    return neighborsOf(idx).filter((n) => fuses[n] && fuses[n].owner !== actor);
}

function applyIncrement(idx, actor) {
    // Clicks in this mode skip script.js's own reset, so without this the
    // pop sound kept rising in pitch for the whole match.
    if (typeof mainResetChainSound === 'function') mainResetChainSound();
    const $dot = mainDots.eq(idx);
    chainInProgress = true;
    pendingAction = { bursts: [{ actor, idx }], before: readBoard().owner };
    $dot.closest('.field').addClass('animating');
    $dot.attr('data-increment', (parseInt($dot.attr('data-increment'), 10) || 0) + 1).addClass('increment');
    mainIncrementDotStage($dot, mainPlayerArray[actor]);
}

// Called by animateNextDot in script.js when a move and its chain are done.
export function clearActiveChainPlayerLock() {
    chainInProgress = false;
    const action = pendingAction;
    pendingAction = null;
    if (!running) return;
    if (CONFIG.STYLE === 'beat') { beatAfterChain(action); return; }
    if (action) {
        const after = readBoard().owner;
        action.bursts.forEach(({ actor, idx }) => {
            const me = ownerOf(actor);
            let captured = 0;
            for (let i = 0; i < after.length; i++) {
                if (after[i] === me && action.before[i] !== me && action.before[i] !== NONE) captured++;
            }
            if (captured >= CONFIG.REFUND_MIN_CAPTURE) {
                const refund = (captured - 1) * CONFIG.REFUND_PER_EXTRA_CELL;
                energy[actor] = Math.min(CONFIG.ENERGY_CAP, energy[actor] + refund);
                renderEnergy();
                floatText(idx, (actor === 0 ? 'Bot took ' : 'Took ') + captured + '  +' + refund + '⚡', actor, 'rtr-float--refund');
            } else if (captured === 1) {
                floatText(idx, (actor === 0 ? 'Bot took 1' : 'Took 1'), actor, 'rtr-float--refund');
            }
        });
    }
    // A burning cell that a chain changed no longer bursts.
    Object.keys(fuses).forEach((key) => {
        const idx = Number(key);
        const $d = mainDots.eq(idx);
        if (!$d.hasClass(mainPlayerArray[fuses[idx].owner]) || mainGetStageNumber($d) !== STAGE_MAX) clearFuse(idx);
    });
    // Taps made while the chain ran.
    const waiting = queued;
    queued = [null, null];
    [1, 0].forEach((a) => { if (waiting[a] && running && !chainInProgress) tryAction(a, waiting[a]); });
}

// --- Fuse ----------------------------------------------------------------------

function lightFuse(idx, actor, fireAt) {
    const $dot = mainDots.eq(idx);
    const now = Date.now();
    const at = fireAt || now + CONFIG.FUSE_MS;
    const fuse = { owner: actor, start: now, fireAt: at, timeoutId: null };
    fuses[idx] = fuse;
    $dot.addClass('rtr-fused rtr-fused--' + (actor + 1)).css('--rtr-fuse-ms', Math.max(50, at - now) + 'ms');
    $dot.find('.rtr-fuse').remove();
    $dot.append('<div class="rtr-fuse" aria-hidden="true"><i></i></div>');
    fuse.timeoutId = setTimeout(() => burst(idx, fuse), Math.max(0, at - now));
}

function burst(idx, fuse) {
    if (!running || fuses[idx] !== fuse) return;
    if (chainInProgress) { fuse.timeoutId = setTimeout(() => burst(idx, fuse), 30); return; }
    // Glows next to this one (either side) that end within SYNC_MS go off with it.
    const now = Date.now();
    const group = [idx];
    for (let g = 0; g < group.length; g++) {
        neighborsOf(group[g]).forEach((n) => {
            if (!fuses[n] || group.includes(n) || fuses[n].fireAt - now > CONFIG.SYNC_MS) return;
            group.push(n);
        });
    }
    const ready = group.map((i) => ({ idx: i, actor: fuses[i].owner })).filter(({ idx: i, actor }) => {
        const $d = mainDots.eq(i);
        return $d.hasClass(mainPlayerArray[actor]) && mainGetStageNumber($d) === STAGE_MAX;
    });
    group.forEach((i) => clearFuse(i));
    if (ready.length === 1) applyIncrement(ready[0].idx, ready[0].actor);
    else if (ready.length > 1) applyTogether(ready);
}

// Several full cells burst at the same moment; their waves spread side by side.
function applyTogether(list) {
    if (typeof mainResetChainSound === 'function') mainResetChainSound();
    chainInProgress = true;
    pendingAction = { bursts: list, before: readBoard().owner };
    if (list.some((x) => x.actor !== list[0].actor)) list.forEach(({ idx, actor }) => floatText(idx, 'Together!', actor, 'rtr-float--counter'));
    mainBurstTogether(list.map(({ idx, actor }) => ({ dot: mainDots.eq(idx), player: mainPlayerArray[actor] })));
}

function clearFuse(idx) {
    const fuse = fuses[idx];
    if (fuse && fuse.timeoutId) clearTimeout(fuse.timeoutId);
    delete fuses[idx];
    const $dot = (mainDots && mainDots.length) ? mainDots.eq(idx) : $();
    $dot.removeClass('rtr-fused rtr-fused--1 rtr-fused--2').find('.rtr-fuse').remove();
}

// --- Energy ---------------------------------------------------------------------

function tick() {
    if (!running) return;
    updateCatchup();
    const gain = TICK_MS / CONFIG.REGEN_MS;
    energy[0] = Math.min(CONFIG.ENERGY_CAP, energy[0] + gain * regenMult[0]);
    energy[1] = Math.min(CONFIG.ENERGY_CAP, energy[1] + gain * regenMult[1]);
    renderEnergy();
    if (hoverIdx >= 0) showCostHint(hoverIdx);
}

function updateCatchup() {
    const b = readBoard();
    let bot = 0, human = 0;
    for (let i = 0; i < b.owner.length; i++) { if (b.owner[i] === BOT) bot++; else if (b.owner[i] === HUMAN) human++; }
    const total = Math.max(1, bot + human);
    regenMult = [
        1 + CONFIG.CATCHUP * Math.max(0, human - bot) / total,
        1 + CONFIG.CATCHUP * Math.max(0, bot - human) / total
    ];
}

function spend(actor, amount) {
    energy[actor] = Math.max(0, energy[actor] - amount);
    renderEnergy();
}

function buildEnergyHud() {
    const cap = Math.max(1, Math.round(CONFIG.ENERGY_CAP));
    const pips = '<span class="rtr-pip"><i></i></span>'.repeat(cap);
    [$player1ScoreDisplay, $player2ScoreDisplay].forEach(($el, i) => {
        if (!$el || !$el.length) return;
        $el.html('<span class="rtr-energy rtr-energy--' + (i + 1) + '" title="Energy">' + pips + '</span>' +
            '<span class="rtr-boost rtr-boost--' + (i + 1) + '" title="Behind: energy refills faster"></span>');
    });
    $('body').addClass('rtr-active');
}

function renderEnergy() {
    [$player1ScoreDisplay, $player2ScoreDisplay].forEach(($el, i) => {
        if (!$el || !$el.length) return;
        const fills = $el.find('.rtr-pip > i');
        if (!fills.length) return;
        const e = energy[i];
        fills.each(function (k) {
            const f = Math.max(0, Math.min(1, e - k));
            this.style.width = (f * 100) + '%';
            this.parentNode.classList.toggle('full', f >= 1);
        });
        const m = regenMult[i];
        $el.find('.rtr-boost').text(m >= 1.05 ? '×' + m.toFixed(1) : '');
    });
}

function notAffordable(actor, idx, cost) {
    if (actor !== 1) return; // only the person needs to see this
    floatText(idx, 'Need ' + cost + '⚡', actor, 'rtr-float--bad');
    const $bar = $player2ScoreDisplay.find('.rtr-energy');
    $bar.removeClass('rtr-short');
    void ($bar[0] && $bar[0].offsetWidth);
    $bar.addClass('rtr-short');
}

// --- Feedback ---------------------------------------------------------------------

function dotCenter(idx) {
    const el = mainDots.get(idx);
    if (!el) return null;
    return { x: el.offsetLeft + el.offsetWidth / 2, y: el.offsetTop + el.offsetHeight / 2 };
}

function floatText(idx, text, actor, cls) {
    const c = dotCenter(idx);
    if (!c) return;
    const $el = $('<div class="rtr-float ' + (cls || '') + ' rtr-float--p' + (actor + 1) + '"></div>')
        .text(text)
        .css({ left: c.x + 'px', top: c.y + 'px' })
        .appendTo('.field');
    setTimeout(() => $el.remove(), 1100);
}

function showCostHint(idx) {
    const c = dotCenter(idx);
    if (!c || !running) { $('.rtr-cost').remove(); return; }
    const b = readBoard();
    let text = '';
    let cost = 0;
    if (fuses[idx] && fuses[idx].owner !== 1 && CONFIG.DEFUSE_ENABLED) {
        cost = CONFIG.DEFUSE_COST;
        text = 'Defuse ' + cost + '⚡';
    } else if (!fuses[idx] && b.owner[idx] !== BOT) {
        cost = moveCost(b, idx, HUMAN);
        text = cost + '⚡' + (b.stage[idx] >= STAGE_MAX ? ' burst' : '');
    }
    let $tip = $('.field > .rtr-cost');
    if (!text) { $tip.remove(); return; }
    if (!$tip.length) $tip = $('<div class="rtr-cost"></div>').appendTo('.field');
    $tip.text(text).toggleClass('short', energy[1] < cost).css({ left: c.x + 'px', top: (c.y - 30) + 'px' });
}

function bindHover() {
    if (!window.matchMedia || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    $('.field').on('mouseenter.rtr', '.dot', function () {
        hoverIdx = mainDots.index(this);
        showCostHint(hoverIdx);
    }).on('mouseleave.rtr', '.dot', function () {
        hoverIdx = -1;
        $('.rtr-cost').remove();
    });
}

function unbindHover() {
    $('.field').off('.rtr');
    hoverIdx = -1;
}

function showRulesHint() {
    $('.rtr-hint').remove();
    if (CONFIG.STYLE === 'beat') {
        // Only the first few games: after that it just hides the board.
        let seen = 0;
        try { seen = Number(localStorage.getItem('dotmination.blitzHints')) || 0; localStorage.setItem('dotmination.blitzHints', String(seen + 1)); } catch (e) { /* ignore */ }
        if (seen >= 3) return;
        const $b = $('<div class="rtr-hint">' +
            '<b>Pick one of your cells (or an empty one) each beat.</b> Tap another cell to change your pick.<br>' +
            'When the bar runs out, both picks land. <b>The bar shows who goes first</b>; that swaps every beat.<br>' +
            'If the first move takes or empties the cell you picked, your move is lost.<br>' +
            '<b>The game starts with your first move.</b> Options: Menu → Blitz.' +
            '</div>').appendTo('.field');
        hintTimeout = setTimeout(() => $b.addClass('gone'), CONFIG.HINT_MS);
        return;
    }
    const $hint = $(
        '<div class="rtr-hint">' +
        '<b>Every tap costs energy</b> (the bars by the scores). Fuller cells cost more.<br>' +
        '<b>A full cell glows, then bursts.</b> See an enemy glow? Set off your full cell next to it: both glow and burst together.' +
        (CONFIG.DEFUSE_ENABLED ? ' You can also tap the glow to defuse it.' : '') + '<br>' +
        '<b>Behind?</b> Your energy refills faster. Big chains pay energy back.' +
        '</div>'
    ).appendTo('.field');
    hintTimeout = setTimeout(() => $hint.addClass('gone'), CONFIG.HINT_MS);
}

// --- Bot ------------------------------------------------------------------------------
// The bot plays by the same rules: it pays the same costs, its bursts burn
// just as long, and it can only defuse a fuse it has had time to see.

// Cells count for both sides. Dots in a cell that touches the other side
// count for much more than dots stacked far behind the front line.
function material(b) {
    let mine = 0, theirs = 0, myCells = 0, theirCells = 0;
    for (let i = 0; i < b.owner.length; i++) {
        const o = b.owner[i];
        if (o !== BOT && o !== HUMAN) continue;
        const front = touchesOwn(b, i, o === BOT ? HUMAN : BOT);
        const v = 1 + b.stage[i] * (front ? 0.3 : 0.05);
        if (o === BOT) { myCells++; mine += v; } else { theirCells++; theirs += v; }
    }
    if (theirCells === 0) return 1000;
    if (myCells === 0) return -1000;
    return mine - theirs;
}

// The worst burst the person could answer with, weighted by whether they can pay for it.
function humanThreat(b, baseMaterial) {
    let worst = 0;
    const burstCost = CONFIG.CELL_COST_BY_DOTS[STAGE_MAX];
    const canPay = energy[1] >= burstCost ? 1 : 0.5;
    for (let i = 0; i < b.owner.length; i++) {
        if (b.owner[i] !== HUMAN || b.stage[i] < STAGE_MAX) continue;
        const after = material(simulateIncrement(cloneBoard(b), i, HUMAN));
        const loss = baseMaterial - after;
        if (loss > worst) worst = loss;
    }
    return worst * canPay;
}

// The best burst the bot itself has ready.
function botThreat(b, baseMaterial) {
    let best = 0;
    for (let i = 0; i < b.owner.length; i++) {
        if (b.owner[i] !== BOT || b.stage[i] < STAGE_MAX || !touchesOwn(b, i, HUMAN)) continue;
        const gain = material(simulateIncrement(cloneBoard(b), i, BOT)) - baseMaterial;
        if (gain > best) best = gain;
    }
    return best;
}

function evaluate(b) {
    const m = material(b);
    if (Math.abs(m) >= 1000) return m;
    return m - 0.7 * humanThreat(b, m) + 0.35 * botThreat(b, m);
}

const BOT_COST_WEIGHT = 0.2; // how much the bot minds spending 1 energy

function runBot() {
    if (!running || botBusy || chainInProgress) return;
    const now = Date.now();
    const b = readBoard();
    const base = evaluate(b);
    const humanCanDefuse = CONFIG.DEFUSE_ENABLED && energy[1] >= CONFIG.DEFUSE_COST;
    let best = null;
    let bestCounter = null;

    // Defuse a burst of the person's that it has had time to notice.
    Object.keys(fuses).forEach((key) => {
        const idx = Number(key);
        const f = fuses[idx];
        if (!CONFIG.DEFUSE_ENABLED || f.owner !== 1 || now - f.start < CONFIG.BOT_REACTION_MS) return;
        if (energy[0] < CONFIG.DEFUSE_COST) return;
        const m = material(b);
        const loss = m - material(simulateIncrement(cloneBoard(b), idx, HUMAN));
        const score = loss - CONFIG.DEFUSE_COST * BOT_COST_WEIGHT;
        if (!best || score > best.score) best = { idx, score };
    });

    for (let i = 0; i < b.owner.length; i++) {
        if (fuses[i]) continue;
        if (b.owner[i] === HUMAN) continue;
        const cost = moveCost(b, i, BOT);
        if (cost > energy[0]) continue;
        const isBurst = b.stage[i] >= STAGE_MAX;
        const glows = isBurst && CONFIG.FUSE_MS > 0 ? counterTargets(i, 0) : [];
        // Like a person, the bot needs a moment to notice a glow before it answers it.
        if (glows.length && glows.some((n) => now - fuses[n].start < CONFIG.BOT_REACTION_MS)) continue;
        const after = glows.length
            ? simulateTogether(cloneBoard(b), [[i, BOT], ...glows.map((n) => [n, HUMAN])])
            : simulateIncrement(cloneBoard(b), i, BOT);
        // A glow next to it will burst anyway, so compare with letting it happen.
        let gain = evaluate(after) - (glows.length
            ? evaluate(glows.reduce((bb, n) => simulateIncrement(bb, n, HUMAN), cloneBoard(b)))
            : base);
        if (isBurst && humanCanDefuse && gain > 0) gain *= 0.6; // could be defused
        // A glowing cell can be answered by a full cell of theirs next to it.
        if (isBurst && !glows.length && CONFIG.COUNTER_ENABLED && CONFIG.FUSE_MS > 0 && energy[1] >= CONFIG.CELL_COST_BY_DOTS[STAGE_MAX]) {
            neighborsOf(i).forEach((n) => {
                if (b.owner[n] !== HUMAN || b.stage[n] < STAGE_MAX) return;
                const alt = evaluate(simulateTogether(cloneBoard(b), [[i, BOT], [n, HUMAN]])) - base;
                if (alt < gain) gain = alt;
            });
        }
        const score = gain - cost * BOT_COST_WEIGHT + Math.random() * 0.05;
        if (glows.length) {
            // Answering a glow can't wait, so a worthwhile counter goes first.
            if (score > 0 && (!bestCounter || score > bestCounter.score)) bestCounter = { idx: i, score };
            continue;
        }
        if (!best || score > best.score) best = { idx: i, score };
    }
    if (bestCounter) best = { idx: bestCounter.idx, score: Infinity };

    if (!best) return;
    const full = energy[0] >= CONFIG.ENERGY_CAP - 0.01;
    if (best.score < CONFIG.BOT_PATIENCE && !full) return;

    // Show the dashed ring, then tap.
    botBusy = true;
    const $dot = mainDots.eq(best.idx);
    $dot.addClass('rtr-aim');
    botAimTimeout = setTimeout(() => {
        botAimTimeout = null;
        $dot.removeClass('rtr-aim');
        botBusy = false;
        if (running) tryAction(0, $dot);
    }, CONFIG.BOT_AIM_MS);
}

// --- Beat style ------------------------------------------------------------------
// Every beat both sides pick one cell of their own or an empty one. The bot
// picks when the beat starts and keeps it hidden; you can change your pick
// by tapping another cell (tapping your pick again keeps it). When the bar runs out both picks are shown, then
// they land one after the other. Who goes first swaps every beat (the bar
// and its label show whose turn it is to go first). If the first move takes
// or empties the cell the second one picked, the second move is lost.

let beat = null;

function resetBeat() {
    if (beat) beat.timers.forEach(clearTimeout);
    beat = { n: 0, first: 1, phase: 'idle', pick: [-1, -1], pre: -1, endAt: 0, queue: [], timers: [], endTimer: null };
    $('.rtr-beat, .rtr-mark').remove();
}

function later(fn, ms) {
    const id = setTimeout(() => {
        beat.timers = beat.timers.filter((t) => t !== id);
        fn();
    }, ms);
    beat.timers.push(id);
    return id;
}

// --- Board set-up for the Blitz options ---------------------------------------
// The board is point-symmetric: cell i mirrors cell 39 - i (6 and 33 are the
// classic starts). Everything random is mirrored, so neither side gets a
// better start.
const mirror = (i) => mainDots.length - 1 - i;

function setStage($d, stage, actor) {
    $d.removeClass('stage--1 stage--2 stage--3 stage--4 stage--5 ' + mainPlayerArray.join(' '));
    if (stage > 0) $d.addClass('stage--' + stage);
    if (actor === 0 || actor === 1) $d.addClass(mainPlayerArray[actor]);
}

function shuffled(list) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function setUpBoard() {
    const n = mainDots.length;
    const half = Math.floor(n / 2);
    const topHalf = [];
    for (let i = 0; i < half; i++) topHalf.push(i);
    const used = new Set();
    const take = (i) => { used.add(i); used.add(mirror(i)); };

    // Opening: where the start cells are.
    let botStart = 6;
    if (options.opening === 'random') botStart = shuffled(topHalf.filter((i) => i < 13))[0];
    take(botStart);
    setStage(mainDots.eq(botStart), 5, 0);
    setStage(mainDots.eq(mirror(botStart)), 5, 1);
    if (options.opening === 'random') {
        // Two more cells each, 1-3 dots, mirrored.
        shuffled(topHalf.filter((i) => !used.has(i))).slice(0, 2).forEach((i) => {
            const st = 1 + Math.floor(Math.random() * 3);
            take(i);
            setStage(mainDots.eq(i), st, 0);
            setStage(mainDots.eq(mirror(i)), st, 1);
        });
    }

    // Board: blocked cells or neutral cells that already hold dots, mirrored.
    // Keep them off the start cells and their neighbours.
    const near = new Set();
    [botStart, mirror(botStart)].forEach((s) => { near.add(s); neighborsOf(s).forEach((k) => near.add(k)); });
    const free = shuffled(topHalf.filter((i) => !used.has(i) && !near.has(i)));
    if (options.board === 'blocked') {
        free.slice(0, 2).forEach((i) => {
            take(i);
            mainDots.eq(i).addClass('rtr-blocked');
            mainDots.eq(mirror(i)).addClass('rtr-blocked');
        });
        if (typeof mainRebuildNeighbors === 'function') mainRebuildNeighbors();
    } else if (options.board === 'prefilled') {
        // options.fill percent of the board, in mirrored pairs (as many as fit).
        const pairs = Math.max(1, Math.round(n * options.fill / 100 / 2));
        free.slice(0, pairs).forEach((i) => {
            const st = 1 + Math.floor(Math.random() * 3);
            take(i);
            setStage(mainDots.eq(i), st, -1);
            setStage(mainDots.eq(mirror(i)), st, -1);
        });
    }

    // Head start (handicap): extra 3-dot cells next to one side's start.
    if (options.handicap !== 0) {
        const actor = options.handicap > 0 ? 1 : 0;
        const start = actor === 0 ? botStart : mirror(botStart);
        const b = readBoard();
        neighborsOf(start).filter((k) => b.owner[k] === NONE && b.stage[k] === 0)
            .slice(0, Math.abs(options.handicap))
            .forEach((k) => setStage(mainDots.eq(k), 3, actor));
    }
}

function startBeatGame() {
    $('body').addClass('rtr-active rtr-beat-style');
    $('<div class="rtr-beat"><div class="rtr-beat-label"></div><div class="rtr-beat-bar"><i></i></div></div>').appendTo('.field');
    running = true;
    renderCounts();
    showRulesHint();
    if (typeof mainResetTimer === 'function') mainResetTimer();
    if (typeof mainShowTimer === 'function') mainShowTimer();
    beat.placed = [0, 0];
    if (options.opening === 'placement') startPlacement();
    else waitForFirstMove();
}

// Nothing runs until you make your first move: the clock and the beats
// start with it.
function waitForFirstMove() {
    beat.phase = 'wait';
    const bar = $('.rtr-beat-bar > i')[0];
    if (bar) { bar.style.transition = 'none'; bar.style.transform = 'scaleX(1)'; }
    $('.rtr-beat').removeClass('rtr-beat--1 landing passed').addClass('rtr-beat--2 open');
    $('.rtr-beat-label').text(options.pie
        ? 'First move (pie rule)'
        : 'Pick a cell to start');
}

const PLACEMENTS = 2;     // starting cells each side places
const PLACE_STAGE = 2;    // dots in a placed cell

function startPlacement() {
    beat.phase = 'place';
    const bar = $('.rtr-beat-bar > i')[0];
    if (bar) { bar.style.transition = 'none'; bar.style.transform = 'scaleX(1)'; }
    $('.rtr-beat').removeClass('rtr-beat--1 landing passed').addClass('rtr-beat--2 open');
    $('.rtr-beat-label').text('Place a starting cell (' + (beat.placed[1] + 1) + ' of ' + PLACEMENTS + ')');
}

function placeCell(actor, idx) {
    setStage(mainDots.eq(idx), PLACE_STAGE, actor);
    mark(idx, actor + 1, 0, actor === 0 ? 'Bot' : 'You');
    setTimeout(() => $('.rtr-mark').remove(), 700);
    beat.placed[actor]++;
    renderCounts();
}

function botPlace() {
    const b = readBoard();
    let best = null;
    for (let i = 0; i < b.owner.length; i++) {
        if (b.owner[i] !== NONE || b.stage[i] !== 0) continue;
        const after = cloneBoard(b);
        after.owner[i] = BOT;
        after.stage[i] = PLACE_STAGE;
        // Close to its own cells and to the front is good, next to a full enemy cell is not.
        let v = material(after);
        neighborsOf(i).forEach((k) => {
            if (b.owner[k] === BOT) v += 0.15;
            if (b.owner[k] === HUMAN && b.stage[k] >= STAGE_MAX - 1) v -= 0.6;
        });
        v += Math.random() * 0.2;
        if (!best || v > best.v) best = { i, v };
    }
    return best ? best.i : -1;
}

function placementTap(idx) {
    const b = readBoard();
    if (b.owner[idx] !== NONE || b.stage[idx] !== 0) { floatText(idx, 'Pick an empty cell', 1, 'rtr-float--bad'); return false; }
    beat.phase = 'placing';
    placeCell(1, idx);
    later(() => {
        if (!running) return;
        const bi = botPlace();
        if (bi >= 0) placeCell(0, bi);
        if (beat.placed[1] < PLACEMENTS) later(startPlacement, 500);
        else later(waitForFirstMove, 500);
    }, 500);
    return true;
}

// Your first move. With the pie rule it lands on its own, and then the bot
// decides whether to take your side.
function firstMove(idx) {
    if (typeof mainStartTimer === 'function') mainStartTimer();
    if (!options.pie) {
        beat.n = 0;
        startBeat();
        setPick(idx);
        return true;
    }
    beat.phase = 'reveal';
    beat.pieMove = true;
    mark(idx, 2, 1);
    const owner = readBoard().owner[idx];
    $('.rtr-beat').removeClass('open').addClass('landing');
    $('.rtr-beat-label').text('Your first move…');
    beat.queue = [{ actor: 1, idx, owner }];
    later(runNextMove, CONFIG.BEAT_REVEAL_MS);
    return true;
}

// Pie rule: after your first move, the bot takes whichever side looks better.
function pieDecision() {
    const b = readBoard();
    const keep = material(b);       // the bot's side as it is
    const swap = -keep;             // the bot would get your side
    const swapped = swap > keep + 0.3;
    if (swapped) {
        mainDots.each(function () {
            const p1 = this.classList.contains(mainPlayerArray[0]);
            const p2 = this.classList.contains(mainPlayerArray[1]);
            if (p1 !== p2) {
                this.classList.toggle(mainPlayerArray[0]);
                this.classList.toggle(mainPlayerArray[1]);
            }
        });
        renderCounts();
    }
    $('.rtr-beat').removeClass('landing');
    $('.rtr-beat-label').text(swapped ? 'The bot took your side!' : 'The bot kept its side');
    // Whoever did not make the first move goes first next.
    beat.n = swapped ? 0 : 1;
    later(startBeat, 1400);
}

function startBeat() {
    if (!running) return;
    beat.n++;
    beat.first = beat.n % 2 === 1 ? 1 : 0; // you go first on odd beats
    beat.phase = 'pick';
    beat.pick = [-1, -1];
    const b = readBoard();
    beat.pick[0] = botChoose(b);
    beat.endAt = Date.now() + CONFIG.BEAT_MS;
    beat.endTimer = later(endBeat, CONFIG.BEAT_MS);
    const $beat = $('.rtr-beat');
    $beat.removeClass('rtr-beat--1 rtr-beat--2 passed landing open').addClass('rtr-beat--' + (beat.first + 1));
    void ($beat[0] && $beat[0].offsetWidth);
    $beat.addClass('open'); // short pulse: you can pick now
    $('.rtr-beat-label').text(beat.first === 1 ? 'Your pick · you go first' : 'Your pick · bot goes first');
    runBar(CONFIG.BEAT_MS);
}

function runBar(ms) {
    const bar = $('.rtr-beat-bar > i')[0];
    if (!bar) return;
    const frac = Math.max(0, Math.min(1, ms / CONFIG.BEAT_MS));
    bar.style.transition = 'none';
    bar.style.transform = 'scaleX(' + frac + ')';
    void bar.offsetWidth;
    bar.style.transition = 'transform ' + ms + 'ms linear';
    bar.style.transform = 'scaleX(0)';
}

function beatTap(actor, $dot) {
    if (!running || actor !== 1) return false;
    const idx = mainDots.index($dot);
    if (idx < 0) return false;
    $('.rtr-hint').addClass('gone');
    const b = readBoard();
    if (b.owner[idx] === BLOCK) return false;
    if (beat.phase === 'place') return placementTap(idx);
    // Unclaimed cells that already hold dots (Pre-filled board) can only be
    // taken by a burst next to them.
    if (b.owner[idx] === NONE && b.stage[idx] > 0) { floatText(idx, 'Take it with a burst', 1, 'rtr-float--bad'); return false; }
    if (beat.phase === 'wait') {
        if (b.owner[idx] === BOT) { floatText(idx, 'Not yours', 1, 'rtr-float--bad'); return false; }
        return firstMove(idx);
    }
    if (beat.phase !== 'pick') return false; // taps while moves land don't carry over
    if (b.owner[idx] === BOT) { floatText(idx, 'Not yours', 1, 'rtr-float--bad'); return false; }
    if (beat.pick[1] === idx) return true; // tapping your pick again keeps it
    setPick(idx);
    return true;
}

function setPick(idx) {
    $('.rtr-mark--2').remove();
    beat.pick[1] = idx;
    if (idx < 0) return;
    mark(idx, 2, 0, 'Picked');
    // Picked: no need to wait out the whole beat.
    const left = beat.endAt - Date.now();
    if (CONFIG.BEAT_QUICK_MS > 0 && left > CONFIG.BEAT_QUICK_MS) {
        clearTimeout(beat.endTimer);
        beat.endAt = Date.now() + CONFIG.BEAT_QUICK_MS;
        beat.endTimer = later(endBeat, CONFIG.BEAT_QUICK_MS);
        runBar(CONFIG.BEAT_QUICK_MS);
    }
}

function endBeat() {
    if (!running || beat.phase !== 'pick') return;
    beat.phase = 'reveal';
    const order = beat.first === 1 ? [1, 0] : [0, 1];
    const owners = readBoard().owner;
    // Remember who owned each picked cell: a move only lands if that is still true.
    const moves = order.filter((a) => beat.pick[a] >= 0).map((a) => ({ actor: a, idx: beat.pick[a], owner: owners[beat.pick[a]] }));
    $('.rtr-mark').remove();
    moves.forEach((m, k) => mark(m.idx, m.actor + 1, k + 1));
    // Grey bar while the moves land: taps don't count until it refills.
    const bar = $('.rtr-beat-bar > i')[0];
    if (bar) { bar.style.transition = 'none'; bar.style.transform = 'scaleX(1)'; }
    $('.rtr-beat').removeClass('open').addClass('landing');
    if (beat.pick[1] < 0) {
        $('.rtr-beat').addClass('passed');
        $('.rtr-beat-label').text('You passed · moves landing…');
    } else {
        $('.rtr-beat-label').text('Moves landing…');
    }
    if (moves.length === 2 && moves[0].idx === moves[1].idx) moves[1].clash = true;
    beat.queue = moves;
    later(runNextMove, moves.length ? CONFIG.BEAT_REVEAL_MS : 300);
}

function runNextMove() {
    if (!running) return;
    const m = beat.queue.shift();
    if (!m) { finishBeat(); return; }
    beat.phase = 'resolve';
    $('.rtr-mark--' + (m.actor + 1)).remove();
    const b = readBoard();
    if (b.owner[m.idx] !== m.owner) {
        if (m.clash) {
            const text = m.actor === 1 ? 'Same cell, bot was first' : 'Same cell, you were first';
            floatText(m.idx, text, m.actor, 'rtr-float--bad');
            $('.rtr-beat-label').text(text);
        } else {
            floatText(m.idx, 'Lost it', m.actor, 'rtr-float--bad');
        }
        if (beat.queue.length) later(runNextMove, CONFIG.BEAT_GAP_MS + 300);
        else finishBeat();
        return;
    }
    applyIncrement(m.idx, m.actor); // the chain ends in beatAfterChain
}

function beatAfterChain(action) {
    if (action) {
        const after = readBoard().owner;
        action.bursts.forEach(({ actor, idx }) => {
            const me = ownerOf(actor);
            let captured = 0;
            for (let i = 0; i < after.length; i++) {
                if (after[i] === me && action.before[i] !== me && action.before[i] !== NONE) captured++;
            }
            if (captured) floatText(idx, (actor === 0 ? 'Bot took ' : 'Took ') + captured, actor, 'rtr-float--refund');
        });
    }
    renderCounts();
    if (beat.phase !== 'resolve') return;
    if (beat.queue.length) later(runNextMove, CONFIG.BEAT_GAP_MS);
    else finishBeat(); // the board has settled: open the next pick right away
}

function finishBeat() {
    $('.rtr-mark').not('.rtr-mark--pre').remove();
    beat.phase = 'idle';
    renderCounts();
    if (beat.pieMove) { beat.pieMove = false; pieDecision(); return; }
    if (CONFIG.BEAT_NEXT_MS > 0) later(startBeat, CONFIG.BEAT_NEXT_MS);
    else startBeat();
}

// A ring around a picked cell; `order` adds the 1 or 2 badge at the reveal.
function mark(idx, who, order, label) {
    const c = dotCenter(idx);
    if (!c) return;
    $('<div class="rtr-mark rtr-mark--' + who + '" aria-hidden="true">' + (order ? '<b>' + order + '</b>' : '') +
        (label ? '<span>' + label + '</span>' : '') + '</div>')
        .css({ left: c.x + 'px', top: c.y + 'px' })
        .appendTo('.field');
}

function renderCounts() {
    const b = readBoard();
    let bot = 0, human = 0;
    // Same score as the other modes: all the dots in your cells.
    b.owner.forEach((o, i) => { if (o === BOT) bot += b.stage[i]; else if (o === HUMAN) human += b.stage[i]; });
    if ($player1ScoreDisplay) $player1ScoreDisplay.text(bot);
    if ($player2ScoreDisplay) $player2ScoreDisplay.text(human);
}

// The bot looks one beat ahead: how good is this move, and how bad could the
// person's best answer next beat make it?
function botChoose(b) {
    let best = null;
    for (let i = 0; i < b.owner.length; i++) {
        if (b.owner[i] !== BOT && b.owner[i] !== NONE) continue;
        if (b.owner[i] === NONE && b.stage[i] > 0) continue; // only a burst can take these
        const after = simulateIncrement(cloneBoard(b), i, BOT);
        const now = material(after);
        let worst = now;
        if (Math.abs(now) < 1000) {
            for (let j = 0; j < after.owner.length; j++) {
                if (after.owner[j] !== HUMAN && after.owner[j] !== NONE) continue;
                if (after.owner[j] === NONE && after.stage[j] > 0) continue;
                const v = material(simulateIncrement(cloneBoard(after), j, HUMAN));
                if (v < worst) worst = v;
            }
        }
        const score = 0.5 * now + 0.5 * worst + Math.random() * 0.05;
        if (!best || score > best.score) best = { idx: i, score };
    }
    return best ? best.idx : -1;
}

// --- Game over ----------------------------------------------------------------------

export function showGameOverOverlay(winner) {
    stopRealTimeResourceGame();
    $('.end.overlay').remove();
    const message = winner === mainPlayerArray[1] ? 'You Win!' : 'You Lose!';
    const overlayHtml =
        '<div class="end overlay noselect ' + winner + '">' +
        '<div class="card"><h1>' + message + '</h1>' +
        '<p class="retry">Restart <i class="fas fa-undo"></i></p></div></div>';
    $('body .container').append(overlayHtml);
    if (typeof gsap !== 'undefined') {
        gsap.fromTo($('.overlay > .card'), { alpha: 0, scale: 0 }, { duration: 2, alpha: 1, scale: 1, ease: 'elastic.out(1, 0.3)' });
    }
}
