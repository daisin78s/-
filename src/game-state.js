(function () {
/**
 * GameState: the single mutable runtime state object for a game of Dice WP.
 * No DOM dependency. Pure data + factory/clone helpers -- no game rules here.
 * Game rules live in CommandBuilder/Executor (not yet implemented), which
 * read static card definitions from the loaded data (data/game.json) by ID
 * and only write into the *runtime* fields modeled here (location, tapped
 * state, resource counts, dice, log, ...). Static card fields (COST, DSL
 * strings, VP, DICE threshold, ...) are never copied into GameState.
 *
 * Design assumptions carried over from the "Undo/セーブ/ログ" spec:
 *  - The whole GameState must be snapshot-able and restorable (undo checkpoints
 *    are "just before rolling color dice" and "just before rolling white dice").
 *  - The action log alone must be enough to replay/reconstruct a game.
 *  - Every physical card in the game is unique (only one copy of e.g. "A001"
 *    exists across all decks/shops/players), so a card's base ID can serve as
 *    its stable identity even as it flips from tier A to tier B ("upgrade").
 */

'use strict';

const { createRng } = require('./rng');

// ---------------------------------------------------------------------------
// Card identity helpers
// ---------------------------------------------------------------------------

/**
 * Splits a data-sheet card ID into its physical identity and tier letter.
 * Tiered cards (A/B/C/CON/JOB decks) are named e.g. "A001A" / "A001B" -- two rows
 * in the data that represent the *same physical card*, face-up on tier A or
 * flipped to tier B. Non-tiered cards (M, RESOURCE) have no trailing
 * letter after the digits and are returned with tier: null.
 *
 * splitCardId('A001A') -> { physicalId: 'A001', tier: 'A' }
 * splitCardId('CON002B') -> { physicalId: 'CON002', tier: 'B' }
 * splitCardId('M001') -> { physicalId: 'M001', tier: null }
 * splitCardId('JOB001A') -> { physicalId: 'JOB001', tier: 'A' } // JOB (2026-10-11 redesign, per user
 *   spec: "単にランダムに出てくる 表裏を選べない") -- JOB001A/JOB001B are the SAME physical draft slot's
 *   2 abilities; dealJobPool always deals all 6 physical slots, each showing a randomly-chosen face
 *   (the player never sees/picks between a slot's own A/B, unlike CON's own trigger-based flip)
 *
 * @param {string} cardId
 * @returns {{physicalId: string, tier: string|null}}
 */
function splitCardId(cardId) {
  const m = /^(.*\d)([A-Z])$/.exec(cardId);
  if (!m) return { physicalId: cardId, tier: null };
  return { physicalId: m[1], tier: m[2] };
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} DieState
 * @property {string} id            - stable within the current round only
 * @property {'COLOR'|'WHITE'} kind
 * @property {number|null} value    - null until rolled this round
 * @property {string|null} placedMapId - MAP id this die currently occupies, or null if in hand
 * @property {boolean} placeAnywhereThisTurn - set by GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN)
 *   (e.g. B001A's TAP). Cleared at TURNEND. NOTE (2026-07-29): board.js's placeDice() does not yet
 *   honor this flag to bypass the SLOT_OCCUPIED check -- doing so properly requires deciding whether
 *   a slot can hold more than one die at once, which isn't settled (see [[project-dice-wp]]'s open
 *   gaps). The flag is tracked so that decision doesn't also require a GameState shape change later.
 * @property {boolean} passed - set by board.passDie (2026-08-03, per user feedback: "色ダイスを置けな
 *   い時、または起きたくない時ラウンドをパスする手段がありません") when the player declines to place
 *   this die at all this round, instead of being forced to keep facing "is there a legal slot" every
 *   time turn-flow.getNextTurn cycles back to them. Excluded from turn-flow's "still needs an action"
 *   checks the same way placedMapId!==null is, but NOT from endRound's "unused color die -> 3K" rule
 *   (a passed die is exactly as unused as a genuinely-unplaceable one) -- see turn-flow.js's own
 *   comments. Reset to false at round end, same lifetime as placedMapId.
 * @property {boolean} valueChangedThisTurn - set by executor.runSetDiceAny/runSetDieValue/
 *   runChangeDieValue (2026-08-18, per user report: 道化/JOB003's "ダイス目を変える" combined with its
 *   own GRANT_PLACE_ANYWHERE let a player freely conjure whatever value was needed to stack onto their
 *   own already-placed die at 王宮/元老院, summing buildValue -- e.g. a real die showing 3 plus a
 *   JOB003-set 4 reaching a monument's DICE>=7 threshold using what's really only 1 fresh placement.
 *   Especially severe once JOB003 became unlimited-use/no-tap -- see board.useBareTapAbility's own doc.
 *   board.placeDice reads this to block exactly that combo (changed value + stacking onto the SAME
 *   player's own die, at those 2 maps specifically) while leaving every other GRANT_PLACE_ANYWHERE use
 *   untouched, including the legitimate multi-turn castle-investment pattern with a naturally-rolled
 *   die. Cleared at TURNEND, same lifetime as placeAnywhereThisTurn just above.
 * @property {number|null} valueBeforeChangeThisTurn - the die's own value right before the FIRST
 *   SET_DICE_ANY/SET_DIE_VALUE/CHANGE_DIE_VALUE change this turn (2026-08-24, per user request: "すべ
 *   てのダイス目変更はターン終了時に変えた目が元に戻る"). executor.applyTurnEnd restores die.value
 *   from this if the die is still unplaced at that point -- a die actually placed this turn keeps
 *   showing its changed value, since the slot's own occupant record already holds an independent copy
 *   of it (see board.placeDice's own `value: die.value` snapshot), untouched by whatever this live Die
 *   object does afterward. null whenever valueChangedThisTurn is false.
 * @property {boolean} isWildcardThisTurn - set by SET_WILDCARD(THIS_DICE,THIS_TURN) (B001B's TAP,
 *   2026-10-19) -- grants THIS ONE die the same ☆ treatment JOB003/道化's hasWildcardDice gives every
 *   die a 道化 player owns (ignores value-match entirely, must be placed solo via board.placeWildcardDie,
 *   never board.placeDice/placeDiceGroup). Cleared at TURNEND, same lifetime as placeAnywhereThisTurn.
 */

/**
 * @param {string} id
 * @param {'COLOR'|'WHITE'} kind
 * @returns {DieState}
 */
function createDie(id, kind) {
  return { id, kind, value: null, placedMapId: null, placeAnywhereThisTurn: false, passed: false, valueChangedThisTurn: false, valueBeforeChangeThisTurn: null, isWildcardThisTurn: false };
}

/**
 * @typedef {Object} PlayerState
 * @property {string} id
 * @property {string} name
 * @property {string|null} jobCardId      - e.g. "JOB003A", chosen during round-1 onboarding
 * @property {string|null} conPhysicalId  - e.g. "CON002", the CON card dealt to this player
 * @property {'A'|'B'|null} conFace       - which face of the CON card was chosen (once, at onboarding)
 * @property {Object<string, number>} resources - keys: K, A, B, C, Z, VP, BZ (only positive/zero counts; BZ is spent immediately so usually stays 0)
 * @property {DieState[]} dice            - both COLOR and WHITE dice owned by this player this round
 * @property {number} colorDiceCap        - 5, kept here in case a card ever modifies it
 * @property {number} whiteDiceCap        - 5
 * @property {string[]} ownedCardPhysicalIds - physicalIds of cards this player has built/acquired (see GameState.cards for face/tapped)
 * @property {number} startOrderValue     - set during setup, used once to compute turn order
 * @property {Object<string, boolean>} freeActionTaps - tap flags per FREE_ACTION_IDS entry (confirmed
 *   2026-07-29). A/B/C/Z->K have no usage limit at all (confirmed by the user: "回数制限ありません") and
 *   never set their own entries here; those entries stay permanently false and are unused by
 *   executor.tryFreeAction. Usage-fee collection used to be the one exception gated by this (once per
 *   round, shared across every map) but that was reversed 2026-08-06 (per user feedback: "使用料回収は
 *   未回収の使用料がある限り何回でも使えるようにかえてください") -- collectUsageFee no longer reads or
 *   writes freeActionTaps at all, gated purely by each map's own accumulatedFee instead (see its own doc).
 *   (2026-08-07: wD->2K, formerly a 6th entry here, was abolished per user request -- see
 *   FREE_ACTION_IDS' own doc.)
 * @property {Object<string, boolean>} freeActionAutoMode - per FREE_ACTION_IDS entry: true ("オート") =
 *   auto-fire when usable, false ("マニュアル") = wait for the player. Defaults to false (manual) for
 *   every entry (confirmed 2026-07-29 -- all free actions default to manual); player-adjustable
 *   during play. The auto-fire trigger condition itself is not yet designed (see
 *   [[project-dice-wp-flow-spec]]) -- this only stores the current setting.
 * @property {Object<string, boolean>} cardAutoModeOverrides - sparse map, physicalId -> true/false,
 *   present only once the player has changed a card's TAP ability away from its data-sheet AUTO
 *   column default ("A"/"M", see [[project-dice-wp-flow-spec]]). Absence means "use the card's
 *   default" -- look it up via data, don't assume false. Player-adjustable during play (confirmed
 *   2026-07-29).
 * @property {string} color - one of PLAYER_COLORS, assigned by player order at game creation
 *   (confirmed 2026-07-29, provisional per the user: "暫定です後で変わるかも"). Purely an identity
 *   label (dice/pieces are this player's color) -- game logic keys everything off `id`, never color.
 * @property {string[]} blockedBuildCategoriesThisTurn - BUILD categories (e.g. "M") this player may not
 *   build this turn, set by DSL's BLOCK_BUILD(category,THIS_TURN) (confirmed 2026-08-04: using JOB004's
 *   TAP CHANGE(3K,2BZ) blocks building a monument for the rest of that turn). Turn-scoped like
 *   GRANT_PLACE_ANYWHERE's THIS_TURN flag -- reset in executor.applyTurnEnd.
 * @property {number} monumentDiceDiscountThisTurn - lowers a monument's own DICE threshold (e.g. ">=12")
 *   by this much when board.getBuildCandidates checks category "M", set by DSL's
 *   MONUMENT_DICE_DISCOUNT(n,THIS_TURN) (2026-08-18, JOB007/密使's revised TAP). Sums if granted more
 *   than once in the same turn (no card does today, but nothing stops a future one). Turn-scoped, same
 *   reset point as blockedBuildCategoriesThisTurn above.
 * @property {{mapId:string, amount:number, resource?:string}|null} pendingFee - set by board.placeDice/placeDiceGroup
 *   (2026-08-04, fixing a gap where accumulatedFee was never actually charged) when this player places on
 *   a MAP whose feeOwnerId is someone else, amount coming straight from that AREA row's own `fee` column
 *   (2026-08-30 -- previously a flat per-tier constant, board.js's own USAGE_FEE_BY_TIER, but the
 *   spreadsheet turned out to have real per-AREA exceptions -- see board.wouldOweFee's own doc; confirmed:
 *   "持ち主自身が使う場合は使用料なし"). Resolved at this same TURNEND (confirmed:
 *   "使用料はTURNEND時に支払い（払えなければフリーアクションで変換 or 巻き戻し）") -- same
 *   gate-then-mutate pattern as RESOURCE_TOTAL_LIMIT: executor.canEndTurn blocks TURNEND while unpayable,
 *   executor.applyTurnEnd deducts K from the player and adds it to the map's accumulatedFee, then clears
 *   this back to null. At most one is ever pending at a time ("1ターン=ダイス1個の配置" means at most one
 *   placement per turn); Undo clears it for free since it's plain GameState.
 * @property {number} bardEmblemUnitsGranted - 神官/JOB008's own watermark (2026-08-17, replacing its
 *   old live VP_MODIFIER(TOTAL_EMBLEM_COUNT) formula per user request: "エンブレムが3個増えるごとにターン
 *   終了時1VPとZを得る"): how many complete 3-emblem groups this player has already been credited for.
 *   Checked/incremented once per TURNEND (see turn-flow.grantBardBonusIfEarned) -- floor(current
 *   TOTAL_EMBLEM_COUNT / 3) minus this value is how many new units to grant (1VP+1Z each) right now.
 *   Irrelevant for a player without 神官 (stays 0, never read).
 * @property {number} orphanageVpGained - 孤児院(MAP010)-only, reporting use only, no gameplay effect
 *   (2026-08-28, replacing the old per-map MapState.changeVpUses/changeVpTotal this player's own live
 *   board-tile "平均XVP" display used to read -- removed per user request, "孤児院LV2に出てくるアイコン
 *   の平均点は不要です", in favor of tools/ai_data_report.js's own AIDATA.xlsx ABCM-sheet column for
 *   A201A/A201B, "孤児院の支配LV1/LV2"): cumulative VP THIS player has personally been granted by 孤児院's
 *   own CHANGE(...,VP,...) ACTION, at either tier (AREA010B's CHANGE(3K,3VP) or AREA010C's
 *   CHANGE(K,VP,5)), for the whole game. See board.placeDice's own doc for where this is updated.
 * @property {boolean|null} trainingGroundDominationOk - 訓練場の支配(A202A/A202B)'s own watermark
 *   (2026-09-17, per user bug report: watching AI LV5, it acquired 訓練場の支配 while under evaluator.js's
 *   own TRAINING_GROUND_DOMINATION_PENALTY color-dice-count threshold, then never actually placed on 訓練
 *   場 again to raise its own dice count past that threshold -- the exact same -1000 penalty that
 *   (correctly) discourages ACQUIRING the card once already past the threshold was *also* re-firing on
 *   every later evaluation of the resulting, already-past-threshold state, making the very payoff the
 *   card exists for look like a mistake). null until A202A is actually built (see
 *   board.resolveBuildNew's own doc for where this gets set, once, from that exact moment's own color-dice
 *   count) -- true if acquired while still under the threshold ("worth it," matches the user's own "ダイ
 *   ス3こ...その後ダイスを増やすようにする"), false if acquired at/past it (an edge case that shouldn't
 *   normally happen given the same threshold already discourages the acquisition itself, but kept
 *   consistent with the pre-existing penalty if it ever does). Never re-derived from the player's current
 *   dice count afterward -- see evaluator.js's own doc for why a live re-check defeats the card's entire
 *   purpose. Survives the A202A->A202B upgrade unchanged (same physical card, not a new acquisition).
 * @property {{round: number, type: 'ACQUIRE'|'LEVELUP'|'DONATE', faceId: string}[]} lifeStoryLog -
 *   chronological record of notable events for this player, for the game-end "人生の歩み" (life story)
 *   narrative screen shown to the winner before achievement-unlock popups (2026-10-19, per user request).
 *   ACQUIRE/LEVELUP: faceId is candidate.faceId / candidate.toFaceId (the face actually reached, same
 *   convention every other build-candidate consumer already uses), appended once per successful
 *   board.resolveBuild call (both resolveBuildNew and resolveUpgrade), covering every path a build can
 *   come from (AREA action, bare TAP, QST reward) uniformly, same as that function's own existing role as
 *   the single commit choke point. DONATE: 孤児院(AREA010B/C)'s own CHANGE(...,VP,...) action, faceId is
 *   the MAP id (not a card face) -- same event PlayerState.orphanageVpGained already tracks as a running
 *   total, only via board.placeDice's solo path (see that field's own doc on why group/wildcard
 *   placement was never covered either). Never read mid-game -- purely a presentation log, not consulted
 *   by any rule.
 */

/** Fixed palette, assigned in player order (player 1 = PINK, ...). Provisional -- see PlayerState.color. */
const PLAYER_COLORS = ['PINK', 'PURPLE', 'GREEN', 'ORANGE'];

/** Free-action IDs, see PlayerState.freeActionTaps. FEE_COLLECT is no longer one of these (2026-08-06,
 * see freeActionTaps' own doc) -- collectUsageFee never reads/writes freeActionTaps at all now. wD_K
 * (wD->2K) was removed (2026-08-07, per user request: "wD→２Kのフリーアクション廃止します") -- white dice
 * no longer have any free-action conversion to K at all; they're still spent via card/AREA effects and
 * still auto-overflow to 2K past the 5-die cap (an unrelated, always-on rule -- see executor.js's
 * grantOneDie, not a free action and not touched by this removal). */
const FREE_ACTION_IDS = ['A_K', 'B_K', 'C_K', 'Z_K'];

/** How many color dice every player starts the game holding (setup step 3, see setup.rollInitialColorDice).
 * Extracted as a shared constant 2026-08-11 because executor.js's EXTRA_D_PLUS_ABC_COUNT metric ("追加色
 * ダイス" = however many color dice a player has gained BEYOND their starting hand) has to subtract exactly
 * this number -- with colorDiceCap at 5, that metric's range is 0..2. Two copies of "3" that must agree is
 * the kind of thing that silently drifts, so both read this one. */
const INITIAL_COLOR_DICE = 3;

/**
 * @param {string} id
 * @param {string} name
 * @param {string|null} [color] - see PLAYER_COLORS; optional since most callers (tests, anything
 *   not building a real game) don't care about display identity
 * @returns {PlayerState}
 */
function createPlayer(id, name, color = null) {
  const freeActionTaps = {};
  const freeActionAutoMode = {};
  for (const actionId of FREE_ACTION_IDS) {
    freeActionTaps[actionId] = false;
    freeActionAutoMode[actionId] = false;
  }
  return {
    id,
    name,
    color,
    jobCardId: null,
    conPhysicalId: null,
    conFace: null,
    resources: { K: 0, A: 0, B: 0, C: 0, Z: 0, VP: 0, BZ: 0 },
    dice: [],
    colorDiceCap: 5,
    whiteDiceCap: 5,
    freeActionAutoMode,
    cardAutoModeOverrides: {},
    ownedCardPhysicalIds: [],
    startOrderValue: 0,
    freeActionTaps,
    blockedBuildCategoriesThisTurn: [],
    monumentDiceDiscountThisTurn: 0,
    pendingFee: null,
    feePaymentChoice: null, // 使用料の払い方を選んだ物(色資源の色 'A'/'B'/'C'、wDのダイスid)。画面かAIがターン終了の直前に置く (2026-12-30)
    bardEmblemUnitsGranted: 0,
    orphanageVpGained: 0,
    trainingGroundDominationOk: null,
    lifeStoryLog: [],
  };
}

/**
 * @typedef {Object} CardInstanceState
 * @property {string} physicalId       - stable identity, e.g. "A001"
 * @property {string} currentFaceId    - the data-sheet row currently active, e.g. "A001A" or "A001B"
 * @property {string|null} ownerId     - null while sitting in a deck/shop, set once built/acquired
 * @property {boolean} tapped
 * @property {number|null} buildValueOverride - set by executor.runSetDieValue/runChangeDieValue/
 *   runMonumentChangeDieValue when a player targets THIS card (context.chosenCardPhysicalId) instead of
 *   a real die (2026-08-25, per user request: "カードのダイス目も変えられるようにしたい") -- only ever
 *   meaningful for a card whose own TAP resolves to a bare BUILD(...,N) with a literal N baked into the
 *   DSL text (見えるembedded example: 始まりの兆し=1, 終わりの兆し=6/12, 移ろいの兆し=4/9 -- see
 *   executor.cardOwnFixedBuildValue's own doc for how that's detected generically, not by card id).
 *   board.useBareTapAbility reads this (via resolveProgramOrBuild's own override param) in place of the
 *   DSL's own literal N the next time this card's own TAP resolves a BUILD. Cleared unconditionally for
 *   every card at TURNEND (executor.applyTurnEnd) -- same "use it this turn or lose it" lifetime as an
 *   unplaced die's own value change, though unlike a die there's no "already resolved, keep forever"
 *   case to preserve: nothing ever reads a card's override again after its own TAP actually runs (the
 *   card is tapped by then), so clearing it unconditionally is simplest and has no observable difference
 *   from a "keep it if used" rule.
 */

/**
 * @param {string} faceCardId - the card's starting face, e.g. "A001A" or "M001"
 * @returns {CardInstanceState}
 */
function createCardInstance(faceCardId) {
  const { physicalId } = splitCardId(faceCardId);
  // paidChoiceResource (2026-10-15, for M405/巨大石像's "15A/15B/15C" choice COST -- see
  // command-builder.isChoiceCost/board.resolveBuildNew's own docs): which resource ('A'/'B'/'C') was
  // actually spent to pay a choice-cost card's COST, recorded at build time. Stays null for every
  // ordinary card (a fixed, non-choice COST never needs it) -- only read by
  // executor.emblemCountsForRow to resolve a "/N" conditional EMBLEM_A/B/C value.
  return { physicalId, currentFaceId: faceCardId, ownerId: null, tapped: false, buildValueOverride: null, paidChoiceResource: null };
}

/**
 * @typedef {Object} MapState
 * @property {string} mapId            - e.g. "MAP003"
 * @property {string} currentAreaId    - e.g. "AREA003A", flips via ONCE's "MAP{n}.CURRENT_AREA=..." assignment
 * @property {SlotDie[][]} slots       - length matches the active AREA's SLOT1..SLOT6 (see notes below).
 *   Each position holds an *array* of occupants, but never more than 1 real one (2026-08-21, per user
 *   request, replacing the earlier "stacking" model: a slot's array shape is kept only for a uniform
 *   empty-vs-occupied check, not because 2+ dice can ever coexist there). GRANT_PLACE_ANYWHERE
 *   (THIS_DICE,THIS_TURN) and JOB003/道化's ☆ forced-fallback are the only ways a die can join an
 *   *already-occupied* slot -- doing so EVICTS whatever was there instead of stacking onto it (see
 *   board.js's evictSlotOccupants/placeDice/placeWildcardDie/placeDiceGroup).
 * @property {number} accumulatedFee   - fee owed to the tier-B/C owner, collected via the FEE_COLLECT free action
 * @property {string|null} accumulatedFeeResource - what accumulatedFee is counted in (2026-11-09: 'K'/'A'/'B'/'C',
 *   from the AREA row's fee column, see board.parseFee); null/absent = K (states saved before that change)
 * @property {string|null} feeOwnerId  - the player who built/upgraded the card that last flipped this
 *   map's tier (set whenever a "MAP{n}.CURRENT_AREA=..." assignment runs, in the context of whoever
 *   triggered it) -- only this player may collect accumulatedFee. Tier-A maps have no owner (no fee).
 * @property {{playerId:string, seq:number}[]} discardedTurnOrderEntries - 2026-08-21, per user request:
 *   when a die gets evicted here (see `slots` above), its own {playerId, seq} is preserved here (only if
 *   it was itself countsForTurnOrder -- see SlotDie's own doc) so it keeps influencing next round's
 *   turn order even though it no longer physically occupies a slot -- see board.js's
 *   evictSlotOccupants and turn-flow.js's computeNextRoundTurnOrder, the only reader (and only for the
 *   castle specifically, since that's the only map turn order is ever computed from). The evicted die's
 *   own Die object is untouched (its placedMapId still points here), so turn-flow.endRound()'s normal
 *   per-die COLOR-return/WHITE-discard logic picks it up exactly as if it were still genuinely placed --
 *   nothing else needs to know this array exists. Reset to [] every round in endRound(), alongside
 *   `slots`.
 */

/**
 * @typedef {Object} SlotDie
 * @property {string} playerId
 * @property {string} dieId
 * @property {number} value
 * @property {number} seq              - state.placementSeq at the moment this die was placed (global
 *   monotonic order, used e.g. to find each player's *last* placement on the castle for next-round
 *   turn-order -- see [[project-dice-wp-flow-spec]])
 * @property {boolean} countsForTurnOrder - false if this placement only succeeded because of
 *   GRANT_PLACE_ANYWHERE overriding an otherwise-illegal (occupied) slot, or JOB003/道化's ☆ forced-
 *   fallback (confirmed: such placements are excluded from the castle's next-turn-order calculation) --
 *   or if the underlying die is kind WHITE, unconditionally (2026-08-29, per user spec: "スタプレ順に影響
 *   するのは色ダイスのみ wDはいかなる場合も影響しない"). True for every other placement. See
 *   MapState.discardedTurnOrderEntries' own doc for what happens to this value once a die carrying it
 *   gets evicted by a later placement.
 */

/**
 * @param {string} mapId
 * @param {string} initialAreaId
 * @returns {MapState}
 */
function createMapState(mapId, initialAreaId) {
  return {
    mapId, currentAreaId: initialAreaId, slots: [], accumulatedFee: 0, accumulatedFeeResource: null, accumulatedFeeParts: null, accumulatedFeeDice: [], feeOwnerId: null, discardedTurnOrderEntries: [],
    // 異端者/JOB006B (2026-10-12) -- playerId of whoever most recently self-charged into accumulatedFee
    // via board.chargeHereticFee, or null if the current accumulatedFee (if any) isn't from that ability.
    // Checked/cleared by executor.runSetCurrentArea: if a NEW real owner turns out to be this same player,
    // their own banked fee is discarded instead of staying collectible -- see that function's own doc.
    hereticBankerId: null,
  };
}

/**
 * @typedef {Object} ShopDeckState
 * @property {string[]} drawPile - faceIds waiting to be revealed, draw order fixed at shuffle time
 * @property {Object<string, string|null>} slots - keyed by the SHOP-sheet position ID (e.g. "SHOP101"),
 *   value is the faceId currently displayed there or null = empty, awaiting TURNEND restock.
 *   Keying by SHOP-ID (rather than a plain array index) lets the position's own static build
 *   requirements (SHOP sheet's DICE_MIN/DICE_MAX, ROUND_MIN/ROUND_MAX) be looked up directly by
 *   the same key, independent of which card (any color, for the shared "normal card" shop) sits there.
 */

/**
 * @param {string[]} drawPile
 * @param {string[]} slotIds - SHOP-sheet position IDs this deck fills, e.g. ["SHOP101", ..., "SHOP106"]
 * @returns {ShopDeckState}
 */
function createShopDeck(drawPile, slotIds) {
  const slots = {};
  for (const id of slotIds) slots[id] = null;
  return { drawPile: drawPile.slice(), slots };
}

/**
 * @typedef {Object} PendingChoice
 * @property {string} id
 * @property {string} playerId
 * @property {string} kind        - e.g. "WARNING_CONFIRM", "SELECT_BUILD_TARGET", "SELECT_DIE_VALUE"
 * @property {Object} context     - kind-specific payload (candidates, source command, ...)
 */

/**
 * @typedef {Object} LogEntry
 * @property {number} seq
 * @property {string} playerId
 * @property {string} event       - e.g. "PLACE_DICE", "BUILD", "GET", "TURNEND"
 * @property {Object} detail      - event-specific payload, enough to replay this step
 */

/**
 * @typedef {Object} GameState
 * @property {{seed: string, state: number}} rng - the LIVE mulberry32 RNG state (see rng.js), not
 *   just a record of the seed -- every random draw in the game (dice rolls, shuffles) mutates
 *   `rng.state` in place via rng.js's next()/rollDie()/shuffle(state.rng, ...), so this must be part
 *   of the save/undo snapshot for exact replay. `seed` is kept alongside only for reference/debugging.
 * @property {'SETUP'|'ONBOARDING'|'ROUND'|'GAME_END'} phase
 * @property {number} round              - 1..4
 * @property {string[]} turnOrder        - player ids, current round's order
 * @property {number} currentPlayerIndex - index into turnOrder
 * @property {PlayerState[]} players
 * @property {Object<string, MapState>} maps        - keyed by mapId ("MAP001".."MAP010")
 * @property {Object<string, ShopDeckState>} shops   - keys:
 *   "M" - drawPile of the 12 base monuments (M001-012), fills SHOP001-006. M401-403 are excluded --
 *     they only ever surface via "SPECIAL"'s own wave 3 (see below).
 *   "NORMAL" - drawPile is a single shuffled pool of all 18 cards (A001-006 + B001-006 + C001-006
 *     mixed together), fills SHOP101-106; any color can land in any slot
 *   "SPECIAL" - fills SHOP201-203 (2026-08-24 rework, replacing the old fixed-3-card/round-2-gated
 *     design): drawPile is 3 waves concatenated in order -- wave 1 (A201/A202 families, 6 cards),
 *     wave 2 (A301 family, 3 cards, the former A008/B008/C008), wave 3 (M401-403, 3 monuments) -- each
 *     wave independently shuffled before concatenation. Filled immediately at game start (no round
 *     gate on visibility any more), and the ordinary FIFO restock naturally reveals each wave right as
 *     the previous one sells out (see board.restockShop/setup.prepareShops' own docs). *Purchasing*
 *     stays round-gated per-card via board.specialShopMinRound (2R/3R/4R for waves 1/2/3), independent
 *     of when a card becomes visible.
 * @property {Object<string, CardInstanceState>} cards - keyed by physicalId, covers every card in the game (deck/shop/owned)
 * @property {LogEntry[]} log
 * @property {GameState|null} undoCheckpoint - a single deep-cloned snapshot, not a stack (confirmed
 *   2026-07-29: undo is only ever meaningful back to the *most recent* pre-random-roll moment --
 *   once a further roll happens, any earlier checkpoint's window has already closed, so there's
 *   never a need for more than one). Recorded at exactly 2 kinds of moments (confirmed): just before
 *   rolling color dice, and just before rolling white dice. See src/undo.js.
 * @property {PendingChoice[]} pendingChoices
 * @property {Object<string, number>} passiveCounters - cumulative counters for PASSIVE limits that need
 *   to remember usage across separate effects. Currently EMPTY in every game: its only writer was
 *   CONVERT_LIMIT, which stopped accumulating on 2026-08-11 when that limit was corrected to a per-CHANGE
 *   cap (see executor.js's runChange). Kept as the place for a future limit's enforcement to land rather
 *   than removed and re-added later; nothing reads it today, so an empty object is the correct state.
 * @property {Object<string, true>} quests - the 3 QST cards revealed at setup (confirmed 2026-07-30:
 *   fixed for the whole game, no restock), keyed by the specific face ID that was revealed (e.g.
 *   "Q002B") -> true. QST has no in-game tier-flip the way CON/A/B/C do, so there's no need to track
 *   physicalId/currentFaceId separately the way GameState.cards does -- and (2026-08-09, rank-based
 *   rewards replacing the original claim-based design) no other per-card state either: standings are
 *   always computed fresh from current game state (see src/qst.js's rankPlayersForQuest), and rewards
 *   are granted automatically, once, at GAME_END (see src/qst.js's resolveEndGameRewards) rather than
 *   claimed by players during play, so this is purely a "which 3 cards are in play" record.
 * @property {Object<string, number>|null} qstRewardsGranted - playerId -> total VP gained from QST
 *   rewards, set exactly once by turn-flow.js's endRound right when the game reaches GAME_END (see
 *   that function's own comment); null until then. Read back by src/ai/game-runner.js to report a
 *   QST-specific average score in AI.DATA.xlsx separately from the overall (now QST-excluded) one.
 * @property {string[]} whiteOverflowEvents - playerIds, one entry per white-die overflow-to-2K
 *   conversion (executor.js's grantOneDie, whiteDiceCap=5 -- see FREE_ACTION_IDS' own comment for the
 *   underlying always-on rule) since this array was last drained. UI-only signal, not game data proper:
 *   main.js's render() drains it into a one-time warning message (2026-08-11, per user request: "白D
 *   を得たとき上限の5個を超えて得たとき...という警告文が表示されるようにしてほしい") and clears it right
 *   back to empty, the same way it reads and clears every other transient per-render notice. Nothing
 *   else in the engine reads this -- AI play (src/ai/game-runner.js) never looks at it, so leaving
 *   entries undrained between AI turns has no effect on anything but the display.
 */

/**
 * Creates a structurally-complete but empty GameState: no players, no maps,
 * no shop contents. This is the scaffolding SetupManager (not yet built) will
 * populate; it exists so CommandBuilder/Executor and their tests have a
 * concrete shape to work against.
 *
 * @param {string} seed
 * @returns {GameState}
 */
function createEmptyGameState(seed) {
  return {
    rng: { seed, ...createRng(seed) },
    phase: 'SETUP',
    round: 0,
    turnOrder: [],
    currentPlayerIndex: 0,
    placementSeq: 0, // global monotonic counter, bumped on every PLACE_DICE; see SlotDie.seq
    jobPool: [], // JOB face ids currently draftable at round-1 onboarding, see setup.dealJobPool
    players: [],
    maps: {},
    shops: {},
    extraMonumentPool: [], // M401-403, held back from every shop's own pool -- see setup.prepareShops
    specialShopRound3Discards: [], // 3R開始時に捨て札にした2Rの強化カード(画面の演出用) -- see board.discardRound2SpecialCardsAtRound3
    cards: {},
    log: [],
    undoCheckpoint: null,
    pendingChoices: [],
    passiveCounters: {},
    quests: {},
    qstRewardsGranted: null,
    whiteOverflowEvents: [],
    // CON/JOB 裏面(B面) faceIds locked for THIS game by game.xlsxの「実績解除2」(実績合計点数のしきい値)
    // -- empty by default (nothing locked), same permissive-by-default convention as every other
    // rarely-restrictive field here. Only main.js's createInitialState ever populates this with a real
    // list, and only for a genuine local game (never weekly challenge/tutorial/online -- see its own doc).
    // Checked by setup.dealJobPool (locked B face -> always deals A instead) and setup.chooseConFace
    // (locked B face -> FACE_LOCKED failure) -- 2026-10-11, per user spec.
    lockedFaceIds: [],
  };
}

/**
 * Deep clone (deepClonePlain below; same result as structuredClone for plain data). Used both for
 * undo checkpoints and for save-data serialization (GameState contains only
 * plain data -- no functions, no class instances -- by design).
 * @param {GameState} state
 * @returns {GameState}
 */
function cloneState(state) {
  return deepClonePlain(state);
}

/* カードは変わった物だけ写すコピー (2026-11-24, per user「(AIを早くする案)すべて」 -- AIの考える時間の半分ほどが盤面のコピーで、
 * その4割がカード(約60枚、ほとんどは読みの間に変わらない)だった)。AIの読みの中だけで使う(ai-player/move-generator/simulator)。
 * - cloneStateCow: カード以外はふつうの深いコピー。カードは同じ物を共有し、どちらの盤面も「まだ自分の物になっていない」と覚える。
 * - writableCard(state, id): カードを書き換える前に必ずこれで取る。共有中なら写してから返す(src/の全部の書き換えがこれを使う)。
 * - 元の盤面が「写したことの無い盤面」(本番の盤面・ふつうのコピー・元に戻した盤面)の時は、最初の1回はふつうの深いコピーにする
 *   (本番の盤面のカードは、今までどおりその場で書き換えられる)。
 * 環境変数 COW_CHECK=1 (nodeの確かめ用) では共有中のカードを凍らせ、writableCardを通らない書き換えがあればすぐエラーにする。 */
const cowOwnedCards = new WeakMap(); // state.cards -> Set(その盤面が自分の物として書き換えてよいカードのid)
const cowParents = new WeakMap(); // state.cards -> {parent: 写した元のstate.cards, version: 写した時の元の書き換え回数}
/** cloneStateCowで写したカードなら {parent, version}(写した元と、その時の元の書き換え回数)。それ以外はnull。 */
function cowParentOf(cards) {
  return (cards && cowParents.get(cards)) || null;
}
const COW_CHECK = typeof process !== 'undefined' && process.env && process.env.COW_CHECK === '1';
function cloneStateCow(state) {
  if (!state || !state.cards || !cowOwnedCards.has(state.cards)) {
    const deep = deepClonePlain(state);
    if (deep && deep.cards) cowOwnedCards.set(deep.cards, new Set(Object.keys(deep.cards)));
    return deep;
  }
  const out = {};
  for (const k in state) {
    if (k !== 'cards') { out[k] = deepClonePlain(state[k]); continue; }
    const parentCards = state.cards;
    cowOwnedCards.get(parentCards).clear(); // ここからは元の盤面のカードも共有中
    const cards = {};
    for (const id in parentCards) {
      const inst = parentCards[id];
      if (COW_CHECK && inst && typeof inst === 'object') Object.freeze(inst);
      cards[id] = inst;
    }
    cowOwnedCards.set(cards, new Set());
    // 写した時の元のカードと、その時の元の書き換え回数を覚える(executor.ownedCardRowsが、カードが変わっていなければ
    // 元の盤面の「持っているカードの一覧」を引き継ぐのに使う、2026-12-02)。
    cowParents.set(cards, { parent: parentCards, version: cardsVersionOf(parentCards) });
    out.cards = cards;
  }
  return out;
}
/* カードの書き換え回数 (2026-11-25, per user「まだありそうですか」→「すべておねがい」): 書き換える前に必ずwritableCard/putCardを通るので、そこで数える。
 * executor.ownedCardRowsが「持っているカードの一覧」を、数が変わらない間だけ使い回すのに使う。 */
const cardsVersions = new WeakMap(); // state.cards -> 書き換え回数
function cardsVersionOf(cards) {
  return cardsVersions.get(cards) || 0;
}
/** AIの読みの中の盤面(cloneStateCowで作った・写した盤面)のカードならtrue。本番の盤面(画面・setup・ストーリーが
 * writableCardを通さずに書き換えることがある)はfalse。 */
function isCowCards(cards) {
  return !!cards && cowOwnedCards.has(cards);
}
function bumpCardsVersion(cards) {
  cardsVersions.set(cards, (cardsVersions.get(cards) || 0) + 1);
}
function writableCard(state, physicalId) {
  const cards = state.cards;
  bumpCardsVersion(cards);
  const inst = cards[physicalId];
  const owned = cowOwnedCards.get(cards);
  if (!owned || !inst || owned.has(physicalId)) return inst;
  const copy = { ...inst };
  cards[physicalId] = copy;
  owned.add(physicalId);
  return copy;
}
/** 新しいカードを盤面に入れる(その盤面の物として)。 */
function putCard(state, inst) {
  bumpCardsVersion(state.cards);
  state.cards[inst.physicalId] = inst;
  const owned = cowOwnedCards.get(state.cards);
  if (owned) owned.add(inst.physicalId);
}

/** ふつうのオブジェクト・配列・値だけの深いコピー(2026-11-24, per user「1-5 効果がありそうな順番にすべてお願い」-- structuredClone
 * は何でもコピーできる分遅く、AIの読みの時間の約6割が盤面のコピーだった)。GameStateはふつうのデータだけ(上のコメント
 * のとおり)なので、結果はstructuredCloneと同じ。 */
// 2026-11-25 (per user「まだありそうですか」→「すべておねがい」): オブジェクトはまず{...v}でまとめて写し、中のオブジェクト・
// 配列だけを写し直す(1つずつ入れるより約2割速い。結果は同じ)。
function deepClonePlain(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const n = v.length;
    const a = new Array(n);
    for (let i = 0; i < n; i++) {
      const e = v[i];
      a[i] = e !== null && typeof e === 'object' ? deepClonePlain(e) : e;
    }
    return a;
  }
  const o = { ...v };
  for (const k in o) {
    const e = o[k];
    if (e !== null && typeof e === 'object') o[k] = deepClonePlain(e);
  }
  return o;
}

module.exports = {
  FREE_ACTION_IDS,
  INITIAL_COLOR_DICE,
  PLAYER_COLORS,
  splitCardId,
  createDie,
  createPlayer,
  createCardInstance,
  createMapState,
  createShopDeck,
  createEmptyGameState,
  cloneState,
  cloneStateCow,
  cowParentOf,
  writableCard,
  putCard,
  cardsVersionOf,
  isCowCards,
};

})();
