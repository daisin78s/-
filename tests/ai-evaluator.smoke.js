/**
 * Smoke test for src/ai/evaluator.js against real data. Expected numbers below are pulled straight
 * from the current "評価値" sheet (see ai-eval-table.smoke.js) plus each card's own printed VP column,
 * not re-derived independently -- if the sheet changes these must be re-checked, same as any other
 * data-driven test in this project.
 * Run: node tests/ai-evaluator.smoke.js
 */

'use strict';

const { COURTIER_TEST_ID, withCourtierTestRow } = require('./courtier-test-row'); // 宮廷人はテストの中だけ(courtier-test-row.js参照)

const path = require('path');
const { loadGameData, buildDataIndex } = require('../src/data-loader');
const { createEmptyGameState, createPlayer, createDie, createCardInstance, createMapState } = require('../src/game-state');
const { buildEvalTable, resourceHoldingValue } = require('../src/ai/eval-table');
const { Evaluator } = require('../src/ai/evaluator');

const raw = withCourtierTestRow(loadGameData(path.join(__dirname, '..', 'data', 'game.json')));
const index = buildDataIndex(raw);
// CON005B used to carry TURNEND=RESOURCE_TOTAL_LIMIT((A,B,C),7) before the 2026-08-13 CON rewrite (all
// new sin-themed names/abilities); no real card in the current dataset has RESOURCE_TOTAL_LIMIT at all
// anymore, so this patches a synthetic copy of it back onto CON005B's row (every other field left
// as-is) purely so the lockout-penalty tests below can keep exercising that still-real, still-used
// generic engine mechanism against an actual ownable card id.
index.byId.set('CON005B', { sheet: 'CON', row: { ...index.byId.get('CON005B').row, TURNEND: 'RESOURCE_TOTAL_LIMIT((A,B,C),7)' } });
// 評価値ALL (2026-10-30, replaces 評価値_CON/評価値_JOB for conBuildAware -- see eval-all.js): its real cells are
// rewritten automatically from the カード相性 data every 500 進化AI games, so the conBuildAware tests below
// run against a fixed synthetic sheet instead of pinning whatever the real one holds today. Only the
// cells listed here are non-blank.
raw['評価値ALL'] = [
  { NAME: 'D1', 憤怒: -7 },
  { NAME: 'D2', 憤怒: -11 }, // 2026-11-24: 追加色ダイスは数ごと(D1/D2/D3)の1マス
  { NAME: '天文学', 憤怒: -100 },
  { NAME: '訓練場の支配', 基礎学問: 25 }, // one triangle only -- read symmetrically
  { NAME: '道化師', 訓練場の支配: 12 },
];
// 評価値ALL_LV も進化AIが自動で書きかえるので、ここでは空にする (2026-12-16: 訓練場の支配LV2の数がLV1の組み合わせに混ざってテストがずれた)。
raw['評価値ALL_LV'] = [];
// monument-incentive.js's COMBO_TARGETS rows (2026-09-03, per user request: "大いなる導きLV2 や 運命の
// 導きLV1 2 宮廷人 などの複合でもAIが判断できるように") don't exist in the real 評価値_戦略 sheet yet (the
// user still needs to add them in game.xlsx with real per-round point values) -- synthetic placeholder
// rows patched in here (same pattern as 評価値_CON's own patch just above) purely so the combo tests below
// can exercise the new reachability logic against a real, nonzero incentive value.
for (const name of ['複合ダイス強化で水道橋を獲得', '複合ダイス強化でティトゥス凱旋門を獲得', '複合ダイス強化でトラヤヌス騎馬像を獲得', '複合ダイス強化でオスティア灯台を獲得', '複合ダイス強化で黄金宮殿を獲得', '複合ダイス強化でテルマエ（公衆浴場）を獲得']) {
  raw['評価値_戦略'].push({ NAME: name, '1R': '', '2R': '', '3R': '', '4R': 999 });
}
// モニュメント確保ボーナス・聖女王女ラウンドタップ相性・晩餐会食料生産相性・元老院支配拡張相性の行は、2026-12-06に評価値シートから
// 消した(ALL*ALLで役目を終えた)ので、ここで値を入れる準備もやめた。
const evalTable = buildEvalTable(raw);
// 「LVアップの見込み」(2026-11-30)はこのファイルの古いテスト(カード1枚の値だけを見る)では0にし、下の専用テストで確かめる。
const lvupRates = [1, 2, 3, 4].map((r) => [evalTable[r]['LVアップ見込み'], evalTable[r]['LVアップ見込み資源']]);
for (const r of [1, 2, 3, 4]) { evalTable[r]['LVアップ見込み'] = 0; evalTable[r]['LVアップ見込み資源'] = 0; }
// 「残りダイス」(2026-12-03)も古いテストでは0にし、下の専用テストで確かめる。
const remainingDiceRates = [1, 2, 3, 4].map((r) => evalTable[r]['残りダイス']);
for (const r of [1, 2, 3, 4]) evalTable[r]['残りダイス'] = 0;
// 〇・赤〇・青〇・黄〇・人脈は「何個持っているか」の段の表で数える (2026-11-30, eval-table.jsのresourceHoldingValue)。
const hv = (round, resource, count) => resourceHoldingValue(evalTable, round, resource, count);
const evaluator = new Evaluator(index, evalTable);
// A/B/Cカード1枚の点 = 評価値 + カードのVP欄 × VPの重み (evaluator.js と同じ。2026-12-24: 通常カードLV1にもVPが付いたので)
const { getCardRow } = require('../src/data-loader');
const cv = (round, id) => (evalTable[round][id] || 0) + (Number(getCardRow(index, id).VP) || 0) * evalTable[round].VP;
const evaluatorQstAware = new Evaluator(index, evalTable, { qstAware: true }); // see AI LV3's own doc in main.js
const evaluatorConBuildAware = new Evaluator(index, evalTable, { conBuildAware: true }); // see AI LV4's own doc in main.js
const evaluatorMonumentIncentiveAware = new Evaluator(index, evalTable, { monumentIncentiveAware: true }); // see AI LV4's own doc in main.js

let passCount = 0;
let failCount = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`, ok ? '' : `expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  if (ok) passCount++; else failCount++;
}

function freshState(round) {
  const state = createEmptyGameState('evaluator-smoke');
  state.round = round;
  const p1 = createPlayer('P1', 'Alice');
  state.players.push(p1);
  return state;
}

// ---------------------------------------------------------------------------
// Base resources + unplaced dice, round 1: K=3, A=5, VP=1, D=50, wD=10 per the current sheet
// (VP's own round-1 weight was lowered from 10 to 1, 2026-09-02, per user request).
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  const p1 = state.players[0];
  p1.resources.K = 2;
  p1.resources.A = 1;
  p1.resources.VP = 1;
  const colorDie = createDie('d1', 'COLOR');
  const whiteDie = createDie('d2', 'WHITE');
  p1.dice.push(colorDie, whiteDie);

  const expected = hv(1, 'K', 2 + 2 * 3) + hv(1, 'A', 1) + 1 * evalTable[1].VP + 1 * evalTable[1].D + 1 * evalTable[1].wD; // 〇(手持ち2 + 残した色・白ダイスの〇3×2、2026-11-30から足して段の表で) + A + VP + 色ダイスの数×D + 白ダイスの数×wD
  check('Score sums resources + unplaced dice using round-1 eval-table weights', evaluator.score(state, 'P1'), expected);
}

// ---------------------------------------------------------------------------
// A passed color die (2026-08-03, see board.passDie) scores at v('K')*3, not the full v('D') --
// found via a real game trace (AI chose PASS_DIE 13 times vs PLACE_DIE once in one round): leaving a
// passed die at the full round-1 'D' weight (originally 40, now 50) made passing score *better* than
// almost any real placement (turn-flow.endRound's actual guaranteed payout for an unused color die is
// only 3K, i.e. v('K')*3 = 9), so the AI defaulted to passing instead of playing. White dice have no
// such guaranteed round-end conversion (only color dice do, see endRound's own code), so a passed wD
// keeps the normal 'wD' weight, unlike a passed color die.
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  const p1 = state.players[0];
  const unplacedDie = createDie('d1', 'COLOR');
  const passedDie = createDie('d2', 'COLOR');
  passedDie.passed = true;
  p1.dice.push(unplacedDie, passedDie);
  const expected = 1 * evalTable[1].D + hv(1, 'K', 2 * 3); // パスしていない色ダイスだけ×D + 置いていない/パスした色ダイスどちらも〇3 (2026-11-26 Ver.1.1743)
  check('A passed color die scores at its guaranteed round-end 3K value, not the full unplaced D weight', evaluator.score(state, 'P1'), expected);
}
{
  const state = freshState(1);
  const p1 = state.players[0];
  const passedWhiteDie = createDie('d1', 'WHITE');
  passedWhiteDie.passed = true;
  p1.dice.push(passedWhiteDie);
  check('A passed white die (R1-R3) is wD + 3K: it carries over to next round as one more main action (2026-11-26 Ver.1.1744)', evaluator.score(state, 'P1'), evalTable[1].wD + hv(1, 'K', 3));
}

// ---------------------------------------------------------------------------
// A placed die contributes nothing (only *unplaced* dice count toward "value of holding one").
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  const p1 = state.players[0];
  const placedDie = createDie('d1', 'COLOR');
  placedDie.placedMapId = 'MAP001';
  p1.dice.push(placedDie);
  check('A placed color die still counts D (it comes back next round) but not the round-end 3K (2026-11-26)', evaluator.score(state, 'P1'), evalTable[1].D);
}

