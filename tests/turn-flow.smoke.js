/**
 * Integration smoke test: full setup -> round 1 (interleaved onboarding +
 * first turns for all 4 players) -> a couple of ordinary round-robin turns
 * -> forced round end -> round 2 start (dice reroll, special shop reveal).
 * Run: node tests/turn-flow.smoke.js
 */

'use strict';

const path = require('path');
const { loadGameData, buildDataIndex } = require('../src/data-loader');
const { createEmptyGameState, createMapState } = require('../src/game-state');
const setup = require('../src/setup');
const board = require('../src/board');
const turnFlow = require('../src/turn-flow');

const index = buildDataIndex(loadGameData(path.join(__dirname, '..', 'data', 'game.json')));

let passCount = 0;
let failCount = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`, ok ? '' : `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  if (ok) passCount++; else failCount++;
}
function assertTrue(label, cond) { check(label, !!cond, true); }

// Avoids MAP008/MAP009 (both ACTION=BUILD()) so this test doesn't also have to drive
// build-candidate selection -- BUILD/UPGRADE are already covered by board.smoke.js.
const NON_BUILD_MAP_IDS = Object.keys(index.raw.MAP.reduce((acc, r) => ({ ...acc, [r.ID]: true }), {})).filter(
  (id) => id !== 'MAP008' && id !== 'MAP009'
);

function placeFirstLegalDie(state, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  const die = player.dice.find((d) => d.placedMapId === null);
  if (!die) return null;
  for (const mapId of NON_BUILD_MAP_IDS) {
    const map = state.maps[mapId];
    const areaRow = require('../src/data-loader').getAreaRow(index, map.currentAreaId);
    const requirements = board.getSlotRequirements(areaRow);
    for (let slotIndex = 0; slotIndex < requirements.length; slotIndex++) {
      if (map.slots[slotIndex].length > 0) continue;
      const req = requirements[slotIndex];
      if (req !== 'ANY' && req !== die.value) continue;
      if (map.slots.some((occ) => occ.some((o) => o.value === die.value))) continue;
      const result = board.placeDice(state, index, { playerId }, die.id, mapId, slotIndex);
      if (result.success) return { mapId, slotIndex, result };
    }
  }
  return null;
}

function setupGame() {
  const state = createEmptyGameState('turn-flow-smoke');
  setup.createPlayers(state, ['Alice', 'Bob', 'Carol', 'Dan']);
  setup.prepareMaps(state, index);
  setup.prepareShops(state, index);
  setup.rollInitialColorDice(state);
  setup.dealConCards(state);
  setup.dealResourceCandidates(state, index);
  for (const player of state.players) {
    const choice = state.pendingChoices.find((c) => c.playerId === player.id);
    setup.chooseResourceCards(state, player.id, choice.context.candidates.slice(0, 2));
  }
  setup.computeStartOrder(state, index);
  return state;
}

const state = setupGame();

// ---------------------------------------------------------------------------
// Round 1: interleaved onboarding + first turn, in turnOrder
// ---------------------------------------------------------------------------
turnFlow.startRound(state);
check('startRound(1) sets round=1', state.round, 1);

setup.dealJobPool(state, index); // confirmed: 6 JOB cards revealed as a shared draft pool
check('dealJobPool reveals exactly 6 JOB cards', state.jobPool.length, 6);

for (let i = 0; i < state.turnOrder.length; i++) {
  const expectedPlayerId = state.turnOrder[i];

  const onboardingStep = turnFlow.getNextTurn(state);
  check(`getNextTurn() says ${expectedPlayerId} needs onboarding (turn ${i + 1}/4)`, onboardingStep, { type: 'ONBOARDING_NEEDED', playerId: expectedPlayerId, playerIndex: i });

  setup.chooseJob(state, index, expectedPlayerId, state.jobPool[0]); // draft in start-play order, confirmed
  setup.chooseConFace(state, index, expectedPlayerId, 'A');
  setup.receiveInitialResources(state, index, expectedPlayerId);

  const turnStep = turnFlow.getNextTurn(state);
  check(`After onboarding, getNextTurn() now says TURN for ${expectedPlayerId}`, turnStep, { type: 'TURN', playerId: expectedPlayerId, playerIndex: i });

  const placement = placeFirstLegalDie(state, expectedPlayerId);
  assertTrue(`${expectedPlayerId} found a legal first placement`, placement !== null);

  // Defensive K top-up (2026-10-15, added once M405 grew extraMonumentPool from 4 to 5 ids -- shifting
  // every subsequent RNG draw on this fixed seed, including which AREA placeFirstLegalDie happens to
  // land a non-owner on): this loop's own point is "onboarding + a first turn works end to end", not
  // "this specific seed never incurs a usage fee" -- a non-owner's placement can always owe a small
  // fee they can't yet afford this early in onboarding, unrelated to whatever's actually being tested
  // here. Grants exactly the owed amount (never more) only if canEndTurn is actually blocked by one.
  const gate = require('../src/executor').canEndTurn(state, index, expectedPlayerId);
  if (!gate.ok) {
    const feeViolation = gate.violations.find((v) => v.type === 'USAGE_FEE');
    if (feeViolation) state.players.find((p) => p.id === expectedPlayerId).resources.K += feeViolation.amount;
  }

  const endResult = turnFlow.endTurn(state, index, expectedPlayerId);
  check(`endTurn succeeds for ${expectedPlayerId}`, endResult.success, true);
}

