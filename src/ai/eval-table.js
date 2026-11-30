(function () {
'use strict';

/**
 * Loads data/game.xlsx's "評価値" sheet (data/game.json's "評価値" key, converted generically by
 * tools/xlsx_to_json.py like any other sheet -- rows are {ID, "1R","2R","3R","4R"}) into a lookup
 * table: { 1: {ID: value}, 2: {...}, 3: {...}, 4: {...} }.
 *
 * Confirmed design (2026-08-01, see [[project-dice-wp]] chat with the user):
 *  - Base resource rows (VP/K/A/B/C/Z/wD/D/BZ) are the per-round value of *holding* one unit of that
 *    resource/die.
 *  - Card rows (A001A.."M012") are ONLY the qualitative value the data's own COST/VP/ONCE columns
 *    can't already express (ongoing PASSIVE/TAP worth, emblem set-collection value, board-altering
 *    ONCE effects like a MAP tier flip, etc.) -- printed VP, COST, and ONCE-granted resources (fixed
 *    counts like ADD(2wD) *and* dynamic ones like ADD(COUNT(天)*wD)) are deliberately NOT baked in
 *    here; Evaluator derives those automatically from the card's own data row instead, so tuning a
 *    resource's weight doesn't require re-entering every card that happens to grant it.
 *  - Upgrade (B-face) card values are cumulative, not incremental (e.g. A001A=20, A001B=30, not 10).
 *  - JOB/CON rows currently exist but are all blank (0) -- combination-dependent value not modeled
 *    yet, confirmed out of scope for the first AI pass.
 *  - The SHOP201-203 special-shop cards (A201/A202/B201/B202/C201/C202, both tiers, wave 1; A301/B301/
 *    C301, both tiers, wave 2 -- renumbered from a single A008/B008/C008 wave by the 2026-08-24
 *    SHOP201-203 rework's card renumbering) have no 1R entry (blank/0), and the wave-2 ids have no 2R
 *    entry either -- see setup.js's SPECIAL_SHOP_SLOT_IDS/prepareShops for the round gating that makes
 *    them structurally unbuildable that early. Same for M401/M402/M403 (晩餐会/王都建設/天空の塔), no 1R
 *    or 2R entry -- see isStructurallyBlankRound's own doc for why. Force-zeroed below (2026-09-14)
 *    regardless of what the sheet actually contains, in case a stray nonzero value ever drifts back in
 *    there (e.g. via training/mutation, or a hand edit) -- these cells are never meant to hold real data.
 */
function buildEvalTable(rawData) {
  const rows = rawData['評価値'] || [];
  const byRound = { 1: {}, 2: {}, 3: {}, 4: {} };
  for (const row of rows) {
    for (const round of [1, 2, 3, 4]) {
      const raw = row[`${round}R`];
      const value = isStructurallyBlankRound(row.ID, round) ? 0 : (typeof raw === 'number' ? raw : 0);
      byRound[round][row.ID] = EVAL_LOWER_BOUNDS[row.ID] !== undefined ? Math.max(EVAL_LOWER_BOUNDS[row.ID], value) : value;
    }
  }
  repairResourceTiers(byRound);
  return byRound;
}

/* 資源を何個持っている時に何点か (2026-11-30, per user「A12やB12やC12 より A4B4C4のほうが 使いやすい」→ 何個目かで点を上下させる
 * 案 + 回答: 〇・赤〇・青〇・黄〇・人脈 / ラウンド別 / 1,2,3,4,6,8,10個の7段 / 最初は1個あたり〇2・赤〇青〇黄〇3・人脈4 /
 * それは1個の点の下限でもある / 3＝＜A1＜A2＜A3＜A4 / 12・14個も)。評価値シートの行 "A_1","A_2",...,"A_14"(1R〜4R) が「その個数を持っている
 * 時の合計の点」。5・7・9・11・13個は前後の段の間を直線で、15個目からは1個ごとに1個あたりの値段の行("A")を足す。段の行が無ければ
 * 今まで通り「1個の値段(行 "A")× 個数」。 */
const RESOURCE_TIER_COUNTS = [1, 2, 3, 4, 6, 8, 10, 12, 14]; // 12・14個は「たくさん払うカード(晩餐会〇12・街道黄〇14など)があるから」(2026-11-30, per user)
const RESOURCE_TIER_FIRST_MIN = { K: 2, A: 3, B: 3, C: 3, Z: 4 };
const RESOURCE_TIER_STEP_MIN = 0.01; // 1段多いほうが必ず高い(同じ点にしない)
function resourceTierId(resource, count) {
  return `${resource}_${count}`;
}
/** 表(1R〜4R)の段の点を決まりに合わせて直す: 1個の点は下限以上、多い段ほど高い。進化AIの挑戦者にも使う。 */
function repairResourceTiers(table) {
  for (const round of [1, 2, 3, 4]) {
    const t = table[round];
    if (!t) continue;
    for (const resource of Object.keys(RESOURCE_TIER_FIRST_MIN)) {
      if (t[resourceTierId(resource, 1)] === undefined) continue;
      let prev = null;
      for (const n of RESOURCE_TIER_COUNTS) {
        const id = resourceTierId(resource, n);
        let value = typeof t[id] === 'number' ? t[id] : 0;
        if (prev === null) value = Math.max(RESOURCE_TIER_FIRST_MIN[resource], value);
        else value = Math.max(prev + RESOURCE_TIER_STEP_MIN, value);
        t[id] = Math.round(value * 1000) / 1000;
        prev = t[id];
      }
    }
  }
  return table;
}
/** resource を count 個持っている時の点(上の段の表から)。段の行が無ければ「1個の値段 × 個数」。 */
function resourceHoldingValue(table, round, resource, count) {
  if (!(count > 0)) return 0;
  const r = Math.max(1, Math.min(4, round));
  const t = table[r] || {};
  if (!(resource in RESOURCE_TIER_FIRST_MIN) || t[resourceTierId(resource, 1)] === undefined) return count * ((t[resource]) || 0);
  const at = (n) => t[resourceTierId(resource, n)];
  const last = RESOURCE_TIER_COUNTS[RESOURCE_TIER_COUNTS.length - 1];
  // 一番上の段より多い分は、1個あたりの値段の行("K","A"...)を1個ごとに足す (2026-11-30, per user「これは 10以上になったとき用」)。
  if (count >= last) return at(last) + (count - last) * Math.max(0, t[resource] || 0);
  for (let i = 0; i < RESOURCE_TIER_COUNTS.length; i++) {
    const n = RESOURCE_TIER_COUNTS[i];
    if (count === n) return at(n);
    if (count < n) {
      const lo = i === 0 ? 0 : RESOURCE_TIER_COUNTS[i - 1];
      const vLo = i === 0 ? 0 : at(lo);
      return vLo + (at(n) - vLo) * (count - lo) / (n - lo);
    }
  }
  return 0;
}

/** 資源・ダイス・白ダイス・VPの評価値の下限 (2026-11-30, per user のナビのバグ報告「酒場より1番LV2の方が資源総数増えるけど
 * 酒場が上？」→ 1Rの黄〇が-15.9などマイナスで、資源をもらう手が損に見えていた →「資源 ダイス 白ダイス VP の下限は0で」
 * 「いまマイナスのものは0」→ 0だと市場の赤〇・黄〇が価値0に見えたので「食料 下限1 ABCZ下限3で」)。下限より小さい値は下限として
 * 読む。進化AI(tools/ga_hillclimb.js)の挑戦者も同じ下限。 */
// 〇・赤〇・青〇・黄〇・人脈の行は、2026-11-30から「段の一番上(14個)より多い分の1個あたりの値段」だけに使う。最初の値を
// 赤〇青〇黄〇2・〇1.333・人脈2.667にした(per user「１５個目から2」)ので、赤〇・青〇・黄〇・人脈の下限は3→2に。
// 2026-11-30 その後「1個目3、2個目2.9、3個目2.8…」(1個ごとに0.1ずつ下がる)の初期値にして、15個目からは1.6(〇1.067・人脈2.133)
// にしたので、赤〇・青〇・黄〇の下限は2→1.6に。
const EVAL_LOWER_BOUNDS = { VP: 0, K: 1, A: 1.6, B: 1.6, C: 1.6, Z: 2, BZ: 0, D: 0, wD: 0, 'アンタップ見込み': 0, 'LVアップ見込み': 0, 'LVアップ見込み資源': 0, '見込みの減り': 0, 'カード獲得タップ': 0, '未使用タップ見込み': 0 };

/** Looks up id's evaluation value at `round` (clamped to 1..4 -- rounds are always 1-4 in this game,
 * but callers computing "value N rounds from now" can overshoot past 4). Missing ids (not in the
 * sheet at all) or blank cells both resolve to 0, not an error -- an unscored card should never crash
 * evaluation, just contribute nothing beyond its auto-derived VP/COST/ONCE value. */
function evalValue(table, round, id) {
  const clamped = Math.max(1, Math.min(4, round));
  const forRound = table[clamped];
  return (forRound && forRound[id]) || 0;
}

/** Whether id's cell at `round` is STRUCTURALLY blank -- the card/monument in question cannot possibly be
 * owned that early in a real game, so any nonzero value sitting there is meaningless noise, not a real
 * signal (2026-09-14, per user request: "進化で動かす評価値 1r 2rに出てこないカードは空白にしてくださ
 * い"). Two sources, both already-established round gates elsewhere in this codebase, just not previously
 * enforced ON the 評価値 table itself:
 *  - SHOP201-203 special-shop cards (board.js's own specialShopMinRound, see its doc): wave 1
 *    (A201/A202/B201/B202/C201/C202, either tier) can't be BUILT before round 2, so has no real 1R value;
 *    wave 2 (A301/B301/C301, either tier) can't be built before round 3, so has no real 1R OR 2R value.
 *    This function's own doc already claimed this convention existed (see buildEvalTable's header comment)
 *    -- it just wasn't actually enforced anywhere until now, which is how A202A's 1R cell drifted to a
 *    nonzero value over many generations of training/mutation despite being structurally unreachable.
 *  - M401-404 (宝物庫/天空の塔/晩餐会/王都建設, 2026-10-13の宝物庫追加でM401-403の3枚からM401-404の
 *    4枚に拡張): no hard round gate in code (setup.js's prepareShops holds them back in
 *    state.extraMonumentPool until any shop's own pool empties, not a fixed round), but per the user's own
 *    observation from real games, that practically never happens before round 3 -- treated the same as
 *    wave 2 here (no 1R or 2R value) on that basis.
 * Used by ga.js's randomGenome/mutateGenome/mutateGenomePercent to keep these cells pinned at exactly 0
 * through every generation, rather than wasting genome search space (and, once written back into
 * game.xlsx by tools/apply_evolved_genome.py, spreadsheet clarity) mutating a value nothing can ever
 * actually query in a real game. */
function isStructurallyBlankRound(id, round) {
  if (id === 'M401' || id === 'M402' || id === 'M403' || id === 'M404') return round <= 2;
  // 晩餐会食料生産相性のR3は使わない(R3は晩餐会のVPを今の〇の数で数える、evaluator.js参照) (2026-11-25, per user「消しといて」)。
  if (id === '晩餐会食料生産相性') return round === 3;
  const match = /^[A-Z]+(\d+)[A-Z]$/.exec(id);
  if (!match) return false;
  const num = Number(match[1]);
  if (num >= 200 && num < 300) return round === 1;
  if (num >= 300 && num < 400) return round <= 2;
  return false;
}

module.exports = { buildEvalTable, evalValue, isStructurallyBlankRound, EVAL_LOWER_BOUNDS, RESOURCE_TIER_COUNTS, RESOURCE_TIER_FIRST_MIN, resourceTierId, repairResourceTiers, resourceHoldingValue };

})();
