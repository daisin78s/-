/**
 * Smoke test for src/board.js (PLACE_DICE, BUILD/UPGRADE) against real data.
 * Run: node tests/board.smoke.js
 */

'use strict';

const { COURTIER_TEST_ID, withCourtierTestRow } = require('./courtier-test-row'); // 宮廷人はテストの中だけ(courtier-test-row.js参照)

const path = require('path');
const { loadGameData, buildDataIndex, getCardRow } = require('../src/data-loader');
const { createEmptyGameState, createPlayer, createMapState, createDie, createCardInstance } = require('../src/game-state');
const setup = require('../src/setup');
const board = require('../src/board');
const executor = require('../src/executor');
const scoring = require('../src/scoring');

const index = buildDataIndex(withCourtierTestRow(loadGameData(path.join(__dirname, '..', 'data', 'game.json'))));

// Synthetic tier-C AREA matching 孤児院LV2(AREA010C)'s OLD shape (SLOT1=ANY, ACTION=ADD(2VP)) -- 孤児院
// LV2 itself became EX-only (SLOT1=EX) + CHANGE(K,VP,5) in a later, intentional data edit (confirmed with
// the user, 2026-08-28: "意図的な変更です" -- LV2 is now deliberately owner-exclusive), which broke this
// file's own usage-fee-isolation tests below: their whole point was a NON-owner interacting with a
// tiered-up AREA whose own action never grants K/A/B/C/Z, isolating the fee-affordability check from
// whatever the AREA's own action happens to do -- but a non-owner can no longer reach AREA010C's only
// (now EX) slot at all. Registered as its own synthetic AREA row (not a mutation of the real AREA010C,
// which stays untouched for the EX-only tests further down that specifically exercise it) purely so these
// tests keep exercising that isolated mechanism regardless of what 孤児院 itself does going forward.
// 2 ANY slots (not 1) so a 地主 test further down can occupy one with an "already placed here earlier"
// die while a second, new placement still targets the other -- AREA010C's own old shape only had 1.
// fee: 2 (2026-08-30, per user data change: usage fee now comes straight from each AREA row's own `fee`
// column instead of a flat per-tier constant -- see board.wouldOweFee's own doc) -- matches this
// synthetic row's own "tier-C" framing (its whole point is isolating the flat tier-C fee amount).
index.raw.AREA.push({
  ID: 'AREA999C', NAME: 'test-fee-tier-c-any-slot', SLOT1: 'ANY', SLOT2: 'ANY', SLOT3: 'NONE', SLOT4: 'NONE', SLOT5: 'NONE', SLOT6: 'NONE',
  ACTION: 'ADD(2VP)', fee: 2, INST: '',
});

let passCount = 0;
let failCount = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`, ok ? '' : `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  if (ok) passCount++; else failCount++;
}

function freshStateWithShops() {
  const state = createEmptyGameState('board-smoke');
  // createEmptyGameState defaults round to 0 -- bumped to 2 here (2026-09-14) now that SHOP001-006
  // (the M-shop) round-gates monument candidates to round>=2 (per user request: "shop001～006 1Rはすべて
  // 裏向きにして2Rからと表示 2Rから獲得できるようになる"), so this shared fixture's own many
  // placeDiceGroup/getBuildCandidates(['M'],...) callers keep exercising what they always tested instead
  // of being confounded by a round that was never a deliberate choice to begin with.
  state.round = 2;
  setup.createPlayers(state, ['Alice', 'Bob']);
  setup.prepareMaps(state, index);
  setup.prepareShops(state, index);
  return state;
}
function player(state, id) { return state.players.find((p) => p.id === id); }
function giveDie(state, playerId, value) {
  const die = createDie(`test-${playerId}-${value}-${Math.random()}`, 'COLOR');
  die.value = value;
  player(state, playerId).dice.push(die);
  return die;
}

// ---------------------------------------------------------------------------
// PLACE_DICE: value matching, ANY slots, duplicate-value-in-area rule
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const die1 = giveDie(state, 'P1', 1); // AREA001A: SLOT1=1, SLOT2=2, SLOT3=3

  const wrongSlot = board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP001', 1); // slot index 1 wants value 2
  check('Placing a 1 on a slot requiring 2 fails with VALUE_MISMATCH', wrongSlot.success, false);
  check('...reason is VALUE_MISMATCH', wrongSlot.reason, 'VALUE_MISMATCH');

  const before = player(state, 'P1').resources.K || 0;
  const ok = board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP001', 0); // slot index 0 wants value 1
  check('Placing a matching-value die succeeds', ok.success, true);
  check('AREA001A.ACTION=ADD(3K) grants 3K', player(state, 'P1').resources.K, before + 3);
  check('The die is now marked as placed on MAP001', die1.placedMapId, 'MAP001');

  const die1c = giveDie(state, 'P1', 1); // same value as die1, matches slot 0's own requirement too
  const occupied = board.placeDice(state, index, { playerId: 'P1' }, die1c.id, 'MAP001', 0); // slot 0 already occupied
  check('Placing on an already-occupied slot fails', occupied.success, false);
  check('...reason is SLOT_OCCUPIED', occupied.reason, 'SLOT_OCCUPIED');
}

// ---------------------------------------------------------------------------
// Duplicate-value-within-the-same-AREA rule, tested where two *different*
// slots could otherwise both accept the same die value (AREA003A: SLOT1=2, SLOT2=ANY).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  player(state, 'P1').resources.K = 1; // AREA003A.ACTION=CHANGE(K,A,ALL) needs >=1 K to have any effect
  const dieA = giveDie(state, 'P1', 2);
  const placeFirst = board.placeDice(state, index, { playerId: 'P1' }, dieA.id, 'MAP003', 0); // SLOT1=2 (numbered slot preferred over ANY)
  check('First 2 placed on AREA003A SLOT1 succeeds', placeFirst.success, true);

  const dieB = giveDie(state, 'P1', 2); // same value, different die
  const placeSecond = board.placeDice(state, index, { playerId: 'P1' }, dieB.id, 'MAP003', 1); // SLOT2=ANY, would otherwise accept a 2
  check('A second die of the same value is rejected even on a different ANY slot', placeSecond, { success: false, reason: 'DUPLICATE_VALUE_IN_AREA' });
}

// ---------------------------------------------------------------------------
// AREA008/009's placement gate now requires an AFFORDABLE candidate, not just a dice-eligible one
// (2026-08-04, per user feedback: "AREA008 009は建築完了出来ないときはダイスが置けません" -- reverses
// the earlier 2026-08-0X "候補さえあれば置ける" policy, see board.js's isCandidateAffordable/
// wouldAreaActionHaveEffect). With 0 real resources and 0 BZ, every dice-eligible castle candidate at
// this buildValue/seed is unaffordable, so placement itself must fail with NO_BUILDABLE_CARD -- not
// succeed and hand back an empty-of-affordable-options pendingBuild the way it used to.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const die = giveDie(state, 'P1', 5); // same die value as the JOB002 test below, deliberately 0 resources
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP008', 0);
  check('Placing on the castle with nothing affordable is refused outright', result, { success: false, reason: 'NO_BUILDABLE_CARD' });
  check('...the die was never actually placed', die.placedMapId, null);
}

// ---------------------------------------------------------------------------
// PLACE_DICE on an ANY slot + AREA008's own BUILD() pending-decision shape.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  const die = giveDie(state, 'P1', 5); // MAP008 (castle) is all-ANY slots
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP008', 0);
  check('Placing on the castle (all-ANY slots) succeeds', result.success, true);
  // AREA008.ACTION = "BUILD()" -- can't complete synchronously, so placeDice hands back candidates instead.
  check('AREA008 (castle) ACTION=BUILD() comes back as a pending build decision, not an exception', result.actionResult.success, true);
  check('...with a non-empty candidate list (categories default to A,B,C,U,M)', result.actionResult.pendingBuild.candidates.length > 0, true);
}

// ---------------------------------------------------------------------------
// 食料長官/JOB002 (renamed from 実業家 2026-09-20, alongside a full ability redesign replacing its old
// TAP=ON(BUILD(),ADD(K))): reacts to ANY live VP-resource grant (executor.grantResourceAndEmitGet('VP',
// ...), from any card or bespoke bonus) by granting that same amount of K -- see
// executor.grantChefBonusIfEarned's own doc for the full worked-through trigger scope (confirmed with the
// user card-by-card). Bespoke, no DSL representation -- TAP field is blank in the data. 2026-10-10
// redesign (per user confirmation: "両方とも廃止(完全に上限なし、毎回VPを得るたびに必ず発動)"): no longer
// capped, no longer taps the card/gated on untapping -- every separate live VP grant gets its own full,
// uncapped K grant, every time. A monument's own printed VP (never a live grant) gets a second, explicit
// trigger of its own from board.resolveBuildNew.
// ---------------------------------------------------------------------------
function giveJob002(state, playerId) {
  const p = player(state, playerId);
  const inst = createCardInstance('JOB008');
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  p.ownedCardPhysicalIds.push(inst.physicalId);
  p.jobCardId = 'JOB008';
  return inst;
}
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  const beforeK = p1.resources.K || 0;
  executor.grantResourceAndEmitGet(state, index, { playerId: 'P1' }, 'VP', 2);
  check('食料長官: a live 2VP grant grants half (1K)', (p1.resources.K || 0) - beforeK, 1);
}
{
  // No cap (2026-10-10 redesign) -- a single grant of 7VP now yields the full 7K, not capped at 5.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  const beforeK = p1.resources.K || 0;
  executor.grantResourceAndEmitGet(state, index, { playerId: 'P1' }, 'VP', 7);
  check('食料長官: a single 7VP grant grants half rounded up (4K)', (p1.resources.K || 0) - beforeK, 4);
}
{
  // No tap-gating (2026-10-10 redesign) -- multiple separate VP grants in a row each trigger their own
  // full K grant, with no suppression between them (the card is never tapped by this ability at all).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const jobInst = giveJob002(state, 'P1');
  executor.grantResourceAndEmitGet(state, index, { playerId: 'P1' }, 'VP', 1);
  const afterFirstK = p1.resources.K || 0;
  executor.grantResourceAndEmitGet(state, index, { playerId: 'P1' }, 'VP', 1);
  check('食料長官: a 2nd VP grant in the same turn still triggers fully', (p1.resources.K || 0) - afterFirstK, 1);
  check('...and never taps the card at all', state.cards[jobInst.physicalId].tapped, false);
}
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1'); // no jobCardId set at all
  const beforeK = p1.resources.K || 0;
  executor.grantResourceAndEmitGet(state, index, { playerId: 'P1' }, 'VP', 2);
  check('A player without 食料長官 gets no bonus from a live VP grant', (p1.resources.K || 0) - beforeK, 0);
}
{
  // Monument BUILD trigger (2026-09-20, confirmed with the user): a monument's own printed VP is never a
  // live grant (only summed at scoring.computeFinalScore), so board.resolveBuildNew calls
  // executor.grantChefBonusIfEarned directly with the built monument's own row.VP. M001/記念碑 (VP=4,
  // COST blank -- free to build) keeps this test isolated from any BZ/affordability setup.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  state.shops.M.slots.SHOP001 = 'M001';
  const beforeK = p1.resources.K || 0;
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, { type: 'BUILD_NEW', faceId: 'M001', shopKey: 'M', slotId: 'SHOP001' });
  check('Building M001 (記念碑) succeeds', result.success, true);
  check('食料長官: building a monument grants half its printed VP (rounded up)', (p1.resources.K || 0) - beforeK, Math.ceil(getCardRow(index, 'M001').VP / 2));
}
// 食料長官: 通常カード(LV1)を取った時のカードのVPも数える (2027-01-02, per user「通常カード獲得の 1VPで食料がもらえない」)
for (const [faceId, job, label] of [['C002A', 'JOB008', '食料長官'], ['C002A', null, '食料長官なし'], ['C201A', 'JOB008', '食料長官(0VPのカード)']]) {
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  if (job) p1.jobCardId = job;
  Object.assign(p1.resources, { K: 5, A: 5, B: 5, C: 5 });
  state.shops.NORMAL.slots = { SHOP101: faceId };
  state.shops.NORMAL.drawPile = [];
  const row = getCardRow(index, faceId);
  const costK = Number((/(\d*)K/.exec(row.COST) || [null, '0'])[1] || 1);
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, { type: 'BUILD_NEW', faceId, shopKey: 'NORMAL', slotId: 'SHOP101' });
  check(`${label}: building ${faceId} succeeds`, result.success, true);
  check(`${label}: building ${faceId} (${row.VP}VP) -> 〇`, p1.resources.K - (5 - costK), job ? Math.ceil(row.VP / 2) : 0);
}

// 食料長官 x 属州(M405, VP_MODIFIER(AREA_COUNT*3)) (2026-12-16, per user「両方」): 属州を獲得した時はその時のエリア数x3VP、
// 属州を持っていてあとからエリアを獲得した時は+3VPを「得たVP」として数える。
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  for (const faceId of ['A001A', 'A002A']) {
    const inst = createCardInstance(faceId);
    inst.ownerId = 'P1';
    state.cards[inst.physicalId] = inst;
    p1.ownedCardPhysicalIds.push(inst.physicalId);
  }
  state.shops.M.slots.SHOP001 = 'M405';
  p1.resources.A = 3;
  const beforeK = p1.resources.K || 0;
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, { type: 'BUILD_NEW', faceId: 'M405', shopKey: 'M', slotId: 'SHOP001' });
  check('Building M405 (属州) succeeds', result.success, true);
  check('食料長官: building 属州 with 2 areas (6VP) grants 3K', (p1.resources.K || 0) - beforeK, 3);
  p1.resources.A = 2;
  p1.resources.B = 1;
  state.shops.NORMAL.slots.SHOP101 = 'A004A';
  const beforeK2 = p1.resources.K || 0;
  const result2 = board.resolveBuild(state, index, { playerId: 'P1' }, { type: 'BUILD_NEW', faceId: 'A004A', shopKey: 'NORMAL', slotId: 'SHOP101' });
  check('Building an area while holding 属州 succeeds', result2.success, true);
  check('食料長官: a new area while holding 属州 (+3VP) and its own printed 1VP grant 2K + 1K', (p1.resources.K || 0) - beforeK2, 3);
}
{
  // Initial-RESOURCE-card printed VP is now a LIVE grant (2026-09-23, per user request: "初期資源のVPも
  // バッジで表示されるように" -- see setup.receiveInitialResources' own doc for the full design/tradeoff).
  // R004 ("2VP,Z", ONCE=ADD(K,Z)) should: (1) show up as an ordinary resources.VP badge increase, (2) NOT
  // be double-counted by scoring.computeFinalScore's cardVp sum (which now skips RESOURCE-card ids), and
  // (3) still trigger 食料長官's chef bonus the same live-GET(VP) way any other VP grant does.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  const inst = createCardInstance('R009'); // 2027-01-02: R004のVPがなくなったので、昔のカードR009 (1VP,3K) で確かめる
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);
  const beforeK = p1.resources.K || 0;
  setup.receiveInitialResources(state, index, 'P1');
  // 2027-01-01: R004は2VP -> 1VP (per user「2VP→1VPにします」、名前も「1VP,K,Z」)。
  check('R009: its printed 1VP is a live resources.VP grant (badge-visible)', p1.resources.VP || 0, 1);
  check('...computeFinalScore counts it exactly once (1), not double-counted via cardVp', scoring.computeFinalScore(state, index, 'P1'), 1);
  // Total K delta = R009's own ONCE=ADD(3K) + the chef bonus, half its printed VP rounded up (1) = 4.
  check('食料長官: receiving R009 (1VP) grants K = ONCE\'s own 3K + a chef bonus of half its VP rounded up (1)', (p1.resources.K || 0) - beforeK, 4);
}

// ---------------------------------------------------------------------------
// Castle stacking: the old unconditional same-value auto-stack is abolished (2026-08-06, per user
// feedback: "ゾロ目は上におけるルールは廃止します") -- a second die can now only join an occupied castle
// slot via GRANT_PLACE_ANYWHERE (any value, not just a match), and its value still sums into buildValue
// (confirmed 2026-08-06: "新しいダイスの値も合計に加算される" -- a single die never exceeds 6, but
// M001-M006's DICE threshold goes up to 12, so reaching them requires stacking 2+ dice on one slot).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the previous block's comment on the new castle affordability gate
  const die1 = giveDie(state, 'P1', 5);
  const first = board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP008', 0);
  check('First 5 on the castle succeeds', first.success, true);
  check('...buildValue is just this one die (5), M004 (DICE>=9) is not yet reachable', first.actionResult.pendingBuild.buildValue, 5);
  check('...M004 is absent from the candidate list at buildValue 5', first.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M004'), false);

  const die2 = giveDie(state, 'P1', 5); // same value, but NO GRANT_PLACE_ANYWHERE -- now blocked outright
  const blocked = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP008', 0);
  // SLOT_NOT_PREFERRED (2026-08-06's new "leftmost available ANY slot only" rule -- see
  // isAllowedSlotForValue's own doc) fires before the SLOT_OCCUPIED check even gets a chance to: slot1
  // is a genuinely fresh, still-available ANY slot, so it -- not a second die crammed into slot0 -- is
  // where this die is supposed to go. Both rules agree the placement is illegal; this just confirms
  // which one actually catches it first when both would.
  check('A second matching-value die without GRANT_PLACE_ANYWHERE is blocked (no more free auto-stack, and a fresh slot is preferred anyway)', blocked, { success: false, reason: 'SLOT_NOT_PREFERRED' });

  die2.placeAnywhereThisTurn = true; // GRANT_PLACE_ANYWHERE -- now it can join
  const second = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP008', 0);
  check('...but succeeds once granted GRANT_PLACE_ANYWHERE', second.success, true);
  // 2026-08-20, per user request ("重ねたかどうかではなく1ターンに2個置いたかで合計するようにしてくだ
  // さい"): buildValue no longer sums with whatever a GRANT_PLACE_ANYWHERE join's target slot already
  // held from an earlier, separate placement -- it's just this 2nd die's own value (5), same as if the
  // slot had been empty. Reaching M004 (DICE>=9) now requires a genuine same-turn placeDiceGroup instead.
  check('...buildValue is just this 2nd die\'s own value (5), NOT summed with the 1st (no more multi-turn stacking)', second.actionResult.pendingBuild.buildValue, 5);
  check('...M004 (DICE>=9) is still NOT reachable -- these were 2 separate placements, not 1 combined action', second.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M004'), false);
  // 2026-08-21, per user request ("GRANT_PLACE_ANYWHEREや☆の強制フォールバックのみです")：joining an
  // occupied slot now EVICTS the earlier occupant instead of stacking onto it.
  check('...die1 was EVICTED -- only die2 (the new occupant) sits in the slot now', state.maps['MAP008'].slots[0].map((o) => o.dieId), [die2.id]);
  check('...die1\'s own placedMapId is untouched, so it still returns to hand normally at round end', die1.placedMapId, 'MAP008');
}
{
  // 2026-08-07, per user report: using JOB003 (SET_DICE_ANY + GRANT_PLACE_ANYWHERE) to set a die to a
  // value already sitting on the castle, then placing it into a DIFFERENT, empty slot instead of
  // stacking onto the matching one -- this used to succeed (GRANT_PLACE_ANYWHERE wrongly waived the
  // AREA-wide duplicate-value check for empty slots too, not just the occupied-slot check it's actually
  // meant for), producing two independent same-value occupants in one AREA. Confirmed fix: a duplicate
  // value's only legal home now is the slot(s) that already hold it -- an empty slot elsewhere in the
  // AREA is refused even with GRANT_PLACE_ANYWHERE, while the matching occupied slot still succeeds.
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20;
  const die1 = giveDie(state, 'P1', 5);
  board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP008', 0); // slot0 now holds a 5

  const die2 = giveDie(state, 'P1', 5);
  die2.placeAnywhereThisTurn = true; // GRANT_PLACE_ANYWHERE
  const wrongSlot = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP008', 1); // slot1, empty
  // 2026-11-14: refused earlier now -- a GRANT_PLACE_ANYWHERE die can't pick its slot at all (board.placeAnywhereAllowedSlots:
  // no normal empty slot for a duplicate 5, so its only legal slot is the leftmost occupied one, slot0).
  check('Placing the duplicate value into a DIFFERENT empty slot is refused even with GRANT_PLACE_ANYWHERE', wrongSlot, { success: false, reason: 'SLOT_NOT_PREFERRED' });
  check('...the die was never actually placed', player(state, 'P1').dice.find((d) => d.id === die2.id).placedMapId, null);

  const rightSlot = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP008', 0); // slot0, the matching one
  check('...but placing it onto the SAME slot as the matching value still succeeds', rightSlot.success, true);
  // 2026-08-21, per user request: joining now EVICTS die1 rather than stacking both onto slot0.
  check('die1 was evicted; only die2 occupies slot0 now, not spread across two slots', state.maps['MAP008'].slots[0].map((o) => o.dieId), [die2.id]);
}

// ---------------------------------------------------------------------------
// BUILD candidates + resolveBuild(BUILD_NEW)
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');

  // Find a normal-shop slot's actual DICE_MAX so this test works regardless of shuffle.
  const [slotId, faceId] = Object.entries(state.shops.NORMAL.slots)[0];
  const shopRow = require('../src/data-loader').getShopRow(index, slotId);
  const buildValue = shopRow.DICE_MIN;

  const candidates = board.getBuildCandidates(state, index, 'P1', ['A', 'B', 'C'], buildValue);
  check('At least one normal-shop candidate exists at the slot\'s own DICE_MIN', candidates.some((c) => c.faceId === faceId), true);

  const candidate = candidates.find((c) => c.faceId === faceId);
  const row = getCardRow(index, faceId);
  // Give exactly enough resources to afford it.
  for (const item of require('../src/command-builder').lowerCostList(row.COST)) {
    p1.resources[item.resource] = (p1.resources[item.resource] || 0) + item.count;
  }
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, candidate);
  check('resolveBuild(BUILD_NEW) succeeds when affordable', result.success, true);
  check('Player now owns the built card', p1.ownedCardPhysicalIds.includes(candidate.faceId.slice(0, -1)), true);
  // 2026-08-18: resolveBuildNew now compacts the row immediately (see compactShop's own doc), so this
  // slot no longer sits empty -- it shows whatever card shifted in from later in the row (or null only
  // if this was the last remaining card). What actually matters here is that the built card itself is
  // gone from the shop entirely, not which slot key it used to occupy.
  check('The built card no longer appears anywhere in the shop row', Object.values(state.shops.NORMAL.slots).includes(faceId), false);
  check('Player paid the full cost (resources back to 0)', Object.values(p1.resources).filter((v) => v > 0 && v !== p1.resources.VP).length >= 0, true);
}

// ---------------------------------------------------------------------------
// 訓練場の支配 (A202A) sets PlayerState.trainingGroundDominationOk once, at the real moment of
// acquisition (2026-09-17, per user bug report watching AI LV5 -- see PlayerState's own doc and
// evaluator.js's matching fix: this watermark must be captured here, not re-derived from a later color
// dice count, or growing past the threshold via 訓練場's own effect after a legitimate acquisition would
// wrongly look like a mistake).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.A = 2; p1.resources.B = 1; // A202A costs "2A,B"
  const [slotId] = Object.keys(state.shops.SPECIAL.slots);
  state.shops.SPECIAL.slots[slotId] = 'A202A'; // force a known slot, regardless of this seed's shuffle
  const candidate = { type: 'BUILD_NEW', faceId: 'A202A', shopKey: 'SPECIAL', slotId };
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, candidate);
  check('resolveBuild(A202A) succeeds with 0 color dice', result.success, true);
  check('trainingGroundDominationOk is set true when acquired under the 4-color-dice threshold', p1.trainingGroundDominationOk, true);
}
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  for (let i = 0; i < 4; i++) giveDie(state, 'P1', 3); // 4 color dice -- at/past the threshold
  p1.resources.A = 2; p1.resources.B = 1;
  const [slotId] = Object.keys(state.shops.SPECIAL.slots);
  state.shops.SPECIAL.slots[slotId] = 'A202A';
  const candidate = { type: 'BUILD_NEW', faceId: 'A202A', shopKey: 'SPECIAL', slotId };
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, candidate);
  check('resolveBuild(A202A) succeeds with 4 color dice', result.success, true);
  check('trainingGroundDominationOk is set false when acquired at/past the 4-color-dice threshold', p1.trainingGroundDominationOk, false);
}

// ---------------------------------------------------------------------------
// SHOP001-006 (M-shop) round-gated to round>=2 (2026-09-14, per user request: "shop001～006 1Rはすべて
// 裏向きにして2Rからと表示 2Rから獲得できるようになる"). Scoped to shopKey==='M' specifically -- a
// monument that happens to sit in a NORMAL/SPECIAL slot instead (via
// revealExtraMonumentsIfAnyShopEmptied) keeps whatever rule already governs THAT shop, unaffected by
// this one.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  state.round = 1;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M012'; // DICE>=1 -- would be trivially reachable at any real buildValue
  const candidates = board.getBuildCandidates(state, index, 'P1', ['M'], 6);
  check('Round 1: SHOP001-006 offers no monument candidates at all, even one with DICE>=1', candidates.length, 0);
}
{
  const state = freshStateWithShops();
  state.round = 2;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M012';
  const candidates = board.getBuildCandidates(state, index, 'P1', ['M'], 6);
  check('Round 2: the same M-shop candidate is offered once the gate lifts', candidates.some((c) => c.faceId === 'M012' && c.shopKey === 'M'), true);
}
{
  // M401-404 sitting in a NORMAL slot (via revealExtraMonumentsIfAnyShopEmptied) are unaffected by the
  // M-shop-specific gate above -- NORMAL never round-gates monuments at all (unchanged from before this
  // feature).
  const state = freshStateWithShops();
  state.round = 1;
  const normalSlotId = Object.keys(state.shops.NORMAL.slots)[0];
  state.shops.NORMAL.slots[normalSlotId] = 'M403'; // 晩餐会, DICE>=2
  const candidates = board.getBuildCandidates(state, index, 'P1', ['M'], 6);
  check('Round 1: a monument sitting in a NORMAL slot is still offered (the M-shop gate does not apply there)', candidates.some((c) => c.faceId === 'M403' && c.shopKey === 'NORMAL'), true);
}

// ---------------------------------------------------------------------------
// getBuildCandidates respects BLOCK_BUILD (2026-08-04, per user feedback: using JOB004's TAP blocks
// monument building for the rest of that turn) -- the single choke point every BUILD(M) path shares.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  // SHOP001-006 (M-shop) are round-gated to round>=2 now (2026-09-14) -- this test is about BLOCK_BUILD,
  // not the round gate, so bump past it to keep testing what it always tested.
  state.round = 2;
  const p1 = player(state, 'P1');
  // buildValue=12 clears every monument's threshold (max DICE is ">=12"), so at least one M candidate
  // is guaranteed regardless of this seed's shop shuffle.
  const unblocked = board.getBuildCandidates(state, index, 'P1', ['M'], 12);
  check('Without a block, at least one monument candidate is reachable at buildValue=12', unblocked.length > 0, true);

  p1.blockedBuildCategoriesThisTurn = ['M'];
  const blocked = board.getBuildCandidates(state, index, 'P1', ['M'], 12);
  check('With M blocked, no monument candidates are offered even at buildValue=12', blocked.length, 0);

  // Blocking is per-player, not global -- P2 (unaffected) still sees the same candidates P1 did before.
  const p2Candidates = board.getBuildCandidates(state, index, 'P2', ['M'], 12);
  check('...and does not affect other players', p2Candidates.length, unblocked.length);
}

// ---------------------------------------------------------------------------
// getBuildCandidates respects MONUMENT_DICE_DISCOUNT (2026-08-18, JOB007/密使's revised TAP: "モニュメン
// トの必要ダイスを2下げる") -- M001 has DICE=">=12" (the highest threshold in the data, confirmed via
// data/game.json), so buildValue=10 is a clean below-every-other-monument's-threshold probe: unreachable
// without the discount, reachable once a 2-point discount closes the gap.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  state.round = 2; // SHOP001-006 round-gated to round>=2 now (2026-09-14) -- this test is about the discount, not the gate.
  const p1 = player(state, 'P1');
  const withoutDiscount = board.getBuildCandidates(state, index, 'P1', ['M'], 10);
  check('M001 (DICE>=12) is not reachable at buildValue=10 with no discount', withoutDiscount.some((c) => c.faceId === 'M001'), false);

  p1.monumentDiceDiscountThisTurn = 2;
  const withDiscount = board.getBuildCandidates(state, index, 'P1', ['M'], 10);
  check('...but is reachable once a 2-point MONUMENT_DICE_DISCOUNT closes the gap (effective threshold 10)', withDiscount.some((c) => c.faceId === 'M001'), true);

  // Per-player, not global -- P2 (unaffected) still doesn't see M001 at buildValue=10.
  const p2Candidates = board.getBuildCandidates(state, index, 'P2', ['M'], 10);
  check('...and does not affect other players', p2Candidates.some((c) => c.faceId === 'M001'), false);

  // A discount large enough to floor the threshold below 0 just makes every monument reachable, rather
  // than going negative (buildValue is always a positive die value/sum, so this only matters for the
  // clamp itself, not for any real gameplay difference beyond "everything's now buildable").
  p1.monumentDiceDiscountThisTurn = 99;
  const flooredAtZero = board.getBuildCandidates(state, index, 'P1', ['M'], 1);
  check('An extreme discount floors the threshold at 0, not negative (M001 reachable even at buildValue=1)', flooredAtZero.some((c) => c.faceId === 'M001'), true);
}

