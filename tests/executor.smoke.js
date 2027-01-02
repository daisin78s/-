/**
 * Smoke test: exercises Executor against real card data from data/game.json.
 * Not a full test suite (no framework, no assertions library) -- just prints
 * expected-vs-actual for a human to eyeball while the engine is still taking
 * shape. Run: node tests/executor.smoke.js
 */

'use strict';

const { COURTIER_TEST_ID, withCourtierTestRow } = require('./courtier-test-row'); // 宮廷人はテストの中だけ(courtier-test-row.js参照)

const path = require('path');
const { loadGameData, buildDataIndex, getCardRow } = require('../src/data-loader');
const { createEmptyGameState, createPlayer, createMapState, createCardInstance, createDie, splitCardId, INITIAL_COLOR_DICE } = require('../src/game-state');
const executor = require('../src/executor');

const { withOldGeometryTestRow } = require('./geometry-test-row'); // 昔の幾何学(目+2)はテストだけの行B903Aで
const index = buildDataIndex(withOldGeometryTestRow(withCourtierTestRow(loadGameData(path.join(__dirname, '..', 'data', 'game.json')))));

// CON005B used to carry TURNEND=RESOURCE_TOTAL_LIMIT((A,B,C),7) before the 2026-08-13 CON rewrite (all
// new sin-themed names/abilities); no real card in the current dataset has RESOURCE_TOTAL_LIMIT at all
// anymore, so this patches a synthetic copy of it back onto CON005B's row (every other field left
// as-is) purely so the tests below can keep exercising that still-real, still-used generic engine
// mechanism (canEndTurn's TOTAL_LIMIT gate) against an actual ownable card id.
index.byId.set('CON005B', { sheet: 'CON', row: { ...index.byId.get('CON005B').row, TURNEND: 'RESOURCE_TOTAL_LIMIT((A,B,C),7)' } });
// JOB005's own TAP used to be ON(GET(K),CHANGE(K,A)) -- a reactive ability offered via executor.emit's
// availableReactions/resolveTapReaction -- until the 2026-10-10 data edit moved it to PASSIVE (auto-fires
// unconditionally, no choice/tap at all; confirmed generic via executor.emit, no code change needed). No
// card in the current dataset has an ON(...) reaction in its TAP field any more, but that generic
// TAP-reaction mechanism is still real, still-used engine behavior, so this patches the old text back
// onto JOB005's row (every other field left as-is) purely so test block 4 below can keep exercising it
// against an actual ownable card id.
index.byId.set('JOB005', { sheet: 'JOB', row: { ...index.byId.get('JOB005').row, TAP: 'ON(GET(K),CHANGE(K,A))', TURNEND: 'UNTAP()', PASSIVE: '' } });

let passCount = 0;
let failCount = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`, ok ? '' : `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  if (ok) passCount++; else failCount++;
}

function freshState() {
  const state = createEmptyGameState('smoke-seed');
  state.players.push(createPlayer('P1', 'Alice'));
  return state;
}

/** Gives a card to a player as an owned, untapped instance at its base (tier-A-ish) face. */
function giveCard(state, faceCardId, ownerId) {
  const inst = createCardInstance(faceCardId);
  inst.ownerId = ownerId;
  state.cards[inst.physicalId] = inst;
  getPlayerRef(state, ownerId).ownedCardPhysicalIds.push(inst.physicalId);
  return inst.physicalId;
}
function getPlayerRef(state, id) { return state.players.find((p) => p.id === id); }
// runProgram() rolls back by replacing state's nested objects (players/dice/etc.) wholesale from a
// clone when a command fails -- any previously-cached reference (e.g. a `die` variable grabbed
// before the call) goes stale. Always re-fetch by id after a runProgram() call, as this does.
function getDieRef(state, playerId, dieId) { return getPlayerRef(state, playerId).dice.find((d) => d.id === dieId); }

// ---------------------------------------------------------------------------
// 1. 暴食: ONCE=ADD(8K), TURNEND=RESOURCE_LIMIT(K,7) (ONCE bumped from 7K to 8K, 2026-09-26, per user
// edit -- so the initial grant now immediately overshoots the cap by 1). Lived at CON006A until
// 2026-09-26, when it swapped faces with 裏切 again and moved to CON006B (see src/scoring.js's own doc).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const physicalId = giveCard(state, 'CON006B', 'P1');
  const row = getCardRow(index, 'CON006B');
  const context = { playerId: 'P1', sourcePhysicalId: physicalId };

  executor.runProgram(state, index, context, row.ONCE);
  check('暴食 (CON006B) ONCE grants 8K', getPlayerRef(state, 'P1').resources.K, 8);

  getPlayerRef(state, 'P1').resources.K = 10; // simulate accumulating over the limit
  executor.applyTurnEnd(state, index, 'P1');
  check('暴食 (CON006B) TURNEND decreases K by 1 when over the cap (10 -> 9, not clamped straight to 7)', getPlayerRef(state, 'P1').resources.K, 9);
}

// ---------------------------------------------------------------------------
// 1b. Usage fee is paid BEFORE RESOURCE_LIMIT's auto-discard (2026-08-11, per user report on 暴食
//     (physically CON006A at the time, now CON006B -- see block 1's own doc):
//     "現在　上限7K→使用料を払う　になっています　使用料を払う→上限7K　に直してください" -- it used to
//     be the other way round, which wasted K to the discard that should have gone toward the fee
//     instead). 10K, 暴食's cap-7, and a 2K pending fee: paying first (10-2=8K) then decreasing by 1
//     for being over the cap (8-1=7K) ends higher than paying only what's left after an up-front discard
//     would have.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  giveCard(state, 'CON006B', 'P1');
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 10;
  player.pendingFee = { mapId: 'MAP001', amount: 2 };
  executor.applyTurnEnd(state, index, 'P1');
  check('Usage fee paid first (10-2=8), THEN decreased by 1 for being over the cap (8-1=7)', getPlayerRef(state, 'P1').resources.K, 7);
  check('...and the fee itself was actually collected (pendingFee cleared)', getPlayerRef(state, 'P1').pendingFee, null);
  check('...landing on the map as accumulatedFee', state.maps['MAP001'].accumulatedFee, 2);
}

// ---------------------------------------------------------------------------
// player.lockedK removed (2026-09-14, per user report: "使用料がターン終了時にある時 TAPアクションができ
// ないときがあります 今のルールなら阻む理由がないのでブロックしているものを外してください"). This used to
// reserve K against an AREA009 usage fee (see board.js's chargeUsageFeeIfOwed's own doc for the deadlock
// it originally prevented, now handled generically by the USAGE_FEE VP-escape below instead) -- tryPay/
// resolvePayment must fully spend K regardless of any pending fee, even if a stale lockedK value somehow
// still sits on the player object (e.g. from an old save/replay predating this removal).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 7;
  player.pendingFee = { mapId: 'MAP001', amount: 7 }; // fully consumes K if paid -- would need every last unit
  player.lockedK = 7; // stale field, as if set by pre-removal code -- must have no effect any more
  const result = executor.runCommand(state, index, { playerId: 'P1' }, { type: 'CHANGE', pay: [{ resource: 'K', count: { kind: 'literal', value: 7 } }], gain: [{ resource: 'A', count: { kind: 'literal', value: 7 } }], times: { kind: 'literal', value: 1 } });
  check('A K payment fully succeeds even with a pending fee (and a stale lockedK) that would have reserved all of it', result.success, true);
  check('...every last K was actually spent', getPlayerRef(state, 'P1').resources.K, 0);
  check('...gained the full 7A', getPlayerRef(state, 'P1').resources.A, 7);
}

// ---------------------------------------------------------------------------
// 1c. USAGE_FEE VP-escape (2026-08-27, per user request: "すべての資源がなく支払いができないときは 足りな
//     い1Kにつき-1VPされて支払いにあてる ただし1Aでも資源があるときはできない"): a player with literally
//     none of K/A/B/C/Z can still end their turn despite an unpayable fee -- the shortfall comes out of
//     VP instead, 1 VP per missing 1K, and the map owner still gets the fee's full amount.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  const player = getPlayerRef(state, 'P1');
  player.resources.VP = 5;
  player.pendingFee = { mapId: 'MAP001', amount: 2 };
  check('canEndTurn is OK despite the unpayable fee, since every convertible resource is genuinely 0', executor.canEndTurn(state, index, 'P1').ok, true);
  executor.applyTurnEnd(state, index, 'P1');
  check('...K stays at 0 (nothing to pay from)', getPlayerRef(state, 'P1').resources.K || 0, 0);
  check('...VP dropped by the full 2K shortfall (5-2=3)', getPlayerRef(state, 'P1').resources.VP, 3);
  check('...the map owner still gets the fee\'s full amount', state.maps['MAP001'].accumulatedFee, 2);
  check('...pendingFee cleared', getPlayerRef(state, 'P1').pendingFee, null);
}
{
  // Control: even a single unit of ANY convertible resource (here just 1A, nowhere near enough to cover
  // a 2K fee on its own) keeps the normal block in place -- the VP-escape is only for genuinely zero.
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  const player = getPlayerRef(state, 'P1');
  player.resources.A = 1;
  player.pendingFee = { mapId: 'MAP001', amount: 2 };
  const result = executor.canEndTurn(state, index, 'P1');
  check('canEndTurn still blocks when the player holds even 1A (not genuinely resourceless)', result.ok, false);
  check('...citing the USAGE_FEE violation', result.violations, [{ type: 'USAGE_FEE', mapId: 'MAP001', amount: 2 }]);
}
{
  // Regression (2026-08-31, per user bug report): K itself must NOT count as a "still convertible"
  // resource in the USAGE_FEE gate -- a player who converted every last A/B/C/Z into K and is STILL short
  // (here: 1K leftover from a lone converted A, fee needs 3K) has nothing left to convert; the old
  // K-inclusive check kept finding that same leftover K "convertible" and blocked forever, a genuine
  // softlock with no way to ever raise K further this turn. Only A/B/C/Z are checked now -- K short of the
  // fee, with A/B/C/Z all genuinely 0, lets the VP-escape apply exactly like the fully-resourceless case.
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 1;
  player.resources.VP = 5;
  player.pendingFee = { mapId: 'MAP001', amount: 3 };
  check('canEndTurn is OK: A/B/C/Z are all 0, even though leftover K (1) is still short of the fee (3)', executor.canEndTurn(state, index, 'P1').ok, true);
  executor.applyTurnEnd(state, index, 'P1');
  check('...the leftover 1K is spent toward the fee first', getPlayerRef(state, 'P1').resources.K, 0);
  check('...VP drops by the remaining 2K shortfall (5-2=3)', getPlayerRef(state, 'P1').resources.VP, 3);
}
{
  // Control: a fully-payable fee is completely unaffected by any of this (paid from K as always, no VP
  // touched).
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 5;
  player.resources.VP = 5;
  player.pendingFee = { mapId: 'MAP001', amount: 2 };
  executor.applyTurnEnd(state, index, 'P1');
  check('A fully-payable fee is unaffected: K pays it in full (5-2=3)', getPlayerRef(state, 'P1').resources.K, 3);
  check('...VP untouched', getPlayerRef(state, 'P1').resources.VP, 5);
}

// ---------------------------------------------------------------------------
// 2. CON005A: PASSIVE=REPLACE_ADD(D,wD) was removed (2026-11-02, per user「この能力　外して」) -- ADD(D) stays a color die
// ---------------------------------------------------------------------------
{
  const state = freshState();
  giveCard(state, 'CON005A', 'P1');
  const context = { playerId: 'P1' };
  executor.runCommand(state, index, context, { type: 'ADD', items: [{ resource: 'D', count: { kind: 'literal', value: 1 } }] });
  const player = getPlayerRef(state, 'P1');
  check(
    'CON005A no longer turns ADD(D) into a white die',
    { color: player.dice.filter((d) => d.kind === 'COLOR').length, white: player.dice.filter((d) => d.kind === 'WHITE').length },
    { color: 1, white: 0 }
  );
}
// 2a. (old 憤怒 WHITE_DICE_CAP(0) test removed 2026-11-02 -- CON redesign.)

// 3. CON003A 虚栄 (2026-11-02, per user INST「ゲーム終了時モニュメントが5つ必要(2027-01-02に4→5) 足りない１つにつき-1VP」):
// PASSIVE=VP_PENALTY_IF_BELOW(CARD_COUNT(M),5).
{
  const state = freshState();
  giveCard(state, 'CON003A', 'P1');
  check('虚栄: no monuments -> -5VP', executor.collectVpModifiers(state, index, 'P1'), -5);
  giveCard(state, 'M002', 'P1');
  giveCard(state, 'M401', 'P1'); // 強化モニュメント counts too
  check('虚栄: 2 monuments (incl. a 強化モニュメント) -> -3VP', executor.collectVpModifiers(state, index, 'P1'), -3);
}

// ---------------------------------------------------------------------------
// 3a. CON002A: PASSIVE=VP_PENALTY_PER(LEVEL_COUNT(1)) (2026-08-15, per user spec: "LV1のカード１枚に
// つき-1VP", correcting the card's original flat IF(LEVEL_COUNT(1)>=1,VP_MODIFIER(-2)) "any LV1 card at
// all -> flat -2" shape into a genuine per-card scale instead -- 0 LV1 cards -> 0VP, not still -2).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  giveCard(state, 'CON002A', 'P1');
  check('CON002A: no LV1 cards at all -> 0VP (not a flat -2)', executor.collectVpModifiers(state, index, 'P1'), 0);

  giveCard(state, 'A001A', 'P1'); // LEVEL=1
  check('CON002A: 1 LV1 card -> -1VP', executor.collectVpModifiers(state, index, 'P1'), -1);

  giveCard(state, 'A002A', 'P1');
  giveCard(state, 'A003A', 'P1'); // 3 LV1 cards total now
  check('CON002A: 3 LV1 cards -> -3VP (scales per card, not a flat threshold)', executor.collectVpModifiers(state, index, 'P1'), -3);
}

// 3b. M405/巨大石像 tests removed 2026-11-02 (card deleted).

