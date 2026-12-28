(function () {
/**
 * Turn-flow controller: orchestrates ROUND_START -> (round-1 onboarding
 * interleaved with normal turns) -> TURNEND -> ROUND_END across all 4
 * rounds, on top of setup.js/board.js/executor.js. This is the "who acts
 * next, and what phase are we in" layer; it does not itself decide what a
 * player should do (that's a future AI, or a human via UI).
 *
 * Round-1 onboarding sequencing (confirmed, [[project-dice-wp-flow-spec]]
 * steps 9-12): P1 onboards then takes turn 1, then P2 onboards then takes
 * turn 1, ... through P4, and only after that does normal round-robin
 * (everyone's turn 2+) begin. getNextTurn() surfaces this by returning
 * ONBOARDING_NEEDED for a player whose jobCardId is still null while
 * round === 1.
 *
 * Round-2+ turn order (confirmed 2026-07-29, "城への再配置"): recomputed
 * from the castle (MAP008)'s dice at endRound() via
 * computeNextRoundTurnOrder() -- see that function for the algorithm.
 *
 * Dice rolling: a newly-granted die (COLOR or WHITE) is rolled once
 * immediately at grant time (see executor.js's grantOneDie). Any die still
 * unplaced in a player's hand at round end -- COLOR or WHITE alike -- is
 * bulk-rerolled there (confirmed 2026-08-12: white dice were previously
 * exempt from this and carried their value forward unchanged, but the
 * intended rule, per the INST rulebook sheet, is that an unplaced white die
 * gets rolled again too) -- EXCEPT round 4 (no round 5 to prepare dice for).
 * See rerollDiceForNextRound()/endRound() below. A WHITE die that was
 * actually *placed* this round is discarded outright at round end (see
 * endRound()'s own doc) rather than being rerolled, same as before.
 */

'use strict';

const { rollDie } = require('./rng');
const { getAreaRow, getCardRow } = require('./data-loader');
const { writableCard } = require('./game-state');
const { parse } = require('./dsl-parser');
const { lowerProgram } = require('./command-builder');
const { getSlotRequirements, restockShop, CASTLE_MAP_ID, revealExtraMonumentsIfAnyShopEmptied, forceRevealExtraMonumentsAtRound4, discardRound2SpecialCardsAtRound3, planFeeConversion } = require('./board');
const { recordCheckpoint } = require('./undo');
const setup = require('./setup');
// Named executorApi, not executor, just to disambiguate from board.js's own `const executor` at a
// glance when reading these files side by side (see qst.js's matching import). Purely a local
// binding name; module.exports is unaffected. (Each src/*.js file's top-level scope is isolated in
// the browser build via its own IIFE wrapper -- see index.html's comment -- so this no longer
// affects correctness, only readability.)
const executorApi = require('./executor');
const qst = require('./qst');

// ---------------------------------------------------------------------------
// Round lifecycle
// ---------------------------------------------------------------------------

/** Re-rolls every COLOR die a player currently owns, plus every WHITE die still in hand (i.e. not
 * discarded as "placed" by endRound()'s filter above this call), in place. Records the pre-roll undo
 * checkpoint. */
function rerollDiceForNextRound(state) {
  recordCheckpoint(state);
  for (const player of state.players) {
    for (const die of player.dice) if (die.kind === 'COLOR' || die.kind === 'WHITE') die.value = rollDie(state.rng);
    // ☆にして置かなかったダイス(手番をまたいで☆のまま、executor.applyTurnEnd参照)も、振り直したら普通のダイスに戻る (2026-12-22)。
    for (const die of player.dice) die.isWildcardThisTurn = false;
    setup.applyCowardRoundStartDice(state, player.id); // 臆病: 振り直したら全部-1 (2026-12-23)
  }
}

/**
 * Advances state.round and prepares that round's board. Does NOT roll dice -- both unplaced COLOR and
 * unplaced WHITE dice are bulk-rerolled at the *end* of the previous round instead (see endRound()/
 * rerollDiceForNextRound()). Does not touch turnOrder or currentPlayerIndex -- call this once, then
 * drive play via getNextTurn()/endTurn()/endRound(). (2026-08-24: no longer reveals SHOP201-203 at round
 * 2 -- setup.prepareShops now fills it from the very start, see its own doc; only *purchasing* from it
 * stays round-gated, per board.specialShopMinRound, checked at build-candidate time instead.)
 *
 * Round 3 (2026-11-05, per user request「強化カード 2R ショップにある時 3Rになったら 捨て札に」) -- 2Rの強化カード
 * (ショップと山札の両方)を捨て札にして3Rの強化カードで補充する、board.discardRound2SpecialCardsAtRound3参照。
 * (2026-08-29 の「2R/3Rで強制的に消さない」はこれで変わった。) See board.revealExtraMonumentsIfAnyShopEmptied
 * for how M401-404 ordinarily surface (one per endTurn, only once some shop empties on its own).
 *
 * Round 4 is the one exception (2026-10-14, per user request: "4Rのはじめにショップの強化カードは捨て札に
 * される" -> confirmed effect: "強化モニュメントがSHOP201 202 203にならぶ") -- board.
 * forceRevealExtraMonumentsAtRound4 empties SHOP201-203 entirely and immediately fills its 3 slots with
 * whatever's left of state.extraMonumentPool, all at once, rather than waiting for the ordinary one-per-
 * endTurn dribble -- see that function's own doc for why (guaranteeing a full round's worth of dice to
 * try for them, instead of depending on when/whether a shop happens to empty).
 */
function startRound(state) {
  state.round += 1;
  state.phase = 'ROUND';
  if (state.round === 3) discardRound2SpecialCardsAtRound3(state); // 2Rの強化カードを捨て札に (2026-11-05)
  if (state.round === 4) forceRevealExtraMonumentsAtRound4(state);
  return state.round;
}

/** True once every player has placed or passed every die they currently hold (2026-08-03: a passed
 * die -- see board.passDie -- counts as resolved here the same way a placed one does, so a die with no
 * legal slot, or one the player simply doesn't want to use, can't deadlock the round). */
function isRoundOver(state) {
  return state.players.every((p) => p.dice.every((d) => d.placedMapId !== null || d.passed));
}

/**
 * What should happen next: an onboarding step (round 1 only, before that
 * player's first turn), a normal turn, or ROUND_OVER. Pure -- does not
 * mutate state. Scans from state.currentPlayerIndex forward (cyclically),
 * skipping players with no unplaced-and-unpassed dice left this round.
 */
function getNextTurn(state) {
  if (isRoundOver(state)) return { type: 'ROUND_OVER' };
  const n = state.turnOrder.length;
  for (let i = 0; i < n; i++) {
    const idx = (state.currentPlayerIndex + i) % n;
    const playerId = state.turnOrder[idx];
    const player = state.players.find((p) => p.id === playerId);
    if (!player.dice.some((d) => d.placedMapId === null && !d.passed)) continue;
    // skipOnboarding: ストーリー第2章のあなた(ジョブも性格も持たないまま遊ぶ、story.js story2BuildState)。
    if (state.round === 1 && player.jobCardId === null && !player.skipOnboarding) {
      return { type: 'ONBOARDING_NEEDED', playerId, playerIndex: idx };
    }
    return { type: 'TURN', playerId, playerIndex: idx };
  }
  return { type: 'ROUND_OVER' };
}

/**
 * Resolves a player's TURNEND and advances the turn cursor. Fails without
 * mutating anything if RESOURCE_TOTAL_LIMIT blocks TURNEND (see
 * executorApi.canEndTurn) -- the caller must fix that first (e.g. via a free
 * action, per the confirmed insertion-timing rule) and call this again.
 * Compacts (and, for M/NORMAL, restocks) every shop row (confirmed: still only at TURNEND, see
 * restockShop's own doc -- 2026-08-07 added SPECIAL here too, since it now also compacts/shifts left on
 * a build even though it still never refills).
 */
/** 心配 (CON006A, 2026-11-02, per user INST「ターン終了時〇がないと-1VP」 + answers: own turn end only, judged on K
 * after every fee/turn-end effect is paid) -- -1VP when K is 0 at the end of this player's own turn. */
const WORRY_CON_FACE_ID = 'CON006A';
// kForJudge: 判定に使う〇の数。パンとサーカスで払う前の〇(executor.applyTurnEndの戻り値 kBeforeAnyPay)
// (2026-11-27, per user QA「心配はパンとサーカスで変換する前に判定します」)。無ければ今の〇。
function applyWorryPenalty(state, playerId, kForJudge) {
  const player = state.players.find((p) => p.id === playerId);
  if (player.worryAbilityDisabled) return; // ストーリー第1章のパトラだけ (story.js, per user「第１章では 能力止めて」)
  if (!player.ownedCardPhysicalIds.some((id) => state.cards[id] && state.cards[id].currentFaceId === WORRY_CON_FACE_ID)) return;
  if ((kForJudge !== undefined ? kForJudge : (player.resources.K || 0)) > 0) return;
  player.resources.VP = (player.resources.VP || 0) - 1;
  player.liveConVpPenalty = (player.liveConVpPenalty || 0) - 1; // 人生の「性格」・AIDATAのVPペナルティ平均用の記録(表示だけ)
  executorApi.notifyActivation(state, playerId, 'CON006', WORRY_CON_FACE_ID, 'PASSIVE');
}

function endTurn(state, index, playerId) {
  const gate = executorApi.canEndTurn(state, index, playerId);
  if (!gate.ok) return { success: false, reason: 'BLOCKED_BY_RESOURCE_TOTAL_LIMIT', violations: gate.violations };

  const turnEndResult = executorApi.applyTurnEnd(state, index, playerId);
  // 巫女's old emblem bonus removed 2026-11-02 (emblems abolished; 巫女 is now a plain TAP card).
  applyWorryPenalty(state, playerId, turnEndResult && turnEndResult.kBeforeAnyPay); // 心配 (2026-11-02), after applyTurnEnd has paid every fee (パンとサーカスの前の〇で判定)
  setup.replaceResearcherIfResearchTaken(state, index); // 研究者 (2026-11-02), see its own doc
  restockShop(state, 'M');
  restockShop(state, 'NORMAL');
  restockShop(state, 'SPECIAL');
  revealExtraMonumentsIfAnyShopEmptied(state);

  const idx = state.turnOrder.indexOf(playerId);
  state.currentPlayerIndex = (idx + 1) % state.turnOrder.length;
  return { success: true };
}

/**
 * Next round's turn order, from the castle's (MAP008) dice this round
 * (confirmed 2026-07-29, "城への再配置"): for each player, find their
 * *last* (highest seq) castle placement that counts toward turn order
 * (countsForTurnOrder -- excludes GRANT_PLACE_ANYWHERE-forced placements
 * into an occupied slot, JOB003/道化's ☆ forced-fallback, and -- per user
 * spec, 2026-08-29, "スタプレ順に影響するのは色ダイスのみ wDはいかなる場合も
 * 影響しない" -- any WHITE die, unconditionally, regardless of which of
 * those 3 placement paths it went through). Players are ordered by recency
 * of that last placement, most recent first. Players who placed no counting
 * die at the castle this round keep their relative order from the *current*
 * state.turnOrder, appended after everyone who did place.
 *
 * Worked example (confirmed): castle placements in order Red, Green, Green,
 * Red (only those two colors ever placed there) -> new order is [Red,
 * Green, <Blue-or-Yellow in their old relative order>, <the other one>],
 * because Red's last placement (the 2nd Red) came after Green's last
 * placement (the 2nd Green).
 *
 * castle.discardedTurnOrderEntries (2026-08-21, per user request: "捨てられたダイスはスタプレ順に影響を
 * 及ぼしたままで新しく置かれたダイスはスタプレ順に影響を及ぼさない") -- since GRANT_PLACE_ANYWHERE/☆
 * joins now EVICT whoever occupied the slot instead of stacking onto them (see board.js's
 * evictSlotOccupants), an evicted die's own {playerId, seq} is preserved here rather than staying
 * scannable in castle.slots -- included in the same lastSeqByPlayer scan below so it still counts exactly
 * as it would have if it were still physically sitting there. Only castle's own list is ever read (the
 * field exists on every map for uniformity, but eviction elsewhere never affects turn order).
 */
function computeNextRoundTurnOrder(state) {
  const castle = state.maps[CASTLE_MAP_ID];
  const lastSeqByPlayer = {};
  for (const occupants of castle.slots) {
    for (const occ of occupants) {
      if (!occ.countsForTurnOrder) continue;
      if (!(occ.playerId in lastSeqByPlayer) || occ.seq > lastSeqByPlayer[occ.playerId]) {
        lastSeqByPlayer[occ.playerId] = occ.seq;
      }
    }
  }
  for (const { playerId, seq } of castle.discardedTurnOrderEntries) {
    if (!(playerId in lastSeqByPlayer) || seq > lastSeqByPlayer[playerId]) {
      lastSeqByPlayer[playerId] = seq;
    }
  }
  const participants = Object.keys(lastSeqByPlayer).sort((a, b) => lastSeqByPlayer[b] - lastSeqByPlayer[a]);
  const nonParticipants = state.turnOrder.filter((id) => !(id in lastSeqByPlayer));
  return [...participants, ...nonParticipants];
}

/**
 * Recomputes turnOrder from the castle (see computeNextRoundTurnOrder, only
 * meaningful for rounds 1-3 -- there's no "round 5" to prepare, so this is
 * skipped once state.round hits 4, leaving state.turnOrder as the actual
 * final-round order for scoring.js's tie-break), returns all placed COLOR
 * dice to hand -- but a placed WHITE die is disposable (confirmed
 * 2026-08-09): once actually placed on a SLOT it is discarded for good
 * (removed from player.dice entirely) rather than returned, so it never
 * comes back next round even unrolled. A WHITE die merely *passed* on (never
 * placed this round) is untouched, same as before, and remains available
 * next round -- and gets rerolled below along with it (confirmed
 * 2026-08-12, per the INST rulebook sheet). Also clears every map's slots
 * (recomputed from each map's *current* AREA, in case a tier flip changed
 * the slot layout since last round), grants 3K for every still-unplaced
 * COLOR die (confirmed 2026-07-29: a color die a player chose not to place
 * this round auto-resolves to 3K, which is what makes it "used" -- every
 * color die is collected and rerolled the same way by round's end, whether
 * it was actually placed or fell back to this) -- overridden to a different
 * amount for a player with an active PASS_COLOR_DIE_BONUS PASSIVE rule
 * (CON006A, 2026-08-16, per user spec after playtesting: "パスをしたとき色D
 * から2Kしか得られない" -- corrected down from an earlier flat 0K block,
 * "ラウンドパスでもらえるKを0→2に変更"), whose still-unplaced COLOR dice are
 * collected and rerolled the same as anyone else's, just for that player's
 * own overridden K amount instead of the usual 3 -- re-rolls every COLOR die
 * AND every still-in-hand WHITE die in bulk via rerollDiceForNextRound
 * (skipped after round 4, the one confirmed exception, since there's no
 * next round to prepare for), and untaps every free action *and every
 * card* (confirmed 2026-08-01: "ラウンド
 * 終了時ダイスを回収するときに全てのカードはUNTAPします" -- previously only
 * free actions were untapped here, leaving any card with no TURNEND=UNTAP()
 * of its own, e.g. C004A's bare TAP=ADD(K), stuck tapped forever after a
 * single use instead of being usable again every round). Call once
 * getNextTurn() reports ROUND_OVER. Does not advance state.round -- call
 * startRound() next for round 2+.
 */
function endRound(state, index) {
  if (state.round < 4) state.turnOrder = computeNextRoundTurnOrder(state);

  for (const player of state.players) {
    // CON006A (2026-08-16): overrides this player's own per-die K amount below, checked once per
    // player rather than per die since it's a flat SELF-scoped rule with nothing to evaluate per-die.
    const passBonusRules = executorApi.getPassiveRules(state, index, player.id, 'PASS_COLOR_DIE_BONUS');
    const passBonusAmount = passBonusRules.length > 0 ? passBonusRules[0].amount : 3;
    for (const die of player.dice) {
      // placedMapId===null covers both a genuinely-unplaced die and a passed one (2026-08-03, see
      // board.passDie) -- passing never sets placedMapId, only the separate `passed` flag, so this
      // check (and thus the K grant) already applies to both without any change needed here.
      if (die.kind === 'COLOR' && die.placedMapId === null && passBonusAmount > 0) {
        executorApi.grantResourceAndEmitGet(state, index, { playerId: player.id }, 'K', passBonusAmount);
      }
    }
  }
  for (const player of state.players) {
    player.dice = player.dice.filter((die) => {
      // A placed WHITE die is disposable (confirmed 2026-08-09): it's discarded here rather than
      // returned to hand, unlike a placed COLOR die (still returned/rerolled below) or a WHITE die
      // that was merely passed on -- placedMapId===null -- which is untouched and stays available.
      if (die.kind === 'WHITE' && die.placedMapId !== null) return false;
      die.placedMapId = null;
      die.passed = false;
      return true;
    });
  }
  for (const map of Object.values(state.maps)) {
    const areaRow = getAreaRow(index, map.currentAreaId);
    map.slots = Array.from({ length: getSlotRequirements(areaRow).length }, () => []);
    // 2026-08-21: reset alongside slots, after computeNextRoundTurnOrder above has already read it for
    // this round -- see MapState.discardedTurnOrderEntries' own doc.
    map.discardedTurnOrderEntries = [];
  }
  executorApi.resetFreeActionsForNewRound(state);
  for (const physicalId of Object.keys(state.cards)) if (state.cards[physicalId].tapped) writableCard(state, physicalId).tapped = false;
  state.currentPlayerIndex = 0;
  if (state.round < 4) rerollDiceForNextRound(state);
  if (state.round >= 4) {
    state.phase = 'GAME_END';
    // ゲーム終了時、すべてのエリアにたまっている使用料を、支配している人が自動で回収する (2026-12-28, per user「ゲーム終了時
    // すべてのエリアの使用料が自動で回収されるように」)。手で回収した時と同じ executor.collectUsageFee で(払われた資源のまま)。
    // 晩餐会の自動変換・QSTの報酬より先に (回収した〇も晩餐会で数える)。
    for (const map of Object.values(state.maps)) {
      if (map.feeOwnerId && map.accumulatedFee > 0) executorApi.collectUsageFee(state, index, { playerId: map.feeOwnerId }, map.mapId);
    }
    // 晩餐会(物理id M401->M403, 2026-10-13の宝物庫追加に伴うモニュメント再編で移動)自身の「ゲーム終了時
    // 持っている1Kにつき1VP(MAXは晩餐会自身のPASSIVE列の数値)」(2026-09-14, per user request: "晩餐会を
    // 持っているときにゲームエンドしたときA→KやZ→Kなどをこの上限まで自動でやるようにしてほしい"):
    // auto-converts A/B/C/Z into K, up to that cap, for every player who owns M403 -- reusing
    // board.planFeeConversion's own "most-plentiful-of-ABC first, then Z" ordering (the same plan used to
    // cover a pendingFee shortfall) for a shortfall against the cap instead. There is never a reason to
    // hold A/B/C/Z back at this exact point (the game is over, nothing else can spend them), so this is a
    // pure convenience/correctness fix, not a strategic choice left to the player -- and it applies
    // uniformly to every player (AI included), closing the same gap for AI opponents whose own
    // move-generator might never have been offered these free-action conversions at exactly the right
    // moment (see move-generator.js's own doc on why free actions are normally withheld unless
    // canEndTurn needs them). Never exceeds the cap (extra K past that has no further value from this
    // card) and never touches K already at/above it.
    // 2026-10-15 fix: the cap used to be a bare literal (9) here, completely separate from M403's own
    // PASSIVE="VP_MODIFIER_FINAL(PER(K,1),N)" cap in the data -- when the user tuned that N (e.g. 10->8
    // at Ver.1.112), this literal silently went stale (still auto-converting up to the OLD cap), and the
    // one test covering this hardcoded the same stale number, so nothing caught it. Reads the cap live
    // from M403's own row instead, so a future tuning pass can never desync it again.
    const banquetPassive = lowerProgram(parse(getCardRow(index, 'M403').PASSIVE)).find((c) => c.type === 'VP_MODIFIER_FINAL');
    const banquetKCap = banquetPassive ? banquetPassive.cap : 0;
    // Stashed on state the same way qstRewardsGranted just below is (2026-09-14, per user request: a
    // UI warning -- "資源を自動で食料に変換します" -- should show whenever this actually fires): the
    // list of playerIds this conversion actually moved any resource for, so a caller (main.js) can tell
    // apart "converted something" from "owns M403 but was already at/above the cap, nothing to do".
    state.banquetAutoConvertedPlayerIds = [];
    for (const player of state.players) {
      if (!player.ownedCardPhysicalIds.includes('M403')) continue;
      const shortfall = Math.max(0, banquetKCap - (player.resources.K || 0));
      if (shortfall <= 0) continue;
      const plan = planFeeConversion(player.resources, shortfall);
      if (plan.length === 0) continue;
      for (const { resource, count } of plan) {
        player.resources[resource] -= count;
        player.resources.K = (player.resources.K || 0) + count;
      }
      state.banquetAutoConvertedPlayerIds.push(player.id);
    }
    // 権力者(JOB005)の終了時の〇→赤〇変換は、2026-12-08 に廃止 (per user: 〇は「食料」でもあり「権力」でもある)。
    // 宝物庫・強欲は executor.evalMetric の RESOURCE で〇もそのまま数えるので、変換すると晩餐会の〇が減るだけになる。
    // QST's rank-based rewards (2026-08-09, see qst.js's own doc) settle exactly here, exactly once --
    // nothing after this point can trigger another round-4 endRound (the game loop stops advancing
    // turns once phase is GAME_END, both in main.js's UI and src/ai/game-runner.js), so this needs no
    // idempotency guard. Return value (playerId -> VP actually gained from QST) is stashed on state
    // rather than just discarded -- src/ai/game-runner.js reads it back afterward to report a
    // QST-specific average score in AI.DATA.xlsx (2026-08-09, see tools/ai_data_report.js) separately
    // from the existing (now QST-excluded, per the same user request) overall average score.
    state.qstRewardsGranted = qst.resolveEndGameRewards(state, index);
  }
}

module.exports = {
  WORRY_CON_FACE_ID,
  rerollDiceForNextRound,
  startRound,
  isRoundOver,
  getNextTurn,
  endTurn,
  computeNextRoundTurnOrder,
  endRound,
};

})();
