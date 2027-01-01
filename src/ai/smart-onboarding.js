(function () {
'use strict';

/**
 * "AI LV4" smart onboarding policy -- hand-authored domain knowledge (game.xlsx's 評価値_JOB/評価値_初期資源
 * sheets) driving the onboarding decisions the ordinary random-onboarding AI (LV1-3, see
 * game-runner.js's own doc on why RESOURCE/CON/JOB stay random there) never bothered with. Only
 * resource-card selection is implemented so far (2026-08-27); CON/JOB selection are a planned follow-up
 * -- see this file's own git history once added.
 *
 * Design (agreed with the user, 2026-08-27): "基本的には資源カードは数字の大きい2枚をとります ただし
 * 自分の持っているCONの片面と相性の悪い初期資源はマイナス評価します 逆に自分の持っているCONや見えている
 * JOBと相性のいいカードはプラス評価します" -- the "数字" is each RESOURCE card's own START_ORDER (a
 * plain data field, not a computed eval-table score -- confirmed 2026-08-27), adjusted by summing
 * 評価値_初期資源's synergy value for every name relevant to this pick: both faces of the player's own dealt CON
 * (confirmed: a penalty applies if EITHER face clashes, not just the one that ends up chosen later) plus
 * every JOB currently visible in state.jobPool. The adjustment is added directly onto START_ORDER itself
 * (confirmed via a worked example: "先行順6のカードが-2だったら4扱い"), not treated as a mere tie-break,
 * so a strong enough synergy can outrank a card that would otherwise win on raw START_ORDER alone. Ties
 * (equal effective order) fall back to ascending numeric ID, matching the original random-pick code's own
 * tie-shape (deterministic, not random) now that this path is no longer randomized at all.
 *
 * Requires state.jobPool to already be populated (setup.dealJobPool) -- per user confirmation, real
 * physical play already reveals the JOB pool before resource cards are chosen (main.js's own setup order
 * already does this correctly; only game-runner.js's Node-only AI driver had this backwards -- see its
 * own fix alongside this file).
 */

const { getCardRow } = require('../data-loader');
const { synergyValue } = require('./resource-card-synergy');
const conJobSynergy = require('./con-job-synergy');
const evalAll = require('./eval-all');
const rng = require('../rng');
const setup = require('../setup');
const { cloneState } = require('../game-state');

function numericIdSuffix(id) {
  return Number(String(id).replace(/^[A-Z]+/, ''));
}

/**
 * @param {string[]} candidateIds - the 5 dealt RESOURCE card ids for this player.
 * @param {GameState} state - state.jobPool must already be populated.
 * @param {DataIndex} index
 * @param {Object} synergyTable - see resource-card-synergy.js's buildResourceSynergyTable.
 * @param {string} conPhysicalId - the player's own dealt CON card (e.g. "CON002").
 * @returns {string[]} the 2 ids to keep, best-first.
 */
function pickResourceCards(candidateIds, state, index, synergyTable, conPhysicalId) {
  const conFaceNames = ['A', 'B']
    .map((face) => {
      try { return getCardRow(index, `${conPhysicalId}${face}`).NAME; } catch (e) { return null; }
    })
    .filter(Boolean);
  const jobNames = (state.jobPool || []).map((jobId) => getCardRow(index, jobId).NAME);
  const relevantNames = [...conFaceNames, ...jobNames];

  const scored = candidateIds.map((id) => {
    const row = getCardRow(index, id);
    const synergy = relevantNames.reduce((sum, name) => sum + synergyValue(synergyTable, name, row.ONCE), 0);
    const baseOrder = typeof row.START_ORDER === 'number' ? row.START_ORDER : 0;
    return { id, effectiveOrder: baseOrder + synergy };
  });

  scored.sort((a, b) => b.effectiveOrder - a.effectiveOrder || numericIdSuffix(a.id) - numericIdSuffix(b.id));
  return scored.slice(0, 2).map((s) => s.id);
}

/**
 * Finds every outcome actually reachable this turn from `state` for `playerId`, via a single real legal
 * move (2026-08-27, for pickJob's own reachability check -- per user spec: "実際に獲得できるカードにか
 * ぎる ダイス目が悪くて取れないなど"). Reuses the real MoveGenerator/Simulator rather than re-deriving
 * board legality/affordability here, so this stays correct if either one's own rules ever change.
 * Deliberately only 1-ply (does every currently-legal move immediately achieve X), not a multi-move
 * search -- matches every worked example the user gave (a single die placement either builds a card or
 * grants a color die).
 * @returns {{cardFaceIds: Set<string>, colorDiceGained: boolean}}
 */
function findReachableOutcomes(state, index, playerId, moveGenerator, simulator) {
  const outcomes = { cardFaceIds: new Set(), colorDiceGained: false };
  const player = state.players.find((p) => p.id === playerId);
  const beforeColorCount = player.dice.filter((d) => d.kind === 'COLOR').length;
  const moves = moveGenerator.generateMoves(state, index, playerId, { hasPlacedDieThisTurn: false });
  for (const move of moves) {
    const { state: resultState, result } = simulator.apply(state, index, move);
    if (!result.success) continue;
    if (result.candidate) {
      const faceId = result.candidate.type === 'BUILD_NEW' ? result.candidate.faceId : result.candidate.toFaceId;
      outcomes.cardFaceIds.add(faceId);
    }
    const resultPlayer = resultState.players.find((p) => p.id === playerId);
    if (resultPlayer.dice.filter((d) => d.kind === 'COLOR').length > beforeColorCount) {
      outcomes.colorDiceGained = true;
    }
  }
  return outcomes;
}

/** The single best 評価値_JOB value achievable this turn for (jobId, conFaceId), given `state` already has
 * that JOB/CON face's ONCE effects (and the player's own already-chosen RESOURCE cards' ONCE effects)
 * applied -- see pickJobAndConFace's own doc for how that clone gets built. Candidates considered:
 *   - The CON face's own row -- unconditional (choosing it IS achieving it, no board-state check).
 *   - Every LV1 card row that's actually reachable this turn (findReachableOutcomes).
 *   - The "D" row (renamed from "色ダイス" 2026-08-28), if gaining a color die is actually reachable
 *     this turn.
 * Only non-negative candidates are ever picked (2026-08-27, per user spec: "マイナスのついている組み合
 * わせは選ばない") -- if every candidate here is negative, returns -Infinity so this (job, face) pair
 * always loses to any pairing with a genuine non-negative option. Never sums multiple simultaneously-
 * achievable rows together (confirmed with the user: take the single best one). */
function bestAchievableSynergyValue(state, index, playerId, jobId, conFaceId, synergyTable2, moveGenerator, simulator) {
  const candidates = [];
  const conFaceName = getCardRow(index, conFaceId).NAME;
  candidates.push(conJobSynergy.synergyValue(synergyTable2, conFaceName, jobId));

  const reachable = findReachableOutcomes(state, index, playerId, moveGenerator, simulator);
  for (const faceId of reachable.cardFaceIds) {
    const cardName = getCardRow(index, faceId).NAME;
    candidates.push(conJobSynergy.synergyValue(synergyTable2, cardName, jobId));
  }
  if (reachable.colorDiceGained) {
    candidates.push(conJobSynergy.synergyValue(synergyTable2, conJobSynergy.COLOR_DICE_ROW_NAME, jobId));
  }

  const nonNegative = candidates.filter((v) => v >= 0);
  return nonNegative.length > 0 ? Math.max(...nonNegative) : -Infinity;
}

/** Builds a throwaway clone of `state` with jobId drafted, conFace chosen, and the player's own
 * already-owned RESOURCE cards' ONCE effects applied -- exactly the real onboarding sequence (see
 * setup.chooseJob/chooseConFace/receiveInitialResources), just run against a disposable clone so
 * evaluating a candidate never touches the real game. state.jobPool must still contain jobId (not yet
 * actually drafted for real). */
function simulateOnboardingChoice(state, index, playerId, jobId, face) {
  const clone = cloneState(state);
  setup.chooseJob(clone, index, playerId, jobId);
  const conPhysicalId = clone.players.find((p) => p.id === playerId).conPhysicalId;
  setup.chooseConFace(clone, index, playerId, face);
  setup.receiveInitialResources(clone, index, playerId);
  return { clone, conFaceId: `${conPhysicalId}${face}` };
}

/**
 * Picks the best JOB to draft from state.jobPool (2026-08-27, "AI LV4" -- per user design: for every
 * (JOB, CON face) combination, simulate through the resulting onboarding state and take the best
 * achievable 評価値_JOB value (see bestAchievableSynergyValue) -- excluding negative-only combos entirely.
 * The JOB associated with the single highest value across BOTH of the player's CON faces wins; ties broken
 * uniformly at random (per user spec: "評価値が同じなら最上位評価値の中からランダムに選ぶ"). Does NOT
 * commit anything -- purely picks which jobId setup.chooseJob should then be called with for real.
 * @param {GameState} state - state.jobPool populated, playerId not yet onboarded.
 * @param {string[]} [excludeFaceIds] - optional, JOB faces to never consider even if present in
 *   state.jobPool (2026-09-26, per user request: "チュートリアルではAIは町人は選ばない" -- main.js's own
 *   ONBOARDING branch passes ['JOB001A'] (一般市民, 2026-10-11 redesign renamed from the old bare
 *   'JOB001') here only while tutorialModeActive; every other caller (including src/ai/game-runner.js's
 *   own CLI battle driver) omits this and sees identical behavior to before).
 * @returns {string} the chosen jobId.
 */

/** 建築家(JOB010)は3以上の目(2027-01-01まで4以上)で働くので、ジョブを選ぶ時に初めの色ダイスで3以上の目が2個以上あれば点数を足す (2026-12-22, per user
 * 「初めのダイス目の456の数の差で選ばれやすくしたい」→「２個以上+30にする？」→ 数えた結果を見て「+30で」)。150試合で、場に出た時に選ばれる
 * 割合が11%から80%(ほかのジョブと同じくらい)になった。続けて「3こいじょうなら+100」(3個以上は+100、2個は+30のまま。
 * 前に数えた「3個+100」の形では、3個の人は建築家が残っていれば13回中13回選んだ)。ジョブを選ぶ時点で持っているのは初期の色ダイスだけ。
 * bonuses: 4以上の目の数 -> 足す点(多い方から見る)。 */
const ARCHITECT_HIGH_DICE = { jobId: 'JOB010', minValue: 3, bonuses: [{ count: 3, bonus: 100 }, { count: 2, bonus: 30 }] };
// 道化師はどの組も評価値ALLで0点なので、ジョブ選びでいつも+10する (2026-12-22, per user「とりあえず　道化+10して」)。
// 評価値ALLのマスに書くと進化AIの自動更新で消えるので、ここで足す。
const CLOWN_JOB_BONUS = { jobId: 'JOB003', bonus: 10 };
function clownJobBonus(jobId) {
  return jobId === CLOWN_JOB_BONUS.jobId ? CLOWN_JOB_BONUS.bonus : 0;
}

// 権力者(JOB005)は、ジョブを選ぶ時に通常カードのショップに図書館の支配が見えていなければ-20、図書館の支配も酒場の支配も
// 見えていなければ-40 (2026-12-31, per user「図書館が見えてなければ-20 両方見えていなければ-40」。前に教わった「酒場の支配か
// 図書館の支配が見えてると権力者に行きやすいが どちらも見えてないとつらい 必ずしもそれらを自分でとる必要はなく ほかの人に
// とってもらって 強化されたエリアに行けばいい」)。酒場の支配だけ見えていない時は引かない。見るのはその時点のショップの枠だけ。
const POWER_NEEDS_SHOP = { jobId: 'JOB005', libraryFaceId: 'A002A', tavernFaceId: 'A006A', libraryMissing: 20, bothMissing: 40 };
function powerShopPenalty(state, jobId) {
  if (jobId !== POWER_NEEDS_SHOP.jobId) return 0;
  const slots = Object.values((state.shops && state.shops.NORMAL && state.shops.NORMAL.slots) || {});
  const library = slots.includes(POWER_NEEDS_SHOP.libraryFaceId);
  const tavern = slots.includes(POWER_NEEDS_SHOP.tavernFaceId);
  if (!library && !tavern) return POWER_NEEDS_SHOP.bothMissing;
  if (!library) return POWER_NEEDS_SHOP.libraryMissing;
  return 0;
}

function architectHighDiceBonus(state, playerId, jobId) {
  if (jobId !== ARCHITECT_HIGH_DICE.jobId) return 0;
  const player = state.players.find((p) => p.id === playerId);
  const high = (player.dice || []).filter((d) => d.kind === 'COLOR' && d.value >= ARCHITECT_HIGH_DICE.minValue).length;
  const tier = ARCHITECT_HIGH_DICE.bonuses.find((t) => high >= t.count);
  return tier ? tier.bonus : 0;
}

/** 料理人(JOB011)は小麦畑の支配か農園の支配が取れる時は強いが、そうでないと弱いので、ジョブを選ぶ時に最初の手番で
 * どちらもダイス1個で取れない(findReachableOutcomesに無い)なら点数を下げる (2026-12-02, per user「料理人は どちらかが
 * 取れるときは強いがそうでないと弱い」→「最初の手番で、小麦畑の支配か農園の支配のどちらも取れないなら…-20」「A」、2026-12-02 「料理人の-30 -50に」で-50、同日「-100にして」で-100)。
 * 性格の表・裏ごとに(初期資源が変わるので)調べる。 */
const COOK_NEEDS_FARM = { jobId: 'JOB011', faceIds: ['A004A', 'A005A'], penalty: 100 };
// 料理人の特化戦略では、取れなければ料理人にならない(per user「1R 1T 小麦畑か農園をとる 取れなければ
// 料理人にならない」、2026-12-03)。ほかのジョブより必ず低くなるよう大きく引く。
const COOK_NO_FARM_EXCLUDE = 1e6;
// 性格などで増えるダイス(憤怒のADD(D)など)は、まだ振っていないので目が分からない -- 試しに振った目では数えない (2026-12-10, per user
// のバグ報告「なんで初手でとらなかったの」-- 試しの憤怒のダイスが1だったので小麦畑が取れると見て料理人を選び、本当は3で取れなかった)。
// ジョブを選ぶ時に持っているダイスだけで調べる。
function cookNoFarmPenalty(clone, index, playerId, jobId, moveGenerator, simulator, originalState) {
  if (jobId !== COOK_NEEDS_FARM.jobId) return 0;
  if (originalState) {
    const before = originalState.players.find((p) => p.id === playerId);
    const known = new Set(((before && before.dice) || []).map((d) => d.id));
    const me = clone.players.find((p) => p.id === playerId);
    if (me) me.dice = me.dice.filter((d) => known.has(d.id));
  }
  const reachable = findReachableOutcomes(clone, index, playerId, moveGenerator, simulator);
  if (COOK_NEEDS_FARM.faceIds.some((id) => reachable.cardFaceIds.has(id))) return 0;
  return COOK_NO_FARM_EXCLUDE; // 画面のAIのジョブ選びは方針なしのMoveGeneratorを渡すので、方針の有無に関係なくいつも外す
}

function pickJob(state, index, playerId, synergyTable2, moveGenerator, simulator, rngState, excludeFaceIds) {
  let bestValue = -Infinity;
  let bestJobIds = [];
  const candidateJobIds = excludeFaceIds && excludeFaceIds.length
    ? state.jobPool.filter((jobId) => !excludeFaceIds.includes(jobId))
    : state.jobPool;
  for (const jobId of candidateJobIds) {
    let jobValue = -Infinity;
    for (const face of ['A', 'B']) {
      const { clone, conFaceId } = simulateOnboardingChoice(state, index, playerId, jobId, face);
      // その試合のクエストとジョブ・性格の相性も足す (2026-12-05, per user「クエストとJOBや性格との相性…できるようにしたい」、
      // 例「モニュメント枚数だと宮廷人+ / モニュメント必要資源だと宮廷人-」)。評価値ALLのクエストの行から。
      const value = bestAchievableSynergyValue(clone, index, playerId, jobId, conFaceId, synergyTable2, moveGenerator, simulator)
        - cookNoFarmPenalty(clone, index, playerId, jobId, moveGenerator, simulator, state)
        + evalAll.questPairSum(synergyTable2, state, jobId) + evalAll.questPairSum(synergyTable2, state, conFaceId);
      if (value > jobValue) jobValue = value;
    }
    jobValue += architectHighDiceBonus(state, playerId, jobId);
    jobValue += clownJobBonus(jobId);
    jobValue -= powerShopPenalty(state, jobId);
    if (jobValue > bestValue) {
      bestValue = jobValue;
      bestJobIds = [jobId];
    } else if (jobValue === bestValue) {
      bestJobIds.push(jobId);
    }
  }
  return bestJobIds[Math.floor(rng.next(rngState) * bestJobIds.length)];
}

/**
 * Picks the better of the player's own 2 CON faces, now that jobId is already fixed (2026-08-27, "AI
 * LV4") -- a direct lookup, no simulation needed (confirmed with the user: unlike JOB, which previews
 * both faces via a full reachability simulation, the CON face decision itself just compares
 * 評価値_JOB[jobId][faceA] vs [faceB] directly). Ties broken uniformly at random, same as pickJob.
 * @returns {'A'|'B'}
 */
function pickConFace(state, index, playerId, jobId, synergyTable2, rngState) {
  const conPhysicalId = state.players.find((p) => p.id === playerId).conPhysicalId;
  // 評価値ALLの性格×ジョブの点 + その性格の単体の強さ(評価値ALLの対角のマス、eval-all.js の soloValue 参照。
  // 2026-11-21, per user「表と裏を選ぶ時に、その性格の平均順位の良さも点にして足す」)。
  const values = ['A', 'B'].map((face) => {
    const name = getCardRow(index, `${conPhysicalId}${face}`).NAME;
    // その試合のクエストと性格の相性も足す (2026-12-05、pickJob と同じ)。
    return conJobSynergy.synergyValue(synergyTable2, name, jobId) + evalAll.soloValue(synergyTable2, `${conPhysicalId}${face}`)
      + evalAll.questPairSum(synergyTable2, state, `${conPhysicalId}${face}`);
  });
  if (values[0] === values[1]) return rng.next(rngState) < 0.5 ? 'A' : 'B';
  return values[0] > values[1] ? 'A' : 'B';
}

module.exports = { pickResourceCards, pickJob, pickConFace, COOK_NEEDS_FARM, ARCHITECT_HIGH_DICE, architectHighDiceBonus, CLOWN_JOB_BONUS, clownJobBonus, POWER_NEEDS_SHOP, powerShopPenalty };

})();
