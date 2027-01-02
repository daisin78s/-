(function () {
'use strict';

/**
 * Evaluator: scores a GameState from playerId's own perspective -- higher is better. This is the
 * *only* piece that knows about the "評価値" sheet (see eval-table.js); MoveGenerator/Simulator never
 * touch it, so swapping in a different Evaluator (e.g. one driven by a genetic-algorithm-tuned table,
 * or a learned value function) never requires touching either of them.
 *
 * Key design point (2026-08-01, confirmed with the user across the whole "評価値" chat): this scores
 * the *resulting* state directly (resources on hand, dice on hand, cards owned) rather than trying to
 * separately parse "what did this move just grant". Since Simulator always hands back the state
 * *after* a move's ONCE/PASSIVE effects have already run, everything the move granted (resources,
 * dice, a MAP tier flip's downstream effect on future AREA actions) is already reflected in the
 * numbers being summed here -- so printed VP/COST/ONCE-granted resources never need separate handling,
 * exactly the "don't duplicate what the data already expresses" principle the eval-table sheet itself
 * follows. A card's own eval-table entry is reserved for what genuinely can't be derived this way
 * (PASSIVE/TAP ongoing worth, emblem synergy, a board-altering ONCE like a MAP tier flip).
 */

const { getCardRow, getQstRow } = require('../data-loader');
const { lowerCostList, lowerProgram, isChoiceCost, lowerChoiceCostOptions } = require('../command-builder');
const { parse } = require('../dsl-parser');
const executor = require('../executor');
const board = require('../board');
const qst = require('../qst');
const { evalValue, resourceHoldingValue } = require('./eval-table');
const evalAll = require('./eval-all');
const monumentIncentive = require('./monument-incentive');
const { cloneState } = require('../game-state');

/** Same regex board.js's own (unexported) parseMonumentThreshold uses, e.g. ">=12" -> 12. Duplicated
 * rather than exported from board.js purely for this one line -- see monumentAtRiskFromOpponents. */
function parseMonumentThreshold(diceString) {
  const match = /^>=(\d+)$/.exec(diceString);
  return match ? Number(match[1]) : null;
}

/** Every 導き/兆し(B001-B006,B202) and C-card(C001-C006,C201) face -- i.e. every B/C-tier card whose own
 * TAP ability does NOT self-untap -- the user's own "ラウンドタップ" category (see score()'s own doc on
 * the 聖女/王女 synergy bonus this feeds). Excludes 聖女/王女(C202/C301, scored separately) and B301/栄光
 * の証(no TAP field at all). */
const UNTAP_SYNERGY_FACE_IDS = new Set([
  'B001A', 'B001B', 'B002A', 'B002B', 'B003A', 'B003B',
  'B004A', 'B004B', 'B005A', 'B005B', 'B006A', 'B006B', 'B202A', 'B202B',
  'C001A', 'C001B', 'C002A', 'C002B', 'C003A', 'C003B',
  'C004A', 'C004B', 'C005A', 'C005B', 'C006A', 'C006B', 'C201A', 'C201B',
]);
// ダイスの目を変えるカード(基礎学問・高等学問・幾何学)は、タップしていても「聖女王女ラウンドタップ相性」に数えない (2026-12-03,
// per user のナビのバグ報告「無駄にダイス目変換をすすめてくる」「ここでもダイス目変換」→ 案C -- 軍団長LV1を取る時、基礎学問で
// 目を1にして皇帝宮殿の左のマスに置くだけの手が、タップ済みのカードが1枚増えるぶん約7.6点高く見えていた)。
const DIE_CHANGE_FACE_IDS = new Set(['B001A', 'B001B', 'B002A', 'B002B', 'B003A', 'B003B']);
const DIE_CHANGE_USE_PENALTY = 0.1;

/* 料理人(JOB011)の特化戦略 (2026-12-03, per user「料理人だけ評価値ではなく特化戦略できませんか」→ 方針):
 * 「ほしいのは色ダイス何個でも・人材カード1枚(3コストのほうが使いやすい)・カードが獲得できるカード1枚」「2R 訓練場の支配はLV2にして
 * 3回おく」「2Rのスタプレ争いが1番重要 可能な限り早い順目になるように」「3R 交渉術などで皇女をとってアンタップ 元老院かパンとサーカスを
 * とる 可能なら3枚とも」。してはいけない手は move-generator.js の#applyCookStrategy で候補から外す。ここは足す点(大きさは仮)。
 * policy.cookStrategy か、環境変数 COOK_STRATEGY=1/0 (試合で比べる用) で切り替える。 */
const COOK_JOB_ID = 'JOB011';
function cookStrategyOn(policy) {
  const env = typeof process !== 'undefined' && process.env ? process.env.COOK_STRATEGY : undefined;
  if (env === '1') return true;
  if (env === '0') return false;
  return !!(policy && policy.cookStrategy);
}
// 料理人の〇→Zの数え方(下の資源の所)。COOK_KZ=0 で切る(試合で比べる用)。
function cookKzOn() {
  return !(typeof process !== 'undefined' && process.env && process.env.COOK_KZ === '0');
}
const COOK_BONUS = { farmLv2: 100, humanCard: 25, humanCard3Cost: 40, cardGetter: 40, trainingLv2: 30, startPlayer: 40, r3Card: 50 };
function cookStrategyBonus(state, player, round) {
  const faces = player.ownedCardPhysicalIds.map((id) => state.cards[id] && state.cards[id].currentFaceId).filter(Boolean);
  const has = (re) => faces.some((f) => re.test(f));
  let bonus = 0;
  // 人材カード(C001-C006)1枚。3コスト(貴族・哲学者・金貸し C004-C006)なら多め。
  // 小麦畑の時だけ (2026-12-10, per user「小麦畑ならそれでいいが 農園は人材カード要らない」)。
  const hasWheat = has(/^A004/);
  if (hasWheat && has(/^C00[456]/)) bonus += COOK_BONUS.humanCard3Cost;
  else if (hasWheat && has(/^C00[1-6]/)) bonus += COOK_BONUS.humanCard;
  // 農園LV2 (2026-12-10, per user「一回でも農園に置けば５K多い 料理人使うので Z2K2 哲学者LV2よりそちらの方が強い」→200試合で
  // 料理人の席 平均2.775位→2.660位、VP差-3.5→-1.5(〇→Zの数え方と合わせて)→「はい」)。
  if (has(/^A005B$/)) bonus += COOK_BONUS.farmLv2;
  // カードが獲得できるカード(交渉術・土木技術・測量術)1枚。
  if (has(/^(B004|B006|B202)/)) bonus += COOK_BONUS.cardGetter;
  // 訓練場の支配LV2 (2R・3R)。
  if ((round === 2 || round === 3) && has(/^A202B$/)) bonus += COOK_BONUS.trainingLv2;
  // 2R: 皇帝宮殿に最後に置いた人(次のラウンドの手番が1番)。
  if (round === 2) {
    const castle = state.maps && state.maps.MAP008;
    if (castle) {
      let mySeq = -1;
      let otherMax = -1;
      const scan = (occ) => {
        if (!occ.countsForTurnOrder) return;
        if (occ.playerId === player.id) mySeq = Math.max(mySeq, occ.seq);
        else otherMax = Math.max(otherMax, occ.seq);
      };
      for (const occupants of castle.slots) for (const occ of occupants) scan(occ);
      for (const occ of castle.discardedTurnOrderEntries || []) scan({ ...occ, countsForTurnOrder: true });
      if (mySeq >= 0 && mySeq > otherMax) bonus += COOK_BONUS.startPlayer;
    }
  }
  // 3R以降: 皇女・元老院の支配・パンとサーカス。
  if (round >= 3) {
    if (has(/^C301/)) bonus += COOK_BONUS.r3Card;
    if (has(/^A301/)) bonus += COOK_BONUS.r3Card;
    if (has(/^B301/)) bonus += COOK_BONUS.r3Card;
  }
  return bonus;
} // 目を変えるカードを使った時に引く点(下の「聖女王女ラウンドタップ相性」の所参照)

/** 小麦畑/農園の支配(A004/A005) + 農場主(C201), either tier -- the user's own K-stockpiling-economy group
 * feeding the 晩餐会(M401) synergy bonus in score(). */
// 2026-11-23, per user「晩餐会が強いのは 農園 小麦畑 元老院 食料長官 いずれか持っているときかな」「農場主も入りそう」:
// 元老院の支配(A301)と食料長官(JOB008)も足した。
const FARM_SYNERGY_FACE_IDS = new Set(['A004A', 'A004B', 'A005A', 'A005B', 'C201A', 'C201B', 'A301A', 'A301B', 'JOB008']);

/** 導き(B001-B003, either tier) + 双星の加護(B201, either tier) + 食料長官(JOB008) + 教師(JOB004) +
 * 宮廷人(JOB010) -- the user's own 元老院の支配(A301) synergy group (2026-09-07: "元老院はただとっても
 * それなりに強いが、導きや双星をすでに獲得していたりJOBが実業家、宮廷人、育成者だったりすると尚いい" --
 * 実業家/育成者 are 食料長官/教師's own old names from before later renames),
 * each reaching 元老院's own BUILD() usefulness via a different mechanism -- 導き boosts the die value
 * placed there, 双星(ONCE=ADD(2wD)) grants extra dice to spend there, 食料長官/教師 turn the resulting
 * BUILD/dice-gain events into more resources, 宮廷人 boosts the die value for a MONUMENT candidate
 * specifically (see monument-incentive.js's own DELTA_ABILITIES for that narrower, already-existing
 * mechanism -- this row is a separate, broader "元老院 ownership is generally more valuable" credit,
 * not a duplicate of it). JOB reverted to independent single-face cards on 2026-10-13 (see setup.js's
 * dealJobPool doc) -- each of these 3 abilities is listed here by its own current id. */
const SENATE_SYNERGY_FACE_IDS = new Set([
  'B001A', 'B001B', 'B002A', 'B002B', 'B003A', 'B003B',
  'B201A', 'B201B', 'JOB008', 'JOB004', 'JOB010',
]);

/** Same-role redundancy penalty groups (2026-09-14, per user report: watching a 3Rから replay, the AI
 * kept acquiring multiple cards that do "the same job" -- e.g. both 小麦畑 and 農園's支配 (A004/A005), or
 * both 代官 and 修道士 (C001/C002) -- since the evolved eval-table only knows each card's OWN standalone
 * value, with no notion of "I already have one of these." Two overlapping groups, split by the user's own
 * COST-shape distinction: SAME_ROLE_GROUP_A (2A,B-cost 支配 cards) and SAME_ROLE_GROUP_B (2A-cost 支配
 * cards + the C-deck K-converters, same "convert K into one specific resource, capped at 7" shape). Keyed
 * by physicalId (a card's own base ID, e.g. "A004" -- see game-state.js's splitCardId), not faceId: owning
 * either tier (LV1 or LV2) of the same physical card is still just ONE card, never two, since upgrading
 * never changes which "slot" it occupies. 歓楽街(A006) deliberately sits in BOTH groups (user confirmed:
 * "歓楽街は両方です") -- its own penalty can stack from both independently. 訓練場/孤児院/元老院
 * (A202/A201/A301) are deliberately excluded from both -- each already has its own dedicated
 * synergy/domination-style logic elsewhere in this file (see TRAINING_GROUND_* above and
 * FARM_SYNERGY_FACE_IDS/SENATE_SYNERGY_FACE_IDS). penaltyId names a per-round evolvable 評価値-sheet row
 * (2026-09-14, per user follow-up request: "評価値の家族補正も進化で変動するようにしたい") instead of a
 * hardcoded JS constant -- same pattern this file already uses for 晩餐会食料生産相性/聖女王女ラウンドタッ
 * プ相性/元老院支配拡張相性 (see score()'s own `v()` lookups for those): self-play can now tune how harshly
 * each group's redundancy is actually punished, same as every other weight here, rather than being frozen
 * at whatever number a human picked. Seeded at -50/-30 (this feature's own original hand-chosen values) in
 * game.xlsx, one flat number across all 4 rounds -- nothing stops evolution from diverging that per round
 * once training resumes. See score()'s own use of these for the actual penalty math. */
// SAME_ROLE_GROUP_A/B (上の説明の2つの組) は外した (2026-12-02、score() の説明参照)。
// 旧 SAME_ROLE_GROUP_C (B004-B006 の「兆し重複ペナルティ」、2026-09-18) は外した (2026-12-01, per user「古い「兆し重複
// ペナルティ」(-30)が残っていました はずして」): B004-B006 は今は交渉術・研究・土木技術で、「始まりの兆し/革命の兆し/移ろいの
// 兆し」ではない。交渉術と研究を両方持つだけで-30になり、ナビが「交渉術 → 研究 → 研究LVUP」を選ばなかった。評価値シートの
// 行「兆し重複ペナルティ」は残っているが、もう読まない。

/** Unclaimed-fee-opportunity bonus groups (2026-09-14, per user follow-up to the redundancy penalty
 * above, worked through across several messages -- see the exact wording in that day's chat for the full
 * back-and-forth): narrower than SAME_ROLE_GROUP_A/B on purpose -- these two groups are about whether
 * OPPONENTS will actually generate usage-fee traffic (map.feeOwnerId, see executor.js's own doc), not
 * about "same shape" redundancy, so 歓楽街 and the C-deck converters (no map/fee of their own at all) are
 * deliberately left out here even though they're part of the redundancy groups above for an unrelated
 * reason. User's own worked example: "すでに小麦畑が支配されていたら、農園を獲得しても誰もSLOTに置かない
 * 使用料が取れない。まだ両方出ていなければ、みんなslotに置くので使用料がもらえる" -- i.e. these AREAs
 * offer opponents an interchangeable-enough benefit that once ANY one sibling is already dominated by
 * ANYONE (their own placement need already satisfied there), the others largely stop attracting real
 * placement traffic. FEE_OPPORTUNITY_GROUP_A: 小麦畑/農園 (A004/A005, MAP001/MAP002). FEE_OPPORTUNITY_
 * GROUP_B: 城下町/大聖堂/ギルド (A001/A002/A003, MAP003/MAP004/MAP005). See score()'s own use of these:
 * for each member the scored player OWNS, if EVERY OTHER member's own map is still unclaimed by anyone
 * (feeOwnerId null -- checked regardless of who would eventually claim it, not just opponents, since the
 * scored player owning a 2nd sibling itself also closes this same window, correctly yielding no bonus
 * either, consistent with the redundancy penalty above), add this group's own bonusId value once for that
 * owned card. bonusId, like SAME_ROLE_GROUP_A/B's penaltyId above, names an evolvable 評価値-sheet row
 * (2026-09-14, same "評価値の家族補正も進化で変動するようにしたい" request) rather than a hardcoded 20 --
 * seeded at 20 (this feature's own original value) in game.xlsx. */
const FEE_OPPORTUNITY_GROUP_A = { members: [{ id: 'A004', mapId: 'MAP001' }, { id: 'A005', mapId: 'MAP002' }], bonusId: '小麦畑農園未支配ボーナス' };
const FEE_OPPORTUNITY_GROUP_B = { members: [{ id: 'A001', mapId: 'MAP003' }, { id: 'A002', mapId: 'MAP004' }, { id: 'A003', mapId: 'MAP005' }], bonusId: '城下町大聖堂ギルド未支配ボーナス' };

/** How much VP rewardText would grant, read via the real DSL parser rather than executed (2026-08-10,
 * QST awareness -- see Evaluator's own qstAware policy doc). Every QST REWARD field today is a plain
 * ADD(nVP) (see qst.js's own doc on resolveEndGameRewards), so this sums every literal-count VP item
 * across any ADD commands in rewardText and ignores everything else (a dynamic-count VP grant, or a
 * reward that doesn't touch VP at all, contributes 0 -- a safe, non-crashing estimate rather than an
 * error, since this is a heuristic nudge, not a source of truth). */
function estimateRewardVp(rewardText) {
  if (!rewardText) return 0;
  let vp = 0;
  for (const cmd of lowerProgram(parse(rewardText))) {
    if (cmd.type !== 'ADD') continue;
    for (const item of cmd.items) {
      if (item.resource === 'VP' && item.count.kind === 'literal') vp += item.count.value;
    }
  }
  return vp;
}

/** Whether `player` already has, right now, both a qualifying unplaced color die and enough resources to
 * build a monument needing `threshold` DICE and `costItems` (lowerCostList's own shape) -- shared by
 * monumentAtRiskFromOpponents (checking every OPPONENT) and monumentSecurableByPlayer (checking the
 * scored player themselves) below, so both read the exact same "could grab this right now" definition.
 * Deliberately ignores free actions (e.g. A->K) or JOB abilities that could let a player convert toward
 * affording it -- just raw held resources and raw die values right now (2026-08-04, per user feedback,
 * see monumentAtRiskFromOpponents' own original doc). Only checks the die-value threshold (not e.g. the
 * castle's own same-value-stacking accumulation), matching the common case of a monument reachable via a
 * normal AREA's own die value. */
function playerQualifiesForMonument(player, threshold, costItems) {
  // このターンに目を変えたダイス(宮廷人の+5など)は、置かないと手番の終わりに元の目に戻る(executor.applyTurnEnd)
  // ので、まだ置いていないなら元の目で見る (2026-11-15, per user「AIが+5はターン終了時に戻ることを認識するように」
  // -- +5したダイスを残せばあとでモニュメントが取れると勘違いして、使わずに残す手を高く評価していた)。
  const heldValue = (d) => (d.valueChangedThisTurn && d.valueBeforeChangeThisTurn !== null && d.valueBeforeChangeThisTurn !== undefined ? d.valueBeforeChangeThisTurn : d.value);
  const hasQualifyingDie = player.dice.some((d) => d.kind === 'COLOR' && d.placedMapId === null && !d.passed && heldValue(d) !== null && heldValue(d) >= threshold);
  if (!hasQualifyingDie) return false;
  return costItems.every((item) => (player.resources[item.resource] || 0) >= item.count);
}

/** Choice-COST-aware wrapper (2026-10-15, "15A/15B/15C" -- see command-builder.isChoiceCost's own doc,
 * M405/巨大石像): qualifies if ANY ONE option alone passes playerQualifiesForMonument, not the sum of
 * every option (lowerCostList can't even parse a choice-COST string directly). Normal, non-choice COST
 * strings behave exactly as before. */
function qualifiesForMonumentCost(player, threshold, costString) {
  if (isChoiceCost(costString)) {
    return lowerChoiceCostOptions(costString).some((opt) => playerQualifiesForMonument(player, threshold, [opt]));
  }
  return playerQualifiesForMonument(player, threshold, lowerCostList(costString));
}

/** Whether some OTHER player already qualifies (playerQualifiesForMonument) to build monumentFaceId right
 * now (2026-08-04, per user feedback: "そのモニュメントとられるかもは相手のダイスと資源が今足りているか
 * で判断するようにしてください フリーアクションやJOBは現在は考慮しなくていいです") -- a cheap
 * current-state-only snapshot, never simulates an opponent's future turns. */
function monumentAtRiskFromOpponents(state, index, playerId, monumentFaceId) {
  const row = getCardRow(index, monumentFaceId);
  const threshold = parseMonumentThreshold(row.DICE);
  if (threshold === null) return false;
  return state.players.some((opponent) => opponent.id !== playerId && qualifiesForMonumentCost(opponent, threshold, row.COST));
}

/** Whether playerId THEMSELVES already qualifies (playerQualifiesForMonument) to build monumentFaceId
 * right now (2026-09-06, per user report: "本来モニュメントを獲得しに行かなければいけないラウンドで拡大
 * 再生産用のカードを獲得しに行っている" -- see this file's own score() doc on the "exclusive monument-
 * securing bonus" this feeds, right below monumentAtRiskFromOpponents' matching opponent-side check). */
function monumentSecurableByPlayer(state, index, playerId, monumentFaceId) {
  const row = getCardRow(index, monumentFaceId);
  const threshold = parseMonumentThreshold(row.DICE);
  if (threshold === null) return false;
  const player = state.players.find((p) => p.id === playerId);
  return !!player && qualifiesForMonumentCost(player, threshold, row.COST);
}

const POWER_BROKER_TREASURY_EXTRA_VP = 5; // 権力者の宝物庫+晩餐会 (#greedTreasuryVp参照)
const BANQUET_FACE_IDS = new Set(['M403']); // 晩餐会 (score()のR3参照)
const BEFORE_R4_IGNORED_VP_PENALTY_FACES = new Set(['CON001A']); // 強欲 (score()のR1〜R3参照)
const COLOR_COST_RESOURCES = new Set(['A', 'B', 'C']); // 人脈(Z)で代わりに払える資源 (executor.jsのCOLOR_RESOURCESと同じ、#levelUpPotential参照)

class Evaluator {
  /** @param {DataIndex} index @param {Object} evalTable - see eval-table.js's buildEvalTable()
   *  @param {{qstAware?: boolean, conBuildAware?: boolean, monumentIncentiveAware?: boolean}} [policy] -
   *   optional strategy knobs.
   *   qstAware (2026-08-10, "AI LV3": per user request "AI LV3はQSTカードに対応してVPを稼ぐようにした
   *   い"). Default {} (qstAware unset/falsy) -- LV1/LV2 keep using an Evaluator built with no policy, so
   *   their behavior is byte-for-byte unchanged; LV3 gets its own instance constructed with qstAware:true
   *   (see main.js's aiEvaluatorLv3). See score()'s own QST block for what this actually adds.
   *   conBuildAware -- since 2026-10-30 this reads game.xlsx's 評価値ALL (see eval-all.js) instead of
   *   評価値_CON: every pair of units the player holds (cards, JOB, CON face) adds its cell, plus the D row
   *   for 追加色ダイス x CON face. The flag name is kept from its original 評価値_CON-only form:
   *   conBuildAware (2026-08-28, "AI LV4" only, per user bug report -- see con-build-synergy.js's own
   *   doc for the motivating incident): builds a game.xlsx 評価値_CON lookup table once here (from
   *   index.raw) and applies it in score()'s own per-owned-card loop and color-dice section -- see those
   *   blocks' own comments. Default false -- every other level's Evaluator instance leaves this unset,
   *   so score() stays byte-for-byte unchanged for them. main.js's aiEvaluatorLv4 is the one instance
   *   that sets this true (a separate instance from aiEvaluatorLv3, precisely so LV3 stays unaffected).
   *   monumentIncentiveAware (2026-08-29, "AI LV4" only, per user report that expensive multi-color-COST
   *   monuments are almost never acquired before round 4 -- see monument-incentive.js's own doc): builds
   *   a game.xlsx 評価値_戦略 lookup table once here and applies it in score()'s own dedicated block
   *   below. Default false, same isolation pattern as conBuildAware. */
  constructor(index, evalTable, policy) {
    this.index = index;
    this.evalTable = evalTable;
    this.policy = policy || {};
    this.evalAllTable = this.policy.conBuildAware ? evalAll.buildEvalAllTable(index.raw) : null;
    this.monumentIncentiveTable = this.policy.monumentIncentiveAware ? monumentIncentive.buildMonumentIncentiveTable(index.raw) : null;
  }

  /** @returns {number} playerId's position score in state, at state's current round. */
  score(state, playerId) {
    // 使用料(食料)が足りなくてターンを終われない盤面でも、変換(B→Kなど、AIが必ず打つforcedFeeConversionMove)で払えるなら、
    // 払った後の盤面で点をつける (2026-11-24, per user のナビのバグ報告「推奨の手が変換してから食料を取るになっているため効率が
    // 悪い」-- 小麦畑で6K取ってから学者(CHANGE(K,B,7))をタップすると、Kが0で使用料2Kが払えない一瞬の盤面に
    // LOCKOUT_PENALTYがつき、1Kしか替えられない「先にタップ」が選ばれていた。実際はB→Kの変換ですぐ払える)。
    const fixed = this.#stateWithFeeConverted(state, playerId);
    // まだ払っていない使用料は、手番の終わりと同じ払い方で払った盤面で点をつける (2026-12-26, per user「1から全部調べて直して」--
    // ナビの問題点の1「使用料不足(-1VP)を数えない」。手番の途中の盤面では使用料をまだ払っていないので、Z(赤〇・青〇・黄〇)の
    // 使用料が足りなくても-1VPが点に入らず、他人の元老院にZ無しで置く手・置いた後に「交換 Z→〇」でZを手放す手が、実際より
    // 良く見えていた。〇の使用料も、払う〇がまだ手元にある分だけ高く見えていた)。
    const settled = this.#stateWithFeeSettled(fixed || state, playerId);
    // 評価の間は盤面を変えないので、持っているカードの一覧を使い回す(executor.withReadOnlyOwnedCache参照)。
    return executor.withReadOnlyOwnedCache(() => this.#scoreInner(settled || fixed || state, playerId));
  }

  /** player.pendingFeeを手番の終わりと同じ払い方(executor.planPendingFeePayment)で払った盤面(浅い写し)。払う使用料が無い時・
   * 〇の使用料が変換しないと払えずターンを終われない時(LOCKOUTのまま点をつける)はnull。元の盤面は変えない。 */
  #stateWithFeeSettled(state, playerId) {
    if (!state || !Array.isArray(state.players)) return null;
    const player = state.players.find((p) => p.id === playerId);
    if (!player || !player.pendingFee) return null;
    const check = executor.canEndTurn(state, this.index, playerId);
    if (check.violations.some((v) => v.type === 'USAGE_FEE')) return null;
    const plan = executor.planPendingFeePayment(state, this.index, player);
    if (!plan) return null;
    const resources = { ...player.resources };
    let dice = player.dice;
    for (const r of Object.keys(plan.pay)) {
      if (r === 'wD') dice = dice.filter((d) => !plan.dieIds.includes(d.id)); // 訓練場LV2の白ダイスの使用料 (2026-12-30)
      else resources[r] -= plan.pay[r];
    }
    if (plan.shortfall > 0) resources.VP = (resources.VP || 0) - plan.shortfall;
    const maps = { ...state.maps };
    const mapId = player.pendingFee.mapId;
    if (!player.pendingFee.discard && maps[mapId]) {
      const m = { ...maps[mapId], accumulatedFeeParts: maps[mapId].accumulatedFeeParts ? { ...maps[mapId].accumulatedFeeParts } : null };
      executor.addPaidFeeToMap(m, plan);
      maps[mapId] = m;
    }
    const players = state.players.map((p) => (p === player ? { ...p, resources, dice, pendingFee: null, feePaymentChoice: null } : p));
    return { ...state, players, maps };
  }

  /** ターンを終われない理由が「食料(K)の使用料が足りない」だけで、変換で払えるなら、変換した後の盤面(写し)。それ以外はnull。 */
  #stateWithFeeConverted(state, playerId) {
    if (!state || !Array.isArray(state.players)) return null;
    const player = state.players.find((p) => p.id === playerId);
    if (!player || !player.pendingFee || (player.pendingFee.resource || 'K') !== 'K') return null;
    if ((player.resources.K || 0) >= player.pendingFee.amount) return null;
    const check = executor.canEndTurn(state, this.index, playerId);
    if (check.ok || !check.violations.every((v) => v.type === 'USAGE_FEE')) return null;
    let clone = null;
    for (let step = 0; step < 20; step++) {
      const s = clone || state;
      const p = s.players.find((x) => x.id === playerId);
      const shortfall = p.pendingFee.amount - (p.resources.K || 0);
      if (shortfall <= 0) break;
      const plan = board.planFeeConversion(p.resources, shortfall);
      if (plan.length === 0) return null;
      if (!clone) clone = cloneState(state);
      const r = executor.tryFreeAction(clone, this.index, playerId, `${plan[0].resource}_K`);
      if (!r || !r.success) return null;
    }
    return clone && executor.canEndTurn(clone, this.index, playerId).ok ? clone : null;
  }

  /** 強欲(CON001A)と宝物庫(M401)を両方持っている時、宝物庫のVPの上限(PASSIVEのVP_MODIFIER_FINALのMAX、今は10)。それ以外は0。
   * 権力者(JOB005)が宝物庫(M401)と晩餐会(M403)を両方持っている時も同じ上限 (2026-12-09, per user「権力者を持っているときだけ
   * 宝物庫と晩餐会両方あると 10VPの評価値を足すのは」→ 晩餐会のためにためた〇が宝物庫にも数えられる)。強欲と両方当てはまっても
   * 宝物庫は最大10VPなので1回だけ。 */
  #greedTreasuryVp(state, player) {
    const faces = player.ownedCardPhysicalIds.map((id) => state.cards[id] && state.cards[id].currentFaceId);
    if (!faces.includes('M401')) return 0;
    const greed = faces.includes('CON001A');
    const powerBrokerBanquet = faces.includes('M403') && executor.hasPowerBrokerAbility(state, this.index, player.id);
    if (!greed && !powerBrokerBanquet) return 0;
    if (this.#treasuryCap === undefined) {
      this.#treasuryCap = 0;
      try {
        for (const cmd of lowerProgram(parse(getCardRow(this.index, 'M401').PASSIVE || ''))) {
          if (cmd.type === 'VP_MODIFIER_FINAL' && typeof cmd.cap === 'number') this.#treasuryCap = cmd.cap;
        }
      } catch (e) { /* 読めなければ0 */ }
    }
    // 権力者が宝物庫と晩餐会を両方持っている時は+5多く数える(上限10なら15) (2026-12-09, per user のナビのバグ報告「ここは宝物庫と
    // 晩餐会両方取るべき」→ 案B「宝物庫を上乗せする(+15くらい)」に「B」-- 晩餐会+巨神像の手(ダイスが1個多く残る)に25点負けていた)。
    if (powerBrokerBanquet) return this.#treasuryCap + POWER_BROKER_TREASURY_EXTRA_VP;
    return this.#treasuryCap;
  }
  #treasuryCap = undefined;

  /** 見込み(LVアップ・アンタップ)の減り方 (2026-11-30, per user「１ターンごとに 見込み点を ２割くらい減らすのは」): その面のカードを
   * 取ってから自分の手番がいくつたったか(PlayerState.turnCountとカードのacquiredTurn)だけ「見込みの減り」(評価値シートの行、最初0.8)を
   * 掛ける。LV1のまま放っておくほど見込みが減るので、早くLVアップするほうが得に見える。手番の数が無い古いデータは減らさない。 */
  #potentialDecay(state, player, face, round) {
    const rate = evalValue(this.evalTable, round, '見込みの減り');
    if (!(rate > 0) || rate >= 1) return 1;
    const id = player.ownedCardPhysicalIds.find((pid) => state.cards[pid] && state.cards[pid].currentFaceId === face);
    const card = id && state.cards[id];
    if (!card || typeof card.acquiredTurn !== 'number' || typeof player.turnCount !== 'number') return 1;
    const age = Math.max(0, player.turnCount - card.acquiredTurn);
    return Math.pow(rate, age);
  }

  /** 上の「LVアップの見込み」。
   * 「払える割合」の資源は、LV1のカードに1回だけ割り振る (2026-12-01, per user「残りの資源を、LV1のカードに1回だけ割り振って数える
   * (二重に数えない)」に「おねがい」): 前はカード1枚ごとに同じ資源で「払える」と数えていたので、研究をLVアップして資源を使うと、
   * 交渉術の「払える割合」まで下がって見え、研究LVアップが損に見えていた(バグ報告「交渉術 研究 研究LVUP は読めていますか」)。
   * 今は見込みの大きいカード(差 × 減り)から順に、残っている資源を取っていく。 */
  #levelUpPotential(state, player, round, baseRate, resRate) {
    let sum = 0;
    const vVP = evalValue(this.evalTable, round, 'VP');
    const entries = [];
    for (const id of player.ownedCardPhysicalIds) {
      const face = state.cards[id] && state.cards[id].currentFaceId;
      if (!face || !/^[ABC]\d{3}A$/.test(face)) continue;
      const next = face.replace(/A$/, 'B');
      let rowA;
      let rowB;
      try { rowA = getCardRow(this.index, face); rowB = getCardRow(this.index, next); } catch (e) { continue; }
      if (!rowA || !rowB) continue;
      const wildcardSkip = executor.getPassiveRules(state, this.index, player.id, 'WILDCARD_DICE').length > 0 && isDieChangeCardRow(rowA);
      const diff = (wildcardSkip ? 0 : evalValue(this.evalTable, round, next) - evalValue(this.evalTable, round, face))
        + ((Number(rowB.VP) || 0) - (Number(rowA.VP) || 0)) * vVP;
      if (!(diff > 0)) continue;
      entries.push({ weight: diff * this.#potentialDecay(state, player, face, round), costText: rowB.COST });
    }
    entries.sort((a, b) => b.weight - a.weight);
    const pool = { ...player.resources };
    for (const e of entries) {
      let afford = 0;
      if (resRate > 0) {
        let need = 0;
        let have = 0;
        try {
          const items = lowerCostList(e.costText);
          const short = [];
          for (const item of items) {
            const n = Number(item.count) || 0;
            const got = Math.min(n, Math.max(0, pool[item.resource] || 0));
            need += n;
            have += got;
            pool[item.resource] = (pool[item.resource] || 0) - got;
            if (n > got) short.push({ resource: item.resource, count: n - got });
          }
          // 足りない分は、実際の支払い(executor.resolvePayment)と同じ代わり払いで数える (2026-12-02, per user のナビのバグ報告
          // 「訓練場 小麦畑 料理人なら…次のラウンド料理人使えば 4C 7Z」-- 人脈(Z)はA/B/Cの代わりに払えるのに、見込みは本物のA/B/Cだけで
          // 数えていたので、Z7 C4 でも哲学者・軍団長(1A,2C)のLVアップが払えないと見て、A3を持つ道を270点ほど高くしていた)。
          // A/B/C の不足は Z で、K の不足は A/B/C/Z の多いものから。
          for (const s of short) {
            const subs = COLOR_COST_RESOURCES.has(s.resource) ? ['Z'] : (s.resource === 'K' ? ['A', 'B', 'C', 'Z'] : []);
            let left = s.count;
            while (left > 0) {
              const from = subs.filter((r) => (pool[r] || 0) > 0).sort((x, y) => (pool[y] || 0) - (pool[x] || 0))[0];
              if (!from) break;
              const got = Math.min(left, pool[from]);
              pool[from] -= got;
              have += got;
              left -= got;
            }
          }
        } catch (err) {
          need = 0;
        }
        afford = need > 0 ? have / need : 1;
      }
      sum += e.weight * (baseRate + resRate * afford);
    }
    return sum;
  }

  /** 上の「使わずに捨てるタップ」: physicalId のTAPがカードを取るタップ(BUILD)で、今タップすれば払える取り先・LVアップ先が
   * 1つでもあるか。タップの後ろのADD(nBZ)(研究LV2・交渉術LV2の軽減)も足して払えるかを見る。盤面は変えない。 */
  #bareBuildTapUsableNow(state, player, physicalId) {
    const card = state.cards[physicalId];
    let row;
    try { row = getCardRow(this.index, card.currentFaceId); } catch (e) { return false; }
    const text = String((row && row.TAP) || '').trim();
    if (!/BUILD\(/.test(text)) return false;
    let commands;
    try { commands = lowerProgram(parse(text)); } catch (e) { return false; }
    if (!commands.length || commands[0].type !== 'BUILD') return false;
    let extraBz = 0;
    for (const cmd of commands.slice(1)) {
      if (cmd.type !== 'ADD') return false; // BUILDの後ろがADDだけのタップに限る
      for (const item of cmd.items) {
        if (item.resource === 'BZ' && item.count && item.count.kind === 'literal') extraBz += item.count.value;
      }
    }
    const build = commands[0];
    const value = card.buildValueOverride != null ? card.buildValueOverride : (build.buildValue == null ? Infinity : build.buildValue);
    let candidates;
    try { candidates = board.getBuildCandidates(state, this.index, player.id, build.categories, value); } catch (e) { return false; }
    if (!candidates.length) return false;
    const view = extraBz > 0
      ? { ...state, players: state.players.map((p) => (p.id === player.id ? { ...p, resources: { ...p.resources, BZ: (p.resources.BZ || 0) + extraBz } } : p)) }
      : state;
    return candidates.some((c) => {
      try { return board.isCandidateAffordable(view, this.index, player.id, c); } catch (e) { return false; }
    });
  }

  /** 上の「アンタップの見込み」の得(割合を掛ける前)。 */
  #untapPotential(state, player, round) {
    const faces = player.ownedCardPhysicalIds.map((id) => state.cards[id] && state.cards[id].currentFaceId).filter(Boolean);
    let slots = [];
    for (const face of faces) {
      if (!/A$/.test(face)) continue;
      let next;
      try { next = getCardRow(this.index, face.replace(/A$/, 'B')); } catch (e) { continue; }
      const m = /UNTAP_CHOICE\(SELF,(\d+)\)/.exec(String((next && next.ONCE) || ''));
      if (m) slots.push({ n: Number(m[1]), decay: this.#potentialDecay(state, player, face, round) });
    }
    if (slots.length === 0) return 0;
    const tapValues = [];
    for (const face of faces) {
      let row;
      try { row = getCardRow(this.index, face); } catch (e) { continue; }
      const text = String((row && row.TAP) || '').trim();
      if (!text) continue;
      const value = this.#tapValue(text, round);
      if (value > 0) tapValues.push(value);
    }
    tapValues.sort((a, b) => b - a);
    let sum = 0;
    for (const { n, decay } of slots) for (let i = 0; i < n && i < tapValues.length; i++) sum += tapValues[i] * decay;
    return sum;
  }

  /** タップの得(アンタップの見込み用): ADDでもらう物の評価値(BZは人脈1個分) + BUILDは白ダイス1個分。それ以外は0。 */
  #tapValue(text, round) {
    const cacheKey = `${round}|${text}`;
    if (!this.tapValueCache) this.tapValueCache = new Map();
    if (this.tapValueCache.has(cacheKey)) return this.tapValueCache.get(cacheKey);
    let value = 0;
    try {
      for (const cmd of lowerProgram(parse(text))) {
        // カードを取るタップは「カード獲得タップ」の行(2026-12-01, per user「カードを取るタップ1回を「白ダイス1個分」で数えています
        // こっちをかえるか」-- 白ダイスの値(7.5など)は低すぎるが、白ダイス自体を上げると目を変えるカードを取りすぎるため)。
        // 行が無い古い表では白ダイス1個分。
        if (cmd.type === 'BUILD') {
          const own = this.evalTable[Math.max(1, Math.min(4, round))];
          value += own && own['カード獲得タップ'] !== undefined ? evalValue(this.evalTable, round, 'カード獲得タップ') : evalValue(this.evalTable, round, 'wD');
        }
        else if (cmd.type === 'ADD') {
          for (const item of cmd.items) {
            const count = item.count && item.count.kind === 'literal' ? item.count.value : 0;
            if (['K', 'A', 'B', 'C', 'Z'].includes(item.resource)) value += resourceHoldingValue(this.evalTable, round, item.resource, count);
            else if (item.resource === 'BZ') value += count * evalValue(this.evalTable, round, 'Z'); // 軽減(BZ)は人脈1個分 (同じ回答)
            else value += count * evalValue(this.evalTable, round, item.resource);
          }
        }
      }
    } catch (e) {
      value = 0;
    }
    this.tapValueCache.set(cacheKey, value);
    return value;
  }

  #scoreInner(state, playerId) {
    const round = state.round || 1;
    const player = state.players.find((p) => p.id === playerId);
    if (!player) return 0;
    const v = (id) => evalValue(this.evalTable, round, id);

    let total = 0;
    // アンタップ状態の商人(C003A/C003B)に+10 (2026-12-07, per user「アンタップ状態の商人に評価値10くらいつけてみる？」→200試合で平均2.490位、今と同じ→「入れておいて」)。
    for (const id of player.ownedCardPhysicalIds || []) {
      const c = state.cards && state.cards[id];
      if (c && !c.tapped && /^C003[AB]$/.test(c.currentFaceId)) total += 10;
    }

    // RESOURCE_LIMIT-aware resource scoring (2026-08-10, per user request: "K MAX7の時 1K+7Kで8Kになる
    // のは 減らして7Kとして評価" -- a resource held past an owned card's RESOURCE_LIMIT cap (e.g. 暴食/
    // CON006A's K MAX7) is worth exactly its true post-TURNEND value, not its raw current count.
    // 2026-09-14 correction (per user request: "暴食の7Kを超えたKターン終了時に1Kだけ減らすように変更"
    // -- applyTurnEnd only ever subtracts 1 from an over-limit resource, it doesn't clamp straight to the
    // limit; this used to assume the old clamp-to-limit behavior via Math.min(have, limit), understating
    // a big overshoot's true value (e.g. 10K with a cap-7 card is really still worth 9 next turn, not 7).
    const resourceLimits = executor.activeResourceLimits(state, this.index, playerId);
    // 使わずに残したダイス(1個=〇3)と、自分のエリアにたまっている使用料は、手持ちの資源に足してから段の表で数える
    // (2026-11-30, per user「自分の資源に足して計算するようにした方がいいのでは」)。暴食などの上限の判定は今の手持ちだけで
    // (まだ手元に来ていないので)、その後で足す。残したダイスの数え方は下の色ダイス・白ダイスのコメント参照。
    const keptDice = player.dice.filter((d) => d.placedMapId === null && (d.kind === 'COLOR' || round < 4)).length;
    const pendingHolding = { K: keptDice * 3 };
    for (const mapState of Object.values(state.maps)) {
      if (mapState.feeOwnerId === playerId && mapState.accumulatedFee > 0) {
        // 内訳ごと (2026-12-30、元老院LV2の色資源など)。白ダイス(訓練場LV2のwD)は、残したダイスと同じく1個=〇3 (4Rは数えない)。
        const parts = executor.accumulatedFeeParts(mapState);
        for (const res of Object.keys(parts)) {
          if (res === 'wD') { if (round < 4) pendingHolding.K = (pendingHolding.K || 0) + parts[res] * 3; continue; }
          pendingHolding[res] = (pendingHolding[res] || 0) + parts[res];
        }
      }
    }
    // 権力者は赤〇(A)を〇と同じ点で数える (2026-12-09, per user のバグ報告「市場ではなく図書館取りたい」→「権力者を持っているので
    // Aを増やす意味がない 市場やローマ市街よりも 図書館が強い」→「Aを〇と同じ点で数える」): 権力者は〇でAを払えて、AはいつでもA→Kに
    // できるので、Aは〇と同じ。持っているAは〇に足して〇の段の表で数え、Aの段の表では数えない。暴食などの上限の判定は本物の〇だけで。
    const powerBrokerAasK = executor.hasPowerBrokerAbility(state, this.index, playerId);
    if (powerBrokerAasK) {
      pendingHolding.K = (pendingHolding.K || 0) + (player.resources.A || 0) + (pendingHolding.A || 0);
      pendingHolding.A = 0;
    }
    const effectiveHolding = {};
    for (const resource of ['K', 'A', 'B', 'C', 'Z', 'BZ']) {
      const have = powerBrokerAasK && resource === 'A' ? 0 : (player.resources[resource] || 0);
      const limit = resourceLimits[resource];
      effectiveHolding[resource] = (limit !== undefined && have > limit ? have - 1 : have) + (pendingHolding[resource] || 0);
    }
    // 料理人は〇3個をZ2個として数える (2026-12-10, per user のナビのバグ報告「哲学者取りに行くなら農園のレベル上げたい」→「3K＝2Zなので
    // 10K＝6Z+1K」): 料理人は〇3→Z2に換えられるので、持っている〇(残したダイスの分も含む)は換えた後の形で数える。端数の〇はそのまま。
    if (cookStrategyOn(this.policy) && cookKzOn() && player.jobCardId === COOK_JOB_ID) {
      // 数は料理人のTAPの文から読む (2027-01-02, 〇3→人脈2 が 〇4→赤〇青〇黄〇 に変わった)。
      const t = /^CHANGE\((\d+)K,\(?([^()]*)\)/.exec(String(getCardRow(this.index, COOK_JOB_ID).TAP || '').trim());
      const pay = t ? Number(t[1]) : 0;
      const sets = pay > 0 ? Math.floor((effectiveHolding.K || 0) / pay) : 0;
      if (sets > 0) {
        effectiveHolding.K -= sets * pay;
        for (const g of t[2].split(',')) {
          const m = /^(\d*)([ABCZ])$/.exec(g.trim());
          if (m) effectiveHolding[m[2]] = (effectiveHolding[m[2]] || 0) + sets * (m[1] ? Number(m[1]) : 1);
        }
      }
    }
    for (const resource of ['K', 'A', 'B', 'C', 'Z', 'BZ']) {
      const effective = effectiveHolding[resource];
      // 〇・赤〇・青〇・黄〇・人脈は「何個持っているか」の段の表で数える(eval-table.jsのresourceHoldingValue、2026-11-30)。BZは今まで通り。
      total += resource === 'BZ' ? effective * v(resource) : resourceHoldingValue(this.evalTable, round, resource, effective);
    }
    // 自分のエリアにたまっているVPの使用料(孤児院、2026-12-28)も、持っているVPと同じに数える (ゲーム終了時は自動で回収される)。
    total += ((player.resources.VP || 0) + (pendingHolding.VP || 0)) * v('VP');

    // アンタップの見込み (2026-11-30, per user「皇女や 軍団長のレベルを上げると 潜在的に アンタップされる（得がある）ことを
    // 理解させれないかな / 逆に アンタップさせれるカードがないと得がないことも」→「レベルアップくらい できると思う ... レベルアップ
    // させに行くプレイをしないとダメ」): LVアップするとアンタップできるカード(次の面のONCEがUNTAP_CHOICE(SELF,n)、皇女LV1・軍団長LV1
    // など)1枚ごとに、持っているタップのカードの得の大きい順にn枚分の合計 ×「アンタップ見込み」(評価値シートの行、最初は1.0)。
    // タップの得: もらう資源・VP・ダイスの評価値、カードを取るタップは白ダイス1個分、軽減(BZ)は人脈1個分、それ以外は0。
    // 起こす相手のタップのカードが無ければ0。
    // このラウンドでまだ使えるカードを取るタップ (2026-12-01, per user「交渉術 土木 研究は 獲得したラウンドに 使えるかどうかで 強さが
    // 全然違う」+「測量も」): タップしていない、TAPにBUILDがあるカード(交渉術・土木技術・研究・測量術など)1枚ごとに、そのタップの得 ×
    // min(1, このラウンドの残りダイス数 × 「未使用タップ見込み」(評価値シートの行、ダイス1個あたり、最初0.2))。ダイスがもう無ければ0。
    // 割合は「残りダイス数 × 未使用タップ見込み(ダイス1個あたり、最初0.2)」、1まで (2026-12-01, per user「残りダイス数×0.2 （MAX1）は」)。
    const diceLeftThisRound = player.dice.filter((d) => d.placedMapId === null && !d.passed).length;
    const unusedTapRate = Math.min(1, diceLeftThisRound * v('未使用タップ見込み'));
    // このラウンドでまだ置いていないダイス1個ごとの点(評価値シートの行「残りダイス」、最初は1R〜3R 20・4R 0) (2026-12-03, per user の
    // ナビのバグ報告「ダイス3個使って4VP取りに行くのが評価値高いの？」→「足して」): 評価値の「D」は持っているダイスの数の点で、置いても
    // 減らないので、1手だけの評価ではダイスを3個使う手(=このラウンドの手番を2回分失う)が損に見えなかった。色・白どちらも同じ
    // (同じエリアなら色でも白でも同じ点、の決まりを崩さない)。パスしたダイスは数えない。
    if (state.phase !== 'GAME_END') total += diceLeftThisRound * v('残りダイス');
    if (unusedTapRate > 0) {
      for (const id of player.ownedCardPhysicalIds) {
        const card = state.cards[id];
        // 取ったラウンドの中だけ (2026-12-01, per user「次のラウンドからは不要では」「獲得した ラウンドのみでどう」-- 次のラウンドは
        // 初めに全部起きるので、カード自体の評価値に入っている)。取ったラウンドが分からない古いデータは数えない。
        if (!card || card.tapped || card.acquiredRound !== state.round) continue;
        let row;
        try { row = getCardRow(this.index, card.currentFaceId); } catch (e) { continue; }
        const text = String((row && row.TAP) || '').trim();
        if (!/BUILD\(/.test(text)) continue;
        total += unusedTapRate * this.#tapValue(text, round);
      }
    }
    // 使わずに捨てるタップ (2026-12-01, per user「交渉術を取る → 交渉術で研究を取る → ターン終了 これだと 結局研究がこのラウンド
    // 使えてないよね」→ 案に「おねがい」): このラウンドのダイスを使い切った(=このラウンドにもう手番が無い)のに、タップしていない
    // カードを取るタップのカード(交渉術・研究・土木技術・測量術など)が「今タップすれば取れる・LVアップできる(費用を払える)」なら、
    // そのタップはこのラウンドで捨てることになるので「カード獲得タップ」(無い古い表は白ダイス)1回分を引く。払えないなら引かない。
    if (diceLeftThisRound === 0 && state.phase !== 'GAME_END') {
      const lostTap = this.evalTable[Math.max(1, Math.min(4, round))] && this.evalTable[Math.max(1, Math.min(4, round))]['カード獲得タップ'] !== undefined
        ? v('カード獲得タップ') : v('wD');
      if (lostTap > 0) {
        for (const id of player.ownedCardPhysicalIds) {
          const card = state.cards[id];
          if (!card || card.tapped) continue;
          if (this.#bareBuildTapUsableNow(state, player, id)) total -= lostTap;
        }
      }
    }
    const untapFactor = v('アンタップ見込み');
    if (untapFactor > 0) total += untapFactor * this.#untapPotential(state, player, round);

    // LVアップの見込み (2026-11-30, per user「街道をとると 皇女などのレベルアップが 極端に遅れる」→ 案 →「皇女を買うとき レベルアップの
    // 資源は持っていないから インセンティブ働かなくなるのでは」→ 2つに分ける案に「おねがい」): LV1のカード(A/B/Cの○○○A、LV2の面がある)
    // 1枚ごとに、LV2との差(評価値の差 + 増えるVP × VPの評価値、プラスの時だけ)×(「LVアップ見込み」+「LVアップ見込み資源」× 今の資源で
    // LVアップの費用を払える割合)。資源が無くても前半は付くので皇女などを買う理由になり、資源を使い切ると後半が減る。
    const lvupBase = v('LVアップ見込み');
    const lvupRes = v('LVアップ見込み資源');
    if (lvupBase > 0 || lvupRes > 0) total += this.#levelUpPotential(state, player, round, lvupBase, lvupRes);

    // A passed die (2026-08-03, see board.passDie) is scored separately from a genuinely-still-
    // placeable one -- found via a real game trace (AI chose PASS_DIE 13 times vs PLACE_DIE once in a
    // single round 1): the full 'D' weight (round-1 value, 40 originally/50 as of 2026-08-21) represents
    // the *option value* of a die that can still be placed for whatever an AREA grants, but a passed die
    // has already given that up for this round -- its only remaining guaranteed value is turn-flow.
    // endRound's "unused color die -> 3K" rule (v('K')*3), which is far below 'D''s weight. Leaving
    // passed dice at the full 'D' value made passing score *better* than almost any real placement
    // (since most single-AREA gains are worth less than 'D'), so the AI passed by default instead of
    // playing. White dice have no such guaranteed round-end conversion (only color dice do), so passed
    // wD keeps the normal 'wD' weight.
    // 色ダイスは置いた物も含めて「持っている数 × D」(2026-11-26, per user「本来の意味は 獲得すると この評価値増える」
    // 「色Dから使っても 白Dから使っても 最終的に使える数は同じ」「あえて色ダイスを置くときに減らすなら 3Kぶんかな」)。
    // 置いた色ダイスはラウンドの終わりに戻るので、置いた時に減るのは使わずに残した時の〇3の分だけ。今までは置くと
    // Dが丸ごと消えた(R1で-115、白ダイスは-7.5)ので、同じエリアなら白ダイスの手が約108点高く出て、色ダイスの手が
    // 先読みの候補に入らなかった。200試合: 2.510位(今まで通りの3席に対して、強さは同じ)。
    // パスした色ダイスはDに数えない(〇3だけ) (2026-11-26 Ver.1.1743): 1.1741でパスした物もDに数えたら、パスが「何も
    // 失わずに〇3」に見えて、ナビがR1からラウンドパスを勧めた。パスはメインアクションをあきらめるので、前の版と同じく大きな損。
    const totalColor = player.dice.filter((d) => d.kind === 'COLOR' && !d.passed).length;
    // 白ダイスも色ダイスと同じに (2026-11-26 Ver.1.1744, per user「基本方針は 色から使っても 白から使ってもいい」
    // 「最後に白ダイスが残ったとき 123Rは 3K以上の勝ちがあるならおく」「メインアクション１回で3Kは最低線」):
    //  - R1〜R3: 白ダイスは置いた物も含めて「数 × wD」、残した(置いていない/パスした)白ダイスには〇3を足す。残した白ダイスは
    //    次のラウンドにメインアクション1回分になるので、その最低線の〇3。置いた時に減るのは色ダイスと同じ〇3だけになり、
    //    同じエリアなら色でも白でも同じ点(どちらを使うかは同じ点の時の決まり=die-priority.jsで、最後は色ダイスから)。
    //    白ダイスだけ残った時は、〇3より得をする置き方がなければパス(持ち越し)の方が高く出る。
    //  - R4: 残った白ダイスは何にもならない(色ダイスは〇3になる)ので白ダイスには点を付けない。R4は白ダイスから使う。
    // 〇3の分は色と白をまとめて1回で掛ける(別々に掛けると小数の誤差で同じ点にならず、同じ点の時の決まりが効かない)。
    total += totalColor * v('D');
    const allWhite = player.dice.filter((d) => d.kind === 'WHITE').length;
    // 残したダイス(置いていない・パスした色ダイス + R1〜R3の白ダイス)の〇3は、上で手持ちの〇に足して数えている (2026-11-30)。
    if (round < 4) total += allWhite * v('wD');

    // 訓練場の支配 (A202A/A202B) -- color-dice-count-conditioned valuation (2026-08-26, per user spec:
    // "色ダイス3個（置いたのも含む）なら訓練場の支配を取りに行く+1000くらい 逆に色ダイス4個なら一切取り
    // に行かない"; the +1000 "go get it" bonus half was removed 2026-09-14, per user request, once the
    // -100 timing tax below turned out to be the more targeted fix for the actual problem it caused --
    // see that constant's own doc): the -1000 "don't bother" penalty stays, since this card's main value
    // is lifting CON005A(怠惰)'s "色ダイス上限3個" -- see board.js's TRAINING_GROUND_COLOR_DIE_CAP doc --
    // which is already worthless (no cap left to lift) once past 3, independent of any timing concern.
    // Total color dice (in hand AND currently placed) matches board.js's own established "TOTAL color
    // dice" counting convention, not just unplaced ones.
    //
    // 2026-09-17 fix (per user bug report watching AI LV5): this used to re-check the player's CURRENT
    // total color-dice count on every single evaluation, not just the acquisition decision -- so once a
    // player who acquired this while under the threshold actually went and placed on 訓練場 to raise
    // their own dice count past it (literally the card's entire purpose), that resulting state now also
    // read as "past the threshold" and got the exact same -1000, making the card's own intended payoff
    // look like a mistake the AI's search would then avoid. Now uses player.trainingGroundDominationOk
    // (see PlayerState's own doc) instead -- a watermark set ONCE, at the real moment of acquisition
    // (board.resolveBuildNew), never re-derived from a later dice count.
    const TRAINING_GROUND_DOMINATION_PENALTY = 1000;
    // Timing tax (2026-09-14, per user report: watching a replay, the AI grabbed 訓練場の支配 in round 2
    // with its very last die of the round, unable to place on the newly-unlocked AREA007 slot at all that
    // round -- the real payoff beyond CON005A/怠惰's cap-lift, which is a genuine one-time permanent effect
    // and stays worth getting even at the buzzer, per the user's own confirmation). Scoped to A202 only,
    // per user request -- other 支配 cards (城下町/ギルド/小麦畑/農園) have the exact same "ONCE flips a
    // MAP's AREA, real value needs a later die placed there" shape, but this deliberately doesn't touch
    // them yet.
    const TRAINING_GROUND_UNUSABLE_THIS_ROUND_PENALTY = 100;
    const totalColorDiceCount = player.dice.filter((d) => d.kind === 'COLOR').length;
    const hasNoDiceLeftThisRound = player.dice.every((d) => d.placedMapId !== null || d.passed);

    // 重複ペナルティ(SAME_ROLE_GROUP_A/B: 小麦畑農園歓楽街 -50 / 城下町大聖堂ギルド -30)は外した (2026-12-02, per user
    // 「ALL*ALLができて不要になっています はずして」): 評価値ALLができる前の手作りの決まり。データでは小麦畑+農園の補正後の相性は
    // -0.02位でほぼ0、城下町・大聖堂・ギルドの組も-0.02〜-0.05位で、組み合わせの良し悪しは評価値ALLが自動で持っている。
    // 評価値シートの行は残っているが、もう読まない。

    // Unclaimed-fee-opportunity bonus (see FEE_OPPORTUNITY_GROUP_A/B's own doc above) -- per owned member,
    // not once per group: with a 3-member group, owning one while the OTHER two are still both unclaimed
    // is exactly as good regardless of the group's total size, so this doesn't scale down just because the
    // group happens to have more members.
    // 未支配ボーナス(小麦畑農園・城下町大聖堂ギルド)はALL*ALL(評価値ALL)ができて役目を終えたので外した (2026-12-06, per user「これらのもの消してください」「ALL*ALLを作った時点で役目を終えています」)。

    // Already-banked usage fee on an owned map (2026-10-11, per user question: "AIは例えば訓練場に使用料
    // が2Kたまっていて訓練場の支配がまだ誰も持っていないとき それを認識できますか" -> confirmed no, then
    // "2Kたまっていれば、その支配を獲得すれば即座に2K余分に手に入ることを認識できるようにして"). Whoever
    // owns a map (feeOwnerId===playerId) can freely COLLECT_FEE it any time, no cap at all (see
    // executor.collectUsageFee's own doc: "使用料回収は未回収の使用料がある限り何回でも使える"), so a
    // balance already sitting there is worth exactly as much as that much K already in hand -- same v('K')
    // weight, not a separate constant. Scored here (not just left to move-generator's own COLLECT_FEE move)
    // specifically so an UPGRADE/BUILD move that CLAIMS a map someone (typically 異端者/JOB006B, see
    // board.chargeHereticFee's own doc) had already banked K into scores higher than claiming an otherwise-
    // identical map with nothing banked, even in a single-ply evaluation with no lookahead needed:
    // runSetCurrentArea sets feeOwnerId to the acting player synchronously and never touches
    // accumulatedFee, so the very state this function scores right after that move already reflects it.
    // (2026-11-30から、たまっている使用料は上の資源の所で手持ちに足して数える。)

    // conBuildAware (2026-08-28, "AI LV4" only -- see this class's own constructor doc and
    // con-build-synergy.js's doc for the motivating bug report): the player's own chosen CON face's
    // NAME (e.g. "憤怒"), looked up once here rather than per owned card below. null whenever the
    // policy is off, or CON hasn't been chosen yet (conPhysicalId/conFace still unset, e.g. mid-onboarding).
    // (2026-10-30: the CON face is now looked up as its 評価値ALL unit id, e.g. "CON005B", not its NAME.)
    const conBuildFaceUnit = this.evalAllTable && player.conPhysicalId && player.conFace ? `${player.conPhysicalId}${player.conFace}` : null;
    if (conBuildFaceUnit) {
      // "色ダイス" row (2026-08-28, per user clarification: "色ダイスは追加色ダイスのことです" -- 訓練場
      // (AREA007)'s own ADD(D)/CHANGE(...,D) actions raising a player's color-die count past the normal
      // 5-die baseline, not their total color-die count outright; confirmed no per-die acquisition
      // tracking is needed -- "何で得た分か追跡不要です" -- so any color die beyond 5, from any source,
      // counts the same): a per-extra-color-die bonus/penalty specific to this CON face.
      // (2026-11-24: 追加がk個なら「Dk」を1つの項目として、性格だけでなくカード・ジョブとの組み合わせも下の
      // heldPairSumWithLevels で足す -- eval-all.js の heldUnits 参照。ここでは何もしない。)
    }

    // 道化師など、ダイスが全部☆の時は、目を変えるタップのカード(幾何学・基礎学問・高等学問など)の評価値は0 (2026-11-30, per user の
    // バグ報告「道化師に幾何学やダイス目変換ほぼ意味ない」)。カードのVPは今まで通り数える。
    const allDiceWildcard = executor.getPassiveRules(state, this.index, playerId, 'WILDCARD_DICE').length > 0;
    for (const physicalId of player.ownedCardPhysicalIds) {
      const cardState = state.cards[physicalId];
      if (!cardState) continue;
      let row;
      try { row = getCardRow(this.index, cardState.currentFaceId); } catch (e) { continue; }
      // 2Rの訓練場の支配LV2は、このラウンドのダイスがもう残っていない(LV2の訓練場をこのラウンドに使えない)時は、LV1と同じ値で数える
      // (2026-12-03, per user「LV1 100 LV2 300 ただし LV2にしてダイスが１個でも残っていれば」→ 2Rだけ・残っていなければLV1と同じ100)。
      const faceForValue = cardState.currentFaceId === 'A202B' && round === 2 && hasNoDiceLeftThisRound ? 'A202A' : cardState.currentFaceId;
      if (!(allDiceWildcard && isDieChangeCardRow(row))) total += v(faceForValue);
      // RESOURCE cards (physicalId starting with 'R') excluded here (2026-09-23, see setup.
      // receiveInitialResources' own doc): their printed VP is now granted live into resources.VP
      // (already reflected via player.resources.VP elsewhere in this function), not counted as printed-
      // card VP -- counting it here too would double it.
      if (typeof row.VP === 'number' && !physicalId.startsWith('R')) total += row.VP * v('VP');
      if (cardState.currentFaceId === 'A202A' || cardState.currentFaceId === 'A202B') {
        if (player.trainingGroundDominationOk === false) total -= TRAINING_GROUND_DOMINATION_PENALTY;
        if (hasNoDiceLeftThisRound) total -= TRAINING_GROUND_UNUSABLE_THIS_ROUND_PENALTY;
      }
    }

    // 評価値ALL (2026-10-30, replaces the old per-card 評価値_CON lookup that used to sit in the loop just
    // above): every pair among the units this player holds -- card x card, card x JOB, card x CON face,
    // JOB x CON face. A/B/C cards count by physical card, so an LV2 upgrade keeps its LV1 pairings (e.g.
    // 憤怒 owning either tier of 基礎学問 gets the same fixed penalty either way).
    if (this.evalAllTable) total += evalAll.heldPairSumWithLevels(this.evalAllTable, state, this.index, player);

    // R1〜R3は強欲(CON001A、資源7個未満でマイナス)のマイナスを数えない、R4だけ数える (2026-11-25, per user「1Rで 強欲の
    // マイナス 計算しないように」→「R2 R3 も数えなくていい R4だけ」-- 途中は資源が少ないのが普通で、強欲のマイナスを
    // 怖がって資源を払う手(LVアップなど)を避けていた)。
    total += executor.collectVpModifiers(state, this.index, playerId, round < 4 ? BEFORE_R4_IGNORED_VP_PENALTY_FACES : null) * v('VP');
    // 2026-09-01, M401/晩餐会's own "ゲーム終了時持っている2Kにつき1VP(MAX10VP)" -- see
    // executor.collectFinalOnlyVpModifiers's own doc for why this is a separate call from
    // collectVpModifiers just above: it's 0 for every state until state.phase is actually 'GAME_END',
    // so it never rewards hoarding toward this bonus mid-game, but a round-4 rollout's own lookahead
    // (see this class's own doc) still correctly credits it once it actually reaches the true end.
    total += executor.collectFinalOnlyVpModifiers(state, this.index, playerId) * v('VP');
    // R4(最後のラウンド)の途中では、晩餐会・宝物庫などのゲーム終了時のVPを「今の持ち資源でゲームが終わったら」として
    // 数える (2026-11-23, per user のバグ報告「晩餐会や宝物庫の評価をきちんとできるように」「城壁を取らずに図書館に行く
    // 意味がわからない」+「晩餐会と農園LV2を持っている ラウンド4の一番最後の手を農園LV2EXにとっておけば それが点数になる」)
    // -- それまでは本当にゲームが終わる瞬間まで0で、R4の途中でKを全部Bに替える(晩餐会の9VPを捨てる)手が平気で選ばれた。
    // R4の持ち資源はほぼそのまま終了時の資源になる。R3までは今までどおり数えない(ためこみすぎてカードを取らなくなるため)。
    if (state.phase !== 'GAME_END' && state.round >= 4) total += executor.collectFinalOnlyVpModifiers(state, this.index, playerId, true) * v('VP');
    // 強欲(CON001A)を持っている時(と、権力者が晩餐会も持っている時、2026-12-09)は、R1〜R3でも宝物庫(M401)を最大のVPとして数える (2026-11-25, per user のバグ報告
    // 「強欲を持っているので宝物庫を取りたい」→「強欲は 宝物庫なしでも 最後に 資源7個ためるので 宝物庫は 強欲にとって 7VPだと
    // 思っています」)。R4は上のとおり実際の資源で数える(R4は強欲のマイナスも数えるので7個残す)。
    if (round < 4 && state.phase !== 'GAME_END') total += this.#greedTreasuryVp(state, player) * v('VP');
    // R3は晩餐会(M403)も「今の〇の数でゲームが終わったら何VPか」で数える(下の「晩餐会食料生産相性」の加点はR3ではしない) (2026-11-25, per user のナビのバグ報告「ここで晩餐会はなぜ 食料もそんなにないし」→「相性の加点大きすぎかな」→ 案A「R3も今の〇の数で終わったら何VPかで数え、相性の加点はやめる」に「これで」)。
    // 晩餐会のVPだけ = 全部 - 晩餐会を除いた分(宝物庫などほかのカードはR3では今までどおり数えない)。
    // 〇の数には、このラウンドに残したダイス1個につき〇3を足す(上の資源の段の表と同じ数え方) (2026-12-04, per user のナビの
    // バグ報告「晩餐会とってから小麦畑より 小麦畑行ってから晩餐会の方が明らかに得」→ 案に「おねがい」): 今の〇だけで数えると、
    // 〇が足りない分を赤やZで払って晩餐会を先に取り、後から小麦畑で〇を足す手が、〇2個分(2VP)高く出ていた。残りのダイスで〇は
    // まだ入るので、上限10に届くなら今の〇が少し多くても晩餐会のVPは変わらない。
    if (round === 3 && state.phase !== 'GAME_END') {
      const savedK = player.resources.K || 0;
      player.resources.K = savedK + keptDice * 3;
      try {
        const allFinal = executor.collectFinalOnlyVpModifiers(state, this.index, playerId, true);
        const withoutBanquet = executor.collectFinalOnlyVpModifiers(state, this.index, playerId, true, BANQUET_FACE_IDS);
        total += (allFinal - withoutBanquet) * v('VP');
      } finally {
        player.resources.K = savedK;
      }
    }

    // Turn-end lockout risk (2026-08-10, per user report: a greedy AI holding CON005B
    // (TURNEND=RESOURCE_TOTAL_LIMIT((A,B,C),7)) would convert a big pile of K into A/B/C -- A/B/C's
    // higher per-unit eval-table weight than K (5 vs 3, constant across rounds) makes this look like a
    // straightforward gain -- with no notion that free actions can only claw back 1 unit of A/B/C EACH,
    // once per round (game-state's per-freeActionId once-per-round tap), so overshooting the limit by
    // more than a couple of units effectively strands the player unable to end their turn for the rest
    // of the round: real repeated AI-battle behavior was "convert a huge pile, get stuck, keep
    // re-evaluating the same trap every subsequent move". Reuses the exact same executor.canEndTurn(...)
    // check MoveGenerator already calls to decide whether free actions need offering at all, so this
    // stays in sync with whatever TURNEND rules actually block ending a turn (any RESOURCE_TOTAL_LIMIT
    // card, not hardcoded to CON005B, plus the same unpaid-USAGE_FEE case) rather than re-deriving that
    // logic here. LOCKOUT_PENALTY is a deliberately large flat constant, not scaled to how far over the
    // limit -- a resulting state that currently can't end its turn is simply worth much less than one
    // that can, hard enough to always dominate the marginal per-unit resource-weight gain that led into
    // it. Start big and tune down via AI battle results if this turns out overcautious, same workflow as
    // eval-table's own weight tuning (e.g. BZ's 5->4).
    const LOCKOUT_PENALTY = 1000;
    if (!executor.canEndTurn(state, this.index, playerId).ok) total -= LOCKOUT_PENALTY;

    // QST awareness (2026-08-10, opt-in via policy.qstAware -- "AI LV3" only, per user request "AI LV3
    // はQSTカードに対応してVPを稼ぐようにしたい"): for each currently-revealed QST card, if this player
    // is CURRENTLY ranked to earn a reward (rank 1-3, competition ranking -- see
    // qst.rankPlayersForQuest), credit the VP that reward would grant if the game ended right now.
    // rankPlayersForQuest is a pure/read-only function safe to call on any state (the exact same one
    // main.js's QST card UI uses for its own live standings preview), so this needs no new persistent
    // tracking and naturally reflects whichever move actually improved (or didn't) this player's
    // standing on the resulting state being scored -- no separate "is this move good for my QST rank"
    // logic anywhere else, the normal 1-ply-score-the-resulting-state pattern already covers it. A tie
    // for a reward rank credits every tied player in full (matches resolveEndGameRewards' own real
    // behavior, not a split). Deliberately a plain current-snapshot estimate, no discount for how many
    // rounds remain or how likely the ranking is to hold -- same risk-tolerance as the existing
    // monument-sniping-risk heuristic just below, not a probabilistic forecast.
    if (this.policy.qstAware && state.quests && !qst.forfeitsQuestRewards(state, playerId)) { // 裏切 gets no quest VP (2026-11-02)
      for (const questFaceId of Object.keys(state.quests)) {
        const entry = qst.rankPlayersForQuest(state, this.index, questFaceId).find((e) => e.playerId === playerId);
        if (!entry || entry.rank > qst.REWARD_FIELDS.length) continue;
        const row = getQstRow(this.index, questFaceId);
        total += estimateRewardVp(row[qst.REWARD_FIELDS[entry.rank - 1]]) * v('VP');
      }
    }

    // Monument-sniping risk (2026-08-04, per user feedback -- see monumentAtRiskFromOpponents' own
    // doc): for each monument still sitting in the M shop, if it's "at risk" (some opponent already has
    // what it takes to grab it right now), subtract the value it *would* have contributed if owned
    // (same eval-table-value + VP*VP-weight formula as an owned card, just as a penalty instead of a
    // credit). This discourages the AI's lookahead from banking toward, or passively leaving unclaimed,
    // a monument someone else could take first -- and rewards a path where THIS player claims it
    // instead, since claiming it removes it from the shop and the penalty stops applying.
    if (state.shops && state.shops.M) {
      for (const faceId of Object.values(state.shops.M.slots)) {
        if (!faceId) continue;
        if (monumentAtRiskFromOpponents(state, this.index, playerId, faceId)) {
          const row = getCardRow(this.index, faceId);
          const vp = typeof row.VP === 'number' ? row.VP : 0;
          total -= v(faceId) + vp * v('VP');
        }
      }
    }

    // Exclusive monument-securing bonus (2026-09-06, per user report: "本来モニュメントを獲得しに行かな
    // ければいけないラウンドで拡大再生産用のカードを獲得しに行っている" -- the sniping-risk penalty just
    // above only creates urgency when some OPPONENT could also grab a monument right now; when nobody
    // else can, there's no time pressure at all, so a shallow-lookahead AI has no reason to actually go
    // get it instead of continuing to build economy engines -- even though building it would obviously
    // score more, eventually. Round 3+ only (per user spec: "3-4R" -- round 1-2 monuments are essentially
    // never actually reachable yet, so this would just be dead weight before then). Credits a new,
    // GA-tunable eval-table value (id 'モニュメント確保ボーナス', seeded at 0 in every round -- see
    // src/ai/ga.js's mutateGenomePercent zero-escape step for how training discovers a nonzero value from
    // here) for EVERY M-shop monument this player could already build right now
    // (monumentSecurableByPlayer) that no opponent could also grab (!monumentAtRiskFromOpponents) --
    // summed across every such monument, not just the best one, since a state with several
    // simultaneously-grabbable exclusive monuments really is that much more valuable than one with just
    // one.
    // モニュメント確保ボーナスはALL*ALL(評価値ALL)ができて役目を終えたので外した (2026-12-06, per user「これらのもの消してください」「ALL*ALLを作った時点で役目を終えています」)。

    // Owned-card synergy bonuses (2026-09-07, per user report: "このゲームはすでに獲得されているカードとの
    // 相性で獲得点数の最大効率も変わります" -- e.g. 聖女/王女(ONCE=UNTAP_CHOICE(SELF,3), fired once per
    // acquisition/LVUP) are only as good as the「ラウンドタップ」cards already on hand to untap-and-reuse
    // (user's own term, confirmed 2026-09-07: "タップするカードで毎ターン使えないカードをラウンドタップと
    // 呼びます" -- every 導き/兆し(B001-B006,B202) and C-card(C001-C006,C201) qualifies, since none of
    // their own TAP abilities self-untap), and 晩餐会(M401, final-VP-per-K) is only worth chasing with a
    // K-stockpiling economy already in place. Two new GA-tunable eval-table values (seeded at 0 in every
    // round, same "zero-escape" discovery mechanism as モニュメント確保ボーナス above -- see
    // src/ai/ga.js's mutateGenomePercent), unconditional like that row (harmless no-op until training
    // discovers a nonzero value). Deliberately named/enumerated combos (per user decision, confirmed
    // 2026-09-07: "決め打ち列挙" over a generic owned-card-tag system), matching monument-incentive.js's
    // own established convention for this kind of thing.
    {
      // Only a CURRENTLY TAPPED ラウンドタップ card benefits from being untapped (an untapped one can
      // already be used normally) -- per user's own worked example: "聖女はできれば獲得する前にラウンド
      // タップが1枚、LVアップする前にLV2のラウンドタップが2枚はあったほうがいい(最後の1枚のアンタップは
      // 聖女自身なので)、王女も獲得する時にラウンドタップが3枚ある状態で獲得できると強い" -- describes the
      // value of having several ラウンドタップ cards already TAPPED (used up) at the moment 聖女/王女 is
      // acquired/upgraded, not merely owned.
      let ownsFairyOrPrincess = false;
      let tappedUntapSynergyCount = 0;
      for (const pid of player.ownedCardPhysicalIds) {
        const inst = state.cards[pid];
        if (!inst) continue;
        const faceId = inst.currentFaceId;
        if (faceId === 'C202A' || faceId === 'C202B' || faceId === 'C301A' || faceId === 'C301B') {
          ownsFairyOrPrincess = true;
        } else if (inst.tapped && UNTAP_SYNERGY_FACE_IDS.has(faceId) && !DIE_CHANGE_FACE_IDS.has(faceId)) {
          tappedUntapSynergyCount++;
        }
      }
      // 目を変えるカードを使った(タップ済み)なら1枚につき-0.1 (2026-12-03, per user のナビのバグ報告「ここでもダイス目変換を
      // すすめてくる」→「点数高いならそれでいい ダイス目変換使うと0.1減るようにするのはどう」)。点がほぼ同じ時は使わない手を選ぶ。
      for (const pid of player.ownedCardPhysicalIds) {
        const inst = state.cards[pid];
        if (inst && inst.tapped && DIE_CHANGE_FACE_IDS.has(inst.currentFaceId)) total -= DIE_CHANGE_USE_PENALTY;
      }
      // 聖女王女ラウンドタップ相性はALL*ALL(評価値ALL)ができて役目を終えたので外した (2026-12-06, per user「これらのもの消してください」「ALL*ALLを作った時点で役目を終えています」)。
      // 農園/小麦畑/農場主(A004/A005/C201, either tier) x 晩餐会(物理id M401->M403、2026-10-13の宝物庫追加
      // に伴うモニュメント再編で移動, COST=9K, final VP_MODIFIER per K held): a K-stockpiling economy
      // already in place makes 晩餐会 both easier to afford and more valuable once owned -- credited once
      // while 晩餐会 is still unclaimed by anyone (same isMonumentUnclaimed convention
      // monument-incentive.js's own FARM_ROW_NAME check uses).
      const ownsFarmSynergy = player.ownedCardPhysicalIds.some((pid) => {
        const inst = state.cards[pid];
        return inst && FARM_SYNERGY_FACE_IDS.has(inst.currentFaceId);
      });
      // 2026-11-23から: 晩餐会を「自分が持っている」時に入れる(前は「まだ誰も持っていない」間で、自分が晩餐会を買うと
      // この点が消えるので、むしろ買わない方向に働いていた -- per user「人間の考え方なら 農園LV2を持っている 食料が余る
      // 晩餐会を買う」)。点の大きさは評価値シートの行(最初はR1〜R3で50、R4で0 -- R4は晩餐会のVPそのものを数えるため)
      // で、進化AIが動かす(per user「入れた点は動くようにして」)。
      const banquetHallInst = state.cards['M403'];
      const ownsBanquetHall = !!banquetHallInst && banquetHallInst.ownerId === playerId;
      // R3はしない(上で晩餐会のVPを今の〇の数で数える) (2026-11-25, per user のナビのバグ報告「ここで晩餐会はなぜ 食料もそんなにないし」→「相性の加点大きすぎかな」→ 案A「R3も今の〇の数で終わったら何VPかで数え、相性の加点はやめる」に「これで」)。
      // 晩餐会食料生産相性はALL*ALL(評価値ALL)ができて役目を終えたので外した (2026-12-06, per user「これらのもの消してください」「ALL*ALLを作った時点で役目を終えています」)。
      // 元老院の支配(A301, either tier) x SENATE_SYNERGY_FACE_IDS (see that const's own doc): credited
      // once per qualifying card actually owned -- unlike the 聖女/王女 bonus above, ownership alone is
      // enough here (no tapped-state gating; 双星's dice grant/実業家's per-BUILD K/育成者's per-die-gain
      // resources/導き・宮廷人's die-value boosts are all standing benefits, not one-time untap fodder).
      const ownsSenate = player.ownedCardPhysicalIds.some((pid) => {
        const inst = state.cards[pid];
        return inst && (inst.currentFaceId === 'A301A' || inst.currentFaceId === 'A301B');
      });
      // 元老院支配拡張相性はALL*ALL(評価値ALL)ができて役目を終えたので外した (2026-12-06, per user「これらのもの消してください」「ALL*ALLを作った時点で役目を終えています」)。
    }

    // Monument-acquisition incentive (2026-08-29, opt-in via policy.monumentIncentiveAware -- "AI LV4"
    // only, see monument-incentive.js's own doc): credits a handful of concrete "close to affording a
    // heavy multi-color-COST monument" patterns per the game.xlsx 評価値_戦略 sheet, so the AI's shallow
    // lookahead has a reason to hold resources back for one instead of always spending on whatever's
    // cheap and immediate.
    if (this.policy.monumentIncentiveAware) {
      total += monumentIncentive.monumentIncentiveScore(state, this.index, playerId, this.monumentIncentiveTable);
    }

    // SHOP201-203 next-round availability credit (2026-08-27, per user report: "新しく2R 3R 4Rから獲得
    // できるカードができた AIはラウンド終了までよむため ラウンド終了時で資源を使い切ってしまうため 新し
    // いカードを獲得することができない" -- since the AI's own lookahead never sees past the current
    // round, it has no reason to hold resources back for a card that only becomes purchasable next round
    // (see board.specialShopMinRound's own doc on the round-gating -- such a card can already be sitting
    // visibly in a SPECIAL shop slot well before its own round arrives), so it always prefers spending
    // everything on whatever's reachable THIS round instead. Confirmed simplification with the user:
    // no need to actually verify the build would succeed next round (BZ discounts, exact affordability
    // enumeration, real dice/turn-order timing, etc.) -- a plain COST-vs-currently-held-resources check
    // is enough, credited the same value an OWNED card would get NEXT round (v(faceId)+VP*v('VP')
    // evaluated at round+1, not the current round -- these cards' own 評価値 entries are deliberately
    // blank/0 before their own round arrives, per eval-table.js's own doc, so reading them at the
    // current round would always credit 0), so holding onto those resources scores at least as well as
    // spending them on a lesser immediate option. Only the single best such candidate is credited, not
    // summed across every affordable slot at once -- the same resources can't buy more than one.
    // そのラウンドのダイスを使い切った時だけ足す (2026-11-26 Ver.1.1745, per user「ダイスが少なくなってきてから足されるという
    // 認識でした」→「ダイスを使い切った時だけ 本来はこれだと思います」)。今までR1の1手目から資源さえあれば足していたので、
    // 資源を取る手に約80〜94点が上乗せされ、訓練場やカードを取る手が軽く見られていた。この点の目的は「ラウンドの終わりに
    // 資源を使い切ってR2のカードが取れない」を防ぐことなので、ラウンドの終わり(置けるダイスが無い)だけで十分。
    const noDiceLeftThisRound = !player.dice.some((d) => d.placedMapId === null && !d.passed);
    if (noDiceLeftThisRound && state.shops && state.shops.SPECIAL) {
      let bestNextRoundCredit = 0;
      for (const faceId of Object.values(state.shops.SPECIAL.slots)) {
        if (!faceId) continue;
        if (board.specialShopMinRound(faceId) !== round + 1) continue;
        const row = getCardRow(this.index, faceId);
        const costItems = lowerCostList(row.COST);
        // 払えるかは実際の支払いと同じ代わり払い(人脈ZでA/B/Cなど、executor.resolvePayment)で見る (2026-12-02, per user のナビの
        // バグ報告「訓練場 小麦畑 料理人なら…4C 7Z」-- 本物のAだけで見ていたので、Z7 C4 では皇女LV1(1A,3C)が払えないことになり、
        // A1個で約80点の差がついて、ローマ市街でAを作る道が小麦畑+料理人の道より高く出ていた)。
        let affordable = false;
        try { affordable = executor.resolvePayment(state, this.index, playerId, costItems).ok; } catch (e) { affordable = false; }
        if (!affordable) continue;
        const vp = typeof row.VP === 'number' ? row.VP : 0;
        // 払う資源の値打ちを引く (2026-11-26, per user「根本的にカードやダイスをとる＜資源をとる なのが問題」→「何パターンか
        // 試して」→「このまま「差し引き」を入れる」)。満額だと、資源を持っているだけでカード1枚分の点が付き、今のラウンドの
        // カードを取る手が軽く見られていた。200試合: 満額3席に対して2.425位(消す2.485位、使い切った時だけ2.545位)。
        const nextRoundValue = evalValue(this.evalTable, round + 1, faceId) + vp * evalValue(this.evalTable, round + 1, 'VP')
          - costItems.reduce((sum, item) => sum + item.count * v(item.resource), 0);
        bestNextRoundCredit = Math.max(bestNextRoundCredit, nextRoundValue);
      }
      // 半分だけ足す (2026-12-05, per user「50%にする？」→「1」(プログラムで一律)→「いれて」。哲学者をタップせずにラウンド
      // パスする手が、次のラウンドの測量術の分で高く出ていたバグ報告 e8d0a7a9 から)。800試合: 満額3席に対して2.454位、VP+0.49。
      total += bestNextRoundCredit * 0.5;
    }

    // 料理人+小麦畑か農園の支配がそろった時から (per user「料理人+エリアが成立した時にかわる」)。
    if (cookStrategyOn(this.policy) && player.jobCardId === COOK_JOB_ID
      && player.ownedCardPhysicalIds.some((id) => state.cards[id] && /^A00[45]/.test(state.cards[id].currentFaceId))) {
      total += cookStrategyBonus(state, player, round);
    }

    return total;
  }
}

/** 目を変えるタップのカード(TAPにSET_DIE_VALUE・CHANGE_DIE_VALUE・SET_WILDCARDがある、幾何学・基礎学問・高等学問など)。 */
function isDieChangeCardRow(row) {
  return /SET_DIE_VALUE|CHANGE_DIE_VALUE|SET_WILDCARD/.test(String((row && row.TAP) || ''));
}

module.exports = { Evaluator };

})();