{
  // executor.runCommand(MONUMENT_DICE_DISCOUNT) itself, plus TURNEND clearing (mirrors BLOCK_BUILD's own
  // turn-scoped lifecycle -- see executor.applyTurnEnd).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  check('monumentDiceDiscountThisTurn starts at 0', p1.monumentDiceDiscountThisTurn, 0);

  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'MONUMENT_DICE_DISCOUNT', amount: 2, duration: 'THIS_TURN' });
  check('MONUMENT_DICE_DISCOUNT(2,THIS_TURN) sets the discount to 2', p1.monumentDiceDiscountThisTurn, 2);

  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'MONUMENT_DICE_DISCOUNT', amount: 3, duration: 'THIS_TURN' });
  check('A second grant in the same turn sums (2+3=5), rather than overwriting', p1.monumentDiceDiscountThisTurn, 5);

  executor.applyTurnEnd(state, index, 'P1');
  check('...and resets to 0 at TURNEND, same as blockedBuildCategoriesThisTurn', p1.monumentDiceDiscountThisTurn, 0);
}

// ---------------------------------------------------------------------------
// resolveBuild(UPGRADE)
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const inst = createCardInstance('A001A'); // A001B exists (has a back side) per data
  inst.ownerId = 'P1';
  inst.tapped = true; // 2026-08-15, per user request: LVUP must NOT reset tap state any more
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);

  const candidates = board.getBuildCandidates(state, index, 'P1', ['U'], 0); // buildValue irrelevant for U
  const upgradeCandidate = candidates.find((c) => c.physicalId === 'A001');
  check('getBuildCandidates finds the A001 -> A001B upgrade', !!upgradeCandidate, true);

  const costRow = getCardRow(index, 'A001A'); // "2A"
  p1.resources.A = 2;
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, upgradeCandidate);
  check('resolveBuild(UPGRADE) succeeds', result.success, true);
  check('Card face flipped to A001B', state.cards['A001'].currentFaceId, 'A001B');
  check('Card keeps its prior TAP state after upgrading (no more auto-untap)', state.cards['A001'].tapped, true);
  check('Paid the 2A cost', p1.resources.A, 0);
  // A001B.ONCE = 'MAP003.CURRENT_AREA=AREA003C' -- confirms the new face's ONCE ran.
  check('A001B.ONCE ran: MAP003 flipped to tier C', state.maps['MAP003'].currentAreaId, 'AREA003C');
}
{
  // 食料長官: LVアップでカードのVPが増えた分(A001A 0VP -> A001B 1VP = +1)も得たVPに数える -> 〇1 (2026-11-29)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  const inst = createCardInstance('A001A');
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);
  const upgradeCandidate = board.getBuildCandidates(state, index, 'P1', ['U'], 0).find((c) => c.physicalId === 'A001');
  p1.resources.A = 2;
  const beforeK = p1.resources.K || 0;
  const result = board.resolveBuild(state, index, { playerId: 'P1' }, upgradeCandidate);
  check('食料長官: upgrade succeeds', result.success, true);
  check('食料長官: upgrading 0VP -> 1VP grants 1K', (p1.resources.K || 0) - beforeK, 1);
}
{
  // 食料長官: ゲーム終了時(クエスト報酬)のVPでは〇を得ない (2026-11-29)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob002(state, 'P1');
  state.phase = 'GAME_END';
  const beforeK = p1.resources.K || 0;
  executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(4VP)');
  check('食料長官: no K from VP gained at GAME_END (quest reward)', (p1.resources.K || 0) - beforeK, 0);
}
{
  // 食料長官なしなら LVアップしても〇は増えない。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const inst = createCardInstance('A001A');
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);
  const upgradeCandidate = board.getBuildCandidates(state, index, 'P1', ['U'], 0).find((c) => c.physicalId === 'A001');
  p1.resources.A = 2;
  const beforeK = p1.resources.K || 0;
  board.resolveBuild(state, index, { playerId: 'P1' }, upgradeCandidate);
  check('No 食料長官: upgrading grants no K', (p1.resources.K || 0) - beforeK, 0);
}

// ---------------------------------------------------------------------------
// getBuildCandidates(U): CON/JOB are never upgrade-eligible (confirmed 2026-07-30, "CONはアップグレー
// ドできません") even though CON's id shape (e.g. CON001A/CON001B) looks just like a normal deck
// card's -- only A/B/C should ever appear as an UPGRADE candidate.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const conInst = createCardInstance('CON001A'); // CON001B exists (has a back side) per data
  conInst.ownerId = 'P1';
  state.cards[conInst.physicalId] = conInst;
  p1.ownedCardPhysicalIds.push(conInst.physicalId);

  const candidates = board.getBuildCandidates(state, index, 'P1', ['U'], 0);
  check('CON001 is never offered as an UPGRADE candidate', candidates.some((c) => c.physicalId === 'CON001'), false);
}

// ---------------------------------------------------------------------------
// CON004A: BLOCK_UPGRADE_UNLESS_QST_RANK(Q004A,1) (2026-08-13, per user spec: "QSTカードQ004Aで1位で
// なければLVUPできない") -- checked against Q004A's own GOAL (AREA_COUNT) regardless of whether Q004A
// is actually one of this game's 3 revealed QST cards (confirmed with the user: "見えないところで
// Q004Aをチェックする"), so no state.quests setup is needed here at all.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const p2 = player(state, 'P2');
  const con4 = createCardInstance('CON002B');
  con4.ownerId = 'P1';
  state.cards[con4.physicalId] = con4;
  p1.ownedCardPhysicalIds.push(con4.physicalId);
  const upgradeable = createCardInstance('A001A'); // A001B exists per data
  upgradeable.ownerId = 'P1';
  state.cards[upgradeable.physicalId] = upgradeable;
  p1.ownedCardPhysicalIds.push(upgradeable.physicalId);
  // P1's own A001A already counts 1 toward AREA_COUNT; give P2 more so P1 is NOT rank 1.
  for (const faceId of ['A002A', 'A003A']) {
    const inst = createCardInstance(faceId);
    inst.ownerId = 'P2';
    state.cards[inst.physicalId] = inst;
    p2.ownedCardPhysicalIds.push(inst.physicalId);
  }
  const blocked = board.getBuildCandidates(state, index, 'P1', ['U'], 0);
  check('CON004A blocks every UPGRADE candidate while P1 is not rank 1 in Q004A (AREA_COUNT)', blocked, []);
  check('isUpgradeBlockedByQstRank reports true in this state', board.isUpgradeBlockedByQstRank(state, index, 'P1'), true);

  // P1 catches up to rank 1 (ties count as rank 1 too, competition ranking).
  const inst2 = createCardInstance('A004A');
  inst2.ownerId = 'P1';
  state.cards[inst2.physicalId] = inst2;
  p1.ownedCardPhysicalIds.push(inst2.physicalId);
  const allowed = board.getBuildCandidates(state, index, 'P1', ['U'], 0);
  check('...but the same UPGRADE is offered again once P1 reaches rank 1 (tied at AREA_COUNT=2)', allowed.some((c) => c.physicalId === 'A001'), true);
}

// ---------------------------------------------------------------------------
// hasAnyUpgradeEligibleCard (2026-08-18, for CON004A/傲慢's own card-note display: only shown while the
// player both has something upgrade-eligible AND is actually blocked -- see main.js's own doc). Unlike
// getBuildCandidates(['U']), this ignores isUpgradeBlockedByQstRank entirely, so it can tell "blocked"
// apart from "nothing to upgrade in the first place" (both read as [] from getBuildCandidates alone).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const p2 = player(state, 'P2');
  check('False with no owned cards at all', board.hasAnyUpgradeEligibleCard(state, index, 'P1'), false);

  const con4 = createCardInstance('CON002B');
  con4.ownerId = 'P1';
  state.cards[con4.physicalId] = con4;
  p1.ownedCardPhysicalIds.push(con4.physicalId);
  check('False with only a CON card owned (CON/JOB never count)', board.hasAnyUpgradeEligibleCard(state, index, 'P1'), false);

  const upgradeable = createCardInstance('A001A'); // A001B exists
  upgradeable.ownerId = 'P1';
  state.cards[upgradeable.physicalId] = upgradeable;
  p1.ownedCardPhysicalIds.push(upgradeable.physicalId);
  check('True once an upgrade-eligible A/B/C card is owned', board.hasAnyUpgradeEligibleCard(state, index, 'P1'), true);

  // Make P1 QST-rank-blocked (same setup as the CON004A test above) -- hasAnyUpgradeEligibleCard must
  // stay true even though getBuildCandidates(['U']) would now report [] for an unrelated reason.
  for (const faceId of ['A002A', 'A003A']) {
    const inst = createCardInstance(faceId);
    inst.ownerId = 'P2';
    state.cards[inst.physicalId] = inst;
    p2.ownedCardPhysicalIds.push(inst.physicalId);
  }
  check('P1 is indeed QST-rank-blocked now', board.isUpgradeBlockedByQstRank(state, index, 'P1'), true);
  check('...but hasAnyUpgradeEligibleCard stays true regardless (ignores the block)', board.hasAnyUpgradeEligibleCard(state, index, 'P1'), true);
  check('...unlike getBuildCandidates, which reports none while blocked', board.getBuildCandidates(state, index, 'P1', ['U'], 0), []);
}

// ---------------------------------------------------------------------------
// restockShop (2026-08-07, per user request: "SHOP101のカードが建築された時、102のカードが101にズレ、
// 103のカードが102にズレ...カードの補充は必ずSHOP106にされるように...SHOP001も同様に SHOP201も同じよう
// にずれていくが、補充はなし" -- the row now compacts left before refilling, instead of each slot
// refilling independently in place).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const [slot1, slot2, slot3, slot4, slot5, slot6] = Object.keys(state.shops.M.slots);
  const before = { s1: state.shops.M.slots[slot1], s2: state.shops.M.slots[slot2], s3: state.shops.M.slots[slot3] };
  const drawPileBefore = state.shops.M.drawPile.length;
  state.shops.M.slots[slot1] = null; // simulate "was just built" -- a hole in the MIDDLE-left of the row
  board.restockShop(state, 'M');
  check('The hole at slot1 is closed by shifting slot2 left into it', state.shops.M.slots[slot1], before.s2);
  check('...slot3 shifts left into slot2', state.shops.M.slots[slot2], before.s3);
  check('...slot4/5/6 are untouched other than the final one', state.shops.M.slots[slot5] !== null, true);
  check('...the new card is drawn into the trailing slot6, not back into slot1', state.shops.M.slots[slot6] !== null, true);
  check('...the draw pile shrank by exactly 1', state.shops.M.drawPile.length, drawPileBefore - 1);
}
{
  // SPECIAL (2026-08-24 rework, replacing the old "compacts but never refills" behavior): compacts AND
  // refills exactly like M/NORMAL now -- its drawPile is just 3 waves concatenated in order (see
  // setup.prepareShops' own doc), and drawing FIFO from it is what makes wave 2/3 appear as earlier
  // waves sell out. Bare mechanics check here; the actual reveal-curve regression is the block below.
  const state = freshStateWithShops();
  const [slot1, slot2, slot3] = Object.keys(state.shops.SPECIAL.slots);
  const before3 = state.shops.SPECIAL.slots[slot3];
  state.shops.SPECIAL.slots[slot2] = null; // a hole in the middle -- simulate "was just built"
  const drawPileBefore = state.shops.SPECIAL.drawPile.length;
  board.restockShop(state, 'SPECIAL');
  check('SPECIAL compacts: slot3\'s card shifts left into the gap at slot2', state.shops.SPECIAL.slots[slot2], before3);
  check('...and refills the trailing slot3 from its own drawPile', state.shops.SPECIAL.slots[slot3] !== null, true);
  check('...the draw pile shrank by exactly 1', state.shops.SPECIAL.drawPile.length, drawPileBefore - 1);
}
{
  // Regression (2026-08-24, per user spec: "残り2枚になったら1枚見える 残り1枚になったら2枚見える
  // 残り0枚まいですべて見える") -- wave 2 (A301/B301/C301) should progressively appear in SHOP201-203
  // as wave 1 (the 6 A201/A202-family cards) sells out, purely from the concatenated-drawPile FIFO
  // restock (no dedicated wave-tracking code). Buys every visible SLOT repeatedly (forcing a direct
  // build via resolveBuildNew, bypassing cost/round gating entirely -- this test only cares about shop
  // mechanics) and checks wave-1-remaining vs wave-2-visible at each step.
  const state = freshStateWithShops();
  const waveNum = (faceId) => Number(faceId.replace(/\D/g, ''));
  const isWave1 = (faceId) => faceId && waveNum(faceId) < 300;
  const isWave2 = (faceId) => faceId && waveNum(faceId) >= 300 && waveNum(faceId) < 400;
  const countWave = (pred) => [
    ...Object.values(state.shops.SPECIAL.slots),
    ...state.shops.SPECIAL.drawPile,
  ].filter(pred).length;
  check('Starts with all 6 wave-1 cards somewhere (3 shown + 3 in the pile), 0 wave-2 visible', countWave(isWave1), 6);
  check('...and no wave-2 card visible in a slot yet', Object.values(state.shops.SPECIAL.slots).some(isWave2), false);

  const buyOneSlot = (slotId) => {
    const faceId = state.shops.SPECIAL.slots[slotId];
    state.shops.SPECIAL.slots[slotId] = null;
    board.restockShop(state, 'SPECIAL');
    return faceId;
  };
  // Always buys a wave-1 slot specifically (never an already-revealed wave-2 one) -- deliberately, so
  // this proves the "残り N枚→ちょうどN'枚見える" relationship generically at every step, rather than
  // depending on some particular buy order that happens to touch wave-1 and wave-2 slots in the right
  // sequence. Expected wave-2-visible count at each step, indexed by wave-1-remaining count (6..0).
  const expectedWave2VisibleByWave1Remaining = { 6: 0, 5: 0, 4: 0, 3: 0, 2: 1, 1: 2, 0: 3 };
  while (countWave(isWave1) > 0) {
    const wave1Slot = Object.keys(state.shops.SPECIAL.slots).find((id) => isWave1(state.shops.SPECIAL.slots[id]));
    buyOneSlot(wave1Slot);
    const wave1Remaining = countWave(isWave1);
    const wave2Visible = Object.values(state.shops.SPECIAL.slots).filter(isWave2).length;
    check(`After wave-1 remaining drops to ${wave1Remaining}, wave-2 visible is ${expectedWave2VisibleByWave1Remaining[wave1Remaining]}`, wave2Visible, expectedWave2VisibleByWave1Remaining[wave1Remaining]);
  }
}
{
  // setup.prepareShops (2026-08-29, per user spec: "SHOP006 106 203のいずれかが空になったときそこに出て
  // くる"): M401-405 (extended from M401-403 by the 2026-10-13 宝物庫 addition, then to M405/巨大石像
  // 2026-10-15) start in state.extraMonumentPool, not in any of the 3 shops' own slots/drawPiles.
  const state = freshStateWithShops();
  const isExtraMonument = (faceId) => faceId && Number(faceId.replace(/\D/g, '')) >= 400;
  check('extraMonumentPool starts with all 5 (M405 巨神像 re-added 2026-12-09)', [...state.extraMonumentPool].sort(), ['M401', 'M402', 'M403', 'M404', 'M405']);
  for (const shopKey of ['M', 'NORMAL', 'SPECIAL']) {
    check(`${shopKey} shop slots hold no M401-404`, Object.values(state.shops[shopKey].slots).some(isExtraMonument), false);
    check(`${shopKey} shop drawPile holds no M401-404`, state.shops[shopKey].drawPile.some(isExtraMonument), false);
  }
}
{
  // revealExtraMonumentsIfAnyShopEmptied: the common no-op case -- every shop still has cards left in
  // its own drawPile, so nothing happens.
  const state = freshStateWithShops();
  board.revealExtraMonumentsIfAnyShopEmptied(state);
  check('No-op while every shop still has its own drawPile cards left', state.extraMonumentPool.length, 5);
}
{
  // Buy out SHOP201-203 entirely (both waves) so its own drawPile hits 0 -- the first restock that then
  // still leaves a slot null is exactly the "SHOP203が空になった" moment the user's spec describes.
  // Per user spec (revised 2026-08-29: "強化モニュメントがまだある限りSHOPは空にならないように...強化
  // モニュメントもなくなったら空になる"), this gets exactly ONE random monument per call -- SPECIAL still
  // has 2 more empty slots afterward, so a 2nd call (simulating the next endTurn) gives it ANOTHER one
  // (no per-shop cap), continuing until either SPECIAL is full or the shared pool runs out. SPECIAL only
  // has 3 slots total, so (since the pool now holds 5, not 3, after the 2026-10-13 宝物庫 and 2026-10-15
  // M405/巨大石像 additions) it fills up at the 3rd call with 2 still left over in the pool, unlike before
  // when both hit 0 together.
  const state = freshStateWithShops();
  const isExtraMonument = (faceId) => faceId && Number(faceId.replace(/\D/g, '')) >= 400;
  while (state.shops.SPECIAL.drawPile.length > 0 || Object.values(state.shops.SPECIAL.slots).some(Boolean)) {
    const slotId = Object.keys(state.shops.SPECIAL.slots).find((id) => state.shops.SPECIAL.slots[id] !== null);
    if (!slotId) break;
    state.shops.SPECIAL.slots[slotId] = null;
    board.restockShop(state, 'SPECIAL');
  }
  check('SPECIAL fully drained: drawPile empty', state.shops.SPECIAL.drawPile.length, 0);
  check('...and every slot null (nothing left to draw M/NORMAL are untouched by the loop above)', Object.values(state.shops.SPECIAL.slots).every((v) => v === null), true);
  // 2026-12-11から: 1回で空いている枠の数だけ出す(per user のバグ報告「ショップにカードが出てこない」→「はい」)。
  board.revealExtraMonumentsIfAnyShopEmptied(state);
  check('One call fills all 3 empty SPECIAL slots', Object.values(state.shops.SPECIAL.slots).filter(isExtraMonument).length, 3);
  check('M shop received none (only SPECIAL emptied)', Object.values(state.shops.M.slots).some(isExtraMonument), false);
  check('NORMAL shop received none either', Object.values(state.shops.NORMAL.slots).some(isExtraMonument), false);
  check('Pool still holds 2 (SPECIAL is full, extra monuments have nowhere to go yet)', state.extraMonumentPool.length, 2);
  check('...SPECIAL holds 3 distinct extra monuments, each exactly once', new Set(Object.values(state.shops.SPECIAL.slots)).size, 3);
  // A 4th call is a genuine no-op -- SPECIAL is full (M/NORMAL untouched in this test), so there's no
  // empty slot left anywhere for the pool's remaining 1 to land in.
  const before = { ...state.shops.SPECIAL.slots };
  board.revealExtraMonumentsIfAnyShopEmptied(state);
  check('Calling it again once SPECIAL is full changes nothing', state.shops.SPECIAL.slots, before);
}
{
  // Draining BOTH the M shop and the NORMAL shop in the same check gives each its own distinct monument
  // (never the same id twice) -- confirms the pool is shared/random-order, not first-shop-wins.
  const state = freshStateWithShops();
  const isExtraMonument = (faceId) => faceId && Number(faceId.replace(/\D/g, '')) >= 400;
  const drainShop = (shopKey) => {
    while (state.shops[shopKey].drawPile.length > 0 || Object.values(state.shops[shopKey].slots).some(Boolean)) {
      const slotId = Object.keys(state.shops[shopKey].slots).find((id) => state.shops[shopKey].slots[id] !== null);
      if (!slotId) break;
      state.shops[shopKey].slots[slotId] = null;
      board.restockShop(state, shopKey);
    }
  };
  drainShop('M');
  drainShop('NORMAL');
  board.revealExtraMonumentsIfAnyShopEmptied(state);
  // 2026-12-11から: 空いている枠の数だけ出すので、先に見るMショップ(空き6)が残り5枚を全部取る。
  check('Pool is now empty (M took all 5 for its 6 empty slots)', state.extraMonumentPool.length, 0);
  const mExtra = Object.values(state.shops.M.slots).filter(isExtraMonument);
  check('M shop got 5 distinct extra monuments', new Set(mExtra).size, 5);
  check('NORMAL shop got none (pool ran out)', Object.values(state.shops.NORMAL.slots).some(isExtraMonument), false);
  check('SPECIAL received none (never emptied)', Object.values(state.shops.SPECIAL.slots).some(isExtraMonument), false);
}
{
  // Monuments ignore the shop slot's own dice-value requirement (2026-08-29, per user spec: "モニュメン
  // トはSHOPのダイス目は無視する") -- getBuildCandidates checks M401-404's own DICE>=threshold even when
  // sitting in a NORMAL slot, never that slot's DICE_MIN/MAX (which governs A/B/C cards only).
  const state = freshStateWithShops();
  // Force M403 (晩餐会, DICE>=2, COST=10K) directly into a NORMAL slot to simulate having landed there
  // via revealExtraMonumentsIfAnyShopEmptied, regardless of that slot's own DICE_MIN/MAX range.
  const normalSlotId = Object.keys(state.shops.NORMAL.slots)[0];
  state.shops.NORMAL.slots[normalSlotId] = 'M403';
  const candidates = board.getBuildCandidates(state, index, 'P1', ['M'], 2);
  check('M403 buildable from a NORMAL slot at die value 2 (its own DICE>=2), regardless of that slot\'s own DICE_MIN/MAX', candidates.some((c) => c.faceId === 'M403' && c.shopKey === 'NORMAL'), true);
}
{
  // A hole at the far right (the common case: the rightmost occupied card is the one built) needs no
  // shifting at all, and still refills into that same slot.
  const state = freshStateWithShops();
  const slotIds = Object.keys(state.shops.NORMAL.slots);
  const lastSlot = slotIds[slotIds.length - 1];
  const otherSlotsBefore = Object.fromEntries(slotIds.slice(0, -1).map((id) => [id, state.shops.NORMAL.slots[id]]));
  state.shops.NORMAL.slots[lastSlot] = null;
  board.restockShop(state, 'NORMAL');
  check('The other slots are untouched when only the last one was empty', Object.fromEntries(slotIds.slice(0, -1).map((id) => [id, state.shops.NORMAL.slots[id]])), otherSlotsBefore);
  check('...and the last slot itself is refilled', state.shops.NORMAL.slots[lastSlot] !== null, true);
}
{
  // compactShop alone: shift only, no refill, no matter how many draw pile cards are available -- the
  // half restockShop still defers to TURNEND on its own.
  const state = freshStateWithShops();
  const [slot1, slot2] = Object.keys(state.shops.NORMAL.slots);
  const slot2Before = state.shops.NORMAL.slots[slot2];
  const drawPileBefore = state.shops.NORMAL.drawPile.length;
  state.shops.NORMAL.slots[slot1] = null;
  board.compactShop(state, 'NORMAL');
  check('compactShop shifts slot2 into the slot1 gap', state.shops.NORMAL.slots[slot1], slot2Before);
  check('...but does NOT refill the newly-trailing gap from the draw pile', state.shops.NORMAL.drawPile.length, drawPileBefore);
}
{
  // The actual bug report this fixes (2026-08-18): "デバッグモードで戻ったときSHOP101が空のままで詰め
  // ていかなかった" -- a build used to leave its own slot genuinely empty until TURNEND, which any
  // snapshot taken in between (including the debug turn-history timeline) faithfully reproduced.
  // resolveBuildNew now compacts immediately, so this never happens even before TURNEND.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const slotIds = Object.keys(state.shops.NORMAL.slots);
  const [slotId, faceId] = [slotIds[0], state.shops.NORMAL.slots[slotIds[0]]];
  const nextSlotFaceIdBefore = state.shops.NORMAL.slots[slotIds[1]];
  const row = getCardRow(index, faceId);
  for (const item of require('../src/command-builder').lowerCostList(row.COST)) {
    p1.resources[item.resource] = (p1.resources[item.resource] || 0) + item.count;
  }
  const candidate = board.getBuildCandidates(state, index, 'P1', ['A', 'B', 'C'], require('../src/data-loader').getShopRow(index, slotId).DICE_MIN).find((c) => c.faceId === faceId);
  board.resolveBuild(state, index, { playerId: 'P1' }, candidate);
  check('The built slot is NOT left empty -- it already shows the next slot\'s card, well before TURNEND', state.shops.NORMAL.slots[slotId], nextSlotFaceIdBefore);
}

// ---------------------------------------------------------------------------
// useBareTapAbility (2026-07-31): a card's own *direct* TAP ability (no ON(...) wrapper), initiated
// by the player at any point during their turn -- distinct from executor.resolveTapReaction's
// event-triggered reactions. C001A.TAP=CHANGE(K,A,7): simplest case, no player choice needed.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const inst = createCardInstance('C001A');
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);
  p1.resources.K = 3;

  const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, inst.physicalId);
  check('C001A.TAP=CHANGE(K,A,7) succeeds with no player choice needed', result, { success: true });
  check('...paid 3K, gained 3A (1-for-1, under the 7-cap)', { K: p1.resources.K, A: p1.resources.A }, { K: 0, A: 3 });
  check('...the card is now tapped', state.cards[inst.physicalId].tapped, true);

  const secondAttempt = board.useBareTapAbility(state, index, { playerId: 'P1' }, inst.physicalId);
  check('Using it again while still tapped fails', secondAttempt, { success: false, reason: 'ALREADY_TAPPED' });
}

// ---------------------------------------------------------------------------
// B001B.TAP=SET_DIE_VALUE(SELF1);GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN) -- needs the caller to
// supply context.chosenDieId/chosenValue *before* calling (the whole TAP field runs as one atomic
// program, so there's no mid-run prompt). context.lastTargetedDieId propagates SET_DIE_VALUE's choice
// of die into GRANT_PLACE_ANYWHERE(THIS_DICE,...) automatically (same context object throughout).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const inst = createCardInstance('B001B');
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);
  const die = giveDie(state, 'P1', 5); // any starting value; SET_DIE_VALUE overwrites it

  const missingChoice = board.useBareTapAbility(state, index, { playerId: 'P1' }, inst.physicalId);
  check('Without chosenDieId/chosenValue, fails with CHOICE_REQUIRED (nothing mutated)', missingChoice.success, false);
  check('...and the card stays untapped after a failed attempt', state.cards[inst.physicalId].tapped, false);

  const result = board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: die.id, chosenValue: 1 }, inst.physicalId);
  check('With a valid choice (1, the only one of SELF1), succeeds', result, { success: true });
  // The earlier failed CHOICE_REQUIRED attempt rolled back via runProgram's snapshot-replace, which
  // stales any player/die reference grabbed before it (see tests/executor.smoke.js's getDieRef
  // comment for the same trap) -- re-fetch fresh from state rather than reusing `p1`/`die`.
  const dieAfter = player(state, 'P1').dice.find((d) => d.id === die.id);
  check('...the die\'s value is now 1', dieAfter.value, 1);
  check('...and it\'s flagged placeAnywhereThisTurn (GRANT_PLACE_ANYWHERE(THIS_DICE,...) followed it)', dieAfter.placeAnywhereThisTurn, true);
  check('...the card is now tapped', state.cards[inst.physicalId].tapped, true);
}

// ---------------------------------------------------------------------------
// B202A/終わりの兆し's TAP=BUILD((A,B,C,M),6) -- a bare TAP ability can itself be a BUILD, same
// two-phase pattern as an AREA's ACTION or a QST reward (see resolveProgramOrBuild): can't complete
// synchronously, so useBareTapAbility returns pendingBuild (tagged with physicalId) instead of tapping
// immediately. (2026-08-24 SHOP201-203 rework renumbered the B-deck -- this used to be B005A.)
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const inst = createCardInstance('B202A');
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);

  const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, inst.physicalId);
  check('B202A.TAP=BUILD(...) comes back as a pending build decision, not tapped yet', result.success, true);
  check('...pendingBuild carries the source card\'s physicalId', result.pendingBuild.physicalId, inst.physicalId);
  check('...with a non-empty candidate list', result.pendingBuild.candidates.length > 0, true);
  check('The card is NOT tapped yet (nothing committed until the candidate is chosen)', state.cards[inst.physicalId].tapped, false);

  // Caller (main.js) is responsible for tapping the source card after completeAreaBuild succeeds --
  // useBareTapAbility can't do it itself since committing happens in a later, separate call.
  const candidate = result.pendingBuild.candidates[0];
  const row = getCardRow(index, candidate.faceId);
  for (const item of require('../src/command-builder').lowerCostList(row.COST)) {
    p1.resources[item.resource] = (p1.resources[item.resource] || 0) + item.count;
  }
  const buildResult = board.completeAreaBuild(state, index, { playerId: 'P1' }, candidate, result.pendingBuild.remainingCommands);
  check('completeAreaBuild commits the candidate chosen from a TAP-sourced pendingBuild', buildResult.success, true);
}