// ---------------------------------------------------------------------------
// 3c. 晩餐会(物理id M401->M403、2026-10-13の宝物庫追加に伴うモニュメント再編で移動)自身の
// VP_MODIFIER_FINAL(PER(K,1),8) (2026-09-01, per user spec: "ゲーム終了時持って
// いる1Kにつき1VP(MAX8VP)") -- collectFinalOnlyVpModifiers, a SEPARATE aggregator from
// collectVpModifiers precisely because this one must return 0 for every state until state.phase is
// actually 'GAME_END' (see its own doc in executor.js for why: collectVpModifiers is read live by the
// AI's 1-ply evaluator on every intermediate state it considers, which would otherwise reward hoarding
// toward a bonus that hasn't actually happened yet).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  giveCard(state, 'M403', 'P1');
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 7;
  state.phase = 'ROUND';
  check('Mid-game (phase=ROUND): contributes 0 regardless of K held -- no hoarding incentive', executor.collectFinalOnlyVpModifiers(state, index, 'P1'), 0);

  state.phase = 'GAME_END';
  check('At the real GAME_END: 7K -> 7VP', executor.collectFinalOnlyVpModifiers(state, index, 'P1'), 7);

  player.resources.K = 30;
  check('Capped at 晩餐会 MAX (PASSIVE cap, read from data) even though PER(K,1) alone would give 30', executor.collectFinalOnlyVpModifiers(state, index, 'P1'), Number(/,(\d+)\)$/.exec(require('../src/data-loader').getCardRow(index, 'M403').PASSIVE)[1]));

  player.resources.K = 0;
  check('0K -> 0VP', executor.collectFinalOnlyVpModifiers(state, index, 'P1'), 0);
}

// ---------------------------------------------------------------------------
// 4. JOB005 (patched back onto its row above, see that comment): TAP=ON(GET(K),CHANGE(K,A)),
//    TURNEND=UNTAP() (2026-08-25 data edit: was CHANGE(K,Z))
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const physicalId = giveCard(state, 'JOB005', 'P1');
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 5;

  const { availableReactions } = executor.emit(state, index, 'P1', 'GET', 'K', { playerId: 'P1' });
  check('JOB005 offers a reaction on GET(K) while untapped', availableReactions.length, 1);

  const result = executor.resolveTapReaction(state, index, { playerId: 'P1' }, physicalId, availableReactions[0].effect);
  check('Tapping JOB005 runs CHANGE(K,A): pays 1K', player.resources.K, 4);
  check('Tapping JOB005 runs CHANGE(K,A): gains 1A', player.resources.A, 1);
  check('Tapping JOB005 taps the card', state.cards[physicalId].tapped, true);

  const secondTry = executor.emit(state, index, 'P1', 'GET', 'K', { playerId: 'P1' });
  check('JOB005 no longer offers a reaction once tapped', secondTry.availableReactions.length, 0);

  executor.applyTurnEnd(state, index, 'P1');
  check('JOB005 TURNEND=UNTAP() untaps it again', state.cards[physicalId].tapped, false);
}

// ---------------------------------------------------------------------------
// 5. (removed 2026-08-04) JOB008 used to be PASSIVE=MODIFY_CONVERT_VALUE(ANY,ANY,+1); the user
// replaced JOB008's own content with an unrelated EMBLEM-based VP effect ("以前のJOB008は問題がある
// ことがわかりました 以前のJOB008は抹消します"), so this card no longer exercises
// MODIFY_CONVERT_VALUE at all. No other real card currently has a MODIFY_CONVERT_VALUE PASSIVE --
// the engine mechanism itself (executor.js's runChange reading getPassiveRules(...,
// 'MODIFY_CONVERT_VALUE')) is unchanged and still fully data-driven, it's just untested against real
// data until some future card actually uses it again. Left undeleted rather than replaced with a
// synthetic non-real-card row, per this project's own convention of testing against real data only.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 5a. (removed 2026-08-17) JOB008 used to be a live PASSIVE=IF(TOTAL_EMBLEM_COUNT>=n,VP_MODIFIER(1))
// chain (n=3,6,...,30), recomputed fresh every time collectVpModifiers was called. Replaced per user
// request ("エンブレムが3個増えるごとにターン終了時1VPとZを得る") with a real per-TURNEND grant (1VP+1Z
// per newly-completed 3-emblem group, catch-up-safe via player.bardEmblemUnitsGranted) -- see
// turn-flow.grantBardBonusIfEarned and its own regression tests in tests/turn-flow.smoke.js. No longer
// exercises collectVpModifiers/VP_MODIFIER at all.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 6. MAP.CURRENT_AREA assignment (A004A.ONCE = 'MAP001.CURRENT_AREA=AREA001B'; 2026-08-24 SHOP201-203
//    rework renumbered the A-deck -- this used to be A005A)
// ---------------------------------------------------------------------------
{
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001A');
  // Simulates a die that was placed under AREA001A before the flip (2026-08-04, per user bug report:
  // "建築したりアップグレードしたときにおかれているダイスがそのままでSLOTが空きません") -- map.slots
  // used to be left completely untouched by a CURRENT_AREA flip, so a stale occupant like this stuck
  // around forever, blocking/misrepresenting a slot position that now belongs to a different area.
  state.maps['MAP001'].slots = [[{ playerId: 'P1', dieId: 'stale-die', value: 1, seq: 1, countsForTurnOrder: true }], [], []];
  const row = getCardRow(index, 'A004A');
  executor.runProgram(state, index, { playerId: 'P1' }, row.ONCE);
  check('A004A.ONCE flips MAP001 to AREA001B', state.maps['MAP001'].currentAreaId, 'AREA001B');
  check('A004A.ONCE makes P1 the fee owner of MAP001', state.maps['MAP001'].feeOwnerId, 'P1');
  check('A004A.ONCE resets MAP001.slots to fresh empty slots matching AREA001B (3 active SLOT columns: 1/ANY/EX, 2026-12-14)', state.maps['MAP001'].slots, [[], [], []]);
}

// ---------------------------------------------------------------------------
// 7. RESOURCE_TOTAL_LIMIT gates TURNEND rather than auto-discarding (CON005B)
// ---------------------------------------------------------------------------
{
  const state = freshState();
  giveCard(state, 'CON005B', 'P1');
  const player = getPlayerRef(state, 'P1');
  player.resources.A = 3;
  player.resources.B = 3;
  player.resources.C = 3; // total 9 > limit 7
  const gate = executor.canEndTurn(state, index, 'P1');
  check('CON005B: RESOURCE_TOTAL_LIMIT(7) blocks TURNEND at total 9', gate.ok, false);
  player.resources.C = 1; // total 7, at the limit
  check('CON005B: RESOURCE_TOTAL_LIMIT(7) allows TURNEND at total 7', executor.canEndTurn(state, index, 'P1').ok, true);
}

// ---------------------------------------------------------------------------
// 8. Free actions: A/B/C/Z->K have no usage limit at all (confirmed 2026-08-02: "回数制限ありません")
//    -- repeatable any number of times, limited only by having the resource. (wD->2K, a 5th free action
//    here at the time, was abolished 2026-08-07 per user request -- see game-state.js's FREE_ACTION_IDS.)
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.A = 2;
  player.resources.B = 1;

  const first = executor.tryFreeAction(state, index, 'P1', 'A_K');
  check('A->K free action succeeds', first, { success: true });
  check('A->K pays 1A, gains 1K', { A: player.resources.A, K: player.resources.K }, { A: 1, K: 1 });

  const second = executor.tryFreeAction(state, index, 'P1', 'A_K');
  check('A->K free action can be used again immediately (no usage limit)', second, { success: true });
  check('A->K pays the remaining 1A, gains a 2nd K', { A: player.resources.A, K: player.resources.K }, { A: 0, K: 2 });

  const third = executor.tryFreeAction(state, index, 'P1', 'A_K');
  check('A->K refuses once out of A (INSUFFICIENT_RESOURCES, not a tap gate)', third, { success: false, reason: 'INSUFFICIENT_RESOURCES' });

  const bAction = executor.tryFreeAction(state, index, 'P1', 'B_K');
  check('B->K works independently of A->K', bAction, { success: true });

  // wD_K (wD->2K) was abolished 2026-08-07, per user request -- no longer a recognized free action at all.
  let wdKThrew = false;
  try { executor.tryFreeAction(state, index, 'P1', 'wD_K'); } catch (e) { wdKThrew = true; }
  check('wD_K is no longer a recognized free action (throws, not INSUFFICIENT_RESOURCES)', wdKThrew, true);
  check('...FREE_ACTION_IDS no longer lists it', require('../src/game-state').FREE_ACTION_IDS.includes('wD_K'), false);
}

// ---------------------------------------------------------------------------
// 9. Usage fee collection: only the fee owner can collect, no per-round limit (2026-08-06, per user
// feedback: "使用料回収は未回収の使用料がある限り何回でも使えるようにかえてください" -- reverses the
// previous once-per-round-shared-tap rule; collectible again as soon as accumulatedFee is next >0,
// whether that's the same map re-accruing or a different tiered-up map this same player owns).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001B');
  state.maps['MAP001'].feeOwnerId = 'P1';
  state.maps['MAP001'].accumulatedFee = 3;
  getPlayerRef(state, 'P1');
  state.players.push(require('../src/game-state').createPlayer('P2', 'Bob'));

  const wrongOwner = executor.collectUsageFee(state, index, { playerId: 'P2' }, 'MAP001');
  check('P2 (not the fee owner) cannot collect', wrongOwner.success, false);

  const collected = executor.collectUsageFee(state, index, { playerId: 'P1' }, 'MAP001');
  check('P1 (the fee owner) collects the accumulated 3K', collected, { success: true, amount: 3, resource: 'K' });
  check('Fee is cleared from the map after collection', state.maps['MAP001'].accumulatedFee, 0);
  check('P1 gained the 3K', getPlayerRef(state, 'P1').resources.K, 3);

  const nothingLeft = executor.collectUsageFee(state, index, { playerId: 'P1' }, 'MAP001');
  check('Collecting again with nothing accrued since fails (NO_FEE_TO_COLLECT, not a round-scoped tap)', nothingLeft, { success: false, reason: 'NO_FEE_TO_COLLECT' });

  state.maps['MAP001'].accumulatedFee = 2; // more fee accrues later the same round
  const collectedAgain = executor.collectUsageFee(state, index, { playerId: 'P1' }, 'MAP001');
  check('...but collects again once more fee has accrued, same round, no tap blocking it', collectedAgain, { success: true, amount: 2, resource: 'K' });
  check('P1 now has 5K total (3 + 2)', getPlayerRef(state, 'P1').resources.K, 5);
}

// ---------------------------------------------------------------------------
// 10. Auto/manual mode: free actions default true; card TAP abilities default
//     from the data sheet's AUTO column, until the player overrides them.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  check('Free actions default to manual (false)', executor.isFreeActionAutoMode(state, 'P1', 'A_K'), false);
  executor.setFreeActionAutoMode(state, 'P1', 'A_K', true);
  check('Free action auto mode can be switched to auto', executor.isFreeActionAutoMode(state, 'P1', 'A_K'), true);

  const jobPhysicalId = giveCard(state, 'JOB005', 'P1'); // AUTO="A" in game.xlsx
  check('JOB005 defaults to auto per its AUTO column', executor.isCardAutoMode(state, index, 'P1', jobPhysicalId), true);

  const cPhysicalId = giveCard(state, 'C001A', 'P1'); // AUTO="M" in game.xlsx
  check('C001A defaults to manual per its AUTO column', executor.isCardAutoMode(state, index, 'P1', cPhysicalId), false);

  executor.setCardAutoMode(state, 'P1', cPhysicalId, true);
  check('Player can override a card away from its default', executor.isCardAutoMode(state, index, 'P1', cPhysicalId), true);
}

// ---------------------------------------------------------------------------
// 11. ADD/CHANGE now auto-emit GET and auto-resolve AUTO-mode TAP reactions
//     (previously emit() had to be called by hand); MANUAL-mode reactions
//     queue a pendingChoice instead of firing.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const jobPhysicalId = giveCard(state, 'JOB005', 'P1'); // TAP=ON(GET(K),CHANGE(K,A)), AUTO="A"
  const player = getPlayerRef(state, 'P1');

  // AREA001A.ACTION = ADD(3K) -- simulate resolving that AREA action directly via runCommand.
  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'ADD', items: [{ resource: 'K', count: { kind: 'literal', value: 3 } }] });
  check('Auto-mode JOB005 reacts to the ADD(3K)-triggered GET(K) without being told to', player.resources.A, 1);
  check('...paying 1K for it (3 gained - 1 paid = 2)', player.resources.K, 2);
  check('...and taps itself in the process', state.cards[jobPhysicalId].tapped, true);
  check('No leftover pendingChoice was created for an auto-resolved reaction', state.pendingChoices.length, 0);
}
{
  const state = freshState();
  const jobPhysicalId = giveCard(state, 'JOB005', 'P1');
  executor.setCardAutoMode(state, 'P1', jobPhysicalId, false); // force manual for this test
  const player = getPlayerRef(state, 'P1');

  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'ADD', items: [{ resource: 'K', count: { kind: 'literal', value: 3 } }] });
  check('Manual-mode JOB005 does NOT auto-fire', player.resources.A, 0);
  check('...and instead queues a TAP_REACTION_AVAILABLE pendingChoice', state.pendingChoices.length, 1);
  check('...for the right card/event', {
    kind: state.pendingChoices[0].kind,
    physicalId: state.pendingChoices[0].context.physicalId,
    eventName: state.pendingChoices[0].context.eventName,
  }, { kind: 'TAP_REACTION_AVAILABLE', physicalId: jobPhysicalId, eventName: 'GET' });
}

