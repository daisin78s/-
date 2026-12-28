(function () {
'use strict';

/**
 * GameRunner: orchestrates a full game (setup -> round 1 onboarding -> all 4 rounds -> GAME_END)
 * using one AIPlayer per seat. Deliberately separate from AIPlayer itself (which only picks one move
 * at a time, see its own doc) -- this is "how a whole turn/game gets driven", not "what move is best".
 *
 * Onboarding (resource card choice / JOB draft / CON face choice) isn't a MoveGenerator/AIPlayer
 * decision at all -- those are one-off setup.js calls with their own shapes, not moves in an ongoing
 * turn. Chosen genuinely at random here (2026-08-03, corrected from the original "simulate every
 * option, highest Evaluator.score wins" -- per the user: "初期資源、CON、JOBは現状は完全ランダムで
 * お願いします そのうち評価値を入れます") since RESOURCE/CON/JOB have no real eval-table values yet, so
 * scoring them was really just measuring each option's immediate ONCE-granted resources, not a
 * genuine preference -- and the whole point of this game-runner's history log is to gather CON x JOB
 * outcome data to fill those eval-table values in later, which requires actually seeing every
 * combination played, not the AI narrowing itself to whichever option happens to score highest by a
 * still-incomplete metric. Uses state.rng (never Math.random()) so games stay fully reproducible from
 * their seed, same as every other random choice in this project. Once real RESOURCE/CON/JOB eval-table
 * values exist, this should go back to the simulate-and-score pattern AIPlayer/MoveGenerator still use
 * for actual turn-by-turn Moves (unaffected by this change).
 */

const rng = require('../rng');
const setup = require('../setup');
const turnFlow = require('../turn-flow');
const qst = require('../qst');
const scoring = require('../scoring');
const executor = require('../executor');

/** Maps a MAP id to the one A-deck face whose ONCE assigns that MAP's CURRENT_AREA (confirmed via
 * data/game.json: A001A-A006A plus A201A/A202A/A301A do this -- B/C decks' tier-A ONCE effects are
 * unrelated, e.g. wD grants or nothing at all; re-derived 2026-08-24 after the SHOP201-203 rework
 * renumbered A004A-A008A into A004A-A006A + new A201A/A202A/A301A). Used by playGame's "使用回数"
 * fee-tracking below (2026-08-07, per user spec: "Aカードは該当AREAで得た使用料の合計です アップグレード
 * したあとに得た資源も含みます") to attribute a COLLECT_FEE move's amount back to the specific A-card that
 * made the player that MAP's feeOwnerId in the first place -- static and tier-independent (upgrading to
 * A0NNB/C never changes which MAP it governs or who owns it, only the tier), so this one table covers a
 * card's whole game lifetime. */
const AREA_CARD_BY_MAP = {
  MAP003: 'A001A', MAP004: 'A002A', MAP005: 'A003A',
  MAP001: 'A004A', MAP002: 'A005A', MAP006: 'A006A',
  MAP010: 'A201A', MAP007: 'A202A', MAP009: 'A301A',
};

/** Runs setup steps 1-7 (players/board/shops/dice/CON+RESOURCE dealing) through computeStartOrder,
 * picking each player's 2 kept RESOURCE cards uniformly at random by default (see this module's own doc
 * on why RESOURCE/CON/JOB stay random for the ordinary LV1-3 AI). Does not touch JOB/CON face choice
 * yet (round-1 onboarding, driven turn-by-turn in playGame).
 *
 * Deals the JOB pool (setup.dealJobPool) BEFORE resource-candidate dealing, not after (2026-08-27 fix,
 * found while building "AI LV4"'s smart onboarding -- see smart-onboarding.js's own doc): this used to
 * happen only right before turnFlow.startRound, well after resource cards were already dealt AND chosen
 * here, which main.js's real UI flow never did (it already reveals the JOB pool before resource-card
 * choice -- confirmed with the user: "初期資源選ぶ段階でJOBは見えてないといけない"). Every existing
 * caller only ever fed this into a purely random pick (which never read state.jobPool), so this was an
 * inert ordering bug until resourceCardPicker (below) started actually caring about it -- callers must
 * no longer call dealJobPool themselves afterward (see playGame/playGameForFitness, updated alongside
 * this fix).
 *
 * resourceCardPicker (optional, 2026-08-27, for "AI LV4"'s smart-onboarding.js#pickResourceCards):
 * (candidateIds, state, index, player) => [id, id], called once per player instead of the default random
 * shuffle+slice(0,2) when provided. Every existing caller passes none, so this stays exactly the
 * original random behavior unless a caller opts in.
 */
function setupGame(seed, playerNames, index, evaluator, resourceCardPicker) {
  const { createEmptyGameState } = require('../game-state');
  const state = createEmptyGameState(seed);
  setup.createPlayers(state, playerNames);
  setup.prepareMaps(state, index);
  setup.prepareShops(state, index);
  setup.rollInitialColorDice(state);
  setup.dealConCards(state);
  setup.dealJobPool(state, index);
  setup.dealResourceCandidates(state, index);
  for (const player of state.players) {
    const choice = state.pendingChoices.find((c) => c.playerId === player.id);
    const pair = resourceCardPicker
      ? resourceCardPicker(choice.context.candidates, state, index, player)
      : rng.shuffle(state.rng, choice.context.candidates).slice(0, 2);
    setup.chooseResourceCards(state, player.id, pair);
  }
  setup.computeStartOrder(state, index);
  qst.setupQuests(state);
  return state;
}

/** Resolves playerId's pending UNTAP_CHOICE, if any, by randomly filling as much of the weighted
 * budget as fits (see executor.runUntapChoice's own doc) -- same "random, not simulate-and-score"
 * policy as every other AI-facing pendingChoice in this module. Extracted (2026-08-22, found via
 * tests/ai-game-runner.smoke.js going stuck at ROUND after the RESOURCE sheet grew to 24 cards, which
 * shifted this fixed-seed game's RNG sequence enough to expose a pre-existing gap: driveTurn only ever
 * resolved an UNTAP_CHOICE it just created via its OWN move loop below, but one could just as easily
 * already be pending when driveTurn is first called for a player -- MoveGenerator refuses to offer any
 * move at all while a pendingChoice is outstanding, so selectMove returned null on the very first
 * iteration and driveTurn broke out immediately, before ever reaching that in-loop resolution code) --
 * called both at driveTurn's own entry (this gap) and after every move it applies (the original case,
 * a choice created mid-turn by the move just taken). */
function resolveUntapChoiceIfPending(state, playerId, aiPlayer, hasPlacedDieThisTurn) {
  const untapChoice = state.pendingChoices.find((c) => c.playerId === playerId && c.kind === 'UNTAP_CHOICE');
  if (!untapChoice) return;
  // AIの手番の中では、AIが選ぶ(AIPlayer.chooseUntapChoice -- 2026-11-23から。前はくじ引き)。
  if (aiPlayer && aiPlayer.chooseUntapChoice) {
    executor.resolveUntapChoice(state, playerId, aiPlayer.chooseUntapChoice(state, playerId, hasPlacedDieThisTurn));
    return;
  }
  const { candidates, weights, count } = untapChoice.context;
  const picked = [];
  let usedWeight = 0;
  for (const id of rng.shuffle(state.rng, candidates)) {
    if (usedWeight + weights[id] <= count) {
      picked.push(id);
      usedWeight += weights[id];
    }
  }
  executor.resolveUntapChoice(state, playerId, picked);
}

/** Round-1-only: JOB draft (from state.jobPool) + CON face choice + receiveInitialResources for one
 * player, both picked uniformly at random (see this module's own doc). */
function driveOnboarding(state, index, playerId, evaluator) {
  const jobFaceId = state.jobPool[Math.floor(rng.next(state.rng) * state.jobPool.length)];
  setup.chooseJob(state, index, playerId, jobFaceId);

  // JOB010/革命家's PICK_JOB_REPLACEMENT (2026-08-21, see setup.grantRevolutionaryBonusIfEarned's own
  // doc): only fires when B005A/革命の兆し was already owned by someone else, same "random, not
  // simulate-and-score" policy as every other AI-facing pendingChoice in this module (untapChoice above,
  // setupGame's own RESOURCE pick) -- must resolve synchronously here or it sits in state.pendingChoices
  // forever, since nothing else in the onboarding loop surfaces or gates on it.
  const jobReplacementChoice = state.pendingChoices.find((c) => c.playerId === playerId && c.kind === 'PICK_JOB_REPLACEMENT');
  if (jobReplacementChoice) {
    const picked = jobReplacementChoice.context.candidates[Math.floor(rng.next(state.rng) * jobReplacementChoice.context.candidates.length)];
    setup.resolveJobReplacementChoice(state, index, playerId, picked);
  }

  const face = rng.next(state.rng) < 0.5 ? 'A' : 'B';
  setup.chooseConFace(state, index, playerId, face);

  setup.receiveInitialResources(state, index, playerId);
  // Defensive (see resolveUntapChoiceIfPending's own doc) -- no known onboarding-time effect queues
  // this today, but nothing else in this function would ever resolve it if one did.
  resolveUntapChoiceIfPending(state, playerId);
}

/** "AI LV4" counterpart of driveOnboarding (2026-08-27) -- same shape (JOB draft, JOB010 replacement,
 * CON face, receiveInitialResources, UNTAP_CHOICE cleanup), but JOB/CON face come from
 * smart-onboarding.js's pickJob/pickConFace (reachability-based, see that file's own doc) instead of a
 * uniform random pick. JOB010's own PICK_JOB_REPLACEMENT choice stays random even here -- no user spec
 * covers it, and it's a rare, JOB010-specific edge case unrelated to the JOB/CON pick this function
 * otherwise targets. */
function driveSmartOnboarding(state, index, playerId, synergyTable2, moveGenerator, simulator) {
  const { pickJob, pickConFace } = require('./smart-onboarding');
  const jobFaceId = pickJob(state, index, playerId, synergyTable2, moveGenerator, simulator, state.rng);
  setup.chooseJob(state, index, playerId, jobFaceId);

  const jobReplacementChoice = state.pendingChoices.find((c) => c.playerId === playerId && c.kind === 'PICK_JOB_REPLACEMENT');
  if (jobReplacementChoice) {
    const picked = jobReplacementChoice.context.candidates[Math.floor(rng.next(state.rng) * jobReplacementChoice.context.candidates.length)];
    setup.resolveJobReplacementChoice(state, index, playerId, picked);
  }

  const face = pickConFace(state, index, playerId, jobFaceId, synergyTable2, state.rng);
  setup.chooseConFace(state, index, playerId, face);

  setup.receiveInitialResources(state, index, playerId);
  resolveUntapChoiceIfPending(state, playerId);
}

/** Drives playerId through their entire current turn (repeated AIPlayer.selectMove + apply, until
 * END_TURN or no legal moves) -- mutates `state` in place, one real move at a time, same as a human
 * clicking through the UI. Returns the moves actually taken (for history logging -- e.g. the caller
 * can scan for the first successful PLACE_DIE-with-a-BUILD_NEW-result to log "first card built").
 *
 * initialHasPlacedDieThisTurn lets a caller resume a turn that's still open (turnFlow.getNextTurn keeps
 * returning the same playerId because turnFlow.endTurn hasn't succeeded yet -- e.g. blocked by
 * RESOURCE_TOTAL_LIMIT, see executor.canEndTurn) without re-allowing a second PLACE_DIE. GameState
 * itself has no "already placed a die this still-open turn" field (same as main.js's UI-only
 * turnActionTaken flag, see main.js's own doc) -- the caller (playGame) is responsible for tracking and
 * passing this forward across repeated TURN dispatches to the same player. */
function driveTurn(state, index, playerId, aiPlayer, initialHasPlacedDieThisTurn) {
  const { applyInPlace } = require('./simulator');
  let hasPlacedDieThisTurn = !!initialHasPlacedDieThisTurn;
  const movesTaken = [];
  const MAX_MOVES = 50; // safety valve against a runaway/looping bug, not a real game limit
  // Resolves an UNTAP_CHOICE that was already pending *before* this call (see
  // resolveUntapChoiceIfPending's own doc for how that can happen) -- without this, MoveGenerator
  // refuses to offer any move while it's outstanding, so the loop below would break on its very first
  // iteration (move === null) without ever reaching its own in-loop resolution a few lines down.
  resolveUntapChoiceIfPending(state, playerId, aiPlayer, hasPlacedDieThisTurn);
  while (movesTaken.length < MAX_MOVES) {
    const move = aiPlayer.selectMove(state, playerId, { hasPlacedDieThisTurn });
    if (!move) break;
    const result = applyInPlace(state, index, move);
    if (!result.success) break; // defensive -- selectMove only offers moves MoveGenerator pre-validated
    movesTaken.push({ move, result });
    // UNTAP_CHOICE (2026-08-15, see executor.runUntapChoice's own doc): a card whose ONCE uses this
    // (what were then C004B/C005B/C006B/C007B/C008A/C008B -- no card in the current data carries it any
    // more, see command-builder.js's own UNTAP_CHOICE doc) queues this pendingChoice instead of resolving
    // immediately whenever the player's tapped cards' combined weight exceeds the budget -- nothing else
    // in this loop (or
    // MoveGenerator's own move list) ever surfaces or gates on it, so it must be resolved right here or
    // it would sit in state.pendingChoices forever, silently never granting its own benefit.
    resolveUntapChoiceIfPending(state, playerId, aiPlayer, hasPlacedDieThisTurn || move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP' || move.type === 'PASS_DIE');
    // JOB003/道化 (2026-08-20 fix, per user bug report: "AIが道化を選んだ時...すべてのダイス4個をいきな
    // り使ってスタートしました"): PLACE_WILDCARD_DIE is JOB003's own die-placement move (see
    // move-generator.js's #wildcardPlaceDieMoves), just as much "placed a die this turn" as a plain
    // PLACE_DIE -- omitting it here left hasPlacedDieThisTurn permanently false for a ☆-owning AI, so
    // MoveGenerator kept offering (and this loop kept taking) more placements in the same turn.
    if (move.type === 'PLACE_DIE' || move.type === 'PLACE_WILDCARD_DIE' || move.type === 'PLACE_DICE_GROUP' || move.type === 'PASS_DIE') hasPlacedDieThisTurn = true;
    if (move.type === 'END_TURN') break;
  }
  return movesTaken;
}

/**
 * The per-game history playGame collects for AI.DATA.xlsx (historyByPlayerId / roundDetailByPlayerId /
 * activationCounts -- see playGame's own doc for every field), factored out 2026-10-30 so
 * playGameForFitness can collect the exact same thing when asked (per user request: the 進化AI's own games
 * should fill an AIDATA workbook too, see tools/ai_data_aggregate.js). Call afterTurn after every driveTurn,
 * finish once GAME_END is reached, and stop in a finally (it registers executor's activation listener).
 */
function createGameRecorder(state, index) {
  const round1ColorDiceBefore = {};
  const buildsByRound = {};
  const colorDiceCountAtRoundStart = {};
  const colorDiceGainedByRound = {};
  const areaFeeByPlayerAndCard = {}; // playerId -> {faceId: totalAmountThisGame}, see AREA_CARD_BY_MAP
  // ラウンドごとの手番順 (2026-12-28, per user「AIDATAで 各ラウンドの手番順による平均順位も知りたい」): round -> turnOrder の写し。
  // 手番順はラウンドの間は変わらない(次のラウンドの順は endRound で決まる)ので、手番のたびに今のラウンドの順で上書きする。
  const turnOrderByRound = {};
  for (const player of state.players) {
    round1ColorDiceBefore[player.id] = player.dice.filter((d) => d.kind === 'COLOR').length;
    buildsByRound[player.id] = { 1: [], 2: [], 3: [], 4: [] };
    colorDiceGainedByRound[player.id] = { 1: 0, 2: 0, 3: 0, 4: 0 };
    colorDiceCountAtRoundStart[player.id] = round1ColorDiceBefore[player.id];
    areaFeeByPlayerAndCard[player.id] = {};
  }
  const round1ColorDiceAfter = {};
  const firstRound1BuildFaceId = {};

  // See playGame's own doc on activationCounts -- registered for the duration of this one game
  // only, and always cleared by stop() (in the caller's finally) so a crash mid-game (or the next playGame() call in the
  // same process, e.g. tools/ai_data_report.js's own loop) never leaks a stale listener. Filters on
  // `receivedState === state` (see executor.notifyActivation's own doc, corrected 2026-08-07): AIPlayer/
  // Simulator score candidate moves by running this same code against throwaway cloneState(state) clones
  // -- without this check, every speculative, never-committed evaluation would count too, wildly
  // overcounting (confirmed while testing: JOB005 showed 2000+ "activations" in one 4-round game before
  // this filter was added).
  const activationCounts = {};
  executor.setActivationListener((receivedState, playerId, physicalId, faceId, kind, amount = 1) => {
    if (receivedState !== state) return;
    // 'UNTAP_ONLY' (2026-08-22, JOB009/開拓者's own bespoke "no resource granted this time" half of its
    // alternating ability -- see notifyActivation's own doc) is deliberately excluded here: this counter
    // feeds AI.DATA.xlsx's "使用回数" column, which for JOB009 specifically means "times a resource was
    // actually gained", not "times the ability fired at all".
    if (kind === 'UNTAP_ONLY') return;
    activationCounts[faceId] = (activationCounts[faceId] || 0) + amount; // amount: 食料長官だけ得た〇の数、ほかは1
  });

  // Round transitions actually happen *inside* driveTurn (applyInPlace's END_TURN case calls
  // turnFlow.endRound/startRound itself, same as main.js's UI does) -- getNextTurn() in this outer
  // loop essentially never observes ROUND_OVER directly (by the time control returns here, whichever
  // move ended the round already advanced state.round/started the next one). round1EndCaptured tracks
  // whether we've already snapshotted post-round-1 dice counts, checked right after every driveTurn
  // call since that's the only place the round-1->2 transition can actually happen.
  let round1EndCaptured = false;

  return {
    afterTurn(playerId, roundBeforeTurn, moves) {
      if (Array.isArray(state.turnOrder) && state.turnOrder.length > 0) turnOrderByRound[state.round] = state.turnOrder.slice();
      // Re-checks every round-1 turn for this player (not just their first) until a build is actually
      // found -- a player typically gets *several* separate turns during round 1 (one per die, per
      // "1ターン＝ダイス1個の配置"), so their first build easily happens on turn 2, 3, etc., not
      // necessarily turn 1.
      if (roundBeforeTurn === 1 && (firstRound1BuildFaceId[playerId] === undefined || firstRound1BuildFaceId[playerId] === 'NONE')) {
        const build = moves.find((m) => m.move.buildCandidateIndex !== undefined && m.result.success && m.result.buildResult && m.result.buildResult.physicalId);
        firstRound1BuildFaceId[playerId] = build ? state.cards[build.result.buildResult.physicalId].currentFaceId : 'NONE';
      }
      // Every build/upgrade this turn, for every round (not just round 1's first) -- see this function's
      // own doc on why candidate (not buildResult) is the reliable source of the resulting faceId.
      for (const m of moves) {
        if (m.move.buildCandidateIndex === undefined || !m.result.success || !m.result.candidate) continue;
        const c = m.result.candidate;
        const faceId = c.type === 'BUILD_NEW' ? c.faceId : c.toFaceId;
        buildsByRound[playerId][roundBeforeTurn].push(faceId);
      }
      // Usage-fee collection, attributed to the A-deck card that made this player the fee owner in the
      // first place (2026-08-07, per user spec: "Aカードは該当AREAで得た使用料の合計です アップグレード
      // したあとに得た資源も含みます" -- summed across the whole game regardless of round, then matched to
      // whichever round buildsByRound says that card was actually built in, once the game ends below).
      for (const m of moves) {
        if (m.move.type !== 'COLLECT_FEE' || !m.result.success) continue;
        const cardFaceId = AREA_CARD_BY_MAP[m.move.mapId];
        if (!cardFaceId) continue; // defensive -- every real MAP with a fee-collectible AREA is in the table
        const byCard = areaFeeByPlayerAndCard[playerId];
        byCard[cardFaceId] = (byCard[cardFaceId] || 0) + m.result.amount;
      }
      if (!round1EndCaptured && roundBeforeTurn === 1 && state.round > 1) {
        for (const player of state.players) {
          round1ColorDiceAfter[player.id] = player.dice.filter((d) => d.kind === 'COLOR').length;
        }
        round1EndCaptured = true;
      }
      // Color-dice-gained accounting, generalized to every round (round1ColorDiceBefore/After above stay
      // as the original round-1-only fields historyByPlayerId exposes; this is the same idea per round).
      // Dice counts are monotonically non-decreasing across a game (nothing ever removes an owned die),
      // so "gained this round" is always current-count-so-far minus whatever it was at this round's start.
      if (state.round > roundBeforeTurn) {
        for (const player of state.players) {
          const countNow = player.dice.filter((d) => d.kind === 'COLOR').length;
          colorDiceGainedByRound[player.id][roundBeforeTurn] = countNow - colorDiceCountAtRoundStart[player.id];
          colorDiceCountAtRoundStart[player.id] = countNow;
        }
      }
    },
    finish() {
      // Final round's gains never get captured by the "state.round > roundBeforeTurn" check above (there's
      // no round 5 to transition into) -- captured once more here after the loop exits.
      for (const player of state.players) {
        const countNow = player.dice.filter((d) => d.kind === 'COLOR').length;
        colorDiceGainedByRound[player.id][state.round] = countNow - colorDiceCountAtRoundStart[player.id];
      }

      const rankings = scoring.rankPlayers(state, index);
      const scoreByPlayerId = {};
      for (const r of rankings) scoreByPlayerId[r.playerId] = r.score;
      // Final placement (1-4), same winner-first/turn-order-tie-break ordering rankPlayers itself defines --
      // not re-derived, just read back as this player's own position in that already-sorted array (2026-08-20,
      // for tools/ai_data_report.js's new "平均順位" metric; same rank-from-index pattern
      // tools/ai_level_comparison.js already uses for its own avgRank).
      const rankByPlayerId = {};
      rankings.forEach((r, i) => { rankByPlayerId[r.playerId] = i + 1; });
      // VP actually gained from QST's rank-based rewards, per player (2026-08-09, see turn-flow.js's own
      // comment on where this gets set -- always populated by now, since this function only reaches here
      // once state.phase is GAME_END, which is exactly when endRound sets it). Exposed alongside finalScore
      // (which already includes it) so tools/ai_data_report.js can report both the existing "平均得点"
      // metric with QST *excluded* (per user request: "QSTカードなしの今までの得点で平均を出してください",
      // i.e. finalScore - qstScore) and a new QST-only "QST平均得点" metric, without either one needing to
      // re-derive the split itself.
      const qstScoreByPlayerId = state.qstRewardsGranted || {};

      const historyByPlayerId = {};
      const roundDetailByPlayerId = {};
      for (const player of state.players) {
        historyByPlayerId[player.id] = {
          conFaceId: `${player.conPhysicalId}${player.conFace}`,
          jobFaceId: player.jobCardId,
          firstRound1BuildFaceId: firstRound1BuildFaceId[player.id] || 'NONE',
          round1DDiceGained: (round1ColorDiceAfter[player.id] || 0) - round1ColorDiceBefore[player.id],
          finalScore: scoreByPlayerId[player.id],
          rank: rankByPlayerId[player.id],
        };
        // Which round each fee-generating A-card was built in (see AREA_CARD_BY_MAP's own doc) -- the same
        // buildsByRound this function already tracks for the ABCM sheet's own 試行回数/平均得点 columns, just
        // used here as a lookup instead of a list. A card whose fee total is nonzero but was never found in
        // buildsByRound (shouldn't happen -- collecting a fee requires having been feeOwnerId, which requires
        // having built or upgraded it) is defensively dropped rather than guessed at.
        const areaFeeByRoundAndCard = { 1: {}, 2: {}, 3: {}, 4: {} };
        for (const [cardFaceId, amount] of Object.entries(areaFeeByPlayerAndCard[player.id])) {
          const round = [1, 2, 3, 4].find((r) => buildsByRound[player.id][r].includes(cardFaceId));
          if (round) areaFeeByRoundAndCard[round][cardFaceId] = amount;
        }
        // JOB008's own bonus VP only (2026-08-07, per user spec: "JOB008は最終的に得たVP" -> clarified as
        // "JOB008自体のVP_MODIFIER効果で加算された分だけ", not the player's overall finalScore). 2026-08-17:
        // JOB008 switched from a live PASSIVE=VP_MODIFIER(TOTAL_EMBLEM_COUNT) formula to a real per-TURNEND
        // grant (see turn-flow.grantBardBonusIfEarned) -- player.bardEmblemUnitsGranted (1 unit = 1 VP, by
        // then fully caught up since every player's last turn has already gone through endTurn once GAME_END
        // is reached) is now the exact same number this used to compute by summing VP_MODIFIER clauses.
        const job008BonusVp = null; // 巫女's emblem bonus was removed 2026-11-02 (emblems abolished)
        roundDetailByPlayerId[player.id] = {
          buildsByRound: buildsByRound[player.id],
          colorDiceGainedByRound: colorDiceGainedByRound[player.id],
          // そのラウンドの手番 (1-4、1=最初に手番)。分からないラウンドは null (2026-12-28、AIDATAの手番1〜手番4の行)。
          turnPositionByRound: Object.fromEntries([1, 2, 3, 4].map((r) => {
            const pos = turnOrderByRound[r] ? turnOrderByRound[r].indexOf(player.id) : -1;
            return [r, pos >= 0 ? pos + 1 : null];
          })),
          areaFeeByRoundAndCard,
          job008BonusVp,
          // 孤児院(A201A/A201B) AIDATA.xlsx column, 2026-08-28 (see PlayerState.orphanageVpGained's own doc)
          // -- this player's own cumulative VP from 孤児院's CHANGE(...,VP,...) ACTION, whole game. Paired
          // with buildsByRound above (which round A201A/A201B was built in, if at all) by
          // tools/ai_data_report.js to fill in the ABCM sheet's "孤児院の支配LV1/LV2" rows.
          orphanageVpGained: player.orphanageVpGained,
          // 孤児院LV2・パンとサーカスの、面ごとに得たVP (2026-12-02、PlayerState.reportVpGained、executor.applyTurnEnd / board.js参照)。
          reportVpGained: { ...(player.reportVpGained || {}) },
          finalScore: scoreByPlayerId[player.id],
          qstScore: qstScoreByPlayerId[player.id] || 0,
          rank: rankByPlayerId[player.id],
        };
      }
      return { historyByPlayerId, roundDetailByPlayerId, activationCounts };
    },
    stop() {
      executor.setActivationListener(null);
    },
  };
}

/**
 * Plays one full game from scratch to GAME_END using aiPlayersByPlayerId (one AIPlayer per seat, all
 * sharing the same Evaluator so onboarding/turn decisions are consistent). Returns
 * {state, historyByPlayerId, roundDetailByPlayerId, activationCounts}.
 *
 * historyByPlayerId[playerId] = {conFaceId, jobFaceId, firstRound1BuildFaceId, round1DDiceGained,
 * finalScore} -- exactly the 5 fields the user asked for as the human-facing log (2026-08-01: "IDでCON
 * JOB 1R目に建築したはじめのカード 1R目に手に入れた色D 最終得点"). Never add fields here -- per the
 * user's own instruction ("それ以外の情報はいまのところ人間側には不要です"), extra data belongs in
 * roundDetailByPlayerId instead.
 *
 * roundDetailByPlayerId[playerId] = {buildsByRound: {1:[faceId,...], 2:[...], 3:[...], 4:[...]},
 * colorDiceGainedByRound: {1:n, 2:n, 3:n, 4:n}, areaFeeByRoundAndCard: {1:{faceId:amount,...}, ...},
 * job008BonusVp: n|null, orphanageVpGained: n, finalScore: n, qstScore: n} -- AI-side data the human log doesn't need but
 * tools/ai_data_report.js does, to fill in AI.DATA.xlsx's ABCM/CONJOB sheets (2026-08-07, per user spec
 * for the "使用回数" columns; 2026-08-09, qstScore added for the new "QST平均得点" columns -- VP gained
 * from QST's rank-based rewards this game, see turn-flow.js's own comment on state.qstRewardsGranted --
 * so tools/ai_data_report.js can report both the existing "平均得点" metric with QST *excluded*
 * (finalScore - qstScore, per user request) and QST's own average separately, without re-deriving the
 * split itself. See the fields' own inline docs below for what each one means and how it's derived).
 * B301A's "使用回数" (LVUP success rate) and B301B's (天 emblem count at GAME_END) -- renamed from
 * B008A/B008B by the 2026-08-24 SHOP201-203 rework's card renumbering -- are NOT separate fields here
 * (2026-08-12, per user spec: "B008AはLVUPできたときの割合", "B008Bはゲーム終了時のエンブレム天の数") --
 * tools/ai_data_report.js derives both directly from the returned `state` and
 * buildsByRound/historyByPlayerId it already gets back from this function, so no new tracking was
 * needed here.
 *
 * activationCounts (2026-08-07, game-wide -- not per-player, since at most one player ever owns/builds
 * any single card face in one game, see AREA_CARD_BY_MAP's own doc for the same reasoning) = {faceId:
 * count} -- how many times each card's TAP or PASSIVE actually fired this game (per user spec: "使用回数
 * はTAPがあるJOB ABCカードはTAPした回数です TAPがないJOB006は発動した回数（資源内容問わない）"). Captured
 * via executor.setActivationListener, the only way to see AUTO-mode TAP reactions and PASSIVE reactions
 * at all -- neither produces a discrete Move (see executor.notifyActivation's own doc).
 *
 * buildsByRound lists every face actually built/upgraded-into that round (BUILD_NEW's own faceId, or
 * UPGRADE's toFaceId -- see simulator.js's candidate field, added 2026-08-03 specifically so this can
 * tell BUILD_NEW and UPGRADE apart without re-deriving it from buildResult, which doesn't carry a faceId
 * for UPGRADE at all).
 *
 * aiOptions (2026-08-04, optional, default undefined -- i.e. AIPlayer's own default of
 * lookaheadExtraTurns:0/"LV1"): passed straight through to every seat's AIPlayer constructor, e.g.
 * {lookaheadExtraTurns:1} for "LV2" (main.js's aiPlayerLv2 uses the exact same option). Left undefined
 * by every existing caller (tools/ai_batch_run.js's default CLI usage) so this stays the fast LV1-
 * equivalent behavior unless a caller opts in -- see ai-player.js's own doc for why the *class* default
 * stays cheap.
 *
 * moveGeneratorOptions (2026-08-09, optional, default undefined): passed straight through to the
 * single MoveGenerator instance every seat's AIPlayer shares, e.g. {avoidMapIdFromRound:{...}} --
 * used by "LV3" until that policy was removed 2026-08-28 (see MoveGenerator's own doc). Left
 * undefined by every existing caller so this stays policy-free (LV1/LV2-equivalent) unless a caller
 * opts in.
 *
 * evaluatorOptions (2026-08-10, optional, default undefined): passed straight through to the single
 * Evaluator instance every seat's AIPlayer shares, e.g. {qstAware:true} for "LV3" (main.js's
 * aiEvaluatorLv3 uses the exact same option -- see Evaluator's own doc). Left undefined by every
 * existing caller so this stays policy-free (LV1/LV2-equivalent) unless a caller opts in.
 *
 * levelByPlayerId (2026-08-10, optional, default undefined, for tools/ai_level_comparison.js's random
 * level-mix battles): {playerId: levelName} (levelName from src/ai/levels.js's LEVELS). When present,
 * OVERRIDES aiOptions/moveGeneratorOptions/evaluatorOptions entirely -- each player gets the AIPlayer
 * that levels.js's own entry for their assigned level describes, instead of every seat uniformly
 * sharing one. One (MoveGenerator, Evaluator) pair is built per DISTINCT level actually assigned this
 * game (not one per player), same sharing main.js does between its own LV1/LV2 (one policy-free
 * instance) and LV3 (its own). setupGame/driveOnboarding still just take the base, policy-free
 * `evaluator` regardless -- onboarding (JOB/CON/RESOURCE) is pure RNG (see this file's own doc), so
 * which Evaluator instance reaches it has never mattered. Every existing caller leaves this undefined,
 * so the uniform single-evaluator/moveGenerator behavior below is completely unaffected.
 *
 * resourceCardPicker/synergyTable2 (2026-08-28, optional, for "AI LV4" in tools/ai_data_report.js):
 * same meaning/wiring as playGameForFitness's own matching params -- resourceCardPicker is passed
 * straight through to setupGame (see its own doc); synergyTable2 present switches the ONBOARDING_NEEDED
 * branch below from driveOnboarding to driveSmartOnboarding (JOB/CON via smart-onboarding.js's
 * pickJob/pickConFace) using the single shared moveGenerator/simulator this function already builds
 * above (fine for playGame's non-levelByPlayerId path, the only one tools/ai_data_report.js uses).
 * Every existing caller leaves both undefined, so onboarding stays pure-random as before.
 */
function playGame(seed, playerNames, index, evalTable, aiOptions, moveGeneratorOptions, evaluatorOptions, levelByPlayerId, resourceCardPicker, synergyTable2) {
  const { Evaluator } = require('./evaluator');
  const { MoveGenerator } = require('./move-generator');
  const { Simulator } = require('./simulator');
  const { AIPlayer } = require('./ai-player');

  const evaluator = new Evaluator(index, evalTable, evaluatorOptions);
  const moveGenerator = new MoveGenerator(moveGeneratorOptions);
  const simulator = new Simulator();
  const aiPlayersByPlayerId = {};

  const state = setupGame(seed, playerNames, index, evaluator, resourceCardPicker);
  if (levelByPlayerId) {
    const { getLevel } = require('./levels');
    // A levelByPlayerId entry is either a registered LEVELS name (string, original behavior) or an
    // inline {evaluatorOptions, moveGeneratorOptions, aiOptions} object (2026-09-13, per user request to
    // A/B-test one-off search-depth tweaks -- e.g. a wider round-3/4 roundOverrides -- without having to
    // register a throwaway entry in the shared LEVELS list for every experiment). Map keys by the raw
    // spec value either way, so two players sharing the exact same string OR the exact same object
    // reference correctly share one instance; two DIFFERENT inline objects (even with identical content)
    // each get their own instance, which is harmless (just a little redundant construction).
    const instancesByLevelName = new Map();
    for (const player of state.players) {
      const levelSpec = levelByPlayerId[player.id];
      if (!instancesByLevelName.has(levelSpec)) {
        const level = typeof levelSpec === 'string' ? getLevel(levelSpec) : levelSpec;
        instancesByLevelName.set(levelSpec, {
          evaluator: new Evaluator(index, evalTable, level.evaluatorOptions),
          moveGenerator: new MoveGenerator(level.moveGeneratorOptions),
          aiOptions: level.aiOptions,
        });
      }
      const lv = instancesByLevelName.get(levelSpec);
      aiPlayersByPlayerId[player.id] = new AIPlayer(index, lv.moveGenerator, lv.evaluator, simulator, lv.aiOptions);
    }
  } else {
    for (const player of state.players) {
      aiPlayersByPlayerId[player.id] = new AIPlayer(index, moveGenerator, evaluator, simulator, aiOptions);
    }
  }

  const recorder = createGameRecorder(state, index);
  try {

  turnFlow.startRound(state);

  // Tracks "has this player already placed their die for the turn that's still open" across repeated
  // TURN dispatches to the same playerId (getNextTurn returns the same player again whenever their
  // endTurn hasn't actually succeeded yet, e.g. blocked by RESOURCE_TOTAL_LIMIT) -- reset once a
  // different player becomes current, or once this player's turn actually ends. See driveTurn's own doc.
  let openTurnPlayerId = null;
  let openTurnHasPlacedDie = false;
  const MAX_ITERATIONS = 2000; // safety valve
  let iterations = 0;
  while (state.phase !== 'GAME_END' && iterations < MAX_ITERATIONS) {
    iterations++;
    const next = turnFlow.getNextTurn(state);
    if (next.type === 'ROUND_OVER') {
      // Defensive fallback (see createGameRecorder's round1EndCaptured comment) -- not expected to fire in practice.
      turnFlow.endRound(state, index);
      if (state.phase !== 'GAME_END') turnFlow.startRound(state);
      openTurnPlayerId = null;
      continue;
    }
    if (next.type === 'ONBOARDING_NEEDED') {
      if (synergyTable2) {
        driveSmartOnboarding(state, index, next.playerId, synergyTable2, moveGenerator, simulator);
      } else {
        driveOnboarding(state, index, next.playerId, evaluator);
      }
      continue;
    }
    // next.type === 'TURN'
    const roundBeforeTurn = state.round;
    const initialHasPlacedDie = next.playerId === openTurnPlayerId ? openTurnHasPlacedDie : false;
    const moves = driveTurn(state, index, next.playerId, aiPlayersByPlayerId[next.playerId], initialHasPlacedDie);
    const endedTurn = moves.some((m) => m.move.type === 'END_TURN' && m.result.success);
    if (endedTurn || state.round > roundBeforeTurn) {
      openTurnPlayerId = null;
    } else {
      openTurnPlayerId = next.playerId;
      // See driveTurn's own PLACE_WILDCARD_DIE comment above -- same fix, needed here too since this is
      // a SEPARATE recomputation of the same "did this still-open turn place a die" fact.
      openTurnHasPlacedDie = initialHasPlacedDie || moves.some((m) => (m.move.type === 'PLACE_DIE' || m.move.type === 'PLACE_WILDCARD_DIE' || m.move.type === 'PLACE_DICE_GROUP' || m.move.type === 'PASS_DIE') && m.result.success);
    }
    recorder.afterTurn(next.playerId, roundBeforeTurn, moves);
  }

  return { state, ...recorder.finish() };

  } finally {
    recorder.stop();
  }
}

/**
 * Plays one full game using a DIFFERENT Evaluator per seat -- e.g. tools/ga_train.js's genetic-algorithm
 * training, where every seat is a distinct individual (2026-08-27, per user request: "完全ランダムウォー
 * クから第一世代第二世代という風に進化させていく方式でAIを作りたい"). Otherwise identical machinery to
 * playGame (same setupGame/driveOnboarding/driveTurn, same round-dispatch loop) -- deliberately skips
 * every piece of per-card/per-round history bookkeeping playGame collects for AI.DATA.xlsx reporting,
 * since fitness only needs the final scoreByPlayerId/rankByPlayerId; collecting the full history for
 * potentially thousands of training games per run would be pure overhead nobody reads.
 *
 * @param {Object<string, {score: function}>} evaluatorByPlayerId - one Evaluator (or RandomEvaluator, see
 *   random-evaluator.js) instance per seat.
 * @param {import('./move-generator').MoveGenerator} [moveGenerator] - shared across every seat (stateless
 *   given no policy options); a fresh default instance is created if omitted.
 * @param {Function} [resourceCardPicker] - passed straight through to setupGame (see its own doc) --
 *   e.g. smart-onboarding.js#pickResourceCards for "AI LV4". Omitted by every caller that hasn't opted
 *   into smart onboarding yet, which keeps the original random resource-card pick.
 * @param {Object} [synergyTable2] - game.xlsx's 評価値_JOB sheet (see con-job-synergy.js's
 *   buildConJobSynergyTable). When provided, JOB draft + CON face choice use
 *   driveSmartOnboarding/smart-onboarding.js's pickJob/pickConFace instead of driveOnboarding's uniform
 *   random pick -- "AI LV4"'s own JOB/CON selection. Omitted by every caller that hasn't opted in yet.
 * @param {Object} [aiOptions] - passed straight through to every seat's own AIPlayer constructor
 *   (2026-09-17, per user request to train the eval table against a specific level's own full search --
 *   e.g. "AI LV5"'s {lookaheadExtraTurns:2, beamWidth:3, crossRoundLookahead:true, ...} -- instead of
 *   always the bare no-options/no-lookahead AIPlayer every prior caller relied on). Omitted (undefined)
 *   by every existing caller, which keeps this byte-for-byte the original plain-1-ply behavior -- see
 *   ai-player.js's own constructor doc for what an empty options object defaults to.
 * @param {boolean} [recordHistory] - (2026-10-30, for the 進化AI's own AIDATA workbook, see
 *   tools/ai_data_aggregate.js) also collect playGame's historyByPlayerId/roundDetailByPlayerId/
 *   activationCounts (createGameRecorder) and return them too. Omitted by every older caller.
 * @returns {{state: GameState, scoreByPlayerId: Object<string,number>, rankByPlayerId: Object<string,number>}}
 */
function playGameForFitness(seed, playerNames, index, evaluatorByPlayerId, moveGenerator, resourceCardPicker, synergyTable2, aiOptions, recordHistory) {
  const { Simulator } = require('./simulator');
  const { AIPlayer } = require('./ai-player');
  const { MoveGenerator } = require('./move-generator');

  const sharedMoveGenerator = moveGenerator || new MoveGenerator();
  const simulator = new Simulator();
  // evaluator=null: setupGame/driveOnboarding accept it purely for API symmetry with playGame -- neither
  // actually reads it today (onboarding is pure RNG, see this file's own top doc), so null is safe here.
  const state = setupGame(seed, playerNames, index, null, resourceCardPicker);
  const aiPlayersByPlayerId = {};
  for (const player of state.players) {
    aiPlayersByPlayerId[player.id] = new AIPlayer(index, sharedMoveGenerator, evaluatorByPlayerId[player.id], simulator, aiOptions);
  }

  // Same call playGame makes before its own loop -- without startRound, state.round/phase never leave
  // their pre-game defaults. (dealJobPool now happens inside setupGame itself, before resource-card
  // dealing -- see its own doc; calling it again here would silently re-shuffle the pool a 2nd time.)
  const recorder = recordHistory ? createGameRecorder(state, index) : null;
  try {
  turnFlow.startRound(state);

  let openTurnPlayerId = null;
  let openTurnHasPlacedDie = false;
  const MAX_ITERATIONS = 2000; // safety valve, same as playGame's own
  let iterations = 0;
  while (state.phase !== 'GAME_END' && iterations < MAX_ITERATIONS) {
    iterations++;
    const next = turnFlow.getNextTurn(state);
    if (next.type === 'ROUND_OVER') {
      turnFlow.endRound(state, index);
      if (state.phase !== 'GAME_END') turnFlow.startRound(state);
      openTurnPlayerId = null;
      continue;
    }
    if (next.type === 'ONBOARDING_NEEDED') {
      if (synergyTable2) {
        driveSmartOnboarding(state, index, next.playerId, synergyTable2, sharedMoveGenerator, simulator);
      } else {
        driveOnboarding(state, index, next.playerId, null);
      }
      continue;
    }
    const roundBeforeTurn = state.round;
    const initialHasPlacedDie = next.playerId === openTurnPlayerId ? openTurnHasPlacedDie : false;
    const moves = driveTurn(state, index, next.playerId, aiPlayersByPlayerId[next.playerId], initialHasPlacedDie);
    const endedTurn = moves.some((m) => m.move.type === 'END_TURN' && m.result.success);
    if (endedTurn || state.round > roundBeforeTurn) {
      openTurnPlayerId = null;
    } else {
      openTurnPlayerId = next.playerId;
      openTurnHasPlacedDie = initialHasPlacedDie || moves.some((m) => (m.move.type === 'PLACE_DIE' || m.move.type === 'PLACE_WILDCARD_DIE' || m.move.type === 'PLACE_DICE_GROUP' || m.move.type === 'PASS_DIE') && m.result.success);
    }
    if (recorder) recorder.afterTurn(next.playerId, roundBeforeTurn, moves);
  }

  const rankings = scoring.rankPlayers(state, index);
  const scoreByPlayerId = {};
  const rankByPlayerId = {};
  rankings.forEach((r, i) => { scoreByPlayerId[r.playerId] = r.score; rankByPlayerId[r.playerId] = i + 1; });
  // qstScoreByPlayerId (2026-08-27, for tools/ga_report_top.js's per-genome breakdown): VP actually
  // gained from QST's rank-based rewards, same field playGame exposes -- see its own doc on
  // state.qstRewardsGranted (always populated by GAME_END). scoreByPlayerId already includes this; it's
  // surfaced separately here purely so a caller can report "素点"(score-qstScore)/QST/合計(score) apart,
  // matching tools/ai_data_report.js's existing 平均得点/QST平均得点 split.
  const qstScoreByPlayerId = state.qstRewardsGranted || {};
  return { state, scoreByPlayerId, rankByPlayerId, qstScoreByPlayerId, ...(recorder ? recorder.finish() : {}) };
  } finally {
    if (recorder) recorder.stop();
  }
}

module.exports = { setupGame, driveOnboarding, driveSmartOnboarding, driveTurn, createGameRecorder, playGame, playGameForFitness, AREA_CARD_BY_MAP };

})();