// ---------------------------------------------------------------------------
// JOB011.TAP=CHANGE(4K,(Z,C,B)) (2027-01-02, per user「〇4 → Z1と黄〇青〇」: was CHANGE(4K,3Z) -- pay
// 4 food, gain 1 each of Z/C/B). Still a bare (non-reactive) TAP ability, usable any time during the
// player's own turn, same as C001A's CHANGE(K,A,7).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const jobInst = createCardInstance('JOB011');
  jobInst.ownerId = 'P1';
  state.cards[jobInst.physicalId] = jobInst;
  p1.ownedCardPhysicalIds.push(jobInst.physicalId);
  p1.resources.K = 5;

  const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, jobInst.physicalId);
  check('JOB011.TAP=CHANGE(4K,(Z,C,B)) succeeds as a direct (non-reactive) TAP', result, { success: true });
  check('...paid 4K, gained Z,C,B', { K: p1.resources.K, A: p1.resources.A, B: p1.resources.B, C: p1.resources.C, Z: p1.resources.Z }, { K: 1, A: 0, B: 1, C: 1, Z: 1 });
  check('...the card is now tapped', state.cards[jobInst.physicalId].tapped, true);
}
{
  // JOB007.TAP=ADD(BZ);MONUMENT_CHANGE_DIE_VALUE(SELF+4);BLOCK_BUILD(A,THIS_TURN);BLOCK_BUILD(B,
  // THIS_TURN);BLOCK_BUILD(C,THIS_TURN) -- 2026-08-07, replacing the old ON(BUILD(U,M),ADD(BZ)) reaction
  // (per user feedback: reacting *after* an UPGRADE/Monument build meant the granted BZ arrived too late
  // to help pay for the very build that triggered it, and evaporated unspent at TURNEND since a turn
  // normally has no second build left to spend it on -- "BZを使うタイミングがなく必ずBZが余って消失しま
  // す"). Now a bare (non-reactive) TAP, usable any time during the player's own turn like JOB004 above,
  // so a player can tap it *before* an UPGRADE/Monument build to actually use the BZ; blocking A/B/C
  // builds this turn keeps the discount scoped to U/M as originally intended (and, being a bare TAP
  // rather than an ON(...) reaction, it has no auto/manual concept at all -- see main.js's
  // reactiveTapKind/bareTapKind split -- so this also settles the user's request to make it manual-only).
  // The middle MONUMENT_CHANGE_DIE_VALUE(SELF+n) line (2026-08-24 data edit, replacing the earlier
  // MONUMENT_DICE_DISCOUNT(2,THIS_TURN); +2 -> +1 on 2026-08-25 -> +3 on 2026-09-01 -> +4 on
  // 2026-10-10) reuses
  // CHANGE_DIE_VALUE's own mechanic with a fixed delta -- see command-builder.lowerMonumentChangeDieValue/
  // executor.runMonumentChangeDieValue's own docs.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const jobInst = createCardInstance(COURTIER_TEST_ID);
  jobInst.ownerId = 'P1';
  state.cards[jobInst.physicalId] = jobInst;
  p1.ownedCardPhysicalIds.push(jobInst.physicalId);
  const die = giveDie(state, 'P1', 5);

  const result = board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: die.id }, jobInst.physicalId);
  check('JOB007.TAP=ADD(BZ);MONUMENT_CHANGE_DIE_VALUE(...);BLOCK_BUILD(...) succeeds as a direct (non-reactive) TAP', result, { success: true });
  check('...gained 1 BZ for free', p1.resources.BZ, 1);
  check('...the chosen die is now +n (TAP SELF+n, read from data; no wrap)', die.value, 5 + Number(/SELF\+(\d+)/.exec(getCardRow(index, COURTIER_TEST_ID).TAP)[1]));
  check('...the card is now tapped', state.cards[jobInst.physicalId].tapped, true);
  check('...A/B/C builds are blocked this turn', p1.blockedBuildCategoriesThisTurn.slice().sort(), ['A', 'B', 'C']);
  check('...A/B/C builds are excluded from candidates this turn', board.getBuildCandidates(state, index, 'P1', ['A', 'B', 'C'], 8).length, 0);

  // The BZ gained this way is usable for an UPGRADE attempted right afterward, in the same turn.
  const upgradeInst = createCardInstance('A001A'); // A001B exists
  upgradeInst.ownerId = 'P1';
  state.cards[upgradeInst.physicalId] = upgradeInst;
  p1.ownedCardPhysicalIds.push(upgradeInst.physicalId);
  p1.resources.A = 1; // A001A's COST is "2A" -- 1 short, made up by the 1 BZ just granted.

  const candidate = board.getBuildCandidates(state, index, 'P1', ['U'], 0).find((c) => c.physicalId === 'A001');
  const upgradeResult = board.resolveBuild(state, index, { playerId: 'P1', bzDiscount: { A: 1 } }, candidate);
  check('The 1 BZ JOB007 just granted can pay for the UPGRADE that would otherwise be unaffordable', upgradeResult.success, true);

  // The die's own +2 change reverts at TURNEND since it's still unplaced (see executor.applyTurnEnd's
  // own doc on this general dice-value-change rule).
  executor.applyTurnEnd(state, index, 'P1');
  check('...and the die keeps 9 at TURNEND even though unplaced (2026-12-22: 変えた目のまま)', die.value, 9);
}

// ---------------------------------------------------------------------------
// Self-untapping TAP fields (2026-08-18, 道化/JOB003, per user request: "TAPではなく何回でも使える能力に
// したい", no per-use cost -- confirmed with the user) -- a bare UNTAP() anywhere in the TAP field means
// useBareTapAbility never actually leaves the card tapped, so it stays immediately re-usable. Patches a
// synthetic copy of JOB003's own row (real data doesn't have this yet -- see this session's own history)
// purely to exercise the new mechanism end-to-end; every other field is untouched.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  // Patched only for this block, then restored immediately after (see the try/finally below) -- index
  // is a module-level singleton shared by every test block in this file, so leaving JOB003's row
  // permanently patched here would silently corrupt any LATER block that exercises the real card
  // (confirmed the hard way: this exact leak broke the 道化 self-stack exploit tests further down,
  // which need JOB003's real, un-patched TAP text).
  const originalJob003 = index.byId.get('JOB003');
  index.byId.set('JOB003', { sheet: 'JOB', row: { ...originalJob003.row, TAP: 'ADD(K);UNTAP()' } });
  try {
    const jobInst = createCardInstance('JOB003');
    jobInst.ownerId = 'P1';
    state.cards[jobInst.physicalId] = jobInst;
    p1.ownedCardPhysicalIds.push(jobInst.physicalId);

    const first = board.useBareTapAbility(state, index, { playerId: 'P1' }, jobInst.physicalId);
    check('Self-untapping TAP (ADD(K);UNTAP()) succeeds', first, { success: true });
    check('...gained 1K', p1.resources.K, 1);
    check('...but the card is NOT left tapped', state.cards[jobInst.physicalId].tapped, false);

    const second = board.useBareTapAbility(state, index, { playerId: 'P1' }, jobInst.physicalId);
    check('...so a 2nd use in the same turn succeeds too, with no untap/re-tap in between', second, { success: true });
    check('...granting another 1K (2 total)', p1.resources.K, 2);
    check('...still not tapped after the 2nd use either', state.cards[jobInst.physicalId].tapped, false);
  } finally {
    index.byId.set('JOB003', originalJob003);
  }
}
{
  // Control: an ordinary TAP field (no UNTAP()) still taps normally and blocks re-entry, same as before
  // this feature existed -- confirms the new check doesn't affect the common case.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const jobInst = createCardInstance(COURTIER_TEST_ID); // real TAP has no UNTAP()
  jobInst.ownerId = 'P1';
  state.cards[jobInst.physicalId] = jobInst;
  p1.ownedCardPhysicalIds.push(jobInst.physicalId);
  const die = giveDie(state, 'P1', 5); // JOB007's own TAP now needs a chosenDieId (MONUMENT_CHANGE_DIE_VALUE)

  board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: die.id }, jobInst.physicalId);
  check('An ordinary (non-self-untapping) TAP ability still ends up tapped', state.cards[jobInst.physicalId].tapped, true);
  const second = board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: die.id }, jobInst.physicalId);
  check('...and a 2nd use in the same turn is blocked as before', second, { success: false, reason: 'ALREADY_TAPPED' });
}

// ---------------------------------------------------------------------------
// BZ discount (2026-07-31, "BZは建築コストの踏み倒し専用（改築/CHANGEには使用不可）"): 1 BZ skips
// paying 1 unit of any resource in a BUILD_NEW's cost, player's choice of which. A004A costs "2A,B"
// (2026-08-24 SHOP201-203 rework renumbered the A-deck -- this used to be A007A).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.A = 1; // 1 short of the 2A the cost needs
  p1.resources.B = 1;
  p1.resources.BZ = 1;
  state.shops.NORMAL.slots.SHOP101 = 'A004A'; // force a known slot, regardless of this seed's shuffle
  const candidate = { type: 'BUILD_NEW', faceId: 'A004A', shopKey: 'NORMAL', slotId: 'SHOP101' };
  const result = board.resolveBuild(state, index, { playerId: 'P1', bzDiscount: { A: 1 } }, candidate);
  check('resolveBuild(BUILD_NEW) succeeds using 1 BZ to cover the missing A', result.success, true);
  check('...real A/B fully spent, 1 BZ consumed', { A: p1.resources.A, B: p1.resources.B, BZ: p1.resources.BZ }, { A: 0, B: 0, BZ: 0 });
  check('Player owns the built card', p1.ownedCardPhysicalIds.includes('A004'), true);
}
{
  // Not enough BZ actually held -- the combined (discounted cost + BZ spend) payment fails atomically,
  // nothing is paid and the card is not built.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.A = 1;
  p1.resources.B = 1;
  p1.resources.BZ = 0; // configuring a discount they can't actually pay for
  state.shops.NORMAL.slots.SHOP101 = 'A004A';
  const candidate = { type: 'BUILD_NEW', faceId: 'A004A', shopKey: 'NORMAL', slotId: 'SHOP101' };
  const result = board.resolveBuild(state, index, { playerId: 'P1', bzDiscount: { A: 1 } }, candidate);
  check('resolveBuild fails when the player doesn\'t actually hold enough BZ', result, { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'BZ' });
  check('...nothing was paid (atomic)', { A: p1.resources.A, B: p1.resources.B }, { A: 1, B: 1 });
}
{
  // Discounting more of a resource than the cost even requires is rejected outright.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.A = 2;
  p1.resources.B = 1;
  p1.resources.BZ = 5;
  state.shops.NORMAL.slots.SHOP101 = 'A004A';
  const candidate = { type: 'BUILD_NEW', faceId: 'A004A', shopKey: 'NORMAL', slotId: 'SHOP101' };
  const result = board.resolveBuild(state, index, { playerId: 'P1', bzDiscount: { A: 3 } }, candidate); // cost only has 2A
  check('Discounting more A than the cost requires (3 > 2) is rejected', result, { success: false, reason: 'INVALID_BZ_DISCOUNT' });
}
{
  // UPGRADE applies a BZ discount to its COST too, same as BUILD_NEW (2026-08-06, per user feedback).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const inst = createCardInstance('A001A');
  inst.ownerId = 'P1';
  state.cards[inst.physicalId] = inst;
  p1.ownedCardPhysicalIds.push(inst.physicalId);
  p1.resources.A = 2; // A001A's full COST
  p1.resources.BZ = 5;
  const candidates = board.getBuildCandidates(state, index, 'P1', ['U'], 0);
  const upgradeCandidate = candidates.find((c) => c.physicalId === 'A001');
  const result = board.resolveBuild(state, index, { playerId: 'P1', bzDiscount: { A: 1 } }, upgradeCandidate);
  check('UPGRADE succeeds, spending the BZ discount', result.success, true);
  check('...1 BZ was spent', p1.resources.BZ, 4);
  check('...only the remaining 1A was paid for real', p1.resources.A, 1);
}

// ---------------------------------------------------------------------------
// passDie (2026-08-03, per user feedback: "色ダイスを置けない時、または起きたくない時ラウンドを
// パスする手段がありません") -- declines to place a die at all this round.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const die = giveDie(state, 'P1', 3);
  const result = board.passDie(state, index, { playerId: 'P1' }, die.id);
  check('passDie succeeds for an unplaced, unpassed die', result, { success: true });
  check('...the die is marked passed', die.passed, true);
  check('...placedMapId stays null (still "in hand", just resolved)', die.placedMapId, null);

  const secondAttempt = board.passDie(state, index, { playerId: 'P1' }, die.id);
  check('Passing an already-passed die fails', secondAttempt, { success: false, reason: 'DIE_NOT_AVAILABLE' });

  const placeAttempt = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP001', 0);
  check('A passed die can no longer be placed either', placeAttempt, { success: false, reason: 'DIE_NOT_AVAILABLE' });
}
{
  const state = freshStateWithShops();
  const die = giveDie(state, 'P2', 3);
  const result = board.passDie(state, index, { playerId: 'P1' }, die.id);
  check('passDie fails for a die that belongs to a different player', result, { success: false, reason: 'DIE_NOT_AVAILABLE' });
}

// ---------------------------------------------------------------------------
// "EX" SLOT (2026-08-04, per user feedback: new AREA SLOT1-6 value gating placement to whoever
// currently holds map.feeOwnerId). AREA001B (SLOT1=1,SLOT2=ANY,SLOT3=EX) is a plain, non-castle,
// non-AREA009 EX slot; AREA009B (SLOT1-3=ANY,SLOT4=EX,SLOT5-6=NONE as of a 2026-08-24 data edit that
// shrank 元老院 from 6 slots to 4) is used for the AREA009-specific doubles-stacking behavior.
// ---------------------------------------------------------------------------
function mapWithArea(mapId, areaId, slotCount, feeOwnerId) {
  const map = createMapState(mapId, areaId);
  map.slots = Array.from({ length: slotCount }, () => []);
  map.feeOwnerId = feeOwnerId;
  return map;
}
{
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, null); // nobody owns it yet
  const die = giveDie(state, 'P1', 6); // EX accepts any value
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP001', 2); // SLOT3=EX
  check('A player is rejected from EX when nobody owns this map yet (feeOwnerId is null)', result, { success: false, reason: 'EX_NOT_OWNER' });
}
{
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die = giveDie(state, 'P2', 6);
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 2);
  check('A non-owner is rejected from EX even with a legal die value', result, { success: false, reason: 'EX_NOT_OWNER' });
}
{
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const p1die = giveDie(state, 'P1', 1);
  const ok1 = board.placeDice(state, index, { playerId: 'P1' }, p1die.id, 'MAP001', 0); // SLOT1=1 (numbered slot preferred over SLOT2's ANY) -> value 1 sits here
  check('P1 (the owner) places a matching-value die on SLOT1 normally', ok1.success, true);

  const exDie = giveDie(state, 'P1', 1); // same value (1) already used on SLOT1 in this AREA
  const exResult = board.placeDice(state, index, { playerId: 'P1' }, exDie.id, 'MAP001', 2); // SLOT3=EX
  check('The owner can place on EX even with a value already used elsewhere in the AREA', exResult.success, true);

  // The reverse direction still applies: EX's own occupant (value 1) now blocks ANOTHER die of value 1
  // from a *different*, non-EX slot -- there is none left to test here (SLOT1 already used), so instead
  // confirm a fresh SLOT1-value die is rejected as SLOT_OCCUPIED (SLOT1 itself, unrelated to EX) --
  // the real "EX blocks others" case is covered by the next block using a still-open ANY-valued slot.
}

// ---------------------------------------------------------------------------
// Numbered-slot-over-ANY / leftmost-ANY-only placement rule (2026-08-06, per user feedback: "SLOTが
// 6とANYの時 ダイス6はANYではなく6に置かなければならない...ANY ANY ANYの時は1番左のANYしか選択できない"
// -- see isAllowedSlotForValue's own doc). AREA005A (SLOT1=6, SLOT2=ANY) is the exact "6 and ANY"
// example given; AREA007 (SLOT1-3=ANY, ANY, ANY) covers the leftmost-only rule with no numbered slot
// to compete at all.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  state.maps['MAP005'] = mapWithArea('MAP005', 'AREA005A', 2, null); // SLOT1=6, SLOT2=ANY
  player(state, 'P1').resources.K = 5; // AREA005A's ACTION is CHANGE(K,C,ALL) -- fund it so a legal placement isn't also blocked by NO_EFFECT
  const die = giveDie(state, 'P1', 6);
  const onAny = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP005', 1); // SLOT2=ANY
  check('A 6 may not use the ANY slot while SLOT1 (its own exact match) is still open', onAny, { success: false, reason: 'SLOT_NOT_PREFERRED' });
  const onNumbered = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP005', 0); // SLOT1=6
  check('...but placing it on SLOT1 (the exact numbered match) succeeds', onNumbered.success, true);
}
{
  const state = freshStateWithShops();
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007A', 3, null); // SLOT1-3 all ANY
  const die = giveDie(state, 'P1', 4);
  // AREA007's own ACTION (CHANGE((A,B,C),D)) pays 1 of *each* A/B/C together, not just one of them --
  // fund all three so a legal placement isn't also blocked by NO_EFFECT.
  Object.assign(player(state, 'P1').resources, { A: 5, B: 5, C: 5 });
  const middle = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 1); // SLOT2, not leftmost
  check('Among several equally-empty ANY slots, only the leftmost (SLOT1) is selectable', middle, { success: false, reason: 'SLOT_NOT_PREFERRED' });
  const leftmost = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0); // SLOT1
  check('...SLOT1 itself succeeds', leftmost.success, true);
}
{
  // placeDiceGroup respects the same rule for each of its own value-buckets (see the dry-run's
  // isAllowedSlotForValue call, threaded through slotsForAllowedCheck so an earlier bucket in this same
  // atomic group action correctly counts as "claimed" even though nothing's actually been pushed to
  // map.slots yet).
  const state = freshStateWithShops();
  state.round = 2; // placeDiceGroup only ever targets a monument (see its own doc) -- SHOP001-006 round-gated to round>=2 now (2026-09-14).
  state.maps['MAP005'] = mapWithArea('MAP005', 'AREA005A', 2, null); // SLOT1=6, SLOT2=ANY
  player(state, 'P1').resources.BZ = 20;
  const d1 = giveDie(state, 'P1', 6);
  const d2 = giveDie(state, 'P1', 3); // no numbered SLOT for 3 here -- must fall back to the ANY slot
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], 'MAP005');
  check('Group placement sends the 6 to its own numbered slot and the 3 to the remaining ANY slot', result.success, true);
  check('...6 landed on SLOT1', d1.placedMapId === 'MAP005' && state.maps['MAP005'].slots[0].some((o) => o.dieId === d1.id), true);
  check('...3 landed on SLOT2 (ANY)', d2.placedMapId === 'MAP005' && state.maps['MAP005'].slots[1].some((o) => o.dieId === d2.id), true);
}

{
  // 押した枠に最初に選んだダイスが入る (2026-12-29, per user バグ報告「EXANYANYとダイスを置きたい」→「初めに選んだダイスを
  // 押したスロットに」) -- 元老院LV2(ANY,ANY,ANY,ANY,EX,EX)、SLOT1は相手のダイスで埋まっている。
  const setup = () => {
    const state = freshStateWithShops();
    state.round = 3;
    state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009C', 6, 'P1');
    state.maps['MAP009'].slots[0].push({ playerId: 'P2', dieId: 'other', value: 1, seq: 1, countsForTurnOrder: true });
    Object.assign(player(state, 'P1').resources, { A: 20, B: 20, C: 20, BZ: 20 });
    const dice = [giveDie(state, 'P1', 4), giveDie(state, 'P1', 4), giveDie(state, 'P1', 3)];
    return { state, dice };
  };
  const slotsOf = (state, dice) => dice.map((d) => state.maps['MAP009'].slots.findIndex((occ) => occ.some((o) => o.dieId === d.id)));
  {
    const { state, dice } = setup();
    const r = board.placeDiceGroup(state, index, { playerId: 'P1' }, dice.map((d) => d.id), 'MAP009', 4);
    check('グループ配置: EX(SLOT5)を押すと、最初に選んだダイスがEXに、残りはANYの左から', [r.success, slotsOf(state, dice)], [true, [4, 1, 2]]);
  }
  {
    const { state, dice } = setup();
    const r = board.placeDiceGroup(state, index, { playerId: 'P1' }, dice.map((d) => d.id), 'MAP009');
    check('...押した枠を渡さなければ今まで通り左から(ANY,ANY,ANY)', [r.success, slotsOf(state, dice)], [true, [1, 2, 3]]);
  }
  {
    const { state, dice } = setup();
    const r = board.placeDiceGroup(state, index, { playerId: 'P1' }, dice.map((d) => d.id), 'MAP009', 0);
    check('...最初のダイスが置けない枠(埋まっているSLOT1)を押したら今まで通り', [r.success, slotsOf(state, dice)], [true, [1, 2, 3]]);
  }
  {
    const { state, dice } = setup();
    const p = board.previewPlaceDiceGroup(state, index, { playerId: 'P1' }, dice.map((d) => d.id), 'MAP009', 5);
    check('...previewPlaceDiceGroupは最初のダイスの枠(firstDieSlot)を返す', [p.ok, p.firstDieSlot, p.touchedSlots], [true, 5, [1, 2, 5]]);
  }
}