console.log(`\n${passCount} passed, ${failCount} failed`);
// ---------------------------------------------------------------------------
// 12. Dice-value DSLs: SET_DICE_ANY, SET_DIE_VALUE, CHANGE_DIE_VALUE (no
//     wraparound, 2026-08-24), reverting an unplaced die's value at that
//     player's own TURNEND (2026-08-24), and GRANT_PLACE_ANYWHERE picking up
//     THIS_DICE via context.lastTargetedDieId across statements in the same
//     field.
// ---------------------------------------------------------------------------
{
  // Tests the bare SET_DICE_ANY() command in isolation, via a literal DSL string rather than reading
  // JOB003's own real row.TAP -- that field has since grown a trailing UNTAP() (2026-08-18, see board.
  // useBareTapAbility's own doc on self-untapping TAP fields), which needs context.sourcePhysicalId (only
  // supplied by the real board.useBareTapAbility path, exercised separately in board.smoke.js) and would
  // throw if run bare like this. Decoupling from JOB003's exact current text also means this unit test
  // can't break again the next time that field's shape changes for an unrelated reason.
  const state = freshState();
  giveCard(state, 'JOB003', 'P1');
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 4;
  player.dice.push(die);

  const missingChoice = executor.runProgram(state, index, { playerId: 'P1' }, 'SET_DICE_ANY()');
  check('SET_DICE_ANY() without a choice fails with CHOICE_REQUIRED', missingChoice.reason, 'CHOICE_REQUIRED');

  const withChoice = executor.runProgram(state, index, { playerId: 'P1', chosenDieId: 'd1', chosenValue: 6 }, 'SET_DICE_ANY()');
  check('SET_DICE_ANY() with a choice succeeds', withChoice.success, true);
  check('...and sets the die to the chosen value', getDieRef(state, 'P1', 'd1').value, 6);
}
{
  const state = freshState();
  giveCard(state, 'B001B', 'P1'); // TAP=SET_DIE_VALUE(SELF1);GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN)
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 3;
  player.dice.push(die);

  const row = getCardRow(index, 'B001B');
  const badChoice = executor.runProgram(state, index, { playerId: 'P1', chosenDieId: 'd1', chosenValue: 5 }, row.TAP);
  check('SET_DIE_VALUE(SELF1) rejects a value outside {1}', badChoice.reason, 'INVALID_CHOICE');

  const context = { playerId: 'P1', chosenDieId: 'd1', chosenValue: 1 };
  const result = executor.runProgram(state, index, context, row.TAP);
  check('SET_DIE_VALUE(SELF1) with chosenValue=1 succeeds', result.success, true);
  check('...sets the die to 1', getDieRef(state, 'P1', 'd1').value, 1);
  check('...and GRANT_PLACE_ANYWHERE(THIS_DICE,...) found it via context.lastTargetedDieId', getDieRef(state, 'P1', 'd1').placeAnywhereThisTurn, true);

  executor.applyTurnEnd(state, index, 'P1');
  check('placeAnywhereThisTurn is cleared at TURNEND (THIS_TURN scope)', getDieRef(state, 'P1', 'd1').placeAnywhereThisTurn, false);
  check('The still-unplaced die keeps its changed value 1 at TURNEND (2026-12-22: 変えた目のまま)', getDieRef(state, 'P1', 'd1').value, 1);
  check('valueChangedThisTurn is cleared too', getDieRef(state, 'P1', 'd1').valueChangedThisTurn, false);
}
{
  // Regression (2026-08-24, per user request: "ダイス目変更循環しない...1-1→0 6+1→7 6+2→8" and "すべての
  // ダイス目変更はターン終了時に変えた目が元に戻る") -- CHANGE_DIE_VALUE no longer wraps modulo 6, and an
  // unplaced die's value reverts at that player's own TURNEND, same as SET_DIE_VALUE above.
  //
  // B003A/運命の導き's own TAP dropped its player-chosen ±1 pair for a single FIXED +2 (2026-08-25 data
  // edit, per user: "-1はなくしました 実装予定ありません" -- no ± choice is planned any more), so this
  // now exercises B003A's real, current shape (chosenDelta must still equal the one fixed choice,
  // cmd.choices=[2]) rather than a synthetic ±1. The "1-1->0" no-wrap direction is exercised separately
  // below via a directly-constructed CHANGE_DIE_VALUE command instead, since no real card demonstrates a
  // negative delta any more -- see command-builder.lowerChangeDieValue's own doc on the bare-delta
  // 'choices' shape.
  const state = freshState();
  giveCard(state, 'B903A', 'P1'); // TAP=CHANGE_DIE_VALUE(SELF+2)
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 6;
  player.dice.push(die);

  const row = getCardRow(index, 'B903A');
  const result = executor.runProgram(state, index, { playerId: 'P1', chosenDieId: 'd1', chosenDelta: 2 }, row.TAP);
  check('CHANGE_DIE_VALUE(SELF+2) with the fixed chosenDelta=2 succeeds', result.success, true);
  check('...6+2 -> 8, no wrap', die.value, 8);

  const badDelta = executor.runProgram(state, index, { playerId: 'P1', chosenDieId: 'd1', chosenDelta: 1 }, row.TAP);
  check('CHANGE_DIE_VALUE(SELF+2) rejects any delta other than the one fixed choice', badDelta.reason, 'INVALID_CHOICE');

  // Re-fetched by id, not the pre-call `die`/`player` references -- a failed runProgram call rolls back
  // by replacing state.players wholesale (same trap documented elsewhere in this codebase), so both stale
  // references above would silently miss every mutation from here on.
  executor.applyTurnEnd(state, index, 'P1');
  check('The still-unplaced die keeps 8 at TURNEND (2026-12-22: 変えた目のまま)', getDieRef(state, 'P1', 'd1').value, 8);
}
{
  // 1-1 -> 0 (the other no-wrap direction) -- directly-constructed command, no real card carries a
  // negative delta any more (see the block above's own doc).
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 1;
  player.dice.push(die);

  const result = executor.runCommand(state, index, { playerId: 'P1', chosenDieId: 'd1', chosenDelta: -1 }, { type: 'CHANGE_DIE_VALUE', scope: 'SELF', choices: [-1] });
  check('CHANGE_DIE_VALUE with a -1 delta succeeds', result.success, true);
  check('...1-1 -> 0, no longer wraps to 6', die.value, 0);
}
{
  // A die actually PLACED this turn keeps its changed value forever -- only an unplaced die reverts
  // (confirmed with the user: the slot's own occupant record already snapshots the value independently,
  // so nothing downstream is affected either way, but reverting a placed die's own live value would be
  // confusing to display).
  const state = freshState();
  giveCard(state, 'B903A', 'P1'); // TAP=CHANGE_DIE_VALUE(SELF+2)
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 6;
  player.dice.push(die);

  const row = getCardRow(index, 'B903A');
  executor.runProgram(state, index, { playerId: 'P1', chosenDieId: 'd1', chosenDelta: 2 }, row.TAP);
  check('Die is now 8 after the change', die.value, 8);
  die.placedMapId = 'MAP001'; // simulate the die having actually been placed this same turn

  executor.applyTurnEnd(state, index, 'P1');
  check('A die placed this turn does NOT revert at TURNEND -- stays 8', die.value, 8);
}

// ---------------------------------------------------------------------------
// 12a. Dice-value DSLs (SET_DIE_VALUE/CHANGE_DIE_VALUE/MONUMENT_CHANGE_DIE_VALUE) can ALSO target one of
//      the player's own eligible "fixed BUILD value" cards instead of a real die (2026-08-25, per user
//      request: "カードのダイス目も変えられるようにしたい") -- context.chosenCardPhysicalId instead of
//      chosenDieId. Uses B004A/始まりの兆し (TAP=BUILD((A,B,C,M),1), own fixed buildValue=1) as the
//      real-data target throughout.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const target = giveCard(state, 'B004A', 'P1'); // 交渉術, own fixed buildValue=1
  const row = getCardRow(index, 'B001B'); // TAP=SET_DIE_VALUE(SELF1);GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN)
  const result = executor.runProgram(state, index, { playerId: 'P1', chosenCardPhysicalId: target, chosenValue: 1 }, row.TAP);
  check('SET_DIE_VALUE targeting a card succeeds -- including the chained GRANT_PLACE_ANYWHERE(THIS_DICE,...), which no-ops instead of failing', result.success, true);
  check('...the card\'s own buildValueOverride is now 1 (replaced, not added, same as a die)', state.cards[target].buildValueOverride, 1);
}
{
  const state = freshState();
  const target = giveCard(state, 'B004A', 'P1'); // own fixed buildValue=1
  const row = getCardRow(index, 'B903A'); // TAP=CHANGE_DIE_VALUE(SELF+2), fixed delta (2026-08-25 data edit)
  const r1 = executor.runProgram(state, index, { playerId: 'P1', chosenCardPhysicalId: target, chosenDelta: 2 }, row.TAP);
  check('CHANGE_DIE_VALUE targeting a card succeeds (base 1, +2 -> 3)', r1.success, true);
  check('...buildValueOverride is 3', state.cards[target].buildValueOverride, 3);

  const r2 = executor.runProgram(state, index, { playerId: 'P1', chosenCardPhysicalId: target, chosenDelta: 2 }, row.TAP);
  check('A 2nd change chains off the CURRENT override, not the original base value (3+2=5, not 1+2=3)', r2.success, true);
  check('...buildValueOverride is now 5', state.cards[target].buildValueOverride, 5);
}
{
  const state = freshState();
  const target = giveCard(state, 'B004A', 'P1');
  const row = getCardRow(index, COURTIER_TEST_ID); // TAP=ADD(BZ);MONUMENT_CHANGE_DIE_VALUE(SELF+4);BLOCK_BUILD(...) (2026-08-25: was +2/+1, 2026-09-01: +3, 2026-10-10: +4, 2026-10-29: +6, 2026-11-01: +5)
  const result = executor.runProgram(state, index, { playerId: 'P1', chosenCardPhysicalId: target }, row.TAP);
  check('MONUMENT_CHANGE_DIE_VALUE targeting a card succeeds with no chosenValue/chosenDelta needed (delta is fixed)', result.success, true);
  check('...buildValueOverride is 1+n (TAP SELF+n, read from data)', state.cards[target].buildValueOverride, 1 + Number(/SELF\+(\d+)/.exec(getCardRow(index, COURTIER_TEST_ID).TAP)[1]));
}
{
  // Ineligible targets: not owned by this player, or owned but not a "fixed BUILD value" card at all
  // (e.g. C001A, whose TAP is a plain CHANGE with no BUILD command).
  const state = freshState();
  state.players.push(createPlayer('P2', 'Bob'));
  const notOwned = giveCard(state, 'B004A', 'P2'); // belongs to P2, not P1
  const row = getCardRow(index, 'B903A');
  const r1 = executor.runProgram(state, index, { playerId: 'P1', chosenCardPhysicalId: notOwned, chosenDelta: 2 }, row.TAP);
  check('Targeting a card the player does not own fails', r1, { success: false, reason: 'INVALID_BUILD_VALUE_CARD' });

  const notEligible = giveCard(state, 'C001A', 'P1'); // TAP=CHANGE(K,A,7), no BUILD command at all
  const r2 = executor.runProgram(state, index, { playerId: 'P1', chosenCardPhysicalId: notEligible, chosenDelta: 2 }, row.TAP);
  check('Targeting an owned card with no fixed BUILD value fails', r2, { success: false, reason: 'INVALID_BUILD_VALUE_CARD' });
}
{
  // applyTurnEnd clears every owned card's buildValueOverride unconditionally (2026-08-25, "ターン終了時
  // に元に戻る(ダイスと同じ)").
  const state = freshState();
  const target = giveCard(state, 'B004A', 'P1');
  state.cards[target].buildValueOverride = 5;
  executor.applyTurnEnd(state, index, 'P1');
  check('buildValueOverride is cleared at TURNEND', state.cards[target].buildValueOverride, null);
}
{
  // A die's own occupant record (already placed in a SLOT) showing an out-of-1..6-range value clamps
  // back to the nearest boundary at TURNEND too (2026-08-25, per user spec: "0は1に　7　8　9などは6に戻
  // る") -- purely a display cleanup, independent of the "still-unplaced die reverts" rule tested above
  // (that rule mutates the live Die object; this one mutates the SLOT's own independent occupant
  // snapshot, which never reverts).
  const state = freshState();
  state.maps['MAP001'] = { slots: [
    [{ playerId: 'P1', dieId: 'd1', value: 0, seq: 1, countsForTurnOrder: true }],
    [{ playerId: 'P1', dieId: 'd2', value: 8, seq: 2, countsForTurnOrder: true }],
    [{ playerId: 'P1', dieId: 'd3', value: 4, seq: 3, countsForTurnOrder: true }], // already in-range
    [{ playerId: 'P2', dieId: 'd4', value: 9, seq: 4, countsForTurnOrder: true }], // a different player
  ] };
  executor.applyTurnEnd(state, index, 'P1');
  check('0 stays 0 (2026-12-23: 置いた0はそのまま)', state.maps['MAP001'].slots[0][0].value, 0);
  check('8 stays 8 (2026-12-22: 置いた7以上はそのまま)', state.maps['MAP001'].slots[1][0].value, 8);
  check('An already-in-range value (4) is untouched', state.maps['MAP001'].slots[2][0].value, 4);
  check('Another player\'s occupant is untouched at P1\'s own TURNEND', state.maps['MAP001'].slots[3][0].value, 9);
}

// ---------------------------------------------------------------------------
// 13. Newly-granted dice (ADD(D)/ADD(wD)) are rolled immediately (confirmed
//     2026-07-29: white dice roll once on acquisition, color dice need a
//     value to be placeable this round too). grantOneDie itself does NOT record an undo checkpoint
//     (corrected 2026-08-02: it used to, but that conflicted with main.js's later "checkpoint once at
//     turn start" mechanism -- a mid-turn die grant would silently overwrite the turn-start checkpoint
//     with a snapshot where the triggering placement had already happened, breaking Undo. Checkpointing
//     is now exclusively the 3 higher-level callers' job: setup.rollInitialColorDice,
//     turn-flow.startRound, and main.js's render()).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'ADD', items: [{ resource: 'wD', count: { kind: 'literal', value: 1 } }] });
  const whiteDie = getPlayerRef(state, 'P1').dice.find((d) => d.kind === 'WHITE');
  assertNotUndefined('A newly-granted white die has a rolled value (1-6), not null', whiteDie && whiteDie.value >= 1 && whiteDie.value <= 6);
  check('grantOneDie does not record its own undo checkpoint', state.undoCheckpoint, null);

  const state2 = freshState();
  executor.runCommand(state2, index, { playerId: 'P1' }, { type: 'ADD', items: [{ resource: 'D', count: { kind: 'literal', value: 1 } }] });
  const colorDie = getPlayerRef(state2, 'P1').dice.find((d) => d.kind === 'COLOR');
  assertNotUndefined('A newly-granted color die also has a rolled value immediately', colorDie && colorDie.value >= 1 && colorDie.value <= 6);
}
function assertNotUndefined(label, cond) { check(label, !!cond, true); }

