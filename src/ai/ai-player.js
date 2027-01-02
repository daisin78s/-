(function () {
'use strict';

const { compareDicePriority } = require('./die-priority');
const { compareExSlotPreference } = require('./slot-priority');
const turnFlow = require('../turn-flow');
const rng = require('../rng');
const executor = require('../executor');
const board = require('../board');
const scoring = require('../scoring');
// AIの読みの中のコピーは、カードを変わった物だけ写す(game-state.jsのcloneStateCow参照)。
const { cloneStateCow: cloneState, writableCard } = require('../game-state');
const { applyInPlace } = require('./simulator');
const { bareTapKind } = require('./move-generator');
const { getCardRow } = require('../data-loader');
const { parse } = require('../dsl-parser');
const { lowerProgram, lowerCostList } = require('../command-builder');
const { resourceHoldingValue } = require('./eval-table');
// ダイスの目を変える/☆にするだけのタップ(基礎学問・高等学問・幾何学)。#isPointlessDieTap参照。
const DIE_ONLY_TAP_KINDS = new Set(['SET_DICE_ANY', 'SET_DIE_VALUE', 'CHANGE_DIE_VALUE', 'SET_WILDCARD']);

// "AI LV5" cross-round lookahead (see AIPlayer's own crossRoundLookahead option doc): a solo dice-move
// candidate is exactly one of these 4 move types (matches the same list #rolloutScore's own
// hasPlacedDieThisTurn tracking already checks for).
const DICE_MOVE_TYPES = new Set(['PLACE_DIE', 'PLACE_WILDCARD_DIE', 'PLACE_DICE_GROUP', 'PASS_DIE']);

/** 考える時に使う軽い盤面(浅いコピー、元のstateは変えない): ログ・進み具合の記録・「ターン開始に戻す」用の控え・各プレイヤーの
 * 人生の記録(lifeStoryLog、ランキングの「人生」を見る画面用)を外す。ゲームの決まりはどれも読まないので選ぶ手は変わらない。
 * (lifeStoryLogは2026-11-24から、per user「(AIを早くする案)すべて」 -- 終盤には盤面の約1割5分の大きさになり、AIが盤面を
 * コピーするたびに一緒に写していた。) */
function lightState(state) {
  const players = Array.isArray(state.players)
    ? state.players.map((p) => (p && Array.isArray(p.lifeStoryLog) && p.lifeStoryLog.length > 0 ? { ...p, lifeStoryLog: [] } : p))
    : state.players;
  return { ...state, log: [], progressLog: [], undoCheckpoint: null, players };
}

/**
 * AIPlayer: picks ONE move at a time. "Generate legal moves -> evaluate -> pick the best" (confirmed
 * 2026-08-01, no randomness anywhere in this loop: ties are broken by move order, first-max wins, so
 * the same state always produces the same choice). Driving a whole turn (repeatedly calling selectMove
 * until END_TURN) or a whole game is deliberately NOT this class's job -- see game-runner.js -- so this
 * stays swappable for a different algorithm (minimax/MCTS/a genetic-algorithm-tuned Evaluator) without
 * touching how turns/games get driven, or MoveGenerator/Evaluator/Simulator's own logic.
 *
 * Lookahead (2026-08-03, per user feedback: "先読みの深さを増やす 次のターンまで読めるように...3R 4R
 * でVPの高いモニュメントが取れそうなら取りに行くように"): scoring only the state right after ONE move
 * (the original behavior, still available via lookaheadExtraTurns:0) can't see a build that only
 * becomes affordable after a *later* die placement -- e.g. banking resources now that only pay off once
 * a high-value die lands on a monument-eligible AREA on this player's *next* turn. selectMove now does
 * a bounded 2-stage search instead of pure 1-ply greedy:
 *   1. Score every legal move 1-ply deep (cheap -- this is the original algorithm), rank them.
 *   2. Expand only the top `beamWidth` candidates further, each via a GREEDY ROLLOUT that keeps playing
 *      this same player's own moves (1-ply greedy from here on, not more branching) through the rest of
 *      the current turn and `lookaheadExtraTurns` more of their own turns, then scores the final state.
 * The candidate whose rollout ends in the best state wins. Beam-limiting step 2 keeps the cost roughly
 * linear in lookaheadExtraTurns instead of exponential -- full exhaustive multi-ply search was not
 * attempted given this project's existing ~10s/game budget at 1-ply.
 *
 * Deliberate simplification (own-turns-only, no opponent modeling): the rollout never simulates any
 * other player's turn -- it just keeps calling this same playerId's own moves as if their next turn
 * were immediately available, ignoring whatever the board/shops/other players' resources would
 * actually look like after the real intervening turns. This means the rollout can't tell if a
 * monument/shop card it's "banking toward" gets taken by someone else first -- it only answers "can I,
 * personally, reach a better position a bit further out", not "will I actually get there uncontested".
 * Modeling opponents accurately would mean running their own AIPlayer.selectMove for every intervening
 * turn, which is both significantly more expensive and a separate, larger design step from this one.
 *
 * Default stays lookaheadExtraTurns:0 (no lookahead, the original behavior) -- turning it on measurably
 * slows a full game down (a real game went from ~10s to roughly a minute in local testing), so callers
 * opt in deliberately rather than every existing AIPlayer() construction (src/ai/game-runner.js's
 * playGame, tools/ai_batch_run.js, tools/ai_data_report.js) silently inheriting the cost. main.js's
 * "AI LV1"/"AI LV2" player-role selector is exactly this: two separate AIPlayer instances, one at each
 * setting (2026-08-03, per user feedback: "先程のAIをLV1 新しく作ったAIをLV2として...選べるように").
 */

/** メインアクション(ダイスを置く手)か。mainActionNearTieMargin用 (2026-11-26, per user のナビのバグ報告「初手小麦畑の意味」→「順番の差 実際訓練場が埋る可能性はある」→「同じ点数なら(誤差程度も含む)さきに点数が上がる方を優先でどう？ これはメインアクションで」)。 */
function isMainAction(move) {
  return !!move && (move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP');
}

class AIPlayer {
  /** @param {DataIndex} index
   *  @param {import('./move-generator').MoveGenerator} moveGenerator
   *  @param {import('./evaluator').Evaluator} evaluator
   *  @param {import('./simulator').Simulator} simulator
   *  @param {{lookaheadExtraTurns?: number, beamWidth?: number, maxRolloutMoves?: number,
   *    roundOverrides?: Object<number,{lookaheadExtraTurns?: number, beamWidth?: number,
   *    maxRolloutMoves?: number}>}} [options]
   *    lookaheadExtraTurns: how many of this player's own future turns (beyond the current one) the
   *      rollout plays through before scoring. Default 0 (pure 1-ply, no lookahead -- see this class's
   *      own doc for why the default stays cheap); pass 1 for "read through the next turn".
   *    beamWidth: how many top 1-ply candidates get a rollout at all (the rest are assumed unlikely to
   *      end up best after further search). Default 6.
   *    maxRolloutMoves: safety valve against a runaway rollout (mirrors game-runner.js's driveTurn
   *      MAX_MOVES), not a real gameplay limit. Default 60.
   *    roundOverrides (2026-08-10, "AI LV3": per user request "4Rのみ最後まで深堀させます" +
   *      "R4だけビーム幅も広げるでいきます"): {round: {...same 3 fields...}} -- for the given
   *      state.round, whichever of these 3 fields are present replace the base value above for that
   *      selectMove() call only (any field left out falls back to the base value, not 0/undefined).
   *      main.js's aiPlayerLv3 uses this for round 4: a generously large lookaheadExtraTurns/
   *      maxRolloutMoves (round 4 is the LAST round, so the own-turns-only rollout -- see this class's
   *      own doc -- naturally terminates once #greedyMove finds nothing left to do, i.e. once this
   *      player's dice for the round run out; a large cap just means that natural end is what actually
   *      stops it, not an artificial early cutoff, "reading to the very end" as requested) alongside a
   *      wider beamWidth (round 4 is also the only round where the extra cost is bounded -- there's no
   *      round 5 to also pay it in). Every other round, and every other AI level (LV1/LV2's shared
   *      AIPlayer instances never pass this option), keeps using the flat base values, unaffected.
   *    beamWidths (2026-09-13, per user request: "5→3→2→2→1のようにはできない？" -- a genuine multi-ply
   *      NARROWING beam search, one ply per own turn, as an alternative to the beamWidth/lookaheadExtraTurns
   *      rollout above (see #deepBeamSearch's own doc for exactly how it works and why it's a fully
   *      separate code path rather than a variant of #rolloutScore). When set (a non-empty array, e.g.
   *      [5,3,2,2,1]), OVERRIDES lookaheadExtraTurns/beamWidth entirely for that selectMove() call --
   *      every existing level leaves this unset/null, so nothing about their behavior changes.
   *    dieScarcityTieBreak (2026-08-28, "AI LV4", default false): when true, ties in selectMove's 1-ply
   *      score (several moves reaching the exact same score, e.g. multiple of this player's own dice can
   *      all reach the same outcome) are broken by src/ai/die-priority.js's compareDicePriority instead
   *      of plain move-generation order -- see that module's own doc for the exact rule. false/omitted
   *      (LV1/2/3) keeps selectMove byte-for-byte unchanged.
   *    preferExOnOwnTerritory (2026-08-31, "AI LV4", default false): when true, ties in selectMove's
   *      1-ply score are ALSO broken (checked before dieScarcityTieBreak) by src/ai/slot-priority.js's
   *      compareExSlotPreference -- among placements onto an AREA this player already owns, an EX slot is
   *      preferred over any other slot (see that module's own doc for why). Self-disables for round 4 (the
   *      user's own "4Rは例外で"). false/omitted (LV1/2/3) keeps selectMove byte-for-byte unchanged.
   *    crossRoundLookahead (2026-09-16, "AI LV5", default false): lets #rolloutScore peek 1 turn into the
   *      NEXT round instead of always stopping once this player's own dice for the CURRENT round run out
   *      early (see #rolloutScore's own doc on the exact mechanism and #forceOpponentsFinishRound for how
   *      the other 3 seats get fast-forwarded through their own remaining round dice). Motivation (per
   *      user): this game deals its strongest cards in round 2/3, so an own-turns-only rollout that never
   *      sees past the CURRENT round can't tell "hoard resources now, spend them on a round-3 card" from
   *      "spend them now" -- it just sees the immediate round's own numbers either way. Disabled (false)
   *      for LV1-4, whose #rolloutScore stays byte-for-byte unchanged. Never engages in round 4 (no round
   *      5 to peek into -- see #rolloutScore's own round check).
   */
  constructor(index, moveGenerator, evaluator, simulator, options) {
    this.index = index;
    if (index) buildVpIndex = index; // turnBuildVp がカードのVPを引くため
    this.moveGenerator = moveGenerator;
    this.evaluator = evaluator;
    this.simulator = simulator;
    // ローマ市街・図書館・市場の前に換える数を、この評価で一番良い1つに決める (2026-11-30, move-generator.jsの#withPreConvertedPlacements)。
    // 今の1手を決める時(#preConvertDeep)は、置いたあとこのターンのフリーアクションまで打った点で比べる (2026-11-30, per user
    // のナビのバグ報告(R3強化3枚)→ 案Aに「おねがい」-- 置いた直後の点では赤〇5個を選び、強化3枚に要る7個を選べなかった)。
    // 先読みの中では重くなるので、今まで通り置いた直後の点。
    if (moveGenerator && evaluator && typeof moveGenerator.preConvertScore !== 'function') {
      // 2026-12-03 (per user「読みを速くする直し」→「さきにおねがい」-- ローマ市街に置く手を作るだけで20秒かかる場面があった。
      // ダイス5個×エリア3つ×換える数の組み合わせごとに、フリーアクションまで打っていた):
      // - ダイスのidだけが違う同じ盤面は、1回だけ計算して使い回す(結果は同じ)。
      // - 1手の時間の上限の半分を過ぎたら、残りは置いた直後の点だけで比べる(ナビが固まらないように)。
      moveGenerator.preConvertScore = (st, pid) => {
        if (!this.#preConvertDeep || Date.now() > this.#preConvertDeadline) return evaluator.score(st, pid);
        const key = `${pid}|${equivalentStateKey(st)}`;
        let v = this.#preConvertMemo.get(key);
        if (v === undefined) {
          v = evaluator.score(this.#playFreeActionsThisTurn(st, pid), pid);
          this.#preConvertMemo.set(key, v);
        }
        return v;
      };
    }
    const opts = options || {};
    this.lookaheadExtraTurns = opts.lookaheadExtraTurns !== undefined ? opts.lookaheadExtraTurns : 0;
    this.beamWidth = opts.beamWidth || 6;
    this.maxRolloutMoves = opts.maxRolloutMoves || 60;
    this.beamWidths = opts.beamWidths || null;
    this.roundOverrides = opts.roundOverrides || {};
    this.dieScarcityTieBreak = !!opts.dieScarcityTieBreak;
    this.preferExOnOwnTerritory = !!opts.preferExOnOwnTerritory;
    this.crossRoundLookahead = !!opts.crossRoundLookahead;
    // mainActionTieBreak (2026-11-26, per user のナビのバグ報告「初手小麦畑の意味」→「順番の差 実際訓練場が埋る可能性はある」→「10点幅はやめて 同点なら さきに点数が上がる方」。10点幅は200試合中189試合で平均2.65位と弱かった):
    // 先読みは自分の手番だけを並べるので、「後で行けばいい」場所が相手に埋められることを数えていない。メインアクション(ダイスを置く手)で
    //  - 先読みの点が同じなら、その場の点(1手先の点)が高い方
    //  - 一番良い道の「次の手番のダイスを置く手」と今の手を入れ替えた道も打ってみて、点が同じ以上で、その場の点が高ければそちら
    // を選ぶ(先に点が上がる方を取る)。全ラウンド。R4の終盤の読み切りは別の仕組みでそのまま。
    this.mainActionTieBreak = !!opts.mainActionTieBreak;
    // Hard wall-clock cap on one selectMove() call's own-turns-only rollout (2026-09-14, per user
    // report: a replay showed 40-56s decisions in round 4). Root cause found and fixed separately
    // (see #rolloutScore's own GAME_END check below) -- this is a safety net on TOP of that fix, not
    // instead of it, for whatever other expensive-but-legal exploration this own-turns-only rollout
    // might still stumble into (e.g. the legitimate multi-map resource-generation chains found during
    // that investigation, which are real but not worth arbitrarily deep exploration this late in a
    // round). 0/null/Infinity disables it -- tests that construct AIPlayer directly never pass this,
    // so their determinism (see this class's own top-of-file doc) is unaffected as long as they finish
    // well under the default. Checked only inside the rollout loops, never around the cheap top-level
    // 1-ply scoring pass, so selectMove always returns at least that 1-ply-best move no matter what.
    this.maxDecisionTimeMs = opts.maxDecisionTimeMs !== undefined ? opts.maxDecisionTimeMs : 10000;
    // 終盤の読み切り (2026-11-24, per user「終盤全検索すれば見つけれる順だと思います」): R4では、この時間(ms)だけ
    // 自分の手を全部調べて(相手は動かない=邪魔なし)、ゲーム終了時の点が一番高い道の最初の手を選ぶ。0なら使わない
    // (進化AIなど、たくさん試合を打つ所では使わない -- main.jsのナビ・対戦相手のLV3だけが使う)。
    this.endgameSearchMs = opts.endgameSearchMs || 0;
  }

  /** Resolves the base lookaheadExtraTurns/beamWidth/maxRolloutMoves against this.roundOverrides[round]
   * (see the constructor's own doc) -- a no-op (returns the flat base values unchanged) whenever round
   * has no override entry, so every AIPlayer built without roundOverrides behaves exactly as before. */
  #effectiveOptions(round) {
    const override = this.roundOverrides[round] || {};
    return {
      lookaheadExtraTurns: override.lookaheadExtraTurns !== undefined ? override.lookaheadExtraTurns : this.lookaheadExtraTurns,
      beamWidth: override.beamWidth !== undefined ? override.beamWidth : this.beamWidth,
      maxRolloutMoves: override.maxRolloutMoves !== undefined ? override.maxRolloutMoves : this.maxRolloutMoves,
      beamWidths: override.beamWidths !== undefined ? override.beamWidths : this.beamWidths,
    };
  }

  /** The full forced-move chain, checked (in this fixed order) before ANY scored search -- shared by
   * selectMove's own top-level call and #greedyMove's per-step call during a rollout (2026-08-31,
   * factored out of what used to be 2 separately-maintained copies of this exact same chain). Returns
   * the first applicable forced Move, or null if none applies -- see each MoveGenerator#forcedXxx
   * method's own doc for why it exists and why the order matters. */
  #checkForcedMoves(state, playerId, context) {
    const forcedCookFarm = this.#forcedCookFarmMove(state, playerId, context);
    if (forcedCookFarm) return forcedCookFarm;
    // 使用料はすぐ取る(暴食などで上限のある資源は除く -- move-generator.jsのforcedImmediateFeeMove参照、2026-11-23)。
    const forcedFee = this.moveGenerator.forcedImmediateFeeMove ? this.moveGenerator.forcedImmediateFeeMove(state, this.index, playerId) : null;
    if (forcedFee) return forcedFee;
    const forcedPureGainC = this.moveGenerator.forcedPureGainCTap(state, this.index, playerId, context);
    if (forcedPureGainC) return forcedPureGainC;
    const forcedFeeConversion = this.moveGenerator.forcedFeeConversionMove(state, this.index, playerId);
    if (forcedFeeConversion) return forcedFeeConversion;
    // 色欲+権力者で赤〇を全部〇に変える決まり(2026-11-02)は、赤〇が人脈のように使えるようになったのでやめた (2027-01-02、変えると損)。
    const forcedLustPowerBrokerAK = null;
    if (forcedLustPowerBrokerAK) return forcedLustPowerBrokerAK;
    const forced = this.moveGenerator.forcedBzConversionMove(state, this.index, playerId, context,
      (before, candidates) => this.#chooseCourtierTap(before, playerId, context, candidates));
    if (forced) return forced;
    // 料理人(forcedJob004ConversionMove)・訓練場のためのK作り(forcedTrainingGroundKPrepMove)・訓練場に置く
    // (forcedTrainingGroundMove)の「必ずやる手」は外した (2026-11-25, per user「今なら外してもいいよね」「比較しなくていい」 --
    // 先読みが無かった頃の決まりで、ほかの手と比べないため、研究で訓練場の支配をLV2に上げる手などを見落としていた。
    // 今は先読み・読み切りと評価値で選ぶ)。関数はmove-generator.jsに残してある。
    // 測量術LV2(B202B、旧「終わりの兆しLV2」)の「必ずやる手」(forcedEndSignLv2Move)も外した (2026-12-02, per user「測量だけはずして」
    // -- 払えるモニュメントのうち「ダイス目が一番高いもの」を評価値と比べずに必ず取っていた)。ほかのタップと同じく先読みと評価値で選ぶ。
    // 関数はmove-generator.jsに残してある。
    return null;
  }

  /** 料理人(JOB011)の最初の手番は、小麦畑の支配か農園の支配(smart-onboarding.jsのCOOK_NEEDS_FARM.faceIds)をダイス1個で
   * 取れるなら必ず取る (2026-12-02, per user「策士をとったら どちらかを取りに行くように」→「最初の手番で必ず取る」)。
   * ジョブを選ぶ時の判定(cookNoFarmPenalty、findReachableOutcomesの1手)と同じ条件。両方取れる時は評価値の高い方。
   * まだダイスを置いていない・どちらの農場もまだ持っていない時だけ。 */
  #forcedCookFarmMove(state, playerId, context) {
    if ((context && context.hasPlacedDieThisTurn) || !state.players) return null;
    const player = state.players.find((p) => p.id === playerId);
    if (!player || (player.turnCount || 0) !== 0 || !player.jobCardId) return null;
    const jobCard = state.cards[player.jobCardId];
    const { COOK_NEEDS_FARM } = require('./smart-onboarding');
    if ((jobCard ? jobCard.currentFaceId : player.jobCardId) !== COOK_NEEDS_FARM.jobId) return null;
    const farmPrefixes = COOK_NEEDS_FARM.faceIds.map((id) => id.slice(0, 4));
    const ownsFarm = player.ownedCardPhysicalIds.some((id) => state.cards[id] && farmPrefixes.includes(String(state.cards[id].currentFaceId).slice(0, 4)));
    if (ownsFarm) return null;
    const bestFarmMove = (st) => {
      let best = null;
      for (const move of this.moveGenerator.generateMoves(st, this.index, playerId, { hasPlacedDieThisTurn: false })) {
        const { state: resultState, result } = this.simulator.apply(st, this.index, move);
        if (!result.success || !result.candidate) continue;
        const faceId = result.candidate.type === 'BUILD_NEW' ? result.candidate.faceId : result.candidate.toFaceId;
        if (!COOK_NEEDS_FARM.faceIds.includes(faceId)) continue;
        const score = this.evaluator.score(resultState, playerId);
        if (!best || score > best.score) best = { move, score };
      }
      return best ? best.move : null;
    };
    const direct = bestFarmMove(state);
    if (direct) return direct;
    // そのままでは払えなくても、料理人をタップ(3K→2Z)すれば払えるなら、先にタップする (2026-12-02, per user のナビのバグ報告
    // 「なぜ酒場」-- Z1では皇帝宮殿で小麦畑の支配(2A,B、Zで払える)が取れず、料理人をタップしてZ3にすれば取れるのに、この決まりが
    // 働かずに酒場を勧めていた)。タップした後は、次の手でこの決まりがそのまま置く手を選ぶ。
    if (jobCard && !jobCard.tapped) {
      const tap = { type: 'BARE_TAP', playerId, physicalId: player.jobCardId };
      const tapped = this.simulator.apply(state, this.index, tap);
      if (tapped.result.success && bestFarmMove(tapped.state)) return tap;
    }
    return null;
  }

  /** 宮廷人(MONUMENT_CHANGE_DIE_VALUE-shaped BZ tap) -- which die to +6 (2026-10-29, per user request:
   * "AIが宮廷人を正しく使えるように" -> agreed: pick the die whose tap leads to the best build, and "2Rいこうで
   * 同じモニュメントを選ぶなら小さい目から使う" -- keep the big dice for later). For every candidate tap
   * (each die, or skipDieChange) and every affordable build move after it, the build's result is scored
   * by this.evaluator; the best-scoring build's outcome (which card gets built/upgraded) is the target.
   * From round 2, among every (tap, build) pair reaching that same outcome, the one spending the die(s)
   * with the smallest ORIGINAL value wins (round 1: the best-scoring pair). At the top level the chosen
   * build is remembered as #plannedCourtierBuild so selectMove's very next call places that exact die
   * (otherwise the normal search could put a different, bigger die on the same card). */
  #chooseCourtierTap(before, playerId, context, candidates) {
    const player = before.players.find((p) => p.id === playerId);
    const originalValue = (dieId) => {
      const die = player && player.dice.find((d) => d.id === dieId);
      return die && typeof die.value === 'number' ? die.value : 99;
    };
    const facesOf = (st) => {
      const p = st.players.find((pl) => pl.id === playerId);
      return p.ownedCardPhysicalIds.map((id) => `${id}:${st.cards[id] && st.cards[id].currentFaceId}`);
    };
    const pairs = [];
    for (const candidate of candidates) {
      const facesBefore = new Set(facesOf(candidate.clone));
      const buildMoves = this.moveGenerator.generateMoves(candidate.clone, this.index, playerId, context)
        .filter((m) => m.buildCandidateIndex !== undefined);
      for (const buildMove of buildMoves) {
        const { state: resultState, result } = this.simulator.apply(candidate.clone, this.index, buildMove);
        if (!result.success) continue;
        const outcome = facesOf(resultState).filter((f) => !facesBefore.has(f)).map((f) => f.split(':')[1]).sort().join(',');
        const dieIds = buildMove.dieIds || (buildMove.dieId ? [buildMove.dieId] : []);
        // +5したダイスを使わずに建てる組み合わせは候補にしない (2026-11-15, per user「なおして」-- +5は置かないと
        // 手番の終わりに戻るので無駄になる。同じものを別のダイスで建てるなら、+5しない(skipDieChange)の候補が
        // 同じ手を持っている)。
        if (candidate.move.chosenDieId && !dieIds.includes(candidate.move.chosenDieId)) continue;
        const spent = dieIds.reduce((sum, id) => sum + originalValue(id), 0);
        pairs.push({ candidate, buildMove, outcome, spent, dieCount: dieIds.length, score: this.evaluator.score(resultState, playerId) });
      }
    }
    if (pairs.length === 0) return null;
    let best = pairs[0];
    for (const pair of pairs) if (pair.score > best.score) best = pair;
    // 同じものを取るなら、まず使うダイスの数が少ない方、同じ数なら元の目の合計が小さい方 (2026-12-01, per user のナビのバグ報告
    // 「ダイス1個で獲得できるのにわざわざダイス2個使ってる」-- 目の合計だけで比べていたので、凱旋門(9以上)で「1を+5して6、3と
    // 2個で9」(合計4)と「4を+5して1個で9」(合計4)が同点になり、先に見つけた2個の方を選んでいた)。
    if (before.round >= 2) {
      for (const pair of pairs) {
        if (pair.outcome !== best.outcome) continue;
        if (pair.dieCount < best.dieCount || (pair.dieCount === best.dieCount && pair.spent < best.spent)) best = pair;
      }
    }
    if (this.#topLevelDecision) this.#plannedCourtierBuild = { playerId, tapMove: best.candidate.move, buildMove: best.buildMove };
    return best.candidate.move;
  }

  #topLevelDecision = false;
  #preConvertDeep = false; // 上のpreConvertScore参照
  #preConvertMemo = new Map(); // 盤面の目印 -> フリーアクションまで打った点(今の1手を決める間だけ)
  #preConvertDeadline = Infinity; // これを過ぎたら置いた直後の点だけ
  #inUntapFollowUp = false; // #greedyMoveのアンタップできるカードの先読み中(入れ子にしない)
  #plannedCourtierBuild = null;

  /** R4の読み切りの手がモニュメントを建てる手で、宮廷人(JOB010)がアンタップなら、先に宮廷人を使う(1資源軽減だけ、
   * ダイスの目は変えない=skipDieChange) (2026-11-25, per user のナビのバグ報告「宮廷人を使って軽減できるのに推奨して
   * いない」→「はい 結果が同じでも 損はない 予定が狂うこともあるかも」-- 宮廷人は毎ターンアンタップするので使って損は
   * 無い。読み切りは「軽減した資源が点にならない(宝物庫が上限など)」と同じ点だと手数の少ない方を選んでいた。R1〜R3は
   * #checkForcedMovesのforcedBzConversionMoveで建てられる時は先に使っている)。使った後は読み直す(建てる手が続く)。
   * 使った後も同じカードを同じダイスで建てられることを確かめてから使う。 */
  #courtierBeforeMonument(state, playerId, move, untap, placed) {
    if (!move || typeof move.buildCandidateKey !== 'string' || !/^M/.test(move.buildCandidateKey)) return move;
    const player = state.players.find((p) => p.id === playerId);
    if (!player) return move;
    for (const physicalId of player.ownedCardPhysicalIds) {
      const card = state.cards[physicalId];
      if (!card || card.tapped || card.currentFaceId !== 'JOB010') continue;
      if (!String(getCardRow(this.index, 'JOB010').TAP || '').trim()) continue; // 2026-12-22: JOB010は今は建築家(タップが無い)
      const tap = { type: 'BARE_TAP', playerId, physicalId, skipDieChange: true };
      try {
        const tapped = this.simulator.apply(state, this.index, tap);
        if (!tapped.result.success) continue;
        // 宮廷人を使うと通常カードを建てられなくなり候補の番号がずれるので、同じカードを同じダイス・同じ所で建てる手を探し直す。
        const same = (m) => m.type === move.type && m.mapId === move.mapId && m.slotIndex === move.slotIndex && m.buildCandidateKey === move.buildCandidateKey
          && JSON.stringify(m.dieIds || m.dieId) === JSON.stringify(move.dieIds || move.dieId);
        const after = this.moveGenerator.generateMoves(tapped.state, this.index, playerId, { hasPlacedDieThisTurn: false }).find(same);
        if (!after || !this.simulator.apply(tapped.state, this.index, after).result.success) continue;
        // 使った後は読み直さずにその建てる手を打つ: 読み切りの手順を「宮廷人→建てる」にして覚える(手分けして読む
        // Workerにもmain.jsがlastEndgameの手順を配る)。読み直すと、軽減を使わない別の手に変わることがあった。
        const keyOf = (st) => AIPlayer.#endgameKey(AIPlayer.#endgameRoot(st, playerId), placed);
        const old = this.#endgamePlans.get(playerId);
        const plan = {
          steps: [{ key: keyOf(state), m: tap, untap: null }, { key: keyOf(tapped.state), m: after, untap }],
          v: old ? old.v : (this.lastEndgame ? this.lastEndgame.v : 0),
          exact: true,
        };
        this.#endgamePlans.set(playerId, plan);
        if (this.lastEndgame) this.lastEndgame = { ...this.lastEndgame, plan };
        this.#plannedUntap = null;
      } catch (e) { continue; }
      return tap;
    }
    return move;
  }

  /**
   * @param {GameState} state
   * @param {string} playerId
   * @param {{hasPlacedDieThisTurn: boolean}} context - see move-generator.js's own doc
   * @returns {Object|null} the single best legal Move, or null if none exist
   */
  selectMove(state, playerId, context) {
    const move = this.#selectMoveMain(state, playerId, context);
    if (move) return move;
    return this.#fallbackMove(state, playerId, context);
  }

  /** 打てる手が1つも選べなかった時の安全策 (2026-12-23, per user「いれて」-- 「払えない手しか候補に残らず、パスもターン終了もしないで
   * 止まる」不具合が料理人で何度か起きていたため。どの決まりが原因でも止まらないように)。まだダイスを置いていなければ、一番いらない
   * ダイス(die-priority.jsの順)から1個パスする手、置いた後ならターン終了を、実際に打てるか確かめて返す。手分けして考える時
   * (main.jsのWorkerのrootShard/beamShard)は、受け持ちに手が無いだけのことがあるので何もしない(そのあと一番目のWorkerが手分け
   * なしで決める時に働く。4Rの読み切りの手分けendgameShardは、読み切れなければ各Workerが全部の手で考えるので、そこでは働かせる)。止まりかけた場面は
   * console.warnで残す(原因の決まりをあとで直せるように)。 */
  #fallbackMove(state, playerId, context) {
    if (context && (context.rootShard || context.beamShard)) return null;
    if (!state || state.phase === 'GAME_END' || !Array.isArray(state.players)) return null;
    if ((state.pendingChoices || []).some((c) => c.playerId === playerId)) return null;
    const player = state.players.find((p) => p.id === playerId);
    if (!player) return null;
    const placed = !!(context && context.hasPlacedDieThisTurn);
    const candidates = [];
    if (!placed) {
      const dice = player.dice.filter((d) => d.placedMapId === null && !d.passed).map((d) => ({ dieId: d.id }));
      try { dice.sort(compareDicePriority(state, state.round || 1, undefined, this.index, playerId)); } catch (e) { /* 順番はそのまま */ }
      for (const d of dice) candidates.push({ type: 'PASS_DIE', playerId, dieId: d.dieId });
    }
    candidates.push({ type: 'END_TURN', playerId });
    for (const m of candidates) {
      let ok = false;
      try { ok = this.simulator.apply(state, this.index, m).result.success; } catch (e) { ok = false; }
      if (!ok) continue;
      if (typeof console !== 'undefined' && console.warn) {
        console.warn(`[AI安全策] ${playerId} R${state.round}: 打てる手が選べなかったので ${m.type}${m.dieId ? ` (${m.dieId})` : ''} を打ちます`);
      }
      return m;
    }
    return null;
  }

  #selectMoveMain(state, playerId, context) {
    this.lastEndgame = null; // 終盤の読み切りの結果(点・手順)。読み切りをしなかった時はnull
    this.lastRootScores = null; // 手分けして付けた点(context.rootShardの時だけ、#selectMoveInner参照)
    this.lastDeepResults = null; // 手分けして読んだ先読みの結果(context.beamShardの時だけ)
    this.lastRootMoveCount = null; // 手分けして点を付けた時の、手の数(main.jsが先読みも手分けするか決める)
    // 上限の無い資源の使用料は、R4の読み切りの前でも必ず先に取る (2026-11-24, per user のナビのバグ報告「使用料をすぐ取らない
    // とった後に推奨の手が変わる」-- R1〜R3は#checkForcedMovesで先に取るが、R4の読み切りはその前に手順を返していたので、
    // 使用料を後回しにする手順を勧めることがあった。先に取って損をすることは無い)。
    if (state.round >= 4 && state.phase !== 'GAME_END' && Array.isArray(state.players) && this.moveGenerator.forcedImmediateFeeMove) {
      const fee = this.moveGenerator.forcedImmediateFeeMove(state, this.index, playerId);
      if (fee) return fee;
      // タダで資源が増えるだけのカード(軍団長・皇女・貴族など、MoveGeneratorのforcedPureGainCTap)も同じく先にタップする
      // (2026-11-24, per user「同じ局面 軍団長も すぐに使っていいのでは」-- R4の読み切りはこれも最後に回していた。軍団長は
      // 白ダイスが増えるので、先に使えばこの手番から置けるダイスの選び方が広がる)。
      if (this.moveGenerator.forcedPureGainCTap) {
        const gain = this.moveGenerator.forcedPureGainCTap(state, this.index, playerId, context);
        if (gain) return gain;
      }
    }
    if (this.endgameSearchMs > 0 && state.round >= 4 && state.phase !== 'GAME_END' && Array.isArray(state.players)) {
      const placed = !!(context && context.hasPlacedDieThisTurn);
      // 前の読み切りで見つけた手順のとおりに盤面が進んでいれば、読み直さずに次の手を出す(2026-11-24, per user
      // 「1から」-- 自分の手番の間は相手が動かないので、読み切った手順はそのまま使える。R4の待ち時間が1手ごとに最大3秒
      // から、だいたい1手番に1回になる)。
      // 読み切れなかった(時間切れの)手順なら、短い時間(1/3)だけ読み直して、もっと点の高い手順が見つかった時だけ乗り換える。
      // context.endgameShard {index, count}: 複数のWorkerで手分けして読む時の自分の受け持ち(main.jsのaiWorkerSelectMove参照)。
      // 結果(点・手順)はlastEndgameに残し、main.jsが一番良いものを選んでadoptEndgamePlanで全員に覚えさせる。
      const shard = context && context.endgameShard;
      const planned = this.#nextPlannedEndgameStep(state, playerId, placed);
      if (planned && planned.plan.exact) {
        this.#plannedUntap = planned.step.untap;
        this.lastEndgame = { v: planned.plan.v, plan: planned.plan, reused: true };
        return this.#courtierBeforeMonument(state, playerId, planned.step.m, planned.step.untap, placed);
      }
      const r = this.#endgameSearch(state, playerId, placed, planned ? this.endgameSearchMs / 3 : this.endgameSearchMs, shard);
      if (planned && !(r && r.v > planned.plan.v)) {
        this.#plannedUntap = planned.step.untap;
        this.lastEndgame = { v: planned.plan.v, plan: planned.plan, reused: true };
        return this.#courtierBeforeMonument(state, playerId, planned.step.m, planned.step.untap, placed);
      }
      if (r) {
        this.#plannedUntap = r.untap;
        const plan = { steps: r.plan, v: r.v, exact: r.exact, te: r.te };
        this.#endgamePlans.set(playerId, plan);
        this.lastEndgame = { v: r.v, plan, reused: false };
        return this.#courtierBeforeMonument(state, playerId, r.move, r.untap, placed);
      }
    }
    // 考える時は、ログ・進み具合の記録・「ターン開始に戻す」用の控え(盤面の約半分の大きさ)を外した軽い盤面を使う
    // (2026-11-23, per user「これらは可能ならすべてやって」-- AIは盤面をたくさんコピーして手を試すので、要らない物まで毎回
    // コピーしていた。ゲームの決まりはこれらを読まないので、選ぶ手は変わらない)。元のstateは変えない(浅いコピー)。
    state = lightState(state);
    const move = this.#selectMoveInner(state, playerId, context, false);
    // 目を変えるだけのタップを選んだのに、その次に置く手がタップなしでも同じ結果(同じエリア・同じカード)になる
    // なら、タップはやめて考え直す (2026-11-23, per user「ナビ使っていますが AIが基礎学問 高等学問を全く意味なく
    // 使おうとします」「☆ダイスにしてANYマスに置いた」)。
    if (move && this.#isPointlessDieTap(state, playerId, context, move)) {
      return this.#selectMoveInner(state, playerId, context, true) || move;
    }
    const placeFirst = move ? this.#betterToPlaceBeforeConversionTap(state, playerId, context, move) : null;
    if (placeFirst) return placeFirst;
    return move;
  }

  /** 資源を替えるタップ(学者のCHANGE(K,B,7)のような、持っている分だけ替えるCHANGE)を、この手番でまだダイスを置く前に選んだ時:
   * 「先にダイスを置いてからタップ」の方がこの手番の終わりの点が高ければ、その置く手を返す(2026-11-24, per user のナビのバグ報告
   * 「推奨の手が変換してから食料を取るになっているため効率が悪い」-- 1Kしか無いのに学者をタップして1Bにし、そのあと小麦畑で6K
   * 取っていた。先に6K取ってからタップすれば7Bに替えられる)。比べるのはこの手番の終わりの盤面だけ(先読みの続きの打ち方の
   * 当たり外れで順番が決まらないように)。そうでなければnull。 */
  /** 目を変えるだけのタップ(基礎学問・高等学問・幾何学)の後、置く手の中で一番良い点(無ければ-Infinity)。 */
  #bestPlacementAfterDieTap(state, afterTap, playerId, move) {
    const card = state.cards && state.cards[move.physicalId];
    const tap = card && bareTapKind(this.index, card.currentFaceId);
    if (!tap || !DIE_ONLY_TAP_KINDS.has(tap.kind)) return -Infinity;
    let best = -Infinity;
    for (const next of this.moveGenerator.generateMoves(afterTap, this.index, playerId, { hasPlacedDieThisTurn: false })) {
      if (!DICE_MOVE_TYPES.has(next.type) || next.type === 'PASS_DIE') continue;
      const r = this.simulator.apply(afterTap, this.index, next);
      if (!r.result.success) continue;
      const v = this.evaluator.score(this.#resolveUntapChoiceQuick(r.state, playerId, true), playerId);
      if (v > best) best = v;
    }
    return best;
  }

  /** 最初の手の重い方の点(#selectMoveInnerの②)。score: 打った直後の点。 */
  #rootExtraScore(state, move, resultState, placedNow, score, playerId, context) {
    // 目を変えるだけのタップは、タップした直後ではなく「変えたダイスで一番良い置き方をした後」の点で比べる
    // (2026-11-24, per user のナビのバグ報告「ダイス2個で水道橋取れるのに3個で取るのを推奨してくる」-- 幾何学LV2(+4)で
    // 5を9にすれば2個で水道橋が取れるのに、タップ直後は何も建っていないので点が低く、先読みの候補(上位3つ)に入らなかった)。
    // 目を変えたダイスは必ず置く(MoveGeneratorのmustUseChangedDie)ので、タップと置く手はひとまとまり。
    if (!placedNow && move.type === 'BARE_TAP') score = Math.max(score, this.#bestPlacementAfterDieTap(state, resultState, playerId, move));
    // 使用料を取る手も、まだダイスを置いていなければ「取った後の一番良い置き方」の点で比べる (2026-12-02, per user のナビの
    // バグ報告「市場に行く前に使用料を取りたい」-- 暴食持ちは食料の使用料を使う直前に取るきまり(move-generator.js)だが、
    // 未回収の使用料も評価値に入るので取った直後の点は取る前と同じで、先読みする上位3つに入らず、2K残したまま市場(K→C全部)を勧めていた)。
    if (!placedNow && move.type === 'COLLECT_FEE') score = Math.max(score, this.#bestPlacementScoreAfter(resultState, playerId));
    // フリーアクション(タップ・交換)も同じく、まだダイスを置いていなければ「それをした後の一番良いメインアクション(置く手)まで
    // 打った点」で比べる (2026-12-02, per user「メインアクションと フリーアクションを そのままくらべてる？」→「おねがい」-- 置く手は
    // その場で資源やカードが増えるので直後の点が大きく、料理人(3K→2Z)のようなタップは直後の点がほとんど変わらず、先読みする
    // 上位3つに入れなかった)。目を変えるだけのタップは上の#bestPlacementAfterDieTapのまま。
    else if (!placedNow && (move.type === 'FREE_ACTION' || (move.type === 'BARE_TAP' && !move.chosenDieId))) {
      score = Math.max(score, this.#bestPlacementScoreAfter(resultState, playerId));
    }
    // ダイスを置く手は、置いたあとこのターンの中でするタップ・交渉術など(フリーアクション)まで、いつもの打ち方で
    // ターン終了の手前まで打ってから点を付ける(高いほう) (2026-11-30, per user のナビのバグ報告「この場面では勧めてこない」
    // →「市場に行くところで 読みを打ち切らずに フリーアクションを するところまで読むのは / 次のターンに 評価値が上がるのではなく
    // このターン中に 評価値が上がっている」-- 市場で黄〇を作って交渉術・測量術でカードを何枚も取る道が、置いた直後の点では低く、
    // 先読みする上位3つに入らなかった)。
    if (!(context && context.hasPlacedDieThisTurn) && DICE_MOVE_TYPES.has(move.type) && move.type !== 'PASS_DIE') {
      score = Math.max(score, this.evaluator.score(this.#playFreeActionsThisTurn(resultState, playerId), playerId));
    }
    // アンタップできるカード(皇女・軍団長LV2など)を取る手は、「取る → 起こす → 起こしたカードをもう一度使う」まで打った点も見る
    // (2026-11-30, per user「問題は 皇女 元老院 パンとサーカス全部とれるのに そこまでいかないことでは」-- 市場に置いた後、
    // 交渉術で皇女を取る手が取った直後の点で低く、高等学問を選んでいた。#greedyMoveと同じ決まりを今の1手にも)。
    else if (this.#acquiresUntapCard(move)) {
      const afterFree = this.#playFreeActionsThisTurn(resultState, playerId);
      score = Math.max(score, this.evaluator.score(afterFree, playerId));
      // まだダイスを置いていなければ、その後の一番良い置き方(置いた直後)の点も見る (2026-12-03, per user のナビのバグ報告
      // 「交渉術で皇女を取ると元老院は取れる なぜしない？」「この方がいいのでは」-- 皇女を取る→交渉術・金貸し・軍団長を起こして
      // もう一度使う→元老院→ローマ市街、の道が、置く手の前で点を数えていたので1手の点が8番目になり、先読みの上位3つに入らなかった)。
      if (!placedNow) score = Math.max(score, this.#bestPlacementScoreAfter(afterFree, playerId));
    }
    return score;
  }

  /** 使用料・フリーアクションの後の盤面で、置く手の中で一番良い点(無ければ-Infinity)。置いた直後の点だけ (2026-12-02: 置いた後の
   * フリーアクションまで打つと、カードの多い場面で1手の考える時間が約5秒→約9秒に延びたので外した)。 */
  #bestPlacementScoreAfter(after, playerId) {
    let best = -Infinity;
    for (const next of this.moveGenerator.generateMoves(after, this.index, playerId, { hasPlacedDieThisTurn: false })) {
      if (!DICE_MOVE_TYPES.has(next.type) || next.type === 'PASS_DIE') continue;
      const r = this.simulator.apply(after, this.index, next);
      if (!r.result.success) continue;
      const placed = this.#resolveUntapChoiceQuick(r.state, playerId, true);
      const v = this.evaluator.score(placed, playerId);
      if (v > best) best = v;
    }
    return best;
  }

  #betterToPlaceBeforeConversionTap(state, playerId, context, move) {
    if (move.type !== 'BARE_TAP' || (context && context.hasPlacedDieThisTurn)) return null;
    const card = state.cards && state.cards[move.physicalId];
    if (!card) return null;
    let commands;
    try { commands = lowerProgram(parse(getCardRow(this.index, card.currentFaceId).TAP || '')); } catch (e) { return null; }
    if (!commands.length || !commands.every((c) => c.type === 'CHANGE' && c.times && (c.times.kind === 'capped' || c.times.kind === 'all'))) return null;
    const MAX = 40;
    const tapFirst = this.simulator.apply(state, this.index, move);
    if (!tapFirst.result.success) return null;
    const tapFirstScore = this.evaluator.score(this.#finishTurnGreedy(tapFirst.state, playerId, false, MAX), playerId);
    // タップを除いた中で一番良い置く手を先に打ち、そのあとタップしてから手番の残りを打つ。
    const placements = this.moveGenerator.generateMoves(state, this.index, playerId, { hasPlacedDieThisTurn: false })
      .filter((m) => DICE_MOVE_TYPES.has(m.type) && m.type !== 'PASS_DIE');
    let best = null;
    for (const placement of placements) {
      const placed = this.simulator.apply(state, this.index, placement);
      if (!placed.result.success) continue;
      const tapped = this.simulator.apply(placed.state, this.index, { ...move });
      if (!tapped.result.success) continue;
      const score = this.evaluator.score(this.#finishTurnGreedy(tapped.state, playerId, true, MAX), playerId);
      if (!best || score > best.score) best = { placement, score };
    }
    return best && best.score > tapFirstScore ? best.placement : null;
  }

  /** moveが目を変えるだけのタップで、タップした後に(1手先の一番良い手として)置く手が、タップしなくても同じ
   * エリアに置けて同じカードが手に入るものならtrue。 */
  #isPointlessDieTap(state, playerId, context, move) {
    if (move.type !== 'BARE_TAP' || !move.chosenDieId) return false;
    const card = state.cards[move.physicalId];
    const tap = card && bareTapKind(this.index, card.currentFaceId);
    if (!tap || !DIE_ONLY_TAP_KINDS.has(tap.kind)) return false;
    const tapped = this.simulator.apply(state, this.index, move);
    if (!tapped.result.success) return false;
    const next = this.#greedyMove(tapped.state, playerId, !!(context && context.hasPlacedDieThisTurn));
    if (!next || (next.type !== 'PLACE_DIE' && next.type !== 'PLACE_WILDCARD_DIE') || next.dieId !== move.chosenDieId) return false;
    const afterTap = this.simulator.apply(tapped.state, this.index, next);
    if (!afterTap.result.success) return false;
    const goal = this.#placementSignature(afterTap.state, playerId);
    // タップしないで同じダイスを同じエリアのどこかのマスに置き、同じカードを選べるか
    const map = state.maps[next.mapId];
    const slotCount = map && map.slots ? map.slots.length : 0;
    // 同じカードを取る(同じbuildCandidateKey)置き方が、タップしなくても出ているか。下の番号を試す方法は0〜9番までなので、
    // 候補が10個以上ある時(皇帝宮殿で高等学問LV2にする手が10番だった)に見落としていた (2026-11-26, per user のナビのバグ報告
    // 「ここでも意味なく高等学問使うように勧めてくる」)。
    if (next.buildCandidateKey) {
      const plainMoves = this.moveGenerator.generateMoves(state, this.index, playerId, context)
        .filter((m) => m.type === 'PLACE_DIE' && m.dieId === move.chosenDieId && m.mapId === next.mapId && m.buildCandidateKey === next.buildCandidateKey);
      for (const plain of plainMoves) {
        const r = this.simulator.apply(state, this.index, plain);
        if (r.result.success && this.#placementSignature(r.state, playerId) === goal) return true;
      }
    }
    const buildIndexes = next.buildCandidateIndex !== undefined ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] : [undefined];
    for (let slotIndex = 0; slotIndex < slotCount; slotIndex++) {
      for (const buildCandidateIndex of buildIndexes) {
        const plain = { type: 'PLACE_DIE', playerId, dieId: move.chosenDieId, mapId: next.mapId, slotIndex, ...(buildCandidateIndex !== undefined ? { buildCandidateIndex } : {}) };
        let r;
        try { r = this.simulator.apply(state, this.index, plain); } catch (e) { continue; }
        if (r.result.success && this.#placementSignature(r.state, playerId) === goal) return true;
      }
    }
    return false;
  }

  #placementSignature(state, playerId) {
    const p = state.players.find((x) => x.id === playerId);
    return p.dice.filter((d) => d.placedMapId).map((d) => `${d.id}@${d.placedMapId}`).sort().join(',') + '|'
      + p.ownedCardPhysicalIds.map((id) => state.cards[id].currentFaceId).sort().join(',');
  }

  #selectMoveInner(state, playerId, context, skipDieOnlyTaps) {
    // 宮廷人をタップした直後: その時に決めたダイスで建てる(#chooseCourtierTap参照)。タップ済みで、その手が
    // 今も成功する時だけ(違う局面なら捨てて普通に考える)。
    const planned = this.#plannedCourtierBuild;
    this.#plannedCourtierBuild = null;
    if (planned && planned.playerId === playerId) {
      const card = state.cards[planned.tapMove.physicalId];
      if (card && card.tapped && this.simulator.apply(state, this.index, planned.buildMove).result.success) return planned.buildMove;
    }
    this.#topLevelDecision = true;
    let forcedAtTop;
    try { forcedAtTop = this.#checkForcedMoves(state, playerId, context); } finally { this.#topLevelDecision = false; }
    if (forcedAtTop) return forcedAtTop;
    let moves;
    this.#preConvertDeep = true;
    this.#preConvertMemo = new Map();
    this.#preConvertDeadline = Number.isFinite(this.maxDecisionTimeMs) ? Date.now() + this.maxDecisionTimeMs / 2 : Infinity;
    try { moves = this.moveGenerator.generateMoves(state, this.index, playerId, context); } finally { this.#preConvertDeep = false; this.#preConvertMemo = new Map(); }
    if (skipDieOnlyTaps) {
      moves = moves.filter((m) => {
        if (m.type !== 'BARE_TAP') return true;
        const c = state.cards[m.physicalId];
        const t = c && bareTapKind(this.index, c.currentFaceId);
        return !(t && DIE_ONLY_TAP_KINDS.has(t.kind));
      });
    }
    const scored = [];
    // 結果の盤面が同じ手(同じ目・同じ種類のダイスを同じ所に置くなど)は、点を1回だけ計算して使い回す (2026-12-02, per user
    // 「何か 計算を 早くするような方法ないかな」→「1(3 4)おねがい」-- 3Rのカードの多い場面で、329個の手のうち結果が違うのは169個だった)。
    // 選ぶ手は変わらない(同じ盤面には同じ点が付くので、並べ方・同点の決まりも今までどおり)。
    const scoreMemo = new Map();
    // 複数のWorkerで手分けして点を付ける (2026-12-02, per user「(計算を早くする)4」、main.jsのaiWorkerSelectMove参照):
    // context.rootShard {index, count} なら、自分の受け持ち(手の番号 % count === index)の点だけ付けて lastRootScores に残し、手は選ばない(null)。
    // context.rootScores {手のJSON: 点} なら、そこにある手は点を計算せずに使う(手分けして付けた点を集めた物。選ぶ手は1人で考えた時と同じ)。
    const rootShard = context && context.rootShard;
    const rootScores = context && context.rootScores;
    const shardScores = rootShard ? {} : null;
    // 2026-12-03 (per user「読みを速くする直し」→「さきにおねがい」-- 1手に20秒かかる場面があった): 点は2回に分けて付ける。
    // ① 全部の手に、打った直後の点。② ①の点の高い手から順に、下の#rootExtraScore(「…した後の一番良い置き方」「フリーアクション
    // まで打った点」など、重い)。1手の時間の上限の半分を過ぎたら②を打ち切る(残りの手は①の点のまま)。時間が足りれば今までと同じ点。
    const entries = [];
    let moveNo = -1;
    for (const move of moves) {
      moveNo++;
      if (rootShard && moveNo % rootShard.count !== rootShard.index) continue;
      const applied = this.simulator.apply(state, this.index, move);
      if (!applied.result.success) continue; // defensive -- MoveGenerator should only ever offer legal moves
      // この手でアンタップするカードを選ぶことになる(軍団長LV2・皇女など)なら、選んだ後の盤面で点をつける(2026-11-23)。
      const placedNow = !!(context && context.hasPlacedDieThisTurn) || DICE_MOVE_TYPES.has(move.type);
      const resultState = this.#resolveUntapChoiceQuick(applied.resultState || applied.state, playerId, placedNow);
      if (rootScores) {
        const pre = rootScores[JSON.stringify(move)];
        if (typeof pre === "number") { entries.push({ move, resultState, score: pre, done: true }); continue; }
      }
      const memoKey = `${DICE_MOVE_TYPES.has(move.type) ? 'D' : move.type}|${move.physicalId || ''}|${equivalentStateKey(resultState)}`;
      const same = scoreMemo.get(memoKey);
      if (same) { entries.push({ move, resultState, same }); continue; }
      const entry = { move, resultState, placedNow, score: this.evaluator.score(resultState, playerId) };
      scoreMemo.set(memoKey, entry);
      entries.push(entry);
    }
    const heavy = entries.filter((e) => !e.done && !e.same).sort((x, y) => y.score - x.score);
    for (const e of heavy) {
      if (Date.now() > this.#preConvertDeadline) break;
      e.score = this.#rootExtraScore(state, e.move, e.resultState, e.placedNow, e.score, playerId, context);
    }
    for (const e of entries) {
      const score = e.same ? e.same.score : e.score;
      if (shardScores) { shardScores[JSON.stringify(e.move)] = score; continue; }
      scored.push({ move: e.move, resultState: e.resultState, score });
    }
    if (rootShard) { this.lastRootScores = shardScores; this.lastRootMoveCount = moves.length; return null; }
    if (scored.length === 0) return null;
    removeDominatedPlacements(scored, state, playerId);
    // First-max-wins tie-break (no randomness) -- stable sort keeps MoveGenerator's own generation
    // order for equal scores, same guarantee the original pure-1-ply version made. preferExOnOwnTerritory
    // (checked first) and dieScarcityTieBreak (AI LV4) replace that generation-order tie-break with
    // slot-priority.js's/die-priority.js's own rules instead; every other level leaves both null, so the
    // `|| 0 || 0` keeps this identical to the original single-line sort.
    const exSlotTieBreak = this.preferExOnOwnTerritory ? compareExSlotPreference(state, this.index, playerId) : null;
    const dieTieBreak = this.dieScarcityTieBreak ? compareDicePriority(state, state.round, undefined, this.index, playerId) : null;
    // 同じ点なら、タップしてから置く手(move.preTap)よりタップしない手を先に(無駄うちしない、2026-11-26 Ver.1.1747)。
    scored.sort((a, b) => (b.score - a.score) || ((a.move.preTap ? 1 : 0) - (b.move.preTap ? 1 : 0))
      || (exSlotTieBreak ? exSlotTieBreak(a.move, b.move) : 0)
      || (dieTieBreak ? dieTieBreak(a.move, b.move) : 0));

    // Beam de-duplication (2026-08-30, per user request: "結果として同じような手は間引くようにできます
    // か"): candidates that tie EXACTLY at 1-ply -- e.g. a die-value-change/free-action applied to two
    // interchangeable dice -- are, in practice, almost always "the same idea" wearing a different move
    // object. Without this, several of the limited beamWidth rollout slots could go to near-identical
    // variants of one idea instead of genuinely different alternatives, which then never get a rollout at
    // all (and could lose out purely because their own 1-ply score was a hair lower). scored is already
    // sorted by score descending, so exact-score duplicates are adjacent -- keep only the first (i.e.
    // whichever tie-break already preferred) of each distinct score before taking the top beamWidth.
    // Deliberately an EXACT match, not a "close enough" epsilon band -- the evaluator's own weighted-sum
    // scores make a genuine tie a good proxy for redundancy, but two merely-close scores could still be
    // real, distinct strategic options worth their own rollout. Computed unconditionally (moved ahead of
    // the lookaheadExtraTurns<=0 early return, 2026-09-13) since #deepBeamSearch needs it too.
    // 2026-11-23から: 点が同じ手に加えて、「同じ考えの手」(同じカードを取る置き方違い・同じエリアに置くダイス違い・同じ
    // カードのタップの対象違い)も、一番点の良いものだけを残す (per user のバグ報告「測量術を使って元老院を取って元老院に
    // 行って皇女をとる手が見えていない」-- 先まで読む3つの枠が全部「黄金宮殿」の置き方違いで埋まり、別の考えの手が読まれな
    // かった + 「微妙な手を読まなくすることで時間を浮かせて先読みできるようにできない？」)。
    // 2026-12-03から: 別のエリアに置く手・別のカードを取る手は、点がぴったり同じでも捨てない (per user「ローマ市街 図書館 市場 の
    // いずれかに行くのを 同じ盤面扱いしてなかった？」→「おねがい」-- 赤〇・青〇・黄〇の評価値が同じなので、〇を赤〇にする/青〇にする/
    // 黄〇にする手が1手読みで同じ点になり、先読みされるのが1つだけだった)。置き方違いは上の「同じ考えの手」でまとまる。
    const deduped = dedupeScoredCandidates(scored, true);

    const { lookaheadExtraTurns, beamWidth, maxRolloutMoves, beamWidths } = this.#effectiveOptions(state.round);
    const deadline = this.maxDecisionTimeMs ? Date.now() + this.maxDecisionTimeMs : Infinity;
    if (beamWidths && beamWidths.length > 0) return this.#deepBeamSearch(deduped, playerId, beamWidths, maxRolloutMoves, deadline);
    if (lookaheadExtraTurns <= 0) return scored[0].move;

    // crossRoundLookahead's "planned own turns this round" (2026-09-16, "AI LV5"): computed ONCE here,
    // from `state` (before ANY of the beamWidth candidates' own moves), not per-candidate -- see this
    // option's own constructor doc. Using the pre-move count keeps the trigger condition identical across
    // every candidate being compared in this one decision (a candidate that happens to place vs. pass a
    // die would otherwise see a slightly different post-move dice count, which must NOT change which
    // candidates get the round-crossing treatment -- see #rolloutScore's own doc on why this also has to
    // stay fixed even if a bonus die shows up mid-rollout).
    let plannedOwnTurnsThisRound = null;
    if (this.crossRoundLookahead && state.round >= 1 && state.round <= 3) {
      const player = state.players.find((p) => p.id === playerId);
      const ownUnplacedDiceCount = player.dice.filter((d) => d.placedMapId === null && !d.passed).length;
      if (ownUnplacedDiceCount <= lookaheadExtraTurns) plannedOwnTurnsThisRound = ownUnplacedDiceCount;
    }

    let best = scored[0].move;
    let bestDeepScore = -Infinity;
    let contestedNow = null; // 相手に取られる心配のある店のカード(同点の時だけ、要る時に1回作る)
    // 研究LV2(B005B)のタップは、上位に入っていなくても必ず先読みする。先読みの点が同じなら研究を先に使う手を選ぶ
    // (2026-11-25, per user「レベルを上げるとき研究LV2があったらダイス置くより研究LV2を使うの優先にするのはどう それから研究LV2をもっていて あとでLVUPしても先にしてもいっしょなら先にする 理由 分岐が減り計算が早くなる 支配系のLVを先にあげることによって使用料が増える」→「はい」) + 「ダイスを置く前と置いた後どちらで使うか考えれる(同じなら先に使う)」。
    const isResearchTap = (m) => m.type === 'BARE_TAP' && state.cards[m.physicalId] && state.cards[m.physicalId].currentFaceId === 'B005B';
    // まだダイスを置いていない時は、先読みの枠をメインアクション(ダイスを置く・パス)の手で比べる (2026-12-04, per user のナビの
    // バグ報告「料理人と総督が光っているが、料理人をタップすると農園に変わる」→「先読みは メインアクションのところまででくらべるのでは」
    // →「おねがい」): 換えるだけのタップ(料理人・総督など、カードを取らないタップ)は「使ってから置く」形(preTap)で置く手の中に
    // 入っているので、タップだけの手が枠を1つ取ると同じ道を2回読み、4番目の手(農園)が読まれなかった。カードを取るタップ・研究・
    // ダイスを置いた後のタップは今まで通り。
    const mainPending = !(context && context.hasPlacedDieThisTurn) && deduped.some((c) => DICE_MOVE_TYPES.has(c.move.type));
    const isPlainTap = (m) => (m.type === 'BARE_TAP' && !m.buildCandidateKey) || m.type === 'FREE_ACTION';
    const beamPool = mainPending ? deduped.filter((c) => !isPlainTap(c.move)) : deduped;
    const beam = beamPool.slice(0, beamWidth);
    for (const c of scored) if (isResearchTap(c.move) && !beam.includes(c)) beam.push(c);
    // ダイスが増える手(訓練場など)は、上位に入っていなくても必ず先読みする (2026-11-30, per user のナビのバグ報告
    // 「訓練場に2回行けるので今酒場を取る必要はない」→「追加色だいすはそのラウンド中にもう一度必ず使えるので 本来は評価が高い」→A案)。
    // 増えたダイスの点(D)はその場では「そのダイスで次にできること」より低く出るので、上位3つから落ちて読まれなかった。
    // 同じ考えの手は1つにした後(deduped)から、点の良い順に最大2つ。
    const diceCountOf = (st) => { const p = st && st.players && st.players.find((pl) => pl.id === playerId); return p ? p.dice.length : 0; };
    const diceBefore = diceCountOf(state);
    let diceGainAdded = 0;
    for (const c of deduped) {
      if (diceGainAdded >= 2) break;
      if (beam.includes(c) || diceCountOf(c.resultState) <= diceBefore) continue;
      beam.push(c);
      diceGainAdded++;
    }
    // 置いた後にカードを取るタップ(土木技術・交渉術・測量術など)で新しく取れるカードが増える置き方も、上位に入っていなくても先読みする
    // (2026-12-10, per user のナビのバグ報告「黄金宮殿取りに行かないの」-- ローマ市街で〇9を赤〇9にすれば土木技術LV2で黄金宮殿
    // (5A,2C)が取れるのに、ローマ市街に置く手はその場の点が上位3つに入らず、読まれなかった)。エリアごとに1つ、点の良い順に最大2つ。
    // カードを取るタップのカードを起きた状態で持っている時だけ調べる。
    if (mainPending && Array.isArray(state.players) && state.cards) {
      const me = state.players.find((p) => p.id === playerId);
      const hasBuildTap = me && me.ownedCardPhysicalIds.some((id) => {
        const c = state.cards[id];
        if (!c || c.tapped) return false;
        try { return /BUILD\(/.test(String(getCardRow(this.index, c.currentFaceId).TAP || '')); } catch (e) { return false; }
      });
      if (hasBuildTap) {
        const buildTapKeys = (st) => {
          const keys = new Set();
          for (const m of this.moveGenerator.generateMoves(st, this.index, playerId, { hasPlacedDieThisTurn: true })) {
            if (m.type !== 'BARE_TAP' || !m.buildCandidateKey || m.preTap || m.preConvert) continue;
            if (keys.has(m.buildCandidateKey)) continue;
            const r = this.simulator.apply(st, this.index, m);
            if (r.result && r.result.success) keys.add(m.buildCandidateKey);
          }
          return keys;
        };
        let beforeKeys = null;
        let buildTapAdded = 0;
        const triedMaps = new Set();
        for (const c of deduped) {
          if (buildTapAdded >= 2 || Date.now() > deadline) break;
          if (beam.includes(c) || c.move.type !== 'PLACE_DIE' || c.move.buildCandidateKey || !c.resultState) continue;
          if (triedMaps.has(c.move.mapId)) continue;
          triedMaps.add(c.move.mapId);
          if (!beforeKeys) beforeKeys = buildTapKeys(state);
          const after = buildTapKeys(c.resultState);
          if ([...after].some((k) => !beforeKeys.has(k))) { beam.push(c); buildTapAdded++; }
        }
      }
    }
    // ダイスを置いた後(1R〜3R)は、ターン終了の手も必ず先読みする(資源を換えるだけのタップと比べるため、下の CONVERSION_TAP_MARGIN 参照)。
    const placedAlready = !!(context && context.hasPlacedDieThisTurn) && (state.round || 1) <= 3;
    if (placedAlready) {
      const endCand = deduped.find((c) => c.move.type === 'END_TURN') || scored.find((c) => c.move.type === 'END_TURN');
      if (endCand && !beam.includes(endCand)) beam.push(endCand);
      // 持っている〇だけで使う料理人(〇3→人脈2)も必ず先読みする(10点の決まりに入れず、ターン終了と先読みの点でそのまま比べるため)。
      const cookCand = scored.find((c) => this.#isPlainKToZTap(state, c.move));
      if (cookCand && !beam.includes(cookCand)) beam.push(cookCand);
    }
    let endTurnDeepScore = null;
    let bestEntry = null;
    // 先読みも複数のWorkerで手分けする (2026-12-02、上の点の手分けと同じ。main.jsのaiWorkerSelectMove参照):
    // context.beamShard {index, count} なら、自分の受け持ちの候補だけ先読みして lastDeepResults {手のJSON: {deepScore, trace}} に残し、手は選ばない。
    // context.deepResults なら、そこにある候補は先読みせずにその結果を使う(選ぶ手は1人で考えた時と同じ)。
    const beamShard = context && context.beamShard;
    const deepResults = context && context.deepResults;
    const shardDeep = beamShard ? {} : null;
    let candidateNo = -1;
    for (const candidate of beam) {
      candidateNo++;
      const candidateKey = (beamShard || deepResults) ? JSON.stringify(candidate.move) : null;
      const given = deepResults && deepResults[candidateKey];
      if (!given && beamShard && candidateNo % beamShard.count !== beamShard.index) continue;
      // Once the time budget is already spent, don't start yet another candidate's rollout -- keep
      // whichever candidate (rolled-out or, worst case, the plain 1-ply best) is already `best`.
      if (!given && Date.now() > deadline) break;
      const trace = given ? given.trace : (this.mainActionTieBreak ? { path: [] } : null);
      // ターン終了でラウンドが終わる時は、終わる直前の盤面で採点する (2026-12-01, per user のナビのバグ報告「交渉術 研究 研究LVUP は
      // 読めていますか」→「結局研究がこのラウンド使えてないよね」)。先読みの途中(#rolloutScore)は Ver.1.1746 からそうしているが、
      // 一番初めの手そのものがラウンドを終わらせるターン終了の時だけ、次のラウンドのダイスで続きを打って次のラウンドの評価値で
      // 採点していた(ダイスも全部戻るので点がふくらむ: 研究LVアップ920点に対しターン終了988点)。
      const endsRound = candidate.move.type === 'END_TURN' && plannedOwnTurnsThisRound === null && candidate.resultState
        && candidate.resultState.phase !== 'GAME_END' && (candidate.resultState.round || 0) > (state.round || 0);
      const deepScore = given ? given.deepScore : endsRound ? this.evaluator.score(state, playerId)
        : this.#rolloutScore(candidate.resultState, playerId, candidate.move, lookaheadExtraTurns, maxRolloutMoves, deadline, plannedOwnTurnsThisRound, trace, !!(context && context.hasPlacedDieThisTurn));
      if (shardDeep) { if (Number.isFinite(deepScore)) shardDeep[candidateKey] = { deepScore, trace }; continue; }
      if (candidate.move.type === 'END_TURN') endTurnDeepScore = deepScore;
      // 同点なら: 研究のタップを先に(上の研究のコメント)。メインアクション同士ならその場の点が高い方 (mainActionTieBreak)。
      // アンタップの枠を埋めるために先にタップしてから取る形(move.untapFill)は、点が同じなら選ぶ (2026-12-07, per user
      // 「どうせアンタップするので 商人を使っておいて損はない」)。
      // ただし、相手が今の資源で払える店のカード(contestedBuildKeys)を取る手と同点の時は、研究より先にそのカードを取る
      // (2026-12-26, per user「1から全部調べて直して」-- ナビの問題点の5「取り合いになるカードが同点の時に後回しになる」。
      // 研究のLVアップ(自分のカード)は相手に取られないので後でも同じだが、店のカードは次の手番までに取られることがある)。
      const takesContested = (m) => !!(m && m.buildCandidateKey && !String(m.buildCandidateKey).startsWith('U:')
        && (contestedNow || (contestedNow = contestedBuildKeys(state, this.index, playerId))).has(m.buildCandidateKey));
      const tieWins = deepScore === bestDeepScore && bestEntry && (
        (candidate.move.untapFill && !best.untapFill && candidate.move.buildCandidateKey === best.buildCandidateKey) ||
        (isResearchTap(candidate.move) && !isResearchTap(best) && !takesContested(best))
        || (isResearchTap(best) && !isResearchTap(candidate.move) && takesContested(candidate.move))
        || (this.mainActionTieBreak && isMainAction(candidate.move) && isMainAction(best) && !best.buildCandidateKey && candidate.score > bestEntry.candidate.score));
      if (deepScore > bestDeepScore || tieWins) {
        bestDeepScore = deepScore;
        best = candidate.move;
        bestEntry = { candidate, trace };
      }
    }
    if (beamShard) { this.lastDeepResults = shardDeep; return null; }
    // ダイスを置いた後(1R〜3R)の、資源を換えるだけのタップ(料理人・総督・商人など、カードを取らないタップ)は、ターン終了より
    // はっきり良い時(CONVERSION_TAP_MARGIN点以上)だけ選ぶ (2026-12-06, per user のナビのバグ報告「ここでも料理人をすすめてくる」→
    // 「時間を延ばす…それとも…はっきり良い時だけ選ぶ案」→「これで」-- 使用料の〇を料理人で使って黄を〇に換え直す、ターン終了より
    // 3点低い手を、先読みのぶれで選んでいた)。
    // ただし、置いていないダイスがもう無い手番(このラウンドの最後の手番)は外す (2026-12-22, per user のナビのバグ報告「商人使う手推奨しない
    // のなぜ」→「ラウンド終了なのでここでタップしないと使いどころがない はずして」-- 〇14個で商人LV1が起きていたのに、先読みで1.2点
    // 高いだけだったのでターン終了を勧めていた)。ここで使わないと、そのラウンドはもう使えない。
    const lastTurnOfRound = Array.isArray(state.players) && !state.players.some((p) => p.id === playerId
      && p.dice.some((d) => d.placedMapId === null && !d.passed));
    if (placedAlready && !lastTurnOfRound && endTurnDeepScore !== null && this.#isConversionOnlyTap(state, best)
      && bestDeepScore - endTurnDeepScore < CONVERSION_TAP_MARGIN) {
      const endMove = scored.find((c) => c.move.type === 'END_TURN');
      if (endMove) return endMove.move;
    }
    if (this.mainActionTieBreak && bestEntry && bestEntry.trace && best.type === 'PLACE_DIE' && Date.now() <= deadline) {
      const swapped = this.#swappedOrderMove(state, playerId, context, best, bestEntry, bestDeepScore, lookaheadExtraTurns, maxRolloutMoves, deadline, plannedOwnTurnsThisRound);
      if (swapped) best = swapped;
    }
    return best;
  }

  /** 持っている〇だけで使う、〇→人脈のタップ(料理人の〇3→人脈2など)で、使った後もそのままターン終了できるもの。 */
  #isPlainKToZTap(state, move) {
    if (!move || move.type !== 'BARE_TAP' || move.buildCandidateKey || move.preTap) return false;
    if (move.preConvert && !this.#isFullConvertTopUp(state, move)) return false;
    const card = state.cards && state.cards[move.physicalId];
    if (!card) return false;
    let tap = '';
    try { tap = String(getCardRow(this.index, card.currentFaceId).TAP || '').trim(); } catch (e) { return false; }
    return /^CHANGE\(\d*K,\d*Z/.test(tap) && !/;/.test(tap) && !this.#isConversionOnlyTap(state, move);
  }

  /** カードを取らず、資源を換えるだけのタップ(TAPがCHANGEだけのカード、または〇を換えてから使う手)。 */
  /** 総督LV2・学者LV2・商人LV2(CHANGE(K,Z,14))を、赤〇・青〇・黄〇を〇に換えて14個まで換えてから使う手(move-generatorの
   * #preConvertedFullTap、2026-12-30, per user「商人などのLV2は 常に C→Kなどをして14個変換するようにする」)。そのままの手の代わりに
   * 出す手なので、10点の決まりでも、持っている〇だけで使う時と同じ扱いにする(換えた後もターン終了できてVPが減らなければ、
   * ターン終了と先読みの点でそのまま比べる)。 */
  #isFullConvertTopUp(state, move) {
    if (!move || !move.preConvert || Object.keys(move.preConvert).some((r) => !['A', 'B', 'C'].includes(r))) return false;
    const card = state.cards && state.cards[move.physicalId];
    if (!card) return false;
    try { return /^CHANGE\(\d*K,\d*Z,\d+\)$/.test(String(getCardRow(this.index, card.currentFaceId).TAP || '').trim()); } catch (e) { return false; }
  }

  #isConversionOnlyTap(state, move) {
    if (!move || move.type !== 'BARE_TAP' || move.buildCandidateKey) return false;
    if (move.preConvert && !this.#isFullConvertTopUp(state, move)) return true;
    const card = state.cards && state.cards[move.physicalId];
    if (!card) return false;
    let tap = '';
    try { tap = String(getCardRow(this.index, card.currentFaceId).TAP || '').trim(); } catch (e) { return false; }
    if (!/^CHANGE\(/.test(tap) || /;/.test(tap)) return false;
    // 持っている〇だけで使う料理人(〇3→人脈2)は、使った後もそのままターン終了できるなら10点の決まりに入れず、ターン終了と先読みの点で
    // そのまま比べる (2026-12-06, per user「ただし 3K→2Zなら 同じでも進める」→「使わない方が点数うえならむりして使わなくてもいいのでは」)。使用料の〇が足りなくなって換え直す必要が出る時は、今まで通り10点の決まりに入れる。
    if (/^CHANGE\(\d*K,\d*Z/.test(tap)) {
      try {
        const after = this.simulator.apply(state, this.index, move);
        const afterState = after.resultState || after.state;
        if (after.result.success && afterState && executor.canEndTurn(afterState, this.index, move.playerId).ok) {
          // パンとサーカスなど、ターン終了で資源をVPに換えるカードがあっても大丈夫なように (per user「パンとサーカスあっても大丈夫なように」):
          // 使った後にターン終了した時のVPが、使わずにターン終了した時より減らない時だけ。
          const vpAfterEnd = (st) => {
            const r = this.simulator.apply(st, this.index, { type: 'END_TURN', playerId: move.playerId });
            const s2 = r.resultState || r.state;
            const p2 = r.result.success && s2 && s2.players.find((p) => p.id === move.playerId);
            return p2 ? (p2.resources.VP || 0) : -Infinity;
          };
          if (vpAfterEnd(afterState) >= vpAfterEnd(state)) return false;
        }
      } catch (e) { /* 判断できない時は10点の決まりに入れる */ }
    }
    return true;
  }

  /** mainActionTieBreak の入れ替え (2026-11-26, per user のナビのバグ報告「初手小麦畑の意味」→「順番の差 実際訓練場が埋る可能性はある」→「10点幅はやめて 同点なら さきに点数が上がる方」。10点幅は200試合中189試合で平均2.65位と弱かった)。一番良い道で次の手番に置く手(エリアB)と、今の手(エリアA)を入れ替えた道
   * (今: Bに今のダイス → 次の手番: Aにその時のダイス → あとはいつもの先読み)を打つ。点が一番良い道と同じ以上で、その場の点が
   * 今の手より高ければ、入れ替えた今の手を返す。それ以外はnull。 */
  #swappedOrderMove(state, playerId, context, best, bestEntry, bestDeepScore, lookaheadExtraTurns, maxRolloutMoves, deadline, plannedOwnTurnsThisRound) {
    // カードを取る手(皇帝宮殿・元老院の建築など)は後回しにしない -- 相手に取られることがあるので、入れ替えるのは今の手が
    // カードを取らない時だけ(2026-11-26, per user「皇帝宮殿や元老院でカードをとる手が軽視される」)。
    if (best.buildCandidateKey) return null;
    const later = bestEntry.trace.path.find((p) => p.turn === 1 && p.move.type === 'PLACE_DIE');
    if (!later || later.move.mapId === best.mapId) return null;
    const keyOf = (m) => m.buildCandidateKey || null;
    const now = this.moveGenerator.generateMoves(state, this.index, playerId, context)
      .find((m) => m.type === 'PLACE_DIE' && m.mapId === later.move.mapId && m.dieId === best.dieId && keyOf(m) === keyOf(later.move));
    if (!now) return null;
    const applied = this.simulator.apply(state, this.index, now);
    if (!applied.result.success) return null;
    const resultState = this.#resolveUntapChoiceQuick(applied.resultState || applied.state, playerId, true);
    const nowScore = this.evaluator.score(resultState, playerId);
    if (nowScore <= bestEntry.candidate.score) return null;
    const swap = { turn: 1, mapId: best.mapId, dieId: later.move.dieId, buildCandidateKey: keyOf(best) };
    const deep = this.#rolloutScore(resultState, playerId, now, lookaheadExtraTurns, maxRolloutMoves, deadline, plannedOwnTurnsThisRound, swap);
    if (!swap.done || swap.failed || deep < bestDeepScore) return null;
    return now;
  }

  /** AI LV5 only (crossRoundLookahead): randomly fast-forwards every player OTHER than playerId through
   * ALL of their remaining round dice -- no free actions, no BARE_TAP, just a uniformly-random pick among
   * PLACE_DIE/PLACE_WILDCARD_DIE/PLACE_DICE_GROUP/PASS_DIE each step, then END_TURN once they have none
   * left -- until it's genuinely playerId's own turn again. Since playerId's own dice for this round are
   * already exhausted by the time this is called (see #rolloutScore's own call site), that can only mean
   * the round has actually advanced (simulator.js's own END_TURN handling calls endRound/startRound the
   * moment isRoundOver() goes true, exactly as it would in a real game) -- this is purely a cheap stand-in
   * for "let the other 3 players finish their turns" so the round genuinely ends, not an attempt to play
   * them well (this rollout still never tries to predict what an opponent would actually choose).
   * `#checkForcedMoves` is still honored for each opponent (BZ/JOB004/etc. are mandatory board-state
   * corrections, not discretionary "free actions" in the sense the user meant to exclude here) --
   * skipping those could leave a player stuck unable to reach END_TURN at all.
   * @returns {GameState|null} the state once it's playerId's turn again, or null if this got stuck (no
   *   legal move for some opponent, e.g. an unpayable USAGE_FEE with RESOURCE_TOTAL_LIMIT blocking
   *   END_TURN and no free action allowed to fix it) or ran past the deadline/safety step cap -- callers
   *   fall back to stopping the rollout where it already was, same as if crossRoundLookahead were off. */
  #forceOpponentsFinishRound(state, playerId, deadline) {
    const MAX_STEPS = 300; // safety valve -- a real round never needs anywhere near this many individual moves
    let openTurnPlayerId = null;
    let openTurnHasPlacedDie = false;
    for (let steps = 0; steps < MAX_STEPS; steps++) {
      if (Date.now() > deadline) return null;
      if (state.phase === 'GAME_END') return null;
      const next = turnFlow.getNextTurn(state);
      if (next.type === 'TURN' && next.playerId === playerId) return state; // round has genuinely advanced
      if (next.type === 'ONBOARDING_NEEDED') {
        // Round 1 only (turnFlow.getNextTurn's own gate): an opponent who hasn't taken their first turn
        // yet needs JOB/CON/initial-resources resolved before they can place any dice at all -- same
        // uniform-random pick LV1-3's own onboarding already uses (game-runner.js#driveOnboarding),
        // matching this whole mechanism's "cheap, not trying to play opponents well" philosophy.
        const gameRunner = require('./game-runner');
        gameRunner.driveOnboarding(state, this.index, next.playerId, this.evaluator);
        continue;
      }
      if (next.type === 'ROUND_OVER') {
        // Every player's dice are already placed/passed, but the actual endRound()/startRound()
        // transition only happens as a side effect of simulator.js processing an END_TURN move (see its
        // own END_TURN case) -- if the very last die across all 4 players got placed/passed WITHOUT that
        // same step also being (or immediately triggering) an END_TURN, getNextTurn briefly reports this
        // gap state instead of TURN for anyone. Same defensive fallback game-runner.js's own playGame
        // loop already has for this ("not expected to fire in practice" there, but does fire here since
        // this loop's random dice-move-first ordering routinely places an opponent's last die a step
        // before their own END_TURN).
        turnFlow.endRound(state, this.index);
        if (state.phase !== 'GAME_END') turnFlow.startRound(state);
        continue;
      }
      if (next.type !== 'TURN') return null; // ONBOARDING_NEEDED already handled above -- shouldn't reach here
      const opponentId = next.playerId;
      const context = { hasPlacedDieThisTurn: opponentId === openTurnPlayerId ? openTurnHasPlacedDie : false };
      const forcedMove = this.#checkForcedMoves(state, opponentId, context);
      // Candidates to try, forced move first if any, then a shuffled run of the dice moves, then a bare
      // END_TURN as the last resort -- a BUILD-carrying PLACE_DIE's own buildCandidateIndex can fail
      // INSUFFICIENT_RESOURCES on apply despite MoveGenerator having offered it (the same defensive
      // "should only ever offer legal moves, but don't treat a miss as fatal" tolerance selectMove's own
      // 1-ply scoring loop already has -- see its own comment), so a single random pick with no retry was
      // aborting this whole cross-round attempt on what's really just one candidate's bad luck.
      let candidateMoves;
      if (forcedMove) {
        candidateMoves = [forcedMove];
      } else {
        const moves = this.moveGenerator.generateMoves(state, this.index, opponentId, context);
        // 使用料をすぐ取るきまり(2026-11-23、move-generator.jsのgenerateMoves参照)で、回収の手だけが返ってくることが
        // ある -- その時は先に回収する(そうしないと置く手が無くて、ここで止まってしまう)。
        const feeMoves = moves.filter((m) => m.type === 'COLLECT_FEE');
        const diceMoves = rng.shuffle(state.rng, moves.filter((m) => DICE_MOVE_TYPES.has(m.type)));
        const endTurnMove = moves.find((m) => m.type === 'END_TURN');
        candidateMoves = feeMoves.length > 0 && diceMoves.length === 0 && !endTurnMove ? feeMoves
          : (endTurnMove ? [...diceMoves, endTurnMove] : diceMoves);
      }
      let applied = null;
      for (const candidate of candidateMoves) {
        const { state: nextState, result } = this.simulator.apply(state, this.index, candidate);
        if (result.success) { applied = { move: candidate, nextState }; break; }
      }
      if (!applied) return null; // stuck -- every candidate failed (or none existed) for this opponent
      state = applied.nextState;
      if (DICE_MOVE_TYPES.has(applied.move.type)) { openTurnPlayerId = opponentId; openTurnHasPlacedDie = true; }
      else if (applied.move.type === 'END_TURN') { openTurnPlayerId = null; openTurnHasPlacedDie = false; }
    }
    return null;
  }

  /** Continues playing playerId's own moves, 1-ply greedy from here on (no further branching -- see
   * this class's own doc for why), through the rest of the current turn and lookaheadExtraTurns more of
   * their own turns, then scores the resulting state. `firstMove` is the move that produced `state`,
   * used only to seed hasPlacedDieThisTurn/turnsLeft correctly for the very first step. lookaheadExtraTurns/
   * maxRolloutMoves are passed in explicitly (2026-08-10, not read from `this`) since selectMove now
   * resolves them per-round via #effectiveOptions -- see roundOverrides' own doc.
   *
   * plannedOwnTurnsThisRound (2026-09-16, "AI LV5"/crossRoundLookahead, null for LV1-4): computed ONCE by
   * selectMove from the state BEFORE any of this decision's beamWidth candidates were applied (see that
   * call site's own doc for why it must be fixed up front rather than re-checked here) -- the exact
   * number of this player's own turns to play out in the CURRENT round before treating the round as
   * "over" for this rollout's purposes, regardless of how many unplaced dice this player actually still
   * has by then (e.g. a bonus color die picked up mid-rollout must NOT change this count, or two
   * candidates that differ only in "gained a bonus die or not" would end up scored against DIFFERENT
   * rounds' eval columns -- a comparison the user specifically flagged as unfair). Once that many of this
   * player's own turns have completed, #forceOpponentsFinishRound is used to genuinely finish the round
   * (the other 3 seats play out their own remaining dice randomly), then exactly 1 further turn of this
   * player's own (real, evaluated, free-actions-allowed) play continues in the new round before stopping
   * -- never more than 1, regardless of how much of the original lookaheadExtraTurns budget is left
   * unspent (confirmed with the user: "残りダイス1個でも追加ターンは1つだけ"). Left null, this parameter
   * changes nothing -- #rolloutScore behaves exactly as it did before this option existed. */
  // trace (mainActionTieBreak): {path:[]} なら打った手を {turn, move} で記録する(turn: 0=今の手番、1=次の手番…)。
  // {turn, mapId, dieId, buildCandidateKey} なら、その手番の最初のダイスを置く手をそれに替える(無ければ trace.failed)。
  // placedBefore: この手を打つ前に、このターンもうダイスを置いていたか (2026-12-03, per user のナビのバグ報告「交渉術で皇女を取ると
  // 元老院は取れる なぜしない？」-- 前は最初の手がダイスを置く手かどうかだけで決めていたので、置いた後のタップ・ターン終了などの
  // 先読みで、同じターンにもう1個ダイスを置いていた。ローマ市街に置いた後、元老院を取る道にありえない2個目の置く手の点が入り、
  // 皇女を取る道より高く見えていた)。
  #rolloutScore(state, playerId, firstMove, lookaheadExtraTurns, maxRolloutMoves, deadline, plannedOwnTurnsThisRound = null, trace = null, placedBefore = false) {
    let ownTurnIndex = 0;
    // JOB003/道化 (2026-08-20 fix, per user bug report -- see game-runner.js driveTurn's matching comment
    // for the full story): PLACE_WILDCARD_DIE counts as "placed a die this turn" too, both here and below.
    let hasPlacedDieThisTurn = placedBefore || firstMove.type === 'PLACE_DIE' || firstMove.type === 'PLACE_WILDCARD_DIE' || firstMove.type === 'PLACE_DICE_GROUP' || firstMove.type === 'PASS_DIE';
    let turnsLeft = lookaheadExtraTurns;
    // AI LV5 only (plannedOwnTurnsThisRound !== null): counts this player's own completed turns since
    // this rollout started, compared against the fixed plan (see this method's own doc) rather than the
    // dynamic per-step hasAnyUnplacedDie check below. crossedRoundTurnsRemaining starts null (not yet
    // crossed); once #forceOpponentsFinishRound succeeds it's set to 1, counting down to a hard stop
    // after exactly that many further turns of this player's own play, regardless of turnsLeft/dice state.
    let ownTurnsCompletedThisRound = 0;
    let crossedRoundTurnsRemaining = null;
    let steps = 0;
    // 最初の手がターン終了なら、ここから次の手番として数える (2026-12-10, per user のナビのバグ報告「なぜ土木使わない？」--
    // 前はターン終了の後も「今の手番・もうダイスを置いた」のまま続けていたので、ターン終了の先読みだけ自分の手番が1回多く
    // (次の手番はダイスを置かずにタップだけ、その後さらに2手番)、土木技術を今使う手より高く見えていた)。
    let rootEndedTurn = firstMove.type === 'END_TURN';
    while (steps < maxRolloutMoves) {
      if (rootEndedTurn) {
        rootEndedTurn = false;
        if (state.phase === 'GAME_END') break;
        ownTurnIndex++;
        const boundary = this.#rolloutTurnBoundary(state, playerId, { turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound, plannedOwnTurnsThisRound, deadline });
        state = boundary.state;
        if (boundary.stop) break;
        ({ turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound } = boundary);
        hasPlacedDieThisTurn = false;
        continue;
      }
      // GAME_END guard (2026-09-14, per user report of a 40-56s decision, root-caused via a replay
      // where round 4's last few dice took tens of seconds despite having no legal way to gain more
      // dice or untap anything): this own-turns-only rollout (see this class's own top-of-file doc on
      // why opponents aren't simulated) never advances any OTHER player's turn, so once THIS player's
      // own END_TURN makes turnFlow.isRoundOver() look true (every player, opponents included, frozen
      // at "no unplaced dice left" -- trivially true once this is genuinely the last player still
      // placing dice in round 4), simulator.js's own END_TURN handling calls turnFlow.endRound()
      // for real: it unconditionally untaps EVERY owned card and returns EVERY die to "unplaced"
      // before checking state.round >= 4 and only THEN setting state.phase to GAME_END. Without this
      // check, the loop below can't tell that happened -- it just sees a state with plenty of
      // untapped cards and unplaced dice again and keeps "playing" up to lookaheadExtraTurns more
      // fictional turns through a game that has already ended, repeating this reset (confirmed via
      // instrumentation: 186 separate endRound() firings in one single selectMove call) and paying the
      // full cost of #bareTapMoves' die-value-change reachability scan (#dieReachableOutcomes) fresh
      // each time for cards that only exist as untapped because of this loop -- none of which
      // corresponds to anything that can happen in the real game. Checked at the very top, before
      // #greedyMove/simulator.apply even run for this step, since anything past GAME_END is pure
      // fiction the evaluator should just score as-is rather than build on.
      if (state.phase === 'GAME_END') break;
      // Hard wall-clock cap (see constructor's own maxDecisionTimeMs doc) -- a safety net for whatever
      // OTHER expensive-but-legal exploration this own-turns-only rollout might still find (e.g. the
      // legitimate multi-map resource-generation chains found during the same investigation), on top
      // of the GAME_END fix above rather than instead of it.
      if (Date.now() > deadline) break;
      steps++;
      state = this.#resolveUntapChoiceQuick(state, playerId, hasPlacedDieThisTurn);
      let move = this.#greedyMove(state, playerId, hasPlacedDieThisTurn);
      if (trace && trace.turn === ownTurnIndex && !trace.done && move && !hasPlacedDieThisTurn && (DICE_MOVE_TYPES.has(move.type) || move.type === 'END_TURN')) {
        trace.done = true;
        const forced = this.moveGenerator.generateMoves(state, this.index, playerId, { hasPlacedDieThisTurn })
          .find((m) => m.type === 'PLACE_DIE' && m.mapId === trace.mapId && m.dieId === trace.dieId && (m.buildCandidateKey || null) === trace.buildCandidateKey);
        if (!forced) { trace.failed = true; break; }
        move = forced;
      }
      // 手が無い時(null)は記録しない(2026-11-26: nullを記録して#swappedOrderMoveのp.move.typeで止まっていた -- 進化AIが「Cannot read
      // properties of null (reading 'type')」で止まった)。
      if (move && trace && trace.path) trace.path.push({ turn: ownTurnIndex, move });
      if (!move) break; // nothing legal (shouldn't normally happen -- canEndTurn eventually frees this up)
      const { state: nextState, result } = this.simulator.apply(state, this.index, move);
      if (!result.success) break; // defensive, same as selectMove's own loop
      // 自分の手番終わりでラウンドが終わってしまったら、そこで止めて終わる直前の盤面で採点する (2026-11-26 Ver.1.1746, per user
      // 「本来は ありえないはず」)。先読みはほかの人を打たないので、ほかの3人がもうダイスを使い切っていると、END_TURNでゲームの
      // 処理がそのまま次のラウンドを始め、ラウンドをまたぐ先読み(crossRoundLookahead)がオフなのに次のラウンドのダイスで続きを
      // 打って次のラウンドの評価値で採点していた(評価値はラウンドごとに違い、置いたダイスも全部戻るので点がふくらむ)。
      // 例: R1の5手目、訓練場(R1の中で終わる道)より農園LV1(白4をパス→R2の初めに訓練場)が高く出た。ゲームの終わり(R4)は今まで通り。
      if (crossedRoundTurnsRemaining === null && plannedOwnTurnsThisRound === null && nextState.phase !== 'GAME_END'
        && (nextState.round || 0) > (state.round || 0)) break;
      state = nextState;
      if (move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP' || move.type === 'PASS_DIE') hasPlacedDieThisTurn = true;
      if (move.type === 'END_TURN') {
        ownTurnIndex++;
        const boundary = this.#rolloutTurnBoundary(state, playerId, { turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound, plannedOwnTurnsThisRound, deadline });
        state = boundary.state;
        if (boundary.stop) break;
        ({ turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound } = boundary);
        hasPlacedDieThisTurn = false; // a "next turn" nominally starts here (opponents not simulated)
      }
    }
    return this.evaluator.score(state, playerId);
  }

  /** #rolloutScore の「自分の手番が終わった所」の処理 (2026-12-10: 最初の手がターン終了の時にも同じ処理をするため、ループの中から
   * 切り出した。中身は前のまま)。stop: true ならそこで止めて採点する。 */
  #rolloutTurnBoundary(state, playerId, { turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound, plannedOwnTurnsThisRound, deadline }) {
    // 強化カード(特別ショップSHOP201〜203のA/B/Cのカード)は、先読みの自分の次の手番にはもう無いものとして読む
    // (2026-11-30, per user「強化カードは 次のターンにはなくなっている前提で」-- 先読みはほかの人を動かさないので、
    // 今取らなくても次の手番に取れると読んで後回しにしていた)。モニュメント(M401〜)はそのまま。
    state = withoutSpecialShopCards(state);
    // AI LV5's post-crossing turn: exactly crossedRoundTurnsRemaining more turns, full stop after
    // that regardless of turnsLeft or dice state (see this method's own doc -- "残りダイス1個でも
    // 追加ターンは1つだけ").
    if (crossedRoundTurnsRemaining !== null) {
      crossedRoundTurnsRemaining--;
      if (crossedRoundTurnsRemaining <= 0) return { state, stop: true };
      return { state, stop: false, turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound };
    }
    if (turnsLeft <= 0) return { state, stop: true }; // rollout horizon reached right at a turn boundary
    ownTurnsCompletedThisRound++;
    // AI LV5's fixed plan (see this method's own doc for why this must be a precomputed count, not a
    // live hasAnyUnplacedDie re-check): once this player's own committed turns for the CURRENT round
    // are done, try to genuinely finish the round (other 3 seats resolved randomly) and continue for
    // exactly 1 more turn in the new round instead of just stopping here.
    if (plannedOwnTurnsThisRound !== null && ownTurnsCompletedThisRound >= plannedOwnTurnsThisRound) {
      const crossedState = this.#forceOpponentsFinishRound(state, playerId, deadline);
      if (crossedState) {
        // ラウンドが変わるとゲームの決まりが「ターン開始に戻す」用の控えを作り直すので、また外して軽くする(selectMove参照)。
        state = lightState(crossedState);
        crossedRoundTurnsRemaining = 1;
        return { state, stop: false, turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound };
      }
      return { state, stop: true }; // couldn't force the crossing (stuck/timeout) -- fall back to stopping here, as LV1-4 would
    }
    // Stop simulating further "own future turns" once this player has no unplaced dice left at all
    // (2026-09-14, per user report: watching a replay, the AI spent tens of seconds on its very LAST
    // real die because the rollout kept simulating up to lookaheadExtraTurns more "own turns" even
    // after dice ran out -- with 0 unplaced dice, there is nothing left to do this round except chase
    // owned-card TAP/untap chains, which this own-turns-only rollout (see this class's own top-of-
    // file doc on why opponents aren't simulated) would keep re-exploring as if this player's next
    // turn were immediately available again, when in the real game the other 3 players (and likely
    // the round itself) go first -- burning real computation for lookahead that doesn't correspond to
    // anything that will realistically happen soon). Checked here, not before choosing `move` itself,
    // so the CURRENT turn's own last legitimate actions (a die-free TAP, END_TURN itself) are always
    // still taken -- only ADDITIONAL turns beyond this one get skipped. Array.isArray guard: a real
    // GameState always has `.players`, but tests/ai-player.smoke.js's own lightweight lookahead stubs
    // (plain {path, turn1Score, ...} objects, no `.players` at all) don't -- falls back to the old
    // "keep going" behavior for anything that doesn't look like a real GameState, rather than
    // misreading "no players field" as "no dice left" and cutting a stub's own simulated turn short.
    const currentPlayer = Array.isArray(state.players) && state.players.find((p) => p.id === playerId);
    const hasAnyUnplacedDie = !Array.isArray(state.players) || (currentPlayer && currentPlayer.dice.some((d) => d.placedMapId === null && !d.passed));
    if (!hasAnyUnplacedDie) return { state, stop: true };
    turnsLeft--;
    return { state, stop: false, turnsLeft, crossedRoundTurnsRemaining, ownTurnsCompletedThisRound };
  }

  /** Plain 1-ply-greedy move choice, reusing the same generate+score+pick-best logic as
   * lookaheadExtraTurns:0's selectMove -- deliberately not recursive (that's the whole point of
   * stopping branching once inside a rollout, see this class's own doc). Also checks every forced move
   * first (BZ/JOB004/B202B/訓練場), same as selectMove -- without this, a rollout simulating this player's
   * own future turns would never account for them, making the lookahead inconsistent with how selectMove
   * will actually behave once that turn really arrives. */
  #greedyMove(state, playerId, hasPlacedDieThisTurn) {
    const context = { hasPlacedDieThisTurn };
    const forcedMove = this.#checkForcedMoves(state, playerId, context);
    if (forcedMove) return forcedMove;
    const moves = this.moveGenerator.generateMoves(state, this.index, playerId, context);
    let best = null;
    let bestScore = -Infinity;
    const scoredTaps = [];
    for (const move of moves) {
      const { state: resultState, result } = this.simulator.apply(state, this.index, move);
      if (!result.success) continue;
      // ターン終了でラウンドが終わる時は、終わる直前の盤面で採点する (2026-12-10, per user のナビのバグ報告「黄金宮殿取りに行かないの」
      // -- 先読みの途中で、ラウンドを終わらせるターン終了を次のラウンドの盤面(ダイスが全部戻る)の点で数えていたので約2万点にふくらみ、
      // ローマ市街の後の「土木技術で黄金宮殿」(約2900点)よりターン終了が選ばれていた。一番初めの手はselectMoveのendsRoundで直してある)。
      const endsRound = move.type === 'END_TURN' && resultState.phase !== 'GAME_END' && (resultState.round || 0) > (state.round || 0);
      let score = this.evaluator.score(endsRound ? state : resultState, playerId);
      // アンタップできるカードを取る手は「取る → 起こす → 起こしたカードをもう一度使う」まで打った点も見る (2026-11-30, 同じ報告。
      // 取った直後の点には、起こしたカードをもう一度使える分が入らず、皇女より中央広場などが高く見えていた)。入れ子は1段まで。
      if (!this.#inUntapFollowUp && this.#acquiresUntapCard(move)) {
        this.#inUntapFollowUp = true;
        try {
          score = Math.max(score, this.evaluator.score(this.#playFreeActionsThisTurn(resultState, playerId), playerId));
        } finally {
          this.#inUntapFollowUp = false;
        }
      }
      if (move.type === 'BARE_TAP' && !move.chosenDieId && !this.#acquiresUntapCard(move)) scoredTaps.push({ move, score });
      if (score > bestScore) {
        bestScore = score;
        best = move;
      }
    }
    // 取るとアンタップできるカード(皇女・軍団長LV2など、ONCEがUNTAP_CHOICE)は、先に使えるタップのカードを使ってから取る
    // (2026-11-30, per user「基本は ３枚先にタップしたじょうたいで 皇女を獲得して もう一度使う」)。先に取ると、起こすカードが
    // 無くてアンタップの得が出ない。点が下がらないタップ(今の盤面の点以上)があれば、そちらを先に打つ。
    if (best && this.#acquiresUntapCard(best) && scoredTaps.length > 0) {
      const now = this.evaluator.score(state, playerId);
      let firstTap = null;
      // 皇女を取るのに使うカード(交渉術など、bestのタップのカード)自身は先に使わない (2026-11-30: 交渉術で金貸しを取ってしまい、
      // 皇女を取る手段が無くなっていた)。
      const acquirer = best.type === 'BARE_TAP' ? best.physicalId : null;
      for (const t of scoredTaps) if (t.move.physicalId !== acquirer && t.score >= now && (!firstTap || t.score > firstTap.score)) firstTap = t;
      if (firstTap) return firstTap.move;
    }
    return best;
  }

  /** この手で、取るとアンタップできるカード(ONCEがUNTAP_CHOICE、皇女・軍団長LV2など)を取る/LVアップするか。 */
  #acquiresUntapCard(move) {
    const key = move && move.buildCandidateKey;
    if (!key) return false;
    try {
      return /UNTAP_CHOICE/.test(String(getCardRow(this.index, String(key).replace(/^U:/, '')).ONCE || ''));
    } catch (e) {
      return false;
    }
  }

  /** Genuine multi-ply NARROWING beam search (2026-09-13, per user request: "5→3→2→2→1のようにできない
   * か" -- unlike #rolloutScore/selectMove's own beamWidth+lookaheadExtraTurns combo above, which expands
   * each of `beamWidth` 1-ply candidates via ONE single-path GREEDY rollout each (branching factor 1 past
   * the very first ply), this keeps `beamWidths[i]` distinct candidate lineages alive at EVERY ply, one
   * ply per own turn (matching how the user described this: "1自分のターンごと"). `beamWidths=[5,3,2,2,1]`
   * means: the 5 best root candidates (already 1-ply-scored+deduped by the caller) survive; each one's own
   * turn is completed greedily (#finishTurnGreedy -- branching happens at TURN boundaries only, not within
   * a turn's own die-placement/build-choice/etc. sequence); their combined next-turn children are pooled
   * and narrowed to the GLOBAL top 3 (not top-3-per-parent, standard beam search); this repeats down to 2,
   * then 2 again, then the single best of THOSE becomes the final answer -- the root move whose lineage it
   * descends from is what selectMove actually returns and plays now.
   *
   * Cost is roughly sum(beamWidths[i] * avg-legal-moves-per-turn) rather than beamWidth*lookaheadExtraTurns
   * *rollout-steps-per-turn -- for the [5,3,2,2,1] example this is typically CHEAPER than a wide/long
   * single-path rollout while actually keeping multiple live alternatives instead of committing to one
   * greedy path after the first choice (see this class's own top-of-file doc on why the OLD rollout can
   * cheaply widen breadth at ply 1 but never regains any branching after that).
   *
   * A fully separate code path from #rolloutScore/#finishTurnGreedy-less rollout on purpose -- no existing
   * level (LV1-4) sets `beamWidths`, so none of their behavior changes by so much as a rounding difference.
   * maxRolloutMoves here is a PER-TURN safety valve (this method's own #finishTurnGreedy call), not the
   * single PER-ROLLOUT total budget #rolloutScore's own maxRolloutMoves is -- a deliberately simpler,
   * separate semantic for this separate method, not a change to the old one. */
  #deepBeamSearch(rootCandidates, playerId, beamWidths, maxRolloutMoves) {
    let beam = rootCandidates.slice(0, beamWidths[0]).map((c) => ({
      rootMove: c.move,
      turnEndState: this.#finishTurnGreedy(c.resultState, playerId, this.#startedTurn(c.move), maxRolloutMoves),
    }));

    for (let ply = 1; ply < beamWidths.length; ply++) {
      const frontier = [];
      for (const node of beam) {
        for (const c of this.#firstMoveCandidatesForTurn(node.turnEndState, playerId)) {
          frontier.push({ rootMove: node.rootMove, score: c.score, resultState: c.resultState, move: c.move });
        }
      }
      if (frontier.length === 0) break; // every surviving lineage ran out of legal moves (round/game end)
      frontier.sort((a, b) => b.score - a.score);
      beam = frontier.slice(0, beamWidths[ply]).map((s) => ({
        rootMove: s.rootMove,
        turnEndState: this.#finishTurnGreedy(s.resultState, playerId, this.#startedTurn(s.move), maxRolloutMoves),
      }));
    }

    let best = beam[0];
    let bestScore = this.evaluator.score(best.turnEndState, playerId);
    for (const node of beam.slice(1)) {
      const score = this.evaluator.score(node.turnEndState, playerId);
      if (score > bestScore) { bestScore = score; best = node; }
    }
    return best.rootMove;
  }

  /** Whether `move` counts as "this turn's die has been placed" -- same predicate #rolloutScore/driveTurn
   * already use in a few places, factored out here since #deepBeamSearch needs it at two call sites. */
  #startedTurn(move) {
    return move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP' || move.type === 'PASS_DIE';
  }

  /** Plays out the REST of the current turn only (never more than one turn, unlike #rolloutScore which
   * keeps going for lookaheadExtraTurns more) via #greedyMove, starting from `state` with
   * `hasPlacedDieThisTurn` already known. Stops once the turn actually ends (END_TURN) or maxRolloutMoves
   * (a per-turn cap here, see #deepBeamSearch's own doc) is hit. */
  #plannedUntap = null;

  /** 読み切りで決めておいたアンタップの選び方(次のchooseUntapChoiceで使う)。main.jsの裏で考える仕組み(ai-worker.js)が、
   * Worker側で決めた選び方を画面側のAIに渡すために使う。 */
  peekPlannedUntap() { return this.#plannedUntap; }
  setPlannedUntap(untap) { this.#plannedUntap = untap || null; }

  /** 終盤の読み切り (endgameSearchMs参照)。最初の手の候補(1手の点の高い順に8つ)ごとに残り時間を均等に分け、それぞれ
   * 良さそうな手から順に深く調べる(同じ盤面は一度だけ)。ゲーム終了時のP1の点が一番高かった最初の手と、その手で
   * アンタップを選ぶ時の選び方を返す。何も見つからなければnull(いつもの考え方に戻る)。 */
  /** playerId -> 読み切りで見つけた一番良い手順 {steps: [{key(その手を打つ前の盤面の目印), m, untap}], v(その手順の点), exact(時間切れなしで読み切れたか)} */
  #endgamePlans = new Map();

  /** 読み切り用の盤面(軽いコピー、相手のまだ置いていないダイスはパス扱い)。 */
  static #endgameRoot(state0, playerId) {
    const root = cloneState(lightState(state0));
    for (const p of root.players) if (p.id !== playerId) for (const d of p.dice) if (d.placedMapId === null) d.passed = true;
    return root;
  }

  /** 盤面の目印(同じ目印 = 同じ盤面)。覚えておく手順の照合用(読みの中は下の#endgameShortKey)。 */
  static #endgameKey(s, placed) {
    return JSON.stringify([placed, s.players, s.maps, s.cards, s.shops, s.phase, s.round, s.pendingChoices]);
  }

  /** 読みの中だけで使う短い目印 (2026-11-25, per user「まだありそうですか」→「すべておねがい」-- 上の目印は1万6千字ほどあり、
   * 長すぎる文字はJavaScriptの表(Map)でうまく見分けられず(長さだけで仕分けられる)、覚えた局面の照合が遅かった)。
   * 部分ごとの文字(プレイヤー1人ずつ・エリアなど・カード1枚ずつ)を、その読みの中で通し番号に置き換えて並べる。部分の
   * 文字が全部同じ時だけ同じ目印になるので、上の目印と同じ見分け方になる。番号は読みごとに違うので、覚えておく手順
   * (読み終わった後)の目印は上の#endgameKeyで作り直す(#withFullPlanKeys)。
   * idOf: 文字 -> 番号。cardIds: カードのオブジェクト -> 番号(読みの中ではカードは書き換えないので使い回せる)。 */
  static #endgameShortKey(s, placed, idOf, cardIds) {
    let out = placed ? '1' : '0';
    for (const p of s.players) out += `,${idOf(JSON.stringify(p))}`;
    out += `|${idOf(JSON.stringify([s.maps, s.shops, s.phase, s.round, s.pendingChoices]))}|`;
    for (const id in s.cards) {
      const c = s.cards[id];
      let n = c ? cardIds.get(c) : undefined;
      if (n === undefined) {
        n = idOf(`${id}:${JSON.stringify(c)}`);
        if (c) cardIds.set(c, n);
      }
      out += `${n},`;
    }
    return out;
  }

  /** 読み終わった手順の目印を、読みの外でも使える形(#endgameKey)に作り直す: rootから手順の手を順に打ち直して、
   * 各手の前の盤面の目印を入れる。打ち直せなかった所から先は目印なし(覚えた手順と照合されないだけ)。 */
  #withFullPlanKeys(root, playerId, placed0, plan) {
    let st = cloneState(root);
    let placed = placed0;
    let ok = true;
    return plan.map((step) => {
      if (!ok) return { ...step, key: null };
      const key = AIPlayer.#endgameKey(st, placed);
      try {
        const r = applyInPlace(st, this.index, step.m);
        if (!r.success || r.pendingBuild) ok = false;
        const uc = ok && (st.pendingChoices || []).find((x) => x.playerId === playerId && x.kind === 'UNTAP_CHOICE');
        if (uc) executor.resolveUntapChoice(st, playerId, step.untap || []);
      } catch (e) { ok = false; }
      placed = step.m.type === 'END_TURN' ? false : (placed || DICE_MOVE_TYPES.has(step.m.type));
      return { ...step, key };
    });
  }

  /** 手分けして読んだ時、一番良かった手順をこのAIにも覚えさせる(main.jsから)。 */
  adoptEndgamePlan(playerId, plan) {
    if (plan && Array.isArray(plan.steps)) this.#endgamePlans.set(playerId, plan);
    else this.#endgamePlans.delete(playerId);
  }

  /** 今の盤面が、覚えている手順のどこかの「手を打つ前」と同じなら、その手を返す。違えば手順を捨ててnull。 */
  #nextPlannedEndgameStep(state, playerId, placed) {
    const plan = this.#endgamePlans.get(playerId);
    if (!plan) return null;
    const key = AIPlayer.#endgameKey(AIPlayer.#endgameRoot(state, playerId), placed);
    const step = plan.steps.find((st) => st.key === key);
    if (!step) { this.#endgamePlans.delete(playerId); return null; }
    return { step, plan };
  }

  #endgameSearch(state0, playerId, placed0, limitMs, shard = null) {
    contestedKeys = contestedBuildKeys(state0, this.index, playerId);
    const mine = (i) => !shard || shard.count <= 1 || i % shard.count === shard.index; // 手分けの受け持ち
    const t0 = Date.now();
    const root = AIPlayer.#endgameRoot(state0, playerId);
    const intern = new Map();
    const idOf = (str) => {
      let n = intern.get(str);
      if (n === undefined) { n = intern.size; intern.set(str, n); }
      return n;
    };
    const cardIds = new WeakMap();
    const keyOfCached = (s, placed) => AIPlayer.#endgameShortKey(s, placed, idOf, cardIds);
    const children = (s, placed) => {
      let moves;
      try { moves = this.moveGenerator.generateMoves(s, this.index, playerId, { hasPlacedDieThisTurn: placed }); } catch (e) { return []; }
      const out = [];
      const seen = new Set();
      for (const m of moves) {
        // 手の候補を作る時にダイスを置いてみた盤面を使い回す(Simulator.apply、2026-11-25 上の#endgameKeyと同じ依頼 --
        // 写して置き直すのが読みの時間の約25%だった)。
        let c;
        let r;
        try { ({ state: c, result: r } = this.simulator.apply(s, this.index, m)); } catch (e) { continue; }
        if (!r.success || r.pendingBuild) continue;
        const np = m.type === 'END_TURN' ? false : (placed || DICE_MOVE_TYPES.has(m.type));
        const uc = (c.pendingChoices || []).find((x) => x.playerId === playerId && x.kind === 'UNTAP_CHOICE');
        const variants = uc
          ? AIPlayer.untapSubsets(uc).map((sub) => { const c2 = cloneState(c); executor.resolveUntapChoice(c2, playerId, sub); return { c: c2, untap: sub }; })
          : [{ c, untap: null }];
        for (const v of variants) {
          const k = keyOfCached(v.c, np);
          if (seen.has(k)) continue;
          seen.add(k);
          out.push({ m, untap: v.untap, c: v.c, np, k, h: this.evaluator.score(v.c, playerId) });
        }
      }
      out.sort((a, b) => b.h - a.h);
      return out;
    };
    const memo = new Map(); // 調べ終わった盤面の目印 -> その先の一番良い点
    const bestNext = new Map(); // 調べ終わった盤面の目印 -> その点になる次の手 {key, m, untap, childKey}
    // 盤面の目印から、調べ終わった一番良い手順をたどる
    const chainFrom = (k) => {
      const out = [];
      while (bestNext.has(k) && out.length < 200) { const n = bestNext.get(k); out.push({ key: k, m: n.m, untap: n.untap }); k = n.childKey; }
      return out;
    };
    const rootKey = keyOfCached(root, placed0);
    const allRoot = children(root, placed0);
    const rootChildren = allRoot.slice(0, 8).filter((c, i) => mine(i));
    if (allRoot.length === 0) return null;
    let best = null;
    let anyTimedOut = false;
    // ① 最初の手を「やること」(どのエリアに置いて何を取るか・どのカードをタップするか、とダイスの目)ごとにまとめ、まとまりの
    // 代表の手から、いつものAIの手(1手先だけ見る手)で最後まで打って点を数える(2026-11-24, per user「バグ報告 最終62VPとって
    // 20位」-- 元老院に1を置いて孤児院をLV2に上げる手は、その場では点が増えないので、点の見積もり順に深く読む②だけでは
    // 3秒で届かなかった。最後まで打ってみると一番良い手だった)。今ゲームが終わったら何点か、の高い順に打ってみる。
    // 時間の6割まで。残りの時間で②(深く読む)をして、点の高い方を選ぶ。
    const finNow = (st) => {
      const f = scoring.computeFinalScore(st, this.index, playerId);
      return (typeof f === 'number' ? f : f.total) + executor.collectFinalOnlyVpModifiers(st, this.index, playerId, true);
    };
    const groups = new Map();
    const me0 = root.players.find((p) => p.id === playerId);
    for (const c of allRoot) {
      const d = c.m.dieId ? me0.dice.find((x) => x.id === c.m.dieId) : null;
      const g = moveIdeaKey(c.m) + (d ? `|${d.value}` : '');
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(c);
    }
    const reps = [...groups.values()].map((arr) => arr[0]); // allRootは点の見積もり順なので、先頭がまとまりの代表
    for (const c of reps) c.f0 = finNow(c.c);
    reps.sort((a, b) => b.f0 - a.f0 || b.h - a.h);
    const rolloutDeadline = t0 + limitMs * 0.6;
    // 手順のこのターン終了後の資源の点(endgameBetter参照、同じ手順は一度だけ計算)
    const teCache = new Map();
    const teOf = (plan) => () => {
      const k = JSON.stringify(turnMovesOf(plan));
      if (!teCache.has(k)) teCache.set(k, this.#planTurnEndValue(root, playerId, plan));
      return teCache.get(k);
    };
    // ①の続き: 最初の手がタップ(総督など)の時は、タップした後の盤面の手(どこに置くか)もまとまりごとに同じ列に入れ、
    // 今ゲームが終わったら何点か、の高い順にまとめて打ってみる (2026-12-14, per user のナビのバグ報告「中央広場が光っているのに
    // 帝都建設撮りに行こうとする」→ 直し方の案に「おねがい」-- 総督で〇を人脈に換えてから高等学問で帝都建設を取る道が、タップの
    // 後をいつものAIの手(1手先だけ)で打つと見つからず、ふつうの手を打ってみるだけで時間を使い切っていた)。
    const queue = reps.map((c) => ({ first: c, second: null, f0: c.f0, h: c.h }));
    if (!placed0) {
      for (const c of reps) {
        if (c.m.type !== 'BARE_TAP') continue;
        const me1 = c.c.players.find((p) => p.id === playerId);
        const sub = new Map();
        for (const g of children(c.c, c.np)) {
          if (g.m.type === 'BARE_TAP' || g.m.type === 'END_TURN') continue;
          const d = g.m.dieId ? me1.dice.find((x) => x.id === g.m.dieId) : null;
          const gk = moveIdeaKey(g.m) + (d ? `|${d.value}` : '');
          if (!sub.has(gk)) sub.set(gk, g);
        }
        for (const g of sub.values()) queue.push({ first: c, second: g, f0: finNow(g.c), h: g.h });
      }
      queue.sort((a, b) => b.f0 - a.f0 || b.h - a.h);
    }
    const myQueue = queue.filter((q, i) => mine(i));
    for (const q of myQueue) {
      if (Date.now() > rolloutDeadline) { anyTimedOut = true; break; }
      const c = q.first;
      const r = this.#endgameRollout(q.second || c, playerId);
      if (!r) continue;
      const cPlan = [{ key: rootKey, m: c.m, untap: c.untap }]
        .concat(q.second ? [{ key: null, m: q.second.m, untap: q.second.untap }] : [], r.steps);
      if (!best || endgameBetter(r.v, cPlan, best.v, best.plan, teOf(cPlan), teOf(best.plan))) {
        best = { v: r.v, move: c.m, untap: c.untap, plan: cPlan, fromRollout: true };
      }
    }
    for (let i = 0; i < rootChildren.length; i++) {
      const ch = rootChildren[i];
      const share = (limitMs - (Date.now() - t0)) / (rootChildren.length - i);
      const lt0 = Date.now();
      let timedOut = false;
      let found = -1;
      let foundPath = [];
      const stack = []; // 今たどっている手順(この最初の手の後から)
      const dfs = (s, placed, k) => {
        if (Date.now() - lt0 > share) { timedOut = true; return -1; }
        if (s.phase === 'GAME_END') {
          const v = this.#endgameFinalValue(s, playerId);
          if (v > found) { found = v; foundPath = stack.slice(); }
          return v;
        }
        if (memo.has(k)) {
          const v = memo.get(k);
          if (v > found) { found = v; foundPath = stack.concat(chainFrom(k)); }
          return v;
        }
        let b = -1;
        let bChild = null;
        for (const c of children(s, placed)) {
          stack.push({ key: k, m: c.m, untap: c.untap });
          const v = dfs(c.c, c.np, c.k);
          stack.pop();
          if (v > b) { b = v; bChild = c; }
          if (timedOut) break;
        }
        if (!timedOut) {
          memo.set(k, b);
          if (bChild) bestNext.set(k, { m: bChild.m, untap: bChild.untap, childKey: bChild.k });
        }
        return b;
      };
      const v = Math.max(dfs(ch.c, ch.np, ch.k), found);
      if (timedOut) anyTimedOut = true;
      const chPlan = [{ key: rootKey, m: ch.m, untap: ch.untap }].concat(foundPath);
      if (v >= 0 && (!best || endgameBetter(v, chPlan, best.v, best.plan, teOf(chPlan), teOf(best.plan)))) {
        best = { v, move: ch.m, untap: ch.untap, plan: chPlan };
      }
    }
    if (best) {
      best.te = teOf(best.plan)(); // 手分けして読んだ時にmain.jsが比べる
      best.exact = !anyTimedOut && !best.fromRollout;
      best.plan = this.#withFullPlanKeys(root, playerId, placed0, best.plan);
    }
    return best;
  }

  /** 読み切り①: 子の盤面cから、いつものAIの手(#greedyMove)で自分の手を最後まで打ち、ゲーム終了時の点と、その手順
   * (手を打つ前の盤面の目印つき、覚えておく手順用)を返す。最後まで行けなければnull。 */
  #endgameRollout(c, playerId) {
    let st = cloneState(c.c);
    let placed = c.np;
    const steps = [];
    for (let i = 0; i < 80 && st.phase !== 'GAME_END'; i++) {
      const key = null; // 目印は読み終わった後に#withFullPlanKeysで入れる
      const m = this.#greedyMove(st, playerId, placed);
      if (!m) return null;
      let r;
      try { r = applyInPlace(st, this.index, m); } catch (e) { return null; }
      if (!r.success || r.pendingBuild) return null;
      let untap = null;
      const uc = (st.pendingChoices || []).find((x) => x.playerId === playerId && x.kind === 'UNTAP_CHOICE');
      if (uc) {
        // アンタップは選び方ごとに次の一番良い手の点で比べる(軽い版、#resolveUntapChoiceQuickと同じ考え)
        let bestScore = -Infinity;
        for (const sub of AIPlayer.untapSubsets(uc)) {
          const t = cloneState(st);
          executor.resolveUntapChoice(t, playerId, sub);
          const sc = this.evaluator.score(t, playerId);
          if (sc > bestScore) { bestScore = sc; untap = sub; }
        }
        executor.resolveUntapChoice(st, playerId, untap);
      }
      steps.push({ key, m, untap });
      placed = m.type === 'END_TURN' ? false : (placed || DICE_MOVE_TYPES.has(m.type));
    }
    if (st.phase !== 'GAME_END') return null;
    return { v: this.#endgameFinalValue(st, playerId), steps }; // 終わった盤面なので、晩餐会などの終了時の点も入っている
  }

  /** 読み切りの点: ゲーム終了時の点 + 残った資源の価値(4Rの評価値、人脈17.8・〇2.2など)をごく小さく(1VPに届かない)
   * (2026-11-30, per user のナビのバグ報告「酒場に行くなら農場主使ってからでは」→「4Rでも 人脈＞食料 じゃないの」
   * 「途中で 何かあって 予定が変更になる可能性もある」-- 読み切りは相手を動かさないので、最後の点が同じなら、予定が狂った時に
   * 打てる手が多い「資源が多く残る手」を選ぶ)。比べる順は endgameBetter: 最後の点 → カードを早く取る → 残った資源。 */
  #endgameFinalValue(st, playerId) {
    const f = scoring.computeFinalScore(st, this.index, playerId);
    const total = typeof f === 'number' ? f : f.total;
    const p = st.players.find((pl) => pl.id === playerId);
    const table = (this.evaluator && this.evaluator.evalTable) || {};
    const w = table[4] || {};
    let left = 0;
    // 〇・赤〇・青〇・黄〇・人脈は4Rの段の表で数える (2026-11-30, per user「これも自分の資源に足して計算するようにした方がいいのでは」)。
    for (const r of ['K', 'A', 'B', 'C', 'Z']) left += resourceHoldingValue(table, 4, r, Math.max(0, (p && p.resources[r]) || 0));
    left += Math.max(0, (p && p.resources.BZ) || 0) * Math.max(0, w.BZ || 0);
    return total + Math.min(left, 100000) * ENDGAME_LEFTOVER_SCALE;
  }

  /** 読み切りの手順を root から打ち直し、このターンの終わり(最初のEND_TURNの後)に持っている〇・赤〇・青〇・黄〇・人脈の点
   * (今のラウンドの評価値の表、resourceHoldingValue)。軽減はターン終了で0になるので数えない。endgameBetter参照 (2026-12-03)。 */
  #planTurnEndValue(root, playerId, plan) {
    const st = cloneState(root);
    try {
      for (const step of turnMovesOf(plan)) {
        const r = applyInPlace(st, this.index, step.m);
        if (!r.success || r.pendingBuild) break;
        const uc = (st.pendingChoices || []).find((x) => x.playerId === playerId && x.kind === 'UNTAP_CHOICE');
        if (uc) executor.resolveUntapChoice(st, playerId, step.untap || []);
      }
    } catch (e) { /* 打ち直せなかった所までの資源で数える */ }
    const p = st.players.find((pl) => pl.id === playerId);
    const table = (this.evaluator && this.evaluator.evalTable) || {};
    const round = Math.max(1, Math.min(4, root.round || 4));
    let value = 0;
    for (const r of ['K', 'A', 'B', 'C', 'Z']) value += resourceHoldingValue(table, round, r, Math.max(0, (p && p.resources[r]) || 0));
    return value;
  }

  /** アンタップするカードの選び方(重さの合計が上限以内で、これ以上足せない組)を全部挙げる。 */
  static untapSubsets(choice) {
    const { candidates, weights, count } = choice.context;
    const subsets = [];
    (function rec(i, cur, w) {
      if (i === candidates.length) {
        if (candidates.every((id) => cur.includes(id) || w + weights[id] > count)) subsets.push(cur.slice());
        return;
      }
      if (w + weights[candidates[i]] <= count) { cur.push(candidates[i]); rec(i + 1, cur, w + weights[candidates[i]]); cur.pop(); }
      rec(i + 1, cur, w);
    })(0, [], 0);
    return subsets.length > 0 ? subsets : [[]];
  }

  /** 先読みの中で、アンタップするカードを選ぶ(2026-11-23、per user「このリプレイからAIを強くする方法」-- 前はくじ引き、
   * 先読みの中では選ばれずに止まっていた)。選び方ごとに、次に打てる一番良い手の点で比べる(軽い版)。 */
  #resolveUntapChoiceQuick(state, playerId, hasPlacedDieThisTurn) {
    const choice = (state.pendingChoices || []).find((c) => c.playerId === playerId && c.kind === 'UNTAP_CHOICE');
    if (!choice) return state;
    let best = null;
    let bestScore = -Infinity;
    for (const subset of AIPlayer.untapSubsets(choice)) {
      const clone = { ...cloneState(state) };
      executor.resolveUntapChoice(clone, playerId, subset);
      let score = this.evaluator.score(clone, playerId);
      const next = this.#greedyMove(clone, playerId, hasPlacedDieThisTurn);
      if (next) {
        const r = this.simulator.apply(clone, this.index, next);
        if (r.result.success) score = Math.max(score, this.evaluator.score(r.state, playerId));
      }
      if (score > bestScore) { bestScore = score; best = clone; }
    }
    return best || state;
  }

  /** 本番の手番でアンタップするカードを選ぶ(main.js・game-runner.jsから)。選び方ごとに、その手番の残りを打ってみて、
   * 一番良くなる組を返す(2026-11-23、per user のリプレイ「軍団長LV2で測量術をアンタップしてもう一度使う」)。 */
  chooseUntapChoice(state, playerId, hasPlacedDieThisTurn) {
    const choice = (state.pendingChoices || []).find((c) => c.playerId === playerId && c.kind === 'UNTAP_CHOICE');
    if (!choice) return [];
    // 終盤の読み切りで決めておいた選び方があれば、それを使う。
    const planned = this.#plannedUntap;
    this.#plannedUntap = null;
    if (planned && planned.every((id) => choice.context.candidates.includes(id))) return planned;
    const light = lightState(state);
    let best = null;
    let bestScore = -Infinity;
    for (const subset of AIPlayer.untapSubsets(choice)) {
      const clone = cloneState(light);
      executor.resolveUntapChoice(clone, playerId, subset);
      const end = this.#finishTurnGreedy(clone, playerId, !!hasPlacedDieThisTurn, 60);
      const score = this.evaluator.score(end, playerId);
      if (score > bestScore) { bestScore = score; best = subset; }
    }
    return best || [];
  }

  /** ダイスを置いた後の盤面から、このターンの中の手(タップ・フリーアクションなど)を#greedyMoveでターン終了の手前まで打った盤面。 */
  #playFreeActionsThisTurn(state, playerId) {
    for (let steps = 0; steps < 12; steps++) {
      state = this.#resolveUntapChoiceQuick(state, playerId, true);
      const move = this.#greedyMove(state, playerId, true);
      if (!move || move.type === 'END_TURN') break;
      const { state: nextState, result } = this.simulator.apply(state, this.index, move);
      if (!result.success) break;
      state = nextState;
    }
    return this.#resolveUntapChoiceQuick(state, playerId, true);
  }

  #finishTurnGreedy(state, playerId, hasPlacedDieThisTurn, maxRolloutMoves) {
    let steps = 0;
    while (steps < maxRolloutMoves) {
      steps++;
      state = this.#resolveUntapChoiceQuick(state, playerId, hasPlacedDieThisTurn);
      const move = this.#greedyMove(state, playerId, hasPlacedDieThisTurn);
      if (!move) break;
      const { state: nextState, result } = this.simulator.apply(state, this.index, move);
      if (!result.success) break;
      state = nextState;
      if (this.#startedTurn(move)) hasPlacedDieThisTurn = true;
      if (move.type === 'END_TURN') break;
    }
    return state;
  }

  /** Generates+scores+dedupes candidates for the FIRST move of a NEW turn from `state` (a turn-ending
   * state) -- same forced-move-check+generate+score logic as selectMove's own top-level candidate pass
   * (including the exact-score dedup, see selectMove's own doc on why), reused by #deepBeamSearch to
   * expand one ply. A brand-new turn always starts with hasPlacedDieThisTurn:false, same convention
   * #rolloutScore's own turn-boundary handling uses. */
  #firstMoveCandidatesForTurn(state, playerId) {
    const context = { hasPlacedDieThisTurn: false };
    const forcedMove = this.#checkForcedMoves(state, playerId, context);
    if (forcedMove) {
      const { state: resultState, result } = this.simulator.apply(state, this.index, forcedMove);
      if (!result.success) return [];
      return [{ move: forcedMove, resultState, score: this.evaluator.score(resultState, playerId) }];
    }
    const moves = this.moveGenerator.generateMoves(state, this.index, playerId, context);
    const scored = [];
    for (const move of moves) {
      const { state: resultState, result } = this.simulator.apply(state, this.index, move);
      if (!result.success) continue;
      scored.push({ move, resultState, score: this.evaluator.score(resultState, playerId) });
    }
    scored.sort((a, b) => b.score - a.score);
    return dedupeScoredCandidates(scored, false);
  }
}