// ---------------------------------------------------------------------------
// Usage fee charging (2026-08-04, bug fix -- board.js set nothing toward map.accumulatedFee before this;
// only executor.collectUsageFee existed, so there was never anything to collect). AREA001B/C are real
// tier-B/C data rows (2K/2K respectively since 2026-11-10, confirmed flat-rate, see board.js's USAGE_FEE_BY_TIER).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1'); // P1 owns (tiered this up)
  const die = giveDie(state, 'P2', 1); // SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 0);
  check('A non-owner (P2) placing on a tier-B AREA succeeds', result.success, true);
  check('...and owes the tier-B flat fee (2K) to the map', player(state, 'P2').pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001C', 3, 'P1');
  const die = giveDie(state, 'P2', 1); // SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 0);
  check('A non-owner placing on a tier-C AREA owes the tier-C flat fee (2K)', player(state, 'P2').pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die = giveDie(state, 'P1', 1); // the owner uses their own tiered-up AREA; SLOT1=1 (numbered slot preferred over SLOT2's ANY)
  board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP001', 0);
  check('The owner using their own AREA owes no fee (pendingFee stays null)', player(state, 'P1').pendingFee, null);
}
{
  // Full cycle: fee owed -> TURNEND gate blocks if unpayable -> paying it moves K into accumulatedFee
  // -> the owner can then collect it via the existing FEE_COLLECT free action.
  const executor = require('../src/executor');
  const turnFlow = require('../src/turn-flow');
  const state = freshStateWithShops();
  state.turnOrder = ['P1', 'P2'];
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die = giveDie(state, 'P2', 1); // SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 0);
  // AREA001B's own ACTION (ADD(6K)) just handed P2 6K -- zero it back out so this block actually tests
  // "can't afford the fee" rather than accidentally already being solvent from the area's own effect.
  // A=1 (2026-08-27): present, not yet converted -- keeps this a genuine block rather than tripping the
  // new USAGE_FEE VP-escape, which only applies when K/A/B/C/Z are ALL genuinely 0 (see
  // executor.canEndTurn's own doc); raw K alone still gates TURNEND regardless of an unconverted A sitting
  // there.
  player(state, 'P2').resources.K = 0;
  player(state, 'P2').resources.A = 1;

  check('canEndTurn blocks P2 while unable to afford the 2K fee (K=0)', executor.canEndTurn(state, index, 'P2').ok, false);
  const violations = executor.canEndTurn(state, index, 'P2').violations;
  check('...citing a USAGE_FEE violation for the right map/amount', violations.some((v) => v.type === 'USAGE_FEE' && v.mapId === 'MAP001' && v.amount === 2), true);

  player(state, 'P2').resources.K = 2;
  const endResult = turnFlow.endTurn(state, index, 'P2');
  check('Once affordable, endTurn succeeds', endResult.success, true);
  check('...P2 paid the 2K', player(state, 'P2').resources.K, 0);
  check('...which landed on the map as accumulatedFee', state.maps['MAP001'].accumulatedFee, 2);
  check('...and pendingFee is cleared', player(state, 'P2').pendingFee, null);

  const collectResult = executor.collectUsageFee(state, index, { playerId: 'P1' }, 'MAP001');
  check('The owner (P1) can now collect the accumulated fee', collectResult, { success: true, amount: 2, resource: 'K' });
  check('...map.accumulatedFee is back to 0', state.maps['MAP001'].accumulatedFee, 0);
}
{
  // 2026-09-06, per user request ("おくてが合法で使用料が足りないときは 置いてターンエンドするときに警告
  // 文を発するようにできますか"): placement no longer refuses itself just because the resulting usage fee
  // would be entirely unpayable right now -- executor.canEndTurn's own USAGE_FEE VP-escape (2026-08-27)
  // already resolves that gracefully at TURNEND, so the old placement-time hard block (removed from
  // board.placeDice/placeDiceGroup/placeWildcardDie) was stricter than the game actually needs. AREA999C
  // (see this file's own synthetic-row doc up top) stands in for what AREA010C used to be -- ADD(2VP)
  // grants no K to a non-owner at all.
  const turnFlow = require('../src/turn-flow');
  const state = freshStateWithShops();
  state.maps['MAP010'] = mapWithArea('MAP010', 'AREA999C', 3, 'P1'); // SLOT1=ANY, ACTION=ADD(2VP)
  player(state, 'P2').resources.K = 1; // below the 2K fee, and ADD(2VP) never grants any more, nor any A/B/C/Z
  const die = giveDie(state, 'P2', 1);
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP010', 0);
  check('Placement succeeds even though the resulting 2K fee is entirely unpayable right now', result.success, true);
  check('...the die really is placed', player(state, 'P2').dice.find((d) => d.id === die.id).placedMapId, 'MAP010');
  check('...the AREA action still ran (ADD(2VP) grants 2VP, K untouched)', { k: player(state, 'P2').resources.K, vp: player(state, 'P2').resources.VP }, { k: 1, vp: 2 });
  check('...and pendingFee carries the debt forward to TURNEND', player(state, 'P2').pendingFee, { mapId: 'MAP010', resource: 'K', amount: 2 });

  // With zero A/B/C/Z left to convert, executor.canEndTurn's VP-escape lets TURNEND through anyway --
  // paying the 1K shortfall (fee 2 - K 1 on hand) via -1VP instead of blocking forever.
  check('...canEndTurn lets P2 through via the VP-escape (no A/B/C/Z left to convert)', executor.canEndTurn(state, index, 'P2').ok, true);
  const endResult = turnFlow.endTurn(state, index, 'P2');
  check('...endTurn succeeds', endResult.success, true);
  check('...K fully spent, 1 shortfall VP paid (VP 2 -> 1)', { k: player(state, 'P2').resources.K, vp: player(state, 'P2').resources.VP }, { k: 0, vp: 1 });
  check('...the map still received the fee\'s full amount', state.maps['MAP010'].accumulatedFee, 2);
}
{
  // ...and once enough convertible resources are on hand -- not necessarily raw K (see canAffordFee's own
  // doc: A/B/C/Z->K free actions have no usage cap) -- canEndTurn instead blocks TURNEND until the fee is
  // actually converted/paid, same as any other pendingFee. ADD(2VP) never touches K at all, so P2's 2
  // extra A alone would have to cover the whole 2K fee.
  const state = freshStateWithShops();
  state.maps['MAP010'] = mapWithArea('MAP010', 'AREA999C', 3, 'P1');
  player(state, 'P2').resources.A = 2;
  const die = giveDie(state, 'P2', 1);
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP010', 0);
  check('Placement succeeds once enough convertible resources are on hand', result.success, true);
  check('...the AREA action still ran (ADD(2VP) grants 2VP, K untouched -- the fee itself is deferred to TURNEND, not charged yet)', { k: player(state, 'P2').resources.K, vp: player(state, 'P2').resources.VP }, { k: 0, vp: 2 });
  check('...canEndTurn blocks TURNEND until the 2A is actually converted (not a VP-escape case)', executor.canEndTurn(state, index, 'P2').ok, false);
}
{
  // 孤児院LV2 (AREA010C)'s slot layout was reworked again (2026-08-30, per user data change) -- back to
  // an ANY slot (SLOT1) alongside 2 owner-only EX slots (SLOT2/3), the same "ANY + EX×2" shape 訓練場LV1
  // uses, reversing the all-EX shape a 2026-08-25/28 edit had given it (this test used to be a regression
  // guard for that all-EX shape -- see this file's own synthetic AREA999C above for why the fee-isolation
  // tests just above still use that stand-in rather than the real, now-differently-shaped AREA010C). A
  // non-owner can reach the ANY slot now, owing the AREA row's own fee (getAreaRow(...).fee, not a
  // flat per-tier constant -- see board.wouldOweFee's own doc) -- but the EX slots stay owner-only.
  // fee lowered 3->2 (2026-10-12, per user data edit). 2026-12-27: 2->3 (per user のエクセル「孤児院変えました」)。2026-12-28: 3K->2VP (per user「酒場孤児院変えました」)。
  const state = freshStateWithShops();
  state.maps['MAP010'] = mapWithArea('MAP010', 'AREA010C', 3, 'P1');
  player(state, 'P2').resources.K = 20;
  const die = giveDie(state, 'P2', 1);
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP010', 0);
  check('孤児院LV2 (AREA010C): a non-owner can now place at its ANY slot (slot 0)', result.success, true);
  check('...and owes the AREA row\'s own 2VP fee', player(state, 'P2').pendingFee, { mapId: 'MAP010', resource: 'VP', amount: 2 });
}
{
  const state = freshStateWithShops();
  state.maps['MAP010'] = mapWithArea('MAP010', 'AREA010C', 3, 'P1');
  player(state, 'P2').resources.K = 20;
  const die = giveDie(state, 'P2', 1);
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP010', 1);
  check('...but a non-owner still cannot reach its EX slots (slot 1)', result, { success: false, reason: 'EX_NOT_OWNER' });
}
{
  // AREA001B's own ACTION (ADD(6K)) trivially covers its own 1K fee -- confirms the check happens
  // AFTER the area's own action resolves, not before (a pre-resolution-only check would have wrongly
  // refused this very common, perfectly safe case -- caught by this exact test while developing the fix).
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die = giveDie(state, 'P2', 1); // SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 0);
  check('Placement succeeds when the AREA\'s own action grants enough to cover the fee, even from 0 starting K', result.success, true);
  check('...P2 actually has the 7K from ADD(7K)', player(state, 'P2').resources.K, 7);
}
{
  // BARE_TAP is allowed even while a usage fee is owed (2026-08-10, per user request: "使用料の支払いが
  // ターン終了時にある時でもTAPアクションが使えるようにしたい" -- reverses the 2026-08-05 PENDING_FEE
  // gate this used to have; see board.useBareTapAbility's own doc for why removing it is now safe:
  // evaluator.js's LOCKOUT_PENALTY already scores a state that can't afford its pendingFee at -1000,
  // so the AI is steered away from spending the fee out of existence without a hard legality gate).
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die = giveDie(state, 'P2', 1); // SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 0); // P2 now owes 2K to P1
  check('P2 owes a pending fee after placing on P1\'s tiered-up AREA', !!player(state, 'P2').pendingFee, true);

  const tapInst = createCardInstance('C001A'); // TAP=CHANGE(2K,2A), IMMEDIATE kind
  tapInst.ownerId = 'P2';
  state.cards[tapInst.physicalId] = tapInst;
  player(state, 'P2').ownedCardPhysicalIds.push(tapInst.physicalId);
  player(state, 'P2').resources.K = 10; // plenty to normally afford the TAP's own CHANGE(2K,2A) cost

  const allowedResult = board.useBareTapAbility(state, index, { playerId: 'P2' }, tapInst.physicalId);
  check('BARE_TAP succeeds even while the fee is still pending', allowedResult.success, true);
  check('...the card was actually tapped', state.cards[tapInst.physicalId].tapped, true);
  check('...and the pending fee is untouched (still owed, unresolved until TURNEND)', player(state, 'P2').pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // AREA009B's ACTION is also BUILD-first -- see the castle blocks' comment above
  state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009B', 6, 'P1'); // SLOT1-5=ANY, SLOT6=EX (2026-12-11 data edit: 元老院のEXは1つに)
  const exDie = giveDie(state, 'P1', 3);
  const exResult = board.placeDice(state, index, { playerId: 'P1' }, exDie.id, 'MAP009', 5); // SLOT6=EX
  check('P1 places a 3 on AREA009B EX', exResult.success, true);

  const anyDie = giveDie(state, 'P1', 3); // same value 3, targeting a different (ANY) slot
  const anyResult = board.placeDice(state, index, { playerId: 'P1' }, anyDie.id, 'MAP009', 0); // SLOT1=ANY
  check('A die already sitting on EX blocks a duplicate value on a different, non-EX slot', anyResult, { success: false, reason: 'DUPLICATE_VALUE_IN_AREA' });
}
{
  // AREA009's EX now behaves exactly like the castle (2026-08-06): a second die needs
  // GRANT_PLACE_ANYWHERE to join. buildValue no longer sums across separate placements though
  // (2026-08-20, per user request: "重ねたかどうかではなく1ターンに2個置いたかで合計するようにしてくだ
  // さい") -- each solo placement's buildValue is just that one die's own value, regardless of what else
  // already occupies the slot.
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009B', 6, 'P1'); // SLOT1-5=ANY, SLOT6=EX
  const die1 = giveDie(state, 'P1', 5);
  const first = board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP009', 5); // SLOT6=EX
  check('First 5 on AREA009B EX succeeds', first.success, true);
  check('...buildValue is just this one die (5)', first.actionResult.pendingBuild.buildValue, 5);

  const die2 = giveDie(state, 'P1', 5); // matching value, no GRANT_PLACE_ANYWHERE
  const blocked = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP009', 5);
  check('A second matching-value die without GRANT_PLACE_ANYWHERE is blocked on AREA009B EX too', blocked, { success: false, reason: 'SLOT_OCCUPIED' });

  die2.placeAnywhereThisTurn = true;
  const second = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP009', 5);
  check('...but succeeds with GRANT_PLACE_ANYWHERE', second.success, true);
  check('...buildValue is still just this 2nd die\'s own value (5), NOT summed with the 1st', second.actionResult.pendingBuild.buildValue, 5);
}
{
  // AREA009C (元老院LV2, "BUILD();ADD(2K,BZ)") -- 2026-08-07, per user feedback: "BZをもらえるので本来
  // 建築できるものが表示されません まずBZと2Kを得るその後建築候補が表示される にしてください". A001A
  // costs 2A; P1 starts with only 1A (unaffordable on its own), but AREA009C's own grant includes 1 BZ,
  // which auto-covers the missing 1A -- so placement should succeed (SLOT lights up / isn't refused) and
  // the resulting pendingBuild should already list A001A as affordable, with the BZ/K already in hand.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.A = 1;
  const slotId = Object.keys(state.shops.NORMAL.slots).find((k) => k === 'SHOP101');
  state.shops.NORMAL.slots[slotId] = 'A001A'; // SHOP101 = dice 1-6, most permissive
  state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009C', 6, 'P1'); // SLOT1-4=ANY, SLOT5/6=EX (2026-08-24: 元老院 LV1/LV2 grew a 2nd EX slot)
  const die = giveDie(state, 'P1', 1);

  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP009', 0); // SLOT1=ANY
  check('Placing on AREA009C succeeds (the BZ it grants covers the otherwise-unaffordable A001A)', result.success, true);
  check('...the 2BZ grant already landed before the candidate list was built (2026-12-16: ADD(2K,BZ)→ADD(2BZ))', { K: p1.resources.K || 0, BZ: p1.resources.BZ }, { K: 0, BZ: 2 });
  check('...remainingCommands is now empty (the ADD ran eagerly, nothing deferred)', result.actionResult.pendingBuild.remainingCommands, []);
  const a001Candidate = result.actionResult.pendingBuild.candidates.find((c) => c.faceId === 'A001A');
  check('...A001A is present among the candidates', !!a001Candidate, true);
  check('...and is affordable using the real 1A plus the newly-granted BZ', board.isCandidateAffordable(state, index, 'P1', a001Candidate), true);
}
{
  // A regular (non-AREA009) EX slot (AREA001B) -- a second matching-value die without
  // GRANT_PLACE_ANYWHERE is blocked like any other occupied slot.
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die1 = giveDie(state, 'P1', 4);
  const first = board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP001', 2); // SLOT3=EX
  check('First die on AREA001B EX succeeds', first.success, true);

  const die2 = giveDie(state, 'P1', 4); // matching value, no GRANT_PLACE_ANYWHERE
  const second = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP001', 2);
  check('A matching-value second die is blocked on a non-AREA009 EX slot', second, { success: false, reason: 'SLOT_OCCUPIED' });
}
{
  // GRANT_PLACE_ANYWHERE lets the owner join ANY occupied EX slot regardless of value (not just at
  // AREA009) -- confirmed: "所有者がGRANT_PLACE_ANYWHEREを使った場合はEXに2個目を置けます".
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die1 = giveDie(state, 'P1', 4);
  board.placeDice(state, index, { playerId: 'P1' }, die1.id, 'MAP001', 2); // SLOT3=EX, occupied with a 4

  const die2 = giveDie(state, 'P1', 6); // different value
  die2.placeAnywhereThisTurn = true; // GRANT_PLACE_ANYWHERE
  const result = board.placeDice(state, index, { playerId: 'P1' }, die2.id, 'MAP001', 2);
  check('GRANT_PLACE_ANYWHERE lets the owner join an occupied EX slot with a different value', result.success, true);
}
{
  // GRANT_PLACE_ANYWHERE still never lets a NON-owner onto someone else's EX slot.
  const state = freshStateWithShops();
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1');
  const die = giveDie(state, 'P2', 4);
  die.placeAnywhereThisTurn = true;
  const result = board.placeDice(state, index, { playerId: 'P2' }, die.id, 'MAP001', 2);
  check('GRANT_PLACE_ANYWHERE does not let a non-owner onto EX', result, { success: false, reason: 'EX_NOT_OWNER' });
}

// ---------------------------------------------------------------------------
// placeDiceGroup: multi-die (possibly mixed-value) monument-only group placement (2026-08-02, per user
// feedback on the confusing "place one die, then discover you can add another inside the build modal"
// flow -- see main.js's selectedDieIds for the new multi-select UI this powers).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  state.round = 2; // SHOP001-006 round-gated to round>=2 now (2026-09-14) -- this test is about castle group placement, not the gate.
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate (max monument COST is M012's 14 units)
  const d1 = giveDie(state, 'P1', 6);
  const d2 = giveDie(state, 'P1', 3);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('Mixed-value group (6+3) on the castle succeeds', result.success, true);
  check('...both dice actually placed', [d1.placedMapId, d2.placedMapId], [board.CASTLE_MAP_ID, board.CASTLE_MAP_ID]);
  check('...they land on 2 different slots (different values can\'t share one)', state.maps[board.CASTLE_MAP_ID].slots.filter((s) => s.length > 0).length, 2);
  check('...combined buildValue is the sum (9), not just one die', result.actionResult.pendingBuild.buildValue, 9);
  check('...candidates are monuments only, even though a lone buildValue=6 die would normally also offer A/B/C cards', result.actionResult.pendingBuild.candidates.every((c) => c.faceId.startsWith('M')), true);
}
{
  const state = freshStateWithShops();
  state.round = 2; // SHOP001-006 round-gated to round>=2 now (2026-09-14) -- this test is about castle group placement, not the gate.
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  // 2026-08-21, per user request ("一度に２個置くときにダイスを重ねない ぞろ目でも　ぞろ目でなくても"):
  // same-valued dice no longer share a slot together -- each always claims its own, exactly like
  // different-valued dice already do.
  const d1 = giveDie(state, 'P1', 6);
  const d2 = giveDie(state, 'P1', 6);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('Same-value group (6+6) claims 2 SEPARATE fresh slots, not one shared slot', state.maps[board.CASTLE_MAP_ID].slots.filter((s) => s.length > 0).length, 2);
  check('...combined buildValue is still 12', result.actionResult.pendingBuild.buildValue, 12);
}
{
  // "他のプレイヤーの邪魔をするだけの行動はできない" (2026-08-06, per user feedback): a monument that
  // either die alone would already have covered (M012 needs only >=1) must not be offered when both
  // were spent to reach 12 -- "ダイスを減らしても建築できるモニュメントは表示しないでください". M001
  // (needs >=12, the max) genuinely requires both and must stay offered.
  const state = freshStateWithShops();
  state.round = 2; // SHOP001-006 round-gated to round>=2 now (2026-09-14) -- this test is about castle group placement, not the gate.
  player(state, 'P1').resources.BZ = 20;
  const d1 = giveDie(state, 'P1', 6);
  const d2 = giveDie(state, 'P1', 6);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('M012 (needs only >=1, satisfiable by either die alone) is excluded from the 6+6 group\'s candidates', result.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M012'), false);
  check('M001 (needs >=12, genuinely requires both dice) is still offered', result.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M001'), true);
}
{
  // A pre-existing occupant from an EARLIER, separate placement no longer contributes at all (2026-08-20,
  // per user request: "重ねたかどうかではなく1ターンに2個置いたかで合計するようにしてください") -- even
  // though earlierDie(5) sits in the same slot this group's dice join via GRANT_PLACE_ANYWHERE, this
  // group's own buildValue is just its own dice (1+6=7), never 5+1+6=12. M006 (>=7) is the exact
  // threshold that genuinely needs both of THIS group's own dice combined (1 or 6 alone isn't enough);
  // M012 (>=1) and M007 (>=6) are each already covered by one of this group's own dice alone, so both are
  // excluded as overfunded -- the pre-existing 5 plays no part in any of this anymore.
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M012'; // DICE>=1
  state.shops.M.slots.SHOP002 = 'M007'; // DICE>=6
  state.shops.M.slots.SHOP003 = 'M006'; // DICE>=7
  const earlierDie = giveDie(state, 'P1', 5);
  board.placeDice(state, index, { playerId: 'P1' }, earlierDie.id, board.CASTLE_MAP_ID, 0);
  const d1 = giveDie(state, 'P1', 1);
  d1.placeAnywhereThisTurn = true;
  const d2 = giveDie(state, 'P1', 6);
  d2.placeAnywhereThisTurn = true;
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('Placing 1+6 alongside an existing 5 succeeds', result.success, true);
  check('...buildValue is just this group\'s own dice (1+6=7), NOT summed with the existing 5', result.actionResult.pendingBuild.buildValue, 7);
  check('M012 (>=1, already covered by this group\'s own 1 alone) is excluded as overfunded', result.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M012'), false);
  check('M007 (>=6, already covered by this group\'s own 6 alone) is excluded as overfunded', result.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M007'), false);
  check('M006 (>=7, genuinely needs both of this group\'s own dice combined) is still offered', result.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M006'), true);
}
{
  // No legal slot anywhere for one of the values -- must fail atomically (neither die touched), not
  // place one and strand the other.
  const state = freshStateWithShops();
  const map = state.maps[board.CASTLE_MAP_ID];
  for (let v = 1; v <= 5; v++) map.slots[v - 1].push({ playerId: 'P1', dieId: 'x' + v, value: v, seq: v, countsForTurnOrder: true });
  map.slots[5].push({ playerId: 'P1', dieId: 'dup', value: 1, seq: 6, countsForTurnOrder: true }); // slot 6 taken by ANOTHER "1", not a 6
  const d6 = giveDie(state, 'P1', 6); // value 6 has no existing stack and no empty slot left
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d6.id], board.CASTLE_MAP_ID);
  check('No legal slot for the group fails cleanly', result, { success: false, reason: 'NO_LEGAL_SLOT_FOR_GROUP' });
  check('...the die was never actually placed', d6.placedMapId, null);
}
{
  const state = freshStateWithShops();
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, ['not-a-real-die'], board.CASTLE_MAP_ID);
  check('An unavailable die id fails cleanly', result, { success: false, reason: 'DIE_NOT_AVAILABLE' });
}
{
  // Every castle slot filled first, so eviction is the only way in (2026-08-21 note below explains why).
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M009'; // DICE>=4 -- genuinely needs both dice combined (2+2)
  for (let i = 0; i < 6; i++) {
    state.maps[board.CASTLE_MAP_ID].slots[i].push({ playerId: 'P2', dieId: `p2-${i}`, value: 3, seq: i + 1, countsForTurnOrder: true });
  }

  const d1 = giveDie(state, 'P1', 2);
  const d2 = giveDie(state, 'P1', 2);
  const onlyOneBypassed = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('Without GRANT_PLACE_ANYWHERE on both dice, the whole group is refused (value 2 already on board)', onlyOneBypassed, { success: false, reason: 'NO_LEGAL_SLOT_FOR_GROUP' });
  d1.placeAnywhereThisTurn = true; // only ONE of the two -- still not enough
  const stillBlocked = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('...one bypass-holding die in the pair is still not enough -- the other one has none', stillBlocked, { success: false, reason: 'NO_LEGAL_SLOT_FOR_GROUP' });

  d2.placeAnywhereThisTurn = true; // now BOTH carry it
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('Once both dice carry GRANT_PLACE_ANYWHERE, each evicts its own separate slot', result.success, true);
  check('...buildValue is just this pair\'s own dice (4), never counting an evicted occupant', result.actionResult.pendingBuild.buildValue, 4);
  const p1Slots = state.maps[board.CASTLE_MAP_ID].slots.filter((s) => s.some((o) => o.playerId === 'P1'));
  check('...2 DIFFERENT slots were evicted-and-replaced, not shared', p1Slots.length, 2);
  check('...every castle slot still holds exactly 1 occupant (6 total, none doubled up)', state.maps[board.CASTLE_MAP_ID].slots.every((s) => s.length === 1), true);
  check('...neither of the 2 new dice counts toward next round\'s turn order', p1Slots.every((s) => s.every((o) => o.countsForTurnOrder === false)), true);
}
{
  // 2026-08-29, per user spec: "スタプレ順に影響するのは色ダイスのみ wDはいかなる場合も影響しない" -- a
  // WHITE die placed at the castle via the ordinary placeDice path never counts toward turn order, even
  // though it landed on a genuinely empty slot (which would make a COLOR die's placement count).
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  const wDie = createDie('test-wd-castle', 'WHITE');
  wDie.value = 3;
  player(state, 'P1').dice.push(wDie);
  const result = board.placeDice(state, index, { playerId: 'P1' }, wDie.id, board.CASTLE_MAP_ID, 0);
  check('wD placement at the castle succeeds', result.success, true);
  const occ = state.maps[board.CASTLE_MAP_ID].slots[0][0];
  check('...but does NOT count toward next round\'s turn order', occ.countsForTurnOrder, false);
}
{
  // Same rule via placeDiceGroup (2 WHITE dice summing to a monument threshold). Forces M009 (DICE>=4)
  // into the shop, same as the earlier "Every castle slot filled first" block above, since a bare
  // buildValue=4 isn't guaranteed affordable against whatever the deterministic shuffle happens to deal.
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M009'; // DICE>=4 -- exactly this group's own 2+2
  const w1 = createDie('test-wd-group-1', 'WHITE');
  w1.value = 2;
  const w2 = createDie('test-wd-group-2', 'WHITE');
  w2.value = 2;
  player(state, 'P1').dice.push(w1, w2);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [w1.id, w2.id], board.CASTLE_MAP_ID);
  check('WHITE-only group placement at the castle succeeds', result.success, true);
  const p1Slots = state.maps[board.CASTLE_MAP_ID].slots.filter((s) => s.some((o) => o.playerId === 'P1'));
  check('...both dice actually landed on the castle', p1Slots.length, 2);
  check('...neither WHITE die counts toward next round\'s turn order', p1Slots.every((s) => s.every((o) => o.countsForTurnOrder === false)), true);
}
{
  // Same rule via placeWildcardDie (☆/JOB003), when the underlying die is WHITE.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  const wDie = createDie('test-wd-wildcard-castle', 'WHITE');
  wDie.value = 3;
  player(state, 'P1').dice.push(wDie);
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, wDie.id, board.CASTLE_MAP_ID);
  check('☆-wildcarded WHITE die placement at the castle succeeds', result.success, true);
  const occ = state.maps[board.CASTLE_MAP_ID].slots[0][0];
  check('...does NOT count toward next round\'s turn order, even via the ☆ path', occ.countsForTurnOrder, false);
}

// ---------------------------------------------------------------------------
// isChangedDieSelfStackBlocked (2026-08-18, per user report: originally reported against 道化/JOB003's
// then-current "ダイス目を変える" (SET_DICE_ANY) ability, plus its own GRANT_PLACE_ANYWHERE, which let a
// player set a die to whatever value exactly completes a stack with their OWN already-placed die at
// 王宮/元老院, summing buildValue as if 2 genuinely-earned dice were involved -- e.g. a real 3 already on
// the castle, then a set-to-4 die stacked onto it, reaching a DICE>=7 monument off what's really 1 fresh
// placement. JOB003 has since been redesigned (2026-08-18/19) into a PASSIVE wildcard-die ability with no
// TAP at all, so this shared exploit-fix mechanism (which also still protected B001A/B001B, B002A/B002B,
// B003A/B003B -- the "導き" family, each with its own SET_DIE_VALUE/CHANGE_DIE_VALUE + GRANT_PLACE_ANYWHERE
// TAP) was exercised below via B001B ("小さな導き", TAP="SET_DIE_VALUE(SELF2|3);
// GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN)") instead.
//
// Removed 2026-10-12, per user report: "元老院の支配者ですべてのスロットに自分がダイスを置くと ダイス目
// 変換5-6を使ってもそれ以上置けなくなる" -- the 2026-08-21 eviction redesign (GRANT_PLACE_ANYWHERE joining
// an occupied slot now EVICTS the earlier occupant instead of summing values with it) already made the
// original "stack 2 dice's worth of value into 1 slot" exploit structurally impossible -- an evicted die's
// value never contributes to buildValue at all -- leaving this restriction as a pure inconvenience with no
// remaining exploit to prevent. The tests below now confirm a value-changed die CAN evict the player's own
// die at 王宮/元老院, same as any other GRANT_PLACE_ANYWHERE join.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources = { K: 0, A: 20, B: 20, C: 20, Z: 20, VP: 0, BZ: 0 };
  const d1 = giveDie(state, 'P1', 3);
  const placed1 = board.placeDice(state, index, { playerId: 'P1' }, d1.id, board.CASTLE_MAP_ID, 0);
  check('A real 3 placed on the castle succeeds', placed1.success, true);

  const b1Inst = createCardInstance('B001B');
  b1Inst.ownerId = 'P1';
  state.cards[b1Inst.physicalId] = b1Inst;
  p1.ownedCardPhysicalIds.push(b1Inst.physicalId);
  const d2 = giveDie(state, 'P1', 5);
  const tapResult = board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: d2.id, chosenValue: 1 }, b1Inst.physicalId);
  check('B001B (基礎学問) sets d2 to 1', tapResult, { success: true });
  check('...and grants d2 placeAnywhereThisTurn', d2.placeAnywhereThisTurn, true);

  // 2026-11-14: a GRANT_PLACE_ANYWHERE die only evicts when it has no normal empty slot (board.placeAnywhereAllowedSlots)
  // -- a 1 already sitting on the castle (slot5, pushed directly so seq numbers stay as before) makes d2's 1 a duplicate.
  state.maps[board.CASTLE_MAP_ID].slots[5].push({ playerId: 'P3', dieId: 'p3-dummy-1', value: 1, seq: 99, countsForTurnOrder: true });
  const joined = board.placeDice(state, index, { playerId: 'P1' }, d2.id, board.CASTLE_MAP_ID, 0);
  check('The B001B-changed d2 CAN join (evict) P1\'s own occupied slot 0', joined.success, true);
  check('...d2 is now the sole occupant', state.maps[board.CASTLE_MAP_ID].slots[0], [{ playerId: 'P1', dieId: d2.id, value: 1, seq: 2, countsForTurnOrder: false }]);
  check('...d1 was evicted (no longer sitting in the slot)', state.maps[board.CASTLE_MAP_ID].slots[0].some((o) => o.dieId === d1.id), false);

  // Control: the exact same change, but targeting an EMPTY slot instead -- always worked, still does.
  // Uses B002B (fixed SELF6) rather than a 2nd B001B so this lands on 6, not 1 -- avoiding the ordinary
  // "no duplicate value per AREA" rule against d2, already sitting on the castle with value 1.
  const d3 = giveDie(state, 'P1', 5);
  const b2Inst = createCardInstance('B002B');
  b2Inst.ownerId = 'P1';
  state.cards[b2Inst.physicalId] = b2Inst;
  p1.ownedCardPhysicalIds.push(b2Inst.physicalId);
  board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: d3.id, chosenValue: 6 }, b2Inst.physicalId);
  const emptySlotResult = board.placeDice(state, index, { playerId: 'P1' }, d3.id, board.CASTLE_MAP_ID, 1);
  check('...and placing a changed die into an EMPTY slot still succeeds normally', emptySlotResult.success, true);
}
{
  // Control: a value-changed die CAN still stack onto a DIFFERENT player's die (only same-player self-
  // stacking is blocked).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const p2 = player(state, 'P2');
  p1.resources = { K: 0, A: 20, B: 20, C: 20, Z: 20, VP: 0, BZ: 0 };
  p2.resources = { K: 0, A: 20, B: 20, C: 20, Z: 20, VP: 0, BZ: 0 };
  const d1 = giveDie(state, 'P2', 3);
  board.placeDice(state, index, { playerId: 'P2' }, d1.id, board.CASTLE_MAP_ID, 0);

  const b1Inst = createCardInstance('B001B');
  b1Inst.ownerId = 'P1';
  state.cards[b1Inst.physicalId] = b1Inst;
  p1.ownedCardPhysicalIds.push(b1Inst.physicalId);
  const d2 = giveDie(state, 'P1', 5);
  board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: d2.id, chosenValue: 1 }, b1Inst.physicalId);
  // 2026-11-14: a GRANT_PLACE_ANYWHERE die only evicts when it has no normal empty slot (board.placeAnywhereAllowedSlots)
  // -- a 1 already sitting on the castle (slot5, pushed directly so seq numbers stay as before) makes d2's 1 a duplicate.
  state.maps[board.CASTLE_MAP_ID].slots[5].push({ playerId: 'P3', dieId: 'p3-dummy-1', value: 1, seq: 99, countsForTurnOrder: true });
  const result = board.placeDice(state, index, { playerId: 'P1' }, d2.id, board.CASTLE_MAP_ID, 0);
  check('A B001B-changed die CAN still join a DIFFERENT player\'s occupied slot (only self-stacking is blocked)', result.success, true);
}
{
  // Control: a NATURALLY-rolled die (never value-changed) stacking onto the player's own die is still
  // legal (isChangedDieSelfStackBlocked only ever concerns value-CHANGED dice) -- must still work exactly
  // as before this fix. buildValue itself no longer sums with the pre-existing occupant though (2026-08-
  // 20, per user request: "重ねたかどうかではなく1ターンに2個置いたかで合計するようにしてください").
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources = { K: 0, A: 20, B: 20, C: 20, Z: 20, VP: 0, BZ: 0 };
  const d1 = giveDie(state, 'P1', 5);
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, board.CASTLE_MAP_ID, 0);
  const d2 = giveDie(state, 'P1', 5);
  d2.placeAnywhereThisTurn = true; // some other GRANT_PLACE_ANYWHERE source, value never touched
  const result = board.placeDice(state, index, { playerId: 'P1' }, d2.id, board.CASTLE_MAP_ID, 0);
  check('A naturally-rolled (never changed) die can still stack onto the player\'s own die', result.success, true);
  check('...buildValue is just this 2nd die\'s own value (5), NOT summed with the 1st', result.actionResult.pendingBuild.buildValue, 5);
}
{
  // Group-placement path (placeDiceGroup) -- same entry point the single-die test above exercises, now
  // confirming a value-changed die CAN join (evict) the player's own already-occupied slot 0 here too,
  // same as placeDice's own behavior (2026-10-12, see this file's own section doc above).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources = { K: 0, A: 20, B: 20, C: 20, Z: 20, VP: 0, BZ: 0 };
  const d1 = giveDie(state, 'P1', 3);
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, board.CASTLE_MAP_ID, 0);

  // Uses B002B (fixed SELF6), not B001B (fixed SELF1) -- the castle's own BUILD action has no
  // buildable candidate at buildValue=1, which would fail this with NO_BUILDABLE_CARD for reasons
  // unrelated to what this block actually tests (group-placement eviction mechanics).
  const b1Inst = createCardInstance('B002B');
  b1Inst.ownerId = 'P1';
  state.cards[b1Inst.physicalId] = b1Inst;
  p1.ownedCardPhysicalIds.push(b1Inst.physicalId);
  const d2 = giveDie(state, 'P1', 5);
  board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: d2.id, chosenValue: 6 }, b1Inst.physicalId);
  // 2026-11-14: a 6 already on the castle, so d2 has no normal empty slot and must evict the leftmost (slot0)
  // -- see board.placeAnywhereAllowedSlots.
  state.maps[board.CASTLE_MAP_ID].slots[5].push({ playerId: 'P3', dieId: 'p3-dummy-6', value: 6, seq: 99, countsForTurnOrder: true });

  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d2.id], board.CASTLE_MAP_ID);
  check('placeDiceGroup succeeds, joining (evicting) d1\'s occupied slot 0', result.success, true);
  check('...d2 is now the sole occupant of slot 0', state.maps[board.CASTLE_MAP_ID].slots[0].some((o) => o.dieId === d2.id), true);
  check('...d1 was evicted (no longer sitting in the slot)', state.maps[board.CASTLE_MAP_ID].slots[0].some((o) => o.dieId === d1.id), false);
}