// ---------------------------------------------------------------------------
// 13b. A white die granted past whiteDiceCap (5) is lost instead (unrelated to the ADD-rolls-immediately
//     rule above -- this is the always-on overflow rule, see FREE_ACTION_IDS' own comment) and records
//     the event on GameState.whiteOverflowEvents for main.js's warning banner (2026-08-11, per user
//     request: "白Dを得たとき上限の5個を超えて得たとき...という警告文が表示されるようにしてほしい"). The
//     array starts empty and is otherwise untouched by ordinary play. Overflow used to grant K (2K, then
//     lowered to 1K on 2026-08-19); as of 2026-08-20, per user request, it grants nothing at all.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  check('whiteOverflowEvents starts empty', state.whiteOverflowEvents, []);
  const player = getPlayerRef(state, 'P1');
  for (let i = 0; i < 5; i++) player.dice.push(createDie(`preexisting-w${i}`, 'WHITE'));
  const kBefore = player.resources.K;
  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'ADD', items: [{ resource: 'wD', count: { kind: 'literal', value: 1 } }] });
  check('At the 5-die cap, a 6th wD grant does not add a 6th die', getPlayerRef(state, 'P1').dice.filter((d) => d.kind === 'WHITE').length, 5);
  check('...and grants no K either -- the die is simply lost', getPlayerRef(state, 'P1').resources.K, kBefore);
  check('...and is recorded on whiteOverflowEvents', state.whiteOverflowEvents, ['P1']);

  // Below the cap, granting a wD normally does NOT touch whiteOverflowEvents.
  const state2 = freshState();
  executor.runCommand(state2, index, { playerId: 'P1' }, { type: 'ADD', items: [{ resource: 'wD', count: { kind: 'literal', value: 1 } }] });
  check('A normal (non-overflow) wD grant leaves whiteOverflowEvents empty', state2.whiteOverflowEvents, []);
}

// (CONVERT_LIMIT tests removed 2026-11-02 -- 憂鬱 was redesigned; no card carries CONVERT_LIMIT any more.)

// ---------------------------------------------------------------------------
// 14b. 'capped'-kind CHANGE (explicit numeric third argument, e.g. CHANGE(K,A,4)): executes up to N
//     times, scaled down to whatever's affordable, instead of requiring the full amount (2026-08-11, per
//     user request: "C001A 002 003 2K→2A を1Kしか持ってないときにTAPしたら 1K→1Aになるように" -- these 3
//     cards used to be a flat CHANGE(2K,2A) and needed the full 2K or did nothing; cap raised 2->3 on
//     2026-08-18, then 3->4 on 2026-09-03. See the synthetic-DSL-string note just below for why C001A
//     itself no longer anchors this test as of 2026-09-07.
// ---------------------------------------------------------------------------
{
  // C001A/002A/003A's own TAP has moved around several times (briefly a fixed-cost CHANGE(3K,4A)
  // exchange, then CHANGE(K,A,ALL) as of 2026-09-07, now CHANGE(K,A,7) as of 2026-09-14 -- see
  // board.smoke.js/ai-simulator.smoke.js/ai-move-generator.smoke.js for that current real shape) -- this
  // test wants a fixed cap of 4 specifically, independent of whatever cap the real cards happen to use at
  // any given moment, so it's tested here via a hand-written DSL string instead of a card row, same
  // "synthetic fixture" convention this file already uses elsewhere (see this file's own top-of-file
  // patches) rather than one more test that breaks/needs re-anchoring every time C001A's own cap changes.
  const cappedChangeK2A4 = 'CHANGE(K,A,4)';
  const state = freshState();
  const physicalId = giveCard(state, 'C001A', 'P1'); // stand-in owned card, only its physicalId matters here
  const context = { playerId: 'P1', sourcePhysicalId: physicalId };

  getPlayerRef(state, 'P1').resources.K = 4;
  const full = executor.runProgram(state, index, context, cappedChangeK2A4);
  check('With the full 4K available, TAP succeeds', full.success, true);
  check('...converts 4K -> 4A', getPlayerRef(state, 'P1').resources.K, 0);
  check('...granting 4A', getPlayerRef(state, 'P1').resources.A, 4);

  const state2 = freshState();
  giveCard(state2, 'C001A', 'P1');
  getPlayerRef(state2, 'P1').resources.K = 1;
  const partial = executor.runProgram(state2, index, context, cappedChangeK2A4);
  check('With only 1K, TAP succeeds instead of failing outright', partial.success, true);
  check('...converts the 1K -> 1A', getPlayerRef(state2, 'P1').resources.K, 0);
  check('...granting exactly 1A', getPlayerRef(state2, 'P1').resources.A, 1);

  const state3 = freshState();
  giveCard(state3, 'C001A', 'P1');
  getPlayerRef(state3, 'P1').resources.K = 5;
  executor.runProgram(state3, index, context, cappedChangeK2A4);
  check('With MORE than 4K, the cap still holds at 4 -- only 4 of the 5K spent, not "convert everything"', getPlayerRef(state3, 'P1').resources.K, 1);
  check('...granting 4A, not 5', getPlayerRef(state3, 'P1').resources.A, 4);

  const state4 = freshState();
  giveCard(state4, 'CON003B', 'P1'); // PASSIVE=CONVERT_LIMIT(ALL,4) -- must NOT reach into 'capped' mode
  getPlayerRef(state4, 'P1').resources.K = 4;
  executor.runProgram(state4, index, context, cappedChangeK2A4);
  check('CONVERT_LIMIT(ALL,4) from an unrelated owned card does not affect capped-mode at all (still spends 4K, not further reduced)', getPlayerRef(state4, 'P1').resources.K, 0);
}
{
  // Without the CON003B PASSIVE there's no cap at all -- the whole 20K converts.
  const state = freshState();
  getPlayerRef(state, 'P1').resources.K = 20;
  const changeAllK2A = { type: 'CHANGE', pay: [{ resource: 'K', count: { kind: 'literal', value: 1 } }], gain: [{ resource: 'A', count: { kind: 'literal', value: 1 } }], times: { kind: 'all' } };
  const result = executor.runCommand(state, index, { playerId: 'P1' }, changeAllK2A);
  check('With no CONVERT_LIMIT PASSIVE owned, an ALL-conversion is limited only by affordability', result.timesExecuted, 20);
}

// ---------------------------------------------------------------------------
// 14c. 権力者/JOB005's bespoke payment-time A<-K substitution (2026-10-20 redesign, replacing the old
//     automatic "all gained K becomes A" conversion -- per user report, that design made the AI's win
//     rate collapse: converting 100% of gained K away left the AI needing to proactively spend a free
//     action to get any real K back, a kind of forward planning its shallow search consistently failed
//     at. The new ability instead lets K cover an A-cost shortfall automatically at PAYMENT time, same
//     mechanism Z already provides for A/B/C (see resolvePayment's own doc) -- real A drained first, K
//     only as a fallback, no AI foresight required. (Direction corrected same day: the ability covers
//     A's shortfall with K, not the other way around.)
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.A = 1;
  player.resources.K = 5;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('権力者: payCostList succeeds when real A + K combined cover the cost', result.success, true);
  check('...K drained first (2026-11-02: 〇から優先, all 3 from K)', player.resources.K, 2);
  check('...real A untouched', player.resources.A, 1);
}
{
  // Real A alone could cover the cost, but K is still drained first (2026-11-02: 〇から優先).
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.A = 5;
  player.resources.K = 5;
  executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('権力者: K is drained first even when real A alone is affordable', player.resources, { K: 2, A: 5, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}
{
  // Real A + K combined still fall short -- payment fails atomically, nothing is spent.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.A = 1;
  player.resources.K = 1;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('権力者: payCostList fails when real A + K combined still fall short', result, { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'A' });
  check('...nothing was paid on failure (atomic)', player.resources, { K: 1, A: 1, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}
{
  // 権力者 still gets Z for A (2026-10-31 bug report: A0/K0/Z9 couldn't pay any A cost) -- order K -> A -> Z.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.A = 1;
  player.resources.K = 1;
  player.resources.Z = 5;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('権力者: Z covers what real A + K leave short', result.success, true);
  check('...K first, then A, then Z', player.resources, { K: 0, A: 0, B: 0, C: 0, Z: 4, VP: 0, BZ: 0 });
}
{
  // 権力者 + 色欲 (2026-11-02, user-confirmed「文面通りならこうなるよね」): once K runs out, the rest is a
  // non-K payment, so 色欲's Z-first applies -- order K -> Z -> A.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  giveCard(state, 'CON001B', 'P1');
  player.resources.A = 2;
  player.resources.K = 1;
  player.resources.Z = 1;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('権力者+色欲: payCostList succeeds', result.success, true);
  check('...K first, then Z, then real A', player.resources, { K: 0, A: 1, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}
{
  // 2026-12-09「権力者はAを払うとき BやCでも払える」: 〇→赤〇→青〇/黄〇(多い方)→Z〇。
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.K = 1;
  player.resources.A = 1;
  player.resources.B = 1;
  player.resources.C = 2;
  player.resources.Z = 3;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 5 }]);
  check('権力者: B/C also pay A', result.success, true);
  check('...K, A, then C (more), then B, then Z', player.resources, { K: 0, A: 0, B: 0, C: 0, Z: 3, VP: 0, BZ: 0 });
}
{
  // 訓練場のA,B,C: 〇0・青〇2・黄〇2でも、青〇・黄〇の支払いを先に済ませてから赤〇を青〇で払える。
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.B = 2;
  player.resources.C = 2;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 1 }, { resource: 'B', count: 1 }, { resource: 'C', count: 1 }]);
  check('権力者: A,B,C payable from B2 C2', result.success, true);
  check('...one B and one C left over after B/C', (player.resources.B || 0) + (player.resources.C || 0), 1);
}
{
  // 権力者でなければ青〇・黄〇で赤〇は払えない(今まで通り)。
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.B = 3;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 1 }]);
  check('non-権力者: B cannot pay A', result.success, false);
}
{
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.Z = 9;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 1 }, { resource: 'C', count: 2 }]);
  check('権力者 with only Z can pay 1A,2C (貴族)', result.success, true);
  check('...all from Z', player.resources.Z, 6);
}
{
  // 2027-01-02「「権力」を「人脈」のように使える」+ 回答「赤〇だけ」: 赤〇は青〇・黄〇も払える(本物→赤〇→人脈)。〇では払えない。
  const pay = (res, items, lust) => {
    const state = freshState();
    const player = getPlayerRef(state, 'P1');
    player.jobCardId = 'JOB005';
    if (lust) giveCard(state, 'CON001B', 'P1');
    Object.assign(player.resources, res);
    const r = executor.payCostList(state, index, 'P1', items.map(([resource, count]) => ({ resource, count })));
    const q = player.resources;
    return [r.success, q.K, q.A, q.B, q.C, q.Z];
  };
  check('権力者: 青〇3を 青〇1→赤〇2 で払う(人脈は残る)', pay({ A: 3, B: 1, Z: 2 }, [['B', 3]]), [true, 0, 1, 0, 0, 2]);
  check('権力者: 赤〇も足りなければ人脈', pay({ A: 1, B: 1, Z: 2 }, [['B', 3]]), [true, 0, 0, 0, 0, 1]);
  check('権力者: 〇では青〇を払えない', pay({ K: 9 }, [['B', 1]]), [false, 9, 0, 0, 0, 0]);
  check('権力者: 赤〇1黄〇1青〇1 を 〇1・赤〇2 で払う', pay({ K: 1, A: 2 }, [['A', 1], ['B', 1], ['C', 1]]), [true, 0, 0, 0, 0, 0]);
  check('権力者+色欲: 人脈が先', pay({ A: 2, B: 2, Z: 1 }, [['B', 2]], true), [true, 0, 2, 1, 0, 0]);
  check('権力者+色欲: あとの黄〇に要る人脈は残す', pay({ B: 1, Z: 1 }, [['B', 1], ['C', 1]], true), [true, 0, 0, 0, 0, 0]);
}
{
  // A player without 権力者 as their JOB gets no substitution at all -- an A shortfall simply fails, K is
  // never touched. Confirms this is gated on player.jobCardId (NAME match), not a global engine rule.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.A = 1;
  player.resources.K = 5;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('Without 権力者 as JOB, an A shortfall is NOT covered by K', result, { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'A' });
  check('...nothing was paid', player.resources, { K: 5, A: 1, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}

// ---------------------------------------------------------------------------
// 14d. K's shortfall covered by A/B/C/Z, for EVERY player (2026-10-20, per user request: 晩餐会/M403's own
//     12K cost was never once reached across a whole batch of AI games -- hoarding 12 real K takes the
//     same kind of multi-turn foresight the AI's shallow search already fails at for other reasons (see
//     14c's own doc), so an automatic payment-time substitution (no foresight needed, same mechanism
//     class as Z->ABC/権力者's own A<-K) was added instead of a proactive "convert to K" action. Z was
//     added to the fallback set the same day, per a user follow-up ("Zも同様にして") -- initially scoped
//     to A/B/C only. Non-権力者 players drain whichever of A/B/C/Z they currently hold the MOST of first;
//     権力者 owners drain A first specifically (symmetric with their own A<-K substitution in 14c), falling
//     back to the same most-first order (among B/C/Z) for any shortfall still remaining after A runs out.
// ---------------------------------------------------------------------------
{
  // Non-権力者: K shortfall drained from whichever of A/B/C/Z currently holds the most, not a fixed order.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 2;
  player.resources.A = 1;
  player.resources.B = 5;
  player.resources.C = 3;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'K', count: 10 }]);
  check('Non-権力者: K shortfall (8) covered by B (most, 5) then C (3), A untouched', result.success, true);
  check('...final resources', player.resources, { K: 0, A: 1, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}
{
  // 権力者: K shortfall drains A first specifically, then falls back to most-first among B/C/Z.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.jobCardId = 'JOB005';
  player.resources.K = 2;
  player.resources.A = 1;
  player.resources.B = 5;
  player.resources.C = 3;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'K', count: 10 }]);
  check('権力者: K shortfall (8) drains A (1) first, then B (most, 5), then C (2 of 3)', result.success, true);
  check('...final resources', player.resources, { K: 0, A: 0, B: 0, C: 1, Z: 0, VP: 0, BZ: 0 });
}
{
  // Z covers a K shortfall too, but always AFTER A/B/C however much Z is held (2026-12-30, per user
  // 「一番多いので払う Zは除外」「常に A＜Z B＜Z C<Z」) -- A/B/C (1 each) go first, Z covers the rest.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 5;
  player.resources.A = 1;
  player.resources.B = 1;
  player.resources.C = 1;
  player.resources.Z = 20;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'K', count: 10 }]);
  check('K shortfall (5) covered by A/B/C first, then Z (even though Z is the largest pile)', result.success, true);
  check('...final resources', player.resources, { K: 0, A: 0, B: 0, C: 0, Z: 18, VP: 0, BZ: 0 });
}
{
  // Real K alone already covers the cost -- A/B/C/Z stay untouched (real-first, same order as every
  // other substitution in this function).
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.K = 10;
  player.resources.A = 5;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'K', count: 10 }]);
  check('Real K alone already affordable -- A/B/C/Z stay untouched', result.success, true);
  check('...final resources', player.resources, { K: 0, A: 5, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}

// 15/15b. EMBLEM_COUNT tests removed 2026-11-02 (emblems abolished).

// ---------------------------------------------------------------------------
// 16. MAX_EMBLEM_COUNT/TOTAL_EMBLEM_COUNT/COST_TOTAL (2026-07-30, added for QST GOAL conditions --
// see [[project-dice-wp-qst-spec]]). Reuses the same M004(地1,天1,人1)/M012(人4) fixtures as #15.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  giveCard(state, 'M004', 'P1'); // COST=2A,2B,2C (total 6); EMBLEM 地1,天1,人1
  check('COST_TOTAL reads M004\'s printed COST (2A+2B+2C)', executor.evalMetric(state, index, 'P1', { name: 'COST_TOTAL', args: [] }), 6);

  giveCard(state, 'M012', 'P1'); // COST=13C (total 13、2027-01-01に14C -> 13C); EMBLEM 人4 (no 天/地)
  check('COST_TOTAL sums across cards: M004\'s 6 + M012\'s 13', executor.evalMetric(state, index, 'P1', { name: 'COST_TOTAL', args: [] }), 19);

  giveCard(state, 'A001A', 'P1'); // COST=2A (total 2)
  check('COST_TOTAL keeps summing a 3rd card: 19 + 2', executor.evalMetric(state, index, 'P1', { name: 'COST_TOTAL', args: [] }), 21);
}