// ---------------------------------------------------------------------------
// After all 4 have onboarded + taken turn 1, round-robin continues with no
// more onboarding (round 2 of dice-placement, still round 1 of the game).
// ---------------------------------------------------------------------------
{
  const next = turnFlow.getNextTurn(state);
  check('No more onboarding needed once all 4 players have jobs', next.type, 'TURN');
  check('Round-robin wrapped back to turnOrder[0]', next.playerId, state.turnOrder[0]);
}

// ---------------------------------------------------------------------------
// Usage-fee collection has no tap/round limit at all (2026-08-06, reversing the previous
// once-per-round-shared-tap rule -- see executor.collectUsageFee's own doc): collecting it doesn't
// block anything else, and it's immediately collectible again the instant more fee accrues, with no
// need to wait for a round boundary.
// ---------------------------------------------------------------------------
{
  const p0 = state.turnOrder[0];
  const player = state.players.find((p) => p.id === p0);
  const executor = require('../src/executor');
  state.maps['MAP001'].feeOwnerId = p0;
  state.maps['MAP001'].accumulatedFee = 2;
  const firstCollect = executor.collectUsageFee(state, index, { playerId: p0 }, 'MAP001');
  check('First collection succeeds', firstCollect, { success: true, amount: 2, resource: 'K' });
  const placement = placeFirstLegalDie(state, p0);
  assertTrue(`${p0} found a legal placement on their 2nd turn`, placement !== null);
  turnFlow.endTurn(state, index, p0);
  state.maps['MAP001'].accumulatedFee = 1; // more fee accrues after that endTurn, same round
  const secondCollect = executor.collectUsageFee(state, index, { playerId: p0 }, 'MAP001');
  check('Collects again the same round, no tap left over from the first collection', secondCollect, { success: true, amount: 1, resource: 'K' });
}

// ---------------------------------------------------------------------------
// Force the round to finish (place every remaining die directly -- the
// legal-placement search isn't guaranteed to succeed once slots fill up
// deep into a round, and that's not what this test is verifying) and check
// endRound()/startRound(2) integration: dice return, slots clear, free
// actions untap, special shop reveals, dice reroll.
// ---------------------------------------------------------------------------
const beforeDiceValues = state.players.map((p) => p.dice.map((d) => d.value));
for (const player of state.players) {
  for (const die of player.dice) die.placedMapId = die.placedMapId || 'MAP001'; // force-mark placed
}
check('isRoundOver() is true once every die is placed', turnFlow.isRoundOver(state), true);

turnFlow.endRound(state, index); // round 1 < 4 -> also bulk-rerolls every COLOR + in-hand WHITE die (confirmed rule)
assertTrue('endRound() returns every die to hand', state.players.every((p) => p.dice.every((d) => d.placedMapId === null)));
assertTrue('endRound() clears every map slot', Object.values(state.maps).every((m) => m.slots.every((occ) => occ.length === 0)));
{
  const p0 = state.turnOrder[0];
  check('endRound() untaps free actions (round-scoped reset)', state.players.find((p) => p.id === p0).freeActionTaps.A_K, false);
}
// SPECIAL (SHOP201-203) is visible from game start now (2026-08-24 rework -- see setup.prepareShops'
// own doc), so this just confirms endRound doesn't clear/hide it.
check('Special shop is still visible at the end of round 1 (endRound does not hide it)', Object.values(state.shops.SPECIAL.slots).filter(Boolean).length, 3);
const afterDiceValues = state.players.map((p) => p.dice.map((d) => d.value));
assertTrue('endRound() re-rolled at least one color die (astronomically unlikely all stayed identical)', JSON.stringify(beforeDiceValues) !== JSON.stringify(afterDiceValues));

turnFlow.startRound(state);
check('startRound(2) sets round=2', state.round, 2);
check('startRound(2) leaves the (already-visible) special shop untouched', Object.values(state.shops.SPECIAL.slots).filter(Boolean).length, 3);
check('startRound(2) itself does not touch dice (already rerolled at the previous endRound)', state.players.map((p) => p.dice.map((d) => d.value)), afterDiceValues);