/** 手の「考え」(#selectMoveInnerの読む枠を、考えの違う手で埋めるため): 建築を伴う置き方は取るカード、伴わない置き方は
 * エリア、カードのタップはそのカード(+建築するカード)。どのダイスを・どのマスに、の違いは同じ考えとみなす。 */
/** 読み切りの手順どうしで最後の点が同じ時、カード(モニュメントも)を早く取る手順を選ぶ (2026-11-25, per user のバグ報告
 * 「コロッセオが取れるのに孤児院に行こうとする 宮廷人を使うと推奨が変わる」+ 前の回答「(後で取る予定のカードが)確定していて
 * それの方が点数が高いなら それでもいい」-- 読み切りは相手を動かさないので「今孤児院→次にコロッセオ」と「今コロッセオ→次に
 * 孤児院」が同じ点になり、先に読んだ方を選んでいた。実際は待つ間に相手に取られることがある)。planA の方が早ければtrue。 */
const ENDGAME_LEFTOVER_SCALE = 1e-6; // 残った資源の価値を最後の点に足す時の倍率(合計が0.1VPに届かない)
/** 読み切りの点 vA(手順planA) が vB(planB) より良いか: 最後の点(四捨五入) → カードを早く取る(buildsEarlier) → 残った資源
 * (#endgameFinalValueの小数の部分) の順に比べる (2026-11-30)。 */