// ---------------------------------------------------------------------------
// 17. RESOURCE(x) (2026-07-30, added for QST GOAL conditions -- e.g. Q001B's "VP 8"): the only
// metric that reads PlayerState.resources directly instead of counting owned cards.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  check('RESOURCE(VP) is 0 for a fresh player', executor.evalMetric(state, index, 'P1', { name: 'RESOURCE', args: ['VP'] }), 0);
  getPlayerRef(state, 'P1').resources.VP = 8;
  check('RESOURCE(VP) reads the player\'s current VP', executor.evalMetric(state, index, 'P1', { name: 'RESOURCE', args: ['VP'] }), 8);
  getPlayerRef(state, 'P1').resources.K = 5;
  check('RESOURCE(K) reads a different resource independently', executor.evalMetric(state, index, 'P1', { name: 'RESOURCE', args: ['K'] }), 5);
}

// ---------------------------------------------------------------------------
// 18. Z as a universal substitute for A/B/C payments (confirmed 2026-07-31, see
// [[project-dice-wp-dsl-spec]]): payCostList (BUILD/UPGRADE cost) auto-covers a real-resource
// shortfall with Z, real always drained first by default.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  getPlayerRef(state, 'P1').resources.A = 1;
  getPlayerRef(state, 'P1').resources.Z = 5;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('payCostList succeeds when real+Z combined cover the cost', result.success, true);
  check('...real A drained first (all 1 used)', getPlayerRef(state, 'P1').resources.A, 0);
  check('...Z covers the remaining shortfall (2 of the needed 3)', getPlayerRef(state, 'P1').resources.Z, 3);
}
{
  const state = freshState();
  getPlayerRef(state, 'P1').resources.A = 1;
  getPlayerRef(state, 'P1').resources.Z = 1;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 3 }]);
  check('payCostList fails when real+Z combined still fall short', result, { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'A' });
  check('...nothing was paid on failure (atomic)', getPlayerRef(state, 'P1').resources, { K: 0, A: 1, B: 0, C: 0, Z: 1, VP: 0, BZ: 0 });
}

// ---------------------------------------------------------------------------
// 19. hasPaymentChoiceAbility (色欲's auto-prefer-Z payment behavior, see executor.resolvePayment's own
// doc): false/real-drained-first without the card, true/Z-drained-first automatically with it (2026-09-20
// redesign, per user request -- no longer a manual per-payment colorPreference choice). 色欲 lived at
// CON002B until the user reorganized game.xlsx's CON sheet by START_ORDER (2026-08-17); it's CON001B now.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  check('hasPaymentChoiceAbility is false without 色欲', executor.hasPaymentChoiceAbility(state, 'P1'), false);
  giveCard(state, 'CON001B', 'P1');
  check('hasPaymentChoiceAbility is true once 色欲 (CON001B) is owned', executor.hasPaymentChoiceAbility(state, 'P1'), true);
}
{
  // Without 色欲, real is drained first, Z only as a fallback -- the default for every player.
  const state = freshState();
  getPlayerRef(state, 'P1').resources.B = 5;
  getPlayerRef(state, 'P1').resources.Z = 5;
  executor.payCostList(state, index, 'P1', [{ resource: 'B', count: 2 }]);
  check('Without 色欲, real B is drained first (Z untouched)', getPlayerRef(state, 'P1').resources, { K: 0, A: 0, B: 3, C: 0, Z: 5, VP: 0, BZ: 0 });
}
{
  // With 色欲, Z is automatically drained first even though real is fully affordable -- no choice
  // needed -- e.g. to spend Z down before 色欲's own round-end all-Z->K conversion (see
  // executor.colorConvertLastTurnAmount) claims it anyway.
  const state = freshState();
  giveCard(state, 'CON001B', 'P1');
  getPlayerRef(state, 'P1').resources.B = 5;
  getPlayerRef(state, 'P1').resources.Z = 5;
  executor.payCostList(state, index, 'P1', [{ resource: 'B', count: 2 }]);
  check('With 色欲, Z is auto-drained first (real B untouched)', getPlayerRef(state, 'P1').resources, { K: 0, A: 0, B: 5, C: 0, Z: 3, VP: 0, BZ: 0 });
}
{
  // 2026-12-20 バグ報告「孤児院が買えない」: 色欲でA5・B0・Z1の時、孤児院の支配(2A,B)が払える。2Aの分に先にZ〇を
  // 使い切らず、本物が足りないBの分にZ〇を残す。
  const state = freshState();
  giveCard(state, 'CON001B', 'P1');
  getPlayerRef(state, 'P1').resources.A = 5;
  getPlayerRef(state, 'P1').resources.Z = 1;
  const result = executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 2 }, { resource: 'B', count: 1 }]);
  check('色欲 A5 Z1: 2A,B is affordable (Z kept for B)', result.success !== false, true);
  check('色欲 A5 Z1: pays 2A + Z(for B)', getPlayerRef(state, 'P1').resources, { K: 0, A: 3, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}
{
  // 色欲でZ〇が余る時は、今まで通りZ〇から先に使う(A5・Z3で2A,B → Z〇2をAに、Z〇1をBに)。
  const state = freshState();
  giveCard(state, 'CON001B', 'P1');
  getPlayerRef(state, 'P1').resources.A = 5;
  getPlayerRef(state, 'P1').resources.Z = 3;
  executor.payCostList(state, index, 'P1', [{ resource: 'A', count: 2 }, { resource: 'B', count: 1 }]);
  check('色欲 A5 Z3: 2A,B still drains Z first', getPlayerRef(state, 'P1').resources, { K: 0, A: 5, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 });
}

// ---------------------------------------------------------------------------
// 20. AREA007's ACTION=CHANGE((A,B,C),D) ("ABC→色D") -- Z substitution applies equally to CHANGE's
// pay side, not just BUILD/UPGRADE COST (both go through executor.resolvePayment).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  getPlayerRef(state, 'P1').resources.A = 1; // real A short by 0
  getPlayerRef(state, 'P1').resources.B = 0; // real B short by 1 -- Z must cover it
  getPlayerRef(state, 'P1').resources.C = 1;
  getPlayerRef(state, 'P1').resources.Z = 3;
  const result = executor.runProgram(state, index, { playerId: 'P1' }, 'CHANGE((A,B,C),D)');
  check('CHANGE((A,B,C),D) succeeds using Z to cover the missing B', result.success, true);
  check('...real A and C were spent, Z covered B\'s shortfall (1 of 3 Z used)', getPlayerRef(state, 'P1').resources, { K: 0, A: 0, B: 0, C: 0, Z: 2, VP: 0, BZ: 0 });
  check('...a colored die (D) was granted', getPlayerRef(state, 'P1').dice.filter((d) => d.kind === 'COLOR').length, 1);
}

// 21. Arithmetic offset on a dynamic count expression (2026-08-02, added when the user nerfed B008A --
// renamed to B301A by the 2026-08-24 SHOP201-203 rework's card renumbering, and this formula has since
// moved off B301A entirely too, see isUsageEligible's own doc in tools/ai_data_report.js -- from
// ADD(COUNT(天)*wD) to ADD((COUNT(天)-1)*wD)): the DSL grammar previously had no way to subtract
// from a Call's result, so this string failed to parse until dsl-parser.js/executor.js were extended
// (see [[project-dice-wp-dsl-spec]]). A negative result must clamp to 0 (granting nothing), not throw
// or go negative, since 0 天-emblem cards minus 1 is a perfectly normal "you get nothing" case, not an
// error.
{
  const bTierACards = ['B001A', 'B002A', 'B003A', 'B004A']; // 2026-11-02: emblems abolished -> counts B cards via CARD_COUNT(B) instead of COUNT(天)
  for (const [tenCount, expectedWd] of [[0, 0], [1, 0], [2, 1], [3, 2]]) {
    const state = freshState();
    for (let i = 0; i < tenCount; i++) giveCard(state, bTierACards[i], 'P1');
    const before = getPlayerRef(state, 'P1').dice.filter((d) => d.kind === 'WHITE').length;
    const result = executor.runProgram(state, index, { playerId: 'P1' }, 'ADD((CARD_COUNT(B)-1)*wD)');
    const after = getPlayerRef(state, 'P1').dice.filter((d) => d.kind === 'WHITE').length;
    check(`ADD((CARD_COUNT(B)-1)*wD) with ${tenCount} B cards grants ${expectedWd} wD (nerfed by 1)`, { success: result.success, granted: after - before }, { success: true, granted: expectedWd });
  }
}

// ---------------------------------------------------------------------------
// BZ is turn-scoped (2026-08-0X, per user feedback: "BZはターン終了時に無くなります") -- any left
// unspent at TURNEND is lost, not carried into the next turn.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  getPlayerRef(state, 'P1').resources.BZ = 2;
  executor.applyTurnEnd(state, index, 'P1');
  check('Unspent BZ is cleared to 0 at TURNEND', getPlayerRef(state, 'P1').resources.BZ, 0);
}
{
  const state = freshState();
  getPlayerRef(state, 'P1').resources.BZ = 0;
  executor.applyTurnEnd(state, index, 'P1');
  check('BZ already at 0 stays 0 at TURNEND (no-op case)', getPlayerRef(state, 'P1').resources.BZ, 0);
}

// ---------------------------------------------------------------------------
// BLOCK_BUILD(category,THIS_TURN) (2026-08-04, per user feedback: using JOB004's TAP
// "CHANGE(3K,2BZ);BLOCK_BUILD(M,THIS_TURN)" blocks that player from building a monument for the rest of
// the turn). Turn-scoped like GRANT_PLACE_ANYWHERE's THIS_TURN flag -- reset at TURNEND.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const result = executor.runProgram(state, index, { playerId: 'P1' }, 'BLOCK_BUILD(M,THIS_TURN)');
  check('BLOCK_BUILD(M,THIS_TURN) succeeds', result.success, true);
  check('...and records M in blockedBuildCategoriesThisTurn', getPlayerRef(state, 'P1').blockedBuildCategoriesThisTurn, ['M']);
}
{
  const state = freshState();
  getPlayerRef(state, 'P1').blockedBuildCategoriesThisTurn = ['M'];
  executor.applyTurnEnd(state, index, 'P1');
  check('blockedBuildCategoriesThisTurn is cleared at TURNEND', getPlayerRef(state, 'P1').blockedBuildCategoriesThisTurn, []);
}
{
  // 2026-08-20: JOB004/料理人's own TAP dropped its BLOCK_BUILD(M,THIS_TURN) clause (per user edit), so
  // this real-data vehicle moved to JOB007/宮廷人, whose TAP still carries BLOCK_BUILD (now A/B/C, not M).
  // The middle line is now MONUMENT_CHANGE_DIE_VALUE(SELF+n) (2026-08-24 data edit, replacing
  // MONUMENT_DICE_DISCOUNT(2,THIS_TURN); +2 -> +1 on 2026-08-25 -> +3 on 2026-09-01 -> +4 on
  // 2026-10-10), which needs a chosenDieId same as CHANGE_DIE_VALUE.
  const state = freshState();
  const row = getCardRow(index, COURTIER_TEST_ID);
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 4;
  player.dice.push(die);
  const result = executor.runProgram(state, index, { playerId: 'P1', chosenDieId: die.id }, row.TAP);
  check('JOB007\'s TAP (ADD(BZ);MONUMENT_CHANGE_DIE_VALUE(SELF+4);BLOCK_BUILD(A/B/C,THIS_TURN)) succeeds and grants BZ', { success: result.success, BZ: player.resources.BZ }, { success: true, BZ: 1 });
  check('...and changes the chosen die by +n (TAP SELF+n, read from data)', die.value, 4 + Number(/SELF\+(\d+)/.exec(getCardRow(index, COURTIER_TEST_ID).TAP)[1]));
  check('...and blocks A,B,C for this player this turn', player.blockedBuildCategoriesThisTurn, ['A', 'B', 'C']);
}
{
  // skipDieChange (2026-09-06, per user request: "宮廷人の能力 +3したい対象がないとき +3しなくても軽減
  // 能力だけでも使えるようにして"): with no die (and no chosenCardPhysicalId) supplied at all, the whole
  // atomic TAP program used to fail outright with CHOICE_REQUIRED, discarding the ADD(BZ)/BLOCK_BUILD
  // that ran before it -- an explicit skip now lets those still commit, leaving every die untouched.
  const state = freshState();
  const row = getCardRow(index, COURTIER_TEST_ID);
  const player = getPlayerRef(state, 'P1');
  const die = createDie('d1', 'COLOR');
  die.value = 4;
  player.dice.push(die);
  const result = executor.runProgram(state, index, { playerId: 'P1', skipDieChange: true }, row.TAP);
  check('JOB007\'s TAP with skipDieChange still succeeds and grants BZ', { success: result.success, BZ: player.resources.BZ }, { success: true, BZ: 1 });
  check('...but leaves the die completely untouched (still 4)', die.value, 4);
  check('...and still blocks A,B,C for this player this turn', player.blockedBuildCategoriesThisTurn, ['A', 'B', 'C']);
}
{
  // Without EITHER chosenDieId/chosenCardPhysicalId OR an explicit skipDieChange, this still fails with
  // CHOICE_REQUIRED exactly as before -- skipping must be a deliberate choice, never the silent default.
  const state = freshState();
  const row = getCardRow(index, COURTIER_TEST_ID);
  const result = executor.runProgram(state, index, { playerId: 'P1' }, row.TAP);
  check('JOB007\'s TAP with no target and no skipDieChange still fails with CHOICE_REQUIRED', result.reason, 'CHOICE_REQUIRED');
  // Re-fetched by id, not a pre-call reference -- a rollback replaces state.players' contents wholesale
  // (see runProgram's own doc), so the object a pre-call reference points to is left stranded holding
  // whatever ADD(BZ) mutated it to just before the later command failed, never "un-mutated" in place.
  check('...and grants no BZ (whole atomic program rolled back)', getPlayerRef(state, 'P1').resources.BZ || 0, 0);
}