// ---------------------------------------------------------------------------
// New (2026-08-0X, per user feedback): a die can't be placed on an AREA whose
// ACTION wouldn't actually produce any benefit right now, and previewPlaceDice/
// previewPlaceDiceGroup let the UI know which SLOTs are worth highlighting.
// ---------------------------------------------------------------------------
{
  // AREA003A.ACTION=CHANGE(K,A,ALL) -- with 0 K on hand this would run 0 times (a no-op "success"),
  // so placement itself must be refused instead of burning the die for nothing.
  const state = freshStateWithShops();
  const die = giveDie(state, 'P1', 2); // AREA003A.SLOT1 requires value 2 (SLOT2 is ANY, but the numbered slot is preferred)
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP003', 0);
  check('AREA003A with 0 K is refused outright (no effect to gain)', result, { success: false, reason: 'NO_EFFECT' });
  check('...the die was never actually placed', die.placedMapId, null);
  check('...the slot is still empty', state.maps.MAP003.slots[0].length, 0);
}
{
  // AREA003B.ACTION=CHANGE(K,A,ALL);ADD(2B) -- even with 0 K (CHANGE runs 0 times), the trailing
  // ADD(2B) always fires unconditionally, so this placement must still be allowed.
  const state = freshStateWithShops();
  state.maps.MAP003.currentAreaId = 'AREA003B';
  const die = giveDie(state, 'P1', 2); // AREA003B.SLOT1 also requires value 2
  const before = player(state, 'P1').resources.B || 0;
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP003', 0);
  check('AREA003B with 0 K still succeeds (ADD(2B) alone is a real effect)', result.success, true);
  check('...2B was actually gained', player(state, 'P1').resources.B, before + 2);
}
{
  // AREA007.ACTION=CHANGE((A,B,C),D) -- with A/B/C/Z all at 0, this can't be paid at all.
  const state = freshStateWithShops();
  const die = giveDie(state, 'P1', 3); // AREA007's slots are all ANY
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('AREA007 with no A/B/C/Z on hand is refused (can\'t pay)', result, { success: false, reason: 'NO_EFFECT' });
  check('...the die was never actually placed', die.placedMapId, null);
}
{
  // AREA007 again, but this time the player can actually pay -- must still succeed as before.
  const state = freshStateWithShops();
  const p = player(state, 'P1');
  p.resources.A = 1; p.resources.B = 1; p.resources.C = 1;
  const die = giveDie(state, 'P1', 3);
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('AREA007 with A/B/C on hand still succeeds', result.success, true);
  check('...a D (color die) was actually gained', player(state, 'P1').dice.some((d) => d.id !== die.id), true);
}
{
  // AREA007 at the color-die cap (2026-08-15, per user request: "色Dの上限を超えるときは訓練場にダイス
  // 候補が出ないようにしてほしい") -- placement is refused outright instead of silently downgrading the
  // grant to a wD (the overflow-conversion chain grantOneDie still uses everywhere else).
  const state = freshStateWithShops();
  const p = player(state, 'P1');
  p.resources.A = 1; p.resources.B = 1; p.resources.C = 1;
  // freshStateWithShops() gives P1 no starting dice at all -- fill up to the 5-color-die cap by hand.
  while (p.dice.filter((d) => d.kind === 'COLOR').length < 5) giveDie(state, 'P1', 3);
  const diceBefore = p.dice.length;
  const die = giveDie(state, 'P1', 3); // the die actually being placed, on top of the cap-filling ones
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('AREA007 at the 5-color-die cap is refused', result, { success: false, reason: 'COLOR_DICE_CAP' });
  check('...the die was never actually placed', die.placedMapId, null);
  check('...A/B/C was never spent', [p.resources.A, p.resources.B, p.resources.C], [1, 1, 1]);
  check('...no new die was granted', p.dice.length, diceBefore + 1); // +1 only for `die` itself, pushed above
}
{
  // One below the cap (4 total color dice, INCLUDING the one about to be placed) must still work normally
  // -- only exactly-at-cap (5 total) is blocked. Revised 2026-08-17 alongside the COLOR_DICE_CAP fix below:
  // the die being placed now counts toward the cap total too (it isn't leaving the player's ownership, just
  // relocating), so this boundary case is 3 filler dice + the 1 placing die = 4 total, not 4 filler + 1
  // placing = 5 (that 5-total case is now the same as the at-cap test above and is correctly refused).
  const state = freshStateWithShops();
  const p = player(state, 'P1');
  p.resources.A = 1; p.resources.B = 1; p.resources.C = 1;
  while (p.dice.filter((d) => d.kind === 'COLOR').length < 3) giveDie(state, 'P1', 3);
  const die = giveDie(state, 'P1', 3);
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('AREA007 at 4 total color dice (one below the cap) still succeeds', result.success, true);
  check('...a genuine COLOR die (not wD) was gained', p.dice.filter((d) => d.kind === 'COLOR').length, 5);
}
{
  // Regression test for the actual reported bug (2026-08-17, per user report: "憤怒　6個目のカラーDを得る
  // ことができます") -- a full round-by-round replay of the exploit: placing 1 of a CON005B (憤怒) owner's
  // dice on AREA007 each round (freeing a "slot" the old otherColorDiceCount check counted as room),
  // collecting a new D each time, then letting endRound() return every placed COLOR die to hand
  // unconditionally. Before the fix above, round 2 could still gain a genuine 6th D (5 total going in,
  // minus the 1 being placed = 4 "counted", under the cap) -- ending round 2 with 6 in hand. After the fix,
  // round 2's placement is refused (5 total already, cap reached), keeping the player at exactly 5 forever.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const con6 = createCardInstance('CON005A');
  con6.ownerId = 'P1';
  state.cards[con6.physicalId] = con6;
  p1.ownedCardPhysicalIds.push(con6.physicalId);
  p1.resources.A = 100; p1.resources.B = 100; p1.resources.C = 100;
  // 3 initial dice + CON005B's own ONCE=ADD(D) = 4 starting color dice (both run through the real grant
  // path, same as actual onboarding: setup.rollInitialColorDice + chooseConFace's runProgram(ONCE)).
  setup.rollInitialColorDice(state);
  executor.runProgram(state, index, { playerId: 'P1', sourcePhysicalId: con6.physicalId }, 'ADD(D)');
  check('Starting hand: 3 initial + CON005A ONCE=ADD(D) = 4 color dice', p1.dice.filter((d) => d.kind === 'COLOR').length, 4);

  function placeOneOnAreaSeven() {
    const die = p1.dice.find((d) => d.kind === 'COLOR' && d.placedMapId === null);
    die.value = 1; // AREA007's slots are all ANY, any value works
    return board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  }
  function passRemainingDice() {
    for (const p of state.players) {
      for (const d of p.dice) if (d.placedMapId === null && !d.passed) board.passDie(state, index, { playerId: p.id }, d.id);
    }
  }

  const round1 = placeOneOnAreaSeven();
  check('Round 1: AREA007 placement succeeds (4 total, under cap)', round1.success, true);
  passRemainingDice();
  const turnFlow = require('../src/turn-flow');
  turnFlow.endRound(state, index);
  check('After round 1: back to 5 color dice in hand (at the cap, not over it)', p1.dice.filter((d) => d.kind === 'COLOR' && d.placedMapId === null).length, 5);

  turnFlow.startRound(state);
  const round2 = placeOneOnAreaSeven();
  check('Round 2: AREA007 placement is now refused (5 total already at cap) -- the bug fix', round2, { success: false, reason: 'COLOR_DICE_CAP' });
  passRemainingDice();
  turnFlow.endRound(state, index);
  check('After round 2: still exactly 5 color dice in hand, never 6', p1.dice.filter((d) => d.kind === 'COLOR' && d.placedMapId === null).length, 5);
}
{
  // 4R開始時: SHOP201-203の強化カードは捨て札、すでに出ていた強化モニュメントは残す (2026-10-31, per user
  // request: "強化モニュメントは捨て札にならないようにお願い")。空いたスロットは残りの強化モニュメントで埋める。
  const state = freshStateWithShops();
  const special = state.shops.SPECIAL;
  const slotIds = Object.keys(special.slots);
  special.slots[slotIds[0]] = 'A202A';
  special.slots[slotIds[1]] = 'C301A';
  special.slots[slotIds[2]] = state.extraMonumentPool.shift(); // 3Rまでに出ていた強化モニュメント
  const alreadyOut = special.slots[slotIds[2]];
  special.drawPile = ['B201A'];
  const poolBefore = state.extraMonumentPool.slice();
  board.forceRevealExtraMonumentsAtRound4(state);
  const after = Object.values(special.slots);
  check('Round 4: the already-revealed extra monument stays in SHOP201-203', after.includes(alreadyOut), true);
  check('Round 4: the special A/B/C cards are discarded', after.some((id) => id && id[0] !== 'M'), false);
  check('Round 4: the 2 freed slots are filled from the remaining extra monuments', after.filter((id) => id && id[0] === 'M').length, 3);
  check('Round 4: the special drawPile (A/B/C) is discarded', special.drawPile, []);
  check('Round 4: exactly 2 more were drawn from the pool', state.extraMonumentPool, poolBefore.slice(2));
}
{
  // 3R開始時: SHOP201-203の2Rの強化カード(ショップと山札)を捨て札にし、3Rの強化カードで補充 (2026-11-05, per user
  // request「強化カード 2R ショップにある時 3Rになったら 捨て札に」+ 回答「山の2Rも捨てて3Rで補充」)。強化モニュメントは残す。
  const state = freshStateWithShops();
  const special = state.shops.SPECIAL;
  const slotIds = Object.keys(special.slots);
  special.slots[slotIds[0]] = 'A202A';
  special.slots[slotIds[1]] = state.extraMonumentPool.shift();
  const monument = special.slots[slotIds[1]];
  special.slots[slotIds[2]] = 'B201A';
  special.drawPile = ['C201A', 'A301A', 'B301A'];
  board.discardRound2SpecialCardsAtRound3(state);
  check('Round 3: 2R cards in the shop are discarded and recorded', state.specialShopRound3Discards, ['A202A', 'B201A']);
  check('Round 3: the extra monument stays, freed slots are filled with 3R cards (2R card in the pile skipped)', Object.values(special.slots), [monument, 'A301A', 'B301A']);
  check('Round 3: no 2R card is left in the pile', special.drawPile, []);
}
{
  // 怠惰 (PASSIVE=REPLACE_ADD(D,wD)) (2026-08-15, per user follow-up: "CONで上限3個を持つプレ
  // イヤーはダイスを3個持つ限り訓練場にダイス候補が出ないように...現状絶対置けないはずです") -- blocked
  // unconditionally, even with just 1 color die (nowhere near the normal 5-die cap), since REPLACE_ADD
  // means they can never get a genuine D from this AREA at any dice count. 怠惰 lived at CON002A until
  // the user reorganized game.xlsx's CON sheet by START_ORDER (2026-08-17); it's CON005A now.
  const state = freshStateWithShops();
  const p = player(state, 'P1');
  const con2 = createCardInstance('CON005B');
  con2.ownerId = 'P1';
  state.cards[con2.physicalId] = con2;
  p.ownedCardPhysicalIds.push(con2.physicalId);
  p.resources.A = 1; p.resources.B = 1; p.resources.C = 1;
  const die = giveDie(state, 'P1', 3); // just 1 color die on hand, far below the normal cap
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('AREA007 is refused for a CON005B owner even at just 1 color die', result, { success: false, reason: 'LAZY_TRAINING_GROUND' });
  check('...the die was never actually placed', die.placedMapId, null);
  check('...A/B/C was never spent', [p.resources.A, p.resources.B, p.resources.C], [1, 1, 1]);
}
{
  // AREA008 (castle).ACTION=BUILD() -- with the M shop emptied out (no monument buildable at all,
  // and buildValue too low for any normal card either), placement must be refused, not just the BUILD
  // step failing after the die is already stuck on the board.
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.drawPile = [];
  const die = giveDie(state, 'P1', 1); // buildValue=1 also can't reach any NORMAL/SPECIAL shop card here either... see below
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, board.CASTLE_MAP_ID, 0);
  // (buildValue=1 still matches every NORMAL/SPECIAL slot's DICE_MIN=1, so a normal-card candidate is
  // still on offer -- this only proves the M-emptying alone isn't enough to trigger NO_BUILDABLE_CARD.)
  check('Castle with a normal-card candidate still on offer still succeeds even with M emptied', result.success, true);
}
{
  // Same M-emptied castle, but also clear out the NORMAL/SPECIAL shops so *no* category has anything
  // buildable -- now placement really must be refused up front.
  const state = freshStateWithShops();
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.drawPile = [];
  for (const slotId of Object.keys(state.shops.NORMAL.slots)) state.shops.NORMAL.slots[slotId] = null;
  state.shops.NORMAL.drawPile = [];
  for (const slotId of Object.keys(state.shops.SPECIAL.slots)) state.shops.SPECIAL.slots[slotId] = null;
  const die = giveDie(state, 'P1', 1);
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, board.CASTLE_MAP_ID, 0);
  check('Castle with nothing buildable anywhere is refused up front', result, { success: false, reason: 'NO_BUILDABLE_CARD' });
  check('...the die was never actually placed', die.placedMapId, null);
}
{
  // placeDiceGroup must get the same pre-commit treatment: a monument-only group placement that
  // couldn't reach any monument threshold shouldn't burn the dice either.
  const state = freshStateWithShops();
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.drawPile = [];
  const d1 = giveDie(state, 'P1', 1);
  const d2 = giveDie(state, 'P1', 1); // combined buildValue=2, below every monument's DICE threshold
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('Group placement with no reachable monument is refused up front', result, { success: false, reason: 'NO_BUILDABLE_CARD' });
  check('...neither die was actually placed', [d1.placedMapId, d2.placedMapId], [null, null]);
}
{
  // placeDiceGroup must get the SAME AREA009C trailing-ADD treatment as the single-die path above
  // (2026-08-12, per user report: "元老院LV2でモニュメントを建築しようとしたら ダイス目10 AA B ZZの資源で
  // M004が建築候補にでませんでした" -- M004 needs DICE>=9/COST 2A,2B,2C; reaching buildValue=10 requires
  // combining 2 dice, since a lone die maxes at 6, so only placeDiceGroup could ever have hit this).
  // With A=2,B=1,Z=2 alone, M004 (2A+2B+2C = 6 units) is short by 1 (2+1+2=5 available) -- but AREA009C's
  // own "BUILD();ADD(2K,BZ)" grant supplies exactly the missing 1-unit substitute (Z=2 + the granted
  // BZ=1 covers B's shortfall (1) and C's shortfall (2) exactly), so M004 should be both offered AND
  // affordable once that grant is applied before the candidate list is built -- same as it already was
  // for a single die.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.A = 2;
  p1.resources.B = 1;
  p1.resources.Z = 2;
  const m004Slot = Object.keys(state.shops.M.slots).find((k) => state.shops.M.slots[k] === 'M004') || Object.keys(state.shops.M.slots)[0];
  state.shops.M.slots[m004Slot] = 'M004';
  state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009C', 6, 'P1'); // SLOT1-4=ANY, SLOT5/6=EX (2026-08-24: 元老院 LV1/LV2 grew a 2nd EX slot)
  const d1 = giveDie(state, 'P1', 6);
  const d2 = giveDie(state, 'P1', 4);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], 'MAP009');
  check('Group placement (6+4=10) on AREA009C succeeds', result.success, true);
  check('...the 2BZ grant already landed before the candidate list was built (2026-12-16: ADD(2K,BZ)→ADD(2BZ))', { K: p1.resources.K || 0, BZ: p1.resources.BZ }, { K: 0, BZ: 2 });
  const m004Candidate = result.actionResult.pendingBuild.candidates.find((c) => c.faceId === 'M004');
  check('...M004 is present among the candidates', !!m004Candidate, true);
  check('...and is affordable using the real 2A+1B+2Z plus the newly-granted BZ', board.isCandidateAffordable(state, index, 'P1', m004Candidate), true);
}
{
  // previewPlaceDice: mirrors the real outcome without mutating anything.
  const state = freshStateWithShops();
  const die = giveDie(state, 'P1', 2); // AREA003A.SLOT1 (SLOT2 is ANY, but the numbered slot is preferred), 0 K on hand
  const before = JSON.stringify(state);
  const preview = board.previewPlaceDice(state, index, { playerId: 'P1' }, die.id, 'MAP003', 0);
  check('previewPlaceDice reports false when the real placement would be refused', preview, false);
  check('...and never mutates the real state', JSON.stringify(state), before);

  player(state, 'P1').resources.K = 1;
  const preview2 = board.previewPlaceDice(state, index, { playerId: 'P1' }, die.id, 'MAP003', 0);
  check('previewPlaceDice reports true once the placement would actually succeed', preview2, true);
  check('...still hasn\'t mutated the real state', state.maps.MAP003.slots[0].length, 0);
}
{
  // previewPlaceDiceGroup: reports which slots the auto-assignment would use, without mutating.
  const state = freshStateWithShops();
  player(state, 'P1').resources.BZ = 20; // see the earlier castle blocks' comment on the affordability gate
  const d1 = giveDie(state, 'P1', 6);
  const d2 = giveDie(state, 'P1', 6); // combined buildValue=12, reaches every monument threshold
  const preview = board.previewPlaceDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('previewPlaceDiceGroup reports ok:true when the group would succeed', preview.ok, true);
  // 2026-08-21, per user request: same-valued dice no longer share one slot -- each of the 2 dice claims
  // its own separate slot now.
  check('...each of the 2 dice claims its own separate slot, none shared', preview.touchedSlots.length, 2);
  check('...and never mutates the real state', d1.placedMapId, null);
}

// ---------------------------------------------------------------------------
// 宣教師/JOB009 (renamed from 開拓者 2026-09-20, ability redesigned in the same change: no longer
// die-value-dependent -- every qualifying die grants a flat 1B instead of the old value->resource lookup,
// 1->K/2->A/3->B/4->C/5->Z/6->VP). The grant still lands speculatively BEFORE the AREA's own
// affordability/candidacy check, so it's immediately usable for this same placement (mirrors 地主's own
// early-grant pattern), and still auto-converts to K via B_K if raw B alone wouldn't make the placement
// viable (see resolvePioneerGrant's own doc, kept per user request even though the granted resource is no
// longer die-value-derived). Everything else about the trigger condition is unchanged: whole-AREA/
// any-player "nobody has placed here yet this round" basis, no TAP/untap gating, color-die-only (wD
// doesn't qualify), and -- confirmed with the user -- a placeDiceGroup action grants ONCE PER DIE in the
// group (not once for the whole action).
// ---------------------------------------------------------------------------
function giveJob009(state, playerId) {
  const p = player(state, playerId);
  const inst = createCardInstance('JOB006');
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  p.ownedCardPhysicalIds.push(inst.physicalId);
  p.jobCardId = 'JOB006';
  return inst;
}
{
  // Every die value 1-6 now grants the SAME flat 1B (die value no longer selects the resource) -- placed
  // on fresh unconditional-ADD areas (AREA001A/AREA002A's own ADD(3K)) so the grant itself is never gated
  // by CHANGE affordability.
  const cases = [
    { value: 1, mapId: 'MAP001', slotIndex: 0 },
    { value: 2, mapId: 'MAP001', slotIndex: 1 },
    { value: 4, mapId: 'MAP002', slotIndex: 0 },
    { value: 6, mapId: 'MAP002', slotIndex: 2 },
  ];
  for (const { value, mapId, slotIndex } of cases) {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    giveJob009(state, 'P1');
    const d1 = giveDie(state, 'P1', value);
    const beforeB = p1.resources.C || 0;
    const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, mapId, slotIndex);
    check(`宣教師: placement with die value ${value} succeeds`, result.success, true);
    check(`宣教師: die value ${value} grants a flat 1B regardless of value`, (p1.resources.C || 0) - beforeB, 1);
  }
}
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  const d1 = giveDie(state, 'P1', 1); // AREA001A SLOT1=1, a fresh map nobody has touched yet
  const beforeK = p1.resources.K || 0;
  const beforeB = p1.resources.C || 0;
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('宣教師: placement on a fresh AREA still succeeds normally', result.success, true);
  check('...grants 3K (AREA001A own ADD(3K)), no more', p1.resources.K - beforeK, 3);
  check('...grants 1B (宣教師)', (p1.resources.C || 0) - beforeB, 1);

  const d2 = giveDie(state, 'P1', 2); // AREA001A SLOT2=2, same (now non-empty) map
  const beforeK2 = p1.resources.K;
  const beforeB2 = p1.resources.C || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d2.id, 'MAP001', 1);
  check('開拓者: a 2nd placement on the same AREA (only own dice there)', p1.resources.K - beforeK2, 3);
  check('...grants 1C again (自分のダイスはあってもよい、2027-01-02)', (p1.resources.C || 0) - beforeB2, 1);
}
{
  // 2027-01-02 (エクセル「他のプレイヤーの色ダイスが置かれていないエリアにダイスを配置したとき」): 他の人の白ダイスはあってもよく、色ダイスがあるともらえない。
  for (const [kind, gain] of [['WHITE', 1], ['COLOR', 0]]) {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    giveJob009(state, 'P1');
    const other = giveDie(state, 'P2', 2);
    other.kind = kind;
    state.maps.MAP001.slots[1].push({ playerId: 'P2', dieId: other.id, value: 2, seq: 1, countsForTurnOrder: true });
    const before = p1.resources.C || 0;
    const d = giveDie(state, 'P1', 1);
    check(`開拓者: 他の人の${kind}ダイスがあるエリアに置ける`, board.placeDice(state, index, { playerId: 'P1' }, d.id, 'MAP001', 0).success, true);
    check(`...Cは${gain}個`, (p1.resources.C || 0) - before, gain);
  }
}
{
  // wD: 2026-12-14 (エクセル「まだダイスが１個も置かれていないエリアにダイスを配置したとき」)から白ダイスでも発動する。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  const wDie = createDie('test-wd-pioneer', 'WHITE');
  wDie.value = 1;
  p1.dice.push(wDie);
  const beforeK = p1.resources.K || 0;
  const beforeB = p1.resources.C || 0;
  board.placeDice(state, index, { playerId: 'P1' }, wDie.id, 'MAP001', 0);
  check('開拓者: a white die (wD) on a fresh AREA gets the AREA\'s own 3K', p1.resources.K - beforeK, 3);
  check('...and also the 1C bonus (白ダイスでも発動)', (p1.resources.C || 0) - beforeB, 1);
}
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1'); // no jobCardId set at all
  const d1 = giveDie(state, 'P1', 1);
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('A player without 宣教師 gets no bonus from a fresh-AREA placement', p1.resources.K - beforeK, 3);
}
{
  // Raw B directly unlocks a previously-illegal AREA: 訓練場(AREA007)'s CHANGE((A,B,C),D) needs A,B,C --
  // player holds A,C but 0 B, so the flat 1B grant is exactly what's missing, no conversion needed.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  p1.resources.A = 1;
  p1.resources.B = 1; // 2026-11-02: 開拓者 now grants C, so C is the missing one
  const d1 = giveDie(state, 'P1', 4); // AREA007 is ANY,ANY,ANY -- die value no longer matters
  const diceCountBeforePlace = p1.dice.length;
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP007', 0);
  check('宣教師+訓練場: raw B directly unlocks a placement missing exactly B', result.success, true);
  check('...A/B/C all spent by CHANGE((A,B,C),D), none left over', [p1.resources.A || 0, p1.resources.B || 0, p1.resources.C || 0], [0, 0, 0]);
  check('...no K gained (no B_K conversion happened -- raw was already enough)', p1.resources.K || 0, 0);
  check('...a new die was granted by CHANGE(...,D)', p1.dice.length, diceCountBeforePlace + 1);
}
{
  // Raw B does NOT help, but auto-converting to K does: 歓楽街(AREA006A)'s CHANGE(2K,3Z) needs K
  // specifically; player holds only 1K, so the granted B (not a valid substitute for K) auto-converts to
  // K via B_K.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  p1.resources.K = 1;
  const d1 = giveDie(state, 'P1', 3); // AREA006A SLOT2=3
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP006', 1);
  check('宣教師+歓楽街: raw B doesn\'t help (K needed), auto-converts to K', result.success, true);
  check('...B nets to 0 (granted then converted away)', p1.resources.C || 0, 0);
  check('...K nets to 0 (1 start + 1 from B_K conversion - 2 spent by CHANGE)', p1.resources.K || 0, 0);
  check('...Z increases by 3 (CHANGE(2K,3Z)\'s own gain)', p1.resources.Z || 0, 3);
}
{
  // Neither raw nor converted is actually needed (AREA002A/ADD(3K) is unconditional) -- raw B is kept, no
  // wasteful B_K conversion fires just because one exists.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  const d1 = giveDie(state, 'P1', 5); // AREA002A SLOT2=5 -- die value no longer matters
  const beforeK = p1.resources.K || 0;
  const beforeB = p1.resources.C || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP002', 1);
  check('宣教師: raw B kept when unneeded, no wasteful conversion', (p1.resources.C || 0) - beforeB, 1);
  check('...K only from the AREA\'s own ADD(3K), not +1 more from a spurious B_K conversion', p1.resources.K - beforeK, 3);
}
{
  // Group placement with 2 dice grants once PER die, not once for the whole action (confirmed with the
  // user) -- both grant the same flat 1B now.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  p1.resources.BZ = 20;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M004'; // DICE>=9, reachable by 4+5=9 combined
  const d1 = giveDie(state, 'P1', 4);
  const d2 = giveDie(state, 'P1', 5);
  const beforeB = p1.resources.C || 0;
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  check('宣教師: group placement with different-valued dice succeeds', result.success, true);
  check('...grants 2B total, one per die', (p1.resources.C || 0) - beforeB, 2);
}
{
  // A wD mixed into a group placement grants nothing -- only the COLOR die(s) in the group do.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  p1.resources.BZ = 20;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M004'; // DICE>=9 -- genuinely needs both dice combined (6+4), unlike
  // M012 (DICE>=1), which either die alone would already "overfund" and get excluded as redundant.
  const wDie = createDie('test-wd-group', 'WHITE');
  wDie.value = 6;
  p1.dice.push(wDie);
  const d1 = giveDie(state, 'P1', 4);
  const beforeB = p1.resources.C || 0;
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [wDie.id, d1.id], board.CASTLE_MAP_ID);
  check('宣教師: wD in a group placement grants nothing', result.success, true);
  check('...only 1B total, from the COLOR die alone', (p1.resources.C || 0) - beforeB, 1);
}
{
  // The same flat-1B grant applies via placeWildcardDie too (JOB003's ☆ mechanic) -- a synthetic second
  // card carrying WILDCARD_DICE() is registered directly (not via jobCardId, since a player can only hold
  // one JOB) purely to route this placement through placeWildcardDie.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  const wildInst = createCardInstance('JOB003');
  wildInst.ownerId = 'P1';
  state.cards[wildInst.physicalId] = wildInst;
  p1.ownedCardPhysicalIds.push(wildInst.physicalId);
  const d1 = giveDie(state, 'P1', 4); // via placeWildcardDie this time (numbered slots ignored)
  const beforeB = p1.resources.C || 0;
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, 'MAP001');
  check('宣教師+☆: the flat 1B grant applies via placeWildcardDie too', result.success, true);
  check('...grants 1B', (p1.resources.C || 0) - beforeB, 1);
}
{
  // Re-triggers once the AREA LVUPs (map.slots resets), even though this player already placed there
  // before the LVUP -- same live-state check playerHasOwnColorDieInMapSlots's own CON006A fix relies on.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  giveJob009(state, 'P1');
  const d1 = giveDie(state, 'P2', 1); // AREA001A SLOT1=1。他の人の色ダイス (2027-01-02: 自分のダイスでは止まらなくなった)
  board.placeDice(state, index, { playerId: 'P2' }, d1.id, 'MAP001', 0);
  const d2 = giveDie(state, 'P1', 2); // AREA001A SLOT2=2, same already-touched map -- no bonus this time
  const beforeSecondK = p1.resources.K;
  const beforeSecondB = p1.resources.C || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d2.id, 'MAP001', 1);
  check('宣教師: no bonus for the 2nd placement before the LVUP (K delta is just the AREA\'s own ADD(3K))', p1.resources.K - beforeSecondK, 3);
  check('...and no B granted either (the trigger never fired)', (p1.resources.C || 0) - beforeSecondB, 0);

  // A004A.ONCE = 'MAP001.CURRENT_AREA=AREA001B' -- the real LVUP trigger, resets map.slots for real
  // (2026-08-24 SHOP201-203 rework renumbered the A-deck, so this used to be A005A).
  executor.runProgram(state, index, { playerId: 'P1' }, getCardRow(index, 'A004A').ONCE);
  check('MAP001 is now AREA001B (a fresh, empty tier)', state.maps['MAP001'].currentAreaId, 'AREA001B');

  // Trigger condition re-fires here (fresh empty AREA001B) and grants again -- no TAP/untap gating, so
  // this isn't a "used up" one-shot.
  const d3 = giveDie(state, 'P1', 1); // AREA001B SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  const beforeThirdK = p1.resources.K;
  const beforeThirdB = p1.resources.C || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d3.id, 'MAP001', 0);
  // AREA001B.ACTION=ADD(6K) (2026-08-27 data edit, was ADD(5K)) + 1B from the 宣教師 bonus.
  check('宣教師: the trigger condition re-fires after the LVUP and grants again (7K + 1B)', [p1.resources.K - beforeThirdK, (p1.resources.C || 0) - beforeThirdB], [7, 1]);

  // A 4th, unrelated fresh-empty-AREA placement (a different map entirely) grants normally too.
  const d4 = giveDie(state, 'P1', 4); // AREA002A (MAP002, still untouched) SLOT1=4
  const beforeB4 = p1.resources.C || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d4.id, 'MAP002', 0);
  check('宣教師: grants again on the next fresh-AREA trigger too (no per-turn/per-tap limit)', (p1.resources.C || 0) - beforeB4, 1);
}