// ---------------------------------------------------------------------------
// Owned cards: A001A contributes exactly its own eval-table value (compared dynamically via evalTable[]
// below, not a hardcoded literal, since tools/ga_train.js-evolved genomes -- see 2026-09-14's adoption --
// legitimately change every one of these numbers; a hardcoded number here would need re-checking on every
// such swap). M001 (printed VP 4) contributes its own eval-table value PLUS 4 * VP-weight(round 2), not
// just the raw VP count -- checked at round 2 rather than round 1 (2026-09-02) since round 1's VP-weight
// is small enough that "VP-weight" and "raw VP count" could become numerically indistinguishable there.
// ---------------------------------------------------------------------------
function giveCard(state, faceId, playerId) {
  const inst = createCardInstance(faceId);
  inst.ownerId = playerId;
  state.cards[inst.physicalId] = inst;
  state.players.find((p) => p.id === playerId).ownedCardPhysicalIds.push(inst.physicalId);
  return inst;
}
{
  // A201A (孤児院) rather than A001A -- 2026-09-14: A001A is now also affected by the
  // FEE_OPPORTUNITY_GROUP_B bonus (see evaluator.js's own doc), which would muddy this test's own basic
  // "an owned card contributes its plain eval-table value" intent. A201A sits in neither that group nor
  // any of the other synergy sets in this file (SAME_ROLE_GROUP_A/B, FARM/SENATE_SYNERGY_FACE_IDS), so it
  // stays a clean baseline card unaffected by any of them.
  const state = freshState(1);
  giveCard(state, 'A201A', 'P1');
  check('Owned A201A contributes exactly its eval-table value', evaluator.score(state, 'P1'), evalTable[1].A201A);
}
{
  const state = freshState(2);
  giveCard(state, 'M001', 'P1');
  check('Owned M001 contributes its own eval-table value PLUS its printed VP * VP-weight, not the raw VP count', evaluator.score(state, 'P1'), (evalTable[2].M001 || 0) + (require('../src/data-loader').getCardRow(index, 'M001').VP) * evalTable[2].VP);
}

// ---------------------------------------------------------------------------
// 訓練場の支配 (A202A/A202B) timing tax (2026-09-14, per user report: watching a replay, the AI grabbed
// this in round 2 with its very last die, unable to use the newly-unlocked AREA007 slot at all that round
// -- see evaluator.js's own doc on why a flat -100 was added). totalColorDiceCount deliberately kept below
// 4 in most of these (0 here) so the -1000 "don't bother past 4" penalty doesn't confound the timing-tax
// check on its own -- the +1000 "go get it at exactly 3" bonus this originally stacked with was removed
// the same day, per a follow-up user request, once this narrower timing tax turned out to be the fix that
// actually mattered.
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  giveCard(state, 'A202A', 'P1'); // 0 color dice at all -- below the -1000 penalty's own >=4 threshold, dice.every() on [] is vacuously true
  check('Owning A202A with literally no dice this round (can\'t place on the new slot) applies the -100 timing tax', evaluator.score(state, 'P1'), evalTable[1].A202A - 100);
}
{
  const state = freshState(1);
  giveCard(state, 'A202A', 'P1');
  state.players[0].dice.push(createDie('d1', 'COLOR')); // unplaced, unpassed -- still has a die to spend this round
  // The unplaced die itself contributes its own 'D'-weight score too (see the unplacedColor line just
  // above this whole block in evaluator.js) -- unrelated to A202, just an unavoidable side effect of
  // giving this player a die at all to prove one is available.
  check('Owning A202A with an unplaced die left does NOT apply the timing tax', evaluator.score(state, 'P1'), evalTable[1].A202A + evalTable[1].D + hv(1, 'K', 3));
}
{
  const state = freshState(1);
  giveCard(state, 'A202A', 'P1');
  const placed1 = createDie('d1', 'COLOR');
  placed1.placedMapId = 'MAP001';
  const placed2 = createDie('d2', 'COLOR');
  placed2.placedMapId = 'MAP001';
  state.players[0].dice.push(placed1, placed2); // both already placed (not merely passed -- see the
  // passedColor-vs-placed distinction just above) -- neither the unplacedColor nor passedColor lines add
  // anything for these, keeping this case a clean isolated check of just the timing tax.
  check('Owning A202A with every die already placed applies the timing tax the same way', evaluator.score(state, 'P1'), evalTable[1].A202A - 100 + 2 * evalTable[1].D);
}
{
  // totalColorDiceCount===3 no longer means anything special on its own (the +1000 "go get it" bonus at
  // exactly this count was removed) -- only the timing tax applies here, same as any other count below 4.
  const state = freshState(1);
  giveCard(state, 'A202A', 'P1');
  for (let i = 0; i < 3; i++) {
    const d = createDie(`d${i}`, 'COLOR');
    d.placedMapId = 'MAP001'; // all 3 placed -- 0 unplaced (the -100 tax fires), still under the -1000 penalty's own >=4 threshold
    state.players[0].dice.push(d);
  }
  check('3 total color dice (all placed) no longer gets any special bonus -- just the plain timing tax', evaluator.score(state, 'P1'), evalTable[1].A202A - 100 + 3 * evalTable[1].D);
}
{
  const state = freshState(1);
  giveCard(state, 'A202A', 'P1');
  state.players[0].trainingGroundDominationOk = false; // acquired at/past the threshold (see below) -- watermark set explicitly since giveCard bypasses board.resolveBuildNew's own real hook
  for (let i = 0; i < 4; i++) {
    const d = createDie(`d${i}`, 'COLOR');
    d.placedMapId = 'MAP001'; // all 4 placed -- totalColorDiceCount>=4 (the -1000 penalty) AND 0 unplaced (the -100 tax) at once
    state.players[0].dice.push(d);
  }
  check('The -1000 domination penalty and -100 timing tax stack independently at 4+ color dice', evaluator.score(state, 'P1'), evalTable[1].A202A - 1000 - 100 + 4 * evalTable[1].D);
}
// 2026-09-17 fix (per user bug report watching AI LV5): the -1000 penalty must NOT re-fire just because
// the player's CURRENT dice count is now >=4, if trainingGroundDominationOk was set true at the real
// moment of acquisition (i.e. this player used 訓練場's own effect to legitimately grow past the
// threshold afterward) -- that's the card's entire purpose, not a mistake. See PlayerState's own doc and
// board.resolveBuildNew for where the real watermark gets set (the next block tests that hook directly).
{
  const state = freshState(1);
  giveCard(state, 'A202A', 'P1');
  state.players[0].trainingGroundDominationOk = true; // acquired while under the threshold
  for (let i = 0; i < 4; i++) {
    const d = createDie(`d${i}`, 'COLOR');
    d.placedMapId = 'MAP001'; // now at 4 total color dice, presumably via 訓練場's own ADD(D) -- no penalty
    state.players[0].dice.push(d);
  }
  check('No -1000 penalty when dice grew past the threshold AFTER a legitimate acquisition (trainingGroundDominationOk:true)', evaluator.score(state, 'P1'), evalTable[1].A202A - 100 + 4 * evalTable[1].D);
}

