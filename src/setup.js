(function () {
/**
 * SetupManager: the one-time game-setup steps from [[project-dice-wp-flow-spec]]'s
 * "セットアップ手順" (steps 1-8), plus the per-player round-1 onboarding
 * actions referenced in steps 9-12. This module only performs the
 * *mechanical* parts (shuffling, dealing, dice rolls, bookkeeping); it does
 * not decide game flow (e.g. it doesn't itself interleave onboarding with
 * each player's first turn -- that sequencing belongs to a future turn-flow
 * controller, which should call these functions in the right order).
 *
 * Card-instance bookkeeping convention used here: M/A/B/C cards are a
 * shared, visible pool (shop + draw piles) from the start of the game, so
 * they get a GameState.cards entry immediately (ownerId: null) once
 * prepareShops() runs. CON/RESOURCE/JOB cards are private per-player deals
 * where most of what's dealt/offered never ends up owned (1 of 5 CON cards
 * unused in a 4p game, 2 of 4 dealt RESOURCE cards discarded per player,
 * only 1 JOB chosen) -- for those, no GameState.cards entry is created until
 * the player actually keeps/chooses that specific card. Discarded/unused
 * cards of these types are simply never represented in state (nothing in
 * the DSL ever references "the discard pile").
 */

'use strict';

const { shuffle, rollDie, next: rngNext } = require('./rng');
const {
  createPlayer,
  createCardInstance,
  createMapState,
  createShopDeck,
  createDie,
  splitCardId,
  PLAYER_COLORS,
  INITIAL_COLOR_DICE,
  writableCard,
} = require('./game-state');
const { getAreaRow, getCardRow } = require('./data-loader');
const { runProgram, enforceWhiteDiceCap, grantResourceAndEmitGet, withGrantBatch, currentGrantBatchId } = require('./executor');
const { recordCheckpoint } = require('./undo');
const board = require('./board');

const MONUMENT_SHOP_SLOT_IDS = ['SHOP001', 'SHOP002', 'SHOP003', 'SHOP004', 'SHOP005', 'SHOP006'];
const NORMAL_SHOP_SLOT_IDS = ['SHOP101', 'SHOP102', 'SHOP103', 'SHOP104', 'SHOP105', 'SHOP106'];
const SPECIAL_SHOP_SLOT_IDS = ['SHOP201', 'SHOP202', 'SHOP203'];
const CON_PHYSICAL_IDS = ['CON001', 'CON002', 'CON003', 'CON004', 'CON005', 'CON006'];
// JOB ids dropped their trailing tier letter on 2026-08-0X, briefly grew a real A/B tier pair on
// 2026-10-11 (12 faces paired onto 6 physical draft slots, each showing only one randomly-chosen face
// per game), then reverted back to 12 independent single-face physical cards on 2026-10-13 (per user
// report: pairing 神官/食料長官 onto one physical slot meant 祝福, which synergizes with either face,
// was always the better CON pick, starving its sibling 色欲 of ever being chosen -- see dealJobPool's
// own doc for the mechanics of the revert). No fixed JOB_FACE_IDS/JOB_PHYSICAL_IDS list here -- dealJobPool
// derives all 12 ids directly from index.raw.JOB.

// ---------------------------------------------------------------------------
// Steps 1-2: players, board, shop
// ---------------------------------------------------------------------------

/** @param {string[]} playerNames - confirmed 2026-07-29: player N gets PLAYER_COLORS[N-1] (P1=PINK, ...) */
function createPlayers(state, playerNames) {
  playerNames.forEach((name, i) => {
    state.players.push(createPlayer(`P${i + 1}`, name, PLAYER_COLORS[i]));
  });
}

/** Creates MapState for every MAP row, sized to its starting AREA's non-"NONE" slot count. */
function prepareMaps(state, index) {
  for (const mapRow of index.raw.MAP) {
    const areaRow = getAreaRow(index, mapRow.CURRENT_AREA);
    const slotCount = ['SLOT1', 'SLOT2', 'SLOT3', 'SLOT4', 'SLOT5', 'SLOT6'].filter(
      (key) => areaRow[key] !== 'NONE'
    ).length;
    const map = createMapState(mapRow.ID, mapRow.CURRENT_AREA);
    // Array.from, not .fill([]) -- .fill() would give every slot the *same* array instance.
    map.slots = Array.from({ length: slotCount }, () => []);
    state.maps[mapRow.ID] = map;
  }
}

function registerCardPool(state, faceIds) {
  for (const faceId of faceIds) {
    const inst = createCardInstance(faceId);
    state.cards[inst.physicalId] = inst;
  }
}

/** Every base-tier-A face numbered 7 or below, e.g. "A001A".."A006A" (200+/300+ ids are reserved for
 * the special shop's wave 1/wave 2 -- see collectSpecialShopWaveIds below). */
function collectNormalShopFaceIds(index) {
  const ids = [];
  for (const sheet of ['A', 'B', 'C']) {
    for (const row of index.raw[sheet]) {
      const { physicalId, tier } = splitCardId(row.ID);
      const num = Number(physicalId.slice(1));
      if (tier === 'A' && num <= 7) ids.push(row.ID);
    }
  }
  return ids;
}

/** Same pattern as collectNormalShopFaceIds, but for one SHOP201-203 wave's own ID-number range
 * (2026-08-24, SHOP201-203 wave rework -- see prepareShops' own doc): 200-299 for wave 1
 * (A201/A202 families), 300-399 for wave 2 (A301 family, the former A008/B008/C008). */
function collectSpecialShopWaveIds(index, minNum, maxNum) {
  const ids = [];
  for (const sheet of ['A', 'B', 'C']) {
    for (const row of index.raw[sheet]) {
      const { physicalId, tier } = splitCardId(row.ID);
      const num = Number(physicalId.slice(1));
      if (tier === 'A' && num >= minNum && num <= maxNum) ids.push(row.ID);
    }
  }
  return ids;
}

function fillShopSlots(shopDeck) {
  for (const slotId of Object.keys(shopDeck.slots)) {
    if (shopDeck.slots[slotId] === null && shopDeck.drawPile.length > 0) {
      shopDeck.slots[slotId] = shopDeck.drawPile.shift();
    }
  }
}

/**
 * Shuffles and fills the monument (SHOP001-006), normal-card (SHOP101-106), and special-card
 * (SHOP201-203) shops immediately (2026-08-24: SHOP201-203 no longer waits for round 2 -- see this
 * function's own SPECIAL block for the 3-wave concatenated-drawPile design).
 *
 * preferredNormalFaceIds (optional, up to 6, 2026-08-13 debug-setup feature): those faces fill
 * SHOP101/102/... in that order first (deduped, and only ones actually in the normal pool), any
 * remaining slots filled by the usual random shuffle of whatever's left -- see fillShopSlots, which
 * always fills in slotId order from the front of the draw pile. Every other caller passes no 3rd
 * argument and sees identical behavior to before.
 *
 * preferredMonumentFaceIds (optional, up to 6, 2026-10-02, per user request: "２ラウンド目に出てくる
 * モニュメントカード ダイス目12のカードを必ず出して 場所はどこでもいい") -- same mechanism as
 * preferredNormalFaceIds above, but for the monument (SHOP001-006) pool instead: those faces fill
 * SHOP001/002/... in that order first (deduped, only ones actually in the monument pool), guaranteeing
 * they're among the initial 6 visible monuments regardless of which specific slot they land in ("場所は
 * どこでもいい").
 */
function prepareShops(state, index, preferredNormalFaceIds, preferredMonumentFaceIds) {
  // M401-403 are excluded from the regular SHOP001-006 pool -- they're held back in
  // state.extraMonumentPool instead (see below) and only ever surface once one of the 3 shops runs out
  // of its own cards, via board.revealExtraMonumentsIfAnyShopEmptied.
  const monumentIds = index.raw.M.map((r) => r.ID).filter((id) => Number(id.slice(1)) < 400);
  registerCardPool(state, monumentIds);
  const preferredM = [...new Set(preferredMonumentFaceIds || [])]
    .filter((id) => monumentIds.includes(id))
    .slice(0, MONUMENT_SHOP_SLOT_IDS.length);
  const monumentOrder = preferredM.length > 0
    ? [...preferredM, ...shuffle(state.rng, monumentIds.filter((id) => !preferredM.includes(id)))]
    : shuffle(state.rng, monumentIds);
  state.shops.M = createShopDeck(monumentOrder, MONUMENT_SHOP_SLOT_IDS);
  fillShopSlots(state.shops.M);

  const normalIds = collectNormalShopFaceIds(index);
  registerCardPool(state, normalIds);
  const preferred = [...new Set(preferredNormalFaceIds || [])]
    .filter((id) => normalIds.includes(id))
    .slice(0, NORMAL_SHOP_SLOT_IDS.length);
  const normalOrder = preferred.length > 0
    ? [...preferred, ...shuffle(state.rng, normalIds.filter((id) => !preferred.includes(id)))]
    : shuffle(state.rng, normalIds);
  state.shops.NORMAL = createShopDeck(normalOrder, NORMAL_SHOP_SLOT_IDS);
  fillShopSlots(state.shops.NORMAL);

  // SHOP201-203 (2026-08-24 rework, per user spec): 2 waves, each visible only once the previous one's
  // cards are gone -- but this needs no dedicated "wave" bookkeeping at all. Concatenating each wave's
  // own independently-shuffled ids into ONE drawPile (wave 1 first, then wave 2) and letting the ordinary
  // FIFO restock (fillShopSlots/board.restockShop, unchanged) draw from its front reproduces the exact
  // desired reveal curve for free: with 3 slots and a 6-card wave 1, the pile's own front runs out of
  // wave-1 ids right as wave 1's own last 3 unsold copies are sitting one in each slot, so the first
  // wave-2 id gets drawn into a slot exactly when wave 1 has 2 left, the second when 1 is left, and the
  // third once wave 1 is fully gone (confirmed by hand-simulating a full buyout sequence). Visible from
  // the very start (fillShopSlots runs immediately, no ROUND_MIN gate any more) -- see
  // board.specialShopMinRound for the separate purchase-round gate (2R/3R) that still applies on top.
  // 3R開始時に残っている2Rの強化カード(ショップと山札)は捨て札になり、4R開始時には強化カードすべてが捨て札になる
  // (board.discardRound2SpecialCardsAtRound3 / forceRevealExtraMonumentsAtRound4)。
  const wave1Ids = collectSpecialShopWaveIds(index, 200, 299);
  const wave2Ids = collectSpecialShopWaveIds(index, 300, 399);
  registerCardPool(state, [...wave1Ids, ...wave2Ids]);
  const specialDrawPile = [
    ...shuffle(state.rng, wave1Ids),
    ...shuffle(state.rng, wave2Ids),
  ];
  state.shops.SPECIAL = createShopDeck(specialDrawPile, SPECIAL_SHOP_SLOT_IDS);
  fillShopSlots(state.shops.SPECIAL);

  // M401-403 (2026-08-29, per user spec: "強化モニュメントがまだある限りSHOPは空にならないように変更して
  // 強化モニュメントもなくなったら空になる"): held in reserve, not in any shop's own initial pool --
  // board.revealExtraMonumentsIfAnyShopEmptied (called from turn-flow.endTurn each turn) drops one into
  // whichever of the 3 shops runs out of its own cards, for as long as this pool still has any left (no
  // per-shop cap -- the same shop can draw more than one if it's the one that keeps running dry).
  // Registered up front like every other shop-eligible card so state.cards has an instance for them from
  // the very start, even while they're sitting in this reserve pool rather than a shop. Pre-shuffled here
  // so "ランダムで出る" is just taking from the pool's own front later.
  const extraMonumentIds = index.raw.M.map((r) => r.ID).filter((id) => Number(id.slice(1)) >= 400);
  registerCardPool(state, extraMonumentIds);
  state.extraMonumentPool = shuffle(state.rng, extraMonumentIds);
}

// ---------------------------------------------------------------------------
// Step 3: initial color dice
// ---------------------------------------------------------------------------

let diceCounter = 0;
function nextSetupDieId() {
  diceCounter += 1;
  return `setup-d${diceCounter}`;
}

/** Rolls each player's starting color dice (INITIAL_COLOR_DICE, confirmed count -- shared with
 * executor.js's EXTRA_D_PLUS_ABC_COUNT metric, see that constant's own doc). Records the pre-roll undo
 * checkpoint.
 *
 * forcedDieValues (optional, {playerId: [value0, value1, ...]}, 2026-09-26 チュートリアル用、
 * 2026-09-27 複数インデックス対応に拡張): that player's die at each given (0-based, left-to-right)
 * index is set to the given value instead of rolled; any index left undefined in the array, every other
 * die of theirs, and every other player's dice, stay fully random as usual. Every other caller passes no
 * 2nd argument and sees identical behavior to before. */
function rollInitialColorDice(state, forcedDieValues) {
  recordCheckpoint(state);
  for (const player of state.players) {
    const forced = forcedDieValues && forcedDieValues[player.id];
    for (let i = 0; i < INITIAL_COLOR_DICE; i++) {
      const die = createDie(nextSetupDieId(), 'COLOR');
      die.value = (forced && forced[i] !== undefined) ? forced[i] : rollDie(state.rng);
      player.dice.push(die);
    }
  }
}

// ---------------------------------------------------------------------------
// Step 4: CON cards
// ---------------------------------------------------------------------------

/**
 * Deals one CON physicalId to each player (records the assignment only --
 * no GameState.cards entry yet, no tier chosen; see chooseConFace() for the
 * round-1 onboarding step that actually commits it).
 *
 * forcedAssignments (optional, {playerId: physicalId}, 2026-08-13 debug-setup feature): those players
 * get exactly that physical CON card instead of a random one; the remaining physical cards are shuffled
 * among everyone else as usual. Which FACE (A/B) they end up with is untouched by this -- that's still
 * chooseConFace()'s own normal onboarding-time player choice, same as any other player. Every other
 * caller passes no 2nd argument and sees identical behavior to before.
 *
 * excludePhysicalIds (optional, string[], 2026-09-26 チュートリアル用): those physical CON cards are never
 * dealt to anyone (left among the always-2-unused-per-game leftovers instead) -- per user request:
 * "チュートリアルでは祝福 色欲 プレイヤーに配られないようにしてほしい" (CON001A/B). Only 6 physical CON
 * cards exist for 4 players either way, so excluding 1 still leaves enough (5) to go around.
 */
function dealConCards(state, forcedAssignments, excludePhysicalIds) {
  const forced = forcedAssignments || {};
  const forcedIds = new Set(Object.values(forced));
  const excluded = new Set(excludePhysicalIds || []);
  const shuffledRemaining = shuffle(state.rng, CON_PHYSICAL_IDS.filter((id) => !forcedIds.has(id) && !excluded.has(id)));
  let cursor = 0;
  state.players.forEach((player) => {
    player.conPhysicalId = forced[player.id] || shuffledRemaining[cursor++];
  });
}

// ---------------------------------------------------------------------------
// Steps 5-6: RESOURCE cards (deal 5, keep 2)
// ---------------------------------------------------------------------------

let choiceCounter = 0;
function nextChoiceId() {
  choiceCounter += 1;
  return `choice${choiceCounter}`;
}

// Lowered 5->4 (2026-09-07) after game.xlsx's RESOURCE sheet shrank from 24 to 18 cards (per user data
// edit) -- dealResourceCandidates deals every player's candidates from ONE shared shuffled pool with no
// reuse across players (4 players x 5 = 20 > 18 would have silently shorted whichever player got dealt
// last, e.g. 3 candidates instead of 5, confirmed via a direct repro before this fix). 4 players x 4 = 16
// fits with room to spare. redealResourceCandidates below uses the same constant for consistency, though
// its own pool (RESOURCE minus every already-owned/already-offered id) has more headroom by nature.
const RESOURCE_CANDIDATE_COUNT = 4;

/** Deals RESOURCE_CANDIDATE_COUNT RESOURCE candidates to each player as a pending SELECT_RESOURCE_CARDS
 * choice. skipPlayerIds (optional array, 2026-08-13 debug-setup feature): those players get no
 * candidates/pendingChoice at all here -- used when grantResourceCards() below has already directly
 * settled their 2 RESOURCE cards, so there's nothing left for them to choose. Every other caller passes
 * no 3rd argument and sees identical behavior to before. */
function dealResourceCandidates(state, index, skipPlayerIds) {
  const skip = new Set(skipPlayerIds || []);
  const allIds = index.raw.RESOURCE.map((r) => r.ID);
  const shuffled = shuffle(state.rng, allIds);
  let cursor = 0;
  for (const player of state.players) {
    if (skip.has(player.id)) continue;
    const candidates = shuffled.slice(cursor, cursor + RESOURCE_CANDIDATE_COUNT);
    cursor += RESOURCE_CANDIDATE_COUNT;
    state.pendingChoices.push({
      id: nextChoiceId(),
      playerId: player.id,
      kind: 'SELECT_RESOURCE_CARDS',
      context: { candidates },
    });
  }
}

/** Re-deals a fresh SELECT_RESOURCE_CARDS choice for playerId, undoing whatever RESOURCE cards they
 * already own if any (2026-08-21, per user request: switching a player from AI to HUMAN mid-selection
 * -- main.js's player-role control -- should cancel whatever the AI already auto-picked for them,
 * letting the human choose for real instead of inheriting the AI's pick). No-op once state.round has
 * actually started (round 1's turn order is already computed from the ORIGINAL picks' START_ORDER by
 * then, so silently redealing would desync it) -- the caller should only invoke this during round 0.
 * Chosen RESOURCE cards never run their ONCE at this stage (see chooseResourceCards' own doc -- that
 * happens later, at CON-face onboarding), so there's no resource grant to reverse, only ownership
 * bookkeeping. Candidates exclude every RESOURCE physicalId already owned by anyone, or already offered
 * as another player's own still-pending candidate, so this can never hand out a card someone else has
 * already spoken for. */
function redealResourceCandidates(state, index, playerId) {
  if (state.round !== 0) return;
  const player = state.players.find((p) => p.id === playerId);
  const ownedResourceIds = player.ownedCardPhysicalIds.filter((id) => id.startsWith('R'));
  for (const id of ownedResourceIds) delete state.cards[id];
  player.ownedCardPhysicalIds = player.ownedCardPhysicalIds.filter((id) => !id.startsWith('R'));
  state.pendingChoices = state.pendingChoices.filter((c) => !(c.playerId === playerId && c.kind === 'SELECT_RESOURCE_CARDS'));

  const usedIds = new Set();
  for (const p of state.players) {
    for (const id of p.ownedCardPhysicalIds) if (id.startsWith('R')) usedIds.add(id);
  }
  for (const choice of state.pendingChoices) {
    if (choice.kind === 'SELECT_RESOURCE_CARDS') for (const id of choice.context.candidates) usedIds.add(id);
  }
  const available = index.raw.RESOURCE.map((r) => r.ID).filter((id) => !usedIds.has(id));
  const candidates = shuffle(state.rng, available).slice(0, RESOURCE_CANDIDATE_COUNT);
  state.pendingChoices.push({
    id: nextChoiceId(),
    playerId,
    kind: 'SELECT_RESOURCE_CARDS',
    context: { candidates },
  });
}

/**
 * Resolves a player's SELECT_RESOURCE_CARDS choice: the 2 chosenIds become
 * owned card instances (untapped, ownerId set); the other 2 are discarded
 * (never represented in state). Does NOT run their ONCE effects -- that
 * happens later, at onboarding (see receiveInitialResources()).
 */
function chooseResourceCards(state, playerId, chosenIds) {
  const player = state.players.find((p) => p.id === playerId);
  const choiceIndex = state.pendingChoices.findIndex(
    (c) => c.playerId === playerId && c.kind === 'SELECT_RESOURCE_CARDS'
  );
  if (choiceIndex === -1) return { success: false, reason: 'NO_PENDING_CHOICE' };
  const choice = state.pendingChoices[choiceIndex];
  // context.count (2026-08-15 debug-setup feature, see grantOneResourceCardAndDealRest): how many of
  // candidates must be picked to complete this choice. Defaults to 2 -- the normal, non-debug path's
  // pendingChoices never set this field at all, so every existing caller sees identical behavior.
  const requiredCount = choice.context.count || 2;
  if (chosenIds.length !== requiredCount || chosenIds.some((id) => !choice.context.candidates.includes(id))) {
    return { success: false, reason: 'INVALID_SELECTION' };
  }
  for (const faceId of chosenIds) {
    const inst = createCardInstance(faceId);
    inst.ownerId = playerId;
    state.cards[inst.physicalId] = inst;
    player.ownedCardPhysicalIds.push(inst.physicalId);
  }
  state.pendingChoices.splice(choiceIndex, 1);
  return { success: true };
}

/**
 * Directly grants playerId exactly 2 owned RESOURCE cards, bypassing the normal deal-4-candidates/
 * choose-2 SELECT_RESOURCE_CARDS flow entirely (2026-08-13 debug-setup feature -- see the matching
 * dealResourceCandidates skipPlayerIds param, which must be used for the same playerId so no leftover
 * pendingChoice asks them to pick 2 more on top of these). preferredFaceIds (up to 2, deduped, only
 * ones that are actually valid RESOURCE ids) are used first; any remaining slot is filled by a random
 * draw from whatever's left, so this always leaves the player with exactly 2, same as the normal path.
 * Does NOT run their ONCE effects -- same as chooseResourceCards, that's still deferred to the normal
 * onboarding-time receiveInitialResources() call.
 */
function grantResourceCards(state, index, playerId, preferredFaceIds) {
  const allIds = index.raw.RESOURCE.map((r) => r.ID);
  const preferred = [...new Set(preferredFaceIds || [])].filter((id) => allIds.includes(id)).slice(0, 2);
  const needed = 2 - preferred.length;
  const fill = needed > 0 ? shuffle(state.rng, allIds.filter((id) => !preferred.includes(id))).slice(0, needed) : [];
  const player = state.players.find((p) => p.id === playerId);
  for (const faceId of [...preferred, ...fill]) {
    const inst = createCardInstance(faceId);
    inst.ownerId = playerId;
    state.cards[inst.physicalId] = inst;
    player.ownedCardPhysicalIds.push(inst.physicalId);
  }
}

/**
 * Directly grants playerId one owned RESOURCE card (preferredFaceId), then deals 4 more random
 * candidates (excluding it) as a pending SELECT_RESOURCE_CARDS choice needing exactly 1 more pick to
 * reach the normal total of 2 (2026-08-15 debug-setup feature, for when only 1 of the 2 initial
 * RESOURCE cards was preselected -- see createInitialState's own doc for the 0/1/2-preselected split;
 * 3->4 on 2026-08-22 alongside dealResourceCandidates' own 4->5, so this still presents the same
 * 5-candidates total the normal path does). Mirrors grantResourceCards' direct-grant style for the
 * locked-in card, and dealResourceCandidates' pending-choice style for the rest -- see
 * chooseResourceCards' context.count for how the "pick 1, not 2" requirement is carried through to
 * resolution.
 */
function grantOneResourceCardAndDealRest(state, index, playerId, preferredFaceId) {
  const allIds = index.raw.RESOURCE.map((r) => r.ID);
  const inst = createCardInstance(preferredFaceId);
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  const player = state.players.find((p) => p.id === playerId);
  player.ownedCardPhysicalIds.push(inst.physicalId);
  const candidates = shuffle(state.rng, allIds.filter((id) => id !== preferredFaceId)).slice(0, 4);
  state.pendingChoices.push({
    id: nextChoiceId(),
    playerId,
    kind: 'SELECT_RESOURCE_CARDS',
    context: { candidates, count: 1 },
  });
}

// ---------------------------------------------------------------------------
// Step 7: start order
// ---------------------------------------------------------------------------

/**
 * turnOrder = ascending by (CON.START_ORDER + sum of the 2 kept RESOURCE
 * cards' START_ORDER); ties broken by DESCENDING CON.START_ORDER (2026-09-25,
 * per user request: "先行順が同じとき...制約カードの先攻順が大きいほうが先攻になるようにしてほしい" --
 * was ascending before this). Requires every player to already have
 * conPhysicalId set and exactly 2 owned RESOURCE cards (i.e. dealConCards() +
 * chooseResourceCards() for everyone).
 */
function computeStartOrder(state, index) {
  const scored = state.players.map((player) => {
    const conRow = getCardRow(index, `${player.conPhysicalId}A`); // START_ORDER is identical on both faces
    const resourceIds = player.ownedCardPhysicalIds.filter((id) => id.startsWith('R'));
    const resourceSum = resourceIds.reduce((sum, id) => sum + getCardRow(index, id).START_ORDER, 0);
    return { playerId: player.id, total: conRow.START_ORDER + resourceSum, conStartOrder: conRow.START_ORDER };
  });
  scored.sort((a, b) => a.total - b.total || b.conStartOrder - a.conStartOrder);
  state.turnOrder = scored.map((s) => s.playerId);
  return state.turnOrder;
}

// ---------------------------------------------------------------------------
// Round-1 onboarding actions (steps 9-12): JOB choice, CON face choice,
// initial resource receipt. Sequencing these per-player alongside first
// turns is the future turn-flow controller's job -- these are just the
// atomic building blocks it will call.
// ---------------------------------------------------------------------------

/**
 * Reveals 6 of the 12 independent JOB cards as a shared draft pool, shuffled and sliced (2026-10-13
 * revert of the 2026-10-11 A/B-pairing redesign -- see this file's own top-of-file doc on why: pairing
 * e.g. 神官/食料長官 onto one physical slot meant 祝福, which synergizes with either, was always the
 * better CON pick, starving 色欲 of ever being chosen). Players draft one card each from this pool, in
 * start-play order, during round-1 onboarding (see chooseJob()) -- with 6 slots and 4 players, 2 always
 * go undrafted. Call once, before the first player's onboarding.
 *
 * preferredFaceIds (optional, deduped, 2026-08-13 debug-setup feature): forces specific JOB ids into the
 * pool instead of a random draw, up to 6 of them; any remaining slots are filled randomly from the rest.
 * Who actually drafts which card out of the pool is still each player's own normal chooseJob() pick.
 * Every other caller passes no 3rd argument and sees identical (fully random) behavior to before.
 *
 * Reads the live JOB sheet (index.raw.JOB) rather than any hardcoded id list (2026-08-17 fix, per user
 * report: "開拓者出てきません テストゲームで選んでも出てきません" -- a hardcoded list silently excluding
 * a real face was exactly this class of bug) -- index is a required 2nd argument.
 *
 * state.lockedFaceIds (2026-10-11, per user spec: "ジョブはアンロックされていなければ必ず表面になる"):
 * a locked JOB id is simply excluded from the eligible pool entirely (no more "falls back to the A face"
 * concept now that every JOB id is independent) -- takes priority over the random pick but NOT over
 * preferredFaceIds, same as before: a debug-setup/tutorial caller asking for a specific id still gets it
 * even if that id happens to also be achievement-locked.
 */
// 配らないジョブ(データは残して配らない時に使う)。今は無し (2026-12-22: 建築家を宮廷人の番号JOB010に入れたので、宮廷人のデータは無い、
// per user「宮廷人の代わりに建築家入れました」→「宮廷人の番号を使う」)。
const RETIRED_JOB_FACE_IDS = [];
function dealJobPool(state, index, preferredFaceIds) {
  const allJobFaceIds = index.raw.JOB.map((r) => r.ID);
  const lockedFaceIds = state.lockedFaceIds || [];
  const preferred = [...new Set(preferredFaceIds || [])].filter((id) => allJobFaceIds.includes(id)).slice(0, 6);
  const eligible = allJobFaceIds.filter((id) => !preferred.includes(id) && !lockedFaceIds.includes(id) && !RETIRED_JOB_FACE_IDS.includes(id));
  state.jobPool = [...preferred, ...shuffle(state.rng, eligible)].slice(0, 6);
}

/** Drafts jobFaceId out of state.jobPool for playerId (must currently be in the pool). */
function chooseJob(state, index, playerId, jobFaceId) {
  const poolIndex = state.jobPool.indexOf(jobFaceId);
  if (poolIndex === -1) return { success: false, reason: 'NOT_IN_JOB_POOL' };
  state.jobPool.splice(poolIndex, 1);

  const player = state.players.find((p) => p.id === playerId);
  const inst = createCardInstance(jobFaceId);
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  player.ownedCardPhysicalIds.push(inst.physicalId);
  player.jobCardId = jobFaceId;
  const row = getCardRow(index, jobFaceId);
  const onceResult = runProgram(state, index, { playerId, sourcePhysicalId: inst.physicalId }, row.ONCE);
  if (row.NAME === '研究者') grantRevolutionaryBonusIfEarned(state, index, playerId);
  return onceResult;
}

/** JOB010/革命家's bespoke ONCE-equivalent (2026-08-21, per user's new INST text -- no DSL, same
 * "bespoke, NAME-matched" approach as board.hasWildcardDice/hasPioneerAbility/hasLandlordAbility):
 * "Bカード革命の兆し(B005A)をSHOPか山札から探して獲得する。革命の兆しがいずれかのプレイヤーに先に獲得
 * されていたならば、代わりに山札からJOBを3枚引きその中からJOBを選ぶ（選んだJOBが革命家を置き換える）"。
 * "革命の兆し" moved from B007A to B005A in the 2026-08-24 SHOP201-203 rework's card renumbering -- this
 * function's own literal ids were updated to match. Called from chooseJob right after JOB010's own
 * (empty) ONCE, so every one of chooseJob's existing callers gets this for free without their own
 * bookkeeping (confirmed via Explore agent: none of them inspect chooseJob's return value). No cost paid
 * either way -- this is a drafted bonus, not a build. */
function grantRevolutionaryBonusIfEarned(state, index, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (state.cards.B005.ownerId === null) {
    const shop = state.shops.NORMAL;
    const slotId = Object.keys(shop.slots).find((id) => shop.slots[id] === 'B005A');
    if (slotId) {
      shop.slots[slotId] = null;
      board.compactShop(state, 'NORMAL');
    } else {
      const drawIndex = shop.drawPile.indexOf('B005A');
      if (drawIndex !== -1) shop.drawPile.splice(drawIndex, 1);
      // If B005A is in neither the shop slots nor the draw pile, it must already be owned -- but that's
      // exactly the state.cards.B005.ownerId check above, so this branch is unreachable in practice.
    }
    const inst = createCardInstance('B005A');
    inst.ownerId = playerId;
    state.cards[inst.physicalId] = inst;
    player.ownedCardPhysicalIds.push(inst.physicalId);
    return;
  }

  // 研究が先に取られていた場合: 何も起きない(研究者はそのまま)。研究が取られた時に場(ジョブプール)の研究者を入れ替える
  // のは replaceResearcherIfResearchTaken (ターン終了時、2026-11-03に意図どおりに直した)。
}

/** 研究者 (2026-11-02; corrected 2026-11-03 per user「研究者がジョブにある時に 研究を いずれかのプレイヤーが とったら
 * そのプレイヤーの ターン終了後に研究者を 捨て札にして 新しいジョブ が一枚 代わりに増える」) -- about the JOB POOL (the
 * not-yet-drafted jobs), not a player's own job: called from turn-flow.endTurn at every turn end; if 研究者 is still in
 * state.jobPool and 研究(B005) now belongs to anyone, 研究者 leaves the pool (discarded) and 1 random JOB from the JOB
 * deck (never dealt before, not locked) takes its place in the pool. A player who already drafted 研究者 keeps it. */
function replaceResearcherIfResearchTaken(state, index) {
  const researchOwner = state.cards.B005 && state.cards.B005.ownerId;
  if (!researchOwner || !Array.isArray(state.jobPool)) return;
  const pos = state.jobPool.findIndex((id) => getCardRow(index, id).NAME === '研究者');
  if (pos === -1) return;
  const researcherId = state.jobPool[pos];
  const lockedFaceIds = state.lockedFaceIds || [];
  const deck = index.raw.JOB.map((r) => r.ID)
    .filter((id) => id !== researcherId && !state.jobPool.includes(id) && !state.cards[id] && !lockedFaceIds.includes(id) && !RETIRED_JOB_FACE_IDS.includes(id));
  if (deck.length === 0) { state.jobPool.splice(pos, 1); return; }
  state.jobPool[pos] = shuffle(state.rng, deck)[0];
}

/** Resolves a player's PICK_JOB_REPLACEMENT choice (see grantRevolutionaryBonusIfEarned's own doc):
 * chosenFaceId must be one of choice.context.candidates. The pick REPLACES 革命家(JOB007) entirely
 * (2026-08-21, per user decision; 革命家's own id is JOB007 as of the 2026-10-13 A/B-pairing revert, see
 * dealJobPool's own doc) -- the player's current JOB card is removed from their owned cards and its
 * state.cards entry released (ownerId: null, left in state rather than deleted, same convention as every
 * other card-removal in this codebase), then the new JOB is drafted via the same steps chooseJob itself
 * uses (own state.cards entry, ownedCardPhysicalIds, jobCardId, run its ONCE). Deliberately does not call
 * chooseJob() itself, since chosenFaceId is never in state.jobPool (this is a private 3-card draw, not
 * the shared pool -- see grantRevolutionaryBonusIfEarned's own doc) and chooseJob would reject that.
 * player.jobCardId and state.cards' own keys are the same plain JOB id now (no tier split) -- splitCardId
 * still bridges the two harmlessly (falls through to {physicalId: id, tier: null}), same pattern every
 * other untiered card's own card-removal code already uses. */
function resolveJobReplacementChoice(state, index, playerId, chosenFaceId) {
  const choiceIndex = state.pendingChoices.findIndex((c) => c.playerId === playerId && c.kind === 'PICK_JOB_REPLACEMENT');
  if (choiceIndex === -1) return { success: false, reason: 'NO_PENDING_CHOICE' };
  const choice = state.pendingChoices[choiceIndex];
  if (!choice.context.candidates.includes(chosenFaceId)) return { success: false, reason: 'INVALID_SELECTION' };

  const player = state.players.find((p) => p.id === playerId);
  const oldJobPhysicalId = splitCardId(player.jobCardId).physicalId;
  player.ownedCardPhysicalIds = player.ownedCardPhysicalIds.filter((id) => id !== oldJobPhysicalId);
  writableCard(state, oldJobPhysicalId).ownerId = null;

  const inst = createCardInstance(chosenFaceId);
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  player.ownedCardPhysicalIds.push(inst.physicalId);
  player.jobCardId = chosenFaceId;

  state.pendingChoices.splice(choiceIndex, 1);
  const row = getCardRow(index, chosenFaceId);
  const onceResult = runProgram(state, index, { playerId, sourcePhysicalId: inst.physicalId }, row.ONCE);
  return { success: true, onceResult };
}

/** @param {'A'|'B'} face
 *
 * state.lockedFaceIds (2026-10-11, per user spec: "制約とジョブの裏面" are achievement-gated) -- picking
 * a locked B face fails outright here, same FACE_LOCKED-shaped refusal every other setup choice function
 * in this file uses for an invalid pick (see resolveJobReplacementChoice's own NO_PENDING_CHOICE/
 * INVALID_SELECTION for the pattern). main.js is expected to also hide/disable the 裏面 button client-side
 * once locked, but this check is the actual rule enforcement -- never trust the UI alone.
 */
/** 権力者(JOB005)は、初期資源カード・性格カードで得る「権力」(赤〇/A)を「人脈」(Z)に変えて受け取る
 * (2027-01-01, per user のエクセル「初期資源カード性格カードの「権力」を「人脈」に変える」)。ジョブは性格・初期資源より先に
 * 決まるので、受け取る時にはもう分かっている。効果の文字(ADD(...)だけ)の A を Z に書き換えて実行する。 */
function powerBrokerInitialOnce(state, index, playerId, onceText) {
  const player = state.players.find((p) => p.id === playerId);
  const job = player && player.jobCardId ? getCardRow(index, player.jobCardId) : null;
  const text = String(onceText || '');
  if (!job || job.NAME !== '権力者' || !/^ADD\(.*\)$/.test(text.trim())) return onceText;
  return text.replace(/(^ADD\(|,)(\d*)A(?=[,)])/g, '$1$2Z');
}

function chooseConFace(state, index, playerId, face) {
  const player = state.players.find((p) => p.id === playerId);
  const faceId = `${player.conPhysicalId}${face}`;
  if ((state.lockedFaceIds || []).includes(faceId)) return { success: false, reason: 'FACE_LOCKED' };
  const inst = createCardInstance(faceId);
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  player.ownedCardPhysicalIds.push(inst.physicalId);
  player.conFace = face;
  const row = getCardRow(index, faceId);
  // 性格カードの効果も初期資源なので、すぐ後のreceiveInitialResourcesと同じ「同時」のまとまりにする (2026-11-21, per user
  // 百人隊長「初期資源は全部まとめて同時」: 例えば憤怒のADD(D)と資源カードのADD(wD)で両方出る)。
  const result = withGrantBatch(() => {
    player.initialGrantBatch = currentGrantBatchId();
    return runProgram(state, index, { playerId, sourcePhysicalId: inst.physicalId }, powerBrokerInitialOnce(state, index, playerId, row.ONCE));
  });
  // 憤怒/CON005B (2026-08-23, see executor.enforceWhiteDiceCap's own doc): CON is always chosen after
  // JOB during onboarding, so this is the only point a player's WHITE_DICE_CAP passive can newly turn on
  // -- e.g. 道化/JOB003's own ONCE already granted a real wD before this, which must now be discarded if
  // this pick was CON005B.
  enforceWhiteDiceCap(state, index, playerId);
  return result;
}

/** Runs the ONCE effect of both of the player's chosen RESOURCE cards (the "初期資源受取" step).
 *
 * A RESOURCE card's own printed VP (row.VP, e.g. R004's "2VP,Z") used to be counted ONLY at
 * scoring.computeFinalScore (via ownedCardRows' cardVp sum), the same "never actually granted live" way a
 * monument's own printed VP is -- meaning it silently sat in the player's total score with no visible
 * resource-panel change, unlike e.g. 孤児院's CHANGE(K,VP,n), whose VP gain shows up immediately as the
 * ordinary "VP" resource badge. 2026-09-23, per user request ("わかるように 初期資源のVPも バッジで表示さ
 * れるようにしてほしい") + explicit confirmation to accept the tradeoff this implies: this now grants that
 * VP the exact same LIVE way 孤児院 does (grantResourceAndEmitGet), so it shows as an ordinary VP-badge
 * increase right away instead of a silent total-score bump. Confirmed consequence (not a bug): this also
 * makes the initial resource card's VP subject to the same USAGE_FEE VP-escape mechanic every other live
 * VP grant already is (applyTurnEnd's own doc) -- i.e. it can now be spent down, even below 0, to cover an
 * unpayable usage fee, whereas before it was a score value nothing could ever touch. This also fires
 * executor.grantChefBonusIfEarned automatically (grantResourceAndEmitGet's own 'VP' branch), replacing
 * the old direct call this function used to make. scoring.js/evaluator.js's own cardVp sums now skip
 * RESOURCE-card ids specifically, since this VP is live-resource income now, not printed-card income --
 * counting both would double it. Runs once per owned RESOURCE card, right after that card's own ONCE
 * effect -- called by chooseConFace's caller only after chooseJob has already run, so player.jobCardId is
 * already set by this point (needed for the chef-bonus check inside grantResourceAndEmitGet). */
function receiveInitialResources(state, index, playerId) {
  // 初期資源は全部まとめて「同時に得た」扱い (2026-11-21, per user 百人隊長「初期資源は全部まとめて同時」) --
  // executor.withGrantBatchの説明を参照。
  const player = state.players.find((p) => p.id === playerId);
  const result = withGrantBatch(() => receiveInitialResourcesInBatch(state, index, playerId), player.initialGrantBatch);
  // 臆病の1R分: 性格を選んで初期資源を受け取ったところで、その時持っているダイス全部を-1 (1Rの「ラウンド開始時」)。
  applyCowardRoundStartDice(state, playerId);
  return result;
}

/** 臆病 (CON003B、今の名前は無知): ラウンド開始時すべてのダイス目を-1する(2027-01-01から-2) (2026-12-23, per user「臆病の能力を ラウンド開始時すべてのダイス目を-1する
 * にしたい」+ 回答: 1Rから / 色ダイスも白ダイスも。同日「ダイス目０になる」で1は0になる(0のダイスは店の通常/強化カードは取れない、
 * レベルアップはできる、モニュメントは必要ダイス目が0なら取れる -- どれも今の店/モニュメントの条件のまま)。前は「モニュメントの必要ダイス目+1」(2026-12-22)、その前は「別の
 * プレイヤーがモニュメントを獲得するまで不可」)。2R〜はturn-flow.rerollDiceForNextRoundで振り直した直後、1Rは性格を選んで初期資源を
 * 受け取った直後(receiveInitialResources)。その時に持っていて、まだ置いていないダイスだけ(途中で増えたダイスは対象外)。 */
const COWARD_CON_FACE_ID = 'CON003B';
function applyCowardRoundStartDice(state, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player || !player.ownedCardPhysicalIds.some((id) => state.cards[id] && state.cards[id].currentFaceId === COWARD_CON_FACE_ID)) return;
  for (const die of player.dice) {
    if (die.placedMapId !== null || die.passed || typeof die.value !== 'number') continue;
    // -1 -> -2 (2027-01-01, per user のエクセル「ラウンド開始時すべてのダイス目を-2する 1と2の目は0になる」)。0より下にはならない。
    // -2 -> 半分・端数切り上げ (2027-01-02, per user のエクセル「ラウンド開始時すべてのダイス目を半分にする（端数切り上げ）」)。1は1、6は3。
    die.value = Math.ceil(die.value / 2);
  }
}
function receiveInitialResourcesInBatch(state, index, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  const results = [];
  for (const physicalId of player.ownedCardPhysicalIds) {
    if (!physicalId.startsWith('R')) continue;
    const row = getCardRow(index, physicalId);
    results.push(runProgram(state, index, { playerId, sourcePhysicalId: physicalId }, powerBrokerInitialOnce(state, index, playerId, row.ONCE)));
    if (typeof row.VP === 'number' && row.VP > 0) {
      grantResourceAndEmitGet(state, index, { playerId, sourcePhysicalId: physicalId }, 'VP', row.VP);
    }
  }
  return results;
}

module.exports = {
  applyCowardRoundStartDice,
  createPlayers,
  prepareMaps,
  prepareShops,
  collectNormalShopFaceIds,
  rollInitialColorDice,
  dealConCards,
  dealResourceCandidates,
  redealResourceCandidates,
  chooseResourceCards,
  grantResourceCards,
  grantOneResourceCardAndDealRest,
  computeStartOrder,
  dealJobPool,
  chooseJob,
  resolveJobReplacementChoice,
  replaceResearcherIfResearchTaken,
  chooseConFace,
  receiveInitialResources,
};

})();