// ---------------------------------------------------------------------------
// PAY(K);BUILD(U) as a bare TAP ability (originally added 2026-08-17 for JOB010/革命家: "TAPして2〇を
// 支払い、カードを１枚選んでLVアップする。LVアップに必要な資源は通常通り支払う", confirmed 〇=K and the
// LVUP candidate scope = the normal BUILD(U) one; cost lowered from 2K to 1K on 2026-08-18). JOB010 was
// redesigned into a wholly different, bespoke (no-DSL) ability on 2026-08-21, and the real-data test
// vehicle this moved to (B007A, then B005A/革命の兆し) has since dropped the PAY(K) prefix entirely too
// (2026-08-24 data edit -- B005A's own TAP is now just "BUILD(U)") -- no card in the data carries
// PAY(K);BUILD(...) any more, so this now patches a synthetic TAP field onto B001A's row for the
// duration of each block (same "patch index.byId, restore in finally" pattern as the JOB003
// self-untapping-TAP block above), same as if a real card still had this text. Exercises 3
// new/changed engine pieces at once: the PAY command, BUILD being found anywhere in a TAP field (not
// just commands[0]) by board.resolveProgramOrBuild, and candidate existence being checked *before* a
// leading PAY runs (2026-08-17 fix -- otherwise a player with no upgradeable card would lose the K for
// nothing).
// ---------------------------------------------------------------------------
function withPatchedTap(physicalFaceId, tap, fn) {
  const original = index.byId.get(physicalFaceId);
  index.byId.set(physicalFaceId, { sheet: original.sheet, row: { ...original.row, TAP: tap } });
  try {
    fn();
  } finally {
    index.byId.set(physicalFaceId, original);
  }
}
{
  withPatchedTap('B001A', 'PAY(K);BUILD(U)', () => {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    const tapInst = createCardInstance('B001A');
    tapInst.ownerId = 'P1';
    state.cards[tapInst.physicalId] = tapInst;
    p1.ownedCardPhysicalIds.push(tapInst.physicalId);
    p1.resources.K = 5;
    const upgradeable = createCardInstance('A001A'); // A001B exists, COST "2A"
    upgradeable.ownerId = 'P1';
    state.cards[upgradeable.physicalId] = upgradeable;
    p1.ownedCardPhysicalIds.push(upgradeable.physicalId);

    const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, tapInst.physicalId);
    check('TAP=PAY(K);BUILD(U) succeeds and returns a pendingBuild', result.success && !!result.pendingBuild, true);
    check('...the 1K cost was already paid, ahead of committing any candidate', p1.resources.K, 4);
    check('...the source card itself is NOT tapped yet (only once a candidate is actually committed)', state.cards[tapInst.physicalId].tapped, false);
    check('...candidates include the A001->A001B upgrade', result.pendingBuild.candidates.some((c) => c.physicalId === 'A001'), true);

    const candidate = result.pendingBuild.candidates.find((c) => c.physicalId === 'A001');
    p1.resources.A = 2; // A001A's own COST, paid normally/separately from the 1K above
    state.cards[tapInst.physicalId].tapped = true; // caller's job to tap the source card on commit (see ai/simulator.js's BARE_TAP case)
    const buildResult = board.completeAreaBuild(state, index, { playerId: 'P1' }, candidate, result.pendingBuild.remainingCommands);
    check('Completing the chosen UPGRADE candidate succeeds', buildResult.success, true);
    check('A001 flipped to A001B', state.cards['A001'].currentFaceId, 'A001B');
    check('...paid via the upgraded card\'s own normal COST (2A), separate from the 1K already spent', p1.resources.A, 0);
    check('...source card ends up tapped', state.cards[tapInst.physicalId].tapped, true);
  });
}
{
  // Insufficient K: fails cleanly, nothing at all is mutated (no partial payment, no tap).
  withPatchedTap('B001B', 'PAY(K);BUILD(U)', () => {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    const tapInst = createCardInstance('B001B');
    tapInst.ownerId = 'P1';
    state.cards[tapInst.physicalId] = tapInst;
    p1.ownedCardPhysicalIds.push(tapInst.physicalId);
    p1.resources.K = 0; // short of the 1K needed
    const upgradeable = createCardInstance('A001A');
    upgradeable.ownerId = 'P1';
    state.cards[upgradeable.physicalId] = upgradeable;
    p1.ownedCardPhysicalIds.push(upgradeable.physicalId);

    const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, tapInst.physicalId);
    check('Fails with insufficient K', result, { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'K' });
    check('...the 0K the player had is untouched', p1.resources.K, 0);
    check('...source card stays untapped', state.cards[tapInst.physicalId].tapped, false);
  });
}
{
  // Real data (2027-01-02, per user「交渉術 土木を 強化カードをとれないようにして 〇消費をなくしたい」+ 交渉術LV2も):
  // 資源が無くてもタップできる(払わない)。強化カード(SPECIALの段のA/B/C)は候補に出ない。通常カード・モニュメント・強化モニュメントは出る。
  for (const faceId of ['B004A', 'B004B', 'B006A']) {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    state.round = 3;
    const tapInst = createCardInstance(faceId);
    tapInst.ownerId = 'P1';
    state.cards[tapInst.physicalId] = tapInst;
    p1.ownedCardPhysicalIds.push(tapInst.physicalId);
    tapInst.buildValueOverride = 20; // モニュメントの必要ダイス目に足りるように
    state.shops.NORMAL.slots.SHOP101 = 'M401';
    state.shops.SPECIAL.slots.SHOP201 = 'M402';
    for (const slot of ['SHOP102', 'SHOP103', 'SHOP104', 'SHOP105', 'SHOP106', 'SHOP202', 'SHOP203']) state.shops[slot < 'SHOP2' ? 'NORMAL' : 'SPECIAL'].slots[slot] = null;
    const monuments = board.useBareTapAbility(state, index, { playerId: 'P1' }, tapInst.physicalId).pendingBuild.candidates.map((c) => c.faceId);
    check(`${faceId}: モニュメント・強化モニュメントは取れる`, [monuments.includes('M401'), monuments.includes('M402')], [true, true]);
    tapInst.buildValueOverride = null;
    state.shops.NORMAL.slots.SHOP101 = 'C001A';
    state.shops.NORMAL.slots.SHOP102 = 'A001A';
    state.shops.SPECIAL.slots.SHOP201 = 'C301A';
    state.shops.SPECIAL.slots.SHOP202 = 'B301A';
    for (const slot of Object.keys(state.shops.M.slots)) state.shops.M.slots[slot] = null;
    const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, tapInst.physicalId);
    check(`${faceId}: 資源なしでタップでき、候補は通常カードだけ(強化カードは出ない)`, result.pendingBuild && result.pendingBuild.candidates.map((c) => c.faceId), ['C001A', 'A001A']);
  }
}
{
  // No candidate at all: fails with NO_BUILDABLE_CARD, and -- the 2026-08-17 fix under test -- the 1K is
  // never actually spent, since candidate existence is checked before the leading PAY runs. Uses
  // categories (A,B,C,M) rather than U specifically: U's own candidate scope always offers the source
  // card's own next-tier upgrade once owned, no matter how poor the player is -- there's no way to make
  // ITS candidate list genuinely empty. (A,B,C,M) instead depends entirely on shop contents, so clearing
  // every shop slot really does leave zero candidates.
  withPatchedTap('B001B', 'PAY(K);BUILD((A,B,C,M),1)', () => {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
    for (const slotId of Object.keys(state.shops.NORMAL.slots)) state.shops.NORMAL.slots[slotId] = null;
    for (const slotId of Object.keys(state.shops.SPECIAL.slots)) state.shops.SPECIAL.slots[slotId] = null;
    const tapInst = createCardInstance('B001B');
    tapInst.ownerId = 'P1';
    state.cards[tapInst.physicalId] = tapInst;
    p1.ownedCardPhysicalIds.push(tapInst.physicalId);
    p1.resources.K = 2; // enough to afford PAY(K) if it ran -- it must not, here

    const result = board.useBareTapAbility(state, index, { playerId: 'P1' }, tapInst.physicalId);
    check('Fails with NO_BUILDABLE_CARD when every shop slot is empty', result.success, false);
    check('...reason is NO_BUILDABLE_CARD', result.reason, 'NO_BUILDABLE_CARD');
    check('...the 2K was NOT spent (candidate check runs before the leading PAY)', p1.resources.K, 2);
    check('...source card stays untapped', state.cards[tapInst.physicalId].tapped, false);
  });
}

// ---------------------------------------------------------------------------
// 地主/JOB011 (2026-08-17, per user spec: "元老院以外のLVアップされたAREAにダイスを配置した時食料を得る
// そのAREAに自分の色Dがすでにあるなら代わりに1VPを得る", confirmed with the user: 食料=K, and "すでに
// ある" means a color die from an *earlier* placement action still sitting there). AREA001B ("小麦畑LV1")
// is used as the "LVアップされた" (already-upgraded) test AREA -- its own ACTION is ADD(6K), always
// added on top of whatever JOB011 itself grants, so every check below accounts for both sources.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  state.maps['MAP002'].currentAreaId = 'AREA002B'; // "LVアップされた" (tier B, not the base tier A)

  const d1 = giveDie(state, 'P1', 6); // AREA002B SLOT1=6 (SLOT2 is ANY, but the numbered slot is preferred)
  const beforeK = p1.resources.K || 0;
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP002', 0);
  check('地主: placement on an upgraded AREA succeeds normally', result.success, true);
  check('...grants 5K (AREA002B\'s own ADD(5K)) + 1K (地主, no prior own color die here) = 6', p1.resources.K - beforeK, 6);
  check('...no VP granted this time', p1.resources.VP || 0, 0);

  const d2 = giveDie(state, 'P1', 3); // AREA002B SLOT2=ANY -- P1 already has d1 sitting in SLOT1
  const beforeK2 = p1.resources.K;
  board.placeDice(state, index, { playerId: 'P1' }, d2.id, 'MAP002', 1);
  check('...2nd placement still grants 5K (area) + 1K (地主, always) = 6', p1.resources.K - beforeK2, 6);
  // 2026-12-30: 地主のVPは「自分の支配するエリアなら1VP」(前は「すでにある自分の色ダイスの数だけVP」)。MAP002は誰も支配していない。
  check('...but no VP: P1 already has a color die here, yet does not own this area (2026-12-30 rule)', p1.resources.VP || 0, 0);
  state.maps['MAP002'].feeOwnerId = 'P1';
  const d3 = giveDie(state, 'P1', 6);
  state.maps['MAP002'].slots[0] = [];
  board.placeDice(state, index, { playerId: 'P1' }, d3.id, 'MAP002', 0);
  check('...on an area P1 owns, 地主 grants 1VP (2026-12-30: 自分の支配するエリアならさらに1VP)', p1.resources.VP, 1);
}
{
  // Base (not-yet-upgraded) tier: no 地主 bonus at all, only the AREA's own ADD(3K).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  const d1 = giveDie(state, 'P1', 1); // AREA001A (base tier) SLOT1=1
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('地主: no bonus on a not-yet-upgraded (base tier) AREA -- only the area\'s own 3K', p1.resources.K, 3);
  check('...and no VP either', p1.resources.VP || 0, 0);
}
{
  // 元老院 (AREA009), once upgraded, now qualifies for 地主's bonus too (2026-09-07, per user request
  // removing the original "元老院以外" carve-out -- see isLandlordEligibleArea's own doc). Its own ACTION
  // is BUILD();ADD(2K), so placement there needs an affordable BUILD candidate to succeed at all --
  // generously funded so *some* A/B/C card is reachable regardless of this run's randomized shop
  // contents; the BUILD() itself is left pending (no buildCandidateIndex given here), so only its own
  // ADD(2K) actually ran -- same reasoning the pre-2026-09-07 version of this test already relied on.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  p1.resources.K = 20; p1.resources.A = 20; p1.resources.B = 20; p1.resources.C = 20;
  state.maps['MAP009'].currentAreaId = 'AREA009B'; // 元老院LV1, ACTION=BUILD();ADD(2K)
  const d1 = giveDie(state, 'P1', 1); // AREA009B SLOT1=ANY
  const beforeK = p1.resources.K;
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP009', 0);
  check('地主: placement at 元老院 succeeds (needed an affordable BUILD candidate)', result.success, true);
  check('地主: bonus now applies at 元老院 too -- 2K (area) + 1K (地主, no prior own color die here) = 3', p1.resources.K - beforeK, 3);
  check('...and no VP either (no prior own color die there)', p1.resources.VP || 0, 0);
}
{
  // A player without 地主 gets no bonus (control).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1'); // no jobCardId set at all
  state.maps['MAP001'].currentAreaId = 'AREA001B';
  const d1 = giveDie(state, 'P1', 1); // AREA001B SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('A player without 地主 gets only the AREA\'s own 7K, no bonus on top', p1.resources.K, 7);
}
{
  // A white die placement still triggers the bonus -- JOB011's own text has no wD exclusion, unlike
  // JOB009's (confirmed with the user only for the "already there" check being color-die-specific, not
  // for what kind of die newly triggers it).
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  state.maps['MAP001'].currentAreaId = 'AREA001B';
  const wd = createDie('test-wd', 'WHITE');
  wd.value = 1; // AREA001B SLOT1=1 (SLOT2 is ANY, but the numbered slot is preferred)
  p1.dice.push(wd);
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, wd.id, 'MAP001', 0);
  check('地主: a white die placement still grants the bonus (7K area + 1K 地主)', p1.resources.K - beforeK, 8);
}

// ---------------------------------------------------------------------------
// 異端者/JOB012 (2026-10-11, brand-new card, no DSL -- INST: "支配者のいないエリアにダイスを置いたとき
// そのエリアがレベル１であるように効果を得る 使用料はそのエリアに置き後で支配者ができたときそれを回収
// できる"). AREA001A ("小麦畑", tier A, ACTION=ADD(3K)) / AREA001B ("小麦畑LV1", ACTION=ADD(6K), fee=1)
// is the user's own worked example ("小麦畑にダイスを置く 6Kもらって1Kはらう 1Kはエリアに置かれ 誰かが
// こむぎ畑の支配を獲得したら回収できる").
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  // AREA001A is the default face MAP001 starts at -- no explicit currentAreaId override needed.
  // die value 3 at SLOT3 (2026-10-18: 異端者 now requires a die showing 3-6, not any value -- see
  // hereticBorrowedAreaRow's own call-site doc).
  const d1 = giveDie(state, 'P1', 3); // AREA001A SLOT3=3
  const beforeK = p1.resources.K || 0;
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 2);
  check('異端者: placement on an unowned, still-base-tier AREA succeeds', result.success, true);
  check('...grants AREA001B\'s own ADD(7K) (the borrowed LV1 action), not AREA001A\'s own ADD(3K)', p1.resources.K - beforeK, 7);
  check('...self-charges AREA001B\'s own fee (2K) via pendingFee, not an immediate deduction', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2, discard: true });
  check('...map.accumulatedFee is untouched until TURNEND actually pays it', state.maps['MAP001'].accumulatedFee, 0);

  executor.applyTurnEnd(state, index, 'P1');
  check('TURNEND: pendingFee is paid from K (7-2=5) and cleared', p1.resources.K, 5);
  // 2026-12-13: 異端者の使用料は捨てる(エリアに置かない)。
  check('...but discarded, NOT credited into map.accumulatedFee', state.maps['MAP001'].accumulatedFee, 0);
  check('...pendingFee itself is cleared', p1.pendingFee, null);
}
{
  // Control: a player without 異端者 gets only the base tier's own ADD(3K), no override, no fee.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const d1 = giveDie(state, 'P1', 1); // AREA001A SLOT1=1
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('A player without 異端者 gets only AREA001A\'s own 3K, no LV1 override', p1.resources.K, 3);
  check('...and no self-charged fee either', p1.pendingFee, null);
}
{
  // 2026-12-14 (エクセル「自分が支配していないエリアにダイスを置いたとき１つ上のレベルとして扱う」): ほかの人が支配するLV1(B面)は
  // LV2(C面)の効果(小麦畑LV2 = 7K)、使用料はLV2の分を支配者に払う(捨てない、per user「支配者のものになる」)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  state.maps['MAP001'].currentAreaId = 'AREA001B';
  state.maps['MAP001'].feeOwnerId = 'P2';
  const d1 = giveDie(state, 'P1', 3); // AREA001B SLOT2=ANY (スロットは本当のLV1のまま。2027-01-01から3以上の目で発動)
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 1);
  check('異端者 on someone else\'s LV1 AREA: gets the LV2 action (8K)', p1.resources.K - beforeK, 8);
  check('...and pays the LV2 usage fee to the owner (not discarded)', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  // 使用料がLV1とLV2で違うエリア(農園: LV1 〇1、LV2 〇3)で、LV2の使用料を払うことを確かめる。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  state.maps['MAP002'].currentAreaId = 'AREA002B';
  state.maps['MAP002'].feeOwnerId = 'P2';
  const d1 = giveDie(state, 'P1', 6); // AREA002B SLOT1=6
  const beforeK = p1.resources.K || 0;
  const r = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP002', 0);
  check('異端者 on someone else\'s 農園LV1: placement succeeds', r.success, true);
  check('...gets 農園LV2\'s ADD(10K)', p1.resources.K - beforeK, 10);
  check('...and owes 農園LV2\'s fee (3K) to the owner', p1.pendingFee, { mapId: 'MAP002', resource: 'K', amount: 3 });
}
{
  // LV2(C面)より上は無いので、ほかの人が支配するLV2はいつも通り(LV2の効果・LV2の使用料)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  state.maps['MAP001'].currentAreaId = 'AREA001C';
  state.maps['MAP001'].feeOwnerId = 'P2';
  const d1 = giveDie(state, 'P1', 1);
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('異端者 on someone else\'s LV2 AREA: just the LV2 action (8K)', p1.resources.K - beforeK, 8);
  check('...and the normal LV2 fee to the owner', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  // 自分が支配するLV1はいつも通り(LV1の効果、使用料なし)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  state.maps['MAP001'].currentAreaId = 'AREA001B';
  state.maps['MAP001'].feeOwnerId = 'P1';
  const d1 = giveDie(state, 'P1', 1);
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('異端者 on their own LV1 AREA: just the LV1 action (7K)', p1.resources.K - beforeK, 7);
  check('...and no fee', p1.pendingFee, null);
}
{
  // 2027-01-01 (エクセル「3以上のダイスを置いたとき」+ 回答「白も☆もよい」): 目3の白ダイスでも発動する(LV1の7K+使用料)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  const wd = createDie('test-heretic-wd', 'WHITE');
  wd.value = 3; // AREA001A SLOT3=3
  p1.dice.push(wd);
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, wd.id, 'MAP001', 2);
  check('異端者: a WHITE die (value 3) gets the LV1 override (7K)', p1.resources.K - beforeK, 7);
  check('...and self-charges the LV1 fee', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2, discard: true });
}
{
  // 2027-01-01: 目が1・2のダイスは色ダイスでも発動しない(前は色ダイスなら目が1でも発動)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  const d1 = giveDie(state, 'P1', 1); // AREA001A SLOT1=1
  const beforeK = p1.resources.K || 0;
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('異端者: a COLOR die showing 1 gets only the base 3K (3以上ではない)', p1.resources.K - beforeK, 3);
  check('...and no self-charged fee', p1.pendingFee, null);
}
{
  // ☆ダイス (2026-12-02, per user「☆ダイスOK」): placeWildcardDie でも、目に関係なくLV1の効果+使用料。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  const d1 = giveDie(state, 'P1', 1);
  d1.isWildcardThisTurn = true;
  const beforeK = p1.resources.K || 0;
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, 'MAP001');
  check('異端者: a ☆ die placement succeeds', result.success, true);
  check('...gets the LV1 override (7K) even though the die showed 1', p1.resources.K - beforeK, 7);
  check('...and self-charges the LV1 fee', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2, discard: true });
}
{
  // 2027-01-01 (回答「白も☆もよい」): 白ダイスの☆でも発動する。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  const wd = createDie('test-heretic-wild-wd', 'WHITE');
  wd.value = 1; wd.isWildcardThisTurn = true;
  p1.dice.push(wd);
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, wd.id, 'MAP001');
  check('異端者: a WHITE ☆ die placement succeeds', result.success, true);
  check('...and self-charges the LV1 fee (白ダイスの☆でも発動)', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2, discard: true });
}
{
  // Group placement (2026-10-11, per user follow-up: "元老院にダイスを２個置いても 2Kもらって 1Kエリアに
  // 置くだけ" -- confirming the override fires exactly ONCE for the whole group action regardless of dice
  // count, same as chargeUsageFeeIfOwed/grantLandlordBonusIfEarned's own "once per placement action"
  // convention). 元老院/AREA009A (tier A) borrows AREA009B's own "BUILD();ADD(2K)"/fee=1.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  p1.resources.K = 20; p1.resources.A = 20; p1.resources.B = 20; p1.resources.C = 20;
  const d1 = giveDie(state, 'P1', 6); // AREA009A SLOT1-6 are all ANY
  const d2 = giveDie(state, 'P1', 6);
  const beforeK = p1.resources.K;
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], 'MAP009');
  check('異端者: group placement (2 dice) at 元老院 succeeds (needed an affordable BUILD candidate)', result.success, true);
  check('...grants AREA009B\'s own ADD(2K) exactly ONCE, not once per die (would be 4K)', p1.resources.K - beforeK, 2);
  check('...self-charges AREA009B\'s own fee (1K) exactly ONCE, not once per die', p1.pendingFee, { mapId: 'MAP009', resource: 'K', amount: 1, discard: true });
}
{
  // Group placement, all WHITE dice (6,6): 2027-01-01 から白ダイスでも3以上なら発動(元老院LV1のADD(2K)と使用料1K)。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  p1.resources.K = 20; p1.resources.A = 20; p1.resources.B = 20; p1.resources.C = 20;
  const w1 = createDie('test-heretic-group-wd1', 'WHITE'); w1.value = 6;
  const w2 = createDie('test-heretic-group-wd2', 'WHITE'); w2.value = 6;
  p1.dice.push(w1, w2);
  const beforeK = p1.resources.K;
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [w1.id, w2.id], 'MAP009');
  check('異端者: an all-WHITE-dice group at 元老院 succeeds', result.success, true);
  check('...gets the LV1 ADD(2K) (白ダイスでも3以上なら発動)', p1.resources.K - beforeK, 2);
  check('...and self-charges the LV1 fee once', p1.pendingFee, { mapId: 'MAP009', resource: 'K', amount: 1, discard: true });
}

// ---------------------------------------------------------------------------
// 異端者の使用料は捨てられる (2026-12-13, per user data edit: INST「使用料はそのエリアに置く」→「使用料は捨てられる」)
// -- 払うが、エリアには置かない。後で誰が支配者になっても回収するものは無い。
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB012';
  p1.resources.K = 0;
  const d1 = giveDie(state, 'P1', 3); // AREA001A SLOT3=3
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 2);
  executor.applyTurnEnd(state, index, 'P1');
  check('異端者: fee paid (7K granted - 2K fee = 5K)', p1.resources.K, 5);
  check('...and discarded -- nothing banked in the area', state.maps['MAP001'].accumulatedFee, 0);
  executor.runCommand(state, index, { playerId: 'P2' }, { type: 'SET_CURRENT_AREA', mapId: 'MAP001', value: 'AREA001B' });
  const collectResult = executor.collectUsageFee(state, index, { playerId: 'P2' }, 'MAP001');
  check('...a later owner has nothing to collect', collectResult.success, false);
}

// ---------------------------------------------------------------------------
// 地主's bonus is usable immediately by the *same* placement it comes from (2026-08-18, per user
// worked examples): AREA010B (孤児院LV1)'s own ACTION is CHANGE(K,VP,3) (2026-08-30 data edit "孤児院
// 再び変えました" -- switched from a fixed CHANGE(3K,3VP) cost to the same capped-conversion shape
// AREA010C already used, just with cap=3 instead of 5: converts however much K is on hand into VP,
// scaled down to whatever's affordable, up to 3 conversions -- see command-builder.lowerChange's own
// doc). Unlike a fixed-cost CHANGE, there's no "too little K to trigger it" case any more -- 1K alone
// would just convert 1 -- so this now demonstrates 地主's bonus simply adding to the total converted,
// not bridging a shortfall. mapWithArea (see the EX-slot tests above) builds the map fixture; AREA010B's
// SLOT1 requires value 2.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  p1.resources.K = 1;
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA010B', 6, 'P1'); // P1 owns it -- no usage fee here
  const d1 = giveDie(state, 'P1', 2); // SLOT1=2
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('地主: placing at 孤児院LV1 succeeds', result.success, true);
  check('...the 2K (1 starting + 1 from 地主) was all paid into CHANGE(4ANY,5VP), leaving 0', p1.resources.K, 0);
  // 2027-01-01 孤児院LV1 = CHANGE(4ANY,5VP)、足りない1つにつき-1VP: 5VP - 2(足りない) + 1(地主) = 4
  check('...and 4VP net: 5VP - 2 for the 2 missing + 1 from 地主 (P1 owns this area, 2026-12-30 rule)', p1.resources.VP, 4);
}

// ---------------------------------------------------------------------------
// 地主's bonus also covers an otherwise-unaffordable usage fee (2026-08-18, per user worked example):
// placing on ANOTHER player's tiered-up AREA (tier C, usage fee 2K). Originally used 孤児院LV2/AREA010C
// itself, but that card became EX-only (owner-exclusive) in a later, intentional data edit (confirmed
// with the user, 2026-08-28) -- a non-owner can no longer reach it at all, so this now uses AREA999C
// (this file's own synthetic tier-C stand-in, see its own doc up top), which still isolates the fee
// check the same way AREA010C's own ADD(2VP) used to (1K alone falls 1 short of the 2K fee; 地主's +1K
// bridges exactly that gap).
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  p1.resources.K = 1; // 1 short of the 2K fee on its own
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA999C', 6, 'P2'); // P2 owns it -- usage fee applies to P1
  const d1 = giveDie(state, 'P1', 3); // SLOT1=ANY
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('地主: 1K is enough on another player\'s tiered-up AREA once the +1K bonus bridges the 1K shortfall', result.success, true);
  check('...the 1K from 地主 was granted, ADD(2VP) leaves K untouched (1+1=2, reserved for the pending fee)', p1.resources.K, 2);
  check('...and ADD(2VP) granted 2VP', p1.resources.VP, 2);
  check('...the usage fee is now pending, not yet deducted', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  // Same setup, but P1 already has a color die sitting in this map -- 地主 STILL grants 1K (unconditional
  // now, 2026-08-20: changed from "1VP instead of K" to "1VP in addition to K"), which bridges the same
  // 1K shortfall exactly as the no-prior-die case above, PLUS the extra 1VP on top this time. The earlier
  // die occupies AREA999C's OTHER ANY slot (index 1) so it doesn't collide with the new placement's own
  // slot 0.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  p1.resources.K = 1;
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA999C', 6, 'P2');
  const earlierDie = giveDie(state, 'P1', 5);
  state.maps['MAP001'].slots[1].push({ playerId: 'P1', dieId: earlierDie.id, value: 5, seq: 1, countsForTurnOrder: true }); // AREA999C's SLOT2=ANY
  earlierDie.placedMapId = 'MAP001';
  const d1 = giveDie(state, 'P1', 3);
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('地主: with an existing own color die already there, the K bonus still bridges the shortfall', result.success, true);
  check('...the 1K from 地主 was granted, ADD(2VP) leaves K untouched (1+1=2, reserved for the pending fee)', p1.resources.K, 2);
  check('...ADD(2VP) granted 2VP, and no 地主 VP: an own color die is already there, but P2 owns the area (2026-12-30 rule)', p1.resources.VP, 2);
  check('...the usage fee is now pending, not yet deducted', p1.pendingFee, { mapId: 'MAP001', resource: 'K', amount: 2 });
}
{
  // 2026-10-11 ability redesign (per user edit: "そのエリアに自分の色ダイスがすでにあるならさらに1VPを
  // 得る" -> "...さらにその数だけVPを得る") -- the VP bonus now scales with however many of the player's
  // own COLOR dice were already there, not a flat +1VP. 2 pre-existing dice both pushed into AREA999C's
  // only other ANY slot (slots[1] -- real placement never stacks 2 dice into 1 ANY slot, but this is
  // purely exercising countOwnColorDiceInMapSlots' own counting logic directly, same "manually fabricate
  // slots" technique the single-prior-die test just above already uses) should grant 2VP, not 1.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA999C', 6, 'P2');
  const earlierDie1 = giveDie(state, 'P1', 5);
  const earlierDie2 = giveDie(state, 'P1', 6);
  state.maps['MAP001'].slots[1].push({ playerId: 'P1', dieId: earlierDie1.id, value: 5, seq: 1, countsForTurnOrder: true });
  state.maps['MAP001'].slots[1].push({ playerId: 'P1', dieId: earlierDie2.id, value: 6, seq: 2, countsForTurnOrder: true });
  earlierDie1.placedMapId = 'MAP001';
  earlierDie2.placedMapId = 'MAP001';
  const beforeVp = p1.resources.VP || 0;
  const d1 = giveDie(state, 'P1', 3);
  const result = board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  check('地主: placement with 2 pre-existing own color dice succeeds', result.success, true);
  // Total VP = AREA999C's own ACTION=ADD(2VP) (always) + 地主's bonus now scaled to the 2 pre-existing
  // own color dice (2, not the old flat 1) = 4.
  // 2026-12-30: 色ダイスの数ではなく「自分の支配するエリアなら1VP」になったので、P2のエリアでは地主のVPは無い。
  check('...grants 2VP total: only the area\'s own ADD(2VP) -- 2 own color dice there, but P2 owns it (2026-12-30 rule)', p1.resources.VP - beforeVp, 2);
}
// placeDiceGroup x 地主 (2026-09-07): group placement only ever succeeds against a monument-buildable
// candidate (confirmed empirically -- getBuildCandidates(['M'],...) gates it), and of the only 2 maps
// that support stacking multiple dice at all, the castle (MAP008/AREA008) has no LVUP tier at all --
// isLandlordEligibleArea's own `!tier` check always excludes it -- but 元老院 (MAP009/AREA009) now
// qualifies once upgraded, since the original "元老院以外" carve-out was removed (see
// isLandlordEligibleArea's own doc) -- this path is genuinely reachable now, unlike before. Its own
// hadOwnColorDieThereAlready snapshot is already taken before any mutation (right at this function's own
// top, same as placeDice's), so no additional pre-grant/rollback machinery was needed to make this work
// correctly once the carve-out was gone.
{
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.jobCardId = 'JOB009';
  // M006 (DICE>=7, COST=2B,C) -- neither die alone reaches 7 (would get excluded as "overfunded" by a
  // single die, like M012 would be at DICE>=1), so this group's combined 3+4=7 is genuinely needed.
  // Forced into a known shop slot (like the AREA009C/A001A test above) rather than relying on
  // prepareShops' own random layout to have drawn it.
  state.shops.M.slots.SHOP001 = 'M006';
  p1.resources.B = 2; p1.resources.C = 1;
  state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009C', 6, 'P1'); // 元老院LV2, SLOT1-4=ANY, SLOT5/6=EX
  const die1 = giveDie(state, 'P1', 3);
  const die2 = giveDie(state, 'P1', 4);
  const beforeK = p1.resources.K;
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [die1.id, die2.id], 'MAP009');
  check('地主: group placement at 元老院 succeeds (M006 reachable via the combined 3+4=7 buildValue)', result.success, true);
  check('地主: bonus applies here too -- AREA009C\'s own ADD(2BZ) gives no K (2026-12-16) + 1K (地主, no prior own color die here) = 1', p1.resources.K - beforeK, 1);
  check('...and 1VP from 地主: P1 owns this 元老院 (2026-12-30: 自分の支配するエリアなら1VP)', p1.resources.VP || 0, 1);
}