// 2026-12-03 「このターンを終えた後の資源」を「残った資源」の前に足した (per user のバグ報告「料理人は使わないの」→
// 「完全に無駄に宮廷人も使うようになるよね」→ カードの名前で分けず、ターン終了後に残る資源の点で比べる案に「おねがい」)。
// 2秒の読みでは料理人を今使っても後で使っても最後の点が同じに見え、「何もせずターン終了」を選んでいた(60秒読むと今使う方が
// 1VP高かった)。料理人(〇3→Z2)はZが残るので点が上がり、宮廷人(軽減はターン終了で0)は何も残らないので選ばれない。
// teA/teB: その手順のこのターン終了後の資源の点を返す関数(無ければ比べない)。必要な時だけ計算する。
function endgameBetter(vA, planA, vB, planB, teA, teB) {
  const a = Math.round(vA);
  const b = Math.round(vB);
  if (a !== b) return a > b;
  // 最後の点が同じなら、足りない〇を換えてから使う料理人など(move.preConvert)の少ない手順 (2026-12-05, per user のナビのバグ報告
  // 「料理人は損では」→「3K→2Zが出ないときの料理人は点数同じなら勧めない 例AKK→2Z」)。
  const pa = turnPaddedConversionCount(planA);
  const pb = turnPaddedConversionCount(planB);
  if (pa !== pb) return pa < pb;
  if (buildsEarlier(planA, planB)) return true;
  if (buildsEarlier(planB, planA)) return false;
  // 同じ点なら、このターンにVPの大きいカードを取る手順を先に (2026-12-06, per user のナビのバグ報告「帝都建設より灯台の方がいいの？」
  // -- 灯台を先、帝都建設を次のターンにする手順と最後の点が同じだったので、資源の残る灯台が先になっていた。大きいカードを後に回すと
  // 相手に取られた時の損が大きい)。
  const bva = turnBuildVp(planA);
  const bvb = turnBuildVp(planB);
  if (bva !== bvb) return bva > bvb;
  if (teA && teB) {
    const ta = teA();
    const tb = teB();
    if (Math.abs(ta - tb) > 1e-9) return ta > tb;
  }
  const da = turnDiceCount(planA);
  const db = turnDiceCount(planB);
  if (da !== db) return da < db;
  const ca = turnTapCount(planA);
  const cb = turnTapCount(planB);
  if (ca !== cb) return ca < cb;
  return vA > vB;
}

