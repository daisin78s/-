(function () {
'use strict';

/**
 * Synergy lookup + scoring for game.xlsx's 評価値_戦略 sheet (added 2026-08-29 as 評価値_5, renamed
 * 2026-08-29, "AI LV4" only -- per user report: AI LV4's score keeps rising but monuments needing DICE<=6
 * yet a HEAVY multi-color COST (中央広場/聖王城/円形闘技場/凱旋門/大城塞/聖域/大交易所) are almost never
 * acquired before round 4, because the AI's shallow 1-3R lookahead never sees the value of holding
 * resources back for a purchase several turns away -- it spends on whatever's cheap and immediate
 * instead. This module recognizes a handful of concrete "close to affording something big" patterns
 * (single-die + a die-boosting card TAP; 歓楽街の支配LV2's K->(A,B,C,Z) conversion; 農園/小麦畑's own K
 * stockpiling) and credits the resulting state accordingly, using this sheet's own per-round weight for
 * each pattern (same NAME + 1R/2R/3R/4R shape as eval-table.js's main 評価値 sheet). Rows are named
 * narrowly enough (e.g. "宮廷人が+1能力で施療院を獲得", not just "宮廷人x施療院") that each one maps to
 * exactly one condition below -- confirmed with the user this granularity matters: a flat "owns 宮廷人 x
 * building 施療院" credit would also fire when 施療院 was reached some *other* way (e.g. a natural 2-dice
 * group sum), which isn't the scenario this sheet is meant to reward.
 */

const { getCardRow, getAreaRow } = require('../data-loader');
const { lowerCostList, lowerProgram } = require('../command-builder');
const { parse } = require('../dsl-parser');

const SHEET_NAME = '評価値_戦略';

/** Same regex board.js's own (unexported) parseMonumentThreshold / evaluator.js's own copy use, e.g.
 * ">=12" -> 12. Duplicated rather than shared purely for this one line, same convention as those. */
function parseMonumentThreshold(diceString) {
  const match = /^>=(\d+)$/.exec(diceString);
  return match ? Number(match[1]) : null;
}

function buildMonumentIncentiveTable(rawData) {
  const rows = rawData[SHEET_NAME] || [];
  const table = {};
  for (const row of rows) {
    const name = row.NAME;
    if (!name) continue;
    const byRound = {};
    for (const round of [1, 2, 3, 4]) {
      const raw = row[`${round}R`];
      byRound[round] = typeof raw === 'number' ? raw : 0;
    }
    table[name] = byRound;
  }
  return table;
}

/** Looks up name's incentive value at `round` (clamped to 1..4). Missing names or blank cells both
 * resolve to 0, same convention as eval-table.js's own evalValue. */
function incentiveValue(table, name, round) {
  const row = table[name];
  if (!row) return 0;
  const clamped = Math.max(1, Math.min(4, round));
  return row[clamped] || 0;
}

/** True if faceId (an M-family monument, physicalId===faceId since monuments have no tier) has not yet
 * been built by anyone. Every monument face -- including M401-404, held in state.extraMonumentPool until
 * revealed -- has a state.cards entry from setup.prepareShops' own registerCardPool calls, so this never
 * needs a null-instance fallback. */
function isMonumentUnclaimed(state, faceId) {
  const inst = state.cards[faceId];
  return !inst || inst.ownerId === null;
}

/** The owned CardInstance whose currentFaceId is exactly faceId, or null. Works uniformly for any
 * A/B-tiered card (physicalId is the untiered id, e.g. "B003" for both "B003A" and "B003B") since it
 * matches on currentFaceId, not physicalId -- an LV2-upgraded card's own row never separately matches its
 * LV1 name here, unlike con-build-synergy's normalizeToLv1Name, since every row below already names a
 * specific tier explicitly (LV1 vs LV2). JOB is untiered again since 2026-10-13 (see setup.js's
 * dealJobPool doc), so a JOB faceId here just matches its own single physicalId directly. */
function findOwnedCardInstance(state, player, faceId) {
  const physicalId = player.ownedCardPhysicalIds.find((pid) => {
    const inst = state.cards[pid];
    return inst && inst.currentFaceId === faceId;
  });
  return physicalId ? state.cards[physicalId] : null;
}

/** True if player holds an own die (COLOR or WHITE, either is fine -- confirmed with the user this is
 * only about "1 die + ability" vs "2 dice combined", not about die kind), not yet placed or passed this
 * round, showing exactly `value`. */
function hasQualifyingDie(player, value) {
  return player.dice.some((d) => d.placedMapId === null && !d.passed && d.value === value);
}

/** True if player owns a card whose currentFaceId is any of faceIds. */
function ownsAnyFace(state, player, faceIds) {
  return faceIds.some((faceId) => findOwnedCardInstance(state, player, faceId) !== null);
}

/** Whether some OTHER player already has, right now, both a qualifying unplaced color die and enough
 * resources to build monumentFaceId. Duplicated from evaluator.js's own monumentAtRiskFromOpponents
 * (2026-08-04) rather than shared, same "small enough to just copy" convention as parseMonumentThreshold
 * above -- confirmed with the user this exact existing heuristic is fine as-is for gating the 歓楽街LV2
 * rows below: "他プレイヤーの動向を見る" resolves to "don't credit holding resources for a monument
 * someone else could already just take". */
function monumentAtRiskFromOpponents(state, index, playerId, monumentFaceId) {
  const row = getCardRow(index, monumentFaceId);
  const threshold = parseMonumentThreshold(row.DICE);
  if (threshold === null) return false;
  const costItems = lowerCostList(row.COST);
  for (const opponent of state.players) {
    if (opponent.id === playerId) continue;
    const hasQualifyingDie = opponent.dice.some((d) => d.kind === 'COLOR' && d.placedMapId === null && !d.passed && d.value !== null && d.value >= threshold);
    if (!hasQualifyingDie) continue;
    const canAfford = costItems.every((item) => (opponent.resources[item.resource] || 0) >= item.count);
    if (canAfford) return true;
  }
  return false;
}

/** Single-die + a die-boosting card TAP: requiredDieValue = target's own DICE threshold minus the TAP's
 * own bonus (confirmed with the user: only the "1 die + ability reaches it exactly" scenario counts, not
 * a 2-dice group that happens to reach the same threshold -- a group placement never goes through this
 * exact-value single-die check at all). */
// bonus values matched to each card's own TAP delta (2026-09-02 audit: 宮廷人/JOB007 was still 1 here
// long after its TAP grew to +3, and 運命の導きLV2/B003B was still 3 here after its own TAP grew to +4 --
// both silently understated how close a held die really was to a target's threshold, since
// requiredDieValue = threshold - bonus overstates the die value actually needed whenever bonus is too
// low. 2026-10-10: 宮廷人(JOB010, 2026-10-13のA/B再編revertで旧JOB004Bから改ID)'s TAP grew again,
// +3 -> +4, same fix applied again; 2026-10-29 +4 -> +6 per user's "宮廷人 変更しました"; 2026-11-01 +6 -> +5, same phrasing). Row *names* still
// say "+1"/"+3" (the old values) since they're 評価値_戦略's own sheet-authored labels, not live-computed
// -- cosmetic only, doesn't affect scoring.
const SINGLE_DIE_ROWS = [
  { name: '宮廷人が+1能力でテルマエ（公衆浴場）を獲得', ownedFaceId: 'JOB010', bonus: 5, targetFaceId: 'M006' },
  { name: '幾何学LV1が+2能力でテルマエ（公衆浴場）を獲得', ownedFaceId: 'B003A', bonus: 2, targetFaceId: 'M006' },
  { name: '幾何学LV1が+2能力で黄金宮殿を獲得', ownedFaceId: 'B003A', bonus: 2, targetFaceId: 'M005' },
  { name: '幾何学LV2が+3能力でテルマエ（公衆浴場）を獲得', ownedFaceId: 'B003B', bonus: 4, targetFaceId: 'M006' },
  { name: '幾何学LV2が+3能力で黄金宮殿を獲得', ownedFaceId: 'B003B', bonus: 4, targetFaceId: 'M005' },
  { name: '幾何学LV2が+3能力でティトゥス凱旋門を獲得', ownedFaceId: 'B003B', bonus: 4, targetFaceId: 'M004' },
];

/** Stacking 2+ die-boosting TAPs onto the SAME die (2026-09-03, per user request: "大いなる導きLV2 や
 * 運命の導きLV1 2 宮廷人 などの複合でもAIが判断できるように" -- e.g. 宮廷人's own +4 (2026-10-10: was +3)
 * plus 運命の導きLV2's own +4 turning a real die=5 into 13, reaching 天空の塔/M402's DICE>=13, which no
 * single ability above
 * gets remotely close to alone). Unlike SINGLE_DIE_ROWS above (one row per owning-card+target pair, since
 * the user wanted that fine-grained control there), this is one row PER TARGET only (per user decision,
 * prioritizing easy maintenance if a card's own bonus changes again later, over per-card tuning) --
 * DELTA_ABILITIES/SET_ABILITIES below list every known die-boosting TAP once, so a future new one only
 * needs an entry there, not a new row per target it might combo into.
 *
 * DELTA_ABILITIES adds a fixed amount to whatever a die already shows (CHANGE_DIE_VALUE/
 * MONUMENT_CHANGE_DIE_VALUE); every owned+untapped one sums together (deltaSum), since using one card's
 * TAP doesn't consume or block another's. SET_ABILITIES instead picks one of 2 fixed values regardless of
 * the die's current value (SET_DIE_VALUE) -- only the single BEST owned+untapped one is used (there's no
 * benefit stacking 2 SET abilities on one die; whichever is applied last just overwrites the other), taken
 * as its higher of the 2 choices being the interesting one for reaching a threshold.
 *
 * A "2 abilities on 1 die" combo only counts once at least 2 of these sources are actually owned+untapped
 * together -- exactly 1 source is already SINGLE_DIE_ROWS' own territory, so this must not also fire for
 * that case (would double-count the same real scenario under 2 different names). 2026-10-14 added a
 * second, more common path reusing these same COMBO_TARGETS rows: just 1 owned+untapped DELTA_ABILITIES
 * entry PLUS a 2-dice GROUP placement whose combined value (before the ability) plus that one ability's
 * delta reaches the threshold (see hasQualifyingDiePair's own doc for why this was missing -- per user
 * report, 天空の塔/王都建設's real acquisition rate stayed low even once revealed in a shop, and a live
 * AIPlayer.selectMove check confirmed the executor already correctly taps+group-places once the exact
 * dice/ability line up, so the gap was purely this module never giving the AI a reason to hold dice/an
 * ability in reserve anticipating that moment).
 *
 * Only the single highest-priority reachable target below credits anything (same "break after first
 * match" reasoning ENTERTAINMENT_DISTRICT_ROWS' own doc already explains) -- a SET ability only fixes ONE
 * real die to ONE of its 2 choices, so a case where e.g. both 宮殿 and 凱旋門 look simultaneously
 * "reachable" (one via the SET's low choice, the other via its high choice) can still only actually be
 * finished as ONE of them, not both -- listed here in descending target-value order so the credited one is
 * whichever the player would actually pursue. */
const DELTA_ABILITIES = [
  { faceId: 'JOB010', delta: 5 },
  { faceId: 'B003A', delta: 2 },
  { faceId: 'B003B', delta: 4 },
];
const SET_ABILITIES = [
  { faceId: 'B001A', values: [1, 2] },
  { faceId: 'B001B', values: [1, 2] },
  { faceId: 'B002A', values: [5, 6] },
  { faceId: 'B002B', values: [6, 7] },
];
const COMBO_TARGETS = [
  { name: '複合ダイス強化で水道橋を獲得', targetFaceId: 'M402' },
  { name: '複合ダイス強化でティトゥス凱旋門を獲得', targetFaceId: 'M004' },
  { name: '複合ダイス強化でトラヤヌス騎馬像を獲得', targetFaceId: 'M003' },
  { name: '複合ダイス強化でオスティア灯台を獲得', targetFaceId: 'M002' },
  { name: '複合ダイス強化で黄金宮殿を獲得', targetFaceId: 'M005' },
  { name: '複合ダイス強化でテルマエ（公衆浴場）を獲得', targetFaceId: 'M006' },
];

/** True if player holds any own unplaced/not-passed die at all, regardless of its current value -- used
 * for a SET_DIE_VALUE-based combo, where the die's starting value doesn't matter (it gets overwritten). */
function hasAnyQualifyingDie(player) {
  return player.dice.some((d) => d.placedMapId === null && !d.passed);
}

/** True if player holds 2 DISTINCT unplaced/not-passed dice (own, either kind) whose values sum to
 * exactly `requiredSum` -- the "2-dice GROUP placement" counterpart to hasQualifyingDie's single-die
 * check, used by the "1 ability + dice-group" combo path below (2026-10-14, per user report: 天空の塔/
 * 王都建設の実際の獲得率が、SHOPに出現した後でも低すぎる -- live AIPlayer.selectMoveで検証したところ、
 * 宮廷人未タップ+ダイス2個+資源が揃っている状況では実際に「タップ→グループ配置」を正しく選んで建築
 * できることを確認済みなので、実行側(MoveGenerator/Evaluator)は問題ない。欠けていたのは「あらかじめ
 * ダイスや能力を温存しておく」という先読みの動機付けで、SINGLE_DIE_ROWSは意図的にグループ配置を対象外に
 * しており、COMBO_TARGETSは能力2枚同時所持が条件だったため、「能力1枚+ダイス2個の合計」というより
 * 一般的なルートには何の加点も無かった)。 */
function hasQualifyingDiePair(player, requiredSum) {
  const dice = player.dice.filter((d) => d.placedMapId === null && !d.passed && d.value !== null);
  for (let i = 0; i < dice.length; i++) {
    for (let j = i + 1; j < dice.length; j++) {
      if (dice[i].value + dice[j].value === requiredSum) return true;
    }
  }
  return false;
}

/** The single owned+untapped SET_ABILITIES entry with the highest top value, or null. Comparing by top
 * value only (not literally "best for every target") is good enough here -- a higher SET range always
 * reaches everything a lower one does, minus the low end, which DELTA_ABILITIES' own sum can usually make
 * up for anyway. */
function bestOwnedSetAbility(state, player) {
  let best = null;
  for (const ability of SET_ABILITIES) {
    const inst = findOwnedCardInstance(state, player, ability.faceId);
    if (!inst || inst.tapped) continue;
    if (!best || Math.max(...ability.values) > Math.max(...best.values)) best = ability;
  }
  return best;
}

/** @returns {{sum:number, count:number}} total delta and how many DELTA_ABILITIES entries contributed to
 * it (owned + untapped only). */
function ownedDeltaSum(state, player) {
  let sum = 0;
  let count = 0;
  for (const ability of DELTA_ABILITIES) {
    const inst = findOwnedCardInstance(state, player, ability.faceId);
    if (!inst || inst.tapped) continue;
    sum += ability.delta;
    count += 1;
  }
  return { sum, count };
}

/** 歓楽街の支配LV2 (A006B)'s own AREA006C ACTION is CHANGE(2K,7Z) (pay 2K, gain 7Z -- confirmed in
 * data/game.json, NOT the 2K-for-1-unit rate this code originally assumed before 2026-10-15), and Z
 * freely substitutes for any A/B/C unit at payment time (see executor.resolvePayment's zPool). Read
 * live via getAreaRowConversionRatio below (parsing AREA006C's own ACTION) rather than hardcoding the
 * 2:7 numbers directly -- this exact kind of stale hardcoded ratio (written against an old version of a
 * card's own ACTION, never updated when the user later retuned it) is the same bug class as this
 * session's FARM_K_THRESHOLD fix just below; reading it from the row instead of a constant means a
 * future retune of AREA006C's CHANGE can never silently desync this heuristic again. The original
 * "2x total unit count" formula (bugged at `*2`, several times too strict -- e.g. required 30K for
 * 王都建設's 15 units when 3 applications of CHANGE(2K,7Z) = 6K would do) is corrected to
 * `ceil(unitCount / gainTotal) * payK`. Per user spec, in strict priority order
 * (王都建設 > 中央広場 > 凱旋門 > 聖王城 > 円形闘技場: "左が最優先で資源をためて取りに行く（見えている場
 * 合） そうでなければとれるものをとる") -- ONLY the single highest-priority currently-reachable target
 * credits anything (see the `break` in the loop below): held K commonly clears more than one target's
 * threshold at once (e.g. 30K clears all 5), and awarding every one of those simultaneously would credit
 * a pile of K as if it could fund all 5 monuments at once, when in reality spending it funds only one.
 * "他プレイヤーの動向も見るようにしたい" applies to exactly this group of 5 -- see monumentAtRiskFromOpponents. */
/** Lazily parses AREA006C's own ACTION (CHANGE(2K,7Z) as of this writing) into {payK, gainTotal} --
 * memoized module-wide since `index` never changes mid-process and this is cheap to compute once.
 * Defensively falls back to the pre-2026-10-15 {payK:2, gainTotal:1} assumption if AREA006C's ACTION
 * is ever something other than a single plain CHANGE(K,...) (e.g. mid-redesign) -- same conservative
 * "don't crash, just under-credit" posture every other NAME-matched bespoke check in this file takes. */
let cachedEntertainmentConversionRatio = null;
function getEntertainmentDistrictConversionRatio(index) {
  if (cachedEntertainmentConversionRatio) return cachedEntertainmentConversionRatio;
  cachedEntertainmentConversionRatio = { payK: 2, gainTotal: 1 };
  try {
    const row = getAreaRow(index, 'AREA006C');
    const commands = lowerProgram(parse(row.ACTION));
    const changeCmd = commands.find((c) => c.type === 'CHANGE');
    const payK = changeCmd.pay.find((p) => p.resource === 'K' || p.resource === 'ANY'); // ANY: どの資源でも(2026-11-26、酒場)
    const gainTotal = changeCmd.gain.reduce((sum, g) => sum + g.count.value, 0);
    if (payK && payK.count.kind === 'literal' && gainTotal > 0) {
      cachedEntertainmentConversionRatio = { payK: payK.count.value, gainTotal };
    }
  } catch {
    // Keep the conservative fallback above.
  }
  return cachedEntertainmentConversionRatio;
}

const ENTERTAINMENT_DISTRICT_FACE_ID = 'A006B';
const ENTERTAINMENT_DISTRICT_ROWS = [
  { name: '酒場の支配LV2で帝都建設を獲得(3R以降)', targetFaceId: 'M404' },
  { name: '酒場の支配LV2でフォルム（中央広場）を獲得(3R以降)', targetFaceId: 'M007' },
  { name: '酒場の支配LV2でティトゥス凱旋門を獲得(3R以降)', targetFaceId: 'M004' },
  { name: '酒場の支配LV2でパンテオン神殿を獲得(3R以降)', targetFaceId: 'M008' },
  { name: '酒場の支配LV2でコロッセオを獲得(3R以降)', targetFaceId: 'M009' },
];

/** 農園/小麦畑の支配 (either tier, either card -- "小麦畑も農園と同じ扱い" per user spec): a flat "held
 * enough K to fully fund 大交易所 (COST=14C as of 2026-10-13, the heaviest of its 3 reachable targets --
 * 大城塞/聖域 need less) via 城下町/大聖堂/ギルド's own 1:1 ALL-conversion" check, rather than 3 separate
 * per-target rows (simplified by the user from the original per-target design). FARM_ROW_NAME's own "13K"
 * text is stale (大交易所's COST was 13C when this row was named, now 14C) -- left as-is rather than
 * renamed, since renaming it would also require renaming the matching row in 評価値_戦略 or this bonus
 * would silently stop looking up any value at all; same "label is cosmetic, doesn't affect scoring"
 * precedent as SINGLE_DIE_ROWS' own stale "+1"/"+3" row names elsewhere in this file. 2026-10-14 bug fix:
 * FARM_K_THRESHOLD itself (the actual number this code checks against) had drifted to 13 and was never
 * updated when the cost changed to 14 -- fixed here. */
const FARM_ROW_NAME = '農園または小麦畑の支配で13Kいじょうためる';
const FARM_FACE_IDS = ['A005A', 'A005B', 'A004A', 'A004B'];
const FARM_K_THRESHOLD = 14;

/** 目を足す数(bonus/delta)はカードのTAP(SELF+n)から読む (2026-12-05, per user「宮廷人 かえました」-- +5→+4。今までは
 * ここに数字を書いていたので、カードを変えるたびに直す必要があった)。読めない時は書いてある数のまま。 */
const syncedIndexes = new WeakSet();
function syncDeltasFromData(index) {
  if (!index || typeof index !== 'object' || syncedIndexes.has(index)) return;
  syncedIndexes.add(index);
  const deltaOf = (faceId) => {
    try {
      const m = /SELF\+(\d+)/.exec(String(getCardRow(index, faceId).TAP || ''));
      return m ? Number(m[1]) : null;
    } catch (e) { return null; }
  };
  for (const row of SINGLE_DIE_ROWS) { const d = deltaOf(row.ownedFaceId); if (d !== null) row.bonus = d; }
  for (const ability of DELTA_ABILITIES) { const d = deltaOf(ability.faceId); if (d !== null) ability.delta = d; }
}

/** @returns {number} the total 評価値_戦略 incentive bonus for playerId in state, at state's current round. */
function monumentIncentiveScore(state, index, playerId, table) {
  syncDeltasFromData(index);
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return 0;
  const round = state.round || 1;
  let total = 0;

  for (const { name, ownedFaceId, bonus, targetFaceId } of SINGLE_DIE_ROWS) {
    const cardInst = findOwnedCardInstance(state, player, ownedFaceId);
    if (!cardInst || cardInst.tapped) continue;
    if (!isMonumentUnclaimed(state, targetFaceId)) continue;
    const threshold = parseMonumentThreshold(getCardRow(index, targetFaceId).DICE);
    if (threshold === null) continue;
    const requiredDieValue = threshold - bonus;
    if (requiredDieValue < 1 || requiredDieValue > 6) continue;
    if (!hasQualifyingDie(player, requiredDieValue)) continue;
    total += incentiveValue(table, name, round);
  }

  const setAbility = bestOwnedSetAbility(state, player);
  const { sum: deltaSum, count: deltaCount } = ownedDeltaSum(state, player);
  const totalDieBoostSources = deltaCount + (setAbility ? 1 : 0);
  // 2026-10-14追加: 能力1個+ダイス2個のグループ配置合計というルート(hasQualifyingDiePair's own doc参照)
  // は、既存の「同じダイスに能力2個以上」ルートより条件が緩い(能力1個だけで良い)ので、所有+未タップの
  // DELTA_ABILITIESが1個でもあれば下のループ自体には入る(SET_ABILITIESは対象外、スコープを絞るため)。
  const ownedUntappedDeltaAbilities = DELTA_ABILITIES.filter((ability) => {
    const inst = findOwnedCardInstance(state, player, ability.faceId);
    return inst && !inst.tapped;
  });
  if (totalDieBoostSources >= 2 || ownedUntappedDeltaAbilities.length >= 1) {
    for (const { name, targetFaceId } of COMBO_TARGETS) {
      if (!isMonumentUnclaimed(state, targetFaceId)) continue;
      const threshold = parseMonumentThreshold(getCardRow(index, targetFaceId).DICE);
      if (threshold === null) continue;
      let reachable = false;
      // 同じダイス1個に能力2個以上を重ねる(既存)。
      if (totalDieBoostSources >= 2) {
        if (deltaSum > 0) {
          const requiredDieValue = threshold - deltaSum;
          reachable = requiredDieValue >= 1 && requiredDieValue <= 6 && hasQualifyingDie(player, requiredDieValue);
        }
        if (!reachable && setAbility && hasAnyQualifyingDie(player)) {
          reachable = setAbility.values.some((v) => v + deltaSum === threshold);
        }
      }
      // 能力1個+ダイス2個のグループ配置合計(新規)。
      if (!reachable) {
        for (const ability of ownedUntappedDeltaAbilities) {
          const requiredSum = threshold - ability.delta;
          if (requiredSum >= 2 && requiredSum <= 12 && hasQualifyingDiePair(player, requiredSum)) { reachable = true; break; }
        }
      }
      if (reachable) {
        total += incentiveValue(table, name, round);
        break; // only the single highest-priority reachable target credits anything -- see COMBO_TARGETS' own doc
      }
    }
  }

  if (findOwnedCardInstance(state, player, ENTERTAINMENT_DISTRICT_FACE_ID)) {
    const heldK = player.resources.K || 0;
    const { payK, gainTotal } = getEntertainmentDistrictConversionRatio(index);
    for (const { name, targetFaceId } of ENTERTAINMENT_DISTRICT_ROWS) {
      if (!isMonumentUnclaimed(state, targetFaceId)) continue;
      const unitCount = lowerCostList(getCardRow(index, targetFaceId).COST).reduce((sum, item) => sum + item.count, 0);
      // -1 (2026-10-15, per user spec: "15単位必要、14もあれば まず獲得できるので" -- a round-3+ player
      // realistically already holds at least 1 real A/B/C/Z unit from elsewhere, so funding the K-via-Z
      // conversion route for only unitCount-1 of the total is close enough to credit; the real build
      // check (board.getBuildCandidates/isCandidateAffordable) still enforces exact affordability at
      // decision time regardless -- this is only the forward-looking incentive signal, not a promise).
      const requiredK = Math.ceil(Math.max(0, unitCount - 1) / gainTotal) * payK;
      if (heldK < requiredK) continue;
      if (monumentAtRiskFromOpponents(state, index, playerId, targetFaceId)) continue;
      total += incentiveValue(table, name, round);
      break; // only the single highest-priority reachable target credits anything -- see this const's own doc
    }
  }

  if (ownsAnyFace(state, player, FARM_FACE_IDS) && (player.resources.K || 0) >= FARM_K_THRESHOLD) {
    total += incentiveValue(table, FARM_ROW_NAME, round);
  }

  return total;
}

module.exports = { buildMonumentIncentiveTable, incentiveValue, monumentIncentiveScore };

})();