// ---------------------------------------------------------------------------
// Same-role redundancy penalty (2026-09-14, per user report: watching a 3Rから replay, the AI kept
// acquiring multiple cards doing "the same job" -- see evaluator.js's own SAME_ROLE_GROUP_A/B doc for the
// exact groups/amounts, confirmed with the user card by card). A004/A005 (小麦畑/農園) happen to ALSO be
// in the pre-existing FARM_SYNERGY_FACE_IDS set (see that const's own doc, unrelated to this feature) --
// owning either one, with M401/晩餐会 not yet in `state.cards` at all (freshState never adds it, which
// this file's own banquetHallUnclaimed check treats the same as "still in the shop, unclaimed"), credits
// that separate +v('晩餐会食料生産相性') bonus once regardless of how many qualifying cards are owned --
// included below wherever 小麦畑/農園 appears, to keep each check an exact match rather than an
// approximation. A004/A005/A001 are ALSO members of FEE_OPPORTUNITY_GROUP_A/B (see that const's own doc,
// a separate 2026-09-14 feature) -- `dominate` below stands in for the real ONCE-effect's
// `map.feeOwnerId = playerId` assignment (see executor.js) that a real BUILD of one of these cards always
// does but this file's own bare `giveCard` helper does not, so these redundancy-penalty checks can claim
// every relevant map up front and stay a clean, isolated test of JUST the redundancy penalty -- see the
// FEE_OPPORTUNITY tests further below for that other feature's own dedicated coverage. A round() step
// guards every check here against harmless float-summation-order noise (this file's own established fix
// for the same class of issue elsewhere, e.g. its M001/CON001B checks).
// ---------------------------------------------------------------------------
function round6(n) { return Math.round(n * 1e6) / 1e6; }
function dominate(state, mapId, playerId) {
  state.maps[mapId] = createMapState(mapId, `${mapId.replace('MAP', 'AREA')}B`);
  state.maps[mapId].feeOwnerId = playerId;
}
{
  // dominate(MAP002) here claims 農園's own map (by this same player, doesn't matter who) -- the
  // FEE_OPPORTUNITY check for 小麦畑 looks at the OTHER member's map, not its own, so this is what's
  // actually needed to keep this an isolated check of JUST the redundancy penalty (see the dedicated
  // FEE_OPPORTUNITY tests further below for that other feature's own coverage of "still unclaimed").
  const state = freshState(1);
  giveCard(state, 'A004A', 'P1'); // alone -- no redundancy yet, but still trips the farm synergy
  dominate(state, 'MAP002', 'P1');
  check('A single GROUP_A card (小麦畑) alone gets no redundancy penalty', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A004A')));
}
{
  const state = freshState(1);
  giveCard(state, 'A004A', 'P1'); // 小麦畑
  giveCard(state, 'A005A', 'P1'); // 農園 -- 2nd GROUP_A member
  dominate(state, 'MAP001', 'P1');
  dominate(state, 'MAP002', 'P1');
  check('小麦畑 + 農園: no redundancy penalty any more (removed 2026-12-02)', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A004A') + cv(1, 'A005A')));
}
{
  const state = freshState(1);
  giveCard(state, 'A004A', 'P1'); // 小麦畑
  giveCard(state, 'A005A', 'P1'); // 農園
  giveCard(state, 'A006A', 'P1'); // 歓楽街 -- 3rd GROUP_A member (not itself farm-synergy, nor in any FEE_OPPORTUNITY group)
  dominate(state, 'MAP001', 'P1');
  dominate(state, 'MAP002', 'P1');
  check('小麦畑 + 農園 + 歓楽街: no redundancy penalty any more', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A004A') + cv(1, 'A005A') + cv(1, 'A006A')));
}
{
  const state = freshState(1);
  giveCard(state, 'C001A', 'P1'); // 代官
  giveCard(state, 'C002A', 'P1'); // 修道士 -- 2nd GROUP_B member (neither is in any FEE_OPPORTUNITY group)
  check('代官 + 修道士: no redundancy penalty any more', round6(evaluator.score(state, 'P1')), round6(cv(1, 'C001A') + cv(1, 'C002A')));
}
{
  // 歓楽街(A006) sits in BOTH groups (per user confirmation "歓楽街は両方です") -- owning it alongside one
  // member of EACH group should charge both groups' own penalty independently, not just once overall.
  const state = freshState(1);
  giveCard(state, 'A006A', 'P1'); // 歓楽街 -- in both GROUP_A and GROUP_B, but no FEE_OPPORTUNITY group
  giveCard(state, 'A004A', 'P1'); // 小麦畑 -- makes GROUP_A have 2 members (歓楽街 + 小麦畑), also farm-synergy
  giveCard(state, 'A001A', 'P1'); // 城下町 -- makes GROUP_B have 2 members (歓楽街 + 城下町)
  dominate(state, 'MAP002', 'P1'); // 農園's map -- neutralizes 小麦畑's own FEE_OPPORTUNITY_GROUP_A check
  dominate(state, 'MAP004', 'P1'); // 大聖堂's map -- neutralizes 城下町's own FEE_OPPORTUNITY_GROUP_B check
  check('歓楽街 + 小麦畑 + 城下町: no redundancy penalty any more', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A006A') + cv(1, 'A004A') + cv(1, 'A001A')));
}
{
  // A202(訓練場)/A201(孤児院)/A301(元老院) are deliberately excluded from both groups. An unplaced die is
  // given here purely to keep A202's own OWN -100 timing tax (see its own block above) from firing, so
  // this stays a clean isolated check of just the redundancy penalty (or lack of one).
  const state = freshState(1);
  giveCard(state, 'A004A', 'P1'); // 小麦畑 (GROUP_A, also farm-synergy)
  giveCard(state, 'A202A', 'P1'); // 訓練場 -- NOT in any group
  dominate(state, 'MAP002', 'P1'); // 農園's map -- neutralizes 小麦畑's own FEE_OPPORTUNITY_GROUP_A check
  state.players[0].dice.push(createDie('d1', 'COLOR'));
  check('訓練場 owned alongside a GROUP_A card triggers no redundancy penalty at all', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A004A') + cv(1, 'A202A') + evalTable[1].D + hv(1, 'K', 3)));
}
{
  // 旧「兆し重複ペナルティ」(B004-B006) は外した (2026-12-01): 交渉術・研究・土木技術を何枚持ってもペナルティなし。
  const state = freshState(1);
  giveCard(state, 'B004A', 'P1'); // 交渉術
  giveCard(state, 'B005A', 'P1'); // 研究
  giveCard(state, 'B006A', 'P1'); // 土木技術
  check('交渉術 + 研究 + 土木技術 get no redundancy penalty', round6(evaluator.score(state, 'P1')), round6(cv(1, 'B004A') + cv(1, 'B005A') + cv(1, 'B006A')));
}

// ---------------------------------------------------------------------------
// Unclaimed-fee-opportunity bonus (2026-09-14, per user follow-up -- see evaluator.js's own
// FEE_OPPORTUNITY_GROUP_A/B doc for the exact groups/reasoning, worked through with the user's own worked
// example about 小麦畑/農園's usage-fee traffic).
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  giveCard(state, 'A004A', 'P1'); // 小麦畑, sibling 農園(MAP002) never claimed by anyone in this state
  dominate(state, 'MAP001', 'P1'); // 小麦畑's own map -- doesn't disqualify ITS OWN bonus, only checks OTHERS
  check('Owning 小麦畑 while 農園 remains unclaimed: no fee-opportunity bonus any more (2026-12-06: ALL*ALLで役目を終えて外した)', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A004A')));
}
{
  const state = freshState(2);
  const p2 = createPlayer('P2', 'Bob');
  state.players.push(p2);
  giveCard(state, 'A004A', 'P1'); // 小麦畑
  dominate(state, 'MAP001', 'P1');
  dominate(state, 'MAP002', 'P2'); // 農園 already claimed by an OPPONENT -- the +20 window has closed
  check('Owning 小麦畑 once an OPPONENT has already claimed 農園 credits no bonus', round6(evaluator.score(state, 'P1')), round6(evalTable[2].A004A));
}
{
  // Owning BOTH closes the window on itself too (each one's own "is the OTHER still open" check fails,
  // since the player's own 2nd acquisition also counts as "claimed") -- consistent with the redundancy
  // penalty above already discouraging this same double-acquisition.
  const state = freshState(1);
  giveCard(state, 'A004A', 'P1');
  giveCard(state, 'A005A', 'P1');
  dominate(state, 'MAP001', 'P1');
  dominate(state, 'MAP002', 'P1');
  check('Owning BOTH 小麦畑 and 農園 credits no fee-opportunity bonus for either (self-cannibalized)', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A004A') + cv(1, 'A005A')));
}
{
  // 3-member group: owning one requires BOTH others to still be unclaimed, not just one of them. Note
  // dominating MAP004 here does NOT also give P1 the A002A card itself -- feeOwnerId and card ownership
  // are tracked independently (a real BUILD always sets both together, but this test only needs the map
  // side to exercise the "other member already claimed" check).
  const state = freshState(1);
  giveCard(state, 'A001A', 'P1'); // 城下町
  dominate(state, 'MAP003', 'P1');
  dominate(state, 'MAP004', 'P1'); // 大聖堂's map already claimed -- ギルド alone being open isn't enough
  check('城下町 owned with only ONE of the other 2 GROUP_B members unclaimed credits no bonus', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A001A')));
}
{
  const state = freshState(1);
  giveCard(state, 'A001A', 'P1'); // 城下町, both 大聖堂(MAP004) and ギルド(MAP005) still unclaimed
  dominate(state, 'MAP003', 'P1');
  check('城下町 owned with BOTH other GROUP_B members unclaimed: no fee-opportunity bonus any more (2026-12-06: ALL*ALLで役目を終えて外した)', round6(evaluator.score(state, 'P1')), round6(cv(1, 'A001A')));
}

// ---------------------------------------------------------------------------
// Already-banked usage fee on an owned map (2026-10-11, per user follow-up: "2Kたまっていれば、その支配
// を獲得すれば即座に2K余分に手に入ることを認識できるようにして" -- see evaluator.js's own doc just above
// the FEE_OPPORTUNITY_GROUP block for the full reasoning). Uses MAP001 (not a FEE_OPPORTUNITY_GROUP member
// card, to keep this isolated) via a bare dominate() + accumulatedFee override, no real card ownership
// needed since this term only reads map.feeOwnerId/accumulatedFee, not player.ownedCardPhysicalIds.
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  dominate(state, 'MAP001', 'P1');
  state.maps['MAP001'].accumulatedFee = 2;
  check('Owning a map with 2K already banked scores +2K on top of everything else', round6(evaluator.score(state, 'P1')), round6(hv(1, 'K', 2)));
}
{
  const state = freshState(1);
  dominate(state, 'MAP001', 'P1'); // accumulatedFee defaults to 0
  check('Owning a map with nothing banked (the default) credits no extra score', evaluator.score(state, 'P1'), 0);
}
{
  const state = freshState(2);
  const p2 = createPlayer('P2', 'Bob');
  state.players.push(p2);
  dominate(state, 'MAP001', 'P2'); // owned by an OPPONENT, not the scored player
  state.maps['MAP001'].accumulatedFee = 5;
  check('A banked fee on a map owned by someone ELSE credits nothing for this player', evaluator.score(state, 'P1'), 0);
}

// ---------------------------------------------------------------------------
// Round sensitivity: the same holdings score differently across rounds, since weights (esp. D and VP)
// are round-dependent -- this is the whole point of a per-round eval table.
// ---------------------------------------------------------------------------
{
  const round1 = freshState(1);
  round1.players[0].resources.VP = 5;
  const round4 = freshState(4);
  round4.players[0].resources.VP = 5;
  check('The same 5 VP scores higher in round 4 than round 1 (VP weight climbs toward endgame)', evaluator.score(round4, 'P1') > evaluator.score(round1, 'P1'), true);
}

// ---------------------------------------------------------------------------
// Unknown/missing player returns 0 rather than throwing.
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  check('Scoring a nonexistent playerId returns 0', evaluator.score(state, 'NO_SUCH_PLAYER'), 0);
}

// ---------------------------------------------------------------------------
// Monument-sniping risk (2026-08-04, per user feedback: "そのモニュメントとられるかもは相手のダイス
// と資源が今足りているかで判断するようにしてください"): a monument still in the M shop that an
// opponent can already build right now (die value >= its DICE threshold, resources >= its COST)
// subtracts its would-be-owned value from this player's score. M012 (DICE=">=1", COST="14C", VP=7) is
// used since its threshold-1 requirement is satisfiable by any real die value (1-6) without needing the
// castle's multi-die accumulation this simple check doesn't model.
// ---------------------------------------------------------------------------
function stateWithM012InShop(round) {
  const state = freshState(round);
  const p2 = createPlayer('P2', 'Bob');
  state.players.push(p2);
  state.shops.M = { slots: { M1: 'M012' } };
  return state;
}
{
  const state = stateWithM012InShop(1);
  const p2 = state.players[1];
  const die = createDie('d1', 'COLOR');
  die.value = 3; // >= M012's threshold of 1
  p2.dice.push(die);
  p2.resources.C = 14; // M012's full COST
  const withoutM012Risk = evaluator.score(freshState(1), 'P1'); // 0, no cards/resources/dice at all
  const withM012Risk = evaluator.score(state, 'P1');
  check('An opponent who can already afford M012 right now subtracts its would-be value from the score', withM012Risk, withoutM012Risk - ((evalTable[1].M012 || 0) + (require('../src/data-loader').getCardRow(index, 'M012').VP) * evalTable[1].VP));
}
{
  const state = stateWithM012InShop(1);
  const p2 = state.players[1];
  const die = createDie('d1', 'COLOR');
  die.value = 3;
  p2.dice.push(die);
  p2.resources.C = 12; // 1 short of M012's 13C cost
  check('An opponent who has a qualifying die but NOT enough resources is not "at risk"', evaluator.score(state, 'P1'), evaluator.score(freshState(1), 'P1'));
}
{
  const state = stateWithM012InShop(1);
  const p2 = state.players[1];
  p2.resources.C = 13; // affordable, but no die at all
  check('An opponent with enough resources but no unplaced die is not "at risk"', evaluator.score(state, 'P1'), evaluator.score(freshState(1), 'P1'));
}
{
  // The scoring player's OWN dice/resources never count as "opponent risk" against themselves --
  // compares the same P1 holdings with vs without M012 actually sitting in the shop; if self-risk were
  // (incorrectly) triggered, the "M012 in shop" version would score lower.
  function stateWithP1QualifyingHand(includeM012InShop) {
    const state = freshState(1);
    if (includeM012InShop) state.shops.M = { slots: { M1: 'M012' } };
    const p1 = state.players[0];
    const die = createDie('d1', 'COLOR');
    die.value = 3;
    p1.dice.push(die);
    p1.resources.C = 13;
    return state;
  }
  check(
    'This player having what it takes themselves is not treated as "at risk" against themselves',
    evaluator.score(stateWithP1QualifyingHand(true), 'P1'),
    evaluator.score(stateWithP1QualifyingHand(false), 'P1'),
  );
}

// ---------------------------------------------------------------------------
// Exclusive monument-securing bonus (2026-09-06, per user report: "本来モニュメントを獲得しに行かなければ
// いけないラウンドで拡大再生産用のカードを獲得しに行っている" -- the sniping-risk penalty above only
// creates urgency when an OPPONENT could also grab a monument; this credits round-3+ 'モニュメント確保
// ボーナス' (patched to 50/80 for round 3/4 above -- the real sheet keeps it at 0 until GA training finds
// a value) for every M-shop monument this player could already build that NO opponent could also grab.
// Reuses stateWithM012InShop (round argument now matters, unlike the round-1-only risk tests above).
// ---------------------------------------------------------------------------
// stateWithP1QualifyingHand(round, includeMonument) always gives P1 the same die+14C -- whether M012
// actually sits in the shop is the ONLY thing that differs, so the score difference isolates exactly the
// securing bonus (or lack of it), never conflated with P1's own die/resource contribution to the score.
function stateWithP1QualifyingHand(round, includeMonument) {
  const state = includeMonument ? stateWithM012InShop(round) : freshState(round);
  const p1 = state.players[0];
  const die = createDie('d1', 'COLOR');
  die.value = 3; // >= M012's threshold of 1
  p1.dice.push(die);
  p1.resources.C = 14; // M012's full COST
  return state;
}
{
  check(
    'Round 3: a monument only I can currently build: no 確保ボーナス any more (2026-12-06: ALL*ALLで役目を終えて外した)',
    evaluator.score(stateWithP1QualifyingHand(3, true), 'P1'),
    evaluator.score(stateWithP1QualifyingHand(3, false), 'P1'),
  );
}
{
  check(
    'Round 4 uses its own round value (+80), not round 3\'s',
    evaluator.score(stateWithP1QualifyingHand(4, true), 'P1'),
    evaluator.score(stateWithP1QualifyingHand(4, false), 'P1'),
  );
}
{
  // Round-gated: even with a fully qualifying hand and zero opponent risk, round 1-2 never credit this
  // bonus (round 1-2 columns were never patched away from their real, genuine 0).
  check(
    'Round 1: the same qualifying hand credits nothing (round-gated to 3+)',
    evaluator.score(stateWithP1QualifyingHand(1, true), 'P1'),
    evaluator.score(stateWithP1QualifyingHand(1, false), 'P1'),
  );
}
{
  // A monument an OPPONENT could also snipe gets neither this bonus nor is it double-counted with the
  // sniping-risk penalty above -- the two blocks are mutually exclusive per monument (this one explicitly
  // skips any monumentAtRiskFromOpponents-true monument). Both states give P1 the exact same qualifying
  // hand; only whether P2 ALSO qualifies differs, isolating the exclusive-bonus-vs-at-risk-penalty switch
  // from P1's own resource/die holdings (which would otherwise also change the raw score).
  function stateWithP1Qualifying(p2AlsoQualifies) {
    const state = stateWithM012InShop(3);
    const p1 = state.players[0];
    const p1Die = createDie('d1', 'COLOR');
    p1Die.value = 3;
    p1.dice.push(p1Die);
    p1.resources.C = 14;
    if (p2AlsoQualifies) {
      const p2 = state.players[1];
      const p2Die = createDie('d2', 'COLOR');
      p2Die.value = 3;
      p2.dice.push(p2Die);
      p2.resources.C = 14;
    }
    return state;
  }
  // Exclusive (P2 doesn't qualify): +50 bonus, no penalty. At risk (P2 also qualifies): no bonus, a
  // -(M012's own eval-table value + VP=7 * round-3 VP weight) sniping-risk penalty instead -- both
  // genome-dependent (see this file's own top-of-file note), so computed dynamically via evalTable[].
  // Rounded to 6 decimals (same float-noise reasoning as the ラウンドタップ check further down).
  check(
    'Losing exclusivity (an opponent starts also qualifying) swings the score by bonus-lost + penalty-gained',
    Math.round(evaluator.score(stateWithP1Qualifying(false), 'P1') * 1e6) / 1e6,
    Math.round((evaluator.score(stateWithP1Qualifying(true), 'P1') + ((evalTable[3].M012 || 0) + (require('../src/data-loader').getCardRow(index, 'M012').VP) * evalTable[3].VP)) * 1e6) / 1e6,
  );
}
{
  // Multiple simultaneously-securable exclusive monuments accumulate, not just the single best one.
  // Both states give P1 the identical die + C=14 + A=8 holdings; only whether M010 (COST="8A", DICE=">=3"
  // -- also satisfied by this same die=3) additionally sits in the shop differs, isolating exactly its
  // own bonus contribution.
  function stateWithTwoMonumentCandidates(includeM010) {
    const state = stateWithM012InShop(3);
    if (includeM010) state.shops.M.slots.M2 = 'M010';
    const p1 = state.players[0];
    const die = createDie('d1', 'COLOR');
    die.value = 3;
    p1.dice.push(die);
    p1.resources.C = 14; // covers M012
    p1.resources.A = 8; // covers M010 too
    return state;
  }
  check(
    'A second simultaneously-securable exclusive monument adds its own bonus on top (accumulates, not just the best one)',
    evaluator.score(stateWithTwoMonumentCandidates(true), 'P1'),
    evaluator.score(stateWithTwoMonumentCandidates(false), 'P1'),
  );
}

// ---------------------------------------------------------------------------
// Turn-end lockout penalty (2026-08-10, per user report: a greedy AI holding CON005B
// (TURNEND=RESOURCE_TOTAL_LIMIT((A,B,C),7)) converted huge piles of K into A/B/C, then got stuck unable
// to end its turn for the rest of the round -- see Evaluator's own comment on this block).
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  const p1 = state.players[0];
  giveCard(state, 'CON005B', 'P1');
  p1.resources.A = 3;
  p1.resources.B = 2;
  p1.resources.C = 2; // total 7 -- exactly at CON005B's limit, not over it
  const expected = hv(1, 'A', 3) + hv(1, 'B', 2) + hv(1, 'C', 2); // CON005B itself contributes 0 (no row in 評価値, no printed VP)
  check('At exactly the RESOURCE_TOTAL_LIMIT (7), no lockout penalty applies', evaluator.score(state, 'P1'), expected);
}
{
  const state = freshState(1);
  const p1 = state.players[0];
  giveCard(state, 'CON005B', 'P1');
  p1.resources.A = 4;
  p1.resources.B = 2;
  p1.resources.C = 2; // total 8 -- 1 over CON005B's limit of 7
  const expected = hv(1, 'A', 4) + hv(1, 'B', 2) + hv(1, 'C', 2) - 1000; // same holdings, minus the flat lockout penalty
  check('One unit over the RESOURCE_TOTAL_LIMIT, the 1000-point lockout penalty applies', evaluator.score(state, 'P1'), expected);
}
{
  const state = freshState(1);
  const p1 = state.players[0];
  p1.resources.A = 40; // huge pile, but no RESOURCE_TOTAL_LIMIT-granting card owned at all
  check('Large resource totals alone (no RESOURCE_TOTAL_LIMIT card owned) never trigger the lockout penalty', evaluator.score(state, 'P1'), hv(1, 'A', 40));
}
{
  // Unpaid, currently-unaffordable USAGE_FEE also blocks canEndTurn (executor.canEndTurn checks both) --
  // confirms the penalty isn't hardcoded to RESOURCE_TOTAL_LIMIT specifically. p1.resources.A=1 (2026-08-27:
  // genuinely zero of every convertible resource now escapes the block entirely via a VP deduction
  // instead -- see executor.canEndTurn's own doc -- so this needs at least one, still-insufficient unit
  // to keep demonstrating a real lockout).
  const state = freshState(1);
  const p1 = state.players[0];
  p1.pendingFee = { mapId: 'MAP001', amount: 2 };
  p1.resources.K = 0; // can't cover the 2K fee
  p1.resources.A = 1; // present but insufficient -- doesn't trigger the VP-escape
  check('An unpayable pending USAGE_FEE also triggers the lockout penalty', evaluator.score(state, 'P1'), -1000 + hv(1, 'A', 1));
}

// ---------------------------------------------------------------------------
// RESOURCE_LIMIT-aware resource scoring (2026-08-10, per user request: "K MAX7の時 1K+7Kで8Kになるのは
// 減らして7Kとして評価"; corrected 2026-09-14, per user request: "暴食の7Kを超えたKターン終了時に1Kだけ
// 減らすように変更" -- applyTurnEnd only ever subtracts 1 from an over-limit resource, it never clamps
// straight to the limit, so scoring must use `have - 1` when over, not `Math.min(have, limit)`; K=10,
// well past 暴食's limit of 7, is used below specifically so a stale "clamp to 7" formula and the
// correct "decrease by 1" formula give VISIBLY DIFFERENT numbers (9 vs 7) -- K=8 (exactly 1 over) would
// happen to give the same answer either way and couldn't have caught this by itself). 暴食 lived at
// CON006A until 2026-09-26, when it swapped faces with 裏切 again and moved to CON006B.
// ---------------------------------------------------------------------------
{
  const state = freshState(1);
  giveCard(state, 'CON006B', 'P1'); // 暴食: TURNEND=RESOURCE_LIMIT(K,7), eval-table value 0, no printed VP
  const p1 = state.players[0];
  p1.resources.K = 10; // 3 over 暴食's limit of 7 -- true post-TURNEND value is 9 (10-1), not 7
  check('K past 暴食\'s RESOURCE_LIMIT(K,7) cap scores at have-1 (10 -> 9), not clamped to the limit (7)', evaluator.score(state, 'P1'), hv(1, 'K', 9));
}
{
  const state = freshState(1);
  const p1 = state.players[0];
  p1.resources.K = 10; // same 10K, but no RESOURCE_LIMIT-granting card owned at all
  check('Without a RESOURCE_LIMIT card owned, the same 10K scores at its raw, uncapped value', evaluator.score(state, 'P1'), hv(1, 'K', 10));
}
{
  // The illustrative comparison itself: +9K (1->10, true post-TURNEND value 9) should still outscore
  // +3K (1->4, no adjustment needed) -- accounting for the 1-unit-per-turn decay doesn't flip which
  // option is better, it just stops overstating a big overshoot as if it were clamped all the way to 7.
  const withPlus9 = freshState(1);
  giveCard(withPlus9, 'CON006B', 'P1');
  withPlus9.players[0].resources.K = 10;
  const withPlus3 = freshState(1);
  giveCard(withPlus3, 'CON006B', 'P1');
  withPlus3.players[0].resources.K = 4;
  check(
    '+9K (true value, not clamped to 7) still scores higher than +3K (4)',
    evaluator.score(withPlus9, 'P1') > evaluator.score(withPlus3, 'P1'),
    true,
  );
}

// ---------------------------------------------------------------------------
// QST awareness (2026-08-10, opt-in via policy.qstAware -- "AI LV3" only, per user request "AI LV3は
// QSTカードに対応してVPを稼ぐようにしたい"). Synthetic QST data injected into index.raw.QST (same
// pattern as tests/qst.smoke.js) so this stays fixed regardless of what the real QST sheet says.
// ---------------------------------------------------------------------------
index.raw.QST = [
  { ID: 'Q001A', NAME: 'Q001A', GOAL: 'CARD_COUNT', REWARD1: 'ADD(4VP)', REWARD2: 'ADD(2VP)', REWARD3: 'ADD(VP)', INST: '' },
];
{
  const state = freshState(1);
  const p2 = createPlayer('P2', 'Bob');
  state.players.push(p2);
  state.quests = { Q001A: true };
  giveCard(state, 'A201A', 'P1'); // VP=0, unaffected by SAME_ROLE_GROUP/FEE_OPPORTUNITY_GROUP -- CARD_COUNT=1, ahead of P2's 0
  const plainScore = evaluator.score(state, 'P1');
  check('The plain (non-qstAware) Evaluator ignores QST entirely (control)', plainScore, evalTable[1].A201A);
  check('qstAware credits the rank-1 REWARD1 (ADD(4VP)) on top of the normal score', evaluatorQstAware.score(state, 'P1'), evalTable[1].A201A + 4 * evalTable[1].VP);
}
{
  // Rank 4+ (only reachable with 4 players at 4 distinct values) earns nothing -- REWARD_FIELDS only
  // has 3 slots (see qst.js's own doc).
  const state = freshState(1);
  const p2 = createPlayer('P2', 'Bob');
  const p3 = createPlayer('P3', 'Carol');
  const p4 = createPlayer('P4', 'Dan');
  state.players.push(p2, p3, p4);
  state.quests = { Q001A: true };
  // createCardInstance derives physicalId deterministically from faceId (see game-state.js's
  // splitCardId) -- giving the SAME faceId to two players in one state would collide (the 2nd giveCard
  // call just reassigns the 1st's ownerId, silently "moving" it rather than creating a 2nd copy), so
  // every card below is a distinct faceId even though several are otherwise-identical-shaped A cards.
  giveCard(state, 'A001A', 'P1'); // 1 card -- fewest of the four, so last place
  giveCard(state, 'A002A', 'P2');
  giveCard(state, 'A003A', 'P2'); // 2 cards
  giveCard(state, 'A004A', 'P3');
  giveCard(state, 'A005A', 'P3');
  giveCard(state, 'A006A', 'P3'); // 3 cards
  giveCard(state, 'A201A', 'P4');
  giveCard(state, 'A202A', 'P4');
  giveCard(state, 'B001A', 'P4');
  giveCard(state, 'M001', 'P4'); // 4 cards (CARD_COUNT includes M) -- clear 1st
  check('P1, ranked last (4th) among 4 distinct CARD_COUNT values, gets no QST credit', evaluatorQstAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
// index.raw === raw (buildDataIndex wraps the same object, doesn't copy it), and nothing below this
// point needs real QST data -- no restoration necessary (each tests/*.smoke.js file also runs in its
// own separate `node` process, so this mutation can't leak into any other test file either).

// ---------------------------------------------------------------------------
// conBuildAware (2026-08-28; since 2026-10-30 backed by 評価値ALL -- see the synthetic sheet patched in at
// the top of this file): a 憤怒 (CON005B) player owning B201A (天文学LV1) gets the sheet's 天文学 x 憤怒
// cell (-100) on top of the card's normal eval-table value.
// ---------------------------------------------------------------------------
{
  const state = freshState(2);
  const p1 = state.players[0];
  p1.conPhysicalId = 'CON005';
  p1.conFace = 'A'; // CON005A/憤怒 (2026-11-02 CON redesign)
  giveCard(state, 'B201A', 'P1');
  const plainScore = evaluator.score(state, 'P1');
  check('The plain (non-conBuildAware) Evaluator ignores 評価値ALL entirely (control)', plainScore, evalTable[2].B201A);
  check('conBuildAware applies 評価値ALL\'s -100 for 憤怒 x 天文学 on top of the normal eval-table value', evaluatorConBuildAware.score(state, 'P1'), evalTable[2].B201A - 100);
}

{
  // Same pairing, but the LV2-upgraded face (B201B, printed VP=1) -- 評価値ALL counts A/B/C by physical
  // card, so the LV1 pairing still applies (per user confirmation: the penalty is just as real post-upgrade).
  const state = freshState(2);
  const p1 = state.players[0];
  p1.conPhysicalId = 'CON005';
  p1.conFace = 'A'; // 憤怒 is CON005A since 2026-11-02
  giveCard(state, 'B201B', 'P1');
  const plainScore = evaluator.score(state, 'P1');
  check('Control: plain Evaluator score for the LV2 face', plainScore, evalTable[2].B201B + 1 * evalTable[2].VP);
  check('conBuildAware still applies the -100 to the LV2-upgraded card', evaluatorConBuildAware.score(state, 'P1'), (evalTable[2].B201B + 1 * evalTable[2].VP) - 100);
}

{
  // "色ダイス" row = "追加色ダイス" (2026-08-28, per user clarification: "色ダイスは追加色ダイスのこと
  // です" -- only color dice PAST the 5-die baseline count, "何で得た分か追跡不要です"). Patched to -7
  // for 憤怒 (see this file's own raw['評価値ALL'] patch near the top). 6 total
  // color dice = 1 additional (6-5) -- contributes 1 * -7, not 6 * -7.
  const state = freshState(2);
  const p1 = state.players[0];
  p1.conPhysicalId = 'CON005';
  p1.conFace = 'A'; // 憤怒 is CON005A since 2026-11-02
  for (let i = 0; i < 6; i++) p1.dice.push(createDie(`cd${i}`, 'COLOR'));
  const plainScore = evaluator.score(state, 'P1');
  check('conBuildAware\'s 追加色ダイス penalty applies only to the 1 die past the 5-die baseline', evaluatorConBuildAware.score(state, 'P1'), plainScore - 7);
}

{
  // 7 color dice = 2 additional -> the D2 cell (-11) once, not 2 x D1.
  const state = freshState(2);
  const p1 = state.players[0];
  p1.conPhysicalId = 'CON005';
  p1.conFace = 'A';
  for (let i = 0; i < 7; i++) p1.dice.push(createDie(`cd${i}`, 'COLOR'));
  check('2 additional color dice use the D2 cell once', evaluatorConBuildAware.score(state, 'P1'), evaluator.score(state, 'P1') - 11);
}

{
  // Exactly at the baseline (5) -- 0 additional color dice, no adjustment at all.
  const state = freshState(2);
  const p1 = state.players[0];
  p1.conPhysicalId = 'CON005';
  p1.conFace = 'A'; // 憤怒 is CON005A since 2026-11-02
  for (let i = 0; i < 5; i++) p1.dice.push(createDie(`cd${i}`, 'COLOR'));
  check('Exactly at the 5-die baseline: no 追加色ダイス adjustment', evaluatorConBuildAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}

{
  // conBuildAware is a genuine no-op before CON is chosen (conFace still null, e.g. mid-onboarding) --
  // must not throw, and must match the plain Evaluator exactly.
  const state = freshState(2);
  giveCard(state, 'B201A', 'P1');
  check('conBuildAware with no CON face chosen yet behaves exactly like the plain Evaluator', evaluatorConBuildAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}

{
  // 評価値ALL card x card and card x JOB pairs (2026-10-30): 訓練場の支配 x 基礎学問 (+25, typed into one
  // triangle only) and 道化師 x 訓練場の支配 (+12) both count; 道化師 x 基礎学問 is blank (0).
  const state = freshState(2);
  const p1 = state.players[0];
  giveCard(state, 'A202A', 'P1');
  giveCard(state, 'B001A', 'P1');
  check('評価値ALL card x card pair is added, read from either triangle', evaluatorConBuildAware.score(state, 'P1'), evaluator.score(state, 'P1') + 25);
  p1.jobCardId = 'JOB003';
  check('評価値ALL card x JOB pair is added too', evaluatorConBuildAware.score(state, 'P1'), evaluator.score(state, 'P1') + 25 + 12);
}

// ---------------------------------------------------------------------------
// monumentIncentiveAware (2026-08-29, "AI LV4" only -- see Evaluator's own doc and monument-incentive.js
// for the motivating report). Expected numbers below are pulled straight from the current 評価値_戦略
// sheet, same convention as this file's own top-of-file note for the main 評価値 sheet -- re-check if the
// sheet changes.
// ---------------------------------------------------------------------------
{
  // 宮廷人(JOB007)の実際のTAPは+4 (2026-09-02, monument-incentive.js's SINGLE_DIE_ROWS own bonus was
  // fixed from a stale 1 -- see that file's own comment; 2026-10-10: the real TAP itself grew again,
  // +3 -> +4, same fix re-applied; 2026-10-29: +4 -> +6) -- needs an unplaced die showing exactly 1
  // (1+6=7=施療院/M006's own DICE threshold).
  const state = freshState(3);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 7 - Number(/SELF\+(\d+)/.exec(require('../src/data-loader').getCardRow(index, COURTIER_TEST_ID).TAP)[1]); // 宮廷人の+n はデータから読む(2026-12-05: +5→+4)。die+n=7(施療院)になる目
  state.players[0].dice.push(d1);
  const plainScore = evaluator.score(state, 'P1');
  check('plain Evaluator ignores 評価値_戦略 entirely (control)', plainScore, evaluator.score(state, 'P1'));
  // 2026-12-22: 宮廷人の行は外した(JOB010は建築家になった、monument-incentive.js参照) -- 加点しない。
  check('monumentIncentiveAware: 宮廷人の行は外したので、宮廷人+施療院の加点は無い', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore);
}
{
  // Same setup, but die=1 -- 1+5=6, doesn't reach 施療院's >=7 -- no credit.
  const state = freshState(3);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 1;
  state.players[0].dice.push(d1);
  check('No credit when the die value is 1 short of what 宮廷人\'s +1 needs', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // Same setup (die=3), but 宮廷人 already tapped this round -- the ability isn't available, no credit.
  const state = freshState(3);
  const inst = giveCard(state, COURTIER_TEST_ID, 'P1');
  inst.tapped = true;
  const d1 = createDie('d1', 'COLOR');
  d1.value = 3;
  state.players[0].dice.push(d1);
  check('No credit once 宮廷人 is already tapped', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // Same setup (die=3, untapped), but 施療院 has already been built by someone -- no longer unclaimed.
  const state = freshState(3);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 3;
  state.players[0].dice.push(d1);
  const built = createCardInstance('M006');
  built.ownerId = 'P1';
  state.cards[built.physicalId] = built;
  check('No credit once 施療院 is already claimed (by anyone)', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // Same setup (die=3), but at round 1 -- 評価値_戦略's own 1R column is blank(0) for this row, so the
  // condition being true still contributes nothing (round-gating lives in the sheet, not extra code).
  const state = freshState(1);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 3;
  state.players[0].dice.push(d1);
  check('No credit at round 1 (sheet\'s own 1R column is blank for this row)', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // 運命の導きLV2(B003B)の実際のTAPは+4 (2026-09-02, same stale-bonus fix as 宮廷人 above -- was 3) --
  // needs die=5 (5+4=9=凱旋門/M004's own DICE threshold). Also confirms an owned card (not a JOB) is
  // matched the same way as 宮廷人 above.
  const state = freshState(4);
  giveCard(state, 'B003B', 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 5;
  state.players[0].dice.push(d1);
  const plainScore = evaluator.score(state, 'P1');
  check('monumentIncentiveAware credits 運命の導きLV2+3凱旋門 (round4=300)', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore + 300);
}

// ---------------------------------------------------------------------------
// COMBO_TARGETS (2026-09-03, per user request: "大いなる導きLV2 や 運命の導きLV1 2 宮廷人 などの複合でも
// AIが判断できるように") -- stacking 2+ die-boosting TAPs onto the SAME die. Synthetic 999-point rows
// patched into raw['評価値_戦略'] at the top of this file stand in for the real point values (not yet
// added to game.xlsx) -- only the reachability logic is under test here.
// ---------------------------------------------------------------------------
{
  // The user's own headline example, updated for 2026-11-01's 宮廷人 +6->+5 change: 宮廷人(+5) +
  // 運命の導きLV2(+4) = +9, on a real die=4 -> 13, exactly 天空の塔/M402's own DICE threshold, firing the
  // combo path. die=4 also independently satisfies 2 of 運命の導きLV2's OWN SINGLE_DIE_ROWS entries
  // (bonus4: 施療院/M006's >=7 and 黄金宮殿/M005's >=8, 4+4=8) -- SINGLE_DIE_ROWS and COMBO_TARGETS aren't mutually exclusive (no
  // shared-die gate between them), so all credit here: +999 (combo) and +100 each (round4's 運命の導きLV2 施療院 /
  // 黄金宮殿 single rows).
  const state = freshState(4);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  giveCard(state, 'B003B', 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 13 - Number(/SELF\+(\d+)/.exec(require('../src/data-loader').getCardRow(index, COURTIER_TEST_ID).TAP)[1]) - 4; // 宮廷人(+n、データから読む)+運命の導きLV2(+4)で13(天空の塔)になる目 (2026-12-05: +5→+4で4→5)
  state.players[0].dice.push(d1);
  const plainScore = evaluator.score(state, 'P1');
  check('monumentIncentiveAware credits 宮廷人+運命の導きLV2 combo -> 天空の塔 (die=13-n-4, +n+4=13), plus 運命の導きLV2 own single-row credits for 施療院・黄金宮殿・凱旋門 (die+4 = 9 (2026-12-05: 宮廷人+4でdie=5になり、凱旋門(9以上)も届く))', Math.round(evaluatorMonumentIncentiveAware.score(state, 'P1') - plainScore), 100 + 100 + 100); // 2026-12-22: 宮廷人の+5(組み合わせの+999)は外した -- 運命の導きLV2だけの3つ
}
{
  // Same die (=5), but only 宮廷人 owned (no second die-boosting card) -- exactly 1 die-boost source, so
  // the combo gate (needs 2+) blocks it entirely. (宮廷人 alone would need die=1 for its own M006 row --
  // die=5 doesn't satisfy that either, so this is a clean "no credit anywhere" case.)
  const state = freshState(4);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 5;
  state.players[0].dice.push(d1);
  check('No combo credit with only 1 die-boosting card owned (gate requires 2+)', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // 大いなる導きLV2(B002B, SET to 6|7) + 運命の導きLV1(B003A, +2): reachable = {6+2, 7+2} = {8, 9} ->
  // 宮殿/M005 (>=8) AND 凱旋門/M004 (>=9) both look individually reachable, but the SET only fixes ONE
  // real die to ONE of its 2 choices -- only the higher-priority target (凱旋門, listed first in
  // COMBO_TARGETS) should actually credit, not both. Die's own real value (1) is irrelevant here since
  // SET_DIE_VALUE overwrites it -- just needs to exist, unplaced.
  const state = freshState(4);
  giveCard(state, 'B002B', 'P1');
  giveCard(state, 'B003A', 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 1;
  state.players[0].dice.push(d1);
  const plainScore = evaluator.score(state, 'P1');
  check('monumentIncentiveAware credits 大いなる導きLV2+運命の導きLV1 combo -> only 凱旋門, not also 宮殿', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore + 999);
}
{
  // Same setup, but 大いなる導きLV2 already tapped -- only 1 usable source (運命の導きLV1 alone) left,
  // gate blocks it (and 運命の導きLV1 alone doesn't reach anything at die=1 either: 1+2=3, no target).
  const state = freshState(4);
  const setInst = giveCard(state, 'B002B', 'P1');
  setInst.tapped = true;
  giveCard(state, 'B003A', 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 1;
  state.players[0].dice.push(d1);
  check('No combo credit once the SET ability is already tapped (back down to 1 source)', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // Same combo (宮廷人+運命の導きLV2, die=6, reaches 天空の塔) but the monument was already claimed --
  // no longer unclaimed, no credit.
  const state = freshState(4);
  giveCard(state, COURTIER_TEST_ID, 'P1');
  giveCard(state, 'B003B', 'P1');
  const d1 = createDie('d1', 'COLOR');
  d1.value = 6;
  state.players[0].dice.push(d1);
  const built = createCardInstance('M402');
  built.ownerId = 'P1';
  state.cards[built.physicalId] = built;
  check('No combo credit once 天空の塔 is already claimed (by anyone)', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}

{
  // 歓楽街の支配LV2(A006B) + 王都建設 (COST=5A,5B,5C -> 15 units). 2026-10-15 fix: this path now reads
  // AREA006C's real ACTION (CHANGE(2K,7Z), not the old wrong "2K per unit" assumption) and only
  // requires funding unitCount-1 via conversion (per user spec: "15単位必要 14もあれば まず獲得できる
  // ので 2K→7Z 2回で十分") -- ceil((15-1)/7)*2 = 4K, not the old formula's 30K.
  // 2026-12-14: 酒場LV2が CHANGE(3ANY,7Z) になり(Excelの変更)、ceil((15-1)/7)*3 = 6K。
  const state = freshState(3);
  giveCard(state, 'A006B', 'P1');
  state.players[0].resources.K = 6;
  const plainScore = evaluator.score(state, 'P1');
  check('monumentIncentiveAware credits 歓楽街LV2+王都建設 (round3=500) with exactly 6K held', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore + 500);
}
{
  // Same setup, but only 1K -- below even the group's cheapest threshold (凱旋門/円形闘技場, both now
  // ceil((unitCount-1)/7)*2 = 2K) -- no row in the group can possibly credit anything.
  const state = freshState(3);
  giveCard(state, 'A006B', 'P1');
  state.players[0].resources.K = 1;
  check('No credit anywhere in the 歓楽街LV2 group with K below every target\'s own threshold', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // 10K clears every target's threshold at once (all are now 2K or 4K), but an opponent can already
  // snipe 王都建設 (and, at this die value, also 聖王城/円形闘技場/中央広場 -- die>=their own lower
  // thresholds too) right now -- per user spec ("他プレイヤーの動向も見る"), this suppresses 王都建設's
  // own credit specifically. Per priority order, the group then falls back to 凱旋門 -- except the
  // opponent's die (value=7, the minimum that still reaches 王都建設's own DICE>=7) does NOT reach
  // 凱旋門's own DICE>=9, so that's the one safe-to-hold-for target that still credits -- "そうでなければ
  // とれるものをとる": a target actually safe to hold for still credits, even though the very top choice
  // doesn't.
  const state = freshState(3);
  state.players.push(createPlayer('P2', 'Bob'));
  giveCard(state, 'A006B', 'P1');
  state.players[0].resources.K = 10;
  const opponentDie = createDie('opp-d1', 'COLOR');
  opponentDie.value = 7; // meets M404/M008/M009/M007's own DICE thresholds (7/5/4/6), not M004's (9)
  state.players[1].dice.push(opponentDie);
  state.players[1].resources = { ...state.players[1].resources, A: 5, B: 5, C: 5 };
  const plainScore = evaluator.score(state, 'P1');
  check('王都建設 itself gets no credit while at risk, but the group falls back to 凱旋門 (round3=200)', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore + 200);
}
{
  // No opponent this time -- isolates plain priority ordering among several directly K-reachable
  // targets, rather than risk-based suppression (2026-10-15 rewrite: 王都建設 and 中央広場 now tie at
  // the same 4K threshold under the corrected formula, so they can no longer be isolated from each
  // other by K amount alone the way the old, differently-valued thresholds allowed). Exactly 2K reaches
  // ONLY 凱旋門 and 円形闘技場 (both 2K), not 王都建設/中央広場/聖王城 (all 4K) -- of the two reachable
  // ones, 凱旋門 is earlier in priority order (王都建設 > 中央広場 > 凱旋門 > 聖王城 > 円形闘技場), so it
  // credits, not 円形闘技場. 2026-12-14: 酒場LV2が3個払いになり、2K/4K -> 3K/6K。
  const state = freshState(3);
  giveCard(state, 'A006B', 'P1');
  state.players[0].resources.K = 3;
  const plainScore = evaluator.score(state, 'P1');
  check('With exactly 3K (only 凱旋門/円形闘技場 reachable), credits 凱旋門 (round3=200) by priority order', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore + 200);
}
{
  // 18K clears every target's threshold (all are now 2K or 4K), and the opponent's die is 9 -- meets
  // every one of the group's 5 own DICE thresholds at once (max is 凱旋門's own >=9) -- combined with
  // A=5,B=5,C=5 covering every target's own COST too, every target P1's 18K could otherwise reach is at
  // risk simultaneously -- no credit anywhere in the group.
  const state = freshState(3);
  state.players.push(createPlayer('P2', 'Bob'));
  giveCard(state, 'A006B', 'P1');
  state.players[0].resources.K = 18;
  const opponentDie = createDie('opp-d1', 'COLOR');
  opponentDie.value = 9;
  state.players[1].dice.push(opponentDie);
  state.players[1].resources = { ...state.players[1].resources, A: 5, B: 5, C: 5 };
  check('No credit anywhere once the opponent can snipe every target P1\'s K could reach', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // 農園または小麦畑の支配(いずれか) + 14K以上保有 (round3=100, 大交易所のCOSTが13C->14Cに変更された
  // ことに伴いFARM_K_THRESHOLDも13->14へ修正). Confirms 小麦畑 (A004A) counts the same as 農園 itself,
  // per "小麦畑も農園と同じ扱い".
  const state = freshState(3);
  giveCard(state, 'A004A', 'P1');
  state.players[0].resources.K = 14;
  const plainScore = evaluator.score(state, 'P1');
  check('monumentIncentiveAware credits the 14K row via 小麦畑の支配LV1 (round3=100)', evaluatorMonumentIncentiveAware.score(state, 'P1'), plainScore + 100);
}
{
  // Same setup, but only 13K -- 1 short -- no credit.
  const state = freshState(3);
  giveCard(state, 'A004A', 'P1');
  state.players[0].resources.K = 13;
  check('No credit for the 14K row with 1K short', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}
{
  // monumentIncentiveAware is a genuine no-op with none of the qualifying cards owned at all.
  const state = freshState(3);
  state.players[0].resources.K = 999;
  const d1 = createDie('d1', 'COLOR');
  d1.value = 6;
  state.players[0].dice.push(d1);
  check('monumentIncentiveAware with no qualifying cards owned behaves exactly like the plain Evaluator', evaluatorMonumentIncentiveAware.score(state, 'P1'), evaluator.score(state, 'P1'));
}

// ---------------------------------------------------------------------------
// 晩餐会(物理id M401->M403、2026-10-13の宝物庫追加に伴うモニュメント再編で移動)自身の
// VP_MODIFIER_FINAL(PER(K,1),8) (2026-09-01, per user spec: "ゲーム終了時にVPが
// プラスされることはAIが把握できるようにしてください" while also confirming a mid-game hoarding
// incentive should NOT exist) -- the Evaluator must score this as exactly 0 for any non-GAME_END state
// (no reward for holding K early) but the real, round-4-VP-weighted value once state.phase is actually
// 'GAME_END' (reachable via AIPlayer's own round-4 rollout once this player's last die is spent).
// ---------------------------------------------------------------------------
{
  const state = freshState(4);
  giveCard(state, 'M403', 'P1');
  state.players[0].resources.K = 8;

  state.phase = 'ROUND';
  const midGameScore = evaluator.score(state, 'P1');

  state.phase = 'GAME_END';
  const atEndScore = evaluator.score(state, 'P1');

  // 2026-11-23から: R4の途中でも「今の持ち資源で終わったら」として数える(per user のバグ報告「晩餐会や宝物庫の評価を
  // きちんとできるように」)。なのでGAME_ENDになっても点は変わらず、R4の途中ですでに8VP分が入っている。
  check('R4: GAME_END adds nothing more -- the 8VP is already credited mid-round', atEndScore - midGameScore, 0);
  state.phase = 'ROUND';
  const noK = structuredClone(state);
  noK.players[0].resources.K = 0;
  check('R4 mid-round: holding 8K with 晩餐会 is worth 8K + 8VP', round6(evaluator.score(state, 'P1') - evaluator.score(noK, 'P1')), round6(hv(4, 'K', 8) + 8 * evalTable[4].VP));
  const r3 = structuredClone(state);
  r3.round = 3;
  const r3noK = structuredClone(r3);
  r3noK.players[0].resources.K = 0;
  // 2026-11-25から: R3も晩餐会のVPを「今の〇の数で終わったら」で数える(per user「ここで晩餐会はなぜ」→案A「これで」)。
  check('R3 mid-round: 晩餐会 VP credited for the K held (8K + 8VP)', round6(evaluator.score(r3, 'P1') - evaluator.score(r3noK, 'P1')), round6(hv(3, 'K', 8) + 8 * evalTable[3].VP));
  const r2 = structuredClone(state);
  r2.round = 2;
  const r2noK = structuredClone(r2);
  r2noK.players[0].resources.K = 0;
  check('R2 mid-round: still no 晩餐会 VP credited (only the K themselves)', round6(evaluator.score(r2, 'P1') - evaluator.score(r2noK, 'P1')), round6(hv(2, 'K', 8)));
}

// ---------------------------------------------------------------------------
// Owned-card synergy bonuses (2026-09-07, per user report: "このゲームはすでに獲得されているカードとの
// 相性で獲得点数の最大効率も変わります" -- see evaluator.js's own doc). '聖女王女ラウンドタップ相性'
// patched to round-3=20 above; '晩餐会食料生産相性' patched to round-3=30.
// ---------------------------------------------------------------------------
{
  // Isolates the synergy bonus itself: 2 states identical except for the SAME 2 owned cards' tapped
  // flag -- everything else (王女's own eval value, C001A/B004A's own eval values) cancels in the diff.
  const round = 3;
  const makeState = (tapped) => {
    const state = freshState(round);
    giveCard(state, 'C301A', 'P1'); // 王女LV1
    giveCard(state, 'C001A', 'P1').tapped = tapped; // 代官LV1, a ラウンドタップ card
    giveCard(state, 'B004A', 'P1').tapped = tapped; // 交渉術LV1, also ラウンドタップ (2026-12-03: 目を変えるB001-B003は数えなくなったのでB003Aから変更)
    return state;
  };
  check(
    '王女 + 2 tapped ラウンドタップ cards credits the synergy bonus twice, vs both untapped',
    evaluator.score(makeState(true), 'P1') - evaluator.score(makeState(false), 'P1'),
    0, // 聖女王女ラウンドタップ相性 (2026-12-06: ALL*ALLで役目を終えて外した)
  );
}
{
  // 目を変えるカード(基礎学問・高等学問・幾何学)はタップ済みでも数えない (2026-12-03、バグ報告「無駄にダイス目変換をすすめてくる」)。
  const round = 3;
  const makeState = (tapped) => {
    const state = freshState(round);
    giveCard(state, 'C301A', 'P1'); // 王女LV1
    giveCard(state, 'B001A', 'P1').tapped = tapped; // 基礎学問LV1 (目を1にする)
    return state;
  };
  check(
    '王女 + a tapped die-change card (基礎学問) credits no synergy bonus, only the -0.1 use penalty',
    Math.round((evaluator.score(makeState(true), 'P1') - evaluator.score(makeState(false), 'P1')) * 1000) / 1000,
    -0.1,
  );
}
{
  // An UNTAPPED ラウンドタップ card doesn't need untapping -- credits only its own base eval value, no
  // synergy bonus on top.
  const round = 3;
  const base = () => { const state = freshState(round); giveCard(state, 'C202A', 'P1'); return state; }; // 聖女LV1 alone
  const withUntapped = () => { const state = base(); giveCard(state, 'C001A', 'P1'); return state; }; // tapped:false (default)
  // Rounded to 6 decimals on both sides (2026-09-14, since adopting an evolved genome): subtracting two
  // evaluator.score() floats that are each themselves sums of many non-integer weights can differ from
  // the "clean" evalTable[round].C001A lookup by float noise in the last couple of decimal places even
  // when mathematically identical -- exact JSON.stringify equality is too strict for that, unlike every
  // other check() call in this file which compares genuinely different quantities, not float noise.
  check(
    '聖女 + an UNTAPPED ラウンドタップ card credits only its own base value, no synergy bonus',
    Math.round((evaluator.score(withUntapped(), 'P1') - evaluator.score(base(), 'P1')) * 1e6) / 1e6,
    Math.round(cv(round, 'C001A') * 1e6) / 1e6,
  );
}
{
  // No 聖女/王女 owned at all -- a tapped ラウンドタップ card alone credits nothing.
  const state = freshState(3);
  const tapped = giveCard(state, 'C001A', 'P1');
  tapped.tapped = true;
  check(
    'A tapped ラウンドタップ card with no 聖女/王女 owned credits nothing',
    evaluator.score(state, 'P1'),
    evaluator.score(freshState(3), 'P1') + cv(3, 'C001A'),
  );
}
{
  // 2026-11-23から: 晩餐会を自分が持っている時に入る。農場主(C201A)だけ(晩餐会はまだショップ)なら入らない。
  const state = freshState(3);
  giveCard(state, 'C201A', 'P1');
  check('農場主 owned, 晩餐会 still unclaimed: no synergy bonus any more', evaluator.score(state, 'P1'), evaluator.score(freshState(3), 'P1') + evalTable[3].C201A);
  const both = freshState(3);
  giveCard(both, 'C201A', 'P1');
  giveCard(both, 'M403', 'P1');
  const onlyBanquet = freshState(3);
  giveCard(onlyBanquet, 'M403', 'P1');
  // 2026-11-25から: R3は相性の加点をしない(晩餐会のVPを〇の数で数えるため)。R2は今までどおり加点する。
  check('R3: 農場主 + 晩餐会 both owned -- no synergy bonus in R3', evaluator.score(both, 'P1') - evaluator.score(onlyBanquet, 'P1'), evalTable[3].C201A);
  const both2 = freshState(2);
  giveCard(both2, 'C201A', 'P1');
  giveCard(both2, 'M403', 'P1');
  const onlyBanquet2 = freshState(2);
  giveCard(onlyBanquet2, 'M403', 'P1');
  check('R2: 農場主 + 晩餐会 both owned by P1 credits the synergy bonus', evaluator.score(both2, 'P1') - evaluator.score(onlyBanquet2, 'P1'), evalTable[2].C201A); // 晩餐会食料生産相性 (2026-12-06: ALL*ALLで役目を終えて外した)
}
{
  // 晩餐会 already owned (by anyone) -- no longer "unclaimed", no credit.
  const state = freshState(3);
  giveCard(state, 'C201A', 'P1');
  const p2 = createPlayer('P2', 'Bob');
  state.players.push(p2);
  giveCard(state, 'M403', 'P2');
  const withoutFarm = freshState(3);
  const p2Only = createPlayer('P2', 'Bob');
  withoutFarm.players.push(p2Only);
  giveCard(withoutFarm, 'M403', 'P2');
  check(
    '農場主 owned but 晩餐会 already claimed (by anyone) credits nothing',
    evaluator.score(state, 'P1') - evaluator.score(withoutFarm, 'P1'),
    evalTable[3].C201A,
  );
}
{
  // No farm/farmer card owned at all -- 晩餐会 being unclaimed alone credits nothing.
  const state = freshState(3);
  check('No 農園/小麦畑/農場主 owned credits nothing toward 晩餐会', evaluator.score(state, 'P1'), evaluator.score(freshState(3), 'P1'));
}

// ---------------------------------------------------------------------------
// 元老院支配 synergy (2026-09-07, per user report: "元老院はただとってもそれなりに強いが、導きや双星を
// すでに獲得していたりJOBが実業家、宮廷人、育成者だったりすると尚いい" -- see evaluator.js's own
// SENATE_SYNERGY_FACE_IDS doc). '元老院支配拡張相性' patched to round-3=15 above.
// ---------------------------------------------------------------------------
{
  const round = 3;
  const base = () => { const state = freshState(round); giveCard(state, 'A301A', 'P1'); return state; }; // 元老院の支配LV1 alone
  const withMichibiki = () => { const state = base(); giveCard(state, 'B003A', 'P1'); return state; }; // 運命の導きLV1
  const withJob007 = () => { const state = base(); giveCard(state, COURTIER_TEST_ID, 'P1'); return state; }; // 宮廷人
  // 評価値の小数(進化AIの値)によっては引き算で末尾に誤差が出る(19.9115 vs 19.91149999...)ので、比べる前に丸める。
  check(
    '元老院 + 導き(運命の導きLV1) credits the synergy bonus once (+15)',
    round6(evaluator.score(withMichibiki(), 'P1') - evaluator.score(base(), 'P1')),
    round6(cv(round, 'B003A')), // 元老院支配拡張相性 (2026-12-06: ALL*ALLで役目を終えて外した)
  );
  check(
    '元老院 + JOB010/宮廷人 credits the synergy bonus once (+15)',
    round6(evaluator.score(withJob007(), 'P1') - evaluator.score(base(), 'P1')),
    round6((evalTable[round].JOB910 || 0)), // 元老院支配拡張相性 (2026-12-06: ALL*ALLで役目を終えて外した) // JOB008/JOB004/JOB010 have no row in the main 評価値 sheet (0 base)
  );
}
{
  // No 元老院 owned -- owning the synergy cards alone credits nothing extra.
  const state = freshState(3);
  giveCard(state, 'B003A', 'P1'); // 運命の導きLV1, no 元老院 owned
  check(
    '運命の導き owned with no 元老院 credits only its own base value, no synergy bonus',
    evaluator.score(state, 'P1'),
    evaluator.score(freshState(3), 'P1') + cv(3, 'B003A'),
  );
}
{
  // Multiple qualifying cards stack (count-based, same pattern as 聖女/王女's bonus).
  const state = freshState(3);
  giveCard(state, 'A301B', 'P1'); // 元老院の支配LV2
  giveCard(state, 'B201A', 'P1'); // 双星の加護LV1
  giveCard(state, 'JOB008', 'P1'); // 実業家
  giveCard(state, 'JOB004', 'P1'); // 育成者/教師
  const baseline = freshState(3);
  giveCard(baseline, 'A301B', 'P1');
  check(
    '元老院 + 双星 + 実業家 + 育成者 credits the synergy bonus 3 times (+45)',
    round6(evaluator.score(state, 'P1') - evaluator.score(baseline, 'P1')),
    round6(evalTable[3].B201A + (evalTable[3].JOB008 || 0) + (evalTable[3].JOB004 || 0)), // 元老院支配拡張相性 (2026-12-06: ALL*ALLで役目を終えて外した) // JOB008/JOB004 have no row in the main 評価値 sheet (0 base)
  );
}

{
  // LVアップの見込み (2026-11-30): 皇女LV1(C301A)を持つ3R。差 = (LV2の評価値 - LV1の評価値) + 1VP。
  // 資源0なら 差 × LVアップ見込み、費用(赤〇1・黄〇3)を全部払えるなら 差 × (LVアップ見込み + LVアップ見込み資源)。
  const table = JSON.parse(JSON.stringify(evalTable));
  for (const r of [1, 2, 3, 4]) { table[r]['LVアップ見込み'] = 0.3; table[r]['LVアップ見込み資源'] = 0.3; table[r]['アンタップ見込み'] = 0; }
  const { Evaluator: Ev } = require('../src/ai/evaluator');
  const ev2 = new Ev(index, table, {});
  const ev0 = new Ev(index, (() => { const t = JSON.parse(JSON.stringify(table)); for (const r of [1, 2, 3, 4]) { t[r]['LVアップ見込み'] = 0; t[r]['LVアップ見込み資源'] = 0; } return t; })(), {});
  const diff = table[3].C301B - table[3].C301A + (getCardRow(index, 'C301B').VP - getCardRow(index, 'C301A').VP) * table[3].VP; // VPの差はカードのVP欄から (2026-12-24: 通常/強化カードのVP変更)
  const state = freshState(3);
  giveCard(state, 'C301A', 'P1');
  check('LVアップの見込み: 資源0なら 差 × 0.3', Math.round((ev2.score(state, 'P1') - ev0.score(state, 'P1')) * 1000) / 1000, Math.round(diff * 0.3 * 1000) / 1000);
  state.players[0].resources.A = 1;
  state.players[0].resources.C = 3;
  check('LVアップの見込み: 費用を全部払えるなら 差 × 0.6', Math.round((ev2.score(state, 'P1') - ev0.score(state, 'P1')) * 1000) / 1000, Math.round(diff * 0.6 * 1000) / 1000);
  // 見込みの減り (2026-11-30): 取ってから2手番たったら ×0.8×0.8。
  for (const r of [1, 2, 3, 4]) table[r]['見込みの減り'] = 0.8;
  const ev3 = new Ev(index, table, {});
  state.players[0].turnCount = 2;
  const imp = state.players[0].ownedCardPhysicalIds.find((id) => state.cards[id].currentFaceId === 'C301A');
  state.cards[imp].acquiredTurn = 0;
  check('見込みの減り: 取ってから2手番で ×0.64', Math.round((ev3.score(state, 'P1') - ev0.score(state, 'P1')) * 1000) / 1000, Math.round(diff * 0.6 * 0.64 * 1000) / 1000);
}
{
  // 資源はLV1のカードに1回だけ割り振る (2026-12-01): 研究LV1・交渉術LV1(LV2の費用はどちらも青〇2・黄〇1)、青〇2・黄〇2。
  // 見込みの大きいほうが青〇2・黄〇1を取り(払える割合1)、もう1枚は黄〇1だけ(1/3)。
  const table = JSON.parse(JSON.stringify(evalTable));
  for (const r of [1, 2, 3, 4]) { table[r]['LVアップ見込み'] = 0; table[r]['LVアップ見込み資源'] = 0.3; table[r]['アンタップ見込み'] = 0; table[r]['見込みの減り'] = 0; table[r]['未使用タップ見込み'] = 0; }
  const { Evaluator: Ev } = require('../src/ai/evaluator');
  const ev2 = new Ev(index, table, {});
  const ev0 = new Ev(index, (() => { const t = JSON.parse(JSON.stringify(table)); for (const r of [1, 2, 3, 4]) t[r]['LVアップ見込み資源'] = 0; return t; })(), {});
  const d = (f) => Math.max(0, table[2][f + 'B'] - table[2][f + 'A'] + table[2].VP);
  const [hi, lo] = [d('B004'), d('B005')].sort((a, b) => b - a);
  const state = freshState(2);
  giveCard(state, 'B004A', 'P1');
  giveCard(state, 'B005A', 'P1');
  state.players[0].resources.B = 2;
  state.players[0].resources.C = 2;
  check('LVアップ見込み資源: 資源は1回だけ割り振る', Math.round((ev2.score(state, 'P1') - ev0.score(state, 'P1')) * 1000) / 1000, Math.round((hi * 0.3 + lo * 0.3 / 3) * 1000) / 1000);
}
{
  // 残りダイス (2026-12-03): このラウンドでまだ置いていないダイス1個ごとに「残りダイス」。置いたダイス・パスしたダイスは数えない。
  const table = JSON.parse(JSON.stringify(evalTable));
  for (const r of [1, 2, 3, 4]) table[r]['残りダイス'] = remainingDiceRates[r - 1];
  const { Evaluator: Ev } = require('../src/ai/evaluator');
  const evOn = new Ev(index, table, {});
  const state = freshState(3);
  const p = state.players[0];
  p.dice.push({ id: 'd1', kind: 'COLOR', value: 3, placedMapId: null, passed: false });
  p.dice.push({ id: 'd2', kind: 'WHITE', value: 4, placedMapId: null, passed: false });
  p.dice.push({ id: 'd3', kind: 'COLOR', value: 5, placedMapId: 'MAP001', passed: false });
  p.dice.push({ id: 'd4', kind: 'COLOR', value: 6, placedMapId: null, passed: true });
  check('残りダイス: 置いていない色・白ダイス2個分', Math.round((evOn.score(state, 'P1') - evaluator.score(state, 'P1')) * 1000) / 1000, Math.round(2 * remainingDiceRates[2] * 1000) / 1000);
}

console.log(`\n${passCount} passed, ${failCount} failed`);
process.exit(failCount > 0 ? 1 : 0);