/** 手順のこのターンに使うダイスの数 (2026-12-04, per user のナビのバグ報告「ダイス目変換を使えばダイス1個で取れる」→ 同点の時の
 * 決まりに「タップが少ない方」より前に「使うダイスが少ない方」を入れる案に「2」)。最後の点が同じなら、ダイスが浮く方が相手の動きが
 * 読みと違った時に対応しやすい。パスはそのダイスを使った数に数える(全部パスは全部)。 */
function turnDiceCount(plan) {
  let n = 0;
  for (const st of turnMovesOf(plan)) {
    const m = st.m;
    if (m.type === 'PLACE_DICE_GROUP') n += (m.dieIds || []).length;
    else if (m.type === 'PLACE_DIE' || m.type === 'PLACE_WILDCARD_DIE') n += 1;
    else if (m.type === 'PASS_DIE') n += m.allDice ? 99 : 1;
  }
  return n;
}

/** 手順のこのターンにカードを使う回数(タップ・タップしてから置く手) (2026-12-03, per user のナビのバグ報告「ダイス目変換無駄に
 * すすめてくる」-- 最後の点もターン終了後の資源も同じ時、基礎学問で☆にしてから置く手順が、残った資源の小数の差で選ばれることが
 * あった。同じなら使う回数の少ない手順を選ぶ)。 */