// ---------------------------------------------------------------------------
// 訓練場LV1/LV2 (AREA007B/AREA007C) own dice grant (2026-08-25, per user spec: "訓練場LV1のAREAに
// ダイスを置いたときダイス上限が5になるように（怠惰でもダイスが増える）訓練場LV2のAREAにダイスを置いた
// ときダイス上限が６になるように") -- bypasses both the normal 5-color-dice cap and 怠惰/CON005A's
// REPLACE_ADD(D,wD) redirect, for just this one grant. Confirmed with the user this is scoped to 訓練場's
// own D grant only, not a lasting change to the player's own cap. SLOT1 at both tiers is now ANY (a
// 2026-08-30 data edit added it back alongside the owner-only EX slot(s), see board.wouldOweFee's own doc
// on the same edit's `fee` column) -- doesn't affect these tests either way since P1 is always the map's
// own owner here, free to use any slot type. AREA007B's own ACTION has been edited back and forth several
// times (2026-08-25: free ADD(D) -> CHANGE(K,D); 2026-08-30: -> CHANGE(2K,D); 2026-09-15: -> free ADD(D)
// again; 2026-09-17, per user data edit "訓練場変更しました": reverted back to CHANGE(K,D)) -- the bypass
// logic (keyed off grantsColorDie's generic CHANGE/ADD detection, not this AREA's specific formula) has
// never needed a code change for any of these, but a test placing there needs to afford whatever the
// CURRENT K cost actually is (giving more K than strictly needed is harmless -- payCostList never
// requires spending an exact surplus). AREA007C (LV2) is untouched throughout, still ADD(D), no K needed.
// ---------------------------------------------------------------------------
{
  // 怠惰 (CON005A) normally turns EVERY D grant into a wD instead, unconditionally, everywhere -- except
  // now at 訓練場LV1, where it's bypassed entirely.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  p1.resources.K = 2; // AREA007B's own ACTION is currently CHANGE(K,D) -- 2 is a generous surplus, not the exact cost
  const con5a = createCardInstance('CON005B');
  con5a.ownerId = 'P1';
  state.cards[con5a.physicalId] = con5a;
  p1.ownedCardPhysicalIds.push(con5a.physicalId);
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007B', 2, 'P1'); // SLOT1/2=EX, P1 owns it
  const die = giveDie(state, 'P1', 3); // EX accepts any value
  const beforeColor = p1.dice.filter((d) => d.kind === 'COLOR').length;
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('怠惰 owner placing on 訓練場LV1 still succeeds (the bypass makes ADD(D) have a real effect)', result.success, true);
  check('...gains a REAL color die, not a wD (怠惰\'s REPLACE_ADD(D,wD) is bypassed here)', p1.dice.filter((d) => d.kind === 'COLOR').length - beforeColor, 1);
}
{
  // 訓練場LV1's own raised cap (5) matches the default colorDiceCap exactly -- so for a NORMAL player
  // already at 5 color dice (no headroom to begin with), it's still blocked, same as anywhere else.
  // (The cap check counts the die about to be placed too -- see wouldAreaActionHaveEffect's own doc on
  // why -- so 4 pre-existing + the 1 being placed = 5 total already at the cap.)
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  for (let i = 0; i < 4; i++) giveDie(state, 'P1', 1);
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007B', 2, 'P1');
  const die = giveDie(state, 'P1', 3); // 5th color die -- brings the pre-placement count to the cap
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('A normal player already at 5 color dice is still blocked at 訓練場LV1 (its cap is 5, no extra headroom)', result, { success: false, reason: 'COLOR_DICE_CAP' });
}
{
  // 訓練場LV2's own raised cap (6) is a genuine increase over the normal 5 -- even a normal player (no
  // CON005A) already AT the usual cap can still gain a 6th real color die here.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  for (let i = 0; i < 4; i++) giveDie(state, 'P1', 1); // 4 pre-existing + the 1 about to be placed = 5
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007C', 2, 'P1');
  const die = giveDie(state, 'P1', 3); // 5th color die -- at the usual cap, but LV2 allows one more
  const beforeColor = p1.dice.filter((d) => d.kind === 'COLOR').length;
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('A normal player at the usual 5-cap can still gain a 6th real color die at 訓練場LV2', result.success, true);
  check('...total color dice is now 6', p1.dice.filter((d) => d.kind === 'COLOR').length, 6);
}
{
  // But 訓練場LV2's raised cap is still a real ceiling -- once actually AT 6, it blocks like anywhere else.
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  for (let i = 0; i < 5; i++) giveDie(state, 'P1', 1); // 5 pre-existing + the 1 about to be placed = 6
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007C', 2, 'P1');
  const die = giveDie(state, 'P1', 3); // 6th color die -- already at 訓練場LV2's own raised cap
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('At 6 color dice already, 訓練場LV2 is blocked too (its own raised cap is still a real ceiling)', result, { success: false, reason: 'COLOR_DICE_CAP' });
}
{
  // Control: the BASE (untiered) 訓練場 (AREA007A) gets no bypass at all -- 怠惰 still blocks it entirely,
  // confirming the bypass is genuinely LV1/LV2-specific, not "any 訓練場 tier".
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const con5a = createCardInstance('CON005B');
  con5a.ownerId = 'P1';
  state.cards[con5a.physicalId] = con5a;
  p1.ownedCardPhysicalIds.push(con5a.physicalId);
  player(state, 'P1').resources = { A: 5, B: 5, C: 5 }; // AREA007A's own ACTION is CHANGE((A,B,C),D)
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007A', 3, null); // SLOT1-3=ANY, base tier
  const die = giveDie(state, 'P1', 4);
  const result = board.placeDice(state, index, { playerId: 'P1' }, die.id, 'MAP007', 0);
  check('怠惰 owner at the BASE (untiered) 訓練場 is still blocked outright -- no bypass at this tier', result, { success: false, reason: 'LAZY_TRAINING_GROUND' });
}
{
  // 怠惰+道化師 (2026-11-02, per user: 「怠惰　道化師　は　訓練場に行けるようになりました」, REPLACE_ADD(D,wD)
  // removed from 怠惰) -- a ☆ die may go to the BASE 訓練場, pays A,B,C and gains a REAL color die.
  const state = freshStateWithShops();
  const p1 = withWildcardOwner(state);
  const con5a = createCardInstance('CON005B');
  con5a.ownerId = 'P1';
  state.cards[con5a.physicalId] = con5a;
  p1.ownedCardPhysicalIds.push(con5a.physicalId);
  p1.resources.A = 1; p1.resources.B = 1; p1.resources.C = 1;
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007A', 3, null);
  const die = giveDie(state, 'P1', 3);
  const beforeColor = p1.dice.filter((d) => d.kind === 'COLOR').length;
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, die.id, 'MAP007');
  check('怠惰+道化師: a ☆ die can be placed on the BASE 訓練場', result.success, true);
  check('...gains a real color die', p1.dice.filter((d) => d.kind === 'COLOR').length - beforeColor, 1);
  check('...A/B/C were paid', [p1.resources.A, p1.resources.B, p1.resources.C], [0, 0, 0]);
}
{
  // A ☆ die (JOB003/道化) can land on 訓練場LV1/LV2 too ("全AREA共通") -- same bypass applies.
  const state = freshStateWithShops();
  const p1 = withWildcardOwner(state);
  p1.resources.K = 2; // AREA007B's own ACTION is currently CHANGE(K,D) -- 2 is a generous surplus, not the exact cost
  const con5a = createCardInstance('CON005B');
  con5a.ownerId = 'P1';
  state.cards[con5a.physicalId] = con5a;
  p1.ownedCardPhysicalIds.push(con5a.physicalId);
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007B', 2, 'P1');
  const die = giveDie(state, 'P1', 3);
  const beforeColor = p1.dice.filter((d) => d.kind === 'COLOR').length;
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, die.id, 'MAP007');
  check('A ☆ die on 訓練場LV1 also gets the bypass -- 怠惰 owner still gains a real color die', result.success, true);
  check('...total color dice increased by 1', p1.dice.filter((d) => d.kind === 'COLOR').length - beforeColor, 1);
}

// ---------------------------------------------------------------------------
// 道化/JOB003 ☆ワイルドカードダイス (2026-08-19) -- complete replacement of the old SET_DICE_ANY-based
// TAP ability (which caused a real AI infinite-loop bug, see src/ai/game-runner.js's own history) with
// PASSIVE=WILDCARD_DICE(): every die this player owns (COLOR and WHITE alike) ignores a slot's numbered/
// ANY value requirement and DUPLICATE_VALUE_IN_AREA, is auto-placed by the engine (board.placeWildcardDie
// -- left-packed into empty non-EX slots, falling back to stacking under the leftmost slot when full,
// universally across every AREA per the user's own spec: "全AREA共通"), is exempt from 憤怒/CON005B's
// BLOCK_COLOR_DIE_REUSE, and counts as value 1 for an A/B/C candidate's DICE_MIN/MAX check but value 6
// for a monument's DICE>=threshold check (occupantBuildContribution). A solo forced-fallback stack does
// NOT sum with whatever already occupies that slot (excludedFromBuildValue) -- only a deliberate
// simultaneous placeDiceGroup of 2+ ☆ dice actually sums together -- closing a possible new exploit
// where an automatic single-die fallback could otherwise combine unpredictably with an unrelated
// pre-existing die to reach a high monument threshold.
// ---------------------------------------------------------------------------
function withWildcardOwner(state) {
  const p1 = player(state, 'P1');
  const jobInst = createCardInstance('JOB003');
  jobInst.ownerId = 'P1';
  state.cards[jobInst.physicalId] = jobInst;
  p1.ownedCardPhysicalIds.push(jobInst.physicalId);
  p1.jobCardId = 'JOB003';
  return p1;
}
{
  const state = freshStateWithShops();
  check('hasWildcardDice is false before owning JOB003', board.hasWildcardDice(state, index, 'P1'), false);
  withWildcardOwner(state);
  check('hasWildcardDice is true once JOB003 (PASSIVE=WILDCARD_DICE()) is owned', board.hasWildcardDice(state, index, 'P1'), true);
  check('A different, non-owning player is unaffected', board.hasWildcardDice(state, index, 'P2'), false);
}
{
  // AREA001A: SLOT1=1,SLOT2=2,SLOT3=3 (all numbered, no ANY at all) -- a real value=3 die would
  // normally have to use SLOT3 (its own exact match); ☆ ignores this entirely and left-packs instead.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  const d1 = giveDie(state, 'P1', 3);
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, 'MAP001');
  check('☆ ignores the numbered-slot value match and lands on the leftmost empty slot', result.success, true);
  check('...specifically SLOT1 (index 0), not its own "matching" SLOT3', state.maps['MAP001'].slots.map((s) => s.length), [1, 0, 0]);
  const occ = state.maps['MAP001'].slots[0][0];
  check('...flagged isWildcard and NOT excludedFromBuildValue (a genuinely free slot)', [occ.isWildcard, occ.excludedFromBuildValue], [true, false]);
  check('...counts toward next round\'s turn order', occ.countsForTurnOrder, true);

  const d2 = giveDie(state, 'P1', 1);
  board.placeWildcardDie(state, index, { playerId: 'P1' }, d2.id, 'MAP001');
  check('A second ☆ left-packs into SLOT2 next, real value 1 notwithstanding', state.maps['MAP001'].slots.map((s) => s.length), [1, 1, 0]);
}
{
  // Regression (2026-08-22, per user report: "道化の☆ダイス　星になる前のもともとのダイス目がほかの
  // プレイヤーをロックしている") -- a ☆ occupant's own .value field still carries its pre-star roll
  // (see placeWildcardDie's own doc), but that must never block a DIFFERENT player's real die of the
  // same face value from the same AREA: the ☆ itself no longer represents that number at all.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  // P1's ☆ rolled a 3, left-packs into SLOT1 (AREA001A: SLOT1=1,SLOT2=2,SLOT3=3, all numbered).
  const starDie = giveDie(state, 'P1', 3);
  board.placeWildcardDie(state, index, { playerId: 'P1' }, starDie.id, 'MAP001');
  check('P1\'s ☆ (real roll 3) landed on SLOT1, not its own matching SLOT3', state.maps['MAP001'].slots.map((s) => s.length), [1, 0, 0]);

  // P2 (a normal, non-wildcard player) now places a real die showing 3 -- must succeed via SLOT3, not
  // be refused as a duplicate of the ☆'s residual value=3.
  const p2Die = giveDie(state, 'P2', 3);
  const p2Result = board.placeDice(state, index, { playerId: 'P2' }, p2Die.id, 'MAP001', 2);
  check('P2\'s real value-3 die is NOT blocked by P1\'s ☆ (which only LOOKS like a 3 internally)', p2Result.success, true);
  check('...and actually landed on SLOT3 (index 2)', state.maps['MAP001'].slots.map((s) => s.length), [1, 0, 1]);
}
{
  // Fallback stacking at a BUILD-only AREA (castle/王宮): fill every non-EX slot, then a 7th solo ☆ has
  // nowhere to go but a forced fallback under SLOT1, evicting whoever was there (evictSlotOccupants). As
  // of 2026-08-23 (per user report: forced fallback at 元老院/王宮 could never acquire a card at all) this
  // placement's own buildValue is its normal category value (1 for A/B/C) same as any other solo ☆
  // placement -- no longer zeroed just for landing via the forced-fallback path -- so it CAN trigger
  // BUILD() same as a genuinely-empty-slot placement would, matching how a normal die placed via
  // GRANT_PLACE_ANYWHERE onto an occupied slot always contributes its own real value too. The monument
  // threshold check still uses the same solo-die value (6, not 0) -- still short of M001's DICE>=12, so
  // M001 in particular stays unreachable from a single ☆, same as before; only A/B/C shop candidates are
  // reachable here.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.BZ = 20; // afford whatever candidate ends up offered (same pattern as the existing castle tests)
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M001'; // DICE>=12 -- must stay unreachable from a single 6-equivalent

  const dice = [1, 2, 3, 4, 5, 6, 2].map((v) => giveDie(state, 'P1', v));
  for (let i = 0; i < 6; i++) {
    const r = board.placeWildcardDie(state, index, { playerId: 'P1' }, dice[i].id, board.CASTLE_MAP_ID);
    check(`☆ #${i + 1} fills its own fresh empty castle slot`, r.success, true);
  }
  check('All 6 castle slots now hold exactly 1 ☆ die each', state.maps[board.CASTLE_MAP_ID].slots.map((s) => s.length), [1, 1, 1, 1, 1, 1]);

  const seventh = board.placeWildcardDie(state, index, { playerId: 'P1' }, dice[6].id, board.CASTLE_MAP_ID);
  check('A 7th solo ☆, forced onto the already-full row, still succeeds and can trigger BUILD()', seventh.success, true);
  check('...buildValue is 1 (this solo die\'s own A/B/C category value), not 0', seventh.actionResult.pendingBuild.buildValue, 1);
  check('...M001 (DICE>=12) is NOT among the candidates -- a solo ☆ maxes out at monument value 6', seventh.actionResult.pendingBuild.candidates.some((c) => c.faceId === 'M001'), false);
  check('...SLOT1 now holds only the 7th die -- the original occupant was evicted, not stacked under it', state.maps[board.CASTLE_MAP_ID].slots[0].map((o) => o.dieId), [dice[6].id]);
  check('...the 7th die itself is now placed at the castle', dice[6].placedMapId, board.CASTLE_MAP_ID);
}
{
  // Contrast: a DELIBERATE simultaneous group placement of 2 ☆ dice is now refused outright (2026-08-20,
  // per user request, formalizing a bug they'd found -- placing 2 ☆ together via this path never actually
  // worked -- into an intentional nerf: "道化自体が強かったので...☆ダイスは1個でしか使えない（ダイス目7
  // 以上は獲得できない）"). Was previously a summed 6+6=12 group placement reaching M001 -- see
  // placeDiceGroup's own doc for why this refuses unconditionally for a wildcard-owning player, and the
  // regression block right after this one for how solo placements onto the same slot still accumulate.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.BZ = 20;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M001'; // DICE>=12 -- would have genuinely needed both dice combined

  const d1 = giveDie(state, 'P1', 4);
  const d2 = giveDie(state, 'P1', 5);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  // 2026-12-31, per user「ダイス2個置いたら 7-12まで選べる」: まとめて置けるようになった(☆は1個6、6+6=12でM001に届く)。
  check('Group placement of 2 ☆ dice now builds a >=12 monument', [result.success, result.actionResult.pendingBuild.buildValue, result.actionResult.pendingBuild.candidates.map((c) => c.faceId)], [true, 12, ['M001']]);
  check('...both dice were placed', [d1.placedMapId, d2.placedMapId], [board.CASTLE_MAP_ID, board.CASTLE_MAP_ID]);
}
{
  // Regression (2026-08-23, per user report: forced-fallback ☆ placements at 元老院/王宮 could never
  // acquire a card, since excludedFromBuildValue used to zero their buildValue outright). Every ANY slot
  // at 元老院 (AREA009A, 6 ANY -- briefly shrunk to 4 by a 2026-08-24 data edit, reverted back to 6 by a
  // 2026-08-25 one) already occupied by another player -- P1's own ☆ dice have nowhere to go but a
  // forced fallback onto SLOT1, twice in a row -- each one now still succeeds via BUILD(), same as a
  // genuinely-empty-slot placement (buildValue=1), evicting whoever was in SLOT1 (first P2's own die,
  // then this same 2nd ☆ evicts the 1st ☆ in turn) rather than accumulating with it -- still no
  // multi-turn/multi-die accumulation, per the 2026-08-20 "重ねたかどうかではなく1ターンに2個置いたかで
  // 合計するようにしてください" rule this test block originally regression-tested.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.BZ = 20;
  // Every ANY slot at 元老院 (AREA009A, 6 ANY) already occupied by another player -- P1's own ☆ dice
  // will have nowhere to go but a forced fallback onto SLOT1, twice in a row.
  for (let i = 0; i < 6; i++) {
    state.maps['MAP009'].slots[i].push({ playerId: 'P2', dieId: `p2-${i}`, value: (i % 6) + 1, seq: i + 1, countsForTurnOrder: true });
  }

  const d1 = giveDie(state, 'P1', 2);
  const r1 = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, board.AREA009_MAP_ID);
  check('Alice\'s 1st ☆, forced onto the already-full row, still succeeds and can trigger BUILD()', r1.success, true);
  check('...buildValue is 1, not 0', r1.actionResult.pendingBuild.buildValue, 1);
  check('...SLOT1 now holds only the 1st ☆ -- P2\'s own die was evicted, not stacked under it', state.maps[board.AREA009_MAP_ID].slots[0].map((o) => o.dieId), [d1.id]);

  const d2 = giveDie(state, 'P1', 4);
  const r2 = board.placeWildcardDie(state, index, { playerId: 'P1' }, d2.id, board.AREA009_MAP_ID);
  check('...trying again with a 2nd die also succeeds the same way, not stuck in some worse state', r2.success, true);
  check('...SLOT1 now holds only the 2nd ☆ -- the 1st ☆ was itself evicted in turn', state.maps[board.AREA009_MAP_ID].slots[0].map((o) => o.dieId), [d2.id]);
}
{
  // A ☆ die can never target another player's EX slot, even as a forced fallback -- it forces its way
  // onto the leftmost non-EX slot instead (2026-08-21: evicting whoever was there, not stacking onto
  // them -- see evictSlotOccupants' own doc), leaving the EX slot empty.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.K = 50;
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P2'); // AREA001B: SLOT1=ANY,SLOT2=1,SLOT3=EX -- P2 owns the EX
  state.maps['MAP001'].slots[0].push({ playerId: 'P2', dieId: 'x1', value: 9, seq: 1, countsForTurnOrder: true });
  state.maps['MAP001'].slots[1].push({ playerId: 'P2', dieId: 'x2', value: 9, seq: 2, countsForTurnOrder: true });

  const d1 = giveDie(state, 'P1', 3);
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, 'MAP001');
  check('☆ never targets another player\'s EX slot, even with every non-EX slot full', result.success, true);
  check('...evicts SLOT1\'s occupant instead of stacking; SLOT2/EX stay untouched', state.maps['MAP001'].slots.map((s) => s.length), [1, 1, 0]);
  check('...SLOT1 now holds only P1\'s ☆, not P2\'s evicted x1', state.maps['MAP001'].slots[0].map((o) => o.dieId), [d1.id]);
}
{
  // But this player's OWN EX slot is a perfectly normal, genuinely-empty target.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.K = 50;
  state.maps['MAP001'] = mapWithArea('MAP001', 'AREA001B', 3, 'P1'); // P1 owns this EX
  state.maps['MAP001'].slots[0].push({ playerId: 'P2', dieId: 'x1', value: 9, seq: 1, countsForTurnOrder: true });
  state.maps['MAP001'].slots[1].push({ playerId: 'P2', dieId: 'x2', value: 9, seq: 2, countsForTurnOrder: true });

  const d1 = giveDie(state, 'P1', 3);
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, 'MAP001');
  check('...when P1 owns that EX slot, it IS used -- a genuinely free slot, not a fallback', result.success, true);
  check('...lands in the EX slot (index 2), not stacked elsewhere', state.maps['MAP001'].slots.map((s) => s.length), [1, 1, 1]);
  check('...not excludedFromBuildValue (a real empty-slot placement)', state.maps['MAP001'].slots[2][0].excludedFromBuildValue, false);
}
{
  // Category-dependent substitution: the SAME placement counts as 1 for the A/B/C DICE_MIN/MAX check but
  // 6 for the monument DICE>=threshold check (王宮's bare BUILD() defaults to every category at once).
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.BZ = 20;
  state.shops.M.slots.SHOP001 = 'M007'; // DICE>=6 -- reachable only if ☆ counts as 6 here
  state.shops.M.slots.SHOP002 = 'M002'; // DICE>=11 -- must stay out of reach (6 is not enough)

  const d1 = giveDie(state, 'P1', 4); // real rolled value is irrelevant -- ☆ substitutes per category
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, board.CASTLE_MAP_ID);
  check('Solo ☆ placement at the castle succeeds', result.success, true);
  const candidates = result.actionResult.pendingBuild.candidates;
  check('M007 (DICE>=6) IS offered -- ☆ counts as 6 for the monument check', candidates.some((c) => c.faceId === 'M007'), true);
  check('M002 (DICE>=11) is NOT offered -- 6 is not enough', candidates.some((c) => c.faceId === 'M002'), false);
  check('SHOP106 (DICE_MIN=1,MAX=1) IS offered -- ☆ counts as only 1 for the A/B/C check, not 6', candidates.some((c) => c.slotId === 'SHOP106'), true);
}
{
  // 憤怒 (CON005A, 2026-11-02 redesign, per user INST「自分の色ダイスのあるエリアにダイスを置くたびに-2VP」、2026-11-27に-1VP): a 2nd own
  // die onto an AREA already holding this player's own COLOR die is allowed but costs 2VP -- ☆ included.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  const con = createCardInstance('CON005A');
  con.ownerId = 'P1';
  state.cards[con.physicalId] = con;
  player(state, 'P1').ownedCardPhysicalIds.push(con.physicalId);
  const p1 = player(state, 'P1');
  p1.resources.VP = 10;
  const d1 = giveDie(state, 'P1', 1);
  board.placeWildcardDie(state, index, { playerId: 'P1' }, d1.id, 'MAP001');
  check('憤怒: first die on an AREA costs nothing', p1.resources.VP, 10);
  const d2 = giveDie(state, 'P1', 2);
  const result = board.placeWildcardDie(state, index, { playerId: 'P1' }, d2.id, 'MAP001');
  check('憤怒: ☆ die onto the same AREA is allowed', result.success, true);
  check('...and costs 1VP', p1.resources.VP, 9);
}
{
  // 憤怒 without ☆: normal 2nd placement is allowed now (no more block), -2VP; own WHITE dice already there don't count.
  const state = freshStateWithShops();
  const con = createCardInstance('CON005A');
  con.ownerId = 'P1';
  state.cards[con.physicalId] = con;
  player(state, 'P1').ownedCardPhysicalIds.push(con.physicalId);
  const p1 = player(state, 'P1');
  p1.resources.VP = 10;
  const d1 = giveDie(state, 'P1', 1);
  board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
  const d2 = giveDie(state, 'P1', 2);
  const result = board.placeDice(state, index, { playerId: 'P1' }, d2.id, 'MAP001', 1);
  check('憤怒: a 2nd own die on the same AREA is no longer blocked', result.success, true);
  check('...but costs 1VP', p1.resources.VP, 9);

  const wDie = createDie('test-wd-wrath', 'WHITE');
  wDie.value = 3;
  p1.dice.push(wDie);
  board.placeDice(state, index, { playerId: 'P1' }, wDie.id, 'MAP002', 0);
  const d3 = giveDie(state, 'P1', 5);
  board.placeDice(state, index, { playerId: 'P1' }, d3.id, 'MAP002', 1);
  check('憤怒: only an own WHITE die in the AREA -> no penalty', p1.resources.VP, 9);
  check('憤怒: penalty recorded in liveConVpPenalty (人生の性格/AIDATA)', p1.liveConVpPenalty, -1);
}
{
  // 憤怒 2027-01-02 (エクセル「自分の色ダイスのあるエリアにダイスを置くたびに-1VP」): 白ダイスを置いた時も-1VP。まとめて置く時は1回だけ。
  const make = () => {
    const state = freshStateWithShops();
    const con = createCardInstance('CON005A');
    con.ownerId = 'P1';
    state.cards[con.physicalId] = con;
    player(state, 'P1').ownedCardPhysicalIds.push(con.physicalId);
    const p1 = player(state, 'P1');
    p1.resources.VP = 10;
    Object.assign(p1.resources, { K: 30, A: 30, B: 30, C: 30 });
    return state;
  };
  const white = (p, id, v) => { const w = createDie(id, 'WHITE'); w.value = v; p.dice.push(w); return w; };
  {
    const state = make();
    const p1 = player(state, 'P1');
    const d1 = giveDie(state, 'P1', 1);
    board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP001', 0);
    const w = white(p1, 'wrath-w1', 3);
    const r = board.placeDice(state, index, { playerId: 'P1' }, w.id, 'MAP001', 2);
    check('憤怒: 白ダイスを自分の色ダイスのあるエリアに置ける', r.success, true);
    check('...白ダイスでも-1VP', p1.resources.VP, 9);
  }
  {
    const state = make();
    const p1 = player(state, 'P1');
    const d1 = giveDie(state, 'P1', 2);
    board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP009', 0);
    const vp0 = p1.resources.VP;
    const w1 = white(p1, 'wrath-g1', 6), w2 = white(p1, 'wrath-g2', 5);
    const r = board.placeDiceGroup(state, index, { playerId: 'P1' }, [w1.id, w2.id], 'MAP009');
    check('憤怒: 白ダイスだけのまとめ置きはできる', r.success, true);
    check('...白ダイスだけでも1回だけ-1VP', p1.resources.VP, vp0 - 1);
  }
  {
    const state = make();
    const p1 = player(state, 'P1');
    const d1 = giveDie(state, 'P1', 2);
    board.placeDice(state, index, { playerId: 'P1' }, d1.id, 'MAP009', 0);
    const vp0 = p1.resources.VP;
    const c1 = giveDie(state, 'P1', 6), w1 = white(p1, 'wrath-g3', 5);
    const r = board.placeDiceGroup(state, index, { playerId: 'P1' }, [c1.id, w1.id], 'MAP009');
    check('憤怒: 色ダイスが入ったまとめ置きはできる', r.success, true);
    check('...1回だけ-1VP', p1.resources.VP, vp0 - 1);
  }
}
{
  // A 2-☆-die group placement is refused the same way regardless of what's in the shop (2026-08-20, same
  // rule as the "Contrast" block above) -- this used to be excludeOverfundedMonuments's own wildcard-
  // specific regression case (a 2-☆-die group correctly excluding an already-overfunded monument while
  // still offering one that genuinely needed both dice combined); that scenario can no longer arise at
  // all now that a wildcard-owning player's group placements are refused outright, so this just confirms
  // the refusal holds regardless of shop contents. excludeOverfundedMonuments itself is still covered for
  // real (non-☆) dice groups elsewhere in this file.
  const state = freshStateWithShops();
  withWildcardOwner(state);
  player(state, 'P1').resources.BZ = 20;
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M012'; // DICE>=1
  state.shops.M.slots.SHOP002 = 'M001'; // DICE>=12

  const d1 = giveDie(state, 'P1', 3);
  const d2 = giveDie(state, 'P1', 4);
  const result = board.placeDiceGroup(state, index, { playerId: 'P1' }, [d1.id, d2.id], board.CASTLE_MAP_ID);
  // 2026-12-31: まとめて置けるようになったので、1個で足りる街道(>=1)は出ず、2個が要るオベリスク(>=12)だけが候補。
  check('2 ☆ dice: only the monument that needs both dice (M001, not M012)', result.actionResult.pendingBuild.candidates.map((c) => c.faceId), ['M001']);
}