// ---------------------------------------------------------------------------
// runChange's gain side fires GET again (2026-08-04, per user feedback: "JOB006はCHANGEで色Dを手に入れ
// ても発動するようにしてください"), reverting the part of the 2026-08-03 fix that went further than the
// actual complaint. tryFreeAction (the 6 built-in free actions) stays silent -- that's the narrower
// scope this was meant to have all along, since no CHANGE(...) DSL command anywhere in the data grants K
// (the resource JOB005's reaction is keyed on), so only the free actions could ever trigger it.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  giveCard(state, 'JOB004', 'P1'); // PASSIVE=ON(GET(D),ADD(Z,K));ON(GET(wD),ADD(2K))
  const player = getPlayerRef(state, 'P1');
  const before = player.dice.filter((d) => d.kind === 'COLOR').length;
  const result = executor.runCommand(state, index, { playerId: 'P1' }, { type: 'CHANGE', pay: [], gain: [{ resource: 'D', count: { kind: 'literal', value: 1 } }], times: { kind: 'literal', value: 1 } });
  check('A bare CHANGE(...,D) succeeds and grants the color die', { success: result.success, diceGained: player.dice.filter((d) => d.kind === 'COLOR').length - before }, { success: true, diceGained: 1 });
  check('...and 百人隊長 auto-reacts to the CHANGE-triggered GET(D), granting Z', player.resources.Z, 1);
  check('...and K (2026-10-13, per user data edit: "Zと1VP"から"Zと〇"に変更)', player.resources.K, 1);
}
{
  // GET fires once *per die* for a multi-die grant, not once for the whole grant (2026-08-06, per user
  // report: "B004AなどでダイスX2個手に入れた時それぞれ発動...2回発動するようにしてください" -- B004A's
  // ONCE=ADD(2wD) only triggered JOB006's ON(GET(wD),ADD(K)) once instead of twice). Mirrors
  // board.placeDiceGroup's own PLACE(mapId), which already emits once per die in a multi-die placement.
  const state = freshState();
  giveCard(state, 'JOB004', 'P1'); // PASSIVE=ON(GET(D),ADD(Z,K));ON(GET(wD),ADD(2K))
  const player = getPlayerRef(state, 'P1');
  const result = executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(2wD)'); // B004A's real ONCE
  check('ADD(2wD) succeeds and grants both white dice', { success: result.success, wD: player.dice.filter((d) => d.kind === 'WHITE').length }, { success: true, wD: 2 });
  // 2026-11-21「🎲を1個以上得たとき〇2」「白ダイス２個たときも〇2」。2027-01-02にTAPからPASSIVEに戻ったが、同時に得た時は
  // 今も1回だけ(executor.claimPassiveInBatch)。
  check('...and 百人隊長 reacts only once to 2 white dice gained at once: 2K', player.resources.K, 2);
}
{
  // 「同時に得たときは両方」(2026-11-21, per user): 1つの効果で色ダイスと白ダイスを得たら、タップ済みでももう一方も出る。
  const state = freshState();
  const jobPhysicalId = giveCard(state, 'JOB004', 'P1');
  const player = getPlayerRef(state, 'P1');
  executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(D);ADD(2wD)');
  check('百人隊長: D and 2wD from one effect -> both fire once each (Z1, K1+2)', { Z: player.resources.Z, K: player.resources.K, tapped: state.cards[jobPhysicalId].tapped }, { Z: 1, K: 3, tapped: false });
  executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(D)');
  check('...a later, separate effect fires again (no tap, 2027-01-02)', { Z: player.resources.Z, K: player.resources.K }, { Z: 2, K: 4 });
}
{
  // 別々の効果で得た時も両方(2027-01-02, タップなしになった。2026-11-21までは先に出た方だけ)。
  const state = freshState();
  giveCard(state, 'JOB004', 'P1');
  const player = getPlayerRef(state, 'P1');
  executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(wD)');
  executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(D)');
  check('百人隊長: wD then D from separate effects -> both (Z1, K3)', { Z: player.resources.Z, K: player.resources.K }, { Z: 1, K: 3 });
}
{
  // 初期資源は全部まとめて「同時」(2026-11-21, per user): 別々のカードの効果でも、withGrantBatchの中なら両方。
  const state = freshState();
  giveCard(state, 'JOB004', 'P1');
  const player = getPlayerRef(state, 'P1');
  executor.withGrantBatch(() => {
    executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(wD)');
    executor.runProgram(state, index, { playerId: 'P1' }, 'ADD(D)');
  });
  check('百人隊長: wD and D inside one batch (initial resources) -> both (Z1, K3)', { Z: player.resources.Z, K: player.resources.K }, { Z: 1, K: 3 });
}
{
  const state = freshState();
  const jobPhysicalId = giveCard(state, 'JOB005', 'P1'); // TAP=ON(GET(K),CHANGE(K,A)), AUTO="A"
  const player = getPlayerRef(state, 'P1');
  player.resources.A = 1;
  const result = executor.tryFreeAction(state, index, 'P1', 'A_K');
  check('The A->K free action still succeeds', result.success, true);
  // Checked via .tapped rather than a resource count -- JOB005's own reaction now also converts A->K
  // (2026-08-25 data edit), the same resource pair this free action itself converts, so a resource-count
  // check alone couldn't cleanly tell "the reaction fired" apart from "the free action's own effect".
  check('...but does NOT trigger JOB005\'s GET(K) reaction (free actions stay silent, unlike CHANGE) -- the card stays untapped', state.cards[jobPhysicalId].tapped, false);
}

// ---------------------------------------------------------------------------
// FEE_COLLECT (unlike the other 5 free actions above) DOES fire GET(K) (2026-08-04, per user feedback:
// "使用料回収のフリーアクションでJOB005が反応しなくなりました...これはフリーアクションですが反応する
// ように") -- singled out from tryFreeAction's silence deliberately, see collectUsageFee's own comment.
// ---------------------------------------------------------------------------
{
  const state = freshState();
  state.maps['MAP001'] = createMapState('MAP001', 'AREA001B');
  state.maps['MAP001'].feeOwnerId = 'P1';
  state.maps['MAP001'].accumulatedFee = 3;
  giveCard(state, 'JOB005', 'P1'); // TAP=ON(GET(K),CHANGE(K,A)), AUTO="A"
  const player = getPlayerRef(state, 'P1');
  const result = executor.collectUsageFee(state, index, { playerId: 'P1' }, 'MAP001');
  check('Fee collection still succeeds', result, { success: true, amount: 3, resource: 'K' });
  check('...and JOB005 auto-reacts to the fee-collection-triggered GET(K), converting 1K into 1A', player.resources.A, 1);
  check('...leaving the other 2K from the fee alone', player.resources.K, 2);
}

// ---------------------------------------------------------------------------
// 22. EXTRA_D_PLUS_ABC_COUNT (2026-08-11, Q001B's GOAL "ABC建築数+追加色ダイス"): CARD_COUNT(A,B,C) plus
// however many color dice the player holds BEYOND the starting INITIAL_COLOR_DICE, floored at 0. Replaces
// the earlier D_PLUS_ABC_COUNT (which counted all color dice, so it started at 3 rather than 0).
// ---------------------------------------------------------------------------
const EXTRA_D = { name: 'EXTRA_D_PLUS_ABC_COUNT', args: [] };
{
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  check('No dice, no cards = 0', executor.evalMetric(state, index, 'P1', EXTRA_D), 0);

  for (let i = 0; i < INITIAL_COLOR_DICE; i++) player.dice.push(createDie(`start-${i}`, 'COLOR'));
  check('Exactly the starting color dice still counts 0 (the game-start state every QST goal now shares)', executor.evalMetric(state, index, 'P1', EXTRA_D), 0);

  const extraPlaced = createDie('extra-placed', 'COLOR');
  extraPlaced.placedMapId = 'MAP001'; // placed dice count too -- a color die stays in hand all round
  player.dice.push(extraPlaced);
  check('One die past the starting hand counts 1, even though it is already placed', executor.evalMetric(state, index, 'P1', EXTRA_D), 1);

  player.dice.push(createDie('white', 'WHITE')); // white dice are not color dice
  check('A white die does not count as an additional color die', executor.evalMetric(state, index, 'P1', EXTRA_D), 1);

  player.dice.push(createDie('extra-2', 'COLOR'));
  check('At the 5-die color cap the metric maxes out at 2 additional dice', executor.evalMetric(state, index, 'P1', EXTRA_D), 2);

  giveCard(state, 'A001A', 'P1');
  giveCard(state, 'B001A', 'P1');
  giveCard(state, 'M001', 'P1'); // M (monument) is excluded from CARD_COUNT(A,B,C)
  check('Adds CARD_COUNT(A,B,C) (2 -- A001A+B001A, M001 excluded) on top of the 2 additional dice', executor.evalMetric(state, index, 'P1', EXTRA_D), 4);
}
{
  // Floored at 0, never negative -- defensive only (nothing in the game removes a color die).
  const state = freshState();
  getPlayerRef(state, 'P1').dice.push(createDie('lonely', 'COLOR'));
  check('Fewer color dice than the starting count floors at 0 rather than going negative', executor.evalMetric(state, index, 'P1', EXTRA_D), 0);
}
{
  // 「通常カード」= 1Rから獲得できるカードのLV1とLV2 (2026-10-31, per user) -- LV2も数える。2Rから/3Rから
  // 出るカード(番号200番台・300番台)は、LV1でもLV2でも数えない。
  const state = freshState();
  giveCard(state, 'A001A', 'P1'); // 通常 LV1 -- counts
  giveCard(state, 'A002B', 'P1'); // 通常 LV2 -- counts
  giveCard(state, 'A202B', 'P1'); // 2Rから(訓練場の支配LV2) -- excluded
  giveCard(state, 'A301A', 'P1'); // 3Rから(元老院の支配LV1) -- excluded
  check('Normal (1R) cards count at LV1 and LV2; 2R/3R special-shop cards do not', executor.evalMetric(state, index, 'P1', EXTRA_D), 2);
}

// ---------------------------------------------------------------------------
// 22b. QST metrics for the 2026-11-02 QST rework: COST_TOTAL (Q002A, A/B/C/M printed COST, LV2 = only the
// current face), COST_TOTAL(M) (Q002B, monuments incl. 強化モニュメント, K counted), EXTRA_D_COUNT (Q001B,
// additional color dice only), NORMAL_CARD_COUNT (Q003B, 1R cards LV1/LV2, 1 each).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  giveCard(state, 'A004A', 'P1'); // 2A,B -> 3
  giveCard(state, 'A001B', 'P1'); // LV2 face 2A -> 2 (only the LV2 face, not LV1+LV2)
  giveCard(state, 'M003', 'P1'); // 2A,B -> 3 (2026-12-28 騎馬像 3A,B→2A,B)
  giveCard(state, 'M403', 'P1'); // COST nK -> n (〇も含める、データから読む)
  giveCard(state, 'M001', 'P1'); // no COST -> 0
  giveCard(state, 'CON001B', 'P1'); // 性格 -- never counted
  check('COST_TOTAL = every A/B/C/M card printed COST (3+2+3+晩餐会+0)', executor.evalMetric(state, index, 'P1', { name: 'COST_TOTAL', args: [] }), 8 + Number(String(require('../src/data-loader').getCardRow(index, 'M403').COST).replace('K', '')));
  check('COST_TOTAL(M) = monuments only, 強化モニュメント and K included (3+晩餐会+0)', executor.evalMetric(state, index, 'P1', { name: 'COST_TOTAL', args: ['M'] }), 3 + Number(String(require('../src/data-loader').getCardRow(index, 'M403').COST).replace('K', '')));
  check('NORMAL_CARD_COUNT = 1R A/B/C cards, LV2 counted once', executor.evalMetric(state, index, 'P1', { name: 'NORMAL_CARD_COUNT', args: [] }), 2);
  for (let i = 0; i < INITIAL_COLOR_DICE + 1; i++) player.dice.push(createDie(`c-${i}`, 'COLOR'));
  check('EXTRA_D_COUNT = additional color dice only (cards not added)', executor.evalMetric(state, index, 'P1', { name: 'EXTRA_D_COUNT', args: [] }), 1);
}