let buildVpIndex = null;
let contestedKeys = null;
/** 相手のだれかが今の資源で払えるショップのカード(代わり払いも含む、ダイスの目は見ない) (2026-12-06, per user「帝都建設がほかの
 * プレイヤーに絶対にとられないならそれが正解」→ 案「それでいい」)。LVアップ(自分のカード)は入らない。 */
function contestedBuildKeys(state, index, playerId) {
  const keys = new Set();
  for (const shop of Object.values(state.shops || {})) {
    for (const faceId of Object.values(shop.slots || {})) {
      if (!faceId || keys.has(faceId)) continue;
      let costItems;
      try { costItems = lowerCostList(getCardRow(index, faceId).COST); } catch (e) { continue; }
      for (const p of state.players) {
        if (p.id === playerId) continue;
        let ok = false;
        try { ok = executor.resolvePayment(state, index, p.id, costItems).ok; } catch (e) { ok = false; }
        if (ok) { keys.add(faceId); break; }
      }
    }
  }
  return keys;
}
/** このターンに取るカードのうち、相手に取られる危なさがあるもの(contested)の印刷のVPの合計。 */
function turnBuildVp(plan, contested = contestedKeys) {
  let vp = 0;
  for (const st of turnMovesOf(plan)) {
    const key = st.m.buildCandidateKey;
    if (!key || !buildVpIndex || !contested || !contested.has(key)) continue;
    try { const row = getCardRow(buildVpIndex, String(key).replace(/^U:/, '')); if (typeof row.VP === 'number') vp += row.VP; } catch (e) { /* ignore */ }
  }
  return vp;
}

