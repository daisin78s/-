(function () {
/**
 * Executor: applies lowered Commands (see src/command-builder.js) to a
 * GameState (see src/game-state.js). This module is the only place that
 * mutates GameState directly.
 *
 * Scope: resource/dice grants (which roll new dice immediately and record
 * an undo checkpoint first -- see grantOneDie), CHANGE, UNTAP(_ALL),
 * PASSIVE-rule queries (REPLACE_ADD/VP_MODIFIER/CONVERT_LIMIT/
 * MODIFY_CONVERT_VALUE), IF condition evaluation, TURNEND
 * rules (RESOURCE_LIMIT/RESOURCE_TOTAL_LIMIT/FORCE_CONVERT), MAP.CURRENT_AREA
 * assignment (which also records who owns that map's usage fee), the
 * ON(event,effect) dispatch bus, the dice-value DSLs (SET_DICE_ANY/
 * SET_DIE_VALUE/CHANGE_DIE_VALUE/GRANT_PLACE_ANYWHERE), and the free-action
 * mechanic (tryFreeAction/collectUsageFee/resetFreeActionsForNewRound) --
 * see the block below. BUILD/PLACE_DICE resolution lives in board.js
 * instead (runCommand() throws NotImplementedError for bare BUILD, since it
 * needs shop state runCommand's simple synchronous model can't express).
 *
 * Known simplifications, flagged for follow-up once turn-flow/UI exists:
 *  - WARNING confirmation ("いいえ" cancels the triggering action) is a UI
 *    concern layered above this module; applyTurnEnd() always takes the
 *    "はい" path (RESOURCE_LIMIT auto-discards down to the limit).
 *  - FORCE_CONVERT(from,to,count)'s "count" is treated as an execution count
 *    like CHANGE's third argument (1:1 ratio, `count` times, clamped to what
 *    the player actually has) -- the DSL spec confirms the 0-balance no-op
 *    case but not the exact ratio, so this is an assumption to revisit.
 *  - CHANGE(...,ALL) picks the max affordable execution count unless the
 *    caller passes context.chosenTimes, further capped by any active
 *    CONVERT_LIMIT(ALL,n) PASSIVE rule. That cap is PER CHANGE and applies to
 *    every ALL-based CHANGE (corrected 2026-08-11 -- see runChange's own doc
 *    for the two things this replaced: a whole-game cumulative counter, and
 *    an AREA003/004/005-only scope).
 */

'use strict';

const { parse } = require('./dsl-parser');
const { lowerProgram, lowerCall, lowerCostList, isChoiceCost, lowerChoiceCostOptions } = require('./command-builder');
const { getCardRow, getAreaRow, findCardFace, getCardAutoDefault } = require('./data-loader');
const { splitCardId, createDie, INITIAL_COLOR_DICE, cloneState, cloneStateCow, writableCard, cardsVersionOf, isCowCards, cowParentOf } = require('./game-state');
const { rollDie } = require('./rng');

class NotImplementedError extends Error {}
class ExecutionError extends Error {}

const DICE_KIND_BY_RESOURCE = { D: 'COLOR', wD: 'WHITE' };
const CARD_COUNT_SHEETS = new Set(['A', 'B', 'C', 'M']); // CARD_COUNT excludes JOB/CON

// Z is a universal substitute for any of A/B/C when paying a cost (confirmed 2026-07-31): by default
// real A/B/C is always drained first and Z only covers a shortfall, automatically, for every player.
// 色欲 specifically grants the *choice* to prefer Z instead (e.g. to spend it down before its own
// round-end all-Z->K conversion, see colorConvertLastTurnAmount below, claims it anyway) -- see
// resolvePayment/hasPaymentChoiceAbility below.
const COLOR_RESOURCES = new Set(['A', 'B', 'C']);
// Bespoke, explicitly-confirmed exception to "the engine only interprets DSL, never card IDs" --
// same precedent as board.js's CASTLE_MAP_ID. 色欲's payment-choice ability has no DSL representation
// of its own ("you may choose to pay with Z instead" is WARNING/INST flavor text, never parsed). 色欲
// moved from CON002B to CON001B when the user reorganized game.xlsx's CON sheet by START_ORDER
// (2026-08-17) -- updated to match.
const PAYMENT_CHOICE_CON_FACE_ID = 'CON001B';

// ---------------------------------------------------------------------------
// Small state accessors
// ---------------------------------------------------------------------------

function getPlayer(state, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player) throw new ExecutionError(`Unknown player: ${playerId}`);
  return player;
}

/* 盤面を読むだけの間(AIの評価: evaluator.score)は、プレイヤーの持っているカードの一覧を1回だけ作って使い回す
 * (2026-11-24, per user「(AIを早くする案)おねがい」-- 評価1回でクエストの順位などのために同じ一覧を十数回作っていた)。
 * withReadOnlyOwnedCache(fn) の中だけ有効で、終わったら捨てる(盤面が書き換わる前に必ず捨てるので古い一覧は使わない)。 */
let ownedRowsCache = null; // Map(state -> Map(playerId -> rows))
function withReadOnlyOwnedCache(fn) {
  if (ownedRowsCache) return fn(); // もう中にいる
  ownedRowsCache = new Map();
  try { return fn(); } finally { ownedRowsCache = null; }
}

/** Cards currently owned by playerId, as {physicalId, cardInstance, row}. */
function ownedCardRows(state, index, playerId) {
  if (ownedRowsCache) {
    let byPlayer = ownedRowsCache.get(state);
    if (!byPlayer) { byPlayer = new Map(); ownedRowsCache.set(state, byPlayer); }
    let rows = byPlayer.get(playerId);
    if (!rows) { rows = ownedCardRowsScan(state, index, playerId); byPlayer.set(playerId, rows); }
    return rows;
  }
  // 盤面を書き換える間も、カードが書き換わっていない間は同じ一覧を使い回す (2026-11-25, per user「まだありそうですか」→「すべておねがい」) -- AIの終盤読みの約9%が
  // この一覧作り(クエスト・効果の発動・パッシブを見るたびに全部のカードを調べ直していた)。カードの書き換えは必ず
  // writableCard/putCardを通り、そこで数が増える(game-state.jsのcardsVersionOf)ので、数が同じなら中身も同じ。
  // AIの読みの中の盤面だけ(本番の盤面はwritableCardを通さない書き換えがあるので、今までどおり毎回調べる)。
  const cards = state.cards;
  if (!isCowCards(cards)) return ownedCardRowsScan(state, index, playerId);
  const version = cardsVersionOf(cards);
  let entry = ownedRowsByCards.get(cards);
  if (!entry || entry.version !== version || entry.index !== index) {
    entry = { version, index, byPlayer: new Map() };
    ownedRowsByCards.set(cards, entry);
  }
  let rows = entry.byPlayer.get(playerId);
  if (!rows && version === 0) {
    // 写したばかり(まだカードを書き換えていない)盤面なら、写した元の一覧をそのまま使う(元もその時から書き換わっていない時だけ)
    // (2026-12-02, per user「(計算を早くする)3」-- 盤面を写すたびに一覧を作り直していた)。
    const link = cowParentOf(cards);
    const parentEntry = link && ownedRowsByCards.get(link.parent);
    if (parentEntry && parentEntry.version === link.version && parentEntry.index === index) {
      rows = parentEntry.byPlayer.get(playerId) || null;
      if (rows) entry.byPlayer.set(playerId, rows);
    }
  }
  if (!rows) { rows = ownedCardRowsScan(state, index, playerId); entry.byPlayer.set(playerId, rows); }
  return rows;
}
const ownedRowsByCards = new WeakMap(); // state.cards -> {version, index, byPlayer: Map(playerId -> rows)}
function ownedCardRowsScan(state, index, playerId) {
  const out = [];
  // for...in はObject.keysと同じ順で、名前の一覧を作らない (2026-12-03, per user「順番にすべてお願い」(案B)。順番は今までと同じ)。
  const cards = state.cards;
  for (const physicalId in cards) {
    const inst = cards[physicalId];
    if (inst.ownerId !== playerId) continue;
    out.push({ physicalId, inst, row: getCardRow(index, inst.currentFaceId) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dice / resource grant + payment primitives
// ---------------------------------------------------------------------------

/** ALL color dice the player owns, in hand AND currently placed on any map alike -- confirmed 2026-08-25
 * per user correction ("色ダイスの上限は所持上限ではなく総合での上限です"): the 5-die cap is a "how many
 * can you own at once" limit, NOT a "how many can you hold in hand" one, unlike whiteDiceCap (see
 * whiteDiceCount's own doc just below, an intentionally different rule specific to white dice). This
 * matches board.wouldAreaActionHaveEffect's own already-total-based colorDiceCap prediction (2026-08-17,
 * see its own doc) -- that prediction gate already blocked AREA007's own placement before grantOneDie's
 * cap check below could ever run into a mismatch, which is why the two could silently disagree until now
 * without any test catching it; this function's OWN cap check (used by every other D-granting source that
 * doesn't go through that AREA007-specific prediction at all, e.g. CON001B's ONCE=ADD(D)) needs the same
 * total-based rule to actually agree with it. (This reverses a 2026-08-15 change that made this function
 * hand-only -- that fix targeted a different, now-obsolete bug: at the time, AREA007's own placement had
 * no prediction gate of its own yet, so grantOneDie's cap check was the only thing blocking an over-cap
 * grant, and it was double-counting the just-placed die against itself. board.js's 2026-08-17 prediction
 * fix already supersedes that for AREA007 specifically; going hand-only broke the general case instead.) */
function colorDiceCount(player) {
  return player.dice.filter((d) => d.kind === 'COLOR').length;
}
/** In-hand WHITE dice only (excludes ones already placed on a map SLOT) -- confirmed 2026-08-12 per the
 * INST rulebook sheet: the 5-die cap is a "how many can you hold" limit, not a "how many can exist at
 * once" limit, so a placed white die shouldn't count against it. */
function whiteDiceCount(player) {
  return player.dice.filter((d) => d.kind === 'WHITE' && d.placedMapId === null).length;
}

/**
 * Grants one die. A color die past the color cap is simply lost (2026-12-31 -- it used to become a white
 * die); a white die past the white cap is lost too.
 * A die is rolled once, immediately when gained. If still unplaced in hand at
 * round end it's rerolled in bulk along with every other unplaced die of
 * either kind (confirmed 2026-08-12, see turn-flow.js's rerollDiceForNextRound) --
 * a WHITE die that was actually placed this round is discarded instead (see
 * turn-flow.js's endRound doc).
 *
 * Does NOT record its own undo checkpoint (corrected 2026-08-02: it used to, but that call was
 * superseded by main.js's render()-driven "checkpoint once at the start of each player's TURN"
 * mechanism added 2026-07-30, and the two conflicted -- a mid-round die grant triggered from inside an
 * already-in-progress placement (e.g. AREA007's CHANGE((A,B,C),D)) would overwrite the turn-start
 * checkpoint with a snapshot where the *triggering* die was already placed, so Undo could no longer
 * revert the whole placement. The 3 real checkpoint moments (initial roll, round-start reroll,
 * turn-start) each already take their own checkpoint one level up -- see setup.rollInitialColorDice,
 * turn-flow.startRound, and main.js's render() respectively -- so this leaf function doesn't need to.
 */
function grantOneDie(state, index, player, kind, dieIdFactory, colorDiceCapOverride) {
  if (kind === 'COLOR') {
    // colorDiceCapOverride (2026-08-25, 訓練場LV1/LV2 -- see grantResource's own doc): only ever passed
    // by that one call site, for that one grant; every other caller leaves it undefined and gets the
    // player's own normal, never-mutated colorDiceCap (5 for everyone -- see game-state.js's own doc).
    const capToUse = colorDiceCapOverride !== undefined ? colorDiceCapOverride : player.colorDiceCap;
    if (colorDiceCount(player) < capToUse) {
      const die = createDie(dieIdFactory(), 'COLOR');
      die.value = rollDie(state.rng);
      player.dice.push(die);
    }
    // 上限を超えた色ダイスは、何ももらえずになくなる (2026-12-31, per user「色ダイスが白ダイスになるルールはもうない
    // 間違えないように削除して」)。以前は白ダイスになっていた。
    return;
  }
  // kind === 'WHITE'. whiteDiceCapFor: player.whiteDiceCap itself is never mutated (stays a fixed 5 for
  // everyone, same as colorDiceCap -- see game-state.js's own doc), overridden per-call instead via an
  // active WHITE_DICE_CAP PASSIVE rule if one exists (2026-08-18, CON005B/憤怒) -- same dynamically-
  // queried-rule pattern as applyReplaceAdd just below, rather than a one-time field write.
  const whiteDiceCapRule = getPassiveRules(state, index, player.id, 'WHITE_DICE_CAP')[0];
  const whiteDiceCapFor = whiteDiceCapRule ? whiteDiceCapRule.amount : player.whiteDiceCap;
  if (whiteDiceCount(player) < whiteDiceCapFor) {
    const die = createDie(dieIdFactory(), 'WHITE');
    die.value = rollDie(state.rng);
    player.dice.push(die);
  } else {
    // The overflow die is simply lost -- no resource granted at all (2026-08-20, per user request,
    // replacing the old "+1K" conversion this branch used to grant, which itself had been lowered from
    // +2K on 2026-08-19). Applies universally: both CON005B/憤怒's own WHITE_DICE_CAP(0) override and the
    // plain default cap of 5 every other player has share this exact branch.
    // Recorded for main.js's warning banner (2026-08-11, per user request) -- see
    // GameState.whiteOverflowEvents' own doc. Not read anywhere else in the engine.
    state.whiteOverflowEvents.push(player.id);
  }
}

/** Discards playerId's already-held unplaced wD dice down to their current WHITE_DICE_CAP (or the
 * default whiteDiceCap if no override is active) -- 2026-08-23, per user report: 憤怒/CON005B's
 * WHITE_DICE_CAP(0) only ever blocked *new* wD grants (grantOneDie's own overflow branch above), never
 * retroactively discarded a wD this player already held before the cap dropped. That specifically let
 * 道化/JOB003 + 憤怒 slip through: JOB003 is always drafted before CON during onboarding (see
 * setup.chooseJob/chooseConFace's own call order in ai/game-runner.js's driveOnboarding), so its own
 * ONCE=ADD(wD) grants a real wD *before* WHITE_DICE_CAP(0) becomes active if this same player then picks
 * CON005B -- that die used to just sit there forever, unaffected by the newly-active cap. Called once,
 * right after CON is chosen (setup.chooseConFace), the only point in the game a player's WHITE_DICE_CAP
 * passive can newly turn on. Reuses the same whiteOverflowEvents tracking as grantOneDie's own overflow
 * branch so main.js's existing warning banner covers this path too. */
function enforceWhiteDiceCap(state, index, playerId) {
  const player = getPlayer(state, playerId);
  const whiteDiceCapRule = getPassiveRules(state, index, playerId, 'WHITE_DICE_CAP')[0];
  const cap = whiteDiceCapRule ? whiteDiceCapRule.amount : player.whiteDiceCap;
  const unplacedWhite = player.dice.filter((d) => d.kind === 'WHITE' && d.placedMapId === null);
  for (const die of unplacedWhite.slice(cap)) {
    player.dice.splice(player.dice.indexOf(die), 1);
    state.whiteOverflowEvents.push(playerId);
  }
}

/** ダイスのid (2026-11-22, バグ報告11/21「P1の白ダイス(初期資源カード)とP2の白ダイス(性格)がどちらもid d1」) --
 * 以前は数える数字がこのファイルの変数(端末ごと)にあり、オンライン対戦で端末ごとに同じidを作っていた。数える数字を
 * 状態(state.dieIdSeq)に持ち、今あるダイスのいちばん大きい番号よりも必ず大きくする(古い保存データにも対応)。
 * 一度使った番号は、ダイスが無くなっても使い直さない。 */
function nextDieId(state) {
  let max = state.dieIdSeq || 0;
  for (const player of state.players) {
    for (const die of player.dice) {
      const m = /^d(\d+)$/.exec(die.id);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  state.dieIdSeq = max + 1;
  return `d${state.dieIdSeq}`;
}

/** Applies a REPLACE_ADD PASSIVE rule (forced substitution) if one is active for `resource`. */
function applyReplaceAdd(state, index, playerId, resource) {
  const rules = getPassiveRules(state, index, playerId, 'REPLACE_ADD');
  const rule = rules.find((r) => r.from === resource);
  return rule ? rule.to : resource;
}

/**
 * Grants `count` of `resource` to playerId. Dice resources (D/wD) become new
 * Die objects (with overflow conversion); everything else is a resources[]
 * counter increment. REPLACE_ADD is applied before granting.
 *
 * context (optional, only ever meaningfully set by grantResourceAndEmitGet's own caller -- board.
 * placeDice/placeWildcardDie for 訓練場LV1/LV2, 2026-08-25, per user spec: "訓練場LV1のAREAにダイスを
 * 置いたときダイス上限が5になるように（怠惰でもダイスが増える）訓練場LV2...上限が6になるように",
 * confirmed as a one-shot bypass scoped to that AREA's own ADD(D), not a lasting change to the player's
 * own colorDiceCap): if context.trainingGroundColorDieCapOnce is set AND this grant is for 'D'
 * specifically, that D grant bypasses REPLACE_ADD (e.g. 怠惰/CON005A's unconditional D->wD redirect)
 * entirely and uses the given raised cap instead of the player's normal colorDiceCap. Deliberately NOT
 * cleared here -- board.wouldAreaActionHaveEffect's own prediction runs this same DSL (and so this same
 * grant) once more, on a throwaway clone, using the *same* context object before the real run ever
 * happens; clearing on first use would starve that real run of the override it still needs. Instead
 * board.placeDice/placeWildcardDie set this field fresh (to this AREA's cap, or undefined for any other
 * AREA) at the very start of every placement attempt, which is already the right "scoped to this one
 * attempt" lifetime -- see their own comments. */
function grantResource(state, index, playerId, resource, count, context) {
  const player = getPlayer(state, playerId);
  if (context && context.trainingGroundColorDieCapOnce !== undefined && resource === 'D') {
    for (let i = 0; i < count; i++) grantOneDie(state, index, player, 'COLOR', () => nextDieId(state), context.trainingGroundColorDieCapOnce);
    return 'D';
  }
  const effectiveResource = applyReplaceAdd(state, index, playerId, resource);
  const dieKind = DICE_KIND_BY_RESOURCE[effectiveResource];
  if (dieKind) {
    for (let i = 0; i < count; i++) grantOneDie(state, index, player, dieKind, () => nextDieId(state));
  } else {
    player.resources[effectiveResource] = (player.resources[effectiveResource] || 0) + count;
  }
  return effectiveResource;
}

/** Returns true and pays if affordable; returns false and leaves state untouched otherwise. No longer
 * reserves any K against a pending usage fee (2026-09-14 -- see chargeUsageFeeIfOwed's own doc in
 * board.js for why the old AREA009-only reservation was removed): a player is free to spend K on
 * anything, including a TAP ability, even with a fee still owed. */
function tryPay(state, playerId, resource, count) {
  const player = getPlayer(state, playerId);
  const dieKind = DICE_KIND_BY_RESOURCE[resource];
  if (dieKind) {
    const have = player.dice.filter((d) => d.kind === dieKind).length;
    if (have < count) return false;
    let remaining = count;
    player.dice = player.dice.filter((d) => {
      if (d.kind === dieKind && remaining > 0) {
        remaining -= 1;
        return false;
      }
      return true;
    });
    return true;
  }
  const available = player.resources[resource] || 0;
  if (available < count) return false;
  player.resources[resource] -= count;
  return true;
}

/** Whether playerId owns a card currently showing PAYMENT_CHOICE_CON_FACE_ID (色欲, currently CON001B)
 * -- see the const's own comment for why this is a deliberate card-ID exception. */
function hasPaymentChoiceAbility(state, playerId) {
  const player = getPlayer(state, playerId);
  return player.ownedCardPhysicalIds.some((physicalId) => state.cards[physicalId].currentFaceId === PAYMENT_CHOICE_CON_FACE_ID);
}

/** How much Z would convert to K if playerId ended their turn right now -- 0 unless they own 色欲
 * (PAYMENT_CHOICE_CON_FACE_ID), this is their own LAST turn of the round (no die of ANY kind left
 * unplaced-and-not-passed once this turn ends, the same "does this player still get a turn this round"
 * check turn-flow.getNextTurn itself uses -- see its own `!player.dice.some((d) => d.placedMapId ===
 * null && !d.passed)` check), and they actually hold any Z (2026-09-26, per user's ability redesign
 * request: "ラウンド終了時Zがすべて食料に変わる", replacing the previous plain TURNEND=FORCE_CONVERT(Z,K,1)
 * DSL, now cleared from CON001B's own TURNEND column -- this bespoke check runs instead). Bespoke rather
 * than a generic DSL command because the DSL's own FORCE_CONVERT always fires a FIXED count unconditionally
 * every TURNEND; this instead converts a VARIABLE amount (all of it) and only conditionally (last turn of
 * the round only) -- same class of exception as hasPaymentChoiceAbility above (this same card's OTHER
 * ability) or board.js's hasPioneerAbility/hasLandlordAbility. Shared by main.js's turnEndWarnings
 * (preview, must not mutate) and applyTurnEnd's real mutation below, so both always agree exactly on
 * whether/how much would convert.
 * Bug fix (2026-10-04, per user report: "まれにラウンド終了時でないのにZ→Kが起こります" / "警告が前のまま
 * になっています"): this used to only check COLOR dice (`d.kind === 'COLOR'`), so a player who finished
 * placing their COLOR dice while still holding unplaced WHITE dice (and therefore still had turns left
 * this round) was wrongly treated as being on their last turn -- firing the conversion early, and then
 * leaving the pre-TURNEND warning showing on every later turn this round too (same bespoke check, so both
 * symptoms shared this one root cause). Now checks every die, matching turn-flow's own definition of
 * "no turn left this round".
 * Disabled (2026-10-17, per user request: "ラウンド終了時のZ→Kやめたいが 戻す可能性があるため 削除はしない
 * で") -- always returns 0 now, so main.js's turnEndWarnings preview and applyTurnEnd's real mutation
 * below (both of which read only this function, never recompute it themselves) both agree there's nothing
 * to convert, with no changes needed at either call site. The real logic is kept below, commented out, so
 * re-enabling is just uncommenting it and deleting the `return 0;` above it. 色欲's OTHER ability
 * (hasPaymentChoiceAbility, auto-preferring Z when paying) is untouched by this and still fully active. */
function colorConvertLastTurnAmount(state, playerId) {
  return 0;
  // if (!hasPaymentChoiceAbility(state, playerId)) return 0;
  // const player = getPlayer(state, playerId);
  // const hasRemainingTurnThisRound = player.dice.some((d) => d.placedMapId === null && !d.passed);
  // if (hasRemainingTurnThisRound) return 0;
  // return player.resources.Z || 0;
}

/** True if playerId's own JOB is 食料長官/JOB002 (renamed from 実業家 2026-09-20, alongside a full ability
 * redesign -- see grantChefBonusIfEarned's own doc). Bespoke, no DSL representation -- same class of
 * exception as hasPaymentChoiceAbility above, or board.js's hasPioneerAbility/hasLandlordAbility. Matched
 * by NAME rather than physical id, for the same JOB-sheet-reorg-safety reason those two cite. JOB has no
 * A/B tier flip, so player.jobCardId is already the live faceId directly. */
function hasChefAbility(state, index, playerId) {
  const player = getPlayer(state, playerId);
  if (!player.jobCardId) return false;
  return getCardRow(index, player.jobCardId).NAME === '食料長官';
}

/** True if playerId's own JOB is 権力者/JOB005 (2026-10-20 redesign, replacing the old automatic
 * K->A conversion on every K gain -- see this file's own git history for grantPowerBrokerConversionIfEarned,
 * since removed. That design forced ALL gained K into A unconditionally, including resources the player
 * needed to spend as K immediately -- getting any real K back required proactively spending a free
 * action, a kind of forward planning the AI's shallow search consistently failed at (per user report:
 * win rate collapsed once the conversion became 100% of gained K instead of half). The new ability
 * instead lets K stand in for A specifically at PAYMENT time (see resolvePayment's own A branch below) --
 * the same kind of automatic, no-foresight-needed substitution Z already provides for A/B/C, so the AI
 * benefits from it with no extra decision-making required. Same bespoke, no-DSL-representation
 * treatment as hasChefAbility just above. */
/** The resource a pendingFee is paid in ('K' for fees recorded before resource-typed fees existed). */
function feeResource(fee) {
  return (fee && fee.resource) || 'K';
}

/* たまっている使用料の内訳 (2026-12-30, per user「元老院 訓練場変更しました」: 元老院LV2の使用料「色資源」は赤〇・青〇・黄〇の
 * どれでも払えるので、同じエリアに違う資源がたまる。訓練場LV2の使用料「wD」は白ダイスを目のまま払う)。
 * map.accumulatedFeeParts {資源: 数}(白ダイスは 'wD')、map.accumulatedFeeDice [目, ...](白ダイスの目、たまった順)。
 * map.accumulatedFee は合計の数、map.accumulatedFeeResource は1種類ならその資源、2種類以上なら 'MIXED'。
 * 内訳の無い古いデータは accumulatedFee と accumulatedFeeResource から読む。 */
function accumulatedFeeParts(map) {
  if (!map || !(map.accumulatedFee > 0)) return {};
  if (map.accumulatedFeeParts && Object.keys(map.accumulatedFeeParts).some((r) => map.accumulatedFeeParts[r] > 0)) {
    const out = {};
    for (const r of Object.keys(map.accumulatedFeeParts)) if (map.accumulatedFeeParts[r] > 0) out[r] = map.accumulatedFeeParts[r];
    return out;
  }
  return { [map.accumulatedFeeResource || 'K']: map.accumulatedFee };
}
/** map に使用料を足す(map を書き換える)。dieValues: 白ダイスの目(resource==='wD'の時)。 */
function addAccumulatedFee(map, resource, amount, dieValues = null) {
  if (!(amount > 0)) return;
  const parts = accumulatedFeeParts(map);
  parts[resource] = (parts[resource] || 0) + amount;
  map.accumulatedFeeParts = parts;
  map.accumulatedFee = Object.values(parts).reduce((a, b) => a + b, 0);
  const kinds = Object.keys(parts);
  map.accumulatedFeeResource = kinds.length === 1 ? kinds[0] : 'MIXED';
  if (dieValues && dieValues.length) map.accumulatedFeeDice = [...(map.accumulatedFeeDice || []), ...dieValues];
}
function clearAccumulatedFee(map) {
  map.accumulatedFee = 0;
  map.accumulatedFeeParts = null;
  map.accumulatedFeeDice = [];
}

/** 目を決めた白ダイスを1個もらう(使用料の白ダイスの回収、2026-12-30)。上限はふつうの白ダイスと同じ(超えた分はなくなる)。 */
function grantWhiteDieWithValue(state, index, player, value) {
  const whiteDiceCapRule = getPassiveRules(state, index, player.id, 'WHITE_DICE_CAP')[0];
  const cap = whiteDiceCapRule ? whiteDiceCapRule.amount : player.whiteDiceCap;
  if (whiteDiceCount(player) < cap) {
    const die = createDie(nextDieId(state), 'WHITE');
    die.value = value;
    player.dice.push(die);
    return true;
  }
  state.whiteOverflowEvents.push(player.id);
  return false;
}

/** 手番の終わりに払う使用料で、払う人が選べるもの (2026-12-30, per user 回答): 元老院LV2の「色資源」は赤〇・青〇・黄〇のどれで
 * 払うか(毎回選ぶ画面を出す -- 持っている色が2つ以上の時)、訓練場LV2の「wD」はどの白ダイスで払うか(置いていない白ダイスの目が
 * 2種類以上の時。同じ目は1つにまとめる)。選べる物が無い・1つだけの時はnull。
 * @returns {{kind:'COLOR'|'wD', choices:(string)[]}|null} choices: COLOR は 'A'/'B'/'C'、wD はダイスのid */
function feePaymentChoiceOptions(state, index, playerId) {
  const player = getPlayer(state, playerId);
  if (!player || !player.pendingFee) return null;
  const resource = feeResource(player.pendingFee);
  if (resource === 'COLOR') {
    const colors = ['A', 'B', 'C'].filter((r) => (player.resources[r] || 0) > 0);
    return colors.length >= 2 ? { kind: 'COLOR', choices: colors } : null;
  }
  if (resource === 'wD') {
    const seen = new Set();
    const ids = [];
    for (const d of unplacedWhiteDiceForFee(player)) {
      if (seen.has(d.value)) continue;
      seen.add(d.value);
      ids.push(d.id);
    }
    return ids.length >= 2 ? { kind: 'wD', choices: ids } : null;
  }
  return null;
}
/** 使用料に払える白ダイス(置いていない白ダイス。パスした物も手元にあるので含める)。目の小さい順。 */
function unplacedWhiteDiceForFee(player) {
  return player.dice.filter((d) => d.kind === 'WHITE' && d.placedMapId === null)
    .sort((a, b) => (Number(a.value) || 0) - (Number(b.value) || 0));
}

function hasPowerBrokerAbility(state, index, playerId) {
  const player = getPlayer(state, playerId);
  if (!player.jobCardId) return false;
  return getCardRow(index, player.jobCardId).NAME === '権力者';
}

/** True if cmd (a lowered VP_MODIFIER_FINAL or VP_PENALTY_IF_BELOW command) is keyed on exactly the
 * RESOURCE(...) metric -- see powerBrokerGameEndTopUpTarget's own doc for why this can't just accept any
 * VP_MODIFIER_FINAL/VP_PENALTY_IF_BELOW at face value (M403/晩餐会's own VP_MODIFIER_FINAL(PER(K,1),N)
 * counts K, the opposite of what 権力者's top-up should chase toward; CON003A/狂信's own
 * VP_PENALTY_IF_BELOW counts EMBLEM_COUNT, unrelated to resources entirely). The two commands' lowered
 * shapes differ (VP_MODIFIER_FINAL's count goes through lowerCount -- {kind:'expr',node:{type:'Call',
 * name:...}} -- while VP_PENALTY_IF_BELOW's metric goes through the separate lowerMetric -- a plain
 * {name:...} -- see command-builder.js's own two cases), so this checks each shape separately. */
function isResourceMetricCommand(cmd) {
  if (cmd.type === 'VP_PENALTY_IF_BELOW') return cmd.metric.name === 'RESOURCE';
  if (cmd.type === 'VP_MODIFIER_FINAL') return cmd.count.kind === 'expr' && cmd.count.node.type === 'Call' && cmd.count.node.name === 'RESOURCE';
  return false;
}

/** 権力者/JOB005's GAME_END top-up target (2026-10-20, per user request: "強欲や宝物庫のため...万一強欲や
 * 宝物庫の能力が変わったらそれに合わせて変換数を変えるように") -- the highest RESOURCE(...)-keyed
 * VP_PENALTY_IF_BELOW threshold or VP_MODIFIER_FINAL cap among this player's own owned cards. Currently
 * only 強欲/CON002B and 宝物庫/M401 use this shape, but matched generically by shape (isResourceMetricCommand)
 * rather than by name/id, so a future card sharing it is picked up automatically, and any tuning to
 * either of the current two's own number is read live here rather than duplicated. Owning BOTH simply
 * takes the larger of the two (per user confirmation: "両方持っていても資源が7になればいい", not additive)
 * -- today they share the same 7, but this stays correct if that ever diverges. 0 if the player owns
 * neither (or any future card sharing neither's exact shape). */
function powerBrokerGameEndTopUpTarget(state, index, playerId) {
  let target = 0;
  for (const rule of getPassiveRules(state, index, playerId, 'VP_PENALTY_IF_BELOW')) {
    if (isResourceMetricCommand(rule)) target = Math.max(target, rule.threshold);
  }
  for (const rule of getPassiveRules(state, index, playerId, 'VP_MODIFIER_FINAL')) {
    if (rule.cap !== null && isResourceMetricCommand(rule)) target = Math.max(target, rule.cap);
  }
  return target;
}

/** 2026-12-08: もう呼ばれていない(権力者の〇は宝物庫・強欲でもそのまま数える、evalMetricのRESOURCE参照)。
 * Converts a 権力者 owner's leftover K into A at GAME_END, up to powerBrokerGameEndTopUpTarget's own
 * dynamic target (2026-10-20, per user request) -- a plain, silent resource shift with no GET(A) event
 * emitted, same convention as turn-flow.js's own 晩餐会 end-of-game conversion right next to this one's
 * call site (the game is over, nothing left to react to it). Never exceeds the target, and never touches
 * K once already at/above it (e.g. the player already held enough real A/B/C/Z on their own). Called
 * once, from turn-flow.js's endRound, for every player uniformly (AI included). */
function applyPowerBrokerGameEndTopUp(state, index) {
  for (const player of state.players) {
    if (!hasPowerBrokerAbility(state, index, player.id)) continue;
    const target = powerBrokerGameEndTopUpTarget(state, index, player.id);
    if (target <= 0) continue;
    const currentNonK = (player.resources.A || 0) + (player.resources.B || 0) + (player.resources.C || 0) + (player.resources.Z || 0);
    const shortfall = Math.max(0, target - currentNonK);
    if (shortfall <= 0) continue;
    const convertAmount = Math.min(player.resources.K || 0, shortfall);
    if (convertAmount <= 0) continue;
    player.resources.K -= convertAmount;
    player.resources.A = (player.resources.A || 0) + convertAmount;
  }
}

/**
 * Resolves a flat {resource,count} cost list against playerId's actual resources, substituting Z for
 * any A/B/C item per COLOR_RESOURCES' comment above. Automatically drains Z FIRST (real makes up any
 * shortfall) for every color resource whenever the player has hasPaymentChoiceAbility (色欲) -- real
 * first, Z only as a fallback, for everyone else (2026-09-20: was previously a manual per-payment
 * colorPreference choice the player made each time; per user request, 色欲 now always auto-prefers Z, no
 * choice presented at all -- see main.js's own removal of the "支払いに使う資源を選択" toggle). Either
 * way affordability is identical (real+Z combined must cover the count) -- this only changes *which* is
 * drained first, never whether the payment succeeds. (2026-12-20: for a multi-item cost that only holds
 * because 色欲 keeps back the Z a LATER color item's real-resource shortfall needs -- see the COLOR branch.)
 *
 * A items get an analogous substitution for 権力者/hasPowerBrokerAbility owners (2026-10-20 redesign,
 * see that function's own doc; direction corrected same day -- the ability is "A's shortfall may be
 * covered by K", not the other way around). Since 2026-11-02 K is drained FIRST for an A item (then real
 * A, then Z -- or Z before real A with 色欲), see the A branch's own comment below.
 *
 * K items get the mirror-image substitution for EVERY player (2026-10-20, per user request: 晩餐会/M403's
 * 12K cost was never once reached by the AI across a whole batch of games -- see this function's own git
 * history/PR discussion -- because actually hoarding 12 real K takes exactly the kind of multi-turn
 * foresight the AI's shallow search keeps failing at for the same reason the old 権力者 K->A conversion
 * did; an automatic PAYMENT-TIME substitution needs no such foresight, same as Z->ABC/権力者's A<-K
 * above): real K first, then A/B/C/Z cover any shortfall (Z included same day, per user follow-up:
 * "Zも同様にして"). Non-権力者 players drain whichever of A/B/C they currently hold the MOST of first
 * ("多い資源から使われる"); 権力者 owners drain A first specifically (symmetric with their own A<-K
 * substitution just above), falling back to the same most-first order (among B/C) for any shortfall
 * still remaining after A runs out. Z always comes last, however much of it is held (2026-12-30, per
 * user "一番多いので払う Zは除外" / "常に A＜Z B＜Z C<Z"). 孤児院/AREA010's own CHANGE(K,VP,n) action spends K through this
 * exact path (see runChange's own scaledPay), so this also lets a player sitting on plenty of A/B/C/Z
 * but little K actually use it.
 * @returns {{ok:true, items:{resource:string,count:number}[]}|{ok:false, resource:string}}
 */
function resolvePayment(state, index, playerId, items) {
  const player = getPlayer(state, playerId);
  const preferZ = hasPaymentChoiceAbility(state, playerId);
  const powerBroker = hasPowerBrokerAbility(state, index, playerId);
  let zPool = player.resources.Z || 0;
  let kPool = player.resources.K || 0;
  let aPool = player.resources.A || 0;
  let bPool = player.resources.B || 0;
  let cPool = player.resources.C || 0;
  const colorPool = { A: () => aPool, B: () => bPool, C: () => cPool, Z: () => zPool };
  const spendColor = (r, n) => {
    if (r === 'A') aPool -= n;
    else if (r === 'B') bPool -= n;
    else if (r === 'C') cPool -= n;
    else zPool -= n;
  };
  const resolved = [];
  // 権力者は赤〇を青〇・黄〇でも払えるので、赤〇の支払いは青〇・黄〇・Z〇の支払いの後にする(赤〇の分に青〇を使って、青〇の支払いが
  // 足りなくならないように)。〇の支払いとの前後は今まで通り。
  const payOrder = powerBroker
    ? [...items.filter((it) => it.resource !== 'A'), ...items.filter((it) => it.resource === 'A')]
    : items;
  for (let itemIdx = 0; itemIdx < payOrder.length; itemIdx += 1) {
    const item = payOrder[itemIdx];
    if (item.resource === 'K') {
      const kUsed = Math.min(kPool, item.count);
      kPool -= kUsed;
      if (kUsed > 0) resolved.push({ resource: 'K', count: kUsed });
      let shortfall = item.count - kUsed;
      if (shortfall > 0) {
        // 人脈(Z)は一番多くても最後 (2026-12-30, per user「一番多いので払う Zは除外」「常に A＜Z B＜Z C<Z」、
        // バグ報告「商人タップするならC→Kやった方がいい」: 黄9・人脈13で晩餐会(〇10)を取ると人脈から払っていた)。
        // 赤〇・青〇・黄〇の多い順(同じ数なら赤・青・黄)、権力者は赤〇が先、足りない分だけ人脈。
        const order = powerBroker
          ? ['A', ...['B', 'C'].sort((a, b) => colorPool[b]() - colorPool[a]()), 'Z']
          : [...['A', 'B', 'C'].sort((a, b) => colorPool[b]() - colorPool[a]()), 'Z'];
        for (const r of order) {
          if (shortfall <= 0) break;
          const used = Math.min(colorPool[r](), shortfall);
          if (used > 0) {
            spendColor(r, used);
            shortfall -= used;
            resolved.push({ resource: r, count: used });
          }
        }
      }
      if (shortfall > 0) return { ok: false, resource: 'K' };
      continue;
    }
    // 権力者のAにはZも使う (2026-10-31, バグ報告「3ラウンド目に交渉術で獲得できるカードがおかしくなった」:
    // 以前はZを全く使わなかったため、A0・K0・Z9の権力者にはAが要るカードが全部払えない扱いになっていた)。
    // 順番はこの時「A→K→Z」だったが、下の 2026-11-02 の変更で〇が先になった。
    // 2026-11-02 (ユーザー指示「赤〇の支払いを〇で代用できる」+ Q&A「〇から優先的に支払う」): 〇 → 赤〇 → Z〇。
    // 〇が尽きた後の残りは「〇以外の資源の支払い」なので、色欲(preferZ)なら 〇 → Z〇 → 赤〇 (ユーザー確認済み
    // 「文面通りならこうなるよね」)。赤〇は〇の不足分にも使える上位の資源なので、〇を先に使って赤〇を残す。
    // 2026-12-09 (ユーザー指示「権力者はAを払うとき BやCでも払える AIも人間も」+ 回答: 順番は「〇→赤〇→青〇/黄〇(多い方)→Z〇」、
    // 赤〇の支払い全部): 青〇・黄〇も使える。色欲(preferZ)なら今まで通り〇の次がZ〇で、その後に赤〇→青〇/黄〇。
    // 青〇・黄〇そのものの支払い(訓練場のA,B,Cなど)を先に済ませてから赤〇を払う(下のpayOrderで並べ替え)。
    if (item.resource === 'A' && powerBroker) {
      const kUsed = Math.min(kPool, item.count);
      kPool -= kUsed;
      let rest = item.count - kUsed;
      if (kUsed > 0) resolved.push({ resource: 'K', count: kUsed });
      const bc = ['B', 'C'].sort((a, b) => colorPool[b]() - colorPool[a]());
      const order = preferZ ? ['Z', 'A', ...bc] : ['A', ...bc, 'Z'];
      for (const r of order) {
        if (rest <= 0) break;
        const used = Math.min(colorPool[r](), rest);
        if (used > 0) {
          spendColor(r, used);
          rest -= used;
          resolved.push({ resource: r, count: used });
        }
      }
      if (rest > 0) return { ok: false, resource: item.resource };
      continue;
    }
    // 権力者は「権力」(赤〇)を「人脈」のように使える (2027-01-02, per user のエクセル + 回答「赤〇だけ」-- 〇は今まで通り赤〇と〇の
    // 支払いだけ): 青〇・黄〇の支払いは、本物 → 赤〇 → 人脈。色欲なら人脈が先で、本物 → 赤〇 はその後(あとの支払いに要る人脈は残す)。
    if (powerBroker && COLOR_RESOURCES.has(item.resource)) {
      const real = colorPool[item.resource]();
      let zFirst = 0;
      if (preferZ) {
        const later = payOrder.slice(itemIdx + 1);
        const maxZ = Math.min(zPool, item.count);
        for (let z = maxZ; z >= 0; z -= 1) {
          const realUsed = Math.min(real, item.count - z);
          const aUsed = Math.min(aPool, item.count - z - realUsed);
          if (z + realUsed + aUsed < item.count) break; // これより人脈を減らしても足りない
          const pools = { K: kPool, A: aPool - aUsed, B: bPool, C: cPool, Z: zPool - z };
          pools[item.resource] -= realUsed;
          if (powerBrokerCanPay(pools, later)) { zFirst = z; break; }
        }
      }
      let rest = item.count - zFirst;
      if (zFirst > 0) { spendColor('Z', zFirst); resolved.push({ resource: 'Z', count: zFirst }); }
      for (const r of [item.resource, 'A', 'Z']) {
        if (rest <= 0) break;
        const used = Math.min(colorPool[r](), rest);
        if (used > 0) {
          spendColor(r, used);
          rest -= used;
          resolved.push({ resource: r, count: used });
        }
      }
      if (rest > 0) return { ok: false, resource: item.resource };
      continue;
    }
    if (COLOR_RESOURCES.has(item.resource)) {
      const haveReal = colorPool[item.resource]();
      let realUsed;
      let zUsed;
      if (preferZ) {
        // 色欲でも、あとの色の支払いで本物が足りない分のZ〇は残しておく (2026-12-20, バグ報告「孤児院が買えない」:
        // A5・B0・Z1の色欲で孤児院の支配(2A,B)を買う時、2Aの分に先にZ〇を使い切ってBが払えない扱いになっていた)。
        // 残した分を使っても今の支払いが足りない時だけ、残す分を削って今の支払いに回す(前と同じ結果)。
        let reserve = 0;
        for (const later of payOrder.slice(itemIdx + 1)) {
          if (COLOR_RESOURCES.has(later.resource) && later.resource !== item.resource) {
            reserve += Math.max(0, later.count - colorPool[later.resource]());
          }
        }
        zUsed = Math.min(Math.max(0, zPool - reserve), item.count);
        realUsed = item.count - zUsed;
        if (realUsed > haveReal) {
          zUsed += realUsed - haveReal;
          realUsed = haveReal;
        }
      } else {
        realUsed = Math.min(haveReal, item.count);
        zUsed = item.count - realUsed;
      }
      if (realUsed > haveReal || zUsed > zPool) return { ok: false, resource: item.resource };
      zPool -= zUsed;
      if (realUsed > 0) spendColor(item.resource, realUsed);
      if (realUsed > 0) resolved.push({ resource: item.resource, count: realUsed });
      if (zUsed > 0) resolved.push({ resource: 'Z', count: zUsed });
      continue;
    }
    const dieKind = DICE_KIND_BY_RESOURCE[item.resource];
    const have = dieKind
      ? player.dice.filter((d) => d.kind === dieKind).length
      : item.resource === 'Z' ? zPool
      : (player.resources[item.resource] || 0);
    if (have < item.count) return { ok: false, resource: item.resource };
    if (item.resource === 'Z') zPool -= item.count;
    resolved.push(item);
  }
  return { ok: true, items: resolved };
}

/** 権力者が、残りの資源poolsで、まだ払っていない〇・色の支払いitemsを全部払えるか (resolvePaymentの色欲の時用、2027-01-02)。 */
function powerBrokerCanPay(pools, items) {
  const left = { ...pools };
  const order = { K: ['K', 'A', 'B', 'C', 'Z'], A: ['K', 'A', 'B', 'C', 'Z'], B: ['B', 'A', 'Z'], C: ['C', 'A', 'Z'] };
  for (const item of items) {
    if (!order[item.resource]) continue;
    let rest = item.count;
    for (const r of order[item.resource]) {
      const used = Math.min(left[r], rest);
      left[r] -= used;
      rest -= used;
    }
    if (rest > 0) return false;
  }
  return true;
}

/**
 * Atomically pays a flat {resource,count} list (e.g. a lowered COST column
 * from command-builder's lowerCostList) -- all items must be affordable or
 * nothing is paid. Used by board.js for BUILD/UPGRADE costs.
 */
function payCostList(state, index, playerId, items) {
  const resolution = resolvePayment(state, index, playerId, items);
  if (!resolution.ok) return { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: resolution.resource };
  for (const item of resolution.items) tryPay(state, playerId, item.resource, item.count);
  return { success: true };
}

/**
 * Reduces a flat {resource,count} cost list by a BZ discount -- 1 BZ token skips paying 1 unit of any
 * resource in the list, the player's choice of which (bzDiscount: {resource: n}, units to skip per
 * resource; undefined/omitted entries mean 0). BUILD and UPGRADE alike (2026-08-06, per user feedback)
 * -- board.js's resolveBuildNew and resolveUpgrade both call this against their own candidate's COST.
 * Pure data transform, no state access: the caller folds the returned
 * bzUsed into a plain {resource:'BZ', count:bzUsed} item appended to the *same* payCostList call, so
 * the discounted cost and the BZ spend succeed or fail together atomically (payCostList's own
 * affordability check covers whether the player actually has that much BZ). A bzDiscount entry for a
 * resource not present in items is simply never read (silently contributes nothing) rather than
 * erroring -- e.g. the player configured a discount for a resource a *different* candidate needed.
 * @returns {{items:{resource:string,count:number}[], bzUsed:number}|null} null if some entry asks to
 *   discount more of a resource than the cost actually requires (can't discount below 0).
 */
function applyBzDiscount(items, bzDiscount) {
  if (!bzDiscount) return { items, bzUsed: 0 };
  let bzUsed = 0;
  const discounted = [];
  for (const item of items) {
    const discount = bzDiscount[item.resource] || 0;
    if (discount > item.count) return null;
    bzUsed += discount;
    const remaining = item.count - discount;
    if (remaining > 0) discounted.push({ resource: item.resource, count: remaining });
  }
  return { items: discounted, bzUsed };
}

/**
 * Auto-BZ (2026-08-04, per user feedback: "デフォルトでBZを使って建築するようにして" -- the old flow
 * made the player manually dial in a per-resource BZ stepper *before* any candidate even showed up as
 * affordable, which was confusing enough that a real bug report turned out to just be this). Since BZ
 * has no use outside discounting a BUILD's COST ([[project-dice-wp-dsl-spec]]), always spending the max
 * usable amount (min(bzAvailable, the cost's total unit count)) is strictly at least as good as spending
 * less -- so there's no reason to ever offer "spend fewer BZ" as a choice (confirmed).
 *
 * What *can* still need a real choice: with 2+ distinct resource types in the cost, there's often more
 * than one way to distribute that fixed BZ total across them (e.g. cost 2A+1B, 2 BZ available: cover
 * both A's and pay the B for real, or cover one A + the B and pay the other A for real). This function
 * enumerates every such distribution, resolves payment for each (real-first-then-Z, exactly like a
 * normal cost), and keeps only the ones that actually succeed. It then dedupes by the *resolved* payment
 * (the real {resource,count} list actually spent), not by the raw BZ distribution -- two distributions
 * that end up spending identical resources (e.g. both fall back to 1 Z because the player has neither
 * real A nor real B on hand) are not a meaningful choice to a player, only ones that actually spend
 * different real resources are. That's what turns the user's worked example ("1A・1Bどちらか片方しか持っ
 * ていなければ自動でそのまま建築、両方持っていれば選ばせる") into a general rule instead of a special
 * case for exactly-one-remaining-unit costs.
 * @returns {{bzDiscount:Object<string,number>, resolvedItems:{resource:string,count:number}[]}[]}
 *   One entry per distinct affordable outcome. Empty array means unaffordable (no valid distribution
 *   the player can actually pay for) -- same meaning as candidateAffordable's old false.
 */
/**
 * 払った後に残る資源 x が y の「上位互換」か (2026-12-09, per user「資源を払うとき 上位互換下位互換があったら 下位互換の払い方は
 * 出てこないように」+ 回答「色の資源は〇より上」「B＜Zなども」「ABCどれを残す みたいなのは 残り数に関係なく 出るように」)。
 * 資源の段: 〇 < 赤〇・青〇・黄〇 < Z〇(人脈はどの色の代わりにもなり、色はいつでも〇に換えられる)。権力者は 〇 < 青〇・黄〇 < 赤〇・Z〇
 * (赤〇は人脈のようにどの色にも使える、2027-01-02。青〇・黄〇は赤〇にも使える)。同じ段の別の資源どうし(赤〇と青〇など)は比べない。
 * yの1個1個を、xの同じ資源か上の段の資源に1対1で割り当てられれば上位互換(VP・BZなどほかの資源はx≧y)。全部同じならfalse。
 */
function paymentRemainderDominates(x, y, powerBroker) {
  const tiers = powerBroker ? [['Z', 'A'], ['B', 'C'], ['K']] : [['Z'], ['A', 'B', 'C'], ['K']];
  const tiered = new Set(['K', 'A', 'B', 'C', 'Z']);
  let same = true;
  for (const r of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if ((x[r] || 0) !== (y[r] || 0)) same = false;
    if (!tiered.has(r) && (x[r] || 0) < (y[r] || 0)) return false;
  }
  if (same) return false;
  let pool = 0; // 上の段で余ったxの数(下の段のどの資源の代わりにもなる)
  for (const tier of tiers) {
    let spare = 0;
    for (const r of tier) {
      const d = (x[r] || 0) - (y[r] || 0);
      if (d >= 0) spare += d;
      else {
        pool += d;
        if (pool < 0) return false;
      }
    }
    pool += spare;
  }
  return true;
}

function enumerateBzOutcomes(state, index, playerId, items, bzAvailable) {
  const total = items.reduce((sum, item) => sum + item.count, 0);
  const maxBz = Math.max(0, Math.min(bzAvailable, total));
  const distributions = [];
  const current = {};
  (function backtrack(idx, remaining) {
    if (idx === items.length) {
      if (remaining === 0) distributions.push({ ...current });
      return;
    }
    const item = items[idx];
    const maxHere = Math.min(item.count, remaining);
    for (let n = 0; n <= maxHere; n += 1) {
      if (n > 0) current[item.resource] = n;
      backtrack(idx + 1, remaining - n);
    }
    delete current[item.resource];
  })(0, maxBz);

  const seen = new Map();
  for (const bzDiscount of distributions) {
    const discount = applyBzDiscount(items, bzDiscount);
    if (!discount) continue; // pragma: shouldn't happen, distributions are already capped per-item
    const payItems = discount.bzUsed > 0 ? [...discount.items, { resource: 'BZ', count: discount.bzUsed }] : discount.items;
    const resolution = resolvePayment(state, index, playerId, payItems);
    if (!resolution.ok) continue;
    // 資源ごとの合計で見分ける(2026-11-12, per user「Z1Z1 / Z2 の様に結果として同じものが出てきます 結果として
    // 同じものは複数出ないように」): Zが2つの資源の代わりに1つずつ使われても、Z2と同じ支払い。
    const totals = {};
    for (const i of resolution.items) totals[i.resource] = (totals[i.resource] || 0) + i.count;
    const key = Object.keys(totals).sort().map((r) => `${r}:${totals[r]}`).join(',');
    if (!seen.has(key)) seen.set(key, { bzDiscount, resolvedItems: resolution.items });
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// Dynamic count expressions (e.g. "COUNT(天)*wD")
// ---------------------------------------------------------------------------

/** Recursive because a parenthesized arithmetic offset like "(COUNT(天)-1)" lowers to a Group
 * wrapping one BinaryOp item (the parens are needed so '*wD' outside them binds to the whole
 * offset expression, not just the "1") -- see dsl-parser.js's arith_tail grammar note. */
function evalCountExprNode(state, index, playerId, node) {
  if (node.type === 'Call') {
    return evalMetric(state, index, playerId, { name: node.name, args: node.args.map((a) => (a.type === 'Number' ? a.value : a.name)) });
  }
  // A bare, no-args metric name (e.g. "VP_MODIFIER(MAX_EMBLEM_COUNT)", 2026-08-17) parses to a plain
  // Ident rather than a Call -- same distinction lowerMetric already makes for IF conditions.
  if (node.type === 'Ident') {
    return evalMetric(state, index, playerId, { name: node.name, args: [] });
  }
  if (node.type === 'Number') return node.value;
  if (node.type === 'Group' && node.items.length === 1) return evalCountExprNode(state, index, playerId, node.items[0]);
  if (node.type === 'BinaryOp') {
    const left = evalCountExprNode(state, index, playerId, node.left);
    const right = evalCountExprNode(state, index, playerId, node.right);
    const result = node.op === '*' ? left * right : node.op === '+' ? left + right : left - right;
    // A count can't go negative (e.g. COUNT(天)=0 with a "-1" nerf just means "grant nothing", not
    // a debt) -- clamp here rather than relying on callers to guard against it.
    return Math.max(0, result);
  }
  throw new NotImplementedError(`Cannot evaluate dynamic count expression of type ${node.type}`);
}

function evalCountNode(state, index, playerId, countSpec) {
  if (countSpec.kind === 'literal') return countSpec.value;
  // countSpec.kind === 'expr' -- currently COUNT(x)/EMBLEM_COUNT(x) style calls, optionally offset
  // by arithmetic (e.g. "(COUNT(天)-1)*wD").
  return evalCountExprNode(state, index, playerId, countSpec.node);
}

/** A/B/C decks carry a single emblem in their own EMBLEM column (e.g. {地: 1}). Monuments (2026-07-30:
 * game.xlsx's M sheet split EMBLEM into per-type EMBLEM_A/EMBLEM_B/EMBLEM_C count columns, same A=地/
 * B=天/C=人 letter convention as the decks) can carry 0-3, one card contributing to multiple emblem
 * types at once. JOB/CON/RESOURCE have neither populated, so return {} for those. */
/** A bare EMBLEM_A/B/C value is an unconditional flat count, same as always. A "/N" value (2026-10-15,
 * for M405/巨大石像's own choice-COST -- "15Aなら地3 15Bなら天3" per user spec) is conditional instead:
 * it only counts if `inst.paidChoiceResource` (recorded at build time, see board.resolveBuildNew's own
 * doc) matches this column's own letter -- e.g. EMBLEM_A="/3" grants 3 only when A was the resource
 * actually paid, 0 if B or C was paid instead. `inst` is optional (every non-choice-COST card's
 * EMBLEM_A/B/C never uses "/" at all, so omitting it there is harmless -- resolveEmblemValue just
 * returns 0 for a "/N" value with no inst to check, same as "never matched"). */
function resolveEmblemValue(value, resourceLetter, inst) {
  if (!value) return 0;
  if (typeof value === 'string' && value.startsWith('/')) {
    if (!inst || inst.paidChoiceResource !== resourceLetter) return 0;
    return Number(value.slice(1));
  }
  return value;
}

function emblemCountsForRow(row, inst) {
  if (row.EMBLEM) return { [row.EMBLEM]: 1 };
  const counts = {};
  const a = resolveEmblemValue(row.EMBLEM_A, 'A', inst);
  const b = resolveEmblemValue(row.EMBLEM_B, 'B', inst);
  const c = resolveEmblemValue(row.EMBLEM_C, 'C', inst);
  if (a) counts['地'] = a;
  if (b) counts['天'] = b;
  if (c) counts['人'] = c;
  return counts;
}

/** {天, 地, 人} totals across every owned card (shared by EMBLEM_SET_COUNT/MAX_EMBLEM_COUNT/
 * TOTAL_EMBLEM_COUNT below, added 2026-07-30 for QST GOAL conditions -- see [[project-dice-wp-qst-spec]]). */
function emblemTotalsByType(owned) {
  const totals = { 天: 0, 地: 0, 人: 0 };
  for (const e of ['天', '地', '人']) {
    totals[e] = owned.reduce((sum, c) => sum + (emblemCountsForRow(c.row, c.inst)[e] || 0), 0);
  }
  return totals;
}

/** emblemTotalsByType(ownedCardRows(...)), as one call -- convenience wrapper for callers outside this
 * file that just want playerId's {天,地,人} totals without reaching into ownedCardRows themselves
 * (2026-10-19, main.js's life-story MAX_EMBLEM_COUNT phrase: picks ユピテル/ミネルヴァ/メルクリウス by
 * whichever of the 3 was actually the winner's own max, so it needs the raw per-type totals, not just
 * the already-exported MAX_EMBLEM_COUNT number). */
function emblemTotalsForPlayer(state, index, playerId) {
  return emblemTotalsByType(ownedCardRows(state, index, playerId));
}

// ---------------------------------------------------------------------------
// IF condition metrics
// ---------------------------------------------------------------------------

function evalMetric(state, index, playerId, metric) {
  const owned = ownedCardRows(state, index, playerId);
  switch (metric.name) {
    case 'CARD_COUNT': {
      // Bare CARD_COUNT (no args) keeps its original meaning: every buildable-category card
      // (A/B/C/M). CARD_COUNT(M) etc. (confirmed 2026-07-30, added for QST GOAL conditions -- see
      // src/qst.js) scopes to one or more sheets; still bounded by CARD_COUNT_SHEETS so e.g.
      // CARD_COUNT(JOB) can't be used to sidestep "JOB/CON don't count" via this path.
      // Multi-sheet form (2026-08-09, QST's new rank-based GOAL: "CARD_COUNT(A,B,C)" = every A/B/C
      // card, i.e. everything CARD_COUNT already counts *except* M) -- any number of sheet args is a
      // union, not just the original single-sheet case.
      const scopeSheets = metric.args.length > 0 ? new Set(metric.args) : null;
      return owned.filter((c) => {
        const sheet = index.byId.get(c.row.ID).sheet;
        return scopeSheets ? scopeSheets.has(sheet) && CARD_COUNT_SHEETS.has(sheet) : CARD_COUNT_SHEETS.has(sheet);
      }).length;
    }
    // "所有AREA数"/"所有LV2AREA数" (2026-08-09, QST's new rank-based GOAL): how many of the 9
    // AREA-ownership cards (A001-A006 + A201/A202/A301, renumbered/expanded from A001-A008 by the
    // 2026-08-24 SHOP201-203 rework's card renumbering -- see game-runner.js's AREA_CARD_BY_MAP) this
    // player owns -- each A-deck card ties to exactly one
    // AREA/MAP (see its own ONCE, "MAP{n}.CURRENT_AREA=..."), so owning the card IS owning that area.
    // Bare AREA_COUNT = any tier; AREA_COUNT(2) = LEVEL 2 only (i.e. tier-B A-cards like A001B/A005B,
    // "所有LV2AREA数" -- an optional level filter on the same metric, not a separate LEVEL_COUNT
    // variant, since both questions are really "how many AREAs", just filtered differently).
    case 'AREA_COUNT': {
      const level = metric.args[0];
      return owned.filter((c) => index.byId.get(c.row.ID).sheet === 'A' && (level === undefined || c.row.LEVEL === level)).length;
    }
    case 'LEVEL_COUNT': {
      const level = metric.args[0];
      return owned.filter((c) => c.row.LEVEL === level).length;
    }
    case 'EMBLEM_COUNT':
    case 'COUNT': {
      const emblem = metric.args[0];
      // Bare EMBLEM_COUNT (2026-08-09, QST's new rank-based GOAL "EMBLEM_COUNT" with no argument --
      // confirmed with the user: "EMBLEM総数です　天地人すべてのEMBLEMの足した数です") -- same
      // computation as TOTAL_EMBLEM_COUNT below, kept as a separate case (rather than aliasing the
      // switch label itself) since EMBLEM_COUNT(x)/COUNT(x) with an argument is a completely different,
      // already-established metric (a single emblem type's count).
      if (!emblem) {
        const totals = emblemTotalsByType(owned);
        return totals.天 + totals.地 + totals.人;
      }
      // Optional 2nd arg (2026-08-15, per user's "○○が必要" shortfall-penalty rule, e.g. CON003A's
      // "モニュメント天が2個必要" -> EMBLEM_COUNT(天,M)): scopes the count to one sheet only, same
      // union-of-sheets convention CARD_COUNT(M) etc. already uses above.
      const sheetScope = metric.args[1];
      const scopedOwned = sheetScope ? owned.filter((c) => index.byId.get(c.row.ID).sheet === sheetScope) : owned;
      return scopedOwned.reduce((sum, c) => sum + (emblemCountsForRow(c.row, c.inst)[emblem] || 0), 0);
    }
    case 'EMBLEM_SET_COUNT': {
      const totals = emblemTotalsByType(owned);
      return Math.min(totals.天, totals.地, totals.人);
    }
    // Added 2026-07-30 for QST GOAL conditions (see [[project-dice-wp-qst-spec]]): "最大EMBLEM数"
    // (whichever of 天/地/人 you have the most of) and "EMBLEMの合計数" (all three added together).
    case 'MAX_EMBLEM_COUNT': {
      const totals = emblemTotalsByType(owned);
      return Math.max(totals.天, totals.地, totals.人);
    }
    case 'TOTAL_EMBLEM_COUNT': {
      const totals = emblemTotalsByType(owned);
      return totals.天 + totals.地 + totals.人;
    }
    // "今建築されているカードの資源合計" (confirmed 2026-07-30): sum of every owned card's printed
    // COST, across every resource type. Deliberately reads the *current* owned-card COSTs rather than
    // tracking a running "resources spent" counter -- built cards are never lost, so the two are
    // equivalent, and this needs no new persistent state (see [[project-dice-wp-qst-spec]]). BZ isn't
    // itself a COST entry on any card, so a build paid for (partly) with BZ still counts at the
    // card's full face-value COST here, matching the "資源(BZ含む)" wording.
    // 2026-11-02 (QST Q002A「あなたが獲得したカードに書かれている必要資源の合計 獲得時に軽減しても考慮しない」/
    // Q002B「…モニュメントに書かれている…」): CARD_COUNT と同じく A/B/C/M のカードだけ(性格・ジョブ・初期資源は
    // 数えない)。COST_TOTAL(M) のようにシートを指定すると、そのシートだけ(ユーザー確認: Q002Aはモニュメントも
    // 含む、Q002Bは強化モニュメント(M4xx)も含む、LV2のカードは今の面(LV2)の必要資源だけ)。
    case 'COST_TOTAL': {
      const costSheets = metric.args.length > 0 ? new Set(metric.args) : null;
      const costOwned = owned.filter((c) => {
        const sheet = index.byId.get(c.row.ID).sheet;
        return costSheets ? costSheets.has(sheet) && CARD_COUNT_SHEETS.has(sheet) : CARD_COUNT_SHEETS.has(sheet);
      });
      // Choice-COST (2026-10-15, "15A/15B/15C" -- see command-builder.isChoiceCost's own doc, M405/
      // 巨大石像): an owned instance only ever actually paid ONE option (c.inst.paidChoiceResource,
      // set at build time), not every option summed -- lowerCostList can't even parse the raw string.
      return costOwned.reduce((sum, c) => {
        if (isChoiceCost(c.row.COST)) {
          const options = lowerChoiceCostOptions(c.row.COST);
          const chosen = options.find((opt) => opt.resource === c.inst.paidChoiceResource) || options[0];
          return sum + chosen.count;
        }
        return sum + lowerCostList(c.row.COST).reduce((s, item) => s + item.count, 0);
      }, 0);
    }
    // Confirmed 2026-07-30 for QST GOAL conditions: reads a raw player resource (e.g. RESOURCE(VP))
    // directly, rather than counting owned cards like every other metric above -- the only metric
    // that looks at PlayerState.resources instead of ownedCardRows. Multi-arg form (2026-08-15, per
    // user's "○○が必要" shortfall-penalty rule, e.g. CON005B's RESOURCE(A,B,C,Z)) sums across every
    // listed resource, same union convention as CARD_COUNT(A,B,C) above.
    case 'RESOURCE': {
      const player = getPlayer(state, playerId);
      const total = metric.args.reduce((sum, resource) => sum + (player.resources[resource] || 0), 0);
      // 権力者: 〇は「食料」でもあり「権力」でもある (2026-12-08, per user)。赤〇を数える所(宝物庫・強欲)では
      // 〇も数える(晩餐会の〇はそのまま数えるので、〇10なら晩餐会10点+宝物庫10点)。〇も一緒に数える指定なら二重に数えない。
      if (metric.args.includes('A') && !metric.args.includes('K') && hasPowerBrokerAbility(state, index, playerId)) return total + (player.resources.K || 0);
      return total;
    }
    // PER(resource,n) -- floor(held resource / n), e.g. PER(K,1) for "every 1K held" (2026-09-01, added
    // for M401/晩餐会's VP_MODIFIER_FINAL(PER(K,1),10) -- see that command's own doc). Generalizes past
    // RESOURCE's own plain 1:1 sum since nothing before this needed integer division.
    case 'PER': {
      const [resource, n] = metric.args;
      const player = getPlayer(state, playerId);
      return Math.floor((player.resources[resource] || 0) / n);
    }
    // "通常カード枚数+追加色ダイス" (Q001B GOAL, renamed 2026-10-11 from "ABC建築数+追加色ダイス" -- see
    // this case's own filter doc below for the matching rule change): the player's own A/B/C-sheet cards
    // still at their base (tier-A, "通常") face, plus their *additional* color dice -- how many they've
    // gained BEYOND their starting hand, i.e. colorDiceCount minus INITIAL_COLOR_DICE, floored at 0.
    // Dice range 0..2 (starting 3, colorDiceCap 5).
    //
    // Replaces 2026-08-10's D_PLUS_ABC_COUNT, which counted ALL color dice and so started every game at 3
    // while every other QST goal started at 0 (per user: "QSTの初期状態をすべて０にするため"). Floored
    // rather than allowed negative because a QST goal is a "how much have you achieved" count, and nothing
    // in the game removes a color die anyway (only WHITE dice are disposable -- see turn-flow's endRound),
    // so the floor is purely defensive.
    //
    // Counts placed/passed dice too, not just unplaced ones (confirmed with the user when this metric was
    // first added): a color die stays in player.dice for the whole round wherever it sits.
    // 2026-11-02, QST Q001B「あなたが獲得した追加色ダイス数の合計」/ Q003B「あなたが獲得した通常カードの枚数の合計」:
    // EXTRA_D_PLUS_ABC_COUNT の2つの部分を、それぞれ単独の数え方として使えるようにしたもの。
    case 'EXTRA_D_COUNT': {
      const colorDiceCount = getPlayer(state, playerId).dice.filter((d) => d.kind === 'COLOR').length;
      return Math.max(0, colorDiceCount - INITIAL_COLOR_DICE);
    }
    case 'NORMAL_CARD_COUNT':
      return owned.filter((c) => {
        const sheet = index.byId.get(c.row.ID).sheet;
        return ['A', 'B', 'C'].includes(sheet) && Number(splitCardId(c.row.ID).physicalId.slice(1)) < 200;
      }).length;
    case 'EXTRA_D_PLUS_ABC_COUNT': {
      const colorDiceCount = getPlayer(state, playerId).dice.filter((d) => d.kind === 'COLOR').length;
      const extraColorDice = Math.max(0, colorDiceCount - INITIAL_COLOR_DICE);
      // 「通常カード」= 1Rから獲得できるカード(通常のショップの山札、番号200未満 -- setup.js
      // collectNormalShopFaceIds)のLV1とLV2 (2026-10-31, per user: "通常カードの定義は 1Rから獲得できる
      // カードのLV1とLV2です" -- バグ報告「農園を持っているが4ではなく3」から)。2Rから/3Rから出るカード
      // (SHOP201-203、番号200番台・300番台)は数えない。2026-10-11の「強化カード(LV2)は数えない」は、
      // 通常カードのLV2まで外していたので取りやめ。
      const abcNormalCount = owned.filter((c) => {
        const sheet = index.byId.get(c.row.ID).sheet;
        return ['A', 'B', 'C'].includes(sheet) && Number(splitCardId(c.row.ID).physicalId.slice(1)) < 200;
      }).length;
      return extraColorDice + abcNormalCount;
    }
    default:
      throw new NotImplementedError(`Unknown condition metric: ${metric.name}`);
  }
}

function compare(value, op, target) {
  switch (op) {
    case '<=': return value <= target;
    case '>=': return value >= target;
    case '<': return value < target;
    case '>': return value > target;
    case '==': return value === target;
    case '!=': return value !== target;
    default: throw new ExecutionError(`Unknown comparator: ${op}`);
  }
}

function evalCondition(state, index, playerId, conditionSpec) {
  const value = evalMetric(state, index, playerId, conditionSpec.metric);
  return compare(value, conditionSpec.op, conditionSpec.value);
}

// ---------------------------------------------------------------------------
// PASSIVE rule queries
// ---------------------------------------------------------------------------

/** Parses one card's PASSIVE field into lowered top-level commands (IF unwrapped when the condition holds). */
function activePassiveCommands(state, index, playerId, row) {
  if (!row.PASSIVE) return [];
  const commands = lowerProgram(parse(row.PASSIVE));
  const out = [];
  for (const cmd of commands) {
    if (cmd.type === 'IF') {
      if (evalCondition(state, index, playerId, cmd.condition)) out.push(cmd.effect);
      else if (cmd.elseEffect) out.push(cmd.elseEffect);
    } else {
      out.push(cmd);
    }
  }
  return out;
}

/** All currently-active PASSIVE commands of a given type, across every card the player owns. */
function getPassiveRules(state, index, playerId, type, ignoreFaceIds = null) {
  const owned = ownedCardRows(state, index, playerId);
  const out = [];
  for (const { row } of owned) {
    if (ignoreFaceIds && ignoreFaceIds.has(row.ID)) continue;
    for (const cmd of activePassiveCommands(state, index, playerId, row)) {
      if (cmd.type === type) out.push(cmd);
    }
  }
  return out;
}

/** Sum of every active VP_MODIFIER PLUS every active VP_PENALTY_IF_BELOW PLUS every active
 * VP_PENALTY_PER, for final scoring. Each VP_MODIFIER's count is resolved live via evalCountNode
 * (2026-08-12) -- a literal (e.g. VP_MODIFIER(-2)) is a fixed number as before, but a dynamic one (e.g.
 * VP_MODIFIER(COUNT(天))) is recomputed from current game state on every call, same as
 * computeFinalScore recomputing owned cards' VP live -- so it's a genuinely persistent/ongoing effect,
 * not a one-time snapshot. VP_PENALTY_IF_BELOW (2026-08-15, the general "○○が必要" shortfall rule --
 * see command-builder.js's own doc) contributes -1 per unit its metric falls short of its threshold, 0
 * once at/above it. VP_PENALTY_PER (2026-08-15, see command-builder.js's own doc) contributes -1 per
 * unit of its metric, no threshold. */
// ignoreFaceIds: AIの評価だけが使う(そのカードのVPの増減を数えない、evaluator.js参照)。点数の計算は渡さない。
function collectVpModifiers(state, index, playerId, ignoreFaceIds = null) {
  const modifierSum = getPassiveRules(state, index, playerId, 'VP_MODIFIER', ignoreFaceIds)
    .reduce((sum, r) => sum + evalCountNode(state, index, playerId, r.count), 0);
  const shortfallSum = getPassiveRules(state, index, playerId, 'VP_PENALTY_IF_BELOW', ignoreFaceIds)
    .reduce((sum, r) => sum - Math.max(0, r.threshold - evalMetric(state, index, playerId, r.metric)), 0);
  const perUnitPenaltySum = getPassiveRules(state, index, playerId, 'VP_PENALTY_PER', ignoreFaceIds)
    .reduce((sum, r) => sum - evalMetric(state, index, playerId, r.metric), 0);
  return modifierSum + shortfallSum + perUnitPenaltySum;
}

/** Sum of every active VP_MODIFIER_FINAL, but ONLY once state.phase is actually 'GAME_END' -- 0
 * otherwise, unconditionally (2026-09-01, M401/晩餐会's own "ゲーム終了時持っている2Kにつき1VP
 * (MAX10VP)", per user spec). Deliberately a SEPARATE function from collectVpModifiers, not an extra
 * phase check folded into it: collectVpModifiers is read live by src/ai/evaluator.js's Evaluator.score
 * on every intermediate 1-ply/rollout state the AI considers while deciding a move, not just the real
 * end -- an ordinary VP_MODIFIER based on a resource the player can freely top up (e.g. held K) would
 * make the AI's own move-by-move score go up simply by hoarding/converting into that resource at ANY
 * point in the game, well before it's actually locked in, a pure artifact of the estimator rather than
 * real value. Gating on state.phase==='GAME_END' instead means every intermediate state this player's
 * own search ever scores contributes exactly 0 here (no hoarding incentive at all in rounds 1-3, or
 * mid-round-4) -- EXCEPT the one state that's genuinely real: the actual final position (round 4's
 * turn-flow.endRound sets phase to 'GAME_END' itself), which a round-4 rollout's own multi-turn
 * lookahead (see AIPlayer's own doc) naturally reaches once this player's last die is spent, so the AI
 * still correctly values holding K into the true endgame without ever being tempted to fake it early.
 * scoring.computeFinalScore calls this too, for the same value, once the game has actually ended. */
// asIfEnded (2026-11-23): AIの評価だけが使う。R4の途中でも「今の持ち資源でゲームが終わったら」の値を返す
// (evaluator.jsのscore参照)。点数の計算(scoring.js)は今までどおりGAME_ENDの時だけ。
// ignoreFaceIds: AIの評価だけが使う(そのカードの分を数えない、evaluator.jsのR3の晩餐会参照)。
function collectFinalOnlyVpModifiers(state, index, playerId, asIfEnded = false, ignoreFaceIds = null) {
  if (state.phase !== 'GAME_END' && !asIfEnded) return 0;
  return getPassiveRules(state, index, playerId, 'VP_MODIFIER_FINAL', ignoreFaceIds).reduce((sum, r) => {
    const value = evalCountNode(state, index, playerId, r.count);
    return sum + (r.cap !== null ? Math.min(value, r.cap) : value);
  }, 0);
}

// ---------------------------------------------------------------------------
// Command execution
// ---------------------------------------------------------------------------

function runAdd(state, index, context, cmd) {
  for (const item of cmd.items) {
    const count = evalCountNode(state, index, context.playerId, item.count);
    grantResourceAndEmitGet(state, index, context, item.resource, count);
  }
  return { success: true };
}

/** PAY(2K) (2026-08-17, see command-builder.js's own doc): a flat cost with no gain side. Reuses
 * payCostList (the same affordability-check+deduct logic BUILD/UPGRADE's own COST payment uses) rather
 * than a bespoke check, so e.g. Z-substitution for K works identically here too. */
function runPay(state, index, context, cmd) {
  const items = cmd.items.map((item) => ({ resource: item.resource, count: evalCountNode(state, index, context.playerId, item.count) }));
  // PAY(ANY) = どの資源でも1個払う (2026-12-15, per user 交渉術LV1/土木技術LV1「内部的には 資源一つ にしておいて」)。
  // 払い方はCHANGE(ANY,...)と同じ(resolveAnyPayment: 選んだ内訳があればそれ、無ければ〇から先・足りない分は一番多い資源から)。
  // ANY以外の分を先に確かめて、両方払える時だけ払う(片方だけ払われないように)。
  const anyCount = items.filter((it) => it.resource === 'ANY').reduce((s, it) => s + it.count, 0);
  if (anyCount === 0) return payCostList(state, index, context.playerId, items);
  const fixed = items.filter((it) => it.resource !== 'ANY');
  const player = getPlayer(state, context.playerId);
  const fixedResolution = resolvePayment(state, index, context.playerId, fixed);
  if (!fixedResolution.ok) { player.anyPaymentChoice = null; return { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: fixedResolution.resource }; }
  const rest = { ...player.resources };
  for (const it of fixedResolution.items) rest[it.resource] = (rest[it.resource] || 0) - it.count;
  const saved = player.resources;
  player.resources = rest;
  const anyPay = resolveAnyPayment(player, anyCount, anyPayPrimary(state, index, context.playerId));
  player.resources = saved;
  if (!anyPay) return { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'ANY' };
  for (const it of fixedResolution.items) tryPay(state, context.playerId, it.resource, it.count);
  for (const r of Object.keys(anyPay)) if (anyPay[r] > 0) tryPay(state, context.playerId, r, anyPay[r]);
  return { success: true };
}

/* どの資源でも払える支払い (CHANGE(ANY,...)) (2026-11-25, per user「パンとサーカス 孤児院 食料だけじゃなくて どんな資源でも払えるようにした方が」+ 回答: 〇から先・足りない分は一番多い資源から / 人もAIも選べる / 支払いは強制)。
 * 払える資源は〇・赤〇・青〇・黄〇・人脈(K/A/B/C/Z)。払う内訳は player.anyPaymentChoice({K:n, A:n, ...}、画面かAIが
 * 払う直前に置く、1回使ったら消す)があればそれ、無ければ自動: 〇から先、足りない分は一番多く持っている赤〇/青〇/黄〇
 * から(同じ数なら赤・青・黄の順)、最後に人脈(使用料の変換と同じ順、board.planFeeConversion)。 */
const ANY_PAY_RESOURCES = ['K', 'A', 'B', 'C', 'Z'];
function anyPayAvailable(player) {
  return ANY_PAY_RESOURCES.reduce((sum, r) => sum + (player.resources[r] || 0), 0);
}
// primary: 最初に払う資源。ふつうは〇(K)、権力者は赤〇(A)で、その次が〇 (2026-11-25, per user「権力者だけは権力から払うようにした方がいいかな」→「赤〇→〇→ほかの多い資源」に「はい」)。
function anyPayPrimary(state, index, playerId) {
  return hasPowerBrokerAbility(state, index, playerId) ? 'A' : 'K';
}
function defaultAnyPayment(resources, count, primary = 'K') {
  const out = {};
  let rest = count;
  const head = primary === 'A' ? ['A', 'K'] : ['K'];
  for (const r of head) {
    const use = Math.min(resources[r] || 0, rest);
    if (use > 0) { out[r] = use; rest -= use; }
  }
  const order = ['A', 'B', 'C'].filter((r) => !head.includes(r))
    .sort((a, b) => (resources[b] || 0) - (resources[a] || 0) || ['A', 'B', 'C'].indexOf(a) - ['A', 'B', 'C'].indexOf(b))
    .concat('Z');
  for (const r of order) {
    if (rest <= 0) break;
    const use = Math.min(resources[r] || 0, rest);
    if (use > 0) { out[r] = use; rest -= use; }
  }
  return rest > 0 ? null : out;
}
/** AIが比べる払い方 (2026-11-25, per user「どんな資源でも払えるように」「人間もAIも選べるように」): 〇から先(自動と同じ) と 〇を残してほかから先。違いが無ければ1つ。
 * @returns {Object[]} 払い方({K:n, A:n, ...})の配列 */
function anyPaymentOptions(resources, count, primary = 'K') {
  const out = [];
  const primaryFirst = defaultAnyPayment(resources, count, primary);
  if (primaryFirst) out.push(primaryFirst);
  const kFirst = defaultAnyPayment(resources, count);
  if (kFirst && !out.some((o) => JSON.stringify(o) === JSON.stringify(kFirst))) out.push(kFirst);
  const others = defaultAnyPayment({ ...resources, K: 0 }, count);
  const keepK = others || (() => {
    // ほかだけでは足りない: ほかを全部使い、残りを〇で
    const rest = count - ['A', 'B', 'C', 'Z'].reduce((sum, r) => sum + (resources[r] || 0), 0);
    if (rest > (resources.K || 0)) return null;
    const o = defaultAnyPayment({ ...resources, K: 0 }, count - rest) || {};
    return rest > 0 ? { ...o, K: rest } : o;
  })();
  if (keepK && !out.some((o) => JSON.stringify(o) === JSON.stringify(keepK))) out.push(keepK);
  return out;
}
/** 置くエリアの効果/手番の終わりの効果で、どの資源でも払える支払いの回数(cap)を見る(AI用)。CHANGE(ANY,VP,n)だけ。 */
function anyPayCapOfText(text) {
  const m = /^CHANGE\((\d*)ANY,\d*[A-Z]+(?:,(\d+))?\)$/.exec(String(text || '').trim());
  if (!m) return 0;
  return (m[1] ? Number(m[1]) : 1) * (m[2] ? Number(m[2]) : 1);
}
/** 効果の文字(CHANGE(nANY,X[,上限]))で、今の資源から実際に払う資源の数 (2026-11-26, per user 訓練場LV1・酒場も「どの資源でも」に「おねがい」)。
 * n個ずつ・上限回まで(上限が無ければ1回だけ、払えなければ0)。CHANGE(ANY,...)でなければ0。 */
function anyPayNeedOfText(text, resources) {
  const m = /^CHANGE\((\d*)ANY,\d*[A-Z]+(?:,(\d+))?\)$/.exec(String(text || '').trim());
  if (!m) return 0;
  const per = m[1] ? Number(m[1]) : 1;
  const cap = m[2] ? Number(m[2]) : 1;
  const total = ANY_PAY_RESOURCES.reduce((sum, r) => sum + (resources[r] || 0), 0);
  return per * Math.min(cap, Math.floor(total / per));
}

function resolveAnyPayment(player, count, primary = 'K') {
  const choice = player.anyPaymentChoice;
  player.anyPaymentChoice = null;
  if (choice && typeof choice === 'object') {
    const total = ANY_PAY_RESOURCES.reduce((sum, r) => sum + (choice[r] || 0), 0);
    const ok = total === count && ANY_PAY_RESOURCES.every((r) => (choice[r] || 0) >= 0 && (choice[r] || 0) <= (player.resources[r] || 0))
      && Object.keys(choice).every((r) => ANY_PAY_RESOURCES.includes(r));
    if (ok) return choice;
  }
  return defaultAnyPayment(player.resources, count, primary);
}

function runChange(state, index, context, cmd) {
  const player = getPlayer(state, context.playerId);
  const pay = cmd.pay.map((item) => ({ resource: item.resource, count: evalCountNode(state, index, context.playerId, item.count) }));
  const gain = cmd.gain.map((item) => ({ resource: item.resource, count: evalCountNode(state, index, context.playerId, item.count) }));

  // Deliberately not Z-aware for A/B/C pay items in the 'all'/'capped' branches below (unlike the
  // 'literal' one-shot case, whose exact fixed amount goes through resolvePayment's own Z substitution
  // further down) -- no current data combines ALL/capped-mode with colored pay (the only such CHANGEs pay
  // K), and estimating a shared Z pool's contribution across multiple simultaneous items here would need
  // real combinatorial care to avoid over-counting the same Z twice.
  const maxAffordable = () => Math.min(
    ...pay.map((item) => {
      const bz = context.areaBzPayment ? (player.resources.BZ || 0) : 0;
      if (item.resource === 'ANY') return Math.floor((anyPayAvailable(player) + bz) / item.count);
      const dieKind = DICE_KIND_BY_RESOURCE[item.resource];
      const have = dieKind
        ? player.dice.filter((d) => d.kind === dieKind).length
        : player.resources[item.resource] || 0;
      return Math.floor((have + bz) / item.count);
    })
  );

  let times;
  if (cmd.times.kind === 'literal') {
    // The true "exactly N, all-or-nothing" case -- always N=1 in practice (command-builder.js's
    // lowerChange only ever produces this kind for CHANGE's implicit default, i.e. no third argument at
    // all, e.g. JOB004's CHANGE(3K,2BZ)); resolvePayment further down fails the whole command if that
    // exact amount isn't affordable, no partial execution.
    const limitRules = getPassiveRules(state, index, context.playerId, 'MODIFY_CONVERT_VALUE');
    times = cmd.times.value + limitRules.reduce((sum, r) => sum + r.delta, 0);
  } else if (cmd.times.kind === 'capped') {
    // An explicit numeric third argument, e.g. C001A's TAP=CHANGE(K,A,2) (2026-08-11, per user request:
    // "1Kしか持ってないときにTAPしたら1K→1Aになるように" -- C001A/002A/003A used to be a flat
    // CHANGE(2K,2A), which needed the full 2K or did nothing at all). Unlike 'literal' above, this
    // executes as many times as affordable UP TO the given number, so a player short of the full amount
    // still gets a scaled-down conversion instead of none. Deliberately NOT subject to CONVERT_LIMIT (see
    // the 'all' branch below) -- that PASSIVE only reads 'all'-kind CHANGEs, and this cap is already
    // explicit and self-contained in the DSL string itself, so there's no gap for CONVERT_LIMIT to close.
    const limitRules = getPassiveRules(state, index, context.playerId, 'MODIFY_CONVERT_VALUE');
    const requested = cmd.times.value + limitRules.reduce((sum, r) => sum + r.delta, 0);
    times = Math.min(Math.max(0, requested), maxAffordable());
  } else {
    // 'all': max executions the player can currently afford, capped by context.chosenTimes if given.
    times = context.chosenTimes !== undefined ? Math.min(context.chosenTimes, maxAffordable()) : maxAffordable();

    // CONVERT_LIMIT(ALL,n) (CON003B: "資源を交換するときの上限4個"): a PASSIVE cap on how many times a
    // single ALL-based CHANGE may execute -- PER CHANGE, with nothing carried between them.
    //
    // Corrected 2026-08-11, per the user restating the intended rule ("意図した制限は一回のCHANGEでMAX4個
    // までしか交換できない"): this used to subtract a whole-game cumulative counter
    // (state.passiveCounters), so a player's FIRST ALL-CHANGE spent the entire allowance and every later
    // one in the game was capped at 0. Two separate changes fixed it:
    //  1. No counter at all -- each CHANGE is measured on its own, so the user's own example works:
    //     10K, same turn, C001B's TAP and a die on AREA003A -> 4 each (8 K converted overall).
    //  2. No longer gated on context.convertLimitEligible, which board.js only set for MAP003/004/005.
    //     That scoping dates from when those AREAs held the only ALL-CHANGEs in the data; C001B/C002B/
    //     C003B's TAPs became CHANGE(K,x,ALL) on 2026-08-05 and were therefore uncapped, contradicting
    //     the same example. The flag is gone entirely -- every ALL-based CHANGE is capped now.
    // 'literal'/'capped'-kind CHANGEs and the built-in free actions remain unaffected: this PASSIVE only
    // ever reads the 'all' branch (see this rule's own loop, right here), never runs for the other two.
    for (const rule of getPassiveRules(state, index, context.playerId, 'CONVERT_LIMIT')) {
      times = Math.min(times, Math.max(0, rule.limit));
    }
  }

  // 孤児院LV1・LV2: 足りなくても1回やる。あるだけ払い、足りない1個につき-1VP (board.areaAllowsAnyShortfallVp)。
  const anyShort = context.anyShortfallVp && cmd.times.kind === 'literal' && pay.length === 1 && pay[0].resource === 'ANY';
  if (anyShort && times >= 1 && maxAffordable() < 1) {
    const need = pay[0].count;
    const paid = anyPayAvailable(player);
    const plan = paid > 0 ? resolveAnyPayment(player, paid, anyPayPrimary(state, index, context.playerId)) : {};
    player.anyPaymentChoice = null;
    for (const [resource, count] of Object.entries(plan || {})) {
      if (count > 0 && !tryPay(state, context.playerId, resource, count)) throw new ExecutionError('ANY shortfall payment failed (bug)');
    }
    for (const item of gain) grantResourceAndEmitGet(state, index, context, item.resource, item.count);
    player.resources.VP = (player.resources.VP || 0) - (need - paid);
    return { success: true, timesExecuted: 1, anyPayment: plan || {}, anyShortfall: need - paid };
  }

  if (times <= 0) return { success: true, timesExecuted: 0 };

  // どの資源でも払える支払い(ANY、上のresolveAnyPayment)は、ここで決まった資源で払う。
  const anyItem = pay.find((item) => item.resource === 'ANY');
  // 訓練場では、軽減(BZ)1個を払う資源1個の代わりにできる。先に軽減から(手番の終わりに消えるため) (2026-12-22, per user「建築 訓練場 のみ使える」
  // + 回答「どのBZでも同じ」。board.areaAcceptsBz がエリアを決め、context.areaBzPayment で渡す)。
  const bzUse = context.areaBzPayment ? Math.min(player.resources.BZ || 0, pay.reduce((s, it) => s + it.count, 0) * times) : 0;
  const spendBz = () => { if (bzUse > 0) player.resources.BZ -= bzUse; };
  if (anyItem) {
    if (pay.length !== 1) throw new ExecutionError('CHANGE(ANY,...) must have ANY as its only pay item');
    const anyCount = anyItem.count * times - bzUse;
    let plan = {};
    if (anyCount > 0) plan = resolveAnyPayment(player, anyCount, anyPayPrimary(state, index, context.playerId));
    else player.anyPaymentChoice = null; // 軽減で全部払えた -- 選んだ払い方を手番の終わり(パンとサーカス)に残さない
    if (!plan) return { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: 'ANY' };
    spendBz();
    for (const [resource, count] of Object.entries(plan)) {
      if (count > 0 && !tryPay(state, context.playerId, resource, count)) throw new ExecutionError('ANY payment failed after affordability check passed (bug)');
    }
    for (const item of gain) grantResourceAndEmitGet(state, index, context, item.resource, item.count * times);
    return { success: true, timesExecuted: times, anyPayment: plan };
  }
  // Substitutes Z for any A/B/C item, and A for K (権力者), per resolvePayment's own doc.
  const scaledPay = pay.map((item) => ({ resource: item.resource, count: item.count * times }));
  // 軽減は、持っていない(足りない)資源の分から先に当てる(訓練場の赤〇・青〇・黄〇で、足りない黄〇の代わりになるように)。
  let bzLeft = bzUse;
  for (const pass of ['short', 'any']) {
    for (const item of scaledPay) {
      const room = pass === 'short' ? Math.max(0, item.count - (player.resources[item.resource] || 0)) : item.count;
      const cut = Math.min(bzLeft, room);
      item.count -= cut;
      bzLeft -= cut;
    }
  }
  const resolution = resolvePayment(state, index, context.playerId, scaledPay.filter((item) => item.count > 0));
  if (!resolution.ok) return { success: false, reason: 'INSUFFICIENT_RESOURCES', resource: resolution.resource };
  spendBz();
  for (const item of resolution.items) {
    const ok = tryPay(state, context.playerId, item.resource, item.count);
    if (!ok) throw new ExecutionError('Payment failed after affordability check passed (bug)');
  }
  for (const item of gain) {
    // grantResourceAndEmitGet, same as runAdd (reverted 2026-08-04, per user feedback: JOB006's
    // ON(GET(D),ADD(Z)) should fire when AREA007's CHANGE((A,B,C),D) grants D). The 2026-08-03 fix that
    // made this a plain grantResource was scoped too broadly -- the actual complaint was specifically
    // about the 6 built-in free actions (A->K etc., see tryFreeAction below) firing GET via their own
    // conversion, not about genuine CHANGE(...) DSL commands on cards/AREAs. Confirmed safe to revert
    // here: no CHANGE(...) anywhere in the data grants K (the resource JOB005A's ON(GET(K),CHANGE(K,Z))
    // reacts to), so this can't reintroduce that bug -- only tryFreeAction's own K grants can, and that
    // fix (below) is untouched.
    grantResourceAndEmitGet(state, index, context, item.resource, item.count * times);
  }
  // (No CONVERT_LIMIT bookkeeping here any more -- the cap is per-CHANGE, so there's nothing to carry
  // forward. See the cap itself above.)
  return { success: true, timesExecuted: times };
}

function runUntap(state, context, cmd) {
  if (!context.sourcePhysicalId) throw new ExecutionError('UNTAP requires context.sourcePhysicalId');
  writableCard(state, context.sourcePhysicalId).tapped = false;
  return { success: true };
}

// The "兆し系" card family UNTAP_ALL(SELF) excludes just below -- originally 始まりの兆し/革命の兆し/
// 移ろいの兆し/終わりの兆し (B004/B005/B006/B202). Switched from a NAME.includes('兆し') match to this
// fixed physical-id list (2026-10-19) after the Roman/thematic renaming pass renamed every one of these
// 4 cards away from containing "兆し" at all (B004→交渉術, B005→研究, B006→土木技術, B202→測量術),
// silently making that match stop excluding anything -- physical ids are immune to a flavor-text rename
// the way NAME never was, see this file's own git history for the exact cards this broke.
const SIGN_FAMILY_PHYSICAL_IDS = new Set(['B004', 'B005', 'B006', 'B202']);

/** UNTAP_ALL(SELF) (2026-08-28, per user request: "王女 聖女のUNTAP_ALL(SELF) 兆しカード以外に設定お願
 * いします") -- excludes the 兆し系 card family above, matching what 王女LV1/LV2 and 聖女LV2's own INST
 * text has always claimed ("カードをすべてアンタップする\n兆しカード以外") but this command never actually
 * enforced until now. Every current UNTAP_ALL usage wants this exclusion (confirmed via a full-data grep,
 * 2026-08-28) -- baked in directly rather than a new DSL parameter, since there is no card that wants the
 * un-excluded behavior to fall back to. */
function runUntapAll(state, index, context, cmd) {
  for (const physicalId of Object.keys(state.cards)) {
    const cardState = state.cards[physicalId];
    if (cardState.ownerId !== context.playerId) continue;
    if (SIGN_FAMILY_PHYSICAL_IDS.has(physicalId)) continue;
    writableCard(state, physicalId).tapped = false;
  }
  return { success: true };
}

/** UNTAP_CHOICE weight (2026-09-04, per user request: "アンタップ3枚 兆しカードも関係なしに３枚選べる
 * ようにして" -- drops the 兆し-named surcharge this used to apply (2026-08-17 "3枚分としてカウントする",
 * lowered 3->2 on 2026-08-21): every candidate now costs flat 1, so cmd.count really does mean "pick up
 * to this many cards", 兆し or not. Kept as its own function (not just inlining `1` at runUntapChoice's
 * own call site) purely so a future card-type-specific weight rule, if one's ever wanted again, has an
 * obvious single place to add it back. */
function untapChoiceWeight() {
  return 1;
}

/** UNTAP_CHOICE(SELF,3) (2026-08-15; briefly a weighted budget 2026-08-17 through 2026-09-04, where a
 * 兆し-named card cost more than 1 -- see untapChoiceWeight's own doc for why that's gone): if the
 * player's own tapped-card count is within cmd.count, all of them untap immediately, same as UNTAP_ALL
 * -- no choice needed since there's only one possible outcome. Otherwise queues an UNTAP_CHOICE
 * pendingChoice (candidates = every one of the player's own tapped physicalIds, plus a weight map, kept
 * even though every weight is flat 1 now -- resolveUntapChoice's own budget check reuses it either way)
 * for the player/UI to resolve later via resolveUntapChoice(), same "queue now, commit later" shape as
 * emitAndResolve's own TAP_REACTION_AVAILABLE pendingChoice.
 *
 * Also auto-resolves as "nothing untaps" (2026-08-22, found via tests/ai-game-runner.smoke.js going
 * stuck forever after the RESOURCE sheet grew to 24 cards shifted this fixed-seed game's RNG sequence
 * enough to finally trigger it) on the degenerate cmd.count<1 case, where no non-empty selection could
 * ever fit the budget. Without this, the queued choice was mathematically unsatisfiable, yet both
 * resolveUntapChoice (rejects an empty selection) and the human UI's own renderUntapChoice (only ever
 * shows a confirm button once selected.length>0) require a non-empty pick to resolve it -- the choice
 * would sit in state.pendingChoices forever, for a human and the AI driver alike. */
function runUntapChoice(state, index, context, cmd) {
  const tappedOwned = Object.keys(state.cards).filter(
    (id) => state.cards[id].ownerId === context.playerId && state.cards[id].tapped
  );
  const weights = {};
  for (const id of tappedOwned) weights[id] = untapChoiceWeight(index, state.cards[id].currentFaceId);
  const totalWeight = tappedOwned.reduce((sum, id) => sum + weights[id], 0);
  if (totalWeight <= cmd.count) {
    for (const id of tappedOwned) writableCard(state, id).tapped = false;
    return { success: true };
  }
  const cheapestWeight = Math.min(...tappedOwned.map((id) => weights[id]));
  if (cheapestWeight > cmd.count) {
    return { success: true }; // no candidate can ever fit the budget -- nothing untaps, no choice to offer
  }
  state.pendingChoices.push({
    id: nextPendingChoiceId(),
    playerId: context.playerId,
    kind: 'UNTAP_CHOICE',
    context: { candidates: tappedOwned, count: cmd.count, weights },
  });
  return { success: true };
}

/** Resolves a player's UNTAP_CHOICE pendingChoice (see runUntapChoice's own doc): chosenPhysicalIds must
 * all be among choice.context.candidates and their combined weight must not exceed choice.context.count
 * -- per user decision (2026-08-17), the player is free to spend less than the full budget (e.g. picking
 * one 1-weight card while leaving budget unused), not forced to maximize it. Untaps just the chosen
 * cards, leaving every other tapped card (the ones NOT picked) tapped. */
function resolveUntapChoice(state, playerId, chosenPhysicalIds) {
  const choiceIndex = state.pendingChoices.findIndex((c) => c.playerId === playerId && c.kind === 'UNTAP_CHOICE');
  if (choiceIndex === -1) return { success: false, reason: 'NO_PENDING_CHOICE' };
  const choice = state.pendingChoices[choiceIndex];
  const { candidates, weights, count } = choice.context;
  const uniqueChosen = new Set(chosenPhysicalIds);
  if (uniqueChosen.size !== chosenPhysicalIds.length || chosenPhysicalIds.length === 0 || chosenPhysicalIds.some((id) => !candidates.includes(id))) {
    return { success: false, reason: 'INVALID_SELECTION' };
  }
  const chosenWeight = chosenPhysicalIds.reduce((sum, id) => sum + weights[id], 0);
  if (chosenWeight > count) {
    return { success: false, reason: 'INVALID_SELECTION' };
  }
  for (const id of chosenPhysicalIds) writableCard(state, id).tapped = false;
  state.pendingChoices.splice(choiceIndex, 1);
  return { success: true };
}

/** SLOT1-6 columns that aren't "NONE" for areaRow, in order -- the same filter setup.js's prepareMaps
 * uses to size a fresh MapState.slots at game start. Duplicated here (not imported from board.js) to
 * avoid a require cycle, same rationale as evaluator.js's own duplicated parseMonumentThreshold. */
function activeSlotCount(areaRow) {
  return ['SLOT1', 'SLOT2', 'SLOT3', 'SLOT4', 'SLOT5', 'SLOT6'].filter((key) => areaRow[key] !== 'NONE').length;
}

function runSetCurrentArea(state, index, context, cmd) {
  if (!state.maps[cmd.mapId]) throw new ExecutionError(`Unknown map in state: ${cmd.mapId}`);
  const map = state.maps[cmd.mapId];
  map.currentAreaId = cmd.value;
  // 異端者/JOB006B (2026-10-12, per user data edit -- INST文言変更: "あなたがその支配者になったときその
  // 使用料は捨てられ あなた以外のプレイヤーが支配者になったときそれは回収できる") -- if the player who
  // just became this map's real owner is the SAME player who self-charged map.hereticBankerId (see
  // board.chargeHereticFee's own doc), their own banked fee is discarded here rather than staying
  // collectible -- "支配を手助けしただけ" for themselves, no self-benefit. Only ever non-null while
  // feeOwnerId was null (異端者's own eligibility gate), so this can never discard a REAL usage fee someone
  // else is owed; cleared unconditionally below since the old banked-fee tracking is resolved either way
  // (discarded here, or left in accumulatedFee for THIS new owner -- a different player -- to collect
  // normally via collectUsageFee).
  // 2026-12-02 INST変更「そのエリアを支配したプレイヤーは誰でも使用料を回収できます」で、異端者自身が支配者になった時に
  // 捨てる決まりはなくなった(異端者本人も回収できる)。hereticBankerIdは記録だけ残して、ここで消す。
  map.hereticBankerId = null;
  // Every "MAP{n}.CURRENT_AREA=..." assignment in the data is a tier upgrade (A->B or B->C)
  // triggered by the card the acting player just built/upgraded, so they become the fee owner.
  map.feeOwnerId = context.playerId;
  // Bug fix (2026-08-04, per user report: "A001 002などすべて 建築したりアップグレードしたときに
  // おかれているダイスがそのままでSLOTが空きません", contrasted against MAP001's own A->B flip which
  // *did* visibly free its slots) -- map.slots was left completely untouched here, still sized/filled
  // for the OLD area's SLOT1-6 layout even though the area itself just changed to a DIFFERENT layout
  // (different non-NONE columns/count, e.g. AREA003A -> AREA003B). Depending on whether the new area
  // happened to have fewer or more active slots than the old one, this either silently orphaned a
  // die (looked "freed" by accident) or, worse, left slot indices whose old occupant now blocked a
  // slot position that means something totally different under the new area's own rules. Any die
  // sitting in the old slots already did its job for the round (its PLACE/ONCE effects already ran --
  // turn-flow only ever checks die.placedMapId, never map.slots), so resetting this array to fresh
  // empty slots matching the new area is safe: it doesn't un-spend anything, it just retires a board
  // section that no longer exists in this shape (same fresh-array construction setup.prepareMaps uses).
  map.slots = Array.from({ length: activeSlotCount(getAreaRow(index, cmd.value)) }, () => []);
  return { success: true };
}

// ---------------------------------------------------------------------------
// Dice-value DSLs (SET_DICE_ANY / SET_DIE_VALUE / CHANGE_DIE_VALUE /
// GRANT_PLACE_ANYWHERE). All target "SELF" in every real card seen so far --
// there's no other scope to resolve. These are genuine player choices (which
// die, which of the offered values), so the choice must arrive via context
// (context.chosenDieId, and context.chosenValue / context.chosenDelta) --
// there is no default to fall back on. Successfully-targeted commands record
// context.lastTargetedDieId so a following GRANT_PLACE_ANYWHERE(THIS_DICE,...)
// in the same DSL field (e.g. B001A's "SET_DIE_VALUE(...);GRANT_PLACE_ANYWHERE(THIS_DICE,...)")
// can find the die without the caller repeating the id.
// ---------------------------------------------------------------------------

function requireOwnDie(state, context, dieId) {
  const player = getPlayer(state, context.playerId);
  const die = player.dice.find((d) => d.id === dieId);
  if (!die) throw new ExecutionError(`${context.playerId} has no die with id ${dieId}`);
  return die;
}

/** Marks `die` as changed this turn, snapshotting its pre-change value the FIRST time this happens this
 * turn (2026-08-24, per user request: "すべてのダイス目変更はターン終了時に変えた目が元に戻る") -- a
 * 2nd change to the same die later this same turn must not overwrite the snapshot with an already-
 * changed value, or applyTurnEnd's revert would land on the wrong number. Call BEFORE mutating die.value. */
/** ターン終了: 目を変えた(☆にした)ダイスを置かなかった、または目を変えたカードをこのターンに使わなかった(タップしていない)
 * 時、目を変えたカードのタップを戻す。宮廷人(JOB010)は戻さない(BZ+1をもらっているため)。戻したカードの面のidを
 * state.tapRefundEvents に {playerId, faceIds} で残す(画面がショップの下の赤い文で知らせる、main.js参照)。
 * 印(changedByCards)はここで消す。 (2026-11-24, per user「ダイス目変換をして使わなかったときは ターン終了時 …「基礎学問LV1」のタップを戻します とでて 戻すのはどう」+ 回答: カードの目を変えた時も同じ / 宮廷人は戻さない / ☆ダイスも同じ) */
const NO_REFUND_TAP_SOURCES = new Set(['JOB010']);
function refundUnusedValueChangeTaps(state, index, player) {
  const refund = new Set();
  // ダイスの目を変えて置かなかった時は、もうタップを戻さない (2026-12-22, per user「基礎学問の ダイスが配置されなかった場合ターン終了時
  // 元の目に戻る は必要でしょうか」→「はずしました」+ 回答「変えた目のまま」-- 変えた目は次の手番にも残るので、使ったことになる)。
  // カードのダイス目を変えた時(下)は今まで通り。
  for (const die of player.dice) {
    if (die.changedByCards) die.changedByCards = null;
  }
  for (const physicalId of player.ownedCardPhysicalIds) {
    const inst = state.cards[physicalId];
    if (!inst || !inst.changedByCards) continue;
    if (!inst.tapped) inst.changedByCards.forEach((id) => refund.add(id));
    writableCard(state, physicalId).changedByCards = null;
  }
  const faceIds = [];
  for (const id of refund) {
    if (NO_REFUND_TAP_SOURCES.has(id)) continue;
    const card = state.cards[id];
    if (!card || card.ownerId !== player.id || !card.tapped) continue;
    writableCard(state, id).tapped = false;
    faceIds.push(card.currentFaceId);
  }
  if (faceIds.length > 0) {
    if (!Array.isArray(state.tapRefundEvents)) state.tapRefundEvents = [];
    state.tapRefundEvents.push({ playerId: player.id, faceIds });
  }
}

function markDieValueChanged(die, context) {
  if (!die.valueChangedThisTurn) die.valueBeforeChangeThisTurn = die.value;
  die.valueChangedThisTurn = true;
  rememberChangedBy(die, context);
}

/* 目を変えたカードを覚える (2026-11-24, per user「ダイス目変換をして使わなかったときは ターン終了時 …「基礎学問LV1」のタップを戻します とでて 戻すのはどう」+ 回答: カードの目を変えた時も同じ / 宮廷人は戻さない / ☆ダイスも同じ):
 * ダイス(die.changedByCards)・カードの目(card.buildValueChangedBy)に、そのタップのカード(context.sourcePhysicalId)を足す。
 * ターン終了(applyTurnEnd)で、変えたダイスを置かなかった/目を変えたカードを使わなかった時、そのカードのタップを戻す。 */
function rememberChangedBy(target, context) {
  const source = context && context.sourcePhysicalId;
  if (!source) return;
  const list = target.changedByCards || [];
  if (!list.includes(source)) target.changedByCards = [...list, source];
}

/** The literal buildValue baked into faceId's own TAP field, if (and only if) that TAP resolves to a
 * bare BUILD(categories,N) with an explicit N -- e.g. 始まりの兆し(B004A/B004B)=1, 終わりの兆し
 * (B202A)=6/(B202B)=12, 移ろいの兆し(B006A)=4/(B006B)=9. null for anything else: no TAP field, no BUILD
 * command at all, or a BUILD with no explicit N (e.g. 革命の兆し's bare "BUILD(U)", which always uses
 * whatever the player's own owned-card upgrade set allows rather than a fixed dice-equivalent number).
 * A leading/trailing command alongside the BUILD (e.g. B004B's "BUILD(...,1);ADD(BZ)") doesn't disqualify
 * it -- only the BUILD command's own buildValue matters here. 2026-08-25, per user request: "カードの
 * ダイス目も変えられるようにしたい" -- this is the generic, data-driven detection (not scoped to any one
 * card id) that decides which owned cards are eligible targets for SET_DIE_VALUE/CHANGE_DIE_VALUE/
 * MONUMENT_CHANGE_DIE_VALUE's own context.chosenCardPhysicalId targeting option, see
 * requireOwnBuildValueCard's own doc. */
function cardOwnFixedBuildValue(index, faceId) {
  let row;
  try { row = getCardRow(index, faceId); } catch (e) { return null; }
  if (!row.TAP) return null;
  const buildCmd = lowerProgram(parse(row.TAP)).find((c) => c.type === 'BUILD');
  if (!buildCmd || buildCmd.buildValue === null) return null;
  return buildCmd.buildValue;
}

/** Resolves physicalId into {inst, baseValue} if it's a card playerId actually owns AND is eligible for
 * dice-value-changer targeting (cardOwnFixedBuildValue returns non-null for it) -- null otherwise (not
 * owned, or not an eligible "fixed BUILD value" card). baseValue is the card's own printed/DSL-literal
 * N, used by runChangeCardBuildValue as the starting point for a delta-based change when no override is
 * active yet. */
function requireOwnBuildValueCard(state, index, context, physicalId) {
  const player = getPlayer(state, context.playerId);
  if (!player.ownedCardPhysicalIds.includes(physicalId)) return null;
  const inst = state.cards[physicalId];
  const baseValue = cardOwnFixedBuildValue(index, inst.currentFaceId);
  if (baseValue === null) return null;
  return { inst, baseValue };
}

/** SET_DIE_VALUE/SET_DICE_ANY targeting a card instead of a die (context.chosenCardPhysicalId) --
 * REPLACES the card's own effective build value outright with chosenValue, same "set to exactly this"
 * semantics as the die version (not a delta). See requireOwnBuildValueCard's own doc for eligibility. */
function runSetCardBuildValue(state, index, context, choices, physicalId) {
  if (context.chosenValue === undefined) {
    return { success: false, reason: 'CHOICE_REQUIRED', need: [`chosenValue (one of ${choices})`] };
  }
  if (choices && !choices.includes(context.chosenValue)) {
    return { success: false, reason: 'INVALID_CHOICE', allowed: choices };
  }
  const target = requireOwnBuildValueCard(state, index, context, physicalId);
  if (!target) return { success: false, reason: 'INVALID_BUILD_VALUE_CARD' };
  const changedCard = writableCard(state, physicalId);
  changedCard.buildValueOverride = context.chosenValue;
  rememberChangedBy(changedCard, context);
  context.lastTargetedCardPhysicalId = physicalId;
  return { success: true };
}

/** CHANGE_DIE_VALUE/MONUMENT_CHANGE_DIE_VALUE targeting a card instead of a die -- ADDS delta to the
 * card's CURRENT effective value (its own already-active override if one exists this turn, else its
 * baked-in DSL literal), same "current value, offset by delta" semantics as the die version, and same
 * no-wrap math (executor.runChangeDieValue's own doc) -- a card's own effective value can go out of
 * 1..6 range too (e.g. 移ろいの兆し at 4, +2 twice reaching 8), simply meaning fewer/no BUILD candidates
 * qualify when it's actually used, same as an out-of-range die naturally finds nothing at DICE_MIN=0. */
function runChangeCardBuildValue(state, index, context, delta, physicalId) {
  const target = requireOwnBuildValueCard(state, index, context, physicalId);
  if (!target) return { success: false, reason: 'INVALID_BUILD_VALUE_CARD' };
  const current = target.inst.buildValueOverride !== null ? target.inst.buildValueOverride : target.baseValue;
  const changedCard = writableCard(state, physicalId);
  changedCard.buildValueOverride = current + delta;
  rememberChangedBy(changedCard, context);
  context.lastTargetedCardPhysicalId = physicalId;
  return { success: true };
}

function runSetDiceAny(state, context) {
  if (context.chosenDieId === undefined || context.chosenValue === undefined) {
    return { success: false, reason: 'CHOICE_REQUIRED', need: ['chosenDieId', 'chosenValue (1-6)'] };
  }
  const die = requireOwnDie(state, context, context.chosenDieId);
  markDieValueChanged(die, context);
  die.value = context.chosenValue;
  context.lastTargetedDieId = die.id;
  return { success: true };
}

function runSetDieValue(state, index, context, cmd) {
  // 2026-08-25, per user request: this ability can target one of the player's own owned "fixed BUILD
  // value" cards (始まりの兆し etc.) instead of a real die -- see requireOwnBuildValueCard's own doc.
  if (context.chosenCardPhysicalId !== undefined) {
    return runSetCardBuildValue(state, index, context, cmd.choices, context.chosenCardPhysicalId);
  }
  if (context.chosenDieId === undefined || context.chosenValue === undefined) {
    return { success: false, reason: 'CHOICE_REQUIRED', need: ['chosenDieId or chosenCardPhysicalId', `chosenValue (one of ${cmd.choices})`] };
  }
  if (!cmd.choices.includes(context.chosenValue)) {
    return { success: false, reason: 'INVALID_CHOICE', allowed: cmd.choices };
  }
  const die = requireOwnDie(state, context, context.chosenDieId);
  markDieValueChanged(die, context);
  die.value = context.chosenValue;
  context.lastTargetedDieId = die.id;
  return { success: true };
}

function runChangeDieValue(state, index, context, cmd) {
  if (context.chosenCardPhysicalId !== undefined) {
    if (context.chosenDelta === undefined) {
      return { success: false, reason: 'CHOICE_REQUIRED', need: [`chosenDelta (one of ${cmd.choices})`] };
    }
    if (!cmd.choices.includes(context.chosenDelta)) {
      return { success: false, reason: 'INVALID_CHOICE', allowed: cmd.choices };
    }
    return runChangeCardBuildValue(state, index, context, context.chosenDelta, context.chosenCardPhysicalId);
  }
  if (context.chosenDieId === undefined || context.chosenDelta === undefined) {
    return { success: false, reason: 'CHOICE_REQUIRED', need: ['chosenDieId or chosenCardPhysicalId', `chosenDelta (one of ${cmd.choices})`] };
  }
  if (!cmd.choices.includes(context.chosenDelta)) {
    return { success: false, reason: 'INVALID_CHOICE', allowed: cmd.choices };
  }
  const die = requireOwnDie(state, context, context.chosenDieId);
  markDieValueChanged(die, context);
  // No wrap (2026-08-24, per user request: "ダイス目変更循環しない" -- 1-1->0, 6+1->7, 6+2->8, replacing
  // the old modulo-6 cycling). 7+ is displayed as a plain digit (confirmed with the user), same as
  // dieFace()'s existing out-of-1..6 fallback already did for anything unexpected.
  die.value = die.value + context.chosenDelta;
  context.lastTargetedDieId = die.id;
  return { success: true };
}

/** MONUMENT_CHANGE_DIE_VALUE(SELF+2) -- 2026-08-24, JOB007/宮廷人's revised TAP (see command-builder.
 * lowerMonumentChangeDieValue's own doc). Same mechanic as runChangeDieValue just above (no wrap,
 * markDieValueChanged snapshot for applyTurnEnd's revert-if-unplaced), but cmd.delta is a fixed number
 * baked in at DSL-lowering time rather than a player-chosen one of several choices -- only
 * context.chosenDieId (or, 2026-08-25, context.chosenCardPhysicalId) is needed, never a chosenDelta. */
function runMonumentChangeDieValue(state, index, context, cmd) {
  if (context.chosenCardPhysicalId !== undefined) {
    return runChangeCardBuildValue(state, index, context, cmd.delta, context.chosenCardPhysicalId);
  }
  // context.skipDieChange (2026-09-06, per user request: JOB007/宮廷人's own TAP -- "ADD(BZ);
  // MONUMENT_CHANGE_DIE_VALUE(SELF+3);BLOCK_BUILD(...)" -- used to be entirely unusable whenever the
  // player had no die/card worth +3'ing (chosenDieId/chosenCardPhysicalId both required, or this returned
  // CHOICE_REQUIRED and the whole atomic TAP program failed before ever reaching ADD(BZ)) -- "+3したい
  // 対象がないとき +3しなくても軽減能力だけでも使えるようにして": an explicit skip lets the rest of the
  // program (ADD(BZ), BLOCK_BUILD) still commit, simply leaving every die/card untouched. Distinct from
  // omitting both fields outright (still CHOICE_REQUIRED below) so a caller must actively choose to skip,
  // never skip by accident.
  if (context.skipDieChange) return { success: true };
  if (context.chosenDieId === undefined) {
    return { success: false, reason: 'CHOICE_REQUIRED', need: ['chosenDieId or chosenCardPhysicalId or skipDieChange'] };
  }
  const die = requireOwnDie(state, context, context.chosenDieId);
  markDieValueChanged(die, context);
  die.value = die.value + cmd.delta;
  context.lastTargetedDieId = die.id;
  return { success: true };
}

function runGrantPlaceAnywhere(state, context, cmd) {
  if (cmd.target === 'THIS_DICE' && context.chosenCardPhysicalId !== undefined) {
    // The preceding SET_DIE_VALUE/CHANGE_DIE_VALUE/MONUMENT_CHANGE_DIE_VALUE in this same TAP field
    // targeted a card's own build value instead of a real die (2026-08-25) -- there's no die to grant
    // this to, and that's fine: the perk simply doesn't apply this time, it doesn't block the rest of
    // the TAP (a card was already successfully changed by the time this runs).
    return { success: true };
  }
  const dieId = cmd.target === 'THIS_DICE' ? context.lastTargetedDieId : undefined;
  if (!dieId) return { success: false, reason: 'NO_TARGET_DICE' };
  const die = requireOwnDie(state, context, dieId);
  die.placeAnywhereThisTurn = true;
  return { success: true };
}

/** SET_WILDCARD(SELF,THIS_TURN) or SET_WILDCARD(THIS_DICE,THIS_TURN) (B001B's TAP, 2026-10-19) -- grants
 * one die the same ☆ treatment JOB003/道化's hasWildcardDice gives every die a 道化 player owns (see
 * board.placeWildcardDie/placeDiceGroup's own doc on what that actually means for placement). Unlike
 * SET_DIE_VALUE there is no value to choose, so SELF only ever needs context.chosenDieId (which of the
 * player's own unplaced dice), never a chosenValue -- this is the standalone, first-command form.
 * THIS_DICE instead reuses context.lastTargetedDieId set by a PRECEDING SET_DIE_VALUE/CHANGE_DIE_VALUE/
 * MONUMENT_CHANGE_DIE_VALUE in the same TAP field, same resolution as runGrantPlaceAnywhere just above
 * (including that function's "no die to grant it to" no-op when the preceding command targeted a card's
 * build value instead of a real die). */
function runSetWildcard(state, context, cmd) {
  if (cmd.target === 'SELF') {
    if (context.chosenDieId === undefined) return { success: false, reason: 'CHOICE_REQUIRED', need: ['chosenDieId'] };
    const die = requireOwnDie(state, context, context.chosenDieId);
    die.isWildcardThisTurn = true;
    rememberChangedBy(die, context);
    context.lastTargetedDieId = die.id;
    return { success: true };
  }
  if (cmd.target === 'THIS_DICE' && context.chosenCardPhysicalId !== undefined) {
    return { success: true };
  }
  const dieId = cmd.target === 'THIS_DICE' ? context.lastTargetedDieId : undefined;
  if (!dieId) return { success: false, reason: 'NO_TARGET_DICE' };
  const die = requireOwnDie(state, context, dieId);
  die.isWildcardThisTurn = true;
  return { success: true };
}

/** BLOCK_BUILD(category,THIS_TURN) -- confirmed 2026-08-04: using JOB004's TAP (CHANGE(3K,2BZ)) blocks
 * that player from building a monument for the rest of the turn. Only THIS_TURN scope exists today;
 * board.getBuildCandidates is the single choke point that reads this list, so every BUILD(M) path
 * (AREA action, bare TAP, QST reward) is blocked uniformly with no per-path special-casing. */
function runBlockBuild(state, context, cmd) {
  const player = getPlayer(state, context.playerId);
  if (!player.blockedBuildCategoriesThisTurn.includes(cmd.category)) {
    player.blockedBuildCategoriesThisTurn.push(cmd.category);
  }
  return { success: true };
}

/** MONUMENT_DICE_DISCOUNT(n,THIS_TURN) -- 2026-08-18, JOB007/密使's revised TAP ("モニュメントの必要
 * ダイスを2下げる"). Only THIS_TURN scope exists today, same as BLOCK_BUILD -- board.getBuildCandidates
 * is the single choke point that reads this (subtracted from each monument's own DICE threshold, floored
 * at 0 so a large enough discount just makes every monument buildable regardless of dice value), so every
 * BUILD(M) path is discounted uniformly with no per-path special-casing. Sums across grants rather than
 * BLOCK_BUILD's dedup-by-category (a discount is a magnitude, not a boolean flag). */
function runMonumentDiceDiscount(state, context, cmd) {
  const player = getPlayer(state, context.playerId);
  player.monumentDiceDiscountThisTurn += cmd.amount;
  return { success: true };
}

// ---------------------------------------------------------------------------
// Free actions (confirmed 2026-07-29, corrected 2026-08-02, [[project-dice-wp-dsl-spec]]): A/B/C/Z->K
// and usage-fee collection are NOT DSL/card effects -- they're a fixed mechanic every player can use,
// independent of CONVERT_LIMIT. A/B/C/Z->K have NO usage limit at all (confirmed by the user 2026-08-02:
// "A→K B→K C→K Z→K wD→Kに回数制限ありません", back when wD->2K still existed as a 5th one of these --
// see below) -- repeatable any number of times during the player's own turn, limited only by having the
// resource to pay each time. Usage-fee collection has no limit either (2026-08-06, reversing its earlier
// once-per-round-shared-tap rule -- see collectUsageFee's own doc), gated purely by each map's own
// accumulatedFee instead.
// Their gain side uses grantResource, not grantResourceAndEmitGet (corrected 2026-08-03, per user
// feedback: "JOB ON(GET(K),CHANGE(K,Z)) フリーアクションのA→K等に反応してしまいます...ADD(K)やADD(K,A)
// などにのみ反応するように") -- these free actions specifically don't trigger ON(GET(...),...)
// reactions (otherwise JOB005A's K->Z reaction fired every time a player used the A->K free action, an
// effectively-free extra Z the user judged far too strong). NOTE this narrower scope (2026-08-04): this
// used to also apply to every CHANGE(...) DSL command (see runChange), but that was reverted -- genuine
// CHANGE commands on cards/AREAs (e.g. AREA007's CHANGE((A,B,C),D)) DO fire GET again, only these
// built-in free actions stay silent.
// wD->2K was abolished (2026-08-07, per user request: "wD→２Kのフリーアクション廃止します コードも削除
// してください") -- white dice have no free-action conversion to K anymore (they're still spent via
// card/AREA effects, and still auto-overflow to 2K past the 5-die cap via grantOneDie, an unrelated
// always-on rule this removal doesn't touch).
// ---------------------------------------------------------------------------

const FREE_ACTION_DEFS = {
  A_K: { pay: 'A', payCount: 1, gain: 'K', gainCount: 1 },
  B_K: { pay: 'B', payCount: 1, gain: 'K', gainCount: 1 },
  C_K: { pay: 'C', payCount: 1, gain: 'K', gainCount: 1 },
  Z_K: { pay: 'Z', payCount: 1, gain: 'K', gainCount: 1 },
};

/** @param {string} freeActionId - one of game-state's FREE_ACTION_IDS (fee collection is separate, see collectUsageFee below) */
function tryFreeAction(state, index, playerId, freeActionId) {
  const def = FREE_ACTION_DEFS[freeActionId];
  if (!def) throw new ExecutionError(`Unknown free action: ${freeActionId}`);
  if (!tryPay(state, playerId, def.pay, def.payCount)) {
    return { success: false, reason: 'INSUFFICIENT_RESOURCES' };
  }
  // grantResource, not grantResourceAndEmitGet -- see runChange's matching comment on why free actions
  // (pay-X-get-Y conversions, same as CHANGE) don't trigger ON(GET(...),...) reactions.
  grantResource(state, index, playerId, def.gain, def.gainCount);
  return { success: true };
}

/** Collects a map's accumulated K fee for its owner, as the FEE_COLLECT free action. Unlike the other 5
 * free actions (tryFreeAction, deliberately silent -- see FREE_ACTION_DEFS' comment on JOB005A), fee
 * collection DOES emit GET(K) (corrected 2026-08-04, per user feedback: "使用料回収のフリーアクションで
 * JOB005が反応しなくなりました...これはフリーアクションですが反応するように" -- the user wants this one
 * free action, specifically, to still trigger ON(GET(K),...) reactions like JOB005A's K->Z). No tap/round
 * limit at all (2026-08-06, per user feedback: "使用料回収は未回収の使用料がある限り何回でも使えるように
 * かえてください" -- reverses the previous "once per round, shared across every map" rule; a player who
 * owns 2+ tiered-up AREAs, or whose one AREA re-accrues fee from another placement later the same round,
 * can now collect from each of those in turn). The map.accumulatedFee<=0 check below is what naturally
 * prevents collecting the same not-yet-replenished fee twice, without any separate tap bookkeeping. Needs
 * index/context (not just playerId) purely to reach grantResourceAndEmitGet/emitAndResolve's event-chain
 * machinery -- context only needs playerId, same shape as every other engine entry point. */
function collectUsageFee(state, index, context, mapId) {
  const map = state.maps[mapId];
  if (!map) throw new ExecutionError(`Unknown map: ${mapId}`);
  if (map.feeOwnerId !== context.playerId) return { success: false, reason: 'NOT_FEE_OWNER' };
  if (map.accumulatedFee <= 0) return { success: false, reason: 'NO_FEE_TO_COLLECT' };
  const amount = map.accumulatedFee;
  const resource = map.accumulatedFeeResource || 'K';
  const parts = accumulatedFeeParts(map);
  const dieValues = [...(map.accumulatedFeeDice || [])];
  clearAccumulatedFee(map);
  // 内訳ごとに受け取る (2026-12-30、accumulatedFeeParts参照)。白ダイスは目のまま、すぐ使える白ダイスになる
  // (per user 回答「すぐ使える白ダイス」-- 上限を超えた分はなくなる)。
  for (const r of Object.keys(parts)) {
    if (r === 'wD') {
      const owner = getPlayer(state, context.playerId);
      for (let i = 0; i < parts[r]; i++) {
        const value = i < dieValues.length ? dieValues[i] : rollDie(state.rng);
        if (grantWhiteDieWithValue(state, index, owner, value)) emitAndResolve(state, index, context, 'GET', 'wD');
      }
    } else {
      grantResourceAndEmitGet(state, index, context, r, parts[r]);
    }
  }
  // ふつうの使用料は今まで通り {success, amount, resource}。違う資源が混ざる時・白ダイスの時だけ内訳も返す。
  return resource === 'MIXED' || resource === 'wD' ? { success: true, amount, resource, parts, dieValues } : { success: true, amount, resource };
}

/** Untaps every free action for every player. Call once at ROUND end (not per-turn). */
function resetFreeActionsForNewRound(state) {
  for (const player of state.players) {
    for (const id of Object.keys(player.freeActionTaps)) player.freeActionTaps[id] = false;
  }
}

// ---------------------------------------------------------------------------
// Auto/manual mode (confirmed 2026-07-29): current setting only -- the
// auto-fire trigger condition itself is not yet designed, see
// [[project-dice-wp-flow-spec]]. Nothing calls these two yet.
// ---------------------------------------------------------------------------

function isFreeActionAutoMode(state, playerId, freeActionId) {
  return getPlayer(state, playerId).freeActionAutoMode[freeActionId];
}

function setFreeActionAutoMode(state, playerId, freeActionId, isAuto) {
  getPlayer(state, playerId).freeActionAutoMode[freeActionId] = isAuto;
}

/** Card TAP-ability auto/manual: player override if set, else the card's data-sheet AUTO default. */
function isCardAutoMode(state, index, playerId, physicalId) {
  const player = getPlayer(state, playerId);
  if (physicalId in player.cardAutoModeOverrides) return player.cardAutoModeOverrides[physicalId];
  const row = getCardRow(index, state.cards[physicalId].currentFaceId);
  return getCardAutoDefault(row);
}

function setCardAutoMode(state, playerId, physicalId, isAuto) {
  getPlayer(state, playerId).cardAutoModeOverrides[physicalId] = isAuto;
}

const NOT_IMPLEMENTED_TYPES = new Set(['BUILD']);

// Command types that only describe standing PASSIVE/TURNEND rules; they are
// never "run" directly through runCommand -- they're read by
// getPassiveRules()/applyTurnEnd() instead. Reaching here means a caller
// tried to execute one as if it were an immediate action.
const RULE_ONLY_TYPES = new Set([
  'REPLACE_ADD',
  'VP_MODIFIER',
  'CONVERT_LIMIT',
  'MODIFY_CONVERT_VALUE',
  'RESOURCE_LIMIT',
  'RESOURCE_TOTAL_LIMIT',
  'FORCE_CONVERT',
  'BLOCK_UPGRADE_UNLESS_QST_RANK',
  'VP_PENALTY_IF_BELOW',
  'VP_PENALTY_PER',
  'BLOCK_COLOR_DIE_REUSE',
  'PASS_COLOR_DIE_BONUS',
  'WHITE_DICE_CAP',
  'WILDCARD_DICE',
  'ON',
]);

/**
 * Executes one lowered Command immediately. Use for ONCE effects, TAP
 * activations (plain, non-ON content), and ON-handler effects fired via
 * emit(). Not atomic by itself -- callers running multiple statements from
 * one DSL field should use runProgram(), which snapshots/restores on failure.
 */
function runCommand(state, index, context, cmd) {
  switch (cmd.type) {
    case 'ADD': return runAdd(state, index, context, cmd);
    case 'PAY': return runPay(state, index, context, cmd);
    case 'CHANGE': return runChange(state, index, context, cmd);
    case 'UNTAP': return runUntap(state, context, cmd);
    case 'UNTAP_ALL': return runUntapAll(state, index, context, cmd);
    case 'UNTAP_CHOICE': return runUntapChoice(state, index, context, cmd);
    case 'SET_CURRENT_AREA': return runSetCurrentArea(state, index, context, cmd);
    case 'SET_DICE_ANY': return runSetDiceAny(state, context);
    case 'SET_DIE_VALUE': return runSetDieValue(state, index, context, cmd);
    case 'CHANGE_DIE_VALUE': return runChangeDieValue(state, index, context, cmd);
    case 'MONUMENT_CHANGE_DIE_VALUE': return runMonumentChangeDieValue(state, index, context, cmd);
    case 'GRANT_PLACE_ANYWHERE': return runGrantPlaceAnywhere(state, context, cmd);
    case 'SET_WILDCARD': return runSetWildcard(state, context, cmd);
    case 'BLOCK_BUILD': return runBlockBuild(state, context, cmd);
    case 'MONUMENT_DICE_DISCOUNT': return runMonumentDiceDiscount(state, context, cmd);
    case 'IF':
      return evalCondition(state, index, context.playerId, cmd.condition)
        ? runCommand(state, index, context, cmd.effect)
        : cmd.elseEffect ? runCommand(state, index, context, cmd.elseEffect) : { success: true, skipped: true };
    default:
      if (NOT_IMPLEMENTED_TYPES.has(cmd.type)) {
        throw new NotImplementedError(`${cmd.type} is not implemented yet (needs the board/shop system)`);
      }
      if (RULE_ONLY_TYPES.has(cmd.type)) {
        throw new ExecutionError(`${cmd.type} is a standing rule, not a directly-runnable command`);
      }
      throw new ExecutionError(`Unknown command type: ${cmd.type}`);
  }
}

/**
 * Parses+lowers+runs every statement in a DSL field, atomically: if any
 * statement fails, the whole field's effect is rolled back (checkpoint via
 * structuredClone, mutate the live object back in place).
 *
 * CAUTION: on rollback, state's nested objects (state.players, state.cards,
 * every die, ...) are replaced wholesale with fresh clones -- the top-level
 * `state` reference stays valid, but any reference you grabbed into it
 * beforehand (a `player` or `die` variable, say) goes stale and silently
 * stops reflecting reality. Always re-look-up by id from `state` *after*
 * calling runProgram(), never hold a nested reference across the call.
 */
function runProgram(state, index, context, dslText) {
  if (!dslText) return { success: true };
  return withGrantBatch(() => runProgramInBatch(state, index, context, dslText));
}
function runProgramInBatch(state, index, context, dslText) {
  const commands = lowerProgram(parse(dslText));
  // 命令が1つだけの時は、元に戻すための盤面のコピーを取らない (2026-11-24, per user「(AIを早くする案)すすめて」 -- この
  // コピーがAIの考える時間の2割ほどを使っていた)。1つの命令は失敗する時は何も変えずに失敗する(8試合・失敗12268回で、
  // 失敗の後に盤面が変わっていたことは一度もなかった)ので、戻す物が無い。2つ以上の時は、前の命令の分を戻すために今までどおり。
  if (commands.length === 1) {
    const result = runCommand(state, index, context, commands[0]);
    return result.success ? { success: true } : result;
  }
  // 戻す用のコピーは、カードを共有するコピー(cloneStateCow)にする (2026-11-25, per user「まだありそうですか」→「すべておねがい」) -- 共有中のカードは書き換える時に
  // 写される(writableCard)ので、戻す用のカードは変わらない。
  // 本番の盤面(isCowCardsでない)は今までどおりふつうのコピー。
  const before = isCowCards(state.cards) ? cloneStateCow(state) : cloneState(state);
  for (const cmd of commands) {
    const result = runCommand(state, index, context, cmd);
    if (!result.success) {
      Object.keys(state).forEach((k) => delete state[k]);
      Object.assign(state, before);
      return result;
    }
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// TURNEND
// ---------------------------------------------------------------------------

/** Every currently-active RESOURCE_LIMIT cap this player is under, from their owned cards' TURNEND
 * rules -- {resource: limit}, the MINIMUM limit per resource if more than one owned card caps the same
 * resource (matches applyTurnEnd's own sequential -1-if-over handling below: applying several
 * RESOURCE_LIMIT rules to the same resource in one TURNEND is governed by whichever limit is smallest,
 * regardless of application order). Read-only, no mutation -- added 2026-08-10 for the AI Evaluator (per
 * user request: "K MAX7の時 1K+7Kで8Kになるのは 減らして7Kとして評価" -- score a RESOURCE_LIMIT-capped
 * resource at its true post-TURNEND value, not its raw current count).
 *
 * NOTE (2026-09-14, per user request "暴食の7Kを超えたKターン終了時に1Kだけ減らすように変更"): the
 * caller can no longer just do Math.min(have, limit) using the limit returned here -- applyTurnEnd only
 * ever subtracts 1 when over, it doesn't clamp straight to the limit -- see Evaluator.score()'s own
 * "have > limit ? have - 1 : have" for the corrected formula. This function itself still only reports
 * the limit (and whether resources are even capped at all), which is all the caller needs alongside its
 * own `have`. */
function activeResourceLimits(state, index, playerId) {
  const limits = {};
  for (const { row } of ownedCardRows(state, index, playerId)) {
    if (!row.TURNEND) continue;
    for (const cmd of lowerProgram(parse(row.TURNEND))) {
      if (cmd.type !== 'RESOURCE_LIMIT') continue;
      if (limits[cmd.resource] === undefined || cmd.limit < limits[cmd.resource]) limits[cmd.resource] = cmd.limit;
    }
  }
  return limits;
}

/** Pre-check: RESOURCE_TOTAL_LIMIT rules, an unpaid usage fee (see PlayerState.pendingFee in
 * game-state.js), and an unresolved UNTAP_CHOICE (2026-08-20 bug fix, per user report: "農夫を獲得した時
 * アンタップするカードを選ばなくても進めてしまう...他の操作（ダイス配置など）ができてしまう" -- this
 * pendingChoice used to gate nothing at all here, so a player could freely end their turn -- and, per
 * main.js's own matching fix, place dice/use free actions/bare-TAP -- while renderUntapChoice's own panel
 * sat there unresolved. The AI driver already resolves UNTAP_CHOICE synchronously right after the move
 * that creates it, before ever calling canEndTurn again -- see game-runner.js's driveTurn -- so this
 * never actually blocks AI play, only a human player skipping the choice) block TURNEND entirely until
 * satisfied. */
function canEndTurn(state, index, playerId) {
  const player = getPlayer(state, playerId);
  const violations = [];
  for (const { row } of ownedCardRows(state, index, playerId)) {
    if (!row.TURNEND) continue;
    for (const cmd of lowerProgram(parse(row.TURNEND))) {
      if (cmd.type !== 'RESOURCE_TOTAL_LIMIT') continue;
      const total = cmd.resources.reduce((sum, r) => sum + (player.resources[r] || 0), 0);
      if (total > cmd.limit) violations.push(cmd);
    }
  }
  // USAGE_FEE VP-escape (2026-08-27, per user request: "すべての資源がなく支払いができないときは 足りない
  // 1Kにつき-1VPされて支払いにあてる ただし1Aでも資源があるときはできない"; boundary corrected 2026-08-31,
  // per user bug report -- see board.planFeeConversion's own doc for the matching conversion-order spec):
  // only when the player holds literally none of A/B/C/Z -- the resources a free action could still turn
  // INTO K -- does an unpayable fee stop blocking TURNEND; even a single unit of any of them (even if
  // genuinely insufficient to cover the whole fee) means the normal block still applies, matching the
  // user's own stated boundary. K itself is deliberately EXCLUDED from this check (unlike the original
  // 2026-08-27 version, which checked K too): K is the actual payment currency, not a "still-unconverted"
  // resource, so a player who has already converted every last A/B/C/Z into K and is STILL short (e.g. 1K
  // converted from a lone A, fee needs 3K) held nothing left to convert, yet the old K-inclusive check kept
  // finding that same leftover K "convertible" and blocking forever -- a genuine softlock, since there was
  // no further action that could ever raise K again this turn. See applyTurnEnd's own doc for how the
  // shortfall actually gets paid via VP instead once this lets TURNEND through.
  // 〇以外の使用料(赤〇/青〇/黄〇、2026-11-09)は止めない: 足りない分は-1VP (applyTurnEnd)。
  if (player.pendingFee && feeResource(player.pendingFee) === 'K' && (player.resources.K || 0) < player.pendingFee.amount) {
    const hasAnyConvertibleResource = ['A', 'B', 'C', 'Z'].some((r) => (player.resources[r] || 0) > 0);
    if (hasAnyConvertibleResource) {
      violations.push({ type: 'USAGE_FEE', ...player.pendingFee });
    }
  }
  if (state.pendingChoices.some((c) => c.playerId === playerId && c.kind === 'UNTAP_CHOICE')) {
    violations.push({ type: 'UNTAP_CHOICE' });
  }
  return { ok: violations.length === 0, violations };
}

/** Applies RESOURCE_LIMIT (auto-discard) and FORCE_CONVERT rules. Call after canEndTurn().ok is true. */
/** 心配(CON006A)とパンとサーカス(TURNENDがCHANGE(nANY,...))を両方持っていて、心配の判定の時に〇が0なら、パンとサーカスで払う
 * 資源のうち1個を先に〇へ変える(〇から払うので、払う数・もらうVPは変わらない) (2026-11-27, per user「その時も自動変換して
 * -1VPされないように」)。resources: 心配の判定の直前の資源(使用料・ほかのターン終了時の効果の後)。変える資源(A/B/C/Z)かnull。 */
const WORRY_FACE_ID_FOR_ANY_PAY = 'CON006A';
function worryAnyPayAutoConvertResource(state, index, playerId, resources) {
  const player = getPlayer(state, playerId);
  if (player.worryAbilityDisabled || (resources.K || 0) > 0) return null;
  if (!player.ownedCardPhysicalIds.some((id) => state.cards[id] && state.cards[id].currentFaceId === WORRY_FACE_ID_FOR_ANY_PAY)) return null;
  const anyPays = ownedCardRows(state, index, playerId)
    .filter(({ row }) => row.TURNEND && /^CHANGE\(\d*ANY,/.test(String(row.TURNEND).trim()))
    .some(({ row }) => anyPayNeedOfText(row.TURNEND, resources) > 0);
  if (!anyPays) return null;
  const pay = defaultAnyPayment({ ...resources, K: 0 }, 1, anyPayPrimary(state, index, playerId));
  return pay ? Object.keys(pay)[0] : null;
}

/** 巫女とパンとサーカスの順番で、ターン終了の結果(資源)が変わるか (2026-12-13、applyTurnEndのanyPayFirst参照)。
 * 変わる時だけ { ordinaryFirst, anyPayFirst }(それぞれターン終了後の資源 {K,A,B,C,Z,VP}) を返し、変わらない・両方を
 * 持っていない時はnull。盤面は変えない(コピーで両方を試す)。 */
const TURN_END_ORDER_RESOURCES = ['K', 'A', 'B', 'C', 'Z', 'VP'];
function turnEndOrderOptions(state, index, playerId) {
  const player = getPlayer(state, playerId);
  if (!player) return null;
  let hasAnyPay = false;
  let hasOrdinary = false;
  for (const { row } of ownedCardRows(state, index, playerId)) {
    const text = String(row.TURNEND || '').trim();
    if (!text) continue;
    if (/^CHANGE\(\d*ANY,/.test(text)) hasAnyPay = true;
    else if (!/^(RESOURCE_LIMIT|RESOURCE_TOTAL_LIMIT|UNTAP|FORCE_CONVERT)\(/.test(text)) hasOrdinary = true;
  }
  if (!hasAnyPay || !hasOrdinary) return null;
  const tryOrder = (anyPayFirst) => {
    const copy = structuredClone(state);
    const p = getPlayer(copy, playerId);
    p.turnEndAnyPayFirst = anyPayFirst;
    const { kBeforeAnyPay } = applyTurnEnd(copy, index, playerId);
    // 心配(CON006A)の-1VPも結果に入れる (2026-12-21, per user「結果のところに 心配の -1VPが 書いてないと思う」)。判定は
    // turn-flow.applyWorryPenaltyと同じ(パンとサーカスで払う前の〇が0なら-1VP)。executorはturn-flowを呼べないのでここに写す。
    if (!p.worryAbilityDisabled && (kBeforeAnyPay || 0) <= 0
      && p.ownedCardPhysicalIds.some((id) => copy.cards[id] && copy.cards[id].currentFaceId === 'CON006A')) {
      p.resources.VP = (p.resources.VP || 0) - 1;
    }
    const out = {};
    for (const r of TURN_END_ORDER_RESOURCES) out[r] = p.resources[r] || 0;
    return out;
  };
  const ordinaryFirst = tryOrder(false);
  const anyPayFirst = tryOrder(true);
  if (TURN_END_ORDER_RESOURCES.every((r) => ordinaryFirst[r] === anyPayFirst[r])) return null;
  return { ordinaryFirst, anyPayFirst };
}

/** turnEndOrderOptionsの2つのうち、片方がどの資源も同じか多い(=どちらでも損をしない)ならその順番(true=パンとサーカスが先)、
 * どちらも一長一短ならnull (2026-12-13, per user「それ以外は出てこない は 自動で 得な方を選ぶ」-- 人に聞くのはnullの時だけ)。 */
function turnEndOrderAutoChoice(opts) {
  if (!opts) return null;
  const geq = (x, y) => TURN_END_ORDER_RESOURCES.every((r) => x[r] >= y[r]);
  if (geq(opts.anyPayFirst, opts.ordinaryFirst)) return true;
  if (geq(opts.ordinaryFirst, opts.anyPayFirst)) return false;
  return null;
}

/** 一長一短(turnEndOrderAutoChoiceがnull)の時に、AI・ナビが選ぶ順番 (2026-12-21, per user のバグ報告「巫女が先を進めてくるが逆では」
 * + 回答「資源はパンとサーカスに持っていかれるので単純に多いほうがいい」): VPが多い方、VPが同じなら残る資源(〇・赤〇・青〇・黄〇・人脈)の
 * 合計が多い方。それも同じならnull(両方を候補にして評価値で選ぶ)。true=パンとサーカスが先。人には今まで通り選ぶ画面を出す。 */
function turnEndOrderPreferred(opts) {
  if (!opts) return null;
  if (opts.anyPayFirst.VP !== opts.ordinaryFirst.VP) return opts.anyPayFirst.VP > opts.ordinaryFirst.VP;
  const total = (x) => ['K', 'A', 'B', 'C', 'Z'].reduce((s, r) => s + (x[r] || 0), 0);
  const a = total(opts.anyPayFirst);
  const o = total(opts.ordinaryFirst);
  return a === o ? null : a > o;
}

/** 払った使用料(planPendingFeePaymentの結果)をエリアに足す。ふつうの使用料は足りなくても全部の数(今まで通り)。
 * 「色資源」は払った資源のまま、「wD」は払った白ダイスを目のまま(払えなかった分はたまらない)。 */
function addPaidFeeToMap(map, plan) {
  if (plan.resource === 'COLOR') {
    for (const r of Object.keys(plan.pay)) addAccumulatedFee(map, r, plan.pay[r]);
  } else if (plan.resource === 'wD') {
    addAccumulatedFee(map, 'wD', (plan.dieValues || []).length, plan.dieValues || []);
  } else {
    addAccumulatedFee(map, plan.resource, plan.amount);
  }
}

/** 手番の終わりに払う使用料(player.pendingFee)の払い方 (2026-12-26、applyTurnEndから切り出した)。資源は変えない。
 * {amount, resource, pay: {資源: 払う数}, shortfall: 足りない数(1つにつき-1VP)}。pendingFeeが無ければnull。
 * AIの評価(evaluator.jsの#stateWithFeeSettled)も、手番の途中の盤面をこれと同じ払い方で精算してから点をつける。 */
function planPendingFeePayment(state, index, player) {
  if (!player || !player.pendingFee) return null;
  const amount = player.pendingFee.amount;
  const resource = feeResource(player.pendingFee);
  let shortfall = amount;
  // 〇以外の使用料 (2026-11-09, per user: 「使用料 変更しました」+ 回答): その資源 -> 人脈(Z) -> (赤〇の使用料で
  // 権力者なら)〇 の順に払い、それでも足りない1つにつき-1VP。〇の使用料は今まで通り〇から(足りなければ-1VP)。
  // 権力者の赤〇の使用料は、〇の後に青〇・黄〇(多い方から)でも払える (2026-12-09, per user「権力者はAを払うとき BやCでも払える」
  // + 回答「赤〇の支払い全部」)。
  // VPの使用料 (2026-12-28, per user回答「VPから直接減らす」): 人脈では払えず、VPが足りなくてもそのまま減らす(マイナスになる)。
  // 「使用料を支払えず」の-VPではないので shortfall は0。
  if (resource === 'VP') return { amount, resource, pay: { VP: amount }, shortfall: 0 };
  // 訓練場LV2の「wD」(2026-12-30, per user「手元のおいていないｗDを払う 払えなければ置けない ダイス目はそのまま」+ 回答
  // 「手番の終わりに払う」「払う人が選ぶ」): 置いていない白ダイスで払う(player.feePaymentChoice のダイス、無ければ目の小さい方から)。
  // 置く時に払える白ダイスがあるか確かめている(board.whiteDieFeeUnpayable)ので、ふつうは足りなくならない。足りない分は-1VP。
  if (resource === 'wD') {
    const whites = unplacedWhiteDiceForFee(player);
    const chosen = whites.find((d) => d.id === player.feePaymentChoice);
    const ordered = chosen ? [chosen, ...whites.filter((d) => d !== chosen)] : whites;
    const dice = ordered.slice(0, amount);
    return { amount, resource, pay: dice.length ? { wD: dice.length } : {}, dieIds: dice.map((d) => d.id), dieValues: dice.map((d) => d.value), shortfall: amount - dice.length };
  }
  // 元老院LV2の「色資源」(2026-12-30, per user「1番 だが 選べるように」+ 回答「毎回えらぶ画面を出す」): 赤〇・青〇・黄〇のどれか
  // (player.feePaymentChoice の色、無ければ一番多い色 -- 同じなら赤・青・黄の順)、足りなければほかの色(多い順)、その次に人脈、
  // それでも足りない1つにつき-1VP。払った資源のまま支配者のエリアにたまる。
  if (resource === 'COLOR') {
    const res = player.resources;
    const byMost = ['A', 'B', 'C'].filter((r) => (res[r] || 0) > 0).sort((a, b) => (res[b] || 0) - (res[a] || 0));
    const first = byMost.includes(player.feePaymentChoice) ? player.feePaymentChoice : byMost[0];
    const order = [...(first ? [first] : []), ...byMost.filter((r) => r !== first), 'Z'];
    const pay = {};
    let rest = amount;
    for (const r of order) {
      const paid = Math.min(rest, res[r] || 0);
      if (paid > 0) { pay[r] = paid; rest -= paid; }
    }
    return { amount, resource, pay, shortfall: rest };
  }
  const payFrom = resource === 'K' ? ['K']
    : !hasPowerBrokerAbility(state, index, player.id) ? [resource, 'Z']
      : resource === 'A' ? ['A', 'Z', 'K', ...['B', 'C'].sort((a, b) => (player.resources[b] || 0) - (player.resources[a] || 0))]
        : [resource, 'A', 'Z']; // 権力者の青〇・黄〇の使用料は赤〇でも払える (2027-01-02、赤〇は人脈のように使える)
  const pay = {};
  for (const r of payFrom) {
    const paid = Math.min(shortfall, player.resources[r] || 0);
    if (paid > 0) pay[r] = (pay[r] || 0) + paid;
    shortfall -= paid;
  }
  return { amount, resource, pay, shortfall };
}

function applyTurnEnd(state, index, playerId) {
  const player = getPlayer(state, playerId);
  // 自分の手番を終えた数 (2026-11-30, AIの「見込み」を取ってからの手番の数で減らすため。evaluator.jsの#potentialDecay)。
  player.turnCount = (player.turnCount || 0) + 1;
  // Usage fee first, before RESOURCE_LIMIT/FORCE_CONVERT below (2026-08-11, per user report on CON001A:
  // "現在　上限7K→使用料を払う　になっています　使用料を払う→上限7K　に直してください"). Paying the fee
  // out of K before RESOURCE_LIMIT auto-discards down to a cap spends that K productively; discarding
  // first (the old order) wasted it instead -- e.g. 10K with CON001A's cap-7 and a 2K fee owed used to
  // discard 3K down to the cap first, then pay the fee out of what was left (7-2=5K final); paying first
  // instead spends 2K toward the fee (10-2=8K), and only then discards down to the cap (8-1=7K final) --
  // 2K less needlessly lost to the discard. canEndTurn() already guaranteed affordability before this
  // ever runs, so this is just the mutation half of that gate-then-mutate pair (same contract as
  // RESOURCE_TOTAL_LIMIT/RESOURCE_LIMIT below) -- EXCEPT the USAGE_FEE VP-escape case (2026-08-27, see
  // canEndTurn's own doc): canEndTurn can now let TURNEND through even with K short of the fee, once the
  // player holds none of A/B/C/Z at all (nothing left to convert into K -- see canEndTurn's own 2026-08-31
  // note on why K itself isn't part of that check). Whatever K is missing is paid via VP instead (1 VP per
  // missing 1K, per user spec) -- the map's owner still gets the fee's full amount either way.
  if (player.pendingFee) {
    const plan = planPendingFeePayment(state, index, player);
    const { amount, resource, pay, shortfall } = plan;
    for (const r of Object.keys(pay)) {
      if (r === 'wD') player.dice = player.dice.filter((d) => !plan.dieIds.includes(d.id)); // 白ダイスで払う(目のままエリアへ)
      else player.resources[r] -= pay[r];
    }
    player.feePaymentChoice = null;
    if (shortfall > 0) {
      player.resources.VP = (player.resources.VP || 0) - shortfall;
      // 人生の記録: 使用料を払えなかった分の-VP(ラウンドごとに「使用料を支払えず（-nVP）」、2026-12-05)。
      if (Array.isArray(player.lifeStoryLog)) player.lifeStoryLog.push({ round: state.round, type: 'VPGAIN', faceId: 'FEE', vp: -shortfall });
    }
    const map = state.maps[player.pendingFee.mapId];
    // 異端者の使用料は捨てる (2026-12-13、board.chargeHereticFee参照) -- エリアには置かない。
    if (!player.pendingFee.discard) addPaidFeeToMap(map, plan); // 回収するとその資源のまま受け取る (per user回答)
    player.pendingFee = null;
  }
  // パンとサーカス(TURNENDがCHANGE(nANY,...))は、ほかのターン終了時の効果の後・心配の判定の後に払う
  // (2026-11-27, per user 案2 + QA「Q.「心配」と「パンとサーカス」を両方持っている時、パンとサーカスで〇が0になったらどうなりますか？
  // A.-1VPされません（心配はパンとサーカスで変換する前に判定します）」)。心配の判定に使う〇は戻り値の kBeforeAnyPay。
  const deferredAnyPayRows = [];
  // 暴食などの上限(RESOURCE_LIMIT)はパンとサーカスの後 (2026-11-30, per user報告「パンとサーカスがあるから暴食発動しないはず」
  // →順番を「使用料→ほかのターン終了時の効果→心配の判定→パンとサーカス→暴食の上限」に変えてOK)。
  const deferredLimitCmds = [];
  // 巫女などのふつうのターン終了時の効果(ordinaryRuns)は、下でパンとサーカスとの順番を決めてから動かす。
  const ordinaryRuns = [];
  // 巫女とパンとサーカスの順番は持ち主が選ぶ (2026-12-13, per user「同時に起きる効果は持ち主が順番を選ぶ」+ 回答: 巫女と
  // パンとサーカスだけ・結果が変わる時だけ聞く・AIは得な方)。player.turnEndAnyPayFirst(画面かAIがターン終了の直前に置く、
  // 1回使ったら消す)がtrueならパンとサーカスが先。無ければ今まで通り巫女が先。心配は今まで通りパンとサーカスの前の〇で判定。
  const anyPayFirst = !!player.turnEndAnyPayFirst;
  delete player.turnEndAnyPayFirst;
  for (const { row } of ownedCardRows(state, index, playerId)) {
    if (!row.TURNEND) continue;
    if (/^CHANGE\(\d*ANY,/.test(String(row.TURNEND).trim())) { deferredAnyPayRows.push(row); continue; }
    for (const cmd of lowerProgram(parse(row.TURNEND))) {
      if (cmd.type === 'RESOURCE_LIMIT') {
        deferredLimitCmds.push(cmd);
      } else if (cmd.type === 'FORCE_CONVERT') {
        const have = player.resources[cmd.from] || 0;
        if (have <= 0) continue;
        const n = Math.min(cmd.count, have);
        player.resources[cmd.from] -= n;
        player.resources[cmd.to] = (player.resources[cmd.to] || 0) + n;
      } else if (cmd.type === 'RESOURCE_TOTAL_LIMIT' || cmd.type === 'UNTAP') {
        // RESOURCE_TOTAL_LIMIT: handled by canEndTurn() as a gate, not a mutation.
        // UNTAP as TURNEND content (e.g. JOB005A) unconditionally untaps that one card.
        if (cmd.type === 'UNTAP') {
          const physicalId = splitCardId(row.ID).physicalId;
          writableCard(state, physicalId).tapped = false;
        }
      } else {
        // Ordinary effects in TURNEND (2026-11-07, per user: 巫女/パンとサーカス moved from TAP to
        // "ターン終了時") -- run like a TAP effect, after the usage fee above and before 心配's K check
        // (turn-flow.applyWorryPenalty). An unaffordable CHANGE just does nothing (fails before mutating).
        ordinaryRuns.push({ row, cmd });
      }
    }
  }
  const runOrdinary = () => {
    for (const { row, cmd } of ordinaryRuns) {
      const physicalId = splitCardId(row.ID).physicalId;
      const result = runCommand(state, index, { playerId, sourcePhysicalId: physicalId }, cmd);
      if (result.success && !result.skipped && result.timesExecuted !== 0) {
        notifyActivation(state, playerId, physicalId, row.ID, 'PASSIVE');
      }
    }
  };
  if (!anyPayFirst) runOrdinary();
  // 色欲(CON001B)のラウンド最終ターン変換 (2026-09-26) -- see colorConvertLastTurnAmount's own doc for why
  // this is bespoke rather than a DSL FORCE_CONVERT command (which this loop would otherwise have already
  // handled above).
  let kBeforeAnyPay = 0;
  const colorConvertAmount = colorConvertLastTurnAmount(state, playerId);
  if (colorConvertAmount > 0) {
    player.resources.Z -= colorConvertAmount;
    player.resources.K = (player.resources.K || 0) + colorConvertAmount;
  }
  // 心配+パンとサーカスで〇が0の時は、パンとサーカスで払う資源を1個先に〇へ自動変換して、心配の-1VPを避ける
  // (2026-11-27, per user「食料なし A2 の時 心配とパンとサーカスを持っていたら」→「その時も自動変換して-1VPされないように」)。
  const worryConvert = worryAnyPayAutoConvertResource(state, index, playerId, player.resources);
  if (worryConvert) {
    player.resources[worryConvert] -= 1;
    player.resources.K = (player.resources.K || 0) + 1;
  }
  kBeforeAnyPay = player.resources.K || 0;
  for (const row of deferredAnyPayRows) {
    const physicalId = splitCardId(row.ID).physicalId;
    // AIDATAの集計用だけ (2026-12-02, per user「パンとサーカスの使用回数も パンとサーカスを使って獲得したVPの合計に」):
    // そのカードのTURNENDで得たVPを、カードの面(B301A/B301B)ごとに足す。ゲームには影響しない。
    const vpBeforeAnyPay = player.resources.VP || 0;
    for (const cmd of lowerProgram(parse(row.TURNEND))) {
      const result = runCommand(state, index, { playerId, sourcePhysicalId: physicalId }, cmd);
      if (result.success && !result.skipped && result.timesExecuted !== 0) {
        notifyActivation(state, playerId, physicalId, row.ID, 'PASSIVE');
      }
    }
    const vpFromAnyPay = (player.resources.VP || 0) - vpBeforeAnyPay;
    if (vpFromAnyPay > 0) {
      player.reportVpGained = player.reportVpGained || {};
      player.reportVpGained[row.ID] = (player.reportVpGained[row.ID] || 0) + vpFromAnyPay;
      // 人生の記録: パンとサーカスで得たVPを、ラウンドごとにまとめて出す (2026-12-05, per user「A」)。
      if (Array.isArray(player.lifeStoryLog)) player.lifeStoryLog.push({ round: state.round, type: 'VPGAIN', faceId: row.ID, vp: vpFromAnyPay });
    }
  }
  if (anyPayFirst) runOrdinary();
  for (const cmd of deferredLimitCmds) {
    // Decrease by exactly 1, not clamp straight down to the limit (2026-09-14, per user request:
    // "暴食の7Kを超えたKターン終了時に1Kだけ減らすように変更お願い" -- this actually FIXES a
    // mismatch with 暴食/CON006A's own printed WARNING/INST text, which already said "1個消費します"
    // /"1個消費" -- the engine was clamping straight to the cap in one shot instead, losing far more
    // than the card's own text ever promised whenever `have` was more than 1 over the limit). Still a
    // no-op once already at/under the limit -- multiple turns of being over it are needed to fully
    // return to the cap, one unit at a time.
    const have = player.resources[cmd.resource] || 0;
    if (have > cmd.limit) player.resources[cmd.resource] = have - 1;
  }
  refundUnusedValueChangeTaps(state, index, player);
  // GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN)'s flag is turn-scoped.
  for (const die of player.dice) die.placeAnywhereThisTurn = false;
  player.anyPaymentChoice = null; // どの資源でも払える支払いの内訳は、その手番の中だけ(resolveAnyPayment参照)
  // ☆にしたダイスも、置かなかった時は☆のまま次の手番に残る (2026-12-22、上の「変えた目のまま」と同じ)。ラウンドの終わりに振り直す時に消す
  // (turn-flow.rerollDiceForNextRound)。置いたダイスは、マスの記録(occupant.isWildcard)に☆が残る。
  for (const die of player.dice) if (die.placedMapId !== null) die.isWildcardThisTurn = false;
  // SET_DICE_ANY/SET_DIE_VALUE/CHANGE_DIE_VALUE's own value change is turn-scoped too (2026-08-24, per
  // user request: "すべてのダイス目変更はターン終了時に変えた目が元に戻る") -- but only for a die still
  // UNPLACED at this point: one that was actually placed this turn already has its own independent value
  // snapshot on the slot's occupant record (board.placeDice's own `value: die.value` copy), so reverting
  // this live Die object never touches what's already resolved/displayed there. See
  // markDieValueChanged's own doc for why valueBeforeChangeThisTurn is safe to trust here even if the die
  // was changed more than once this same turn.
  // 2026-12-22から: 置かなかったダイスも変えた目のまま(元に戻さない)。per user「基礎学問の ダイスが配置されなかった場合ターン終了時元の目に
  // 戻る は必要でしょうか」→「はずしました」+ 回答「変えた目のまま」。
  for (const die of player.dice) {
    die.valueChangedThisTurn = false;
    die.valueBeforeChangeThisTurn = null;
  }
  // A die already sitting in a SLOT (its own occupant record, independent of the live Die object just
  // above) that shows an out-of-1..6-range value clamps back to the nearest boundary at TURNEND too
  // (2026-08-25, per user spec: "0は1に　7　8　9などは6に戻る") -- purely a display cleanup: whatever
  // effect the placement already resolved with (buildValue, etc.) is untouched, this only changes what
  // the slot shows for the rest of the round. isWildcard occupants are skipped -- their own .value is a
  // pre-star residual roll, never actually reachable via CHANGE_DIE_VALUE/SET_DIE_VALUE (see placeDice's
  // own duplicate-value-check doc on why that field means something different for a ☆ occupant).
  for (const map of Object.values(state.maps)) {
    for (const occupants of map.slots) {
      for (const occ of occupants) {
        if (occ.playerId !== playerId || occ.isWildcard) continue;
        // 7以上はそのまま (2026-12-22, per user「エリアに置かれたとき ☆ダイス 7も そのままに」+ 回答「7のまま」-- 前は6に戻していた)。
        // 0もそのまま (2026-12-23, 臆病で0が出るようになったので 回答「0のまま」 -- 前は1に戻していた)。マイナスだけ0にする。
        if (occ.value < 0) occ.value = 0;
      }
    }
  }
  // A card's own overridden build value (executor.runSetDieValue/runChangeDieValue/
  // runMonumentChangeDieValue targeting context.chosenCardPhysicalId instead of a die) is turn-scoped
  // too, same lifetime as a die's own value change -- see CardInstanceState's own buildValueOverride doc
  // for why this clears unconditionally (whether the override was ever actually used this turn or not).
  for (const physicalId of player.ownedCardPhysicalIds) {
    const inst = state.cards[physicalId];
    if (inst && inst.buildValueOverride !== null) writableCard(state, physicalId).buildValueOverride = null;
  }
  // BZ is turn-scoped too (confirmed: "BZはターン終了時に無くなります") -- any left unspent when this
  // turn ends (e.g. generated via JOB004A's CHANGE(3K,2BZ) but never put toward a BUILD before ending
  // the turn) is lost, not carried into the next turn/round. Not a card-DSL rule (no BZ-granting card's
  // TURNEND says this), so this is a standing rule enforced here directly, same as the
  // GRANT_PLACE_ANYWHERE reset just above.
  player.resources.BZ = 0;
  // BLOCK_BUILD(category,THIS_TURN) is turn-scoped too (see runBlockBuild).
  player.blockedBuildCategoriesThisTurn = [];
  // MONUMENT_DICE_DISCOUNT(n,THIS_TURN) is turn-scoped too (see runMonumentDiceDiscount).
  player.monumentDiceDiscountThisTurn = 0;
  return { kBeforeAnyPay };
}

// ---------------------------------------------------------------------------
// Event bus (ON handlers)
// ---------------------------------------------------------------------------

/** Whether an emitted event's actualValue satisfies an ON(EVENT(args),...)'s own args list. Empty args
 * (e.g. ON(BUILD(),ADD(K)), 2026-08-04 -- JOB002's new TAP, the only card using this so far) means
 * "match any value", the same "categories omitted = all of them" convention BUILD() itself already uses
 * for its own first argument ([[project-dice-wp-dsl-spec]]'s "BUILD()（カテゴリ省略時、確定）") --
 * extended here to event *matching* rather than requiring every card to spell out every category
 * (ON(BUILD(A,B,C,U,M),...)) just to mean "any build". A non-empty args list still requires an exact
 * membership match, unchanged (e.g. ON(BUILD(A,B,C,U),...) still only matches those 4 categories). */
function eventArgsMatch(eventArgs, actualValue) {
  return eventArgs.length === 0 || eventArgs.includes(actualValue);
}

/** Handlers found on a card's TAP/PASSIVE field whose ON(event,...) matches eventName. */
function findOnHandlers(row, fieldName, eventName) {
  const field = row[fieldName];
  if (!field) return [];
  return lowerProgram(parse(field))
    .filter((cmd) => cmd.type === 'ON' && cmd.event.name === eventName);
}

/**
 * Fires eventName for playerId's own cards only (job/passive abilities react
 * to their owner's actions in every example seen so far -- see
 * [[project-dice-wp-dsl-spec]]). PASSIVE-column matches auto-execute
 * immediately; TAP-column matches are returned as available (optional)
 * reactions, gated on the card being untapped, for the caller to offer to
 * the player rather than auto-firing (tapping is a cost the player chooses
 * to pay).
 *
 * @param {string} eventName - e.g. "GET", "PLACE", "BUILD"
 * @param {string} actualValue - the single value that occurred, e.g. "K" for GET(K)
 * @returns {{fired: Object[], availableReactions: {physicalId:string, effect:Object}[]}}
 */
function emit(state, index, playerId, eventName, actualValue, context) {
  const fired = [];
  const availableReactions = [];
  for (const { physicalId, inst, row } of ownedCardRows(state, index, playerId)) {
    for (const cmd of findOnHandlers(row, 'PASSIVE', eventName)) {
      if (!eventArgsMatch(cmd.event.args, actualValue)) continue;
      if (!claimPassiveInBatch(state, physicalId, `${eventName}(${cmd.event.args.join(',')})`)) continue;
      const result = runCommand(state, index, context, cmd.effect);
      fired.push({ physicalId, cmd, result });
      notifyActivation(state, playerId, physicalId, inst.currentFaceId, 'PASSIVE');
    }
    if (!inst.tapped || isSameGrantBatchTap(inst)) {
      for (const cmd of findOnHandlers(row, 'TAP', eventName)) {
        if (!eventArgsMatch(cmd.event.args, actualValue)) continue;
        const handlerKey = `${eventName}(${cmd.event.args.join(',')})`;
        if (inst.tapped && (inst.tapBatchKeys || []).includes(handlerKey)) continue;
        availableReactions.push({ physicalId, effect: cmd.effect, handlerKey });
      }
    }
  }
  return { fired, availableReactions };
}

// ---------------------------------------------------------------------------
// Activation listener (2026-08-07, for tools/ai_data_report.js's "使用回数" stat only -- see the user's
// spec: "使用回数はTAPがあるJOB ABCカードはTAPした回数です JOB006は発動した回数") -- an optional, opt-in
// hook the AI batch-report tooling registers once per game to count how many times each card's
// PASSIVE/TAP actually fired. Neither is otherwise observable from outside this module: a PASSIVE
// reaction resolves silently inside emit() with no corresponding Move at all (see game-runner.js's
// movesTaken, which only records player-chosen Moves), and a TAP reaction resolved in AUTO mode (see
// emitAndResolve below) likewise produces no discrete Move -- only a player-driven BARE_TAP/TAP_REACTION
// move does, which tools/ai_data_report.js can already read straight off movesTaken without this. Left
// unset (null) by every other caller, including the live human game in main.js (a separate module
// instance entirely, loaded browser-side -- see that file's own doc) -- zero cost, zero behavior change
// when unused.
//
// `state` is passed through to the listener (2026-08-07, corrected after an initial version wildly
// overcounted -- e.g. JOB005 showing 2000+ activations in a single 4-round game): AIPlayer/Simulator
// evaluate candidate moves by running this exact same code against throwaway `cloneState(state)` clones
// (see ai/move-generator.js, ai/simulator.js) purely to score them, then discard the clone -- every one
// of those speculative, never-committed runs was firing this listener too, since emit()/
// resolveTapReaction/useBareTapAbility have no notion of "real vs. simulated". The registered listener
// is expected to compare `state` against the one real GameState object it captured at game start (never
// replaced by reference across a whole game -- even placeDice's own fee-rollback mutates the same object
// in place rather than swapping it, see that function's own doc) and ignore any other. */
let activationListener = null;
function setActivationListener(fn) {
  activationListener = fn;
}
/** @param {'PASSIVE'|'TAP'|'UNTAP_ONLY'} kind -- 'UNTAP_ONLY' (2026-08-22) is JOB009/開拓者's own
 * bespoke "just untapped itself, no resource granted this time" half of its alternating ability (see
 * board.grantPioneerBonusIfEarned's own doc) -- distinct from 'PASSIVE' so listeners that only want to
 * count real grants (e.g. src/ai/game-runner.js's activationCounts) can exclude it. */
function notifyActivation(state, playerId, physicalId, faceId, kind, amount = 1) {
  if (activationListener) activationListener(state, playerId, physicalId, faceId, kind, amount);
}

/** Player elects to tap physicalId to resolve a previously-offered TAP reaction (see emit()). */
function resolveTapReaction(state, index, context, physicalId, effect, handlerKey) {
  const inst = state.cards[physicalId];
  const sameBatchOk = handlerKey && isSameGrantBatchTap(inst) && !(inst.tapBatchKeys || []).includes(handlerKey);
  if (inst.tapped && !sameBatchOk) return { success: false, reason: 'ALREADY_TAPPED' };
  const result = runCommand(state, index, { ...context, sourcePhysicalId: physicalId }, effect);
  if (result.success) {
    // 効果の中でこのカードが写されているかもしれないので、取り直してから書く(game-state.jsのwritableCard参照)。
    const inst = writableCard(state, physicalId);
    if (!inst.tapped) {
      inst.tapBatch = grantBatchDepth > 0 ? currentGrantBatch : null;
      inst.tapBatchKeys = [];
    }
    if (handlerKey) inst.tapBatchKeys = [...(inst.tapBatchKeys || []), handlerKey];
    inst.tapped = true;
    notifyActivation(state, context.playerId, physicalId, inst.currentFaceId, 'TAP');
  }
  return result;
}

/* ---------- 「同時に得た」のまとまり (2026-11-21, per user 百人隊長(JOB004)「同時に得たときは両方」) ----------
 * TAP欄にON(...)が2つ以上あるカード(今は百人隊長だけ: 色ダイス→Z〇と〇、白ダイス→〇2)は、1つが出るとタップ済みに
 * なるが、同じまとまりの中で得た「別の種類」の物には、タップ済みでももう一方も出る。同じ種類(白ダイス2個など)は1回だけ。
 * まとまり = 1つの効果の実行(runProgram 1回 = カードやエリアの効果1回)、初期資源(setup.receiveInitialResources全体)、
 * それ以外で直接資源を得た1回(grantResourceAndEmitGet)。別々の効果で得た時は、先に出た方だけ(アンタップまで出ない)。
 * 2027-01-02: 百人隊長はPASSIVEになり、タップなしで別々の効果なら何回でも出る(claimPassiveInBatch)。
 * 番号は増えるだけなので、前のまとまりの印が残っていても新しいまとまりと一致しない。 */
let grantBatchSeq = 0;
let grantBatchDepth = 0;
let currentGrantBatch = 0;
function withGrantBatch(fn, reuseBatchId) {
  if (grantBatchDepth === 0) currentGrantBatch = reuseBatchId || ++grantBatchSeq;
  grantBatchDepth++;
  try { return fn(); } finally { grantBatchDepth--; }
}
/** 今のまとまりの番号(withGrantBatchの中だけ意味がある)。初期資源で、性格カードの効果と資源カードの効果を同じまとまりに
 * するために使う(setup.chooseConFace → receiveInitialResources)。 */
function currentGrantBatchId() {
  return grantBatchDepth > 0 ? currentGrantBatch : null;
}
function isSameGrantBatchTap(inst) {
  return !!inst.tapped && grantBatchDepth > 0 && inst.tapBatch === currentGrantBatch;
}

/** PASSIVE欄のON(...)も、同じまとまりの中では同じ種類につき1回だけ (2027-01-02, per user「百人隊長強化」: 百人隊長がTAPから
 * PASSIVEに変わり、タップなしで得るたびに何回でも出る。説明文は「🎲を1個以上得たとき〇2」のままなので、ADD(2wD)のように同時に
 * 得た時は〇2が1回、色ダイスと🎲が同時なら両方1回ずつ)。印はTAPと同じ所(tapBatch/tapBatchKeys)に持つ。戻り値: 出してよいか。 */
function claimPassiveInBatch(state, physicalId, handlerKey) {
  if (grantBatchDepth === 0) return true;
  const inst = writableCard(state, physicalId);
  if (inst.tapBatch !== currentGrantBatch) { inst.tapBatch = currentGrantBatch; inst.tapBatchKeys = []; }
  if ((inst.tapBatchKeys || []).includes(handlerKey)) return false;
  inst.tapBatchKeys = [...(inst.tapBatchKeys || []), handlerKey];
  return true;
}

const MAX_EVENT_CHAIN_DEPTH = 8;
let pendingChoiceCounter = 0;
function nextPendingChoiceId() {
  pendingChoiceCounter += 1;
  return `pending${pendingChoiceCounter}`;
}

/**
 * emit() + automatic resolution: PASSIVE matches already auto-fire inside
 * emit(). For TAP matches, this additionally resolves auto-mode reactions
 * immediately (isCardAutoMode) and queues manual-mode ones as a
 * TAP_REACTION_AVAILABLE pendingChoice for the player/UI to resolve later
 * via resolveTapReaction(). Guards against DSL cycles (e.g. a hypothetical
 * ON(GET(K),ADD(K))) with a depth cap, since auto-resolution can itself
 * grant resources that emit further events.
 */
function emitAndResolve(state, index, context, eventName, actualValue) {
  const depth = context.emitDepth || 0;
  if (depth > MAX_EVENT_CHAIN_DEPTH) {
    throw new ExecutionError(`Event chain too deep while emitting ${eventName}(${actualValue}) -- possible DSL cycle`);
  }
  const childContext = { ...context, emitDepth: depth + 1 };
  const { fired, availableReactions } = emit(state, index, context.playerId, eventName, actualValue, childContext);
  for (const reaction of availableReactions) {
    if (isCardAutoMode(state, index, context.playerId, reaction.physicalId)) {
      resolveTapReaction(state, index, childContext, reaction.physicalId, reaction.effect, reaction.handlerKey);
    } else {
      state.pendingChoices.push({
        id: nextPendingChoiceId(),
        playerId: context.playerId,
        kind: 'TAP_REACTION_AVAILABLE',
        context: { physicalId: reaction.physicalId, effect: reaction.effect, eventName, actualValue },
      });
    }
  }
  return { fired, availableReactions };
}

/** grantResource() + automatically emits/resolves the resulting GET event (see emitAndResolve). Dice
 * (D/wD) emit one GET *per die* rather than once for the whole grant (2026-08-06, per user report:
 * JOB006's ON(GET(D),ADD(Z));ON(GET(wD),ADD(K)) only fired once when e.g. B004A's ONCE=ADD(2wD) granted
 * 2 dice at once, instead of twice -- "それぞれ発動...2回発動するようにしてください"). Each die is
 * already its own discrete object internally (grantResource's own dice loop rolls each one separately),
 * so this just extends that same "one per die" treatment to the event it triggers -- mirrors
 * board.placeDiceGroup's own PLACE(mapId), which likewise emits once per die in a multi-die placement
 * rather than once for the whole group. Plain resources (K/A/B/C/Z/VP/BZ) are unaffected -- still one
 * GET regardless of count, matching every other card that reacts to those (e.g. JOB005A's
 * ON(GET(K),CHANGE(K,A))), which was never part of this report. */
function grantResourceAndEmitGet(state, index, context, resource, count) {
  return withGrantBatch(() => grantResourceAndEmitGetInBatch(state, index, context, resource, count));
}
function grantResourceAndEmitGetInBatch(state, index, context, resource, count) {
  const effectiveResource = grantResource(state, index, context.playerId, resource, count, context);
  if (count > 0) {
    if (DICE_KIND_BY_RESOURCE[effectiveResource]) {
      for (let i = 0; i < count; i++) emitAndResolve(state, index, context, 'GET', effectiveResource);
    } else {
      emitAndResolve(state, index, context, 'GET', effectiveResource);
    }
    // 食料長官(JOB002) (2026-09-20) -- see grantChefBonusIfEarned's own doc for why this lives HERE rather
    // than as an ON(GET(VP),...) TAP-field DSL entry: this is the one function every live VP grant, from
    // ANY card or bespoke bonus, already funnels through, and it's the only place `count` (how much was
    // actually granted) is still available -- emitAndResolve's own GET dispatch above only ever conveys
    // WHICH resource, never how much.
    if (effectiveResource === 'VP') grantChefBonusIfEarned(state, index, context, count);
  }
  return effectiveResource;
}

/** Grants 食料長官(旧実業家)/JOB002's bonus if earned (2026-09-20 redesign, replacing the old
 * "ON(BUILD(),ADD(K))" DSL-driven ability -- its TAP field is blank, same "bespoke, no DSL representation"
 * treatment as hasChefAbility's own doc cites, since the DSL's generic ON(GET(x),...) dispatch never
 * conveys HOW MUCH was granted, only which resource -- see grantResourceAndEmitGet's own call-site
 * comment) -- reacts to ANY live VP-resource grant of `vpCount` for a player holding this JOB, granting
 * that same amount of K, no cap and no TAP cost (2026-10-10 redesign, per user confirmation: "両方とも
 * 廃止(完全に上限なし、毎回VPを得るたびに必ず発動)" -- removes the old 5-cap and the old tapped-gate that
 * used to limit this to once per untap; every separate live VP grant, however many occur in a turn or
 * across the game, now gets its own full, uncapped K grant). No longer taps the card at all (data's own
 * TURNEND=UNTAP() was removed alongside this, since there's nothing left to untap).
 *
 * Confirmed scope, worked through card-by-card with the user: 王女's TAP(ADD(VP)/ADD(2VP)), 孤児院's
 * CHANGE(...,VP,...), 祝福's ONCE(ADD(3VP)), and 地主(JOB011)'s own "LVアップ済みAREAに自分の色Dがすでに
 * あれば1VP" bonus (board.js's grantLandlordBonusIfEarned, itself a grantResourceAndEmitGet('VP',1) call)
 * all correctly trigger this, being ordinary live VP grants; QST's rank-based rewards and 晩餐会/栄光の証's
 * own live VP_MODIFIER-style formulas (scoring.js's collectVpModifiers/collectFinalOnlyVpModifiers)
 * correctly do NOT, since neither is ever a grantResourceAndEmitGet('VP',...) call at all -- they're
 * summed directly into computeFinalScore instead, never touching player.resources.VP as a discrete event
 * during play. A monument's own PRINTED VP (row.VP) is the one exception needing a second, explicit
 * trigger of its own for the same reason (see board.resolveBuildNew's own call site and comment) -- it's
 * counted the exact same "never actually granted live" way QST/晩餐会/栄光の証 are, but the user confirmed
 * a monument BUILD should still count here, unlike those three.
 *
 * Also reports through executor.notifyActivation (kind:'PASSIVE', matching the ability's new no-TAP
 * shape) for the same AI.DATA "使用回数" reason board.js's own bespoke JOB bonuses (地主/開拓者) do. */
function grantChefBonusIfEarned(state, index, context, vpCount) {
  if (vpCount <= 0) return;
  // ゲーム終了時は得ることができない (2026-11-29, per user「クエストは出ないように」): クエスト報酬のVPは
  // turn-flow.endRound で phase='GAME_END' にした後に入るので、ここで止める(晩餐会の〇が増えないように)。
  if (state.phase === 'GAME_END') return;
  if (!hasChefAbility(state, index, context.playerId)) return;
  const player = getPlayer(state, context.playerId);
  // 得たVPの半分(端数切り上げ)のK (2026-10-27, per user request: "食料長官の能力 得たVPの半分の数（端数切り
  // 上げ）の〇を得る 初期資源含む" + 回答「VPを得るたびに半分」) -- VPを得る1回ごとに計算する(1VP→1K、2VP→1K、
  // 3VP→2K)。初期資源カードのVPも、この関数を通る普通のVP獲得なので含まれる(setup.receiveInitialResources)。
  // 一度に得たVPも別々に半分 (2026-12-28, per user「一度にVPを得たとき いまは合計して半分にしているが 別々に半分にするように」):
  // 2026-11-21 の「同時に得たVPは合計してから半分」(同じ grant batch で合計)をやめ、VPを得る1回ごとに半分(切り上げ)。
  // 例: 初期資源カードで1VP・性格カードで3VP -> 〇1+〇2=〇3。
  const kGained = Math.ceil(vpCount / 2);
  if (kGained <= 0) return;
  grantResourceAndEmitGet(state, index, context, 'K', kGained);
  // amount = 得た〇の数 (2026-11-03, per user「食料長官は 得たKの合計」 -- AIDATAの使用回数を〇の合計にする)。
  notifyActivation(state, context.playerId, player.jobCardId, player.jobCardId, 'PASSIVE', kGained);
}

module.exports = {
  anyPaymentOptions,
  anyPayCapOfText,
  anyPayNeedOfText,
  anyPayPrimary,
  ANY_PAY_RESOURCES,
  anyPayAvailable,
  defaultAnyPayment,
  worryAnyPayAutoConvertResource,
  withReadOnlyOwnedCache,
  NotImplementedError,
  ExecutionError,
  applyPowerBrokerGameEndTopUp,
  runCommand,
  runProgram,
  evalCondition,
  evalMetric,
  evalCountNode,
  getPassiveRules,
  activePassiveCommands,
  collectVpModifiers,
  collectFinalOnlyVpModifiers,
  activeResourceLimits,
  canEndTurn,
  applyTurnEnd,
  planPendingFeePayment,
  addPaidFeeToMap,
  accumulatedFeeParts,
  addAccumulatedFee,
  feePaymentChoiceOptions,
  unplacedWhiteDiceForFee,
  turnEndOrderOptions,
  turnEndOrderAutoChoice,
  turnEndOrderPreferred,
  emit,
  emitAndResolve,
  withGrantBatch,
  currentGrantBatchId,
  resolveTapReaction,
  resolveUntapChoice,
  setActivationListener,
  notifyActivation,
  grantResource,
  grantResourceAndEmitGet,
  grantChefBonusIfEarned,
  enforceWhiteDiceCap,
  cardOwnFixedBuildValue,
  payCostList,
  applyBzDiscount,
  enumerateBzOutcomes,
  paymentRemainderDominates,
  resolvePayment,
  hasPaymentChoiceAbility,
  hasPowerBrokerAbility,
  colorConvertLastTurnAmount,
  ownedCardRows,
  emblemTotalsForPlayer,
  tryFreeAction,
  collectUsageFee,
  resetFreeActionsForNewRound,
  isFreeActionAutoMode,
  setFreeActionAutoMode,
  isCardAutoMode,
  setCardAutoMode,
};

})();