// ---------------------------------------------------------------------------
// 23. UNTAP_CHOICE(SELF,3) (2026-08-15, replacing what were then C004B/C005B/C006B/C007B/C008A/C008B's
// old UNTAP_ALL(SELF): "自分のカード3枚をアンタップにする"; briefly a weighted budget from 2026-08-17
// (started at weight 3, lowered to 2 on 2026-08-21) through 2026-09-04, where a 兆し-named card cost more
// of the budget than an ordinary card -- dropped entirely per user request: "アンタップ3枚 兆しカードも
// 関係なしに３枚選べるようにして". Every card now costs flat 1 of the budget regardless of type, so
// cmd.count really does mean "pick up to this many tapped cards", 兆し or not, no special-casing left.
// Tapped cards whose combined count is within the budget auto-untap immediately with no choice;
// otherwise an UNTAP_CHOICE pendingChoice is queued, and per user decision the player may pick fewer
// than the full budget (not forced to maximize it).
// ---------------------------------------------------------------------------
const UNTAP_CHOICE_3 = { type: 'UNTAP_CHOICE', scope: 'SELF', count: 3 };
{
  const state = freshState();
  const a = giveCard(state, 'A001A', 'P1');
  const b = giveCard(state, 'B001A', 'P1');
  const c = giveCard(state, 'C001A', 'P1');
  state.cards[a].tapped = true;
  state.cards[b].tapped = true;
  state.cards[c].tapped = false;
  const result = executor.runCommand(state, index, { playerId: 'P1' }, UNTAP_CHOICE_3);
  check('runCommand succeeds with 2 tapped cards (2 <= budget 3)', result.success, true);
  check('Both tapped cards auto-untap immediately', [state.cards[a].tapped, state.cards[b].tapped], [false, false]);
  check('No pendingChoice was created', state.pendingChoices.length, 0);
}
{
  const state = freshState();
  const ids = ['A001A', 'B001A', 'C001A', 'A002A'].map((faceId) => giveCard(state, faceId, 'P1'));
  for (const id of ids) state.cards[id].tapped = true; // 4 tapped cards -- exceeds budget 3
  const result = executor.runCommand(state, index, { playerId: 'P1' }, UNTAP_CHOICE_3);
  check('runCommand succeeds with 4 tapped cards (4 > budget 3)', result.success, true);
  check('None untap yet -- a choice is required first', ids.every((id) => state.cards[id].tapped === true), true);
  check('Exactly one UNTAP_CHOICE pendingChoice was queued', state.pendingChoices.filter((c) => c.kind === 'UNTAP_CHOICE').length, 1);
  const choice = state.pendingChoices.find((c) => c.kind === 'UNTAP_CHOICE');
  check('...candidates are exactly the 4 tapped physicalIds', [...choice.context.candidates].sort(), [...ids].sort());
  check('...count is 3', choice.context.count, 3);
  check('...every candidate weighs 1', ids.map((id) => choice.context.weights[id]), [1, 1, 1, 1]);

  const badId = executor.resolveUntapChoice(state, 'P1', [ids[0], ids[1], 'not-a-real-card']);
  check('resolveUntapChoice fails with an id not among the candidates', badId, { success: false, reason: 'INVALID_SELECTION' });
  const overBudget = executor.resolveUntapChoice(state, 'P1', ids); // 4 > budget 3
  check('resolveUntapChoice fails when the combined count exceeds the budget', overBudget, { success: false, reason: 'INVALID_SELECTION' });
  const empty = executor.resolveUntapChoice(state, 'P1', []);
  check('resolveUntapChoice fails with an empty selection', empty, { success: false, reason: 'INVALID_SELECTION' });
  const duplicate = executor.resolveUntapChoice(state, 'P1', [ids[0], ids[0]]);
  check('resolveUntapChoice fails with a duplicated id', duplicate, { success: false, reason: 'INVALID_SELECTION' });

  const partial = executor.resolveUntapChoice(state, 'P1', ids.slice(0, 2)); // 2 <= budget 3 -- under budget is fine
  check('resolveUntapChoice succeeds with only 2 of the 4 (free choice, not forced to max out the budget)', partial.success, true);
  check('...those 2 are now untapped', ids.slice(0, 2).every((id) => state.cards[id].tapped === false), true);
  check('...the other 2 (not picked) stay tapped', [ids[2], ids[3]].every((id) => state.cards[id].tapped === true), true);
  check('...the pendingChoice is gone', state.pendingChoices.filter((c) => c.kind === 'UNTAP_CHOICE').length, 0);

  const stale = executor.resolveUntapChoice(state, 'P1', ids.slice(0, 2));
  check('A second resolve attempt fails -- nothing left pending', stale, { success: false, reason: 'NO_PENDING_CHOICE' });
}
{
  // A tapped 兆しカード now costs the same flat 1 as any other card -- 3 of them together still
  // comfortably fit budget 3, auto-untapping with no choice at all (2026-09-04, confirming the
  // 兆し-specific surcharge is really gone, not just lowered again).
  const state = freshState();
  const omenA = giveCard(state, 'B004A', 'P1'); // 始まりの兆し
  const omenB = giveCard(state, 'B005A', 'P1'); // 革命の兆し
  const omenC = giveCard(state, 'B006A', 'P1'); // 移ろいの兆し
  state.cards[omenA].tapped = true;
  state.cards[omenB].tapped = true;
  state.cards[omenC].tapped = true;
  const result = executor.runCommand(state, index, { playerId: 'P1' }, UNTAP_CHOICE_3);
  check('runCommand succeeds with 3 tapped 兆しカード (3 <= budget 3, no surcharge)', result.success, true);
  check('All 3 兆しカード auto-untap immediately', [omenA, omenB, omenC].every((id) => state.cards[id].tapped === false), true);
  check('No pendingChoice was created', state.pendingChoices.length, 0);
}
{
  // 1 兆しカード + 3 ordinary tapped cards (4 total) exceeds budget 3 -- forces a choice, same as any
  // other 4-card case; the 兆しカード is freely selectable alongside 2 ordinary ones (1+1+1=3), not
  // forced out by some remaining surcharge.
  const state = freshState();
  const omen = giveCard(state, 'B202A', 'P1'); // 終わりの兆し
  const normal1 = giveCard(state, 'A001A', 'P1');
  const normal2 = giveCard(state, 'A002A', 'P1');
  const normal3 = giveCard(state, 'C001A', 'P1');
  for (const id of [omen, normal1, normal2, normal3]) state.cards[id].tapped = true;
  const result = executor.runCommand(state, index, { playerId: 'P1' }, UNTAP_CHOICE_3);
  check('runCommand succeeds with 兆し+3 normal tapped (4 > budget 3)', result.success, true);
  const choice = state.pendingChoices.find((c) => c.kind === 'UNTAP_CHOICE');
  check('A pendingChoice was queued', !!choice, true);
  check('...the 兆しカード weighs 1, same as an ordinary card', choice.context.weights[omen], 1);

  const withOmen = executor.resolveUntapChoice(state, 'P1', [omen, normal1, normal2]);
  check('Picking the 兆しカード plus 2 ordinary cards succeeds (1+1+1=3, exactly the budget)', withOmen.success, true);
  check('...the 兆しカード is untapped', state.cards[omen].tapped, false);
  check('...both picked ordinary cards are untapped', [state.cards[normal1].tapped, state.cards[normal2].tapped], [false, false]);
  check('...the unpicked ordinary card stays tapped', state.cards[normal3].tapped, true);
}
{
  // Regression (2026-08-22, found via tests/ai-game-runner.smoke.js going stuck forever): the "cheapest
  // candidate's weight exceeds the budget" auto-resolve path (now only reachable via a degenerate
  // count<1, since every real weight is flat 1) must still fire rather than queuing an unsatisfiable
  // pendingChoice -- resolveUntapChoice rejects an empty selection, and the human UI only ever offers a
  // confirm button once at least 1 card is selected, so a choice no non-empty pick could ever satisfy
  // would sit in state.pendingChoices forever, for a human and the AI driver alike.
  const state = freshState();
  const card = giveCard(state, 'A001A', 'P1');
  state.cards[card].tapped = true;
  const result = executor.runCommand(state, index, { playerId: 'P1' }, { type: 'UNTAP_CHOICE', scope: 'SELF', count: 0 });
  check('runCommand still succeeds (budget 0 < the only candidate\'s weight 1)', result.success, true);
  check('No pendingChoice is queued -- nothing could ever be picked', state.pendingChoices.length, 0);
  check('The card stays tapped (nothing untaps)', state.cards[card].tapped, true);
  check('canEndTurn is unaffected -- no unresolved choice to block it', executor.canEndTurn(state, index, 'P1').ok, true);
}
{
  // Regression (2026-08-20, per user bug report: "農夫を獲得した時アンタップするカードを選ばなくても進めて
  // しまう...他の操作（ダイス配置など）ができてしまう") -- canEndTurn used to ignore pendingChoices
  // entirely, so a player could end their turn (and, per main.js's matching UI fix, place dice/use free
  // actions/bare-TAP) while an UNTAP_CHOICE sat unresolved. C004A/旧農夫 was the original real-data vehicle
  // for this report; by 2026-08-24 no card in the data carries UNTAP_CHOICE at all any more (C004-C007/
  // C008A/C008B were all reworked away from it across two data edits that same day), so this now
  // constructs the command directly (same style as the runUntapChoice block above) rather than pinning
  // the regression to whichever real card happens to still carry it.
  const state = freshState();
  const ids = ['A001A', 'B001A', 'C001A', 'A002A'].map((faceId) => giveCard(state, faceId, 'P1'));
  for (const id of ids) state.cards[id].tapped = true; // weight 4 > budget 3 -- forces a real choice
  check('canEndTurn is fine with no pending choice yet (control)', executor.canEndTurn(state, index, 'P1').ok, true);
  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'UNTAP_CHOICE', scope: 'SELF', count: 3 });
  check('UNTAP_CHOICE(SELF,3) queued a real pendingChoice (budget 3 < weight 4)', state.pendingChoices.some((c) => c.kind === 'UNTAP_CHOICE'), true);
  const gate = executor.canEndTurn(state, index, 'P1');
  check('canEndTurn now blocks TURNEND while the choice is unresolved', gate.ok, false);
  check('...citing an UNTAP_CHOICE violation', gate.violations.some((v) => v.type === 'UNTAP_CHOICE'), true);
  const resolved = executor.resolveUntapChoice(state, 'P1', [ids[0]]); // weight 1, within budget
  check('Resolving the choice succeeds', resolved.success, true);
  check('canEndTurn allows TURNEND again once resolved', executor.canEndTurn(state, index, 'P1').ok, true);
}

// ---------------------------------------------------------------------------
// UNTAP_ALL(SELF) excludes 兆し-named cards (2026-08-28, per user request: "王女 聖女のUNTAP_ALL(SELF)
// 兆しカード以外に設定お願いします" -- matching what 王女LV1/LV2(C301A/C301B) and 聖女LV2(C202B)'s own
// INST text has always claimed ("カードをすべてアンタップする\n兆しカード以外") but this command never
// actually enforced until now). B004A/始まりの兆し stands in for any 兆し card (matched by NAME, same
// resilience-to-reorg reasoning as untapChoiceWeight's own doc).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const signId = giveCard(state, 'B004A', 'P1'); // 始まりの兆しLV1
  const plainId = giveCard(state, 'A001A', 'P1');
  state.cards[signId].tapped = true;
  state.cards[plainId].tapped = true;
  executor.runCommand(state, index, { playerId: 'P1' }, { type: 'UNTAP_ALL', scope: 'SELF' });
  check('UNTAP_ALL(SELF) leaves a 兆し-named card tapped', state.cards[signId].tapped, true);
  check('...but untaps every other owned card', state.cards[plainId].tapped, false);
}

// ---------------------------------------------------------------------------
// colorConvertLastTurnAmount / 色欲(CON001B)'s round-end all-Z->K conversion (2026-09-26, per user's
// ability redesign request -- replaces the old plain TURNEND=FORCE_CONVERT(Z,K,1), now cleared from
// CON001B's own TURNEND column). Bespoke: fires a VARIABLE amount (all currently-held Z, not a fixed 1)
// and only on this player's own LAST turn of the round (no COLOR die left unplaced).
// ---------------------------------------------------------------------------
{
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  player.resources.Z = 3;
  check('0 without 色欲, even fully out of COLOR dice', executor.colorConvertLastTurnAmount(state, 'P1'), 0);

  giveCard(state, 'CON001B', 'P1'); // 色欲
  player.dice.push(createDie('unplaced', 'COLOR'));
  check('0 with 色欲 but a COLOR die still unplaced (not this player\'s last turn yet)', executor.colorConvertLastTurnAmount(state, 'P1'), 0);

  player.dice[0].placedMapId = 'MAP001'; // that same die placed -- now genuinely the last turn
  // Feature disabled (2026-10-17, per user request -- see executor.colorConvertLastTurnAmount's own doc,
  // kept commented out rather than deleted for an easy revert): expected 3 while the feature was live.
  check('All 3 Z would convert once every COLOR die is placed (feature disabled -- always 0)', executor.colorConvertLastTurnAmount(state, 'P1'), 0);

  player.resources.Z = 0;
  check('0 once Z itself is already empty, even on the last turn', executor.colorConvertLastTurnAmount(state, 'P1'), 0);
}
{
  // Bug fix regression (2026-10-04, per user report: "まれにラウンド終了時でないのにZ→Kが起こります" --
  // colorConvertLastTurnAmount used to check only COLOR dice, so a player with every COLOR die placed but
  // a WHITE die still unplaced (genuinely NOT their last turn this round yet) was wrongly treated as being
  // on their last turn.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  giveCard(state, 'CON001B', 'P1'); // 色欲
  player.resources.Z = 3;
  player.dice.push(createDie('unplaced-white', 'WHITE'));
  check('0 with 色欲, no COLOR die left, but a WHITE die still unplaced (not this player\'s last turn yet)', executor.colorConvertLastTurnAmount(state, 'P1'), 0);

  player.dice[0].placedMapId = 'MAP001'; // that WHITE die placed -- now genuinely the last turn
  // Feature disabled (2026-10-17) -- see the matching note a few tests up.
  check('All 3 Z would convert once every die (COLOR and WHITE) is placed (feature disabled -- always 0)', executor.colorConvertLastTurnAmount(state, 'P1'), 0);
}
{
  // applyTurnEnd actually performs the conversion when colorConvertLastTurnAmount says it should.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  giveCard(state, 'CON001B', 'P1');
  player.resources.Z = 4;
  player.resources.K = 1;
  executor.applyTurnEnd(state, index, 'P1'); // no COLOR dice at all -- already this player's last turn
  // Feature disabled (2026-10-17) -- see colorConvertLastTurnAmount's own doc. Z/K now stay exactly as
  // set above, untouched by applyTurnEnd.
  check('applyTurnEnd converts every Z into K on the last turn of the round (feature disabled -- no-op)', player.resources, { K: 1, A: 0, B: 0, C: 0, Z: 4, VP: 0, BZ: 0 });
}
{
  // ...but leaves Z untouched while a COLOR die is still unplaced.
  const state = freshState();
  const player = getPlayerRef(state, 'P1');
  giveCard(state, 'CON001B', 'P1');
  player.dice.push(createDie('unplaced', 'COLOR'));
  player.resources.Z = 4;
  player.resources.K = 1;
  executor.applyTurnEnd(state, index, 'P1');
  check('applyTurnEnd leaves Z untouched mid-round (a COLOR die is still unplaced)', player.resources, { K: 1, A: 0, B: 0, C: 0, Z: 4, VP: 0, BZ: 0 });
}