/** このターンの、足りない〇を換えてから使うタップ(料理人のAKK→2Zなど、move.preConvert)の数。 */
const CONVERSION_TAP_MARGIN = 10; // 上の「はっきり良い時だけ」の点の幅(評価値の点)

function turnPaddedConversionCount(plan) {
  let n = 0;
  for (const st of turnMovesOf(plan)) if (st.m.type === 'BARE_TAP' && st.m.preConvert) n++;
  return n;
}

function turnTapCount(plan) {
  let n = 0;
  for (const st of turnMovesOf(plan)) if (st.m.type === 'BARE_TAP' || st.m.preTap) n++;
  return n;
}

/** 特別ショップ(SHOP201〜203)のA/B/Cの強化カードを無くした盤面(浅い写し、元の盤面は変えない)。無ければそのまま。
 * 今のラウンドで取れるカードだけ無くす (2026-12-02, per user のナビのバグ報告「ダイス増やしてからやった方が得」「訓練場 小麦畑 料理人なら…」--
 * 次のラウンドから取れるカード(R2のR3用など)まで無くしていたので、評価値の「次のラウンドのカードの分」(約260点)が、先読みで次の手番まで
 * 進んだ道(訓練場でダイスを増やす手など)だけから消え、ダイスを増やす手が大きく損に見えていた)。 */