// ---------------------------------------------------------------------------
// computeNextRoundTurnOrder: the user's worked example (2026-07-29) --
// castle placements in order Red, Green, Green, Red (P2=BLUE and P3=YELLOW
// never place there) should yield [Red, Green, <old order of the rest>].
// A GRANT_PLACE_ANYWHERE-forced placement into an occupied slot must NOT
// count toward this, even though the die is genuinely placed there.
// ---------------------------------------------------------------------------
{
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('castle-turn-order-smoke');
  setup.createPlayers(s, ['Red', 'Blue', 'Yellow', 'Green']); // P1=RED, P2=BLUE, P3=YELLOW, P4=GREEN
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index); // AREA008's ACTION=BUILD() needs shop state to resolve
  s.turnOrder = ['P1', 'P2', 'P3', 'P4']; // this round's (soon-to-be "previous round's") order
  // BZ (2026-08-04, per user feedback: "AREA008 009は建築完了出来ないときはダイスが置けません" --
  // castle placement now requires at least one AFFORDABLE candidate; a generous grant for both players
  // who place here covers whatever the cheapest candidate turns out to be, unrelated to what this test
  // is actually checking (turn-order recency).
  s.players.find((p) => p.id === 'P1').resources.BZ = 20;
  s.players.find((p) => p.id === 'P4').resources.BZ = 20;

  const giveCastleDie = (playerId, value) => {
    const die = require('../src/game-state').createDie(`${playerId}-${value}-${Math.random()}`, 'COLOR');
    die.value = value;
    s.players.find((p) => p.id === playerId).dice.push(die);
    return die;
  };

  const red1 = giveCastleDie('P1', 1);
  board.placeDice(s, index, { playerId: 'P1' }, red1.id, 'MAP008', 0);
  const green1 = giveCastleDie('P4', 2);
  board.placeDice(s, index, { playerId: 'P4' }, green1.id, 'MAP008', 1);
  const green2 = giveCastleDie('P4', 3);
  board.placeDice(s, index, { playerId: 'P4' }, green2.id, 'MAP008', 2);
  const red2 = giveCastleDie('P1', 4);
  board.placeDice(s, index, { playerId: 'P1' }, red2.id, 'MAP008', 3);

  const nextOrder = turnFlow.computeNextRoundTurnOrder(s);
  check('Castle sequence Red,Green,Green,Red -> [Red, Green, Blue, Yellow] (Red/Green by recency, Blue/Yellow keep prior relative order)', nextOrder, ['P1', 'P4', 'P2', 'P3']);
}
{
  // Eviction (2026-08-21, per user request, replacing the old "stacking" model): GRANT_PLACE_ANYWHERE
  // joining an occupied slot now discards the earlier occupant instead of piling on top of it -- "捨て
  // られたダイスはスタプレ順に影響を及ぼしたままで新しく置かれたダイスはスタプレ順に影響を及ぼさない".
  // turnOrder starts with Red (the player about to get evicted) LAST, so if Red's discarded turn-order
  // standing weren't preserved, Red would stay last -- proving this isn't just a coincidence of already
  // being first. Yellow places a genuine (non-evicting) die too, so the test also confirms a live
  // occupant and a discarded entry sort correctly against each other by seq.
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('castle-grant-place-anywhere-smoke');
  setup.createPlayers(s, ['Red', 'Blue', 'Yellow', 'Green']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P2', 'P3', 'P4', 'P1']; // Red (P1) starts LAST
  // BZ (see the previous block's comment on the new castle affordability gate).
  s.players.find((p) => p.id === 'P1').resources.BZ = 20;
  s.players.find((p) => p.id === 'P2').resources.BZ = 20;
  s.players.find((p) => p.id === 'P3').resources.BZ = 20;

  const gs = require('../src/game-state');
  const redDie = gs.createDie('red-1', 'COLOR');
  redDie.value = 1;
  s.players.find((p) => p.id === 'P1').dice.push(redDie);
  board.placeDice(s, index, { playerId: 'P1' }, redDie.id, 'MAP008', 0); // seq 1, Red's slot0

  const yellowDie = gs.createDie('yellow-1', 'COLOR');
  yellowDie.value = 2;
  s.players.find((p) => p.id === 'P3').dice.push(yellowDie);
  board.placeDice(s, index, { playerId: 'P3' }, yellowDie.id, 'MAP008', 1); // seq 2, Yellow's own fresh slot1

  const blueDie = gs.createDie('blue-1', 'COLOR');
  // 2026-11-14: same value as Red's -- a GRANT_PLACE_ANYWHERE die only evicts when it has no normal empty slot
  // (board.placeAnywhereAllowedSlots), and then only the leftmost occupied one (slot0).
  blueDie.value = 1;
  blueDie.placeAnywhereThisTurn = true; // simulates having tapped B001A/etc. this turn
  s.players.find((p) => p.id === 'P2').dice.push(blueDie);
  const forced = board.placeDice(s, index, { playerId: 'P2' }, blueDie.id, 'MAP008', 0); // evicts Red from slot0
  check('GRANT_PLACE_ANYWHERE lets Blue evict Red from Red\'s occupied castle slot', forced.success, true);
  check('...only Blue (the new occupant) sits in slot0 now, not both', s.maps['MAP008'].slots[0].map((o) => o.dieId), [blueDie.id]);
  check('...Red\'s own die still points at MAP008, so it returns to hand normally at round end', redDie.placedMapId, 'MAP008');

  const nextOrder = turnFlow.computeNextRoundTurnOrder(s);
  // Yellow (seq 2, still a live occupant) outranks Red (seq 1, now only a discarded entry) -- Red still
  // beats Blue/Green (seq -- neither ever counted), and Blue's forced placement does NOT count for turn
  // order at all (only Red's ORIGINAL placement, now discarded but still credited, and Yellow's do).
  check('Evicted Red keeps influencing next round\'s turn order (moves up from last to 2nd, behind Yellow)', nextOrder, ['P3', 'P1', 'P2', 'P4']);
}
{
  // Eviction's other half (2026-08-21, per user request: "捨てられたダイスが色ダイスであればラウンドで
  // 戻ってくる") -- endRound() is never told about an eviction directly; it just walks player.dice by
  // placedMapId as it always has (see that function's own doc). This confirms evictSlotOccupants really
  // does leave that field alone: an evicted COLOR die comes back to hand and gets rerolled exactly like
  // any other placed color die, and an evicted WHITE die is discarded exactly like any other placed one.
  const { createEmptyGameState: freshEmptyState, createDie } = require('../src/game-state');
  const s = freshEmptyState('eviction-round-end-smoke');
  setup.createPlayers(s, ['Red', 'Blue', 'Yellow', 'Green']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.players.find((p) => p.id === 'P1').resources.BZ = 20;
  s.players.find((p) => p.id === 'P2').resources.BZ = 20;

  const redColorDie = createDie('red-color-1', 'COLOR');
  redColorDie.value = 1;
  s.players.find((p) => p.id === 'P1').dice.push(redColorDie);
  board.placeDice(s, index, { playerId: 'P1' }, redColorDie.id, 'MAP008', 0);

  const redWhiteDie = createDie('red-white-1', 'WHITE');
  redWhiteDie.value = 1; // same value (2026-11-14: needed to evict, see board.placeAnywhereAllowedSlots)
  redWhiteDie.placeAnywhereThisTurn = true; // joins Red's own slot0, evicting redColorDie
  s.players.find((p) => p.id === 'P1').dice.push(redWhiteDie);
  board.placeDice(s, index, { playerId: 'P1' }, redWhiteDie.id, 'MAP008', 0);
  check('Red\'s own wD evicts Red\'s own color die from slot0', s.maps['MAP008'].slots[0].map((o) => o.dieId), [redWhiteDie.id]);

  const blueColorDie = createDie('blue-color-1', 'COLOR');
  blueColorDie.value = 1; // same value (2026-11-14: needed to evict)
  blueColorDie.placeAnywhereThisTurn = true; // evicts redWhiteDie from slot0
  s.players.find((p) => p.id === 'P2').dice.push(blueColorDie);
  board.placeDice(s, index, { playerId: 'P2' }, blueColorDie.id, 'MAP008', 0);
  check('Blue then evicts Red\'s wD from that same slot0', s.maps['MAP008'].slots[0].map((o) => o.dieId), [blueColorDie.id]);

  turnFlow.endRound(s, index);
  const redDiceAfter = s.players.find((p) => p.id === 'P1').dice;
  check('Evicted COLOR die returns to Red\'s hand at round end, unplaced', redDiceAfter.some((d) => d.id === redColorDie.id && d.placedMapId === null), true);
  check('Evicted WHITE die is discarded at round end, same as any other placed wD', redDiceAfter.some((d) => d.id === redWhiteDie.id), false);
}

// ---------------------------------------------------------------------------
// Unused color dice auto-resolve to 3K at round end (confirmed 2026-07-29):
// a die the player never placed this round is NOT just left alone -- it
// grants 3K, which is what makes it "used" and thus eligible for the same
// collection+reroll as an actually-placed die. Round 4 still grants the 3K
// (only the *reroll* is skipped in round 4, not this fallback).
// ---------------------------------------------------------------------------
{
  const { createEmptyGameState: freshEmptyState, createDie: freshDie } = require('../src/game-state');
  const s = freshEmptyState('unused-die-3k-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 1;

  const placedDie = freshDie('placed-1', 'COLOR');
  placedDie.value = 3;
  const unusedDie = freshDie('unused-1', 'COLOR');
  unusedDie.value = 5;
  s.players[0].dice.push(placedDie, unusedDie);
  placedDie.placedMapId = 'MAP001'; // simulate having actually been placed this round; unusedDie was not

  const beforeK = s.players[0].resources.K;
  turnFlow.endRound(s, index);
  check('An unused color die grants its owner 3K at round end', s.players[0].resources.K, beforeK + 3);
  check('A die that WAS placed grants nothing extra', s.players[0].dice.length, 2); // (no die was removed/duplicated)
  assertTrue('Both dice are collected (back in hand) after endRound', s.players[0].dice.every((d) => d.placedMapId === null));
}
{
  // Round 4: the 3K fallback still applies even though the reroll itself is skipped.
  const { createEmptyGameState: freshEmptyState, createDie: freshDie } = require('../src/game-state');
  const s = freshEmptyState('unused-die-3k-round4-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 4;
  const unusedDie = freshDie('unused-r4', 'COLOR');
  unusedDie.value = 2;
  s.players[0].dice.push(unusedDie);

  const beforeK = s.players[0].resources.K;
  const valueBefore = unusedDie.value;
  turnFlow.endRound(s, index);
  check('Round 4: unused color die still grants 3K', s.players[0].resources.K, beforeK + 3);
  check('Round 4: but the die itself is NOT rerolled (confirmed exception)', unusedDie.value, valueBefore);
}

// ---------------------------------------------------------------------------
// A placed WHITE die is disposable (confirmed 2026-08-09, per user feedback: "wDは一度SLOTに置かれた
// ら回収されない使い捨てのダイスに変更してください"): once actually placed this round it is discarded
// for good at endRound rather than returned to hand -- unlike a COLOR die (still returned/rerolled,
// see above) or a WHITE die merely passed on / never placed this round (untouched, stays in hand).
// ---------------------------------------------------------------------------
{
  const { createEmptyGameState: freshEmptyState, createDie: freshDie } = require('../src/game-state');
  const s = freshEmptyState('disposable-white-die-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 1;

  const placedWhite = freshDie('placed-white-1', 'WHITE');
  placedWhite.value = 4;
  placedWhite.placedMapId = 'MAP001'; // simulate having actually been placed this round
  const untouchedWhite = freshDie('untouched-white-1', 'WHITE');
  untouchedWhite.value = 6; // never placed, still in hand
  const passedWhite = freshDie('passed-white-1', 'WHITE');
  passedWhite.value = 2;
  passedWhite.passed = true; // opted out this round without ever occupying a SLOT
  s.players[0].dice.push(placedWhite, untouchedWhite, passedWhite);

  turnFlow.endRound(s, index);
  const remaining = s.players[0].dice;
  check('The placed white die is gone for good (not returned to hand)', remaining.some((d) => d.id === 'placed-white-1'), false);
  check('Only the 2 non-placed white dice remain', remaining.length, 2);
  const untouchedAfter = remaining.find((d) => d.id === 'untouched-white-1').value;
  assertTrue('The untouched white die was rerolled to a valid die value (round 1 < 4, per the INST rule)', untouchedAfter >= 1 && untouchedAfter <= 6);
  const passedAfter = remaining.find((d) => d.id === 'passed-white-1');
  check('The merely-passed white die stayed in hand', !!passedAfter, true);
  check('...and is no longer marked passed (placeable again next round)', passedAfter.passed, false);
}

// ---------------------------------------------------------------------------
// endRound untaps every card, not just free actions (2026-08-01 fix, per user feedback: "ラウンド終了
// 時ダイスを回収するときに全てのカードはUNTAPします" -- previously only free actions were untapped
// here, so a card with no TURNEND=UNTAP() of its own, e.g. C004A's bare TAP=ADD(K), stayed tapped
// forever after a single use instead of being usable again every round).
// ---------------------------------------------------------------------------
{
  const { createEmptyGameState: freshEmptyState, createCardInstance } = require('../src/game-state');
  const s = freshEmptyState('untap-all-cards-smoke');
  setup.createPlayers(s, ['Alice', 'Bob']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);

  const inst = createCardInstance('C004A'); // TAP=ADD(K), no TURNEND of its own
  inst.ownerId = 'P1';
  inst.tapped = true;
  s.cards[inst.physicalId] = inst;
  s.players[0].ownedCardPhysicalIds.push(inst.physicalId);

  turnFlow.endRound(s, index);
  check('endRound untaps a card with no TURNEND=UNTAP() of its own (e.g. C004A)', s.cards[inst.physicalId].tapped, false);
}

// ---------------------------------------------------------------------------
// A passed die (2026-08-03, see board.passDie) counts as resolved for isRoundOver/getNextTurn the same
// way a placed one does, without ever being placed -- and still gets endRound's unused-color-die 3K,
// and gets un-passed (passable/placeable again) at the next round's reset.
// ---------------------------------------------------------------------------
{
  const { createEmptyGameState: freshEmptyState, createDie } = require('../src/game-state');
  const s = freshEmptyState('pass-die-smoke');
  setup.createPlayers(s, ['Alice', 'Bob']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1', 'P2'];
  s.round = 1;
  const p1 = s.players.find((p) => p.id === 'P1');
  const p2 = s.players.find((p) => p.id === 'P2');
  const die = createDie('pass-test-die', 'COLOR');
  die.value = 4;
  p1.dice.push(die);
  p1.jobCardId = 'JOB001'; // finished onboarding, so getNextTurn reports TURN not ONBOARDING_NEEDED

  check('isRoundOver is false while the die is still unplaced/unpassed', turnFlow.isRoundOver(s), false);
  check('getNextTurn reports P1s real TURN', turnFlow.getNextTurn(s), { type: 'TURN', playerId: 'P1', playerIndex: 0 });

  const before = p1.resources.K || 0;
  board.passDie(s, index, { playerId: 'P1' }, die.id);
  check('isRoundOver is now true (the passed die counts as resolved)', turnFlow.isRoundOver(s), true);
  check('getNextTurn now reports ROUND_OVER, skipping P1 entirely', turnFlow.getNextTurn(s), { type: 'ROUND_OVER' });

  turnFlow.endRound(s, index);
  check('endRound grants 3K for the passed (unused) color die, same as a genuinely-unplaced one', p1.resources.K, before + 3);
  check('endRound un-passes the die (placeable again next round)', p1.dice.find((d) => d.id === die.id).passed, false);
}

// ---------------------------------------------------------------------------
// 研究者 (2026-11-03, per user's intended rule「研究者がジョブにある時に 研究を いずれかのプレイヤーが とったら そのプレイヤーの
// ターン終了後に研究者を 捨て札にして 新しいジョブ が一枚 代わりに増える」) -- about the JOB POOL: at turn end, if 研究 is owned
// and 研究者 is still in state.jobPool, it is replaced in the pool by a new JOB. A player who already holds 研究者 keeps it.
// ---------------------------------------------------------------------------
{
  const { createEmptyGameState: freshEmptyState, createCardInstance } = require('../src/game-state');
  const s = freshEmptyState('researcher-pool-smoke');
  setup.createPlayers(s, ['Alice', 'Bob']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1', 'P2'];
  const researcherId = index.raw.JOB.find((r) => r.NAME === '研究者').ID;
  s.jobPool = ['JOB001', researcherId, 'JOB003'];
  turnFlow.endTurn(s, index, 'P1');
  check('研究者 stays in the pool while nobody owns 研究', s.jobPool.includes(researcherId), true);
  const research = createCardInstance('B005A');
  research.ownerId = 'P2';
  s.cards[research.physicalId] = research;
  s.players[1].ownedCardPhysicalIds.push(research.physicalId);
  turnFlow.endTurn(s, index, 'P2');
  check('研究を取られたターン終了時、研究者は場から外れる', s.jobPool.includes(researcherId), false);
  check('...代わりに新しいジョブが1枚 (場の枚数はそのまま)', s.jobPool.length, 3);
  check('...同じ位置に入る', s.jobPool[1] !== researcherId && !!s.jobPool[1], true);
}

// ---------------------------------------------------------------------------
// 晩餐会(物理id M401->M403、2026-10-13の宝物庫追加に伴うモニュメント再編で移動) auto-convert-to-K=9
// (cap also lowered from 10 to 9 in the same re-numbering) at real GAME_END (2026-09-14, per user
// request: "晩餐会を持っているときにゲームエンドしたとき A→KやZ→Kなどをk=9まで自動でやるようにして
// ほしい") -- endRound's own round>=4 GAME_END branch now tops up K to 9 (never past it) for every
// player owning M403, converting A/B/C/Z via board.planFeeConversion's own "most-plentiful-of-ABC
// first, then Z" ordering.
// ---------------------------------------------------------------------------
function giveM403(s, playerId) {
  const { createCardInstance } = require('../src/game-state');
  const inst = createCardInstance('M403');
  inst.ownerId = playerId;
  s.cards[inst.physicalId] = inst;
  s.players.find((p) => p.id === playerId).ownedCardPhysicalIds.push(inst.physicalId);
}
{
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('m403-autoconvert-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 4;
  giveM403(s, 'P1');
  const p1 = s.players[0];
  p1.resources.K = 3;
  p1.resources.A = 2;
  p1.resources.B = 1;
  const cap = Number(/,(\d+)\)$/.exec(require('../src/data-loader').getCardRow(index, 'M403').PASSIVE)[1]); // 晩餐会のMAX(データから読む)
  p1.resources.C = cap; // most plentiful of A/B/C -- planFeeConversion prefers this first (Cだけで足りる数にしておく)
  p1.resources.Z = 5;
  turnFlow.endRound(s, index);
  check('M403 owner auto-converts up to K=晩餐会 MAX (read from data), preferring the most-plentiful ABC first (C)', [p1.resources.K, p1.resources.C], [cap, cap - (cap - 3)]);
  check('...leaving A/B/Z untouched once C alone covered the shortfall', [p1.resources.A, p1.resources.B, p1.resources.Z], [2, 1, 5]);
}
{
  // Not enough A/B/C/Z combined to fully reach 9 -- converts everything available, still falls short.
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('m403-autoconvert-shortfall-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 4;
  giveM403(s, 'P1');
  const p1 = s.players[0];
  p1.resources.K = 2;
  p1.resources.A = 1;
  p1.resources.Z = 3;
  turnFlow.endRound(s, index);
  check('Converts every available A/B/C/Z even when still short of 9', [p1.resources.K, p1.resources.A, p1.resources.Z], [6, 0, 0]);
}
{
  // Already at/above 9 -- no conversion happens at all (nothing to gain, nothing touched).
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('m403-autoconvert-already-enough-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 4;
  giveM403(s, 'P1');
  const p1 = s.players[0];
  const capK = Number(/,(\d+)\)$/.exec(require('../src/data-loader').getCardRow(index, 'M403').PASSIVE)[1]) + 2; // 晩餐会のMAX(データから読む)より多い〇
  p1.resources.K = capK;
  p1.resources.A = 5;
  turnFlow.endRound(s, index);
  check('K already at/above the cap -- no conversion, A left untouched', [p1.resources.K, p1.resources.A], [capK, 5]);
}
{
  // A player who does NOT own M403 never gets auto-converted, even at round 4 GAME_END.
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('m403-autoconvert-not-owned-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 4;
  const p1 = s.players[0];
  p1.resources.K = 2;
  p1.resources.A = 5;
  turnFlow.endRound(s, index);
  check('No M403 -> no auto-conversion at all', [p1.resources.K, p1.resources.A], [2, 5]);
}
{
  // Before round 4 (no real GAME_END yet), owning M403 triggers no conversion either.
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('m403-autoconvert-not-round4-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1'];
  s.round = 2;
  giveM403(s, 'P1');
  const p1 = s.players[0];
  p1.resources.K = 2;
  p1.resources.A = 5;
  turnFlow.endRound(s, index);
  check('Round < 4 (no real game end yet) -- no auto-conversion', [p1.resources.K, p1.resources.A], [2, 5]);
}

{
  // Round 4 special rule (2026-10-14, per user request): SHOP201-203 gets entirely emptied (both its
  // 3 visible slots and its own remaining drawPile) and immediately refilled with whatever's left of
  // state.extraMonumentPool, all at once -- unlike the ordinary one-per-endTurn dribble
  // revealExtraMonumentsIfAnyShopEmptied does elsewhere in the game.
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('round4-special-shop-smoke');
  setup.createPlayers(s, ['Alice']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  const poolBefore = [...s.extraMonumentPool];
  const specialDrawPileBefore = [...s.shops.SPECIAL.drawPile];
  check('Extra monument pool has something to reveal before round 4', poolBefore.length > 0, true);
  check('SPECIAL shop still has its own undrawn cards before round 4', specialDrawPileBefore.length > 0, true);

  s.round = 3;
  turnFlow.startRound(s);
  check('startRound crossing into round 4 sets round=4', s.round, 4);
  check('SPECIAL shop drawPile no longer holds any of its own original cards', s.shops.SPECIAL.drawPile.every((id) => !specialDrawPileBefore.includes(id)), true);
  const filledSlots = Object.values(s.shops.SPECIAL.slots).filter(Boolean);
  check('Every now-filled SPECIAL slot holds an extra monument (M4xx) from the pre-round-4 pool', filledSlots.every((id) => poolBefore.includes(id)), true);
  check('extraMonumentPool shrank by exactly however many slots got filled', s.extraMonumentPool.length, poolBefore.length - filledSlots.length);
}

{
  // 心配 (CON006A, 2026-11-02, per user INST「ターン終了時〇がないと-1VP」): own turn end, K judged after fees.
  const { createEmptyGameState: freshEmptyState, createCardInstance } = require('../src/game-state');
  const s = freshEmptyState('worry-smoke');
  setup.createPlayers(s, ['Alice', 'Bob']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1', 'P2'];
  const p1 = s.players[0];
  const con = createCardInstance('CON006A');
  con.ownerId = 'P1';
  s.cards[con.physicalId] = con;
  p1.ownedCardPhysicalIds.push(con.physicalId);
  p1.resources.K = 0; p1.resources.VP = 5;
  turnFlow.endTurn(s, index, 'P1');
  check('心配: 0K at own turn end -> -1VP', p1.resources.VP, 4);
  p1.resources.K = 2;
  turnFlow.endTurn(s, index, 'P2');
  turnFlow.endTurn(s, index, 'P1');
  check('心配: with K left -> no penalty', p1.resources.VP, 4);
  check('心配: penalty recorded in liveConVpPenalty (人生の性格/AIDATA)', p1.liveConVpPenalty, -1);
  // 心配 + パンとサーカス (2026-11-27, QA「心配はパンとサーカスで変換する前に判定します」): パンとサーカスで〇が0になっても-1VPされない。
  const { createCardInstance: mkCard } = require('../src/game-state');
  const bread = mkCard('B301B');
  bread.ownerId = 'P1';
  s.cards[bread.physicalId] = bread;
  p1.ownedCardPhysicalIds.push(bread.physicalId);
  p1.resources = { ...p1.resources, K: 2, A: 0, B: 0, C: 0, Z: 0, VP: 10 };
  turnFlow.endTurn(s, index, 'P2');
  turnFlow.endTurn(s, index, 'P1');
  check('心配+パンとサーカス: 〇2→2VP, 〇0 but no -1VP', [p1.resources.K, p1.resources.VP], [0, 12]);
  p1.resources = { ...p1.resources, K: 0, A: 2, VP: 10 };
  turnFlow.endTurn(s, index, 'P2');
  turnFlow.endTurn(s, index, 'P1');
  check('心配+パンとサーカス: 〇0・赤〇2 -> 赤〇1を〇に自動変換して-1VPなし、2VP', [p1.resources.K, p1.resources.A, p1.resources.VP], [0, 0, 12]);
  p1.resources = { ...p1.resources, K: 0, A: 1, VP: 10 };
  turnFlow.endTurn(s, index, 'P2');
  turnFlow.endTurn(s, index, 'P1');
  check('心配+パンとサーカス: 〇0・赤〇1 -> 1VP、-1VPなし', [p1.resources.A, p1.resources.VP], [0, 11]);
  p1.resources = { ...p1.resources, K: 0, A: 0, B: 0, C: 0, Z: 0, VP: 10 };
  turnFlow.endTurn(s, index, 'P2');
  turnFlow.endTurn(s, index, 'P1');
  check('心配+パンとサーカス: 資源なし -> -1VP', p1.resources.VP, 9);
}

// ゲーム終了時、すべてのエリアにたまっている使用料を支配している人が自動で回収する (2026-12-28)。
{
  const { createEmptyGameState: freshEmptyState } = require('../src/game-state');
  const s = freshEmptyState('game-end-fee-collect-smoke');
  setup.createPlayers(s, ['Alice', 'Bob']);
  setup.prepareMaps(s, index);
  setup.prepareShops(s, index);
  s.turnOrder = ['P1', 'P2'];
  s.round = 4;
  const [mapA, mapB] = Object.keys(s.maps).slice(0, 2);
  s.maps[mapA].feeOwnerId = 'P1'; s.maps[mapA].accumulatedFee = 3; s.maps[mapA].accumulatedFeeResource = 'K';
  s.maps[mapB].feeOwnerId = 'P2'; s.maps[mapB].accumulatedFee = 2; s.maps[mapB].accumulatedFeeResource = 'VP';
  const k0 = s.players[0].resources.K || 0;
  const vp0 = s.players[1].resources.VP || 0;
  turnFlow.endRound(s, index);
  check('GAME_END reached', s.phase, 'GAME_END');
  check('Game end auto-collects every area fee to its owner (K to P1, VP to P2)', [(s.players[0].resources.K || 0) - k0, (s.players[1].resources.VP || 0) - vp0], [3, 2]);
  check('...and clears the areas', [s.maps[mapA].accumulatedFee, s.maps[mapB].accumulatedFee], [0, 0]);
}

console.log(`\n${passCount} passed, ${failCount} failed`);
process.exit(failCount > 0 ? 1 : 0);