{
  // 巫女(JOB002) / パンとサーカス(B301) TURNEND (2026-11-07, per user data edit: TAP -> ターン終了時).
  const run = (faceId, k) => {
    const s = freshState();
    giveCard(s, faceId, 'P1');
    getPlayerRef(s, 'P1').resources.K = k;
    executor.applyTurnEnd(s, index, 'P1');
    const p = getPlayerRef(s, 'P1');
    return [p.resources.K, p.resources.B || 0, p.resources.VP || 0];
  };
  check('巫女 turn end with 〇3 gains 〇 (2026-12-29: 4以下→3以下)', run('JOB002', 3), [4, 0, 0]);
  // 2027-01-01: 3以下 -> 4以下 (エクセル「〇が4以下なら〇を得る 5以上なら〇2→青〇」)。
  check('巫女 turn end with 〇4 gains 〇', run('JOB002', 4), [5, 0, 0]);
  check('巫女 turn end with 〇5 pays 〇1 for 青〇', run('JOB002', 5), [4, 1, 0]);
  check('パンとサーカスLV1 turn end converts 〇 to VP', run('B301A', 3), [2, 0, 1]);
  check('パンとサーカスLV1 turn end with no 〇 does nothing', run('B301A', 0), [0, 0, 0]);
  check('パンとサーカスLV2 turn end converts 3〇 to 3VP (2026-12-16: 2個→3個)', run('B301B', 4), [1, 0, 3]);
  check('パンとサーカスLV2 turn end with 1〇 converts 1', run('B301B', 1), [0, 0, 1]);
}

{
  // 巫女とパンとサーカスの順番は持ち主が選ぶ (2026-12-13, per user「同時に起きる効果は持ち主が順番を選ぶ」)。
  const make = (k, bc = 'B301A') => {
    const s = freshState();
    giveCard(s, 'JOB002', 'P1');
    giveCard(s, bc, 'P1');
    getPlayerRef(s, 'P1').resources.K = k;
    return s;
  };
  const end = (s, anyPayFirst) => {
    if (anyPayFirst !== undefined) getPlayerRef(s, 'P1').turnEndAnyPayFirst = anyPayFirst;
    executor.applyTurnEnd(s, index, 'P1');
    const p = getPlayerRef(s, 'P1');
    return [p.resources.K, p.resources.B || 0, p.resources.VP || 0, 'turnEndAnyPayFirst' in p];
  };
  // 2027-01-01: 巫女が4以下になったので、順番で結果が変わるのは〇5の時 (巫女が先: 〇5→〇3青〇1→パンで〇2 / パンが先: 〇4→巫女で〇5)。
  check('巫女+パンとサーカス 〇5, default (巫女が先): 〇3 青〇1 1VP', end(make(5)), [3, 1, 1, false]);
  check('...巫女が先 explicitly: same', end(make(5), false), [3, 1, 1, false]);
  check('...パンとサーカスが先: 〇5 1VP (flag consumed)', end(make(5), true), [5, 0, 1, false]);
  const opts = executor.turnEndOrderOptions(make(5), index, 'P1');
  check('turnEndOrderOptions 〇5: differs', [opts.ordinaryFirst.K, opts.ordinaryFirst.B, opts.anyPayFirst.K, opts.anyPayFirst.B], [3, 1, 5, 0]);
  check('turnEndOrderOptions 〇4: same result -> null', executor.turnEndOrderOptions(make(4), index, 'P1'), null);
  check('turnEndOrderOptions 〇6: same result -> null', executor.turnEndOrderOptions(make(6), index, 'P1'), null);
  const s1 = make(4);
  executor.turnEndOrderOptions(s1, index, 'P1');
  check('turnEndOrderOptions does not change the real state', getPlayerRef(s1, 'P1').resources.K, 4);
  const solo = freshState();
  giveCard(solo, 'B301A', 'P1');
  getPlayerRef(solo, 'P1').resources.K = 5;
  check('turnEndOrderOptions without 巫女 -> null', executor.turnEndOrderOptions(solo, index, 'P1'), null);
  // 一長一短の時、AI・ナビはVPが同じなら資源の合計が多い方 (2026-12-21, バグ報告「巫女が先を進めてくるが逆では」)。
  const R = (K, B, VP) => ({ K, A: 0, B, C: 1, Z: 2, VP });
  check('turnEndOrderPreferred: same VP, 〇3 > 青〇1 -> パンとサーカスが先', executor.turnEndOrderPreferred({ ordinaryFirst: R(0, 1, 31), anyPayFirst: R(3, 0, 31) }), true);
  check('turnEndOrderPreferred: more VP wins', executor.turnEndOrderPreferred({ ordinaryFirst: R(0, 1, 32), anyPayFirst: R(3, 0, 31) }), false);
  check('turnEndOrderPreferred: same total -> null', executor.turnEndOrderPreferred({ ordinaryFirst: R(1, 1, 31), anyPayFirst: R(2, 0, 31) }), null);
  // 心配の-1VPも結果に入る (2026-12-21): 資源が全部0なら、パンとサーカスが先だと心配の判定で〇0 -> -1VP、巫女が先なら〇+1で避けられる。
  {
    const w = make(0);
    giveCard(w, 'CON006A', 'P1');
    const o = executor.turnEndOrderOptions(w, index, 'P1');
    check('心配+巫女+パンとサーカス 全部0: 巫女が先 VP0, パンとサーカスが先 -1VP', o && [o.ordinaryFirst.VP, o.anyPayFirst.VP], [1, -1]);
    check('...preferred: 巫女が先', executor.turnEndOrderPreferred(o), false);
  }
}

{
  // 暴食(CON006B, 〇MAX7)の上限はパンとサーカスの後 (2026-11-30, per user報告「パンとサーカスがあるから暴食発動しないはず」)。
  const run = (k, z, choice) => {
    const s = freshState();
    giveCard(s, 'CON006B', 'P1');
    giveCard(s, 'B301A', 'P1');
    const p = getPlayerRef(s, 'P1');
    p.resources.K = k;
    p.resources.Z = z;
    if (choice) p.anyPaymentChoice = choice;
    executor.applyTurnEnd(s, index, 'P1');
    return [p.resources.K, p.resources.Z, p.resources.VP || 0];
  };
  check('暴食+パンとサーカス 〇8: パンとサーカスで7になり暴食は発動しない', run(8, 15), [7, 15, 1]);
  check('暴食+パンとサーカス 〇9: パンとサーカスで8、暴食で7', run(9, 0), [7, 0, 1]);
  check('暴食+パンとサーカス 〇8を人脈で払う: 暴食で7', run(8, 15, { Z: 1 }), [7, 14, 1]);
}

{
  // 赤〇/青〇/黄〇の使用料 (2026-11-09, per user「使用料 変更しました」+ 回答): その資源 -> Z -> (赤〇なら権力者は〇)、
  // 足りない1つにつき-1VP、ターン終了は止めない。回収はその資源のまま。
  const feeState = (res, extra) => {
    const s = freshState();
    s.players.push(createPlayer('P2', 'Bob'));
    s.maps['MAP004'] = createMapState('MAP004', 'AREA004C');
    s.maps['MAP004'].feeOwnerId = 'P2';
    const p = getPlayerRef(s, 'P1');
    Object.assign(p.resources, res);
    p.pendingFee = { mapId: 'MAP004', resource: 'B', amount: 2 };
    if (extra) extra(s, p);
    return s;
  };
  const after = (s) => { const p = getPlayerRef(s, 'P1'); return [p.resources.B || 0, p.resources.Z || 0, p.resources.K || 0, p.resources.VP || 0]; };
  let s = feeState({ B: 3, Z: 1, K: 5 });
  executor.applyTurnEnd(s, index, 'P1');
  check('B fee 2 paid from B first', after(s), [1, 1, 5, 0]);
  s = feeState({ B: 1, Z: 1, K: 5 });
  executor.applyTurnEnd(s, index, 'P1');
  check('B fee: missing B covered by Z', after(s), [0, 0, 5, 0]);
  s = feeState({ B: 0, Z: 0, K: 5, A: 3 });
  check('B fee short does not block turn end', executor.canEndTurn(s, index, 'P1').ok, true);
  executor.applyTurnEnd(s, index, 'P1');
  check('B fee short: -1VP per missing, K untouched', after(s), [0, 0, 5, -2]);
  check('...map banks the fee as B', [s.maps.MAP004.accumulatedFee, s.maps.MAP004.accumulatedFeeResource], [2, 'B']);
  const collected = executor.collectUsageFee(s, index, { playerId: 'P2' }, 'MAP004');
  check('Owner collects the fee as B', [collected.resource, getPlayerRef(s, 'P2').resources.B], ['B', 2]);
  s = feeState({ K: 5 }, (st, p) => {
    p.pendingFee = { mapId: 'MAP004', resource: 'A', amount: 2 };
    p.jobCardId = giveCard(st, 'JOB005', 'P1');
  });
  executor.applyTurnEnd(s, index, 'P1');
  check('A fee: 権力者 pays with 〇', [getPlayerRef(s, 'P1').resources.K, getPlayerRef(s, 'P1').resources.VP || 0], [3, 0]);
  s = feeState({ A: 3, B: 1 }, (st, p) => {
    p.pendingFee = { mapId: 'MAP004', resource: 'B', amount: 2 };
    p.jobCardId = giveCard(st, 'JOB005', 'P1');
  });
  executor.applyTurnEnd(s, index, 'P1');
  check('B fee: 権力者 pays with 赤〇 too', [getPlayerRef(s, 'P1').resources.A, getPlayerRef(s, 'P1').resources.B, getPlayerRef(s, 'P1').resources.VP || 0], [2, 0, 0]);
}
{
  // 2026-12-09 上位互換の払い方: 〇 < 赤青黄 < Z、権力者は 〇 < 青黄 < 赤・Z (2027-01-02)。同じ段の別の色は比べない。
  const dom = executor.paymentRemainderDominates;
  check('dominance: B1 beats K1 (color > 〇)', dom({ K: 11, B: 2 }, { K: 12, B: 1 }, false), true);
  check('dominance: K1 does not beat B1', dom({ K: 12, B: 1 }, { K: 11, B: 2 }, false), false);
  check('dominance: Z beats B', dom({ Z: 1, B: 0 }, { Z: 0, B: 1 }, false), true);
  check('dominance: A vs B not comparable (non-権力者)', [dom({ A: 1 }, { B: 1 }, false), dom({ B: 1 }, { A: 1 }, false)], [false, false]);
  check('dominance: A vs B not comparable even with more left', dom({ A: 3 }, { B: 1 }, false), false);
  check('dominance: 権力者 A beats B', [dom({ A: 1 }, { B: 1 }, true), dom({ B: 1 }, { A: 1 }, true)], [true, false]);
  check('dominance: 権力者 A beats K, A vs Z not comparable', [dom({ A: 1 }, { K: 1 }, true), dom({ A: 1 }, { Z: 1 }, true), dom({ Z: 1 }, { A: 1 }, true)], [true, false, false]);
  check('dominance: same remainder is not dominance', dom({ K: 1 }, { K: 1 }, false), false);
  check('dominance: needs VP etc. >=', dom({ B: 2, VP: 0 }, { K: 1, VP: 1 }, false), false);
}

// ---------------------------------------------------------------------------
// VPの使用料 (2026-12-28, 孤児院LV1=VP・LV2=2VP): VPから直接減らす(人脈では払えない、マイナスになる)、エリアにたまって
// 支配している人がVPのまま回収する。
// ---------------------------------------------------------------------------
{
  const board = require('../src/board');
  check('parseFee reads VP', board.parseFee('VP'), { resource: 'VP', amount: 1 });
  check('parseFee reads 2VP', board.parseFee('2VP'), { resource: 'VP', amount: 2 });
  const state = freshState();
  state.players.push(require('../src/game-state').createPlayer('P2', 'Bob'));
  state.maps['MAP001'] = createMapState('MAP001', 'AREA010C');
  state.maps['MAP001'].feeOwnerId = 'P1';
  const p2 = getPlayerRef(state, 'P2');
  p2.resources.VP = 1;
  p2.resources.Z = 3;
  p2.pendingFee = { mapId: 'MAP001', resource: 'VP', amount: 2 };
  check('VP fee plan pays VP only (no Z), no shortfall', executor.planPendingFeePayment(state, index, p2), { amount: 2, resource: 'VP', pay: { VP: 2 }, shortfall: 0 });
  executor.applyTurnEnd(state, index, 'P2');
  check('VP fee: payer VP goes 1 -> -1, Z untouched', [p2.resources.VP, p2.resources.Z], [-1, 3]);
  check('VP fee accumulates on the map as VP', [state.maps['MAP001'].accumulatedFee, state.maps['MAP001'].accumulatedFeeResource], [2, 'VP']);
  const collected = executor.collectUsageFee(state, index, { playerId: 'P1' }, 'MAP001');
  check('Owner collects the VP fee as VP', [collected.resource, collected.amount, getPlayerRef(state, 'P1').resources.VP || 0], ['VP', 2, 2]);
}

console.log(`\n${passCount} passed, ${failCount} failed`);
process.exit(failCount > 0 ? 1 : 0);