/** 盤面を比べるための文字列: ダイスのid・置いた順番(seq)・ログ・「ターン開始に戻す」用の控えを除き、ダイスは並べ替える。
 * 目と種類が同じダイスは入れ替えても同じ盤面になる(selectMoveの点の使い回し用)。 */
function equivalentStateKey(state) {
  return JSON.stringify(state, (k, v) => {
    if (k === 'dieId' || k === 'seq' || k === 'log' || k === 'undoCheckpoint' || k === '__replayTurnPlayerId') return undefined;
    if (k === 'dice' && Array.isArray(v)) return v.map((d) => { const { id, ...rest } = d; return JSON.stringify(rest); }).sort();
    return v;
  });
}

// 宝物庫(M401)も、先読みの自分の次の手番にはもう無いものとして読む (2026-12-09, per user のナビのバグ報告「ここは宝物庫と晩餐会
// 両方取るべき」→「AIは宝物庫は次のターンなくなる前提で考えるようにして」-- 晩餐会と巨神像を先に取り、宝物庫は後で取れると読んでいた)。
// どのショップに出ていても。
const GONE_NEXT_TURN_FACE_IDS = new Set(['M401']);

function withoutSpecialShopCards(state) {
  if (!state || !state.shops) return state;
  let shops = null;
  for (const [shopKey, shop] of Object.entries(state.shops)) {
    if (!shop || !shop.slots) continue;
    let slots = null;
    for (const key of Object.keys(shop.slots)) {
      const id = shop.slots[key];
      if (!id) continue;
      const face = state.cards && state.cards[id] ? state.cards[id].currentFaceId : id;
      const goneSpecial = shopKey === 'SPECIAL' && /^[ABC]\d/.test(String(id)) && board.specialShopMinRound(String(id)) <= (state.round || 1);
      if (goneSpecial || GONE_NEXT_TURN_FACE_IDS.has(face) || GONE_NEXT_TURN_FACE_IDS.has(String(id))) {
        if (!slots) slots = { ...shop.slots };
        slots[key] = null;
      }
    }
    if (slots) { if (!shops) shops = { ...state.shops }; shops[shopKey] = { ...shop, slots }; }
  }
  return shops ? { ...state, shops } : state;
}