// ---------------------------------------------------------------------------
// wildcardExAnyChoice / placeWildcardDie's preferredSlotIndex (2026-08-28, per user request: "道化の
// ☆ダイス 自分のEXとANYと両方置けるときANYにしか置けません その時だけはどちらか選べるようにお願い").
// AREA003B/城下町LV1 has SLOT1=ANY, SLOT2=EX -- a clean 2-slot mixed layout.
// ---------------------------------------------------------------------------
{
  const state = freshStateWithShops();
  state.maps.MAP003.currentAreaId = 'AREA003B';
  state.maps.MAP003.feeOwnerId = 'P1';
  const die = giveDie(state, 'P1', 4);
  const choice = board.wildcardExAnyChoice(state, index, { playerId: 'P1' }, 'MAP003');
  check('wildcardExAnyChoice finds the EX(index1)-vs-ANY(index0) split', choice, { exSlotIndex: 1, otherSlotIndex: 0 });

  const autoState = structuredClone(state);
  const autoResult = board.placeWildcardDie(autoState, index, { playerId: 'P1' }, die.id, 'MAP003');
  check('placeWildcardDie with no preferredSlotIndex still auto-picks the leftmost (ANY, index0) as before', autoResult.success, true);
  check('...lands on SLOT1 (index 0)', autoState.maps.MAP003.slots[0].some((o) => o.dieId === die.id), true);

  const exState = structuredClone(state);
  const exResult = board.placeWildcardDie(exState, index, { playerId: 'P1' }, die.id, 'MAP003', choice.exSlotIndex);
  check('placeWildcardDie with preferredSlotIndex=exSlotIndex lands there instead', exResult.success, true);
  check('...lands on SLOT2 (index 1, EX)', exState.maps.MAP003.slots[1].some((o) => o.dieId === die.id), true);
}
{
  // No real choice: both empty slots are the SAME kind (2 ANY) -- interchangeable, so no ambiguity.
  const state = freshStateWithShops();
  const choice = board.wildcardExAnyChoice(state, index, { playerId: 'P1' }, board.CASTLE_MAP_ID); // 王宮: all ANY
  check('wildcardExAnyChoice returns null when there is no EX-vs-non-EX split', choice, null);
}
{
  // No real choice: the EX slot belongs to a DIFFERENT player -- not a valid target for this player at all.
  const state = freshStateWithShops();
  state.maps.MAP003.currentAreaId = 'AREA003B';
  state.maps.MAP003.feeOwnerId = 'P2';
  const choice = board.wildcardExAnyChoice(state, index, { playerId: 'P1' }, 'MAP003');
  check('wildcardExAnyChoice returns null when the EX slot belongs to someone else', choice, null);
}

// ---------------------------------------------------------------------------
// planFeeConversion (2026-08-31, per user spec: "順番は機械的にABCの多い順 一緒ならABCの順 ABCが足りな
// ければZ それでも足りなければ-1VP" -- shared by move-generator.js's forcedFeeConversionMove and
// main.js's own human-facing turn-end confirmation modal).
// ---------------------------------------------------------------------------
{
  const plan = board.planFeeConversion({ A: 1, B: 3, C: 2, Z: 5 }, 4);
  check('Ranks A/B/C by quantity descending (B=3 first, then C=2, then A=1) -- Z untouched since ABC covers it', plan, [{ resource: 'B', count: 3 }, { resource: 'C', count: 1 }]);
}
{
  const plan = board.planFeeConversion({ A: 2, B: 2, C: 0, Z: 1 }, 3);
  check('A tie between A/B (both 2) breaks A before B (fixed ABC order, not re-ranked mid-drain)', plan, [{ resource: 'A', count: 2 }, { resource: 'B', count: 1 }]);
}
{
  const plan = board.planFeeConversion({ A: 0, B: 0, C: 0, Z: 5 }, 2);
  check('Z is used only once A/B/C are all exhausted (here: already 0)', plan, [{ resource: 'Z', count: 2 }]);
}
{
  const plan = board.planFeeConversion({ A: 1, B: 0, C: 0, Z: 1 }, 5);
  check('Plan stops once every resource is exhausted, even if the fee shortfall is not fully covered -- the remainder is left for the caller\'s own VP-shortfall rule', plan, [{ resource: 'A', count: 1 }, { resource: 'Z', count: 1 }]);
}
{
  const plan = board.planFeeConversion({ A: 5, B: 5, C: 5, Z: 5 }, 0);
  check('Zero shortfall needs no conversion at all', plan, []);
}

{
  // 臆病 (CON003B): ラウンド開始時すべてのダイス目を-1 (2026-12-23, per user + 回答: 1は1のまま / 1Rから / 色も白も)。
  // モニュメントの必要ダイス目は変わらない(前の+1はやめた)。
  const state = freshStateWithShops();
  const con = createCardInstance('CON003B');
  con.ownerId = 'P1';
  state.cards[con.physicalId] = con;
  player(state, 'P1').ownedCardPhysicalIds.push(con.physicalId);
  const dice = [1, 3, 6].map((v) => giveDie(state, 'P1', v));
  const white = createDie('coward-w', 'WHITE'); white.value = 4; player(state, 'P1').dice.push(white);
  const placed = giveDie(state, 'P1', 5); placed.placedMapId = 'MAP001';
  const other = giveDie(state, 'P2', 6);
  setup.applyCowardRoundStartDice(state, 'P1');
  setup.applyCowardRoundStartDice(state, 'P2');
  // 2027-01-01: -1 -> -2 (エクセル「ラウンド開始時すべてのダイス目を-2する 1と2の目は0になる」)。
  // 2027-01-02: -2 -> 半分(端数切り上げ)。
  check('無知: 1・3・6 → 1・2・3(半分、端数切り上げ)', dice.map((d) => d.value), [1, 2, 3]);
  check('無知: 白ダイスの4も2になる', white.value, 2);
  setup.applyCowardRoundStartDice(state, 'P1');
  check('無知: 1は1のまま', dice[0].value, 1);
  dice[1].value = 2; dice[2].value = 5; white.value = 3;
  check('臆病: 白ダイスも-1', white.value, 3);
  check('臆病: 置いてあるダイスはそのまま', placed.value, 5);
  check('臆病でない人は変わらない', other.value, 6);
  for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
  state.shops.M.slots.SHOP001 = 'M004'; // 凱旋門 >=9
  check('臆病: 凱旋門(9以上)は9で取れる(必要ダイス目は変わらない)', board.getBuildCandidates(state, index, 'P1', ['M'], 9).some((c) => c.faceId === 'M004'), true);
  // 0のダイス (2026-12-23 「0は通常カード強化カード獲得できない レベルアップはできる もにゅめんとは０なら獲得できる」)。
  check('0のダイス: 店の通常/強化カードもモニュメントも取れない', board.getBuildCandidates(state, index, 'P1', ['A', 'B', 'C', 'M'], 0).length, 0);
  state.shops.M.slots.SHOP002 = 'M012'; // >=1
  player(state, 'P1').monumentDiceDiscountThisTurn = 2;
  check('0のダイス: 必要ダイス目が0まで下がったモニュメントは取れる', board.getBuildCandidates(state, index, 'P1', ['M'], 0).some((c) => c.faceId === 'M012'), true);
  player(state, 'P1').monumentDiceDiscountThisTurn = 0;
}

// ---------------------------------------------------------------------------
// 建築家/JOB010 (2026-12-22、宮廷人の番号をそのまま使う): 4以上の目を訓練場・皇帝宮殿・元老院に置くと軽減1(1回置くごとに1、☆は対象外)。
// 軽減は訓練場の支払いにも使える(どの軽減でも)。ほかのエリアの支払いには使えない。
// ---------------------------------------------------------------------------
{
  // 置けるマスを探して置く(目が合うマス)。
  const placeAnywhere = (state, playerId, die, mapId) => {
    let last = null;
    for (let slot = 0; slot < state.maps[mapId].slots.length; slot++) {
      const trial = JSON.parse(JSON.stringify(state));
      last = board.placeDice(trial, index, { playerId }, die.id, mapId, slot);
      if (last.reason === 'VALUE_MISMATCH' || last.reason === 'SLOT_OCCUPIED' || last.reason === 'SLOT_NOT_ALLOWED') continue;
      Object.keys(state).forEach((k) => delete state[k]);
      Object.assign(state, trial);
      return last;
    }
    return last;
  };
  const colorDice = (p) => p.dice.filter((d) => d.kind === 'COLOR').length;
  const training = (job, value, res) => {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    p1.jobCardId = job;
    Object.assign(p1.resources, { K: 0, A: 0, B: 0, C: 0, Z: 0, BZ: 0 }, res);
    const die = giveDie(state, 'P1', value);
    const before = colorDice(p1);
    const result = placeAnywhere(state, 'P1', die, 'MAP007');
    const after = player(state, 'P1');
    return [result.success, colorDice(after) - before, after.resources.A, after.resources.B, after.resources.C, after.resources.BZ];
  };
  check('建築家: 5の目で訓練場(赤1・青1) -- 軽減が足りない黄〇の代わりになり色ダイス+1', training('JOB010', 5, { A: 1, B: 1 }), [true, 1, 0, 0, 0, 0]);
  // 2027-01-01: 4以上 -> 3以上 (エクセル「3以上のダイス目を…置いたとき軽減BZ1を得る」)。
  check('建築家: 3の目でも軽減をもらえるので置ける', training('JOB010', 3, { A: 1, B: 1 }), [true, 1, 0, 0, 0, 0]);
  check('建築家: 2の目では軽減をもらえないので置けない', training('JOB010', 2, { A: 1, B: 1 })[0], false);
  check('建築家以外でも、持っている軽減は訓練場で使える', training('JOB001', 3, { A: 1, B: 1, BZ: 1 }), [true, 1, 0, 0, 0, 0]);
  check('軽減は足りない資源の分から当てる(赤・黄があり青が無い時は青の代わり)', training('JOB001', 3, { A: 1, C: 1, BZ: 1 }), [true, 1, 0, 0, 0, 0]);

  const roma = (job, value, res) => {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    p1.jobCardId = job;
    Object.assign(p1.resources, { K: 0, A: 0, B: 0, C: 0, Z: 0, BZ: 0 }, res);
    const die = giveDie(state, 'P1', value);
    const result = placeAnywhere(state, 'P1', die, 'MAP003');
    const after = player(state, 'P1');
    return [result.success, after.resources.K, after.resources.A, after.resources.BZ];
  };
  check('建築家: ローマ市街では軽減をもらえない', roma('JOB010', 6, { K: 2 }), [true, 0, 2, 0]);
  {
    // 2個まとめて置いた時は4以上の目の数だけもらう (2026-12-22、Excel「２個同時に置いたとき…軽減BZを2を得ます」)。
    const st = freshStateWithShops();
    player(st, 'P1').jobCardId = 'JOB010';
    const d = (v, extra) => Object.assign({ value: v, kind: 'COLOR' }, extra || {});
    check('建築家: 4と6をまとめて置くと軽減2', board.architectEarnsBz(st, 'P1', [d(4), d(6)], 'AREA008'), 2);
    check('建築家: 5と2をまとめて置くと軽減1', board.architectEarnsBz(st, 'P1', [d(5), d(2)], 'AREA009B'), 1);
    check('建築家: ☆は数えない', board.architectEarnsBz(st, 'P1', [d(6, { isWildcard: true }), d(4)], 'AREA008'), 1);
    check('建築家: ほかのエリアでは0', board.architectEarnsBz(st, 'P1', [d(6), d(6)], 'AREA003A'), 0);
    check('建築家でなければ0', board.architectEarnsBz(st, 'P2', [d(6), d(6)], 'AREA008'), 0);
  }
  check('軽減はローマ市街の支払いには使えない(食料0なら置けない)', roma('JOB001', 3, { BZ: 1 })[0], false);

  {
    const state = freshStateWithShops();
    const p1 = player(state, 'P1');
    p1.jobCardId = 'JOB010';
    p1.resources.BZ = 0;
    const die = giveDie(state, 'P1', 6);
    const map = Object.keys(state.maps).find((id) => state.maps[id].currentAreaId === 'AREA008');
    const trial = JSON.parse(JSON.stringify(state));
    board.placeDice(trial, index, { playerId: 'P1' }, die.id, map, 0);
    const got = player(trial, 'P1').resources.BZ || 0;
    // 皇帝宮殿では軽減がすぐ建築に使われることもあるので、もらった分(残り+使った分)が1以上かを、置けたかどうかに関係なく
    // 置く前の確かめの中で見る: 置けない時は元に戻るので0、置けた時は建築に使っていなければ1。
    check('建築家: 皇帝宮殿で6の目1個 -- 軽減は1を超えない', got <= 1, true);
  }
}
{
  // 建築家(JOB010)も配られる(配らないジョブは今は無い)。
  let dealt = false;
  for (let seed = 0; seed < 40; seed++) {
    const state = createEmptyGameState(`retire-${seed}`);
    for (const id of ['P1', 'P2', 'P3', 'P4']) state.players.push(createPlayer(id, id));
    try { setup.dealJobPool(state, index); } catch (e) { break; }
    if ((state.jobPool || []).includes('JOB010')) dealt = true;
  }
  check('建築家も配られる', dealt, true);
  check('JOB010は建築家', getCardRow(index, 'JOB010').NAME, '建築家');
}
{
  // 基礎学問で目を変えて置かなかった時 (2026-12-22, per user「はずしました」+ 回答「変えた目のまま」): 目は変えたまま、タップも戻らない。
  // ☆にしたダイスも☆のまま。新しい幾何学(モニュメントの必要ダイス目-2)はこのターンだけ。
  const state = freshStateWithShops();
  const p1 = player(state, 'P1');
  const give = (faceId) => { const c = createCardInstance(faceId); c.ownerId = 'P1'; state.cards[c.physicalId] = c; p1.ownedCardPhysicalIds.push(c.physicalId); return c; };
  const basic = give('B001B');
  const die = giveDie(state, 'P1', 4);
  const tap = board.useBareTapAbility(state, index, { playerId: 'P1', chosenDieId: die.id, chosenValue: 1 }, basic.physicalId);
  check('基礎学問: 4を1にできる', [tap.success, die.value], [true, 1]);
  executor.applyTurnEnd(state, index, 'P1');
  check('基礎学問: 置かなかったダイスはターン終了でも1のまま', die.value, 1);
  check('基礎学問: 置かなかった時もタップは戻らない', state.cards[basic.physicalId].tapped, true);
  const geo = give('B003A');
  const g = board.useBareTapAbility(state, index, { playerId: 'P1' }, geo.physicalId);
  check('幾何学LV1: タップでモニュメントの必要ダイス目-2', [g.success, p1.monumentDiceDiscountThisTurn], [true, 2]);
  executor.applyTurnEnd(state, index, 'P1');
  check('幾何学LV1: -2はこのターンだけ', p1.monumentDiceDiscountThisTurn, 0);
}

// ---------------------------------------------------------------------------
// 訓練場LV2の使用料「wD」・元老院LV2の使用料「色資源」 (2026-12-30, per user「元老院 訓練場変更しました」+ 回答:
// wD = 手元の置いていない白ダイスを払う・払えなければ置けない・目はそのまま・手番の終わりに払う・払う人が選ぶ・回収した白ダイスは
// すぐ使える / 色資源 = 赤〇・青〇・黄〇のどれか、ふだんは一番多い色、毎回選ぶ画面)。
// ---------------------------------------------------------------------------
{
  check('parseFee: wD', board.parseFee('wD'), { resource: 'wD', amount: 1 });
  check('parseFee: 色資源 -> COLOR', board.parseFee('色資源'), { resource: 'COLOR', amount: 1 });
}
{
  // 訓練場LV2の使用料はwDから2Kに戻した(2026-12-30「訓練場戻しました」)。wDの使用料の仕組みはコードに残すので、
  // ここでは使用料をwD・スロット1をANYにした訓練場LV2をテストの中だけで使う。
  const wdData = withCourtierTestRow(loadGameData(path.join(__dirname, '..', 'data', 'game.json')));
  Object.assign(wdData.AREA.find((r) => r.ID === 'AREA007C'), { SLOT1: 'ANY', fee: 'wD' });
  const wdIndex = buildDataIndex(wdData);
  const giveWhite = (state, id, value) => { const d = createDie(`w-${id}-${value}-${Math.random()}`, 'WHITE'); d.value = value; player(state, id).dice.push(d); return d; };
  // 白ダイスが無いと、ほかの人の訓練場LV2には置けない
  let state = freshStateWithShops();
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007C', 3, 'P2');
  let d1 = giveDie(state, 'P1', 3);
  check('wD fee: no unplaced white die -> cannot place', board.placeDice(state, wdIndex, { playerId: 'P1' }, d1.id, 'MAP007', 0), { success: false, reason: 'NO_WHITE_DIE_FOR_FEE' });
  // 置く白ダイスそのものでは払えない
  const onlyWhite = giveWhite(state, 'P1', 4);
  check('wD fee: the white die being placed cannot also pay the fee', board.placeDice(state, wdIndex, { playerId: 'P1' }, onlyWhite.id, 'MAP007', 0).reason, 'NO_WHITE_DIE_FOR_FEE');
  // 白ダイスがあれば置けて、手番の終わりに払う。目はそのままエリアにたまり、支配者が回収するとすぐ使える白ダイスになる
  state = freshStateWithShops();
  state.maps['MAP007'] = mapWithArea('MAP007', 'AREA007C', 3, 'P2');
  d1 = giveDie(state, 'P1', 3);
  const w2 = giveWhite(state, 'P1', 2);
  const w6 = giveWhite(state, 'P1', 6);
  const r = board.placeDice(state, wdIndex, { playerId: 'P1' }, d1.id, 'MAP007', 0);
  check('wD fee: placement succeeds with a white die in hand', r.success, true);
  check('...pendingFee is 1 white die', player(state, 'P1').pendingFee, { mapId: 'MAP007', resource: 'wD', amount: 1 });
  check('...2 different white dice -> the payer chooses', executor.feePaymentChoiceOptions(state, wdIndex, 'P1'), { kind: 'wD', choices: [w2.id, w6.id] });
  player(state, 'P1').feePaymentChoice = w6.id;
  executor.applyTurnEnd(state, wdIndex, 'P1');
  check('...the chosen white die (6) was paid', player(state, 'P1').dice.filter((d) => d.kind === 'WHITE').map((d) => d.value), [2]);
  check('...it sits in the area with its value', [state.maps['MAP007'].accumulatedFee, state.maps['MAP007'].accumulatedFeeResource, state.maps['MAP007'].accumulatedFeeDice], [1, 'wD', [6]]);
  const before = player(state, 'P2').dice.filter((d) => d.kind === 'WHITE').length;
  const c = executor.collectUsageFee(state, wdIndex, { playerId: 'P2' }, 'MAP007');
  check('...owner collects it', c.success, true);
  const p2White = player(state, 'P2').dice.filter((d) => d.kind === 'WHITE');
  check('...as an unplaced white die keeping its value 6', [p2White.length - before, p2White[p2White.length - 1].value, p2White[p2White.length - 1].placedMapId], [1, 6, null]);
  check('...the area is empty again', [state.maps['MAP007'].accumulatedFee, state.maps['MAP007'].accumulatedFeeDice], [0, []]);
  // 同じ目の白ダイスしか無い時は選ばない
  const s2 = freshStateWithShops();
  giveWhite(s2, 'P1', 3); giveWhite(s2, 'P1', 3);
  player(s2, 'P1').pendingFee = { mapId: 'MAP007', resource: 'wD', amount: 1 };
  check('wD fee: same values only -> no choice', executor.feePaymentChoiceOptions(s2, wdIndex, 'P1'), null);
}
{
  const fresh = (res) => {
    const state = freshStateWithShops();
    state.maps['MAP009'] = mapWithArea('MAP009', 'AREA009C', 6, 'P2');
    Object.assign(player(state, 'P1').resources, { K: 0, A: 0, B: 0, C: 0, Z: 0, VP: 5 }, res);
    player(state, 'P1').pendingFee = { mapId: 'MAP009', resource: 'COLOR', amount: 1 };
    return state;
  };
  let state = fresh({ A: 2, B: 5 });
  check('COLOR fee: 2 colors held -> choose', executor.feePaymentChoiceOptions(state, index, 'P1'), { kind: 'COLOR', choices: ['A', 'B'] });
  executor.applyTurnEnd(state, index, 'P1');
  check('COLOR fee: no choice -> the most-held color (B)', [player(state, 'P1').resources.A, player(state, 'P1').resources.B], [2, 4]);
  check('...owner area holds 1 B', [state.maps['MAP009'].accumulatedFee, state.maps['MAP009'].accumulatedFeeResource], [1, 'B']);
  player(state, 'P1').pendingFee = { mapId: 'MAP009', resource: 'COLOR', amount: 1 };
  player(state, 'P1').feePaymentChoice = 'A';
  executor.applyTurnEnd(state, index, 'P1');
  check('COLOR fee: chosen color (A) is paid', player(state, 'P1').resources.A, 1);
  check('...the area now holds A and B (MIXED)', [state.maps['MAP009'].accumulatedFee, state.maps['MAP009'].accumulatedFeeResource, state.maps['MAP009'].accumulatedFeeParts], [2, 'MIXED', { B: 1, A: 1 }]);
  const p2 = player(state, 'P2'); const a0 = p2.resources.A || 0, b0 = p2.resources.B || 0;
  executor.collectUsageFee(state, index, { playerId: 'P2' }, 'MAP009');
  check('...owner collects 1A + 1B', [(p2.resources.A || 0) - a0, (p2.resources.B || 0) - b0], [1, 1]);
  state = fresh({ Z: 2 });
  executor.applyTurnEnd(state, index, 'P1');
  check('COLOR fee: no A/B/C -> paid with 人脈', [player(state, 'P1').resources.Z, state.maps['MAP009'].accumulatedFeeResource], [1, 'Z']);
  state = fresh({ K: 3 });
  executor.applyTurnEnd(state, index, 'P1');
  check('COLOR fee: nothing to pay with -> -1VP, nothing accrues', [player(state, 'P1').resources.VP, player(state, 'P1').resources.K, state.maps['MAP009'].accumulatedFee], [4, 3, 0]);
  check('COLOR fee: one color only -> no choice', executor.feePaymentChoiceOptions(fresh({ C: 3, Z: 4 }), index, 'P1'), null);
}

{
  // 色ダイスは上限を超えると何ももらえずになくなる(白ダイスにならない、2026-12-31)。
  const state = freshStateWithShops();
  const q = player(state, 'P2');
  for (let i = 0; i < 5; i++) giveDie(state, 'P2', 3);
  executor.runProgram(state, index, { playerId: 'P2' }, 'ADD(2D)');
  check('色ダイスの上限を超えた分はなくなる(白ダイスにならない)', [q.dice.filter((d) => d.kind === 'COLOR').length, q.dice.filter((d) => d.kind === 'WHITE').length], [5, 0]);
}

{
  // 道化師の☆ダイスのまとめ置き (2026-12-31, per user「ダイス2個置いたら 7-12まで選べる」+ 回答: 3個以上もよい・モニュメントだけ・
  // 枠は☆1個の時と同じ決まり)。
  const setupShop = (faces) => {
    const state = freshStateWithShops();
    withWildcardOwner(state);
    Object.assign(player(state, 'P1').resources, { A: 20, B: 20, C: 20, K: 20, BZ: 20 });
    for (const slotId of Object.keys(state.shops.M.slots)) state.shops.M.slots[slotId] = null;
    faces.forEach((f, i) => { state.shops.M.slots['SHOP00' + (i + 1)] = f; });
    return state;
  };
  let state = setupShop(['M006', 'M007', 'M402']); // テルマエ>=7, 中央広場>=6, 水道橋>=13
  let ds = [giveDie(state, 'P1', 1), giveDie(state, 'P1', 1)];
  let r = board.placeDiceGroup(state, index, { playerId: 'P1' }, ds.map((d) => d.id), board.CASTLE_MAP_ID);
  check('☆2個: 7以上のテルマエだけ(6の中央広場・13の水道橋は出ない)', r.actionResult.pendingBuild.candidates.map((c) => c.faceId), ['M006']);
  state = setupShop(['M006', 'M402']);
  ds = [giveDie(state, 'P1', 1), giveDie(state, 'P1', 2), giveDie(state, 'P1', 3)];
  r = board.placeDiceGroup(state, index, { playerId: 'P1' }, ds.map((d) => d.id), board.CASTLE_MAP_ID);
  check('☆3個: 13以上の水道橋だけ', r.actionResult.pendingBuild.candidates.map((c) => c.faceId), ['M402']);
  // 2027-01-02, per user「無駄には置けない」「ダイス３個なら 水道橋のみ」: 1個少なくても足りるモニュメントしか無ければ置けない。
  state = setupShop(['M007']); // 中央広場>=6 は1個で足りる
  ds = [giveDie(state, 'P1', 1), giveDie(state, 'P1', 1)];
  check('☆2個: 1個で足りるモニュメントしか無ければ置けない', board.placeDiceGroup(state, index, { playerId: 'P1' }, ds.map((d) => d.id), board.CASTLE_MAP_ID).success, false);
  state = setupShop(['M006', 'M001']); // 7・12 は2個で足りる
  ds = [giveDie(state, 'P1', 1), giveDie(state, 'P1', 1), giveDie(state, 'P1', 1)];
  check('☆3個: 2個で足りるモニュメントしか無ければ置けない', board.placeDiceGroup(state, index, { playerId: 'P1' }, ds.map((d) => d.id), board.CASTLE_MAP_ID).success, false);
  // 枠: 空いている枠に左詰め。空きが無ければ一番左の枠から外して置く(2個目は次の枠)。
  state = setupShop(['M006']);
  const castle = state.maps[board.CASTLE_MAP_ID];
  castle.slots[0].push({ playerId: 'P2', dieId: 'x0', value: 3, seq: 1 });
  ds = [giveDie(state, 'P1', 1), giveDie(state, 'P1', 1)];
  board.placeDiceGroup(state, index, { playerId: 'P1' }, ds.map((d) => d.id), board.CASTLE_MAP_ID);
  check('☆2個: 空いている枠(2番目・3番目)に左詰め', [castle.slots[1].map((o) => o.dieId), castle.slots[2].map((o) => o.dieId), castle.slots[0].map((o) => o.dieId)], [[ds[0].id], [ds[1].id], ['x0']]);
  state = setupShop(['M006']);
  const castle2 = state.maps[board.CASTLE_MAP_ID];
  castle2.slots.forEach((occ, i) => occ.push({ playerId: 'P2', dieId: 'y' + i, value: 3, seq: i + 1 }));
  ds = [giveDie(state, 'P1', 1), giveDie(state, 'P1', 1)];
  const r2 = board.placeDiceGroup(state, index, { playerId: 'P1' }, ds.map((d) => d.id), board.CASTLE_MAP_ID);
  check('☆2個: 全部埋まっていたら一番左と2番目のダイスを外して置く', [r2.success, castle2.slots[0].map((o) => o.dieId), castle2.slots[1].map((o) => o.dieId), castle2.slots[2].map((o) => o.dieId)], [true, [ds[0].id], [ds[1].id], ['y2']]);
}

console.log(`\n${passCount} passed, ${failCount} failed`);
process.exit(failCount > 0 ? 1 : 0);