/** 読み切りの手順のうち、このターンの手(最初のEND_TURNまで、END_TURNも含む)。 */
function turnMovesOf(plan) {
  const out = [];
  for (const st of plan || []) {
    if (!st || !st.m) break;
    out.push({ m: st.m, untap: st.untap });
    if (st.m.type === 'END_TURN') break;
  }
  return out;
}

// 早いか遅いかは「何ターン目に取るか」で比べる (2026-12-03 -- 前は手順の何手目かで比べていたので、同じターンに取る手順でも、
// 先に料理人をタップする手順は1手多いぶん「遅い」と見なされ、料理人を使わない手順が選ばれていた)。
function buildsEarlier(planA, planB) {
  const first = (plan) => {
    if (!Array.isArray(plan)) return -1;
    let turn = 0;
    for (const st of plan) {
      if (!st || !st.m) continue;
      if (st.m.buildCandidateKey) return turn;
      if (st.m.type === 'END_TURN') turn++;
    }
    return -1;
  };
  const a = first(planA);
  const b = first(planB);
  return a >= 0 && (b < 0 || a < b);
}

/** 点の良い順に並んだ候補から、同じ考えの手を1つにする。点がぴったり同じ手は1つにするが、エリアに置く手(別のエリア・
 * 別のカードを取る手)は点が同じでも残す (2026-12-03、selectMove内のコメント参照)。useIdeas: moveIdeaKeyでもまとめる。 */
function dedupeScoredCandidates(scored, useIdeas) {
  const deduped = [];
  let lastScore = null;
  const seenIdeas = new Set();
  for (const candidate of scored) {
    // カードを取るタップ(交渉術で皇女を取るなど)も、点が同じでも捨てない (2026-12-03, per user のナビのバグ報告「交渉術で皇女を
    // 取ると元老院は取れる なぜしない？」-- 皇女を取る道の点が、一番良い置く手とぴったり同じになり、1手で捨てられていた)。
    const isPlacement = isAreaPlacementMove(candidate.move) || (candidate.move.type === 'BARE_TAP' && !!candidate.move.buildCandidateKey);
    if (candidate.score === lastScore && !isPlacement) continue;
    const idea = moveIdeaKey(candidate.move);
    if ((useIdeas || isPlacement) && seenIdeas.has(idea)) continue;
    seenIdeas.add(idea);
    deduped.push(candidate);
    lastScore = candidate.score;
  }
  return deduped;
}

function isAreaPlacementMove(move) {
  return (move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP') && !!move.mapId;
}

function moveIdeaKey(move) {
  if ((move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP') && move.mapId) {
    if (move.untapFill && move.preTap) return `build:${move.buildCandidateKey}:untapfill:${move.preTap.physicalId}`;
    return move.buildCandidateKey ? `build:${move.buildCandidateKey}` : `area:${move.mapId}`;
  }
  if (move.type === 'BARE_TAP' && move.physicalId) return `tap:${move.physicalId}:${move.buildCandidateIndex !== undefined ? move.buildCandidateIndex : ''}`;
  return JSON.stringify(move);
}

/** 明らかに損な置き方を候補から外す (2026-11-23, per user のバグ報告「ナビ 農園LV2を所有しているにも関わらず 下位互換の
 * 他人の小麦畑に行こうとする」「1手で9Kと5K」「自分の元老院に置けるのに皇帝宮殿にダイスを置こうとする」)。
 * 同じダイスを別のエリアに置く手どうしで、置いた後に持っているカードが同じ(=同じカードを取る、または何も取らない)なら、
 * もらえる資源(使用料を引いた後)がどれも同じか多い方があれば、少ない方を外す。scoredをその場で減らす。 */
function removeDominatedPlacements(scored, state, playerId) {
  const before = Array.isArray(state.players) ? state.players.find((p) => p.id === playerId) : null;
  if (!before) return; // テスト用の仮の盤面など
  const info = [];
  for (const entry of scored) {
    const m = entry.move;
    if ((m.type !== 'PLACE_DIE' && m.type !== 'PLACE_WILDCARD_DIE') || !m.mapId || !entry.resultState || !Array.isArray(entry.resultState.players)) continue;
    const after = entry.resultState.players.find((p) => p.id === playerId);
    if (!after) continue;
    const cards = after.ownedCardPhysicalIds.map((id) => entry.resultState.cards[id].currentFaceId).sort().join(',');
    const gain = {};
    for (const r of new Set([...Object.keys(before.resources), ...Object.keys(after.resources)])) gain[r] = (after.resources[r] || 0) - (before.resources[r] || 0);
    const fee = after.pendingFee && (!before.pendingFee || before.pendingFee.mapId !== after.pendingFee.mapId) ? after.pendingFee : null;
    if (fee) gain[fee.resource || 'K'] = (gain[fee.resource || 'K'] || 0) - fee.amount;
    info.push({ entry, group: `${m.dieId}|${cards}|${after.dice.length}`, mapId: m.mapId, gain });
  }
  const dominated = new Set();
  for (const a of info) {
    for (const b of info) {
      if (a === b || a.group !== b.group || a.mapId === b.mapId) continue;
      let allGe = true;
      let someGt = false;
      for (const k of new Set([...Object.keys(a.gain), ...Object.keys(b.gain)])) {
        const x = b.gain[k] || 0;
        const y = a.gain[k] || 0;
        if (x < y) { allGe = false; break; }
        if (x > y) someGt = true;
      }
      if (allGe && someGt) { dominated.add(a.entry); break; }
    }
  }
  if (dominated.size === 0 || dominated.size === scored.length) return;
  for (let i = scored.length - 1; i >= 0; i--) if (dominated.has(scored[i])) scored.splice(i, 1);
}

module.exports = { AIPlayer, turnTapCount, turnDiceCount, turnPaddedConversionCount, turnBuildVp, contestedBuildKeys };

})();
