(function () {
/**
 * Board actions: PLACE_DICE and BUILD/UPGRADE resolution. These need shop
 * and map state that plain Executor commands don't have access to, so they
 * live here rather than in executor.js (which only knows how to run an
 * already-fully-specified Command against GameState).
 *
 * Scope note (2026-07-29): BUILD is inherently a two-step, player-choice
 * action (candidate list, then the player picks one) -- it cannot complete
 * synchronously the way ADD/CHANGE do. getBuildCandidates()/resolveBuild()
 * are implemented and fully tested here, but *automatically* detecting a
 * BUILD() inside an AREA's ACTION field (e.g. AREA008/AREA009's "BUILD()"
 * or "BUILD();ADD(2K)") and pausing mid-resolution for that choice is left
 * for the future turn-flow controller, the same way round-1 onboarding
 * sequencing was deferred in setup.js. placeDice() below only resolves AREA
 * actions that don't require a mid-resolution pause (i.e. everything except
 * BUILD/UPGRADE); it throws executor.NotImplementedError if the AREA's
 * ACTION contains BUILD, same as running that command directly would.
 */

'use strict';

const {
  getAreaRow,
  getCardRow,
  getShopRow,
  findCardFace,
  splitCardId,
} = require('./data-loader');
const { parse } = require('./dsl-parser');
const { lowerProgram, lowerCostList, isChoiceCost, lowerChoiceCostOptions } = require('./command-builder');
const { createCardInstance, cloneState, writableCard, putCard } = require('./game-state');
const executor = require('./executor');
// Only for BLOCK_UPGRADE_UNLESS_QST_RANK (CON004A, see isUpgradeBlockedByQstRank) -- qst.js sits above
// executor.js in the layering and never requires board.js, so this direction is safe.
const qst = require('./qst');

// ---------------------------------------------------------------------------
// PLACE_DICE
// ---------------------------------------------------------------------------

/** Non-"NONE" SLOT1..6 values for an AREA row, in order -- these are the requirements map.slots[i] must satisfy. */
function getSlotRequirements(areaRow) {
  return ['SLOT1', 'SLOT2', 'SLOT3', 'SLOT4', 'SLOT5', 'SLOT6']
    .map((key) => areaRow[key])
    .filter((v) => v !== 'NONE');
}

const CASTLE_MAP_ID = 'MAP008';
/** The one other map with its own monument-buildValue-combining behavior, scoped to its EX slot(s) only
 * (2026-08-04, per user feedback -- see the EX handling in placeDice's own doc). */
const AREA009_MAP_ID = 'MAP009';
// (CONVERT_LIMIT_ELIGIBLE_MAP_IDS lived here until 2026-08-11 -- it restricted CONVERT_LIMIT(ALL,n) to
// AREA003/004/005's own CHANGEs. That scope was written when those AREAs held the only ALL-based CHANGEs
// in the data; C001B/C002B/C003B's TAPs became ALL-based later and were left uncapped, which contradicted
// the rule's actual intent. The cap now applies to every ALL-based CHANGE, so board.js no longer has to
// tell executor.js which AREA fired one -- see executor.js's runChange.)

/** Pure: the usage fee placing on map would incur for playerId right now, or null if none applies (the
 * map's own owner, or a map with no feeOwnerId at all). Amount comes straight from the current AREA row's
 * own `fee` column (2026-08-30, per user data change: previously a flat per-tier system rule, "tier Bは
 * 一律1K...tier Cは一律2K", but the user's own spreadsheet data turned out to have real per-AREA
 * exceptions -- 訓練場/AREA007B・C and AREA010C are all 3, not the tier-implied 1/2/2 -- so this is now
 * authoritative data, not a tier-derived constant. Falsy/blank `fee` (e.g. every tier-A row) means no fee,
 * same as before. Factored out of chargeUsageFeeIfOwed (2026-08-05) so wouldOweUnaffordableFee below can
 * ask "how much, if any" without mutating anything. */
function wouldOweFee(index, map, playerId, feeRow = null) {
  if (!map.feeOwnerId || map.feeOwnerId === playerId) return null;
  // feeRow: 異端者が1つ上のレベルとして使う時は、そのレベルの使用料 (2026-12-14、hereticBorrowedAreaRow参照)。
  const fee = parseFee((feeRow || getAreaRow(index, map.currentAreaId)).fee);
  return fee ? { mapId: map.mapId, ...fee } : null;
}

/** An AREA row's `fee` cell -> {resource, amount}, or null for no fee. 2026-11-09, per user data edit
 * (「使用料 変更しました」): the column now names the resource too -- "K", "2K", "A", "2B", ... (ローマ市街=A,
 * 図書館=B, 市場=C, everything else K). A bare number (the old format) still means that many K. */
function parseFee(value) {
  if (typeof value === 'number') return value > 0 ? { resource: 'K', amount: value } : null;
  // VP (2026-12-28, per user「酒場孤児院変えました」: 孤児院LV1=VP・LV2=2VP): 使った人のVPから直接減らす(人脈では払えない、
  // 0でもマイナスになる)。たまったVPは今の使用料と同じく支配している人が回収する (executor.planPendingFeePayment参照)。
  // wD・色資源 (2026-12-30, per user「元老院 訓練場変更しました」: 訓練場LV2=wD、元老院LV2=色資源): wD は置いていない白ダイスを
  // 目のまま払う、色資源('COLOR')は赤〇・青〇・黄〇のどれか(executor.planPendingFeePayment参照)。
  const match = /^(\d*)\s*(VP|wD|色資源|[KABCZ])$/.exec(String(value || '').trim());
  if (!match) return null;
  const amount = match[1] ? Number(match[1]) : 1;
  const resource = match[2] === '色資源' ? 'COLOR' : match[2];
  return amount > 0 ? { resource, amount } : null;
}

/** 白ダイスの使用料(訓練場LV2の「wD」)を払えないので置けない時 true (2026-12-30, per user「払えなければ置けない」)。
 * 払えるのは置いていない白ダイス(今置くダイス placingDieIds は除く)。feeRow は異端者の時のエリアの行(wouldOweFee参照)。 */
function whiteDieFeeUnpayable(state, index, map, playerId, feeRow, placingDieIds) {
  const fee = wouldOweFee(index, map, playerId, feeRow);
  if (!fee || fee.resource !== 'wD') return false;
  const player = state.players.find((p) => p.id === playerId);
  const have = executor.unplacedWhiteDiceForFee(player).filter((d) => !placingDieIds.includes(d.id)).length;
  return have < fee.amount;
}

/** Sets player.pendingFee (see its own doc in game-state.js) if placing on mapId right now means using
 * someone else's tiered-up AREA -- a no-op (leaves pendingFee untouched) for the map's own owner or a map
 * with no feeOwnerId at all. Called once per placement action (placeDice, or once for the whole group in
 * placeDiceGroup) -- "using the area" is what's billed, not per-die, matching how this is always exactly
 * one turn's worth of action even when placeDiceGroup lets multiple dice land in it. */
function chargeUsageFeeIfOwed(state, index, map, playerId, feeRow = null) {
  const fee = wouldOweFee(index, map, playerId, feeRow);
  if (!fee) return;
  const player = state.players.find((p) => p.id === playerId);
  player.pendingFee = fee;
  // player.lockedK (AREA009-only K reservation) removed 2026-09-14, per user report: a pending usage fee
  // could leave a TAP ability (or any other K payment) blocked/short even though there was no longer any
  // real reason to reserve against it. lockedK was added 2026-08-11 to prevent a genuine deadlock (K spent
  // away leaving an AREA009 fee permanently unpayable), but executor.canEndTurn's USAGE_FEE VP-escape
  // (2026-08-27, see its own doc) now resolves exactly that case generically -- once a player holds no
  // convertible A/B/C/Z left, an unpayable fee (AREA009's included) pays via -1VP per missing K instead of
  // blocking TURNEND forever, so reserving K ahead of time no longer prevents anything a later mechanism
  // doesn't already handle. AREA009 now behaves like every other tier B/C AREA's fee always did.
}

/** Pure: could playerId ever actually pay a fee of `amount` K, counting not just K on hand but every
 * resource a free action could turn into K. A/B/C/Z->K free actions have no usage cap at all ("回数制限
 * ありません", confirmed [[project-dice-wp-dsl-spec]]), so every unit of those four resources genuinely
 * converts 1:1. (2026-08-07: used to also count an unplaced wD as +2, since wD->2K was a free action too
 * -- removed along with that free action, see FREE_ACTION_IDS' own doc; wD no longer converts to K on
 * demand at all.)
 *
 * 2026-09-06, per user request ("おくてが合法で使用料が足りないときは 置いてターンエンドするときに警告文
 * を発するようにできますか"): no longer used by placeDice/placeDiceGroup/placeWildcardDie to refuse an
 * otherwise-legal placement outright -- executor.canEndTurn's own USAGE_FEE VP-escape (2026-08-27) already
 * resolves a genuinely unpayable fee at TURNEND (paid via -1VP per missing K once the player holds no
 * convertible A/B/C/Z left), so the placement-time hard block was stricter than the game actually needs.
 * Still used by move-generator.js's own, separate filters, which keep the AI from ever choosing to place
 * into an unpayable fee in the first place -- this function's own contract (a pure affordability check,
 * nothing more) didn't need to change, only who calls it. */
function canAffordFee(player, amount) {
  const convertible = (player.resources.A || 0) + (player.resources.B || 0) + (player.resources.C || 0) + (player.resources.Z || 0);
  return (player.resources.K || 0) + convertible >= amount;
}

/** The deterministic ABC->Z conversion order for covering a K shortfall (2026-08-31, per user spec:
 * "順番は機械的にABCの多い順　一緒ならABCの順　ABCが足りなければZ　それでも足りなければ-1VP") -- shared
 * by the AI's own forcedFeeConversionMove (move-generator.js) and main.js's human-facing turn-end
 * confirmation modal, so both apply the IDENTICAL order rather than risking drift between two separate
 * implementations. A/B/C are ranked ONCE by their current quantity (descending, ties broken A->B->C --
 * not re-ranked after every single unit spent, so e.g. A=2/B=2 drains all of A before touching B, rather
 * than alternating), then Z is used only once all of A/B/C are exhausted, regardless of how much Z itself
 * is held. Never mutates `resources`. Whatever shortfall remains after this plan is exhausted is exactly
 * what executor.applyTurnEnd's own "1 missing K -> -1VP" rule covers, once canEndTurn's own USAGE_FEE
 * gate (which checks only A/B/C/Z, deliberately excluding K itself -- see its own doc) lets TURNEND
 * through.
 * @returns {{resource:'A'|'B'|'C'|'Z', count:number}[]} only the resources actually used, in use order */
function planFeeConversion(resources, neededK) {
  const order = ['A', 'B', 'C']
    .map((r) => ({ r, count: resources[r] || 0 }))
    .sort((a, b) => b.count - a.count || ['A', 'B', 'C'].indexOf(a.r) - ['A', 'B', 'C'].indexOf(b.r))
    .map(({ r }) => r)
    .concat('Z');
  const plan = [];
  let remaining = neededK;
  for (const resource of order) {
    if (remaining <= 0) break;
    const use = Math.min(resources[resource] || 0, remaining);
    if (use > 0) plan.push({ resource, count: use });
    remaining -= use;
  }
  return plan;
}

/**
 * Places one of the player's own, not-yet-placed dice onto AREA slot
 * `slotIndex` of `mapId`, then resolves that AREA's ACTION. Enforces the
 * slot's value requirement (specific number, "ANY", or "EX" -- see below)
 * always, plus one of:
 *
 *  - Normal case (die.placeAnywhereThisTurn is false): the slot must be
 *    empty, AND this die's value must not already sit in some *other* slot
 *    of the same AREA (confirmed "no duplicate value per AREA" rule). This
 *    now applies uniformly everywhere, including the castle (MAP008) and
 *    AREA009's own EX slot (2026-08-06, per user feedback: "ゾロ目は上にお
 *    けるルールは廃止します" -- abolishes the previous exception where a
 *    slot already holding the same value was fine to join there without
 *    GRANT_PLACE_ANYWHERE; see slotAcceptsValue's own doc for the matching
 *    change on placeDiceGroup's side).
 *  - GRANT_PLACE_ANYWHERE case (die.placeAnywhereThisTurn is true): the
 *    above is waived -- this die may join *any* already-occupied slot,
 *    matching value or not (confirmed 2026-07-29), anywhere on the board.
 *    Whether this waiver was actually needed for this particular placement
 *    is recorded as countsForTurnOrder=false on the resulting SlotDie --
 *    confirmed such placements don't count when the castle's dice determine
 *    next round's turn order (see turn-flow.js's computeNextRoundTurnOrder).
 *
 * "EX" slots (2026-08-04, per user feedback: new SLOT1-6 value alongside a specific number/"ANY"/
 * "NONE") add an ownership gate on top of everything above: only the player who currently holds
 * map.feeOwnerId (the same "who tiered this AREA up" concept collectUsageFee already uses -- confirmed
 * by the user via example, e.g. building A001A makes MAP003 "belong" to that player the same way it
 * makes them the usage-fee owner) may place there at all -- not even GRANT_PLACE_ANYWHERE lets a
 * non-owner in. For the owner: any die (color or white), any value is accepted (no VALUE_MISMATCH,
 * ever), and placing INTO an empty EX slot is never blocked by a duplicate value sitting elsewhere in
 * the AREA -- but that exemption only runs one way: once a die does sit in an EX slot, it still blocks
 * *other* (non-EX) slots' own duplicate-value check the normal way. Once an EX slot already has
 * an occupant, a second die from the owner can only join via GRANT_PLACE_ANYWHERE
 * (die.placeAnywhereThisTurn), which -- same as anywhere else in this function -- waives the value
 * match and lets the owner join regardless (confirmed: "GRANT_PLACE_ANYWHEREはこのターンすでにダイスが
 * おいてあるSLOTにも置けるなので"). A non-owner is rejected before any of this even runs.
 *
 * Emits a PLACE(mapId) event (e.g. for JOB002A) before resolving ACTION.
 */
/**
 * Whether slotIndex is the slot a `value`-die is allowed to land on, among slots that would otherwise
 * (base value-match + occupancy) accept it (2026-08-06, per user feedback: "SLOTが6とANYの時 ダイス6は
 * ANYではなく6に置かなければならない...ANY ANY ANYの時は1番左のANYしか選択できない"). Two priority
 * rules, checked only when `requirements[slotIndex]` is "ANY" (a die on its own exact-numbered slot, or
 * an EX slot, is never subject to either):
 *  1. If some *other*, currently-unoccupied slot in this same area has a specific numbered requirement
 *     equal to `value`, that slot is mandatory -- `value` may not use an "ANY" slot instead, even though
 *     "ANY" would otherwise accept it.
 *  2. Otherwise (no numbered slot claims this value), only the leftmost (lowest-index) currently-
 *     unoccupied "ANY" slot is selectable -- several interchangeable empty "ANY" slots aren't a
 *     meaningful choice.
 * "EX" slots are invisible to both rules (never counted as the "numbered slot" in rule 1 -- their
 * requirement string is "EX", never a number -- and never counted as an "ANY" slot in rule 2); they
 * keep their own separate, pre-existing acceptance logic entirely. Pure -- does not mutate slots.
 *
 * dieIsWildcard (2026-08-19, JOB003/hasWildcardDice): a ☆ die ignores this priority logic entirely --
 * it has no numbered identity to prefer a matching slot over an ANY one, so every otherwise-eligible
 * slot is equally allowed.
 */
function isAllowedSlotForValue(requirements, slots, slotIndex, value, dieIsWildcard = false) {
  if (dieIsWildcard) return true;
  if (requirements[slotIndex] !== 'ANY') return true; // caller's own base checks handle non-ANY slots
  const numberedSlotAvailable = requirements.some((r, i) => r === value && slots[i].length === 0);
  if (numberedSlotAvailable) return false;
  const leftmostAnyIndex = requirements.findIndex((r, i) => r === 'ANY' && slots[i].length === 0);
  return slotIndex === leftmostAnyIndex;
}


/** 「どこにでも置ける」(GRANT_PLACE_ANYWHERE、高等学問など)ダイスの置き場所 (2026-11-14, per user:
 * 「空いているスロットの一番左 すべて埋まっていたらSLOT001を追い出す」「置ける場所があればそこに置く なければ
 * 追い出して置ける場所に置く 追い出すとき場所は基本選べない」、普通の対戦もストーリーも): 置き場所は選べない。
 *  - 普通に置ける空きスロット(値が合う・同じ目がこのエリアに無い、普通の置き方と同じ優先 = 同じ数字のスロット→
 *    一番左のANY、isAllowedSlotForValue)があれば、そこだけ。
 *  - 無ければ、追い出して置ける(ANYか同じ数字の)埋まっているスロットのうち一番左だけ。
 * EXスロットはこの決まりの外(今まで通り、placeDice/slotAcceptsValueのEXの扱い)。slotsは占有の見え方
 * (placeDiceGroupの仮の占有を含む)。返り値は置いてよいスロット番号の配列(0か1個、EXは含まない)。 */
function placeAnywhereAllowedSlots(requirements, slots, value) {
  const hasDuplicate = slots.some((occ) => occ.some((o) => !o.virtual && !o.isWildcard && o.value === value));
  const normal = [];
  for (let i = 0; i < requirements.length; i++) {
    const req = requirements[i];
    if (req === 'EX' || slots[i].length > 0 || (req !== 'ANY' && req !== value)) continue;
    if (hasDuplicate || !isAllowedSlotForValue(requirements, slots, i, value)) continue;
    normal.push(i);
  }
  if (normal.length > 0) return normal;
  // まとめて置く(placeDiceGroup)時、先のダイスが仮に取ったスロット(virtual)は飛ばして、その次の一番左。
  const evict = requirements.findIndex((req, i) => req !== 'EX' && slots[i].length > 0 && !slots[i].every((o) => o.virtual) && (req === 'ANY' || req === value));
  return evict >= 0 ? [evict] : [];
}

/** Evicts every existing occupant of `occupants` (2026-08-21, per user request, replacing the old
 * "stacking" model for GRANT_PLACE_ANYWHERE joins and JOB003/道化's ☆ forced-fallback: "GRANT_PLACE_
 * ANYWHEREや☆の強制フォールバックのみです 通常のダイスはできません" -- ordinary placement, which never
 * targets an occupied slot at all without one of those two, is untouched). Each evicted occupant's own
 * {playerId, seq} is preserved onto map.discardedTurnOrderEntries -- but only if it was itself
 * countsForTurnOrder (an occupant that never counted keeps not counting once evicted either) -- so
 * turn-flow.computeNextRoundTurnOrder (the castle-only reader, see that field's own doc) still credits
 * it, even though it no longer physically occupies a slot. The evicted die's own Die object is left
 * completely untouched here -- specifically its placedMapId, which still points at this map -- so
 * turn-flow.endRound()'s existing per-die COLOR-return/WHITE-discard logic (driven by player.dice/
 * placedMapId, not by re-scanning map.slots) picks it up exactly as if it were still genuinely placed;
 * nothing here needs to touch player.dice at all.
 *
 * Mutates `occupants` IN PLACE (occupants.length = 0) rather than reassigning map.slots[slotIndex] to a
 * new array -- callers that already hold a direct reference to this same array (e.g. placeDice's
 * targetOccupants) must keep pointing at the live map.slots[slotIndex] afterward, or their own
 * subsequent .push() would land in a detached, orphaned array instead. */
function evictSlotOccupants(map, occupants) {
  for (const occ of occupants) {
    if (occ.countsForTurnOrder) map.discardedTurnOrderEntries.push({ playerId: occ.playerId, seq: occ.seq });
  }
  occupants.length = 0;
}

/** placeDiceが確実に失敗する時だけtrue (2026-11-23, AIの手を挙げる処理を速くするため -- per user「微妙な手を読まなく
 * することで時間を浮かせて先読みできるようにできない？」)。placeDiceの最初の、盤面を変える前の判定(ダイスが使えるか・
 * マスの番号・他人のEX・目が合わない・置くべきマスでない)だけをそのまま写したもの。trueなら盤面をコピーして試す必要がない。
 * falseでも成功するとは限らない(その先の判定はplaceDice本体で)。 */
/* 建築家(JOB010。宮廷人の番号をそのまま使う、2026-12-22 per user「宮廷人の代わりに建築家入れました」→「宮廷人の番号を使う」) (2026-12-22, per user のExcel「４以上のダイス目を「訓練場」「皇帝宮殿」「元老院」に置いたとき軽減BZ1を得る」 + 回答:
 * 置いた時の目で見る・☆は対象外)。4以上の目を2個まとめて置いたら2 (2026-12-22, per user のExcel「Q.４以上のダイスを２個同時に置いたときは
 * どうなりますか A.軽減BZを2を得ます」 + 回答「2個なら2にする」。前は1回置くごとに1だった)。置いた直後、エリアの効果より先にもらうので、その場の
 * 建築や訓練場の支払いに使える(軽減を訓練場で使えるのは executor.runChange の areaBzPayment)。 */
const ARCHITECT_JOB_FACE_ID = 'JOB010';
const ARCHITECT_MIN_VALUE = 3;
const ARCHITECT_AREA_PATTERN = /^AREA00[789]/; // 訓練場(AREA007*)・皇帝宮殿(AREA008)・元老院(AREA009*)
/** 建築家がこの置き方でもらう軽減の数(4以上の目のダイスの数。建築家でない・エリアが違う時は0)。 */
function architectEarnsBz(state, playerId, dice, areaId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player || player.jobCardId !== ARCHITECT_JOB_FACE_ID || !ARCHITECT_AREA_PATTERN.test(String(areaId))) return 0;
  // 4以上 -> 3以上 (2027-01-01, per user のエクセル「3以上のダイス目を「訓練場」「皇帝宮殿」「元老院」に置いたとき軽減BZ1を得る」)
  return dice.filter((d) => d && !d.isWildcard && d.value >= ARCHITECT_MIN_VALUE).length;
}
function grantArchitectBz(state, playerId, count) {
  const player = state.players.find((p) => p.id === playerId);
  player.resources.BZ = (player.resources.BZ || 0) + count;
}
/** 置けた時だけ「発動した」と知らせる(AIDATAの使用回数 = 軽減をもらった回数。置けずに元に戻した時は数えない)。 */
function notifyArchitectBz(state, playerId, count) {
  for (let i = 0; i < count; i++) executor.notifyActivation(state, playerId, ARCHITECT_JOB_FACE_ID, ARCHITECT_JOB_FACE_ID, 'PASSIVE');
}
/** 軽減(BZ)をエリアの支払いに使えるか: 訓練場だけ (2026-12-22, per user「建築 訓練場 のみ使える」)。 */
function areaAcceptsBz(areaRow) {
  return /^AREA007/.test(String(areaRow && areaRow.ID));
}
/** 孤児院LV1・LV2(CHANGE(4ANY,5VP)/CHANGE(5ANY,7VP))は、資源が足りなくても置ける: あるだけ払い、足りない1個につき-1VP
 * (2027-01-01, per user のエクセル「資源4個を5VPに変換する…足りない1つにつき-1VP」+ 回答「あるだけ払い、足りない分-1VP」)。
 * executor.runChange の anyShortfallVp。 */
function areaAllowsAnyShortfallVp(areaRow) {
  return /^AREA010[BC]$/.test(String(areaRow && areaRow.ID));
}

function placeDiceQuickReject(state, index, context, dieId, mapId, slotIndex) {
  const player = state.players.find((p) => p.id === context.playerId);
  const die = player && player.dice.find((d) => d.id === dieId && d.placedMapId === null && !d.passed);
  if (!die) return true;
  const map = state.maps[mapId];
  if (!map) return false; // placeDice本体に任せる(例外を投げる)
  const requirements = getSlotRequirements(getAreaRow(index, map.currentAreaId));
  if (slotIndex < 0 || slotIndex >= requirements.length) return true;
  const requirement = requirements[slotIndex];
  if (requirement === 'EX') return map.feeOwnerId !== context.playerId;
  if (requirement !== 'ANY' && requirement !== die.value) return true;
  if (!die.placeAnywhereThisTurn && !isAllowedSlotForValue(requirements, map.slots, slotIndex, die.value)) return true;
  return false;
}

function placeDice(state, index, context, dieId, mapId, slotIndex) {
  const player = state.players.find((p) => p.id === context.playerId);
  const die = player.dice.find((d) => d.id === dieId && d.placedMapId === null && !d.passed);
  if (!die) return { success: false, reason: 'DIE_NOT_AVAILABLE' };

  const map = state.maps[mapId];
  if (!map) throw new executor.ExecutionError(`Unknown map: ${mapId}`);
  const wrathPenalty = isWrathPenaltyPlacement(state, map, context.playerId); // 憤怒 (2026-11-02), read before map.slots changes
  // 開拓者 (2026-08-17): must be read before anything below touches map.slots -- see
  // isMapEmptyOfDice/grantPioneerBonusIfEarned's own doc.
  const mapWasEmptyOfDice = isMapEmptyOfDice(map);
  // 地主 (2026-08-17): same "read before mutation" requirement -- see grantLandlordBonusIfEarned's own doc.
  const ownColorDiceAlreadyThere = landlordOwnAreaBonusVp(map, context.playerId);
  const areaRow = getAreaRow(index, map.currentAreaId);
  const requirements = getSlotRequirements(areaRow);

  if (slotIndex < 0 || slotIndex >= requirements.length) {
    return { success: false, reason: 'INVALID_SLOT' };
  }
  const requirement = requirements[slotIndex];
  const isExSlot = requirement === 'EX';
  const bypass = die.placeAnywhereThisTurn;
  if (isExSlot) {
    if (map.feeOwnerId !== context.playerId) return { success: false, reason: 'EX_NOT_OWNER' };
    // Any die, any value -- no VALUE_MISMATCH check for EX.
  } else if (requirement !== 'ANY' && requirement !== die.value) {
    return { success: false, reason: 'VALUE_MISMATCH', requirement, dieValue: die.value };
  } else if (!bypass && !isAllowedSlotForValue(requirements, map.slots, slotIndex, die.value)) {
    // 2026-08-06, per user feedback: "SLOTが6とANYの時 ダイス6はANYではなく6に置かなければならない...
    // ANY ANY ANYの時は1番左のANYしか選択できない" -- see isAllowedSlotForValue's own doc. GRANT_PLACE_
    // ANYWHERE waives this the same way it waives everything else in this function.
    return { success: false, reason: 'SLOT_NOT_PREFERRED' };
  } else if (bypass && !placeAnywhereAllowedSlots(requirements, map.slots, die.value).includes(slotIndex)) {
    // 「どこにでも置ける」ダイスも置き場所は選べない(2026-11-14) -- see placeAnywhereAllowedSlots' own doc.
    return { success: false, reason: 'SLOT_NOT_PREFERRED' };
  }

  const targetOccupants = map.slots[slotIndex];
  if (targetOccupants.length > 0) {
    // Occupied: blocked without GRANT_PLACE_ANYWHERE (2026-08-06) -- but bypass DOES waive this,
    // value-independent ("値の一致は不問"), letting the die join whichever occupied slot the player
    // targets. See this function's own doc.
    // 2026-08-18〜2026-10-12: a die whose value was just changed this same turn used to be blocked from
    // joining (evicting) this same player's own die at 王宮/元老院 (isChangedDieSelfStackBlocked), to
    // prevent "stacking" 2 dice's values into 1 slot for an inflated combined buildValue off a single
    // fresh die's worth of real investment. Removed 2026-10-12, per user report ("元老院の支配者で
    // すべてのスロットに自分がダイスを置くと ダイス目変換5-6を使ってもそれ以上置けなくなる") -- the
    // 2026-08-21 eviction redesign (see evictSlotOccupants' own doc) already made the original exploit
    // structurally impossible (an evicted die's value no longer contributes to buildValue at all, so
    // there is nothing left to stack), leaving this block as a pure inconvenience with no exploit left to
    // prevent.
    if (!bypass) return { success: false, reason: 'SLOT_OCCUPIED' };
  } else if (!isExSlot) {
    // Empty target slot: blocked if this die's value duplicates one already sitting elsewhere in the
    // AREA -- and, unlike the occupied-slot branch above, NEVER waived by GRANT_PLACE_ANYWHERE
    // (2026-08-07, per user feedback: using JOB003 to set a die to a value already on the board, then
    // placing it via GRANT_PLACE_ANYWHERE into a *different*, empty slot instead of stacking onto the
    // matching one, produced two independent same-value occupants in one AREA -- not what the ability is
    // for. GRANT_PLACE_ANYWHERE exists so a die can join the slot a conflicting value already occupies,
    // not to spawn a second one elsewhere; a duplicate value's only legal home is the slot(s) that
    // already hold it). previously this shared the same bypass flag as the occupied-slot branch, which
    // is exactly what let this slip through.
    // !o.isWildcard (2026-08-22, per user report: "道化の☆ダイス　星になる前のもともとのダイス目が
    // ほかのプレイヤーをロックしている") -- a ☆ occupant still carries its pre-star roll in its own
    // .value field (see placeWildcardDie's own doc: "value: die.value, isWildcard: true"), purely so
    // buildValue math elsewhere can still read a real number off it. That residual number was leaking
    // into THIS check too, blocking a completely different player's real die of the same face value
    // from the AREA even though the ☆ itself no longer represents that number at all. A wildcard
    // occupant can never be "the duplicate" here.
    const duplicateElsewhere = map.slots.some((occ, i) => i !== slotIndex && occ.some((o) => !o.isWildcard && o.value === die.value));
    if (duplicateElsewhere) return { success: false, reason: 'DUPLICATE_VALUE_IN_AREA' };
  }

  // CON006A (2026-08-15): a die can't join a map this player already has one of their own COLOR dice
  // on, from an *earlier* placement action -- see isColorDieReuseBlocked's own doc. Checked against live
  // state, so a die placed earlier THIS SAME action (placeDiceGroup) never trips this; only prior,
  // already-committed placements do. Waived by GRANT_PLACE_ANYWHERE (bypass), unlike DUPLICATE_VALUE_IN_
  // AREA above -- confirmed distinct on purpose. Also waived for the player's own EX slot (2026-08-29,
  // per user request: "自分のEXSLOTは例外で置けるようにして") -- isExSlot here already implies ownership
  // (a non-owner's attempt already returned EX_NOT_OWNER above), so this is unconditionally "my own EX",
  // never someone else's. Also waived for a die whose value was changed this turn via ダイス変換 (SET_
  // DICE_ANY/SET_DIE_VALUE/CHANGE_DIE_VALUE -- 運命の導き/宮廷人/JOB004's conversion etc., 2026-08-29,
  // per user spec: "ダイス変換を使ったときは憤怒の制約関係なしにどこにでも置ける") -- die.valueChangedThisTurn
  // is the same generic flag markDieValueChanged sets for any of those commands.
  // TEST CHANGE (2026-08-16, per user: "自分のカラーダイスがおかれているAREAにカラーダイスもｗDも置け
  // なくなります", explicitly flagged as trial/revertible): widened from COLOR-only to every die kind --
  // wD (WHITE) used to be exempt (`die.kind === 'COLOR' &&` guarded this whole block). To revert to
  // COLOR-only, restore that guard on the line below.
  if (!bypass && !isExSlot && !die.valueChangedThisTurn && isColorDieReuseBlocked(state, index, context.playerId)) {
    if (playerHasOwnColorDieInMapSlots(state, map, context.playerId)) {
      return { success: false, reason: 'OWN_COLOR_DIE_ALREADY_IN_AREA' };
    }
  }
  // (isExSlot && targetOccupants.length === 0): never blocked by a duplicate value sitting elsewhere in
  // the AREA (confirmed: "EXはどんなダイスでも置けます すでに同AREA別SLOTに置かれているダイスと同じ目
  // でも"). The reverse direction (an EX occupant blocking some *other* slot) still goes through the
  // normal map.slots.some(...) check above whenever that OTHER slot is the one being placed into, so
  // this asymmetry is deliberate.

  // buildValue is just this one die's own value (2026-08-20, per user request: "重ねたかどうかではなく
  // 1ターンに2個置いたかで合計するようにしてください" -- a single-die placement, by definition, only ever
  // places ONE die THIS turn, so it can never combine with anything else. Reaching M001-M006's higher
  // DICE thresholds (up to 12) now requires a genuine simultaneous placeDiceGroup of 2+ dice -- the only
  // remaining way multiple dice ever combine into one buildValue. This used to sum in whatever a
  // GRANT_PLACE_ANYWHERE join's target slot already held from an earlier, unrelated placement -- see
  // this function's own git history (predictedBuildValueForPlacement, removed) if that old "multi-turn
  // castle investment" behavior is ever needed again.
  const buildValue = die.value;

  // 異端者 (2026-10-11): computed before trainingGroundColorDieCapOnce/the NO_EFFECT prediction below --
  // see hereticBorrowedAreaRow's own doc. resolvedAreaRow (not areaRow) must feed both of those so a
  // borrowed 訓練場LV1 row's own raised color-die cap applies consistently to 異端者's placement too, not
  // just a real tier-B placement's own. die.kind === 'COLOR' (per user follow-up: "色ダイス配置時に変更
  // できますか") gates this the same way pioneerEligible below gates 宣教師's own color-die-only ability.
  // die.value >= 3 (2026-10-18, per user's own INST text update: "目3，4，5，6の色ダイスを置いたとき" --
  // narrows the color-die gate to only faces 3-6, excluding 1/2) -- same call-site gating convention as
  // the kind check just above (see hereticBorrowedAreaRow's own doc on why value/kind filtering lives at
  // the call site, not inside that function).
  // 2026-12-02, per user のエクセル「目1か2以外のダイスを置いたとき」「白ダイスOK」「７以上の目OK」「☆ダイスOK」: 色ダイスだけ・目3〜6
  // だけの決まりをやめ、目が1か2でなければ白ダイスでも発動 (hereticDieQualifies)。
  // 2026-12-09, per user のエクセル「色ダイスを置いたとき」: 色ダイスなら目に関係なく発動、白ダイスは発動しない。
  const hereticRow = hereticDieQualifies(die) ? hereticBorrowedAreaRow(state, index, context, map) : null;
  const resolvedAreaRow = hereticRow || areaRow;
  if (whiteDieFeeUnpayable(state, index, map, context.playerId, hereticRow, [die.id])) return { success: false, reason: 'NO_WHITE_DIE_FOR_FEE' };

  const actionContext = context;
  // 訓練場LV1/LV2 (2026-08-25) -- see TRAINING_GROUND_COLOR_DIE_CAP's own doc. Set on actionContext (not
  // a fresh object) so it reaches both wouldAreaActionHaveEffect's prediction below (which runs this
  // AREA's own DSL once more, on a throwaway clone, before the real run) AND the real grant later via
  // resolveAreaAction -- always assigned unconditionally here (undefined for any other AREA), so this is
  // already scoped to exactly this one placement attempt; see executor.grantResource's own doc for why
  // it's deliberately never cleared mid-flight. Reads resolvedAreaRow.ID (2026-10-11), not areaRow.ID, so
  // 異端者 borrowing AREA007B's row from AREA007A gets that same raised cap too.
  actionContext.trainingGroundColorDieCapOnce = TRAINING_GROUND_COLOR_DIE_CAP[resolvedAreaRow.ID];

  // 地主/開拓者 (2026-08-18/2026-08-20, see grantLandlordBonusIfEarned/grantPioneerBonusIfEarned's own
  // docs): granted speculatively *before* the NO_EFFECT prediction and the usage-fee check below, so
  // the resource is already in the player's resources by the time either one reads them -- e.g.
  // affording 孤児院LV2's own CHANGE(2K,VP), an otherwise-unaffordable usage fee on another player's
  // map, or (開拓者) making a previously-unaffordable AREA action like AREA007's CHANGE((A,B,C),D)
  // viable. Only snapshotted (real cloning cost) when this player actually has one of these two JOBs AND
  // qualifies -- cheap to check first, so a normal placement by any other player never pays for a clone
  // it doesn't need. A player can only ever hold one JOB, so landlordEligible/pioneerEligible are never
  // both true at once -- one shared snapshot variable covers either case. If the placement still turns
  // out illegal for some unrelated reason (prediction.ok===false below), this speculative grant is
  // rolled back along with everything else -- it must never survive a refused placement.
  const landlordEligible = hasLandlordAbility(state, index, context.playerId) && isLandlordEligibleArea(map.currentAreaId);
  // 開拓者 (2026-08-27, reverted back to color-die-only -- see grantPioneerBonusIfEarned's own doc):
  // wD no longer qualifies.
  // 2026-12-14, per user のエクセル「まだダイスが１個も置かれていないエリアにダイスを配置したとき」: 白ダイスでも発動(色ダイスだけの決まりを外した)。
  const pioneerEligible = hasPioneerAbility(state, index, context.playerId) && mapWasEmptyOfDice;
  const architectBz = architectEarnsBz(state, context.playerId, [die], map.currentAreaId);
  const architectEligible = architectBz > 0;
  const preJobBonusSnapshot = (landlordEligible || pioneerEligible || architectEligible) ? cloneState(state) : null;
  if (architectEligible) grantArchitectBz(state, context.playerId, architectBz);
  if (landlordEligible) grantLandlordBonusIfEarned(state, index, actionContext, mapId, ownColorDiceAlreadyThere);
  if (pioneerEligible) {
    grantPioneerBonusIfEarned(state, index, actionContext, mapWasEmptyOfDice, [die.value],
      (candidateState) => wouldAreaActionHaveEffect(candidateState, index, actionContext, areaRow, buildValue));
  }

  // Refuse the placement outright if it wouldn't actually do anything (2026-08-0X, per user feedback:
  // "効果を得られない時ダイスの配置不可にして" -- e.g. AREA003A's CHANGE(K,A,ALL) with 0 K on hand, or
  // AREA007's CHANGE((A,B,C),D) when A/B/C can't be paid, or AREA008/009's BUILD() with no buildable
  // candidate at all) -- see wouldAreaActionHaveEffect's own doc for exactly what "no effect" means.
  // Deliberately checked *before* any mutation below so a doomed placement never burns the die.
  if (isLazyTrainingGroundBlocked(state, index, context.playerId, resolvedAreaRow.ID)) {
    if (preJobBonusSnapshot) {
      Object.keys(state).forEach((k) => delete state[k]);
      Object.assign(state, preJobBonusSnapshot);
    }
    return { success: false, reason: 'LAZY_TRAINING_GROUND' };
  }
  // context.predictionCache (2026-11-23、AIの手を挙げる処理を速くするため): 同じ盤面から同じエリアに同じ目・同じ種類の
  // ダイスを置く確かめは、どのマスでも・どのダイスでも同じ結果になるので使い回す。地主・開拓者のボーナスで盤面が先に
  // 変わる時は使わない。渡すのはAI(move-generator.js)だけで、ゲームの本当の操作は今までどおり毎回確かめる。
  const predictionKey = context.predictionCache && !preJobBonusSnapshot ? `${resolvedAreaRow.ID}|${buildValue}|${die.kind}` : null;
  let prediction = predictionKey ? context.predictionCache.get(predictionKey) : undefined;
  if (!prediction) {
    prediction = wouldAreaActionHaveEffect(state, index, actionContext, resolvedAreaRow, buildValue);
    if (predictionKey) context.predictionCache.set(predictionKey, prediction);
  }
  if (!prediction.ok) {
    if (preJobBonusSnapshot) {
      Object.keys(state).forEach((k) => delete state[k]);
      Object.assign(state, preJobBonusSnapshot);
    }
    return { success: false, reason: prediction.reason };
  }

  if (architectEligible) notifyArchitectBz(state, context.playerId, architectBz);
  state.placementSeq += 1;
  die.placedMapId = mapId;
  // False only when this placement actually needed GRANT_PLACE_ANYWHERE to join an occupied slot
  // (confirmed: dice placed that way don't count toward next round's turn order). By this point an
  // empty target slot can no longer have needed the bypass at all -- the one thing bypass used to also
  // waive for empty slots (a duplicate value elsewhere in the AREA) is now blocked outright above,
  // never reaching here (2026-08-07) -- so occupancy is the only remaining bypass-relevant case.
  // Captured BEFORE evictSlotOccupants below empties targetOccupants -- .length must be read first.
  const joinedOccupiedSlot = bypass && targetOccupants.length > 0;
  // 2026-08-29, per user spec: "スタプレ順に影響するのは色ダイスのみ wDはいかなる場合も影響しない" -- a
  // WHITE die never counts toward turn order, full stop, regardless of the joinedOccupiedSlot case above.
  // 2026-08-21, per user request ("GRANT_PLACE_ANYWHEREや☆の強制フォールバックのみです 通常のダイスは
  // できません"): joining an occupied slot now EVICTS whatever was there instead of stacking onto it --
  // see evictSlotOccupants' own doc for what happens to the evicted die (nothing touches it directly;
  // it still returns/discards normally via turn-flow.endRound, and its own turn-order standing carries
  // over to map.discardedTurnOrderEntries).
  if (joinedOccupiedSlot) evictSlotOccupants(map, targetOccupants);
  targetOccupants.push({
    playerId: context.playerId,
    dieId,
    value: die.value,
    seq: state.placementSeq,
    countsForTurnOrder: !joinedOccupiedSlot && die.kind !== 'WHITE',
  });
  chargeUsageFeeIfOwed(state, index, map, context.playerId, hereticRow);
  // 異端者 (2026-10-11, see hereticBorrowedAreaRow/chargeHereticFee's own docs): never both this and the
  // normal usage fee just above -- hereticRow is only ever non-null while map.feeOwnerId===null, which is
  // exactly when chargeUsageFeeIfOwed's own wouldOweFee check is always a no-op.
  if (hereticRow) {
    if (map.feeOwnerId === null) chargeHereticFee(state, actionContext, mapId, hereticRow); // 支配者のいない時だけ(払って捨てる)
    executor.notifyActivation(state, context.playerId, player.jobCardId, player.jobCardId, 'PASSIVE');
  }

  // 孤児院(AREA010B/AREA010C)-only, reporting use only (2026-08-28, see game-state.js's
  // PlayerState.orphanageVpGained doc): snapshotted before resolveAreaAction runs so the delta below
  // reflects exactly what THIS placement's own CHANGE(...,VP,...) granted, diffed the same before/after
  // style wouldAreaActionHaveEffect already uses elsewhere in this file, rather than special-casing
  // CHANGE's own math here.
  const isOrphanageChangeVp = resolvedAreaRow.ID === 'AREA010B' || resolvedAreaRow.ID === 'AREA010C';
  // 人生の記録はLVアップ前の孤児院(AREA010A)も (2026-12-05, 人生のVPと最終点を合わせる)。AIDATAの集計はLV1・LV2のまま。
  const isAnyOrphanage = /^AREA010/.test(resolvedAreaRow.ID);
  const vpBeforeAreaAction = isAnyOrphanage ? (player.resources.VP || 0) : null;

  executor.emitAndResolve(state, index, actionContext, 'PLACE', mapId);
  const actionResult = resolveAreaAction(state, index, actionContext, resolvedAreaRow, buildValue);

  // 2026-09-06, per user request: placement used to be rolled back entirely here when the resulting fee
  // was judged totally unpayable (canAffordFee) -- removed. That pre-check predates executor.canEndTurn's
  // own USAGE_FEE VP-escape (2026-08-27: a player with zero convertible A/B/C/Z pays whatever K is still
  // missing via -1VP per K at TURNEND instead of being blocked forever), which already makes an
  // "unpayable" fee a non-issue by the time TURNEND is reached -- so refusing the placement itself here
  // was stricter than the game actually needs: it forbade the exact case its own later escape valve was
  // built to resolve. Placement now always succeeds regardless of fee affordability; pendingFee (set by
  // chargeUsageFeeIfOwed above) carries the debt forward to canEndTurn/applyTurnEnd as normal. AI is
  // unaffected -- move-generator.js's own, separate canAffordFee filters (never touched here) still keep
  // the AI from ever choosing to place into an unpayable fee in the first place.

  // 地主/開拓者's own bonus already landed earlier (see preJobBonusSnapshot above) -- not called again here.

  if (vpBeforeAreaAction !== null && actionResult.success) {
    const vpGained = (player.resources.VP || 0) - vpBeforeAreaAction;
    if (vpGained > 0 && !isOrphanageChangeVp) {
      player.lifeStoryLog.push({ round: state.round, type: 'DONATE', faceId: mapId, vp: vpGained });
    } else if (vpGained > 0) {
      player.orphanageVpGained += vpGained;
      // AIDATAの集計用だけ (2026-12-02, per user「孤児院も パンとサーカスと同じ」「LV2は LV2のみ」): エリアの段階
      // (AREA010B=LV1 / AREA010C=LV2)ごとにも足す。
      player.reportVpGained = player.reportVpGained || {};
      player.reportVpGained[resolvedAreaRow.ID] = (player.reportVpGained[resolvedAreaRow.ID] || 0) + vpGained;
      // PlayerState.lifeStoryLog (2026-10-19): same donation event this stat already tracks, recorded as
      // its own life-story entry too. mapId (not a card faceId) identifies it -- DONATE is the only
      // lifeStoryLog type keyed by map rather than card, see renderLifeStory's own doc for how it's told
      // apart from ACQUIRE/LEVELUP.
      // vp: この施しで得たVP(人生の行の後ろに「（1VP）」と出す、2026-12-05)。
      player.lifeStoryLog.push({ round: state.round, type: 'DONATE', faceId: mapId, vp: vpGained });
    }
  }

  if (wrathPenalty) applyWrathPenalty(state, context.playerId);
  return { success: true, actionResult };
}

// predictedBuildValueForPlacement (2026-08-0X - 2026-08-19) used to live here: it summed a
// GRANT_PLACE_ANYWHERE join's target slot's pre-existing occupancy into the new die's own buildValue.
// Removed 2026-08-20, per user request ("重ねたかどうかではなく1ターンに2個置いたかで合計するようにして
// ください") -- a single-die placement's buildValue is now always just that one die's own value (see
// placeDice's own call site, above where this used to be called).

/** Whether playerId can currently pay candidate's COST -- both BUILD_NEW and UPGRADE auto-max any BZ
 * they hold (2026-08-06, per user feedback: BZ discounts an UPGRADE's COST exactly like a BUILD_NEW's --
 * see executor.enumerateBzOutcomes' own doc and resolveUpgrade below). UPGRADE pays against fromFaceId's
 * COST (the original tier's, confirmed identical to the tier-B row's). Used by wouldAreaActionHaveEffect's
 * BUILD branch. Mirrors main.js's own candidateAffordable (UI-side) -- can't be shared, that file is a
 * browser-only classic script, not a requireable module (same reasoning as move-generator.js's bareTapKind). */
function isCandidateAffordable(state, index, playerId, candidate) {
  const costFaceId = candidate.type === 'UPGRADE' ? candidate.fromFaceId : candidate.faceId;
  const row = getCardRow(index, costFaceId);
  const player = state.players.find((p) => p.id === playerId);
  const bzAvailable = (player && player.resources.BZ) || 0;
  // Choice-COST (2026-10-15, "15A/15B/15C" -- see isChoiceCost's own doc): affordable if ANY ONE of the
  // options alone is, not the sum of all of them (that would be the ordinary, non-choice meaning).
  if (isChoiceCost(row.COST)) {
    return lowerChoiceCostOptions(row.COST).some((opt) => executor.enumerateBzOutcomes(state, index, playerId, [opt], bzAvailable).length > 0);
  }
  return executor.enumerateBzOutcomes(state, index, playerId, lowerCostList(row.COST), bzAvailable).length > 0;
}

/** Which resource a choice-COST card's payment should actually use, among `options` (2026-10-15, for
 * M405/巨大石像 -- see isChoiceCost's own doc). No player-facing choice UI (confirmed with the user: AI
 * and human both just get this same automatic pick, "一番多く持っている資源を使う") -- picks whichever
 * AFFORDABLE option's resource the player currently holds the most real (non-Z/BZ) units of, falling
 * back to comparing every option if somehow none individually resolve as affordable here (shouldn't
 * happen -- the caller already checked isCandidateAffordable first). */
function pickChoiceCostResource(state, index, playerId, options, bzAvailable) {
  const player = state.players.find((p) => p.id === playerId);
  const affordable = options.filter((opt) => executor.enumerateBzOutcomes(state, index, playerId, [opt], bzAvailable).length > 0);
  const pool = affordable.length > 0 ? affordable : options;
  return pool.reduce((best, opt) => {
    const held = player.resources[opt.resource] || 0;
    return !best || held > best.held ? { resource: opt.resource, held } : best;
  }, null).resource;
}

/** If commands (whose [0] is already known to be a BUILD) is followed by nothing but ADD statements --
 * e.g. AREA009B/C's "BUILD();ADD(2K)"/"BUILD();ADD(2K,BZ)" or B004B/B005B's "BUILD(...);ADD(BZ)" (renamed
 * from B005B/B007B by the 2026-08-24 SHOP201-203 rework's card renumbering) -- returns
 * that trailing array, else null. Shared by wouldAreaActionHaveEffect (preview) and resolveProgramOrBuild
 * (real resolution) so a BUILD();ADD(...) field's ADD half is always resolved *before* build-candidate
 * affordability is judged in both places (2026-08-07, per user feedback on 元老院LV2: "BZをもらえるので
 * 本来建築できるものが表示されません まずBZと2Kを得るその後建築候補が表示される" -- getBuildCandidates
 * itself doesn't filter by affordability at all, but both callers of it here do (isCandidateAffordable /
 * main.js's candidateAffordable filtering the build-choice modal), always against the player's resources
 * *before* this grant under the old order, since the ADD was deferred to remainingCommands and only ran
 * *after* a candidate got committed -- too late to ever help pay for the very build it was attached to,
 * and too late for the affordability-filtered modal to ever show it as an option). Confirmed the same fix
 * should apply to all 4 existing cards with this shape, not just 元老院. Safe to run for real (not just
 * preview) ahead of the candidates.length===0 check in resolveProgramOrBuild: getBuildCandidates' own
 * output depends only on category/buildValue/shop contents/block-list/ownership, never on resources, so
 * running the ADD earlier can't change whether a NO_BUILDABLE_CARD failure happens -- nothing new to roll
 * back. */
/** buildIndex is the position of the BUILD command itself within `commands` -- always 0 for AREA
 * fields (BUILD is always their first statement), but can be >0 for a card TAP field with a leading
 * non-BUILD cost run first (e.g. JOB010's "PAY(2K);BUILD(U)", buildIndex=1) -- see
 * resolveProgramOrBuild's own doc. */
function buildTrailingAdds(commands, buildIndex) {
  const trailing = commands.slice(buildIndex + 1);
  return trailing.length > 0 && trailing.every((c) => c.type === 'ADD') ? trailing : null;
}

/** Pure (no mutation) prediction of whether resolving areaRow's ACTION would actually produce any
 * benefit for the player, given `buildValue` as the die value that's about to be placed. Mirrors
 * resolveAreaAction/resolveProgramOrBuild's own dispatch (BUILD-first fields vs. everything else) so
 * the two can never quietly diverge:
 *
 *  - BUILD-first fields (AREA008/009's bare "BUILD()"/"BUILD();ADD(...)"): "effect" means "at least one
 *    AFFORDABLE buildable candidate exists" (corrected 2026-08-04, per user feedback: "AREA008 009は
 *    建築完了出来ないときはダイスが置けません" -- reverses the 2026-08-0X policy this replaced, which
 *    deliberately only checked getBuildCandidates() dice/category eligibility and left affordability to
 *    the build-choice modal one step later; the user now wants placement itself blocked unless a build
 *    can actually be completed, not just attempted). Uses isCandidateAffordable, same auto-max-BZ
 *    affordability rule the build-choice modal itself uses. Any trailing ADD statements (see
 *    buildTrailingAdds) are applied to a throwaway clone first, so a grant like AREA009C's "ADD(2K,BZ)"
 *    is reflected in the affordability check that decides placement legality (2026-08-07).
 *  - Everything else (ADD/CHANGE fields): runs the field on a throwaway clone (never mutates the real
 *    state) and compares the acting player's resources/dice before vs. after. A field can technically
 *    "succeed" while changing nothing at all -- e.g. CHANGE(K,A,ALL) with 0 K on hand runs 0 times and
 *    returns success -- so success alone isn't enough; only an observed change counts as "an effect".
 *    This diffing approach is deliberately DSL-type-agnostic (no per-command-type special-casing) so it
 *    keeps working if AREA ACTION ever grows a new command shape.
 *
 * A third, earlier check (2026-08-15, per user request: "色Dの上限を超えるときは訓練場にダイス候補が出
 * ないようにしてほしい") blocks outright, before either branch above even runs, whenever the ACTION would
 * grant a plain color die (resource 'D') while the player is already at their color-die cap -- currently
 * only AREA007 (訓練場)'s CHANGE((A,B,C),D), but written against the lowered command shape generically
 * (see grantsColorDie) rather than hardcoded to that one mapId, so it keeps working if a future AREA ever
 * grants D the same way. Without this, the diffing check above would still say "changed" (grantOneDie's
 * own overflow-conversion chain still silently turns the D into a wD, a real, detectable dice.length
 * change) and let the placement through -- exactly the "spend A/B/C, get a wD instead of the D you came
 * here for" outcome the user wants hidden from the candidate list entirely, not just left to happen
 * silently. The overflow-conversion chain itself (D->wD->lost, see executor.grantOneDie's own doc for
 * its current behavior) is untouched everywhere else (ADD(D)-style grants, e.g. CON001B's ONCE, aren't a
 * placement candidate at all, so they're unaffected).
 *
 * Counts the player's TOTAL color dice (in hand AND currently placed on any map -- including the very
 * die about to be placed here), not just in-hand ones (2026-08-17 fix, per user report: "憤怒　6個目の
 * カラーDを得ることができます"). Placing this die relocates it, it doesn't remove it from the player's
 * ownership, so excluding it (the old behavior) let a player with exactly 5 total color dice -- some
 * merely parked on other maps -- "free up a slot" by placing one of them here and walk away with 6:
 * round 1 they'd place 1 of their 4 starting dice (3 initial + CON006A's ONCE=ADD(D)) here, ending the
 * round with 5 in hand once everything returns (endRound() returns every placed COLOR die unconditionally,
 * with no cap re-check of its own); round 2 they'd do it again -- 5 total, excluding the one being placed
 * left only 4 "counted", still under the cap of 5, so a 6th was granted. Counting the placing die too
 * closes this: a player already holding 5 total (regardless of where any of them currently sit) can never
 * gain a 6th through this AREA, confirmed via this fix's own regression test (a full round-by-round replay
 * of the exact exploit above).
 *
 * A second, unconditional form of this same block (2026-08-15, per user follow-up: "CONで上限3個を持つ
 * プレイヤーはダイスを3個持つ限り訓練場にダイス候補が出ないように...現状絶対置けないはずです"): CON005A
 * (怠惰)'s PASSIVE=REPLACE_ADD(D,wD) forces every gained D into a wD instead, unconditionally -- not a
 * literal colorDiceCap change (that field stays 5 for everyone; CON005A's own INST text "色ダイスの上限
 * ３個" is just flavor text for this substitution's practical effect, never spending past their starting
 * 3-die hand since they can never gain a real 4th). A CON005A owner can NEVER get a genuine D from this
 * AREA, at any dice count, so this is checked independently of (and before) the cap count above -- EXCEPT
 * at 訓練場LV1/LV2 (AREA007B/AREA007C) specifically, whose own dice grant now bypasses this entirely (see
 * TRAINING_GROUND_COLOR_DIE_CAP's own doc).
 */
// 訓練場LV1/LV2 (2026-08-25, per user spec: "訓練場LV1のAREAにダイスを置いたときダイス上限が5になるよう
// に（怠惰でもダイスが増える）訓練場LV2のAREAにダイスを置いたときダイス上限が６になるように") -- their
// own ADD(D) grant bypasses both the normal colorDiceCap (5) and 怠惰/CON005A's REPLACE_ADD(D,wD)
// redirect, for just this one grant, using this raised cap instead. Confirmed with the user this is a
// one-shot bypass scoped to 訓練場's own grant (not a lasting change to the player's own dice cap, and not
// usable to "bank" extra capacity for dice gained some other way) -- see wouldAreaActionHaveEffect's own
// use of this (the prediction gate) and executor.grantResource's own doc (the actual grant, via
// context.trainingGroundColorDieCapOnce, set just below in placeDice/placeWildcardDie). LV1's own raised
// cap (5) matches the default colorDiceCap exactly -- it's a no-op for a player without CON005A, and only
// ever matters for undoing 怠惰's redirect; LV2's (6) is a genuine cap increase for everyone.
const TRAINING_GROUND_COLOR_DIE_CAP = { AREA007B: 5, AREA007C: 6 };

function grantsColorDie(commands) {
  return commands.some((cmd) => {
    if (cmd.type === 'CHANGE') return cmd.gain.some((item) => item.resource === 'D');
    if (cmd.type === 'ADD') return cmd.items.some((item) => item.resource === 'D');
    return false;
  });
}

// monumentBuildValue (2026-08-19, JOB003/hasWildcardDice): defaults to buildValue, so every pre-existing
// caller (never involving a ☆ die) is unaffected -- only placeWildcardDie ever passes a distinct value,
// since a ☆ die's contribution is 1 for an A/B/C candidate's range check but 6 for a monument's
// threshold check (see placeWildcardDie's own abcBuildValue/monumentBuildValue doc) -- the same
// placement's buildValue can't be a single shared number when both category families are evaluated
// together, which is exactly what happens at 王宮/元老院's bare BUILD() (defaults to every category at
// once).
function wouldAreaActionHaveEffect(state, index, context, areaRow, buildValue, monumentBuildValue = buildValue) {
  context = { ...context, areaBzPayment: areaAcceptsBz(areaRow), anyShortfallVp: areaAllowsAnyShortfallVp(areaRow) };
  const commands = lowerProgram(parse(areaRow.ACTION));
  if (grantsColorDie(commands)) {
    const player = state.players.find((p) => p.id === context.playerId);
    const totalColorDiceCount = player.dice.filter((d) => d.kind === 'COLOR').length;
    // 訓練場LV1/LV2 (2026-08-25) -- see TRAINING_GROUND_COLOR_DIE_CAP's own doc: this AREA's own dice
    // grant bypasses both the REPLACE_ADD check and the normal cap below entirely.
    const trainingGroundCap = TRAINING_GROUND_COLOR_DIE_CAP[areaRow.ID];
    if (trainingGroundCap !== undefined) {
      if (totalColorDiceCount >= trainingGroundCap) return { ok: false, reason: 'COLOR_DICE_CAP' };
    } else {
      const replaceAddRules = executor.getPassiveRules(state, index, context.playerId, 'REPLACE_ADD');
      if (replaceAddRules.some((r) => r.from === 'D')) return { ok: false, reason: 'COLOR_DIE_REPLACED' };
      if (totalColorDiceCount >= player.colorDiceCap) return { ok: false, reason: 'COLOR_DICE_CAP' };
    }
  }
  if (commands.length > 0 && commands[0].type === 'BUILD') {
    const buildCmd = commands[0];
    const trailingAdds = buildTrailingAdds(commands, 0);
    let evalState = state;
    if (trailingAdds) {
      evalState = cloneState(state);
      for (const cmd of trailingAdds) executor.runCommand(evalState, index, context, cmd);
    }
    const resolvedBuildValue = buildCmd.buildValue !== null ? buildCmd.buildValue : buildValue;
    const resolvedMonumentBuildValue = buildCmd.buildValue !== null ? buildCmd.buildValue : monumentBuildValue;
    const candidates = getBuildCandidates(evalState, index, context.playerId, buildCmd.categories, resolvedBuildValue, resolvedMonumentBuildValue);
    const affordable = candidates.some((c) => isCandidateAffordable(evalState, index, context.playerId, c));
    return affordable ? { ok: true } : { ok: false, reason: 'NO_BUILDABLE_CARD' };
  }
  // 決まった数の資源を足すだけ(例: ADD(3K))なら、必ず資源が変わるので、盤面をコピーして試さずに分かる (2026-11-24, per user
  // 「(AIを早くする案)すべて」 -- この確かめのコピーがAIの考える時間の1割ほどを使っていた)。ダイスを足す物・数が式の物・
  // 足す資源を別の物に替えるカード(REPLACE_ADD)を持っている時は、今までどおり試す。
  if (isPlainResourceAdd(commands) && executor.getPassiveRules(state, index, context.playerId, 'REPLACE_ADD').length === 0) return { ok: true };
  const clone = cloneState(state);
  const result = executor.runProgram(clone, index, context, areaRow.ACTION);
  if (!result.success) return { ok: false, reason: 'NO_EFFECT' };
  const before = state.players.find((p) => p.id === context.playerId);
  const after = clone.players.find((p) => p.id === context.playerId);
  const changed = !resourcesEqual(before.resources, after.resources) || before.dice.length !== after.dice.length;
  return changed ? { ok: true } : { ok: false, reason: 'NO_EFFECT' };
}

const PLAIN_ADD_RESOURCES = new Set(['K', 'A', 'B', 'C', 'Z', 'BZ', 'VP']);
/** commandsが「決まった数(1以上)の普通の資源を足す」ADDだけならtrue(wouldAreaActionHaveEffect参照)。 */
function isPlainResourceAdd(commands) {
  return commands.length > 0 && commands.every((cmd) => cmd.type === 'ADD' && cmd.items.length > 0
    && cmd.items.every((item) => PLAIN_ADD_RESOURCES.has(item.resource) && item.count && item.count.kind === 'literal' && item.count.value > 0));
}

/** Pure: are `a`/`b` (PlayerState.resources-shaped objects) the same, treating a missing key as 0. */
function resourcesEqual(a, b) {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if ((a[key] || 0) !== (b[key] || 0)) return false;
  }
  return true;
}

/** Non-mutating preview of placeDice: runs the real placeDice against a throwaway clone and reports
 * whether it would fully succeed (not just "the die can legally sit here" but "and the AREA's own
 * ACTION would actually do something") -- used by the UI to decide which SLOTs to light up for the
 * currently selected die (2026-08-0X, per user feedback: "配置可能SLOTが光るようにして欲しい") without
 * re-deriving any of placeDice's own rules a second time. Never touches the real state. */
function previewPlaceDice(state, index, context, dieId, mapId, slotIndex) {
  const clone = cloneState(state);
  const result = placeDice(clone, index, context, dieId, mapId, slotIndex);
  if (!result.success) return false;
  if (result.actionResult && result.actionResult.success === false) return false;
  return true;
}

/** Pure (no mutation) check: could `value` legally land on this slot right now, given mapId/playerId
 * and the slot's current requirement/occupants -- the same rules placeDice() enforces above, factored
 * out so placeDiceGroup's dry-run pass (below) can't drift from them. `bypass` (GRANT_PLACE_ANYWHERE,
 * default false) waives the occupied-slot check exactly like placeDice's own `bypass` local does -- still
 * NOT the slot's base value/EX-ownership requirement, which always applies regardless (added 2026-08-0X
 * so the UI's slot-highlight preview can reuse this instead of re-deriving the rule a third time). An
 * occupied slot is always blocked without bypass now (2026-08-06, per user feedback -- the castle/
 * AREA009's old same-value auto-stack exception is abolished, matching placeDice's own removal above);
 * placeDiceGroup evaluates bypass per individual die (2026-08-21, no longer per value-bucket -- see its
 * own doc), and joining an occupied slot this way now evicts whoever was there instead of stacking onto
 * it (see evictSlotOccupants' own doc). An EMPTY slot's duplicate-value-elsewhere check is NEVER waived
 * by bypass, even though it used to be (2026-08-07, per user feedback: using GRANT_PLACE_ANYWHERE to
 * place a value already on the board into some *other*, empty slot instead of joining the matching one
 * produced two independent same-value occupants in one AREA -- see placeDice's own doc on this exact
 * split for the full reasoning). A duplicate value's only legal home is the slot(s) that already hold it.
 *
 * dieIsWildcard (2026-08-19, JOB003/hasWildcardDice): a ☆ die ignores the numbered/ANY value-match
 * requirement (EX ownership gating still applies unchanged -- confirmed with the user ☆ can't use
 * another player's EX) and is never blocked by DUPLICATE_VALUE_IN_AREA (a valueless die can't duplicate
 * a number). Occupied-slot joining still needs `bypass` even when dieIsWildcard -- placeDiceGroup itself
 * refuses a wildcard-owning player's whole group outright now (2026-08-20, see its own doc), so this
 * dieIsWildcard branch is only ever exercised via placeWildcardDie's own single-die path in practice. */
function slotAcceptsValue(map, mapId, playerId, requirement, occupants, value, bypass = false, dieIsWildcard = false) {
  const isExSlot = requirement === 'EX';
  if (isExSlot) {
    if (map.feeOwnerId !== playerId) return false;
  } else if (!dieIsWildcard && requirement !== 'ANY' && requirement !== value) {
    return false;
  }
  if (occupants.length > 0) return bypass;
  if (isExSlot) return true; // empty EX slot: never blocked by a duplicate value elsewhere (see placeDice's doc)
  if (dieIsWildcard) return true;
  // !o.isWildcard -- see placeDice's own matching doc on duplicateElsewhere. A ☆ occupant elsewhere in
  // this AREA must not block a real die of the same face value it happened to roll before becoming a ☆.
  return !map.slots.some((occ) => occ.some((o) => !o.isWildcard && o.value === value));
}

// occupantBuildContribution (2026-08-19 - 2026-08-20) used to live here: it read a stacked-slot
// occupant's own value (or a caller-supplied substitution for a ☆ occupant) so a LATER placement could
// sum it into that later placement's own buildValue. Removed 2026-08-20, per user request ("重ねたかどう
// かではなく1ターンに2個置いたかで合計するようにしてください") -- no placement ever reads another
// placement's occupants for buildValue purposes anymore, wildcard or not, so nothing calls this any more.

/** True if some subset of newValues (possibly empty, but never the *whole* set) alone already reaches
 * threshold -- i.e. at least one of newValues is unnecessary for reaching threshold
 * specifically (2026-08-06, per user feedback: "他のプレイヤーの邪魔をするだけの行動はできない" -- a
 * group placement that spends more dice on a monument than that monument actually needed is exactly
 * this, e.g. M012 needs only >=1, so placing 2 dice (6+6=12) to "build" it wastes one die for no reason
 * a real player would ever have -- confirmed: "ダイスを減らしても建築できるモニュメントは表示しないでく
 * ださい"). Brute-forces every subset via bitmask (newValues.length is always small -- a monument group
 * placement never involves more than a handful of dice). No baseSum term (2026-08-20, per user request
 * -- see excludeOverfundedMonuments' own doc): a group's own dice are the only thing that can ever
 * contribute to its buildValue now, so a redundant subset is always measured against 0, never a
 * pre-existing slot occupancy. */
function hasSufficientProperSubset(newValues, threshold) {
  const n = newValues.length;
  for (let mask = 0; mask < (1 << n) - 1; mask++) {
    let sum = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) sum += newValues[i];
    if (sum >= threshold) return true;
  }
  return false;
}

/** Filters a monument BUILD_NEW candidate list down to only those that genuinely need every one of
 * newValues (this group's own dice, the only thing its buildValue is ever made of -- see
 * hasSufficientProperSubset's own doc on why there's no more baseSum term) to reach their own DICE
 * threshold. See hasSufficientProperSubset. A solo die never has a "redundant" partner (there's only
 * ever the one), so this is a no-op below 2 dice. discount (2026-08-18, JOB007/密使's
 * MONUMENT_DICE_DISCOUNT) -- same floor-at-0 subtraction from each monument's own threshold that
 * getBuildCandidates itself already applies, kept in sync here too since this re-derives the threshold
 * independently rather than reading it back off the already-filtered candidates (both callers already
 * have the placing player's own discount on hand). */
function excludeOverfundedMonuments(index, candidates, newValues, discount) {
  if (newValues.length <= 1) return candidates;
  return candidates.filter((c) => !hasSufficientProperSubset(newValues, Math.max(0, parseMonumentThreshold(getCardRow(index, c.faceId).DICE) - discount)));
}

/**
 * Places several of the player's own dice at once onto mapId -- possibly *different* values, not just
 * doubles -- then resolves ONLY a monument ("M") BUILD candidate list against the combined buildValue
 * (sum of every die's face value). Added 2026-08-02 per user feedback: reaching a high monument
 * threshold (e.g. 12) by combining several different-valued dice, via a dedicated multi-select UI (see
 * main.js's selectedDieIds), not just doubles-stacking one slot the way the pre-existing "追加のダイス
 * を置く" in-modal widget requires. Scoped to the castle and AREA009 -- the only two AREAs whose ACTION
 * is a bare BUILD() and where combining dice to reach a monument threshold is ever relevant; callers
 * shouldn't invoke this for any other mapId.
 *
 * Every die in the group always claims its own separate slot (2026-08-21, per user request: "一度に２個
 * 置くときにダイスを重ねない ぞろ目でも　ぞろ目でなくても" -- same-valued dice used to share one slot
 * together; they no longer do, matching-value or not). Fully atomic via a two-pass design: first a pure
 * dry-run (slotAcceptsValue) that finds a legal slot for every die without mutating anything; only if
 * the *entire* group has somewhere to go does it actually commit each die (confirmed 2026-08-02: "選べ
 * るだけ選ばせて、配置時に失敗メッセージ" -- let the player select freely, only reject at commit time)
 * -- a partial placement (some dice down, others stranded) would have no clean way to undo just the
 * failed ones, so this never happens; returns NO_LEGAL_SLOT_FOR_GROUP instead, touching nothing.
 *
 * A die that targets an already-occupied slot (2026-08-06, per user feedback -- the castle/AREA009's old
 * same-value auto-stack is abolished, see slotAcceptsValue's own doc) can only join if it individually
 * carries placeAnywhereThisTurn -- and doing so now EVICTS whoever was there instead of stacking onto it
 * (2026-08-21, per user request -- see evictSlotOccupants' own doc), same as placeDice's own
 * GRANT_PLACE_ANYWHERE join. Dice that join this way get countsForTurnOrder=false on their SlotDie, same
 * meaning as placeDice's own bypass path.
 *
 * Deliberately always forces categories to ["M"] rather than parsing the AREA's own ACTION categories
 * the way a normal single-die placement does (confirmed 2026-08-02: "ダイスを複数置いたときはモニュメ
 * ントのみ建築候補に表示です") -- multi-die is monument-only here regardless of what BUILD(...) in the
 * data would otherwise allow for a single die.
 *
 * Monument candidates this group's own dice didn't actually need are excluded from the result
 * (2026-08-06, per user feedback: "他のプレイヤーの邪魔をするだけの行動はできない...ダイスを減らしても
 * 建築できるモニュメントは表示しないでください" -- e.g. M012 needs only >=1, so a 6+6 group placement
 * that reaches 12 must not offer M012 back, since either die alone already covered it). See
 * excludeOverfundedMonuments.
 *
 * Emits a PLACE(mapId) event per die (not once for the whole group) -- matching what placing them one
 * at a time across separate turns would have triggered (e.g. JOB002A's "get 1K per castle placement").
 *
 * @returns {{success:true, actionResult:{success:true,pendingBuild:object}|{success:false,reason:'NO_BUILDABLE_CARD',categories:['M'],buildValue:number}}|{success:false,reason:'DIE_NOT_AVAILABLE'|'NO_LEGAL_SLOT_FOR_GROUP'}}
 */
/** placeDiceGroup's own "would this group placement actually be able to build something" predicate --
 * factored out (2026-08-20) so 開拓者's speculative grant (see placeDiceGroup's own doc on why it needs
 * to land before this check, unlike 地主) can reuse the EXACT same logic as the real gate, rather than
 * re-deriving it and risking drift (same "can't diverge" motivation wouldAreaActionHaveEffect's own doc
 * cites). Pure with respect to `candidateState` (only mutates the clone it takes internally when
 * areaTrailingAdds exist) -- callers pass either the real `state` (for the real gate) or a throwaway
 * clone (for a speculative "what if" check). */
function groupBuildWouldBeAffordable(candidateState, index, context, playerId, areaTrailingAdds, predictedBuildValue, newValues, monumentDiscount) {
  let checkState = candidateState;
  if (areaTrailingAdds) {
    checkState = cloneState(candidateState);
    for (const cmd of areaTrailingAdds) executor.runCommand(checkState, index, context, cmd);
  }
  const candidates = excludeOverfundedMonuments(index, getBuildCandidates(checkState, index, playerId, ['M'], predictedBuildValue), newValues, monumentDiscount);
  return { ok: candidates.some((c) => isCandidateAffordable(checkState, index, playerId, c)) };
}

function placeDiceGroup(state, index, context, dieIds, mapId, preferredSlotIndex = null) {
  const { playerId } = context;
  const player = state.players.find((p) => p.id === playerId);
  const dice = dieIds.map((id) => player.dice.find((d) => d.id === id && d.placedMapId === null && !d.passed));
  if (dice.some((d) => !d)) return { success: false, reason: 'DIE_NOT_AVAILABLE' };

  const map = state.maps[mapId];
  if (!map) throw new executor.ExecutionError(`Unknown map: ${mapId}`);
  const wrathPenalty = isWrathPenaltyPlacement(state, map, context.playerId); // 憤怒 (2026-11-02), read before map.slots changes
  // 開拓者 (2026-08-17): must be read before anything below touches map.slots -- see
  // isMapEmptyOfDice/grantPioneerBonusIfEarned's own doc.
  const mapWasEmptyOfDice = isMapEmptyOfDice(map);
  // 地主 (2026-08-17): same "read before mutation" requirement -- see grantLandlordBonusIfEarned's own doc.
  const ownColorDiceAlreadyThere = landlordOwnAreaBonusVp(map, playerId);
  const areaRow = getAreaRow(index, map.currentAreaId);
  const requirements = getSlotRequirements(areaRow);
  // JOB003/道化 (2026-08-19): every die in this group is this player's own, so wildcard-ness is a single
  // owner-level flag, not per-die -- see hasWildcardDice's own doc.
  const dieIsWildcard = hasWildcardDice(state, index, playerId);
  // ☆ dice are now solo-only (2026-08-20, per user request, formalizing a bug they'd found -- placing 2
  // ☆ dice together via this group path had never actually worked -- into an intentional nerf: "道化自体
  // が強かったので...☆ダイスは1個でしか使えない（ダイス目7以上は獲得できない）"): a 道化 player's every
  // die is ☆ (hasWildcardDice is a per-player flag, not per-die), so this refuses the WHOLE group-
  // placement path outright for them, rather than trying to special-case which dice in dieIds are/aren't
  // wildcard -- this "select 2+ and place as one atomic action" shortcut is exactly what would otherwise
  // have let a single group action reach a combined dice-value of 12 (two ☆ at 6 each) in one placement.
  // (2026-08-20/21: separate single-die placeWildcardDie actions can no longer reach that either, even
  // repeated onto the same slot -- see that function's own doc and evictSlotOccupants -- so this refusal
  // is now more about keeping the atomic-2-dice-at-once shortcut closed than about a remaining loophole.)
  // 2026-12-31, per user「ダイス2個置いたら 7-12まで選べる」+ 回答(3個以上もよい・モニュメントだけ・枠は☆1個の時と同じ決まり):
  // 道化師も☆ダイスをまとめて置ける(上の「1個でしか使えない」をやめた)。☆は1個6として足すので、2個なら7〜12、3個なら13以上の
  // モニュメントだけが候補になる(excludeOverfundedMonumentsで、1個少なくても足りるモニュメントは出ない)。まとめ置きはもともと
  // 皇帝宮殿・元老院の建築だけ。枠は下の「if (dieIsWildcard)」の所で、☆1個の時(placeWildcardDie)と同じ決まりで1個ずつ決める。
  // SET_WILDCARD(THIS_DICE,THIS_TURN) (B001B, 2026-10-19): same solo-only rule as JOB003's ☆ above, but
  // per-die rather than per-player -- only the one flagged die must go solo via placeWildcardDie, so this
  // refuses the group ONLY when it actually contains that die, unlike the player-wide check above.
  if (dice.some((d) => d.isWildcardThisTurn)) return { success: false, reason: 'WILDCARD_GROUP_NOT_ALLOWED' };
  // Moved up from the commit section further down (2026-08-20) -- 開拓者's speculative grant below needs
  // this in scope earlier than the commit phase did.
  const actionContext = context;

  // CON006A (2026-08-15): same rule as placeDice's own (see isColorDieReuseBlocked's doc), but checked
  // ONCE for the whole group against pre-existing map.slots occupancy (i.e. only earlier, already-
  // committed placements -- confirmed with the user this rule should NOT block a single group action
  // from placing 2+ of this player's own COLOR dice together, e.g. combining values at 王宮/AREA009 to
  // reach a monument threshold: "スタッキングは許可"). A die in this group carrying GRANT_PLACE_ANYWHERE
  // or valueChangedThisTurn (ダイス変換, 2026-08-29 -- see placeDice's matching comment) still waives it
  // individually, same as placeDice. Also waived unconditionally for a wildcard-owning player (2026-08-19,
  // per user spec: 憤怒/CON005B's same-AREA block is specifically negated by 道化's ☆ -- "憤怒の効果を
  // 道化で打ち消す" -- other restrictions, e.g. another player's EX slot, are untouched).
  // TEST CHANGE (2026-08-16, see placeDice's matching comment -- revertible by restoring `d.kind ===
  // 'COLOR' &&` below): widened from COLOR-only to every die kind, so a wD in the group trips this too.
  if (!dieIsWildcard && isColorDieReuseBlocked(state, index, playerId) && playerHasOwnColorDieInMapSlots(state, map, playerId)) {
    if (dice.some((d) => !d.placeAnywhereThisTurn && !d.valueChangedThisTurn)) {
      return { success: false, reason: 'OWN_COLOR_DIE_ALREADY_IN_AREA' };
    }
  }

  // Dry-run pass: find one legal, not-yet-claimed-by-this-batch slot for each INDIVIDUAL die (2026-08-21,
  // per user request: "一度に２個置くときにダイスを重ねない ぞろ目でも　ぞろ目でなくても" -- same-valued
  // dice no longer share a slot together; every die in the group always gets its own, matching-value or
  // not). bypass is now purely per-die (that die's own placeAnywhereThisTurn) rather than requiring every
  // die of a shared value to carry it -- a die without it simply looks for a different, still-available
  // slot instead of failing the whole group the way sharing used to require. slotJoinedOccupied records,
  // per targetSlot, whether that slot already had an occupant before this action (i.e. bypass was
  // actually needed to join it -- and, since 2026-08-21, that join now EVICTS whoever was there rather
  // than stacking onto it, see evictSlotOccupants), so the commit pass below can set each die's
  // countsForTurnOrder correctly and know when to evict, without re-deriving this.
  const usedSlots = new Set();
  const slotForDie = new Map();
  const slotJoinedOccupied = new Map(); // targetSlot -> boolean
  // 押した枠に1個入れる (2026-12-29, per user バグ報告「EXANYANYとダイスを置きたい」→ 回答「押した枠に1個入れる」):
  // 「初めに選んだダイスを 押したスロットに」(同): preferredSlotIndex(画面で押した枠)が渡されたら、dieIdsの先頭
  // (=画面で最初に選んだダイス)をその枠に入れ、残りは今まで通り左の空いている枠から入れる。最初に選んだダイスが
  // その枠に置けない時は、今まで通り(押した枠は使わない)。
  // AI・ナビ(simulator/move-generator)は渡さないので、置き方は今までと同じ。
  const slotFitsDie = (die, i) => {
    const { value } = die;
    const bypass = dieIsWildcard || die.placeAnywhereThisTurn;
    const slotsForAllowedCheck = map.slots.map((occ, j) => (usedSlots.has(j) ? [{ virtual: true }] : occ));
    if (usedSlots.has(i)) return false;
    if (!bypass && !isAllowedSlotForValue(requirements, slotsForAllowedCheck, i, value, dieIsWildcard)) return false;
    if (bypass && !dieIsWildcard && requirements[i] !== 'EX' && !placeAnywhereAllowedSlots(requirements, slotsForAllowedCheck, value).includes(i)) return false;
    return slotAcceptsValue(map, mapId, playerId, requirements[i], map.slots[i], value, bypass, dieIsWildcard);
  };
  if (dieIsWildcard) {
    // ☆ダイスのまとめ置きの枠 (2026-12-31): ☆1個の時と同じ決まり -- 他人のEXは使わない、空いている枠に左詰め、空きが無ければ
    // 一番左の(このまとめ置きでまだ使っていない)枠のダイスを外してそこに置く。押した枠(preferredSlotIndex)は、空いていれば
    // 最初に選んだダイスをそこに入れる(placeWildcardDieと同じ)。
    const eligible = [];
    for (let i = 0; i < requirements.length; i++) {
      if (requirements[i] === 'EX' && map.feeOwnerId !== playerId) continue;
      eligible.push(i);
    }
    if (eligible.length < dice.length) return { success: false, reason: 'NO_LEGAL_SLOT_FOR_GROUP' };
    if (Number.isInteger(preferredSlotIndex) && eligible.includes(preferredSlotIndex) && map.slots[preferredSlotIndex].length === 0) {
      usedSlots.add(preferredSlotIndex);
      slotJoinedOccupied.set(preferredSlotIndex, false);
      slotForDie.set(dice[0].id, preferredSlotIndex);
    }
    for (const die of dice) {
      if (slotForDie.has(die.id)) continue;
      let slot = eligible.find((i) => !usedSlots.has(i) && map.slots[i].length === 0);
      if (slot === undefined) slot = eligible.find((i) => !usedSlots.has(i));
      usedSlots.add(slot);
      slotJoinedOccupied.set(slot, map.slots[slot].length > 0);
      slotForDie.set(die.id, slot);
    }
  } else {
    if (Number.isInteger(preferredSlotIndex) && preferredSlotIndex >= 0 && preferredSlotIndex < requirements.length) {
      const first = dice[0];
      if (slotFitsDie(first, preferredSlotIndex)) {
        usedSlots.add(preferredSlotIndex);
        slotJoinedOccupied.set(preferredSlotIndex, map.slots[preferredSlotIndex].length > 0);
        slotForDie.set(first.id, preferredSlotIndex);
      }
    }
    for (const die of dice) {
      if (slotForDie.has(die.id)) continue; // 押した枠に入れたダイス
      const { value } = die;
      // dieIsWildcard forces bypass unconditionally (2026-08-19) -- a ☆ die can always join an occupied
      // slot as part of a deliberate group placement, same as if it always carried GRANT_PLACE_ANYWHERE
      // (see slotAcceptsValue's own doc on why occupied-slot joining still goes through `bypass` even for
      // wildcard dice, rather than being a separate unconditional branch).
      const bypass = dieIsWildcard || die.placeAnywhereThisTurn;
      // isAllowedSlotForValue reads real occupancy (map.slots[i].length) to find "the leftmost still-
      // available slot" -- but during this dry run, a slot claimed by an *earlier* die in this same group
      // action (usedSlots) hasn't actually been pushed to map.slots yet, so it would still look "available"
      // and wrongly win that comparison. This virtual view marks usedSlots members occupied for that check
      // only, without touching the real (not-yet-committed) map.slots array itself.
      const slotsForAllowedCheck = map.slots.map((occ, i) => (usedSlots.has(i) ? [{ virtual: true }] : occ));
      let targetSlot = null;
      for (let i = 0; i < requirements.length; i++) {
        if (usedSlots.has(i)) continue;
        if (!bypass && !isAllowedSlotForValue(requirements, slotsForAllowedCheck, i, value, dieIsWildcard)) continue;
        // 「どこにでも置ける」ダイス(☆ではない)も置き場所は選べない(2026-11-14) -- placeAnywhereAllowedSlots.
        if (bypass && !dieIsWildcard && requirements[i] !== 'EX' && !placeAnywhereAllowedSlots(requirements, slotsForAllowedCheck, value).includes(i)) continue;
        if (!slotAcceptsValue(map, mapId, playerId, requirements[i], map.slots[i], value, bypass, dieIsWildcard)) continue;
        targetSlot = i;
        break;
      }
      if (targetSlot === null) return { success: false, reason: 'NO_LEGAL_SLOT_FOR_GROUP' };
      usedSlots.add(targetSlot);
      slotJoinedOccupied.set(targetSlot, map.slots[targetSlot].length > 0);
      slotForDie.set(die.id, targetSlot);
    }
  }
  const newValues = dice.map((d) => (dieIsWildcard ? 6 : d.value));

  // 異端者 (2026-10-11, per user follow-up: "元老院にダイスを２個置いても 2Kもらって 1Kエリアに置くだけ"
  // -- confirming the ability also applies to a group placement, firing exactly ONCE for the whole group
  // action, never scaled by how many dice it contains, same "once per placement action" convention
  // chargeUsageFeeIfOwed/grantLandlordBonusIfEarned already use here) -- see hereticBorrowedAreaRow's own
  // doc. resolvedAreaRow (not areaRow) must feed areaTrailingAdds just below so a qualifying group
  // placement's borrowed tier-B bonus (e.g. 元老院LV1's own trailing ADD(2K)) actually lands.
  // dice.some(COLOR) (per user follow-up: "色ダイス配置時に変更できますか") -- same .some() shape
  // pioneerEligible uses just below for 宣教師's own color-die-only check in this same function: the
  // group only needs at least one color die in it, not every die. && d.value >= 3 (2026-10-18, see
  // placeDice's own matching comment) -- same "at least one qualifying die" shape, now also requiring
  // that color die to show 3-6.
  // 2026-12-09: 色ダイスが1個でもあれば (hereticDieQualifies、placeDice参照)。2027-01-01: 3以上のダイスが1個でもあれば。
  const hereticRow = dice.some((d) => hereticDieQualifies(d)) ? hereticBorrowedAreaRow(state, index, context, map) : null;
  const resolvedAreaRow = hereticRow || areaRow;
  // 怠惰 (2026-11-02) -- see isLazyTrainingGroundBlocked's own doc.
  if (isLazyTrainingGroundBlocked(state, index, playerId, resolvedAreaRow.ID)) return { success: false, reason: 'LAZY_TRAINING_GROUND' };
  if (whiteDieFeeUnpayable(state, index, map, playerId, hereticRow, dice.map((d) => d.id))) return { success: false, reason: 'NO_WHITE_DIE_FOR_FEE' };

  // AREA009C/B's own ACTION grants a trailing bonus after BUILD() (e.g. "BUILD();ADD(2K,BZ)" at LV2) --
  // same shape resolveProgramOrBuild/wouldAreaActionHaveEffect already special-case for the single-die
  // path (2026-08-07, per user feedback on 元老院LV2: "BZをもらえるので本来建築できるものが表示されません
  // まずBZと2Kを得るその後建築候補が表示される"). placeDiceGroup never ran areaRow.ACTION at all until now
  // (2026-08-12, same bug reported again but for a multi-die group placement reaching a monument threshold
  // >6 -- unreachable by a single die, so only this path could have shown it): the LV2 BZ bonus never
  // landed before affordability was judged, silently hiding an otherwise-affordable monument. Mirrors the
  // single-die split exactly -- applied to a throwaway clone for the predicted-affordability gate below
  // (never mutates real state on a placement that might still be refused), then for real, once, right
  // before the final post-commit candidate list further down.
  const areaTrailingAdds = buildTrailingAdds(lowerProgram(parse(resolvedAreaRow.ACTION)), 0);

  // Predict the resulting buildValue *before* touching anything -- lets this whole group placement be
  // refused outright if it couldn't possibly reach any monument (2026-08-0X, per user feedback: "建築す
  // るのはマストなので建築候補が無い場合置けません", same principle placeDice's own
  // wouldAreaActionHaveEffect applies to a single die). Affordability-checked too (corrected 2026-08-04,
  // same policy change as wouldAreaActionHaveEffect's BUILD branch -- see isCandidateAffordable's own
  // doc). Overfunded-monument-excluded too (2026-08-06, per user feedback -- see
  // excludeOverfundedMonuments' own doc): if the only "affordable" candidates are ones this group's dice
  // overpay for, the whole placement is refused just like having none at all -- a smaller selection would
  // need to be tried instead. No pre-existing occupancy added in (2026-08-20, per user request: "重ねた
  // かどうかではなく1ターンに2個置いたかで合計するようにしてください") -- this group's own dice, placed
  // together in this one action, are the whole of its buildValue.
  const predictedBuildValue = newValues.reduce((sum, v) => sum + v, 0);

  // 開拓者 (2026-08-20): granted speculatively here, before this function's own build-affordability gate
  // just below -- unlike 地主 (deliberately kept post-commit further down, see its own comment there),
  // 開拓者's grant genuinely needs to land early: placeDiceGroup has no separate wouldAreaActionHaveEffect
  // call the way placeDice/placeWildcardDie do, so groupBuildWouldBeAffordable (below) IS the only gate a
  // group placement goes through, and a grant landing after it could never actually help. Every qualifying
  // die in the group grants its own resource separately (confirmed with the user: a 4 and a 5 placed
  // together grant both 1C and 1Z). Color-die-only again (2026-08-27, see grantPioneerBonusIfEarned's own
  // doc) -- a wD in the group contributes nothing.
  // 2026-12-14, per user のエクセル「まだダイスが１個も置かれていないエリアにダイスを配置したとき」: 白ダイスでも発動(色ダイスだけの決まりを外した)。
  const pioneerEligible = hasPioneerAbility(state, index, playerId) && mapWasEmptyOfDice && dice.length > 0;
  const architectBz = architectEarnsBz(state, playerId, dice, map.currentAreaId);
  const architectEligible = architectBz > 0;
  const preJobBonusSnapshot = (pioneerEligible || architectEligible) ? cloneState(state) : null;
  if (architectEligible) grantArchitectBz(state, playerId, architectBz);
  if (pioneerEligible) {
    const dieValues = dice.filter((d) => d.kind === 'COLOR').map((d) => d.value);
    grantPioneerBonusIfEarned(state, index, actionContext, mapWasEmptyOfDice, dieValues,
      (candidateState) => groupBuildWouldBeAffordable(candidateState, index, actionContext, playerId, areaTrailingAdds, predictedBuildValue, newValues, monumentDiceDiscountFor(state, playerId)));
  }

  const affordability = groupBuildWouldBeAffordable(state, index, actionContext, playerId, areaTrailingAdds, predictedBuildValue, newValues, monumentDiceDiscountFor(state, playerId));
  if (!affordability.ok) {
    if (preJobBonusSnapshot) {
      Object.keys(state).forEach((k) => delete state[k]);
      Object.assign(state, preJobBonusSnapshot);
    }
    return { success: false, reason: 'NO_BUILDABLE_CARD' };
  }
  // 2026-09-06, per user request: this used to also refuse the whole group placement outright when the
  // resulting fee (AREA009 can carry a tier too, not just the single-die path) was judged entirely
  // unpayable via canAffordFee -- removed, same reasoning as placeDice's own matching removal above:
  // executor.canEndTurn's USAGE_FEE VP-escape (2026-08-27) already resolves an unpayable fee gracefully
  // at TURNEND (paid via -1VP per missing K once the player holds no convertible A/B/C/Z left), so
  // refusing it here was stricter than the game needs. chargeUsageFeeIfOwed below still sets pendingFee
  // as normal; AI is unaffected since move-generator.js's own separate canAffordFee filters (untouched)
  // still keep it from ever choosing this.

  // Everything fits and can lead somewhere -- commit for real.
  if (architectEligible) notifyArchitectBz(state, playerId, architectBz);
  for (const die of dice) {
    const slotIndex = slotForDie.get(die.id);
    state.placementSeq += 1;
    die.placedMapId = mapId;
    // 2026-08-21, per user request: joining an already-occupied slot (tracked via slotJoinedOccupied
    // above) now evicts whoever was there instead of stacking onto it -- see evictSlotOccupants' own doc.
    if (slotJoinedOccupied.get(slotIndex)) evictSlotOccupants(map, map.slots[slotIndex]);
    map.slots[slotIndex].push({
      playerId,
      dieId: die.id,
      value: die.value,
      isWildcard: dieIsWildcard,
      seq: state.placementSeq,
      // 2026-08-29, per user spec: "スタプレ順に影響するのは色ダイスのみ wDはいかなる場合も影響しない".
      countsForTurnOrder: !slotJoinedOccupied.get(slotIndex) && die.kind !== 'WHITE',
    });
    executor.emitAndResolve(state, index, actionContext, 'PLACE', mapId);
  }
  chargeUsageFeeIfOwed(state, index, map, playerId, hereticRow);
  // 異端者 (2026-10-11, see hereticBorrowedAreaRow/chargeHereticFee's own docs): never both this and the
  // normal usage fee just above -- same mutual-exclusion reasoning as placeDice's own matching call.
  // Charged once for the whole group action, not per die (see hereticRow's own doc just above).
  if (hereticRow) {
    if (map.feeOwnerId === null) chargeHereticFee(state, actionContext, mapId, hereticRow); // 支配者のいない時だけ(払って捨てる)
    executor.notifyActivation(state, playerId, player.jobCardId, player.jobCardId, 'PASSIVE');
  }
  // 開拓者's own bonus already landed earlier (see preJobBonusSnapshot above) -- not called again here;
  // it needed to be pre-commit (unlike 地主 just below) specifically because it must feed this function's
  // own build-affordability gate, which 地主's bonus never needs to.
  // 地主 deliberately stays post-commit and un-snapshotted here (2026-08-18) -- placeDiceGroup only ever
  // succeeds for a monument/BUILD-category placement (confirmed empirically: getBuildCandidates(
  // ['M'],...) gates it), and the only 2 maps that support a group placement at all are the castle
  // (MAP008/AREA008, which has no LVUP tier at all -- isLandlordEligibleArea always excludes it) and
  // 元老院 (MAP009/AREA009, excluded by name outright) -- so 地主's bonus never actually fires via this
  // path today, and the extra pre-grant/rollback complexity placeDice needed isn't worth adding here for
  // a currently-unreachable case. Revisit if a future group-placement target is ever added elsewhere.
  grantLandlordBonusIfEarned(state, index, actionContext, mapId, ownColorDiceAlreadyThere);
  // Real grant now (see areaTrailingAdds' own doc above) -- must land before the final candidates list
  // below is computed, same ordering resolveProgramOrBuild uses for the single-die path.
  if (areaTrailingAdds) {
    for (const cmd of areaTrailingAdds) executor.runCommand(state, index, context, cmd);
  }

  // buildValue is just this group's own dice (2026-08-20, per user request: "重ねたかどうかではなく1ター
  // ンに2個置いたかで合計するようにしてください") -- a slot this group joined via GRANT_PLACE_ANYWHERE
  // bypass (see slotAcceptsValue) may already have held a die from an earlier, unrelated placement, but
  // that pre-existing occupant no longer contributes at all. Equal to predictedBuildValue above (no PLACE
  // event reaction in the current data ever adds a die to one of these same slots mid-loop), reused
  // directly rather than recomputed.
  const buildValue = predictedBuildValue;

  const candidates = excludeOverfundedMonuments(index, getBuildCandidates(state, index, playerId, ['M'], buildValue), newValues, monumentDiceDiscountFor(state, playerId));
  if (candidates.length === 0) {
    if (wrathPenalty) applyWrathPenalty(state, context.playerId);
    return { success: true, actionResult: { success: false, reason: 'NO_BUILDABLE_CARD', categories: ['M'], buildValue } };
  }
  if (wrathPenalty) applyWrathPenalty(state, context.playerId);
  return { success: true, actionResult: { success: true, pendingBuild: { categories: ['M'], buildValue, candidates, remainingCommands: [] } } };
}

/** Non-mutating preview of placeDiceGroup (2026-08-0X, same purpose as previewPlaceDice above): runs
 * the real placeDiceGroup against a throwaway clone and, if it would succeed, reports exactly which
 * slot indices the dice would land on (read back off the clone by dieId membership, not re-derived) --
 * the caller doesn't get to pick a slot for a group placement (board.placeDiceGroup auto-assigns), so
 * the UI needs this to know which slots to light up. Never touches the real state. */
function previewPlaceDiceGroup(state, index, context, dieIds, mapId, preferredSlotIndex = null) {
  const clone = cloneState(state);
  const result = placeDiceGroup(clone, index, context, dieIds, mapId, preferredSlotIndex);
  if (!result.success) return { ok: false, touchedSlots: [] };
  if (result.actionResult && result.actionResult.success === false) return { ok: false, touchedSlots: [] };
  const dieIdSet = new Set(dieIds);
  const touchedSlots = [];
  clone.maps[mapId].slots.forEach((occupants, i) => {
    if (occupants.some((o) => dieIdSet.has(o.dieId))) touchedSlots.push(i);
  });
  // firstDieSlot (2026-12-29): 最初に選んだダイス(dieIds[0])が入った枠 -- 画面で「押した枠に最初のダイスが入るか」を光らせるのに使う。
  const firstDieSlot = clone.maps[mapId].slots.findIndex((occupants) => occupants.some((o) => o.dieId === dieIds[0]));
  return { ok: true, touchedSlots, firstDieSlot };
}

/**
 * Auto-placement entrypoint for a single ☆ wildcard die (JOB003/hasWildcardDice, 2026-08-19) -- unlike
 * placeDice, the caller never supplies a slotIndex: the engine picks it, per the user's own spec:
 * "☆ダイスはSLOTが空いている限り左詰めで置く(左 SLOT1 2 3 4 5 6 右)。EX以外のSLOTがすべて埋まって
 * いたら一番左のSLOTの下に重ねる。" Scans requirements left to right, skipping any EX slot that isn't
 * this player's own (confirmed with the user: another player's EX is never a target, this player's own
 * EX is fine -- same ownership gate slotAcceptsValue already enforces). The first empty eligible slot
 * wins outright; if every eligible slot is already occupied, this instead forces its way onto the
 * leftmost eligible slot (2026-08-19, confirmed with the user this fallback applies to every AREA, not
 * just 王宮/元老院 -- "全AREA共通" -- even though it only ever has a buildValue consequence at those two,
 * since no other AREA's ACTION ever contains BUILD). That original 2026-08-19 spec described this as
 * "重ねる" (stacking); as of 2026-08-21, per user request, it instead EVICTS whatever was already there
 * (see evictSlotOccupants' own doc) -- the evicted die is unaffected otherwise (still returns/discards
 * normally at round end, still keeps its own turn-order standing via map.discardedTurnOrderEntries).
 *
 * The forced-fallback occupant is still flagged excludedFromBuildValue (used for countsForTurnOrder and
 * to trigger evictSlotOccupants), but as of 2026-08-23, per user report, this no longer zeroes its own
 * buildValue -- it counts its normal category value (1 for A/B/C, 6 for monument) exactly like a landing
 * on an empty slot would, matching how a normal die placed via GRANT_PLACE_ANYWHERE onto an occupied slot
 * (placeDice's own bypass branch) always contributes its own real die.value there too, never 0. Zeroing it
 * was originally meant to prevent the same "1 die's worth of investment reaching a DICE>=7 monument via
 * stacking" abuse the 2026-08-18 isChangedDieSelfStackBlocked restriction (removed 2026-10-12, see
 * placeDice's own doc) targeted, but
 * that abuse is fully closed already by the 2026-08-20 "a solo placement is only ever this one die THIS
 * turn, so it can never combine with whatever else is sitting in the slot" rule below -- so the extra
 * zeroing was leftover redundancy that only had the effect of making a forced-fallback ☆ placement (a
 * common, unavoidable outcome once 元老院/王宮 fill up) never able to trigger BUILD() at all, which is not
 * what forcing the placement was ever meant to additionally punish.
 *
 * ☆ dice ignore VALUE_MISMATCH/SLOT_NOT_PREFERRED/DUPLICATE_VALUE_IN_AREA entirely, and are exempt from
 * BLOCK_COLOR_DIE_REUSE (憤怒/CON005B's same-AREA restriction, confirmed with the user: "憤怒の効果を
 * 道化で打ち消す") -- none of placeDice's matching checks are reproduced here on purpose; this is a
 * wholly separate entrypoint, not a variant of placeDice.
 */
function placeWildcardDie(state, index, context, dieId, mapId, preferredSlotIndex) {
  const player = state.players.find((p) => p.id === context.playerId);
  const die = player.dice.find((d) => d.id === dieId && d.placedMapId === null && !d.passed);
  if (!die) return { success: false, reason: 'DIE_NOT_AVAILABLE' };

  const map = state.maps[mapId];
  if (!map) throw new executor.ExecutionError(`Unknown map: ${mapId}`);
  const wrathPenalty = isWrathPenaltyPlacement(state, map, context.playerId); // 憤怒 (2026-11-02), read before map.slots changes
  // 開拓者 (2026-08-17): must be read before anything below touches map.slots -- see
  // isMapEmptyOfDice/grantPioneerBonusIfEarned's own doc.
  const mapWasEmptyOfDice = isMapEmptyOfDice(map);
  // 地主 (2026-08-17): same "read before mutation" requirement -- see grantLandlordBonusIfEarned's own doc.
  const ownColorDiceAlreadyThere = landlordOwnAreaBonusVp(map, context.playerId);
  const areaRow = getAreaRow(index, map.currentAreaId);
  const requirements = getSlotRequirements(areaRow);
  // 異端者 (2026-12-02, per user「☆ダイスOK」): ☆ダイスでも、支配者のいないエリアならLV1の効果 (placeDiceのhereticRow参照)。
  // 2026-12-09: 色ダイスの☆だけ (hereticDieQualifies)。2027-01-01: ☆ならいつも(色でも白でも)。
  const hereticRow = hereticDieQualifies(die, true) ? hereticBorrowedAreaRow(state, index, context, map) : null;
  const resolvedAreaRow = hereticRow || areaRow;
  if (whiteDieFeeUnpayable(state, index, map, context.playerId, hereticRow, [die.id])) return { success: false, reason: 'NO_WHITE_DIE_FOR_FEE' };

  const eligibleIndexes = [];
  for (let i = 0; i < requirements.length; i++) {
    if (requirements[i] === 'EX' && map.feeOwnerId !== context.playerId) continue; // 他人のEXには置けない
    eligibleIndexes.push(i);
  }
  if (eligibleIndexes.length === 0) return { success: false, reason: 'NO_LEGAL_SLOT' };

  // preferredSlotIndex (2026-08-28, per user request: "自分のEXとANYと両方置けるときANYにしか置けません
  // その時だけはどちらか選べるように") -- lets a caller (main.js's own EX/ANY choice prompt, or
  // move-generator.js offering both as separate Moves) override which genuinely-empty eligible slot gets
  // used, instead of always the leftmost one. Falls through to the original auto-pick behavior whenever
  // omitted, or when the requested slot turns out not to actually be a real empty eligible option (stale
  // caller state) -- see wildcardExAnyChoice's own doc for when this is ever worth offering at all.
  let slotIndex;
  let excludedFromBuildValue = false;
  if (preferredSlotIndex !== undefined && preferredSlotIndex !== null
    && eligibleIndexes.includes(preferredSlotIndex) && map.slots[preferredSlotIndex].length === 0) {
    slotIndex = preferredSlotIndex;
  } else {
    slotIndex = eligibleIndexes.find((i) => map.slots[i].length === 0);
    if (slotIndex === undefined) {
      slotIndex = eligibleIndexes[0]; // leftmost eligible slot -- forced fallback (evicts whoever's there)
      excludedFromBuildValue = true;
    }
  }
  const targetOccupants = map.slots[slotIndex];

  // This solo ☆ placement's own buildValue -- category-dependent (1 for A/B/C, 6 for monument), the same
  // whether or not this landed via the forced-fallback eviction path (2026-08-23, see this function's own
  // doc on excludedFromBuildValue -- no longer zeroed on eviction). No addition from targetOccupants
  // (2026-08-20, per user request: "重ねたかどうかではなく1ターンに2個置いたかで合計するようにしてくだ
  // さい") -- a solo placement, by definition, is only ever this one die THIS turn, so it can never
  // combine with whatever else is sitting in the slot.
  const abcBuildValue = 1;
  const monumentBuildValue = 6;

  const actionContext = context;
  // 訓練場LV1/LV2 (2026-08-25) -- see TRAINING_GROUND_COLOR_DIE_CAP's own doc and placeDice's matching
  // comment; a ☆ die can land on 訓練場 same as any other AREA ("全AREA共通"), so this needs the same
  // handling here.
  actionContext.trainingGroundColorDieCapOnce = TRAINING_GROUND_COLOR_DIE_CAP[resolvedAreaRow.ID];

  // 地主/開拓者 (2026-08-18/2026-08-20, see placeDice's matching comment/grantLandlordBonusIfEarned/
  // grantPioneerBonusIfEarned's own docs): granted speculatively before the NO_EFFECT prediction/usage-
  // fee check, rolled back below if the placement turns out illegal for some unrelated reason. Never
  // both eligible at once (a player holds only one JOB), so one shared snapshot variable covers either.
  const landlordEligible = hasLandlordAbility(state, index, context.playerId) && isLandlordEligibleArea(map.currentAreaId);
  // pioneerEligible in practice is always false here (a player can't hold both JOB003's ☆ ability and
  // JOB009 at once), kept only for symmetry with placeDice -- see that function's own comment/
  // grantPioneerBonusIfEarned's own doc for the color-die-only restriction (2026-08-27).
  // 2026-12-14, per user のエクセル「まだダイスが１個も置かれていないエリアにダイスを配置したとき」: 白ダイスでも発動(色ダイスだけの決まりを外した)。
  const pioneerEligible = hasPioneerAbility(state, index, context.playerId) && mapWasEmptyOfDice;
  const preJobBonusSnapshot = (landlordEligible || pioneerEligible) ? cloneState(state) : null;
  if (landlordEligible) grantLandlordBonusIfEarned(state, index, actionContext, mapId, ownColorDiceAlreadyThere);
  if (pioneerEligible) {
    grantPioneerBonusIfEarned(state, index, actionContext, mapWasEmptyOfDice, [die.value],
      (candidateState) => wouldAreaActionHaveEffect(candidateState, index, actionContext, resolvedAreaRow, abcBuildValue, monumentBuildValue));
  }

  const prediction = wouldAreaActionHaveEffect(state, index, actionContext, resolvedAreaRow, abcBuildValue, monumentBuildValue);
  if (!prediction.ok) {
    if (preJobBonusSnapshot) {
      Object.keys(state).forEach((k) => delete state[k]);
      Object.assign(state, preJobBonusSnapshot);
    }
    return { success: false, reason: prediction.reason };
  }

  state.placementSeq += 1;
  die.placedMapId = mapId;
  // excludedFromBuildValue is exactly "this forced its way onto an already-occupied slot" (see its own
  // earlier assignment) -- 2026-08-21, per user request: that eviction now discards whatever was there
  // instead of stacking onto it, same as placeDice's own GRANT_PLACE_ANYWHERE join -- see
  // evictSlotOccupants' own doc.
  if (excludedFromBuildValue) evictSlotOccupants(map, targetOccupants);
  targetOccupants.push({
    playerId: context.playerId,
    dieId,
    value: die.value,
    isWildcard: true,
    excludedFromBuildValue,
    seq: state.placementSeq,
    // Same convention as placeDice's own countsForTurnOrder -- false only when this placement had to
    // force its way onto an already-occupied slot rather than a genuinely free empty one, which for a ☆
    // die is exactly the excludedFromBuildValue case. Also false whenever the underlying die is WHITE
    // (2026-08-29, per user spec: "スタプレ順に影響するのは色ダイスのみ wDはいかなる場合も影響しない") --
    // a ☆-wildcarded WHITE die is still a WHITE die underneath.
    countsForTurnOrder: !excludedFromBuildValue && die.kind !== 'WHITE',
  });
  chargeUsageFeeIfOwed(state, index, map, context.playerId, hereticRow);
  if (hereticRow && map.feeOwnerId === null) chargeHereticFee(state, actionContext, mapId, hereticRow); // 異端者 (placeDiceと同じ)

  executor.emitAndResolve(state, index, actionContext, 'PLACE', mapId);
  // 人生の記録: ☆ダイス(道化師)で孤児院に置いた時の施しも (2026-12-05, 人生のVPと最終点を合わせる -- placeDiceだけ記録していた)。
  const vpBeforeWildcardAction = /^AREA010/.test(resolvedAreaRow.ID) ? (player.resources.VP || 0) : null;
  const actionResult = resolveAreaAction(state, index, actionContext, resolvedAreaRow, abcBuildValue, monumentBuildValue);
  if (vpBeforeWildcardAction !== null && actionResult.success) {
    const vpGained = (player.resources.VP || 0) - vpBeforeWildcardAction;
    if (vpGained > 0 && Array.isArray(player.lifeStoryLog)) player.lifeStoryLog.push({ round: state.round, type: 'DONATE', faceId: mapId, vp: vpGained });
  }

  // 2026-09-06, per user request -- same removal as placeDice's own matching rollback above: an
  // otherwise-unpayable fee no longer refuses the placement itself, since executor.canEndTurn's USAGE_FEE
  // VP-escape (2026-08-27) already resolves it gracefully at TURNEND. AI unaffected (move-generator.js's
  // own separate canAffordFee filters, untouched, still keep it from choosing this).

  if (wrathPenalty) applyWrathPenalty(state, context.playerId);
  return { success: true, actionResult };
}

/** Non-mutating preview of placeWildcardDie (same purpose as previewPlaceDice/previewPlaceDiceGroup
 * above): runs the real placeWildcardDie against a throwaway clone and, if it would succeed, reports
 * which slot index it landed on (the caller doesn't get to pick one unless preferredSlotIndex is given --
 * see placeWildcardDie's own doc -- so the UI needs this to know which slot to light up). Never touches
 * the real state. */
function previewPlaceWildcardDie(state, index, context, dieId, mapId, preferredSlotIndex) {
  const clone = cloneState(state);
  const result = placeWildcardDie(clone, index, context, dieId, mapId, preferredSlotIndex);
  if (!result.success) return { ok: false, slotIndex: null };
  if (result.actionResult && result.actionResult.success === false) return { ok: false, slotIndex: null };
  const slotIndex = clone.maps[mapId].slots.findIndex((occupants) => occupants.some((o) => o.dieId === dieId));
  return { ok: true, slotIndex };
}

/** Whether placing context.playerId's ☆ die at mapId right now is a genuine EX-vs-ANY choice (2026-08-28,
 * per user request: "道化の☆ダイス 自分のEXとANYと両方置けるときANYにしか置けません その時だけはどちら
 * か選べるようにお願い") -- placeWildcardDie's own auto-pick always takes whichever empty eligible slot
 * comes first in the AREA's own SLOT1-6 order, so when the player's own empty EX slot and an empty
 * non-EX slot (a plain numbered SLOT or ANY -- ☆ ignores the distinction, see placeWildcardDie's own doc)
 * are BOTH available, one silently wins over the other with no way to pick. Multiple empty slots of the
 * SAME kind are never ambiguous this way (interchangeable for a solo ☆ placement, see placeWildcardDie's
 * own doc on buildValue), so this only ever returns non-null on a genuine EX-vs-non-EX split. Used by
 * both main.js (whether to pause for a picker before placing) and move-generator.js's
 * #wildcardPlaceDieMoves (offering both as separate Moves for the AI to score).
 * @returns {{exSlotIndex: number, otherSlotIndex: number}|null} */
function wildcardExAnyChoice(state, index, context, mapId) {
  const map = state.maps[mapId];
  const areaRow = getAreaRow(index, map.currentAreaId);
  const requirements = getSlotRequirements(areaRow);
  let exSlotIndex = null;
  let otherSlotIndex = null;
  for (let i = 0; i < requirements.length; i++) {
    if (map.slots[i].length > 0) continue;
    if (requirements[i] === 'EX') {
      if (exSlotIndex === null && map.feeOwnerId === context.playerId) exSlotIndex = i;
    } else if (otherSlotIndex === null) {
      otherSlotIndex = i;
    }
  }
  return exSlotIndex !== null && otherSlotIndex !== null ? { exSlotIndex, otherSlotIndex } : null;
}

/**
 * Declines to place dieId at all this round (2026-08-03, per user feedback: "色ダイスを置けない時、
 * または起きたくない時ラウンドをパスする手段がありません") -- without this, a die with no legal slot
 * anywhere (or one the player simply doesn't want to use) would force turn-flow.getNextTurn to keep
 * cycling back to the same player forever, since nothing else ever sets its placedMapId. Sets `passed`
 * instead of placedMapId -- turn-flow.isRoundOver/getNextTurn treat a passed die as resolved the same
 * way a placed one is, but endRound's "unused color die -> 3K" rule still applies to it (placedMapId
 * stays null), and it can't be placed after passing (see placeDice's own die lookup). Untapped again
 * (passed:false) at the next endRound, same lifetime as placedMapId.
 */
function passDie(state, index, context, dieId) {
  const player = state.players.find((p) => p.id === context.playerId);
  const die = player.dice.find((d) => d.id === dieId && d.placedMapId === null && !d.passed);
  if (!die) return { success: false, reason: 'DIE_NOT_AVAILABLE' };
  die.passed = true;
  return { success: true };
}

/**
 * Runs dslText normally, UNLESS it contains a BUILD(...) statement (AREA008/009's
 * "BUILD()"/"BUILD();ADD(...)", a QST reward's "BUILD((A,B,C),1);ADD(2BZ)", a card's own bare TAP field
 * like B005A's "BUILD((A,B,C,M),1)", or JOB010's "PAY(2K);BUILD(U)") -- that can't complete
 * synchronously, so instead of throwing executor.NotImplementedError this returns the build candidates
 * for the caller to choose from via completeAreaBuild(). Any commands *before* the BUILD (e.g. JOB010's
 * leading PAY) are run immediately, right here -- real data never has more than a flat PAY/ADD there,
 * nothing that itself needs a player choice, so running them synchronously is safe; if one of them fails
 * (e.g. PAY's affordability check) that failure is returned immediately and the BUILD is never reached.
 * Commands *after* the BUILD in the same field are deferred until the build is completed (see
 * remainingCommands) -- EXCEPT a trailing run of pure ADD statements (see buildTrailingAdds), which is
 * run right here too, *before* candidates are even computed (2026-08-07: see buildTrailingAdds' own doc
 * for why -- a grant like AREA009C's "ADD(2K,BZ)" needs to already be in the player's resources by the
 * time the build-choice modal filters candidates by affordability, not applied only after a candidate is
 * already committed). remainingCommands is empty in that case since there's nothing left to defer.
 * dieValueForBuild is only used when the BUILD command itself omits an explicit buildValue -- an
 * AREA-triggered BUILD falls back to the placed die's value; a QST/TAP-triggered one has no die to fall
 * back on, so its caller passes Infinity ("unconditional", confirmed 2026-07-30 for QST -- no current
 * data omits buildValue outside AREA anyway). monumentBuildValueForBuild mirrors
 * wouldAreaActionHaveEffect's own monumentBuildValue -- defaults to dieValueForBuild, only ever distinct
 * when placeWildcardDie is the caller (see that function's own doc).
 */
function resolveProgramOrBuild(state, index, context, dslText, dieValueForBuild, monumentBuildValueForBuild = dieValueForBuild, buildValueOverride = null) {
  const commands = lowerProgram(parse(dslText));
  const buildIndex = commands.findIndex((c) => c.type === 'BUILD');
  if (buildIndex !== -1) {
    const buildCmd = commands[buildIndex];
    // buildValueOverride (2026-08-25, per user request: "カードのダイス目も変えられるようにしたい") takes
    // priority over the DSL's own literal buildValue -- set by a SET_DIE_VALUE/CHANGE_DIE_VALUE/
    // MONUMENT_CHANGE_DIE_VALUE targeting THIS card instead of a real die (see executor.
    // requireOwnBuildValueCard's own doc). Only ever passed by useBareTapAbility, for a card whose own
    // TAP carries a literal buildValue in the first place (AREA/QST resolution paths never pass this).
    const buildValue = buildValueOverride !== null ? buildValueOverride
      : buildCmd.buildValue !== null ? buildCmd.buildValue : dieValueForBuild;
    const monumentBuildValue = buildValueOverride !== null ? buildValueOverride
      : buildCmd.buildValue !== null ? buildCmd.buildValue : monumentBuildValueForBuild;
    // Candidate existence is checked *before* running any leading command (e.g. JOB010's PAY(2K)) --
    // 'U'/BUILD_NEW eligibility never depends on resources (it's about which cards/shop slots exist),
    // so this ordering can't hide a candidate a later payment would have unlocked, and it avoids
    // charging a flat leading cost for an ability that was never going to have anything to spend it on
    // (2026-08-17 fix: a naive "pay first, then check" order would silently take JOB010's 2K even when
    // the player has no upgradeable card at all).
    const candidates = getBuildCandidates(state, index, context.playerId, buildCmd.categories, buildValue, monumentBuildValue);
    if (candidates.length === 0) {
      return { success: false, reason: 'NO_BUILDABLE_CARD', categories: buildCmd.categories, buildValue };
    }
    for (const cmd of commands.slice(0, buildIndex)) {
      const result = executor.runCommand(state, index, context, cmd);
      if (!result.success) return result;
    }
    const trailingAdds = buildTrailingAdds(commands, buildIndex);
    let remainingCommands = commands.slice(buildIndex + 1);
    if (trailingAdds) {
      for (const cmd of trailingAdds) executor.runCommand(state, index, context, cmd);
      remainingCommands = [];
    }
    return { success: true, pendingBuild: { categories: buildCmd.categories, buildValue, candidates, remainingCommands } };
  }
  return executor.runProgram(state, index, context, dslText);
}

/** Resolves an AREA's ACTION field -- see resolveProgramOrBuild. */
function resolveAreaAction(state, index, context, areaRow, dieValue, monumentBuildValue = dieValue) {
  context = { ...context, areaBzPayment: areaAcceptsBz(areaRow), anyShortfallVp: areaAllowsAnyShortfallVp(areaRow) };
  // 人生の記録: 訓練場で色ダイスが増えた時(1回ごとに1行「訓練場で鍛錬を積み」、2026-12-06, per user「人生で訓練場に行った時の
  // ぶんしょうがほしい」→ 案「A」「1」)。
  const isTraining = /^AREA007/.test(areaRow.ID);
  const player = isTraining ? state.players.find((p) => p.id === context.playerId) : null;
  const colorBefore = player ? player.dice.filter((d) => d.kind === 'COLOR').length : 0;
  const result = resolveProgramOrBuild(state, index, context, areaRow.ACTION, dieValue, monumentBuildValue);
  if (player && result && result.success && Array.isArray(player.lifeStoryLog)
    && player.dice.filter((d) => d.kind === 'COLOR').length > colorBefore) {
    player.lifeStoryLog.push({ round: state.round, type: 'TRAIN', faceId: areaRow.ID });
  }
  return result;
}

/** Completes a pendingBuild from resolveAreaAction()/resolveProgramOrBuild(): commits the chosen
 * candidate, then runs any commands that followed BUILD() in that field. */
function completeAreaBuild(state, index, context, candidate, remainingCommands) {
  const buildResult = resolveBuild(state, index, context, candidate);
  if (!buildResult.success) return buildResult;
  for (const cmd of remainingCommands || []) {
    executor.runCommand(state, index, context, cmd);
  }
  return { success: true, buildResult };
}

/**
 * A card's own *direct* (non-ON-wrapped) TAP ability -- e.g. B001A's
 * "SET_DIE_VALUE(SELF2|3);GRANT_PLACE_ANYWHERE(THIS_DICE,THIS_TURN)", a C-tier CHANGE/ADD, or
 * B005-007's bare BUILD(...)/BUILD(U). Unlike executor.resolveTapReaction (an event-triggered
 * reaction offered to the player after a GET/PLACE/BUILD event fires), this is initiated directly by
 * the player at any point during their own turn -- same timing as a free action, and like a free
 * action it's the caller's job to only offer it then. context must already carry any
 * chosenDieId/chosenValue/chosenDelta a SET_DIE_VALUE/SET_DICE_ANY/CHANGE_DIE_VALUE statement in the
 * TAP field needs (see executor.runSetDieValue et al) -- the caller collects that from the player
 * *before* calling this, since the whole field runs as one atomic program.
 *
 * Self-untapping TAP fields (2026-08-18, 道化/JOB003, per user request: "TAPではなく何回でも使える能力に
 * したい", no per-use cost -- confirmed with the user) -- a bare UNTAP() anywhere in the TAP field means
 * this ability never actually ends up tapped from using it, so it stays usable indefinitely, reusing the
 * existing tap/untap machinery (and its ALREADY_TAPPED re-entrancy gate, still fully in effect) rather
 * than inventing a new "doesn't tap" DSL concept. Classified by DSL *shape*, not by re-reading
 * inst.tapped afterward -- that field is false both before and after a self-untapping run (nothing else
 * sets it true mid-program to tell the two cases apart), same "inspect the TAP text's own shape" pattern
 * main.js's bareTapKind already uses for a different classification.
 * @returns {{success:true}|{success:true,pendingBuild:{physicalId,...}}|{success:false,reason:string}}
 */
function useBareTapAbility(state, index, context, physicalId) {
  const inst = state.cards[physicalId];
  if (inst.tapped) return { success: false, reason: 'ALREADY_TAPPED' };
  // No longer blocked while a usage fee is owed (2026-08-10, per user request: "使用料の支払いが
  // ターン終了時にある時でもTAPアクションが使えるようにしたい" -- reverses the 2026-08-05 PENDING_FEE
  // gate this used to have here). That gate existed to stop a TAP ability from spending away the very
  // resources (or the A/B/C/Z a free action would've converted into K) needed to pay the fee at TURNEND,
  // which could permanently deadlock the AI. Since then, evaluator.js's LOCKOUT_PENALTY was generalized
  // to cover ANY executor.canEndTurn violation, not just RESOURCE_TOTAL_LIMIT -- a state left unable to
  // afford its pendingFee already scores -1000 there, so the AI now avoids digging that hole on its own
  // instead of being flatly forbidden from ever tapping in this window (matching the user's own spec:
  // "AIは使用料があるときはそれを把握しターン終了時に使用料分Kをあまらせるようにしたい"). A human player
  // remains free to overspend here same as anywhere else -- executor.canEndTurn still blocks TURNEND
  // itself until the fee is actually payable.
  const row = getCardRow(index, inst.currentFaceId);
  const tapContext = { ...context, sourcePhysicalId: physicalId };
  const tapPlayer = state.players.find((p) => p.id === context.playerId);
  const vpBeforeTap = tapPlayer ? (tapPlayer.resources.VP || 0) : 0;
  const result = resolveProgramOrBuild(state, index, tapContext, row.TAP, Infinity, Infinity, inst.buildValueOverride);
  // 人生の記録: タップで得たVP(皇女など)を、ラウンドごとにまとめて「皇女の願いをかなえ（3VP）」と出す (2026-12-05, per user「A」)。
  if (result.success && !result.pendingBuild && tapPlayer && Array.isArray(tapPlayer.lifeStoryLog)) {
    const gained = (tapPlayer.resources.VP || 0) - vpBeforeTap;
    if (gained > 0) tapPlayer.lifeStoryLog.push({ round: state.round, type: 'VPGAIN', faceId: inst.currentFaceId, vp: gained });
  }
  if (result.pendingBuild) {
    // Not tapped yet -- and no activation notified yet either (see executor.notifyActivation's own
    // doc) -- a bare TAP=BUILD(...) ability (e.g. B005A) only actually commits once a candidate is
    // chosen and the build resolves; that happens later, in ai/simulator.js's BARE_TAP case (mirroring
    // main.js's own TAP-source commit), which fires the matching notifyActivation call itself.
    return { success: true, pendingBuild: { physicalId, ...result.pendingBuild } };
  }
  if (!result.success) return result;
  const selfUntaps = lowerProgram(parse(row.TAP)).some((cmd) => cmd.type === 'UNTAP');
  if (!selfUntaps) writableCard(state, physicalId).tapped = true;
  executor.notifyActivation(state, context.playerId, physicalId, state.cards[physicalId].currentFaceId, 'TAP');
  return { success: true };
}

// ---------------------------------------------------------------------------
// BUILD / UPGRADE candidates
// ---------------------------------------------------------------------------

function parseMonumentThreshold(diceString) {
  const match = /^>=(\d+)$/.exec(diceString);
  if (!match) throw new executor.ExecutionError(`Unrecognized monument DICE threshold: ${diceString}`);
  return Number(match[1]);
}

function nextTierLetter(tier) {
  return String.fromCharCode(tier.charCodeAt(0) + 1);
}

/** True if any of playerId's owned cards carries an active BLOCK_UPGRADE_UNLESS_QST_RANK PASSIVE rule
 * whose required rank isn't currently met (CON004A, 2026-08-13, per user spec: "QSTカードQ004Aで1位で
 * なければLVUPできない"). Deliberately evaluates questFaceId's GOAL via qst.rankPlayersForQuest
 * regardless of whether that exact face is one of this game's 3 actually-revealed QST cards (confirmed
 * with the user: "見えないところでQ004Aをチェックする" -- Q004A's ranking is checked as a hidden
 * yardstick either way, not gated on state.quests) -- rankPlayersForQuest only reads the QST sheet's
 * static GOAL text via getQstRow, never state.quests, so this already works unconditionally. */
function isUpgradeBlockedByQstRank(state, index, playerId) {
  const rules = executor.getPassiveRules(state, index, playerId, 'BLOCK_UPGRADE_UNLESS_QST_RANK');
  return rules.some((rule) => {
    const entry = qst.rankPlayersForQuest(state, index, rule.questFaceId).find((e) => e.playerId === playerId);
    return entry.rank !== rule.rank;
  });
}

/** 怠惰 (CON005A, 2026-11-02, per user: 「怠惰には「得た色ダイスは白ダイスに変わる」この能力　外して」 +
 * 道化師's INST「どのエリアにでも必ず置けるようになる」 -> 「怠惰　道化師　は　訓練場に行けるようになりました」):
 * PASSIVE=REPLACE_ADD(D,wD) was removed from the data, and with it the COLOR_DIE_REPLACED refusal that had
 * been enforcing 怠惰's own INST「レベルの上がっていない訓練場のスロットにダイスを置けない」. This takes over
 * that refusal directly -- only a ☆ die (placeWildcardDie, which never calls this) may go there, and then
 * it pays A,B,C and gets a real color die like anyone else. 訓練場LV1/LV2 stay open to 怠惰 as before.
 * Matched by NAME, same reorg-safety convention as hasLandlordAbility. */
function isLazyTrainingGroundBlocked(state, index, playerId, areaRowId) {
  if (areaRowId !== 'AREA007A') return false;
  const player = state.players.find((p) => p.id === playerId);
  return player.ownedCardPhysicalIds.some((physicalId) => physicalId.startsWith('CON')
    && getCardRow(index, state.cards[physicalId].currentFaceId).NAME === '怠惰');
}

/** Whether playerId owns at least one A/B/C card with a valid next-tier face -- the same tier-
 * eligibility check getBuildCandidates' own 'U' branch uses, but deliberately WITHOUT the
 * isUpgradeBlockedByQstRank gate (2026-08-18, per user request for CON004A/傲慢's own card-note: "自分
 * が最多AREAでない　かつ　LVアップするカードがある　場合のみ　警告文が出るようにして" -- the note
 * should stay hidden if the player has nothing that could ever be upgraded, even while the QST-rank
 * block is itself active, and getBuildCandidates(['U']) alone can't tell "blocked" apart from "nothing
 * to upgrade in the first place" -- it returns [] either way). */
function hasAnyUpgradeEligibleCard(state, index, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  return player.ownedCardPhysicalIds.some((physicalId) => {
    if (physicalId.startsWith('CON') || physicalId.startsWith('JOB')) return false;
    const inst = state.cards[physicalId];
    const { tier } = splitCardId(inst.currentFaceId);
    if (!tier) return false;
    return !!findCardFace(index, physicalId, nextTierLetter(tier));
  });
}

/** True if any of playerId's owned cards carries an active BLOCK_COLOR_DIE_REUSE PASSIVE rule (CON006A,
 * 2026-08-15, per user spec: "自分のカラーDが置かれているAREAには別のカラーDを配置できない"). Just an
 * on/off flag -- the actual "does this player already have a COLOR die on mapId" check is each caller's
 * own job (placeDice/placeDiceGroup), since it needs the specific mapId being targeted. */
function isColorDieReuseBlocked(state, index, playerId) {
  return executor.getPassiveRules(state, index, playerId, 'BLOCK_COLOR_DIE_REUSE').length > 0;
}

/** True if any of playerId's owned cards carries an active WILDCARD_DICE PASSIVE rule (JOB003/道化,
 * 2026-08-19, replacing its old SET_DICE_ANY TAP ability entirely). While true, ALL of this player's
 * dice -- COLOR and WHITE alike -- are "☆" wildcard dice, placed via placeWildcardDie (never placeDice's
 * player-chosen-slotIndex path) with their own separate value-matching/buildValue rules throughout this
 * file, and exempt from BLOCK_COLOR_DIE_REUSE (憤怒/CON005B) -- confirmed with the user this exemption is
 * specifically "憤怒's same-AREA restriction is negated", not "☆ can be placed anywhere unconditionally"
 * (another player's EX slot etc. still block it the normal way). Just an on/off flag, same pattern as
 * isColorDieReuseBlocked above. */
function hasWildcardDice(state, index, playerId) {
  return executor.getPassiveRules(state, index, playerId, 'WILDCARD_DICE').length > 0;
}

/** True if `die` specifically should get the ☆ wildcard treatment -- either because playerId has
 * hasWildcardDice (JOB003/道化, every die) or because this one die carries SET_WILDCARD(SELF,THIS_TURN)
 * (B001B, 2026-10-19, just this die). Callers that loop per-die (move-generator.js/main.js's own
 * placement routing) should use this instead of hasWildcardDice directly, so a B001B-flagged die among a
 * player's otherwise-normal dice is routed to placeWildcardDie while the rest keep using placeDice/
 * placeDiceGroup as usual -- unlike hasWildcardDice, which is correct exactly as a whole-player gate (no
 * caller needs "is ANY of my dice wildcard" as a player-wide fact on its own). */
function isDieWildcard(state, index, playerId, die) {
  return hasWildcardDice(state, index, playerId) || die.isWildcardThisTurn;
}

/** True if playerId currently has one of their own COLOR dice actually sitting in one of map's slots
 * (2026-08-16, bug fix per user report: "CON憤怒 現在AREAがLVUPしても前の情報が残りダイスが置けません" --
 * once the AREA LVUPs, the previously-placed die there should no longer block a new one). Deliberately
 * checks live map.slots occupancy rather than die.placedMapId===mapId (what both callers used to check
 * directly): runSetCurrentArea's own LVUP handling already resets map.slots to fresh empty arrays the
 * instant the area's tier changes (see executor.js's own doc on that), but leaves every die's own
 * placedMapId untouched on purpose -- it's still needed at round end (endRound's unused-color-die 3K
 * bonus checks placedMapId===null, and clearing it early would wrongly grant that bonus to a die that
 * WAS placed and used this round, just at an area that later leveled up). map.slots is therefore the
 * only signal that already distinguishes "still actually occupying this area" from "used earlier this
 * round, area since changed shape" without touching that round-end bookkeeping at all. */
function playerHasOwnColorDieInMapSlots(state, map, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  const ownDieIdsInSlots = new Set();
  for (const occupants of map.slots) {
    for (const o of occupants) {
      if (o.playerId === playerId) ownDieIdsInSlots.add(o.dieId);
    }
  }
  return player.dice.some((d) => d.kind === 'COLOR' && ownDieIdsInSlots.has(d.id));
}

/** Same scan as playerHasOwnColorDieInMapSlots just above, but the actual count instead of a bare
 * boolean (2026-10-11, for 地主/JOB011's own VP bonus -- see grantLandlordBonusIfEarned's own doc on the
 * ability redesign this was added for: "そのエリアに自分の色ダイスがすでにあるならさらに1VPを得る" ->
 * "...さらにその数だけVPを得る"). Kept as a separate function rather than changing
 * playerHasOwnColorDieInMapSlots's own return type, since that one's other 2 callers (isColorDieReuseBlocked
 * checks) only ever need the boolean. */
function countOwnColorDiceInMapSlots(state, map, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  const ownDieIdsInSlots = new Set();
  for (const occupants of map.slots) {
    for (const o of occupants) {
      if (o.playerId === playerId) ownDieIdsInSlots.add(o.dieId);
    }
  }
  return player.dice.filter((d) => d.kind === 'COLOR' && ownDieIdsInSlots.has(d.id)).length;
}

/** True if playerId's own JOB is 宣教師/JOB009 (renamed from 開拓者 2026-09-20, same physical card/ability
 * slot -- see PIONEER_RAW_RESOURCE's own doc for the ability redesign that came with the rename). Bespoke,
 * no DSL representation -- same class of exception as isColorDieReuseBlocked above, or executor.js's
 * PAYMENT_CHOICE_CON_FACE_ID. Matched by NAME rather than physical id, since JOB ids could in principle get
 * reorganized the same way CON's own physical slots did (2026-08-17 CON-sheet reorg) -- see that incident's
 * own memory. JOB has no A/B tier flip the way CON does, so player.jobCardId is already the live faceId
 * directly, no ownedCardPhysicalIds scan needed. */
function hasPioneerAbility(state, index, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player.jobCardId) return false;
  return getCardRow(index, player.jobCardId).NAME === '開拓者';
}

// 開拓者/JOB009 (2026-09-20 redesign, per user spec: die value no longer matters, every qualifying die
// grants a flat 1B instead. The "immediately usable" auto-convert-to-K behavior below is deliberately
// kept (per user request) -- B has no matching free action of its own the way A/C/Z used to map to one,
// but B_K (executor.js's FREE_ACTION_DEFS) is the exact same 1:1 conversion a player could otherwise
// trigger manually, so this is unchanged in kind from the old per-value design, just fixed to always
// start from B. See resolvePioneerGrant's own doc for exactly when that conversion fires.
const PIONEER_RAW_RESOURCE = 'C'; // 2026-11-02: B -> C (user's INST「…色ダイスを配置したときCを得る」)
const PIONEER_FREE_ACTION_ID = 'C_K';

/** Resolves one die's worth of 開拓者's bonus (2026-09-20 redesign -- see PIONEER_RAW_RESOURCE's own doc;
 * previously per-die-value, now a flat 1B every time) -- decides whether to grant it raw or auto-convert
 * it to K first, so the bonus is "immediately usable" for THIS SAME placement (per user spec) rather than
 * just sitting unused: tries B first (speculatively, on a throwaway clone) against `wouldHelp` -- if that
 * alone would make the placement's own AREA action viable, grants it raw and stops. Only if the raw form
 * does NOT help does it also try B converted to K via the matching free action (executor.tryFreeAction,
 * the identical 1:1 pay/gain a player could otherwise trigger manually) -- if THAT would help (e.g.
 * 歓楽街's CHANGE(2K,2Z) needs K, not B), applies the conversion for real. Deliberately calls
 * executor.tryFreeAction directly rather than routing through any usage-count bookkeeping: confirmed with
 * the user this auto-conversion is unlimited and must never consume/interact with player.freeActionTaps
 * (that flag, if anything reads it, is a UI/AI-caller-side convenience only -- tryFreeAction itself has no
 * built-in cap). If neither form would help, B is still granted raw -- observable only when the overall
 * placement still succeeds for an unrelated reason (a different AREA whose own action doesn't need B or K
 * at all), since if the WHOLE placement were about to fail, the caller's own rollback undoes this
 * speculative grant along with everything else. */
function resolvePioneerGrant(state, index, context, wouldHelp) {
  const rawClone = cloneState(state);
  executor.grantResourceAndEmitGet(rawClone, index, context, PIONEER_RAW_RESOURCE, 1);
  if (wouldHelp(rawClone).ok) {
    executor.grantResourceAndEmitGet(state, index, context, PIONEER_RAW_RESOURCE, 1);
    return;
  }
  const convertedClone = cloneState(state);
  executor.grantResourceAndEmitGet(convertedClone, index, context, PIONEER_RAW_RESOURCE, 1);
  executor.tryFreeAction(convertedClone, index, context.playerId, PIONEER_FREE_ACTION_ID);
  if (wouldHelp(convertedClone).ok) {
    executor.grantResourceAndEmitGet(state, index, context, PIONEER_RAW_RESOURCE, 1);
    executor.tryFreeAction(state, index, context.playerId, PIONEER_FREE_ACTION_ID);
    return;
  }
  executor.grantResourceAndEmitGet(state, index, context, PIONEER_RAW_RESOURCE, 1);
}

/** True if none of map's slots currently hold any occupant, from any player (2026-08-17, for 開拓者's own
 * "まだ１個もダイスが置かれていないAREA" trigger condition, confirmed with the user: whole-AREA/any-
 * player basis, not "this player's own first placement"; also confirmed to re-trigger after an AREA
 * LVUPs, which this naturally already does since runSetCurrentArea's own LVUP handling resets map.slots
 * to fresh empty arrays -- same live-state read playerHasOwnColorDieInMapSlots above relies on for the
 * same reason). Must be read BEFORE the current action's own die(s) get pushed into map.slots. */
function isMapEmptyOfDice(map) {
  return map.slots.every((occupants) => occupants.length === 0);
}

/** Grants 宣教師(旧開拓者)'s bonus if earned by this placement (2026-08-17; ability redesigned 2026-09-20,
 * see PIONEER_RAW_RESOURCE's own doc) -- 1B per qualifying die (auto-converted to K if B alone wouldn't
 * help, see resolvePioneerGrant), via the same grantResourceAndEmitGet every other resource grant in the
 * engine uses (so e.g. a player who also owns 育成者/JOB006 still sees its own GET-reactive PASSIVE fire
 * correctly off this, same as any other source). Only ever called once per placement action (placeDice:
 * once per die; placeDiceGroup: once for the whole group, not once per die within it -- confirmed with the
 * user this is a "first move into this AREA" reward, not a per-die one, so stacking several dice into a
 * single group action shouldn't multiply it). wasEmpty must be captured by the caller *before* this
 * action's own die(s) are committed.
 *
 * No TAP/untap gating (2026-08-27, per user spec reverting the 2026-08-18 TAP-alternation addition:
 * "TAPもアンタップもしない毎回もらえます") -- fires unconditionally every qualifying placement now, back
 * to how the ability worked before that addition. state.cards[player.jobCardId].tapped is simply never
 * touched by this function any more.
 *
 * Also reports through executor.notifyActivation (2026-08-17, per user request: "AIDATAも変更お願い") --
 * 宣教師 has no TAP/PASSIVE at all in the DSL sense (no ON(...) wrapper for the usual activationCounts
 * listener to ever see), so without this its own AI.DATA.xlsx "使用回数" column would always read 0 the
 * same way JOB008's IF(...)-based PASSIVE needed its own bespoke job008BonusVp tracking in
 * game-runner.js -- this is the lighter-weight equivalent for an event that fires live during play
 * rather than one recomputable from final state alone. tools/ai_data_report.js's existing
 * `activationCounts[jobFaceId]` fallback picks this up automatically, no changes needed there.
 *
 * dieValues: one entry per qualifying die placed as part of THIS action -- the values themselves are no
 * longer read (the 2026-09-20 redesign made the grant a flat 1B regardless of die value), only the array's
 * LENGTH still matters, as a per-die trigger count. COLOR dice only (2026-08-27, "色ダイスで発動 wDは発動
 * しない"), so callers must filter to `d.kind === 'COLOR'` before building this array. placeDice/
 * placeWildcardDie always pass a 0- or 1-element array (their own single die, if it qualifies),
 * placeDiceGroup passes one entry per qualifying die in the group, since the user confirmed each die in
 * a simultaneous group placement grants its own resource separately. wouldHelp: see resolvePioneerGrant's
 * own doc -- a caller-supplied "would this placement's own AREA action succeed, given a hypothetical
 * resulting state" predicate, reused (never re-derived) per call site. */
function grantPioneerBonusIfEarned(state, index, context, wasEmpty, dieValues, wouldHelp) {
  if (!wasEmpty || dieValues.length === 0) return;
  if (!hasPioneerAbility(state, index, context.playerId)) return;
  const player = state.players.find((p) => p.id === context.playerId);
  for (let i = 0; i < dieValues.length; i++) {
    resolvePioneerGrant(state, index, context, wouldHelp);
  }
  executor.notifyActivation(state, context.playerId, player.jobCardId, player.jobCardId, 'PASSIVE');
}

/** True if playerId's own JOB is 地主/JOB011 (2026-08-17, per user spec: "元老院以外のLVアップされたAREA
 * にダイスを配置した時食料を得る　そのAREAに自分の色Dがすでにあるなら代わりに1VPを得る", confirmed
 * with the user: 食料=K, and "すでにある" means a color die from an *earlier* placement action still
 * sitting in that map's slots, checked before this new one -- same live-state semantics as
 * playerHasOwnColorDieInMapSlots below, which this reuses directly). Bespoke, no DSL representation --
 * same class of exception as hasPioneerAbility above. Matched by NAME, not physical id, for the same
 * reorg-safety reason. (2026-09-07: the "元老院以外" carve-out this doc's own worked example still
 * quotes was removed -- see isLandlordEligibleArea's own doc.) */
function hasLandlordAbility(state, index, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player.jobCardId) return false;
  return getCardRow(index, player.jobCardId).NAME === '地主';
}

/** Whether mapId's *current* AREA face qualifies for 地主's bonus at all -- any LVUP'd AREA, 元老院
 * included (2026-09-07, per user request removing the original "元老院以外" carve-out -- see
 * hasLandlordAbility's own doc for that original spec). Still excluded for a map still at its base
 * (not-yet-upgraded) tier. tier is null (not 'A') for AREA007/AREA008, which have no LVUP tiers at all (a
 * single fixed face, per splitCardId's own doc) -- `!tier` excludes those too, not just the literal 'A'
 * case, since a tier-less area can never have been "leveled up" in the first place. Split out from
 * grantLandlordBonusIfEarned (2026-08-18) so placeDice can cheaply check eligibility *before* deciding
 * whether the more expensive pre-grant snapshot below is even worth taking. */
function isLandlordEligibleArea(mapCurrentAreaId) {
  const { tier } = splitCardId(mapCurrentAreaId);
  return !!tier && tier !== 'A';
}

/** 地主のVP (2026-12-30, per user「地主変更したい」→ Excel の説明「支配者のいるエリアにダイスを配置した時〇を得る
 * そのエリアが自分の支配するエリアならさらに1VP得る」): 置く前にそのエリアの支配者(map.feeOwnerId)が自分なら1VP、ちがえば0。
 * 前は「そのエリアにすでにある自分の色ダイスの数だけVP」(countOwnColorDiceInMapSlots)。呼ぶ所は前と同じく置く前に読む
 * (置いた手で支配者が変わっても、置く前の支配者で決める)。 */
function landlordOwnAreaBonusVp(map, playerId) {
  return map && map.feeOwnerId === playerId ? 1 : 0;
}

/** Grants 地主's bonus if earned by this placement: 1K always, PLUS VP equal to however many of the
 * player's own COLOR dice were already sitting in this map from an earlier placement action (2026-10-11,
 * per user edit: "そのエリアに自分の色ダイスがすでにあるならさらに1VPを得る" -> "...さらにその数だけVP
 * を得る" -- was a flat +1VP before, now scales with the count; 2026-08-20 had changed it from "1VP
 * instead of K" to "1VP in addition to" the K). ownColorDiceAlreadyThere (the count, not a boolean --
 * captured by the caller via countOwnColorDiceInMapSlots *before* this action's own die(s) are committed,
 * same "read before mutation" requirement as grantPioneerBonusIfEarned's own wasEmpty) is granted
 * directly as that many VP; 0 means no bonus at all, same as the old boolean's false case. No hasColorDie
 * gate unlike grantPioneerBonusIfEarned above -- JOB011's own text has no "ｗDでは発動しない" carve-out
 * the way JOB009's did, so a white-die placement triggers this too (only the *pre-existing* dice counted
 * for the bonus-VP branch must be color ones). Called once per placement action (placeDice: once per
 * die; placeDiceGroup: once for the whole group), same convention as grantPioneerBonusIfEarned. Reports
 * through executor.notifyActivation for the same AI.DATA "使用回数" reason documented on
 * grantPioneerBonusIfEarned.
 *
 * 2026-08-18 (per user request: "地主がLVアップされたAREAにダイスを置いてもらえるKをそのまますぐに使え
 * るようにして欲しい", worked examples: paying 孤児院LV2's own CHANGE(2K,VP) with the just-granted K,
 * and affording another player's 孤児院LV2 usage fee the same way, "この時配置候補にちゃんと出るよう
 * に") -- placeDice now calls this *before* wouldAreaActionHaveEffect's prediction and the usage-fee
 * check, not after, specifically so the granted K is already in state.players[...].resources by the time
 * either one reads it. See placeDice's own preLandlordSnapshot for how a placement that turns out illegal
 * anyway (for an unrelated reason) still gets this speculative grant rolled back cleanly. */
function grantLandlordBonusIfEarned(state, index, context, mapId, ownColorDiceAlreadyThere) {
  if (!hasLandlordAbility(state, index, context.playerId)) return;
  const map = state.maps[mapId];
  if (!isLandlordEligibleArea(map.currentAreaId)) return;
  executor.grantResourceAndEmitGet(state, index, context, 'K', 1);
  if (ownColorDiceAlreadyThere > 0) executor.grantResourceAndEmitGet(state, index, context, 'VP', ownColorDiceAlreadyThere);
  const player = state.players.find((p) => p.id === context.playerId);
  // 人生の記録: 地主のVP(ラウンドごとに「領民に慕われ（nVP）」、2026-12-05)。
  if (ownColorDiceAlreadyThere > 0 && Array.isArray(player.lifeStoryLog)) player.lifeStoryLog.push({ round: state.round, type: 'VPGAIN', faceId: player.jobCardId, vp: ownColorDiceAlreadyThere });
  executor.notifyActivation(state, context.playerId, player.jobCardId, player.jobCardId, 'PASSIVE');
}

/** The AREA row 異端者/JOB006B's own bespoke ability (added 2026-10-11, brand-new card, no DSL
 * representation -- same class of exception as hasLandlordAbility/hasPioneerAbility above) borrows for
 * mapId's CURRENT area, or null if not eligible. Eligible only while the area is still at its base
 * (tier-A) face with no real owner yet (map.feeOwnerId===null -- confirmed these two conditions always
 * coincide: runSetCurrentArea is the only thing that ever sets feeOwnerId, and it always also advances
 * currentAreaId past tier A in the same stroke, so a tier-A map can never already have a real owner).
 * While eligible, 異端者's OWN placement there runs the borrowed tier-B ("LV1") row's ACTION instead of
 * the area's own real tier-A one -- for 異端者's benefit only; the AREA's actual tier/slots/ownership are
 * completely untouched for every other player (confirmed with the user: "異端者自身の配置時だけ、その
 * エリアの本来のACTIONの代わりにLV1(B面)のACTIONが発動する"). No TAP/cooldown gating at all (per user:
 * "この能力は毎ターン使えます") -- fires on every qualifying placement, same as 地主/宣教師's own no-TAP
 * bespoke abilities. Matched by NAME not physical id, same exception as hasLandlordAbility/
 * hasPioneerAbility. Every AREA except the untiered 王宮/AREA008 has a real tier-B row to borrow (tier
 * null !== 'A' already excludes AREA008 here, same as isLandlordEligibleArea's own !tier check).
 *
 * This function itself is die-kind-agnostic -- callers gate the COLOR-die-only restriction (per user
 * follow-up: "異端者 色ダイス配置時に変更できますか", confirmed via the card-note mockup "色ダイス配置時
 * / LV0▷LV1") themselves before calling this, same convention as hasPioneerAbility's own callers (see
 * placeDice's pioneerEligible/placeDiceGroup's own matching check) -- a solo white die, or a group with
 * no color die in it at all, never triggers this ability.
 */
/** 異端者が発動するダイスか (2026-12-02, per user「目1か2以外のダイス」「白ダイスOK」「７以上の目OK」「☆ダイスOK」): 目が1か2で
 * なければ、色・白どちらでも。☆ダイス(placeWildcardDie)は目に関係なく発動する(そちらでは呼ばない)。
 * 2026-12-03に一度「どの目でも発動」にしたが、同じ日に元に戻した (per user「異端者の 12は例外 戻せますか」→「おねがい」)。 */
// 2026-12-09, per user (game.xlsxの異端者の文を「色ダイスを置いたとき」に変更): 色ダイスなら目に関係なく(1・2も)発動、白ダイスは発動しない。
// ☆ダイスも色ダイスの時だけ (per user「色ダイスの☆だけ発動」)。
// 2026-12-14, per user のエクセル「支配者のいないエリアにダイスを置いたとき」: 白ダイスでも発動(色ダイスだけの決まりを外した)。
// 2026-12-27, per user のエクセル「自分が支配していないエリアに色ダイスを置いたとき」: また色ダイスだけ(目に関係なく)。白ダイスは
// 発動しない。☆ダイスも色ダイスの☆だけ (per user「色ダイスの☆だけ」)。グループは色ダイスが1個でもあれば発動(placeDiceGroup)。
// 2027-01-01, per user のエクセル「自分が支配していないエリアに3以上のダイスを置いたとき」 + 回答「白も☆もよい」: 色でも白でも目が
// 3以上なら発動。☆ダイスはいつも発動(3〜6として扱える)。グループは3以上のダイスが1個でもあれば発動(placeDiceGroup)。
function hereticDieQualifies(die, isWildcard) {
  if (!die) return false;
  if (isWildcard) return true;
  return typeof die.value === 'number' && die.value >= 3;
}

// 2026-12-14, per user のエクセル「自分が支配していないエリアにダイスを置いたとき１つ上のレベルとして扱う」: 支配者のいないLV0(A面)は
// LV1(B面)として(使用料は払って捨てる、chargeHereticFee)、ほかの人が支配するLV1(B面)はLV2(C面)として効果を得て、LV2の使用料を
// 支配者に払う(ふつうの使用料と同じくエリアに置かれる、chargeUsageFeeIfOwedのfeeRow -- per user「支配者のものになる」)。
// LV2より上は無いので、LV2のエリアと自分が支配するエリアはいつも通り(null)。
function hereticBorrowedAreaRow(state, index, context, map) {
  const player = state.players.find((p) => p.id === context.playerId);
  if (!player.jobCardId || getCardRow(index, player.jobCardId).NAME !== '異端者') return null;
  if (map.feeOwnerId === context.playerId) return null;
  const { physicalId, tier } = splitCardId(map.currentAreaId);
  const nextTier = tier === 'A' ? 'B' : tier === 'B' ? 'C' : null;
  if (!nextTier) return null;
  if (tier === 'A' && map.feeOwnerId !== null) return null;
  try { return getAreaRow(index, `${physicalId}${nextTier}`); } catch (e) { return null; }
}

/** Self-charges 異端者's own fee for a borrowed row (see hereticBorrowedAreaRow's own doc) -- confirmed
 * via a worked user example (小麦畑/AREA001A -> "6Kもらって1Kはらう", matching AREA001B's own
 * ACTION=ADD(6K)/fee=1 exactly): 異端者 pays the borrowed row's own `fee` (K) from their own resources
 * every time the ability fires. Implemented via player.pendingFee/executor.applyTurnEnd -- the exact same
 * deferred-payment mechanism every other usage fee in the engine already goes through (see
 * chargeUsageFeeIfOwed's own doc), rather than a hard immediate block, so an unaffordable self-charge
 * degrades the same way (K first, then -1VP per any K still missing, see canEndTurn/applyTurnEnd's own
 * USAGE_FEE VP-escape) instead of ever refusing the placement. applyTurnEnd credits map.accumulatedFee
 * directly with no feeOwnerId check at all, so whoever later becomes the area's real owner (via a genuine
 * tier upgrade) collects whatever 異端者 banked, through the ordinary collectUsageFee button.
 *
 * map.hereticBankerId (2026-10-12, per user data edit -- INST文言変更: "あなたがその支配者になったとき
 * その使用料は捨てられ あなた以外のプレイヤーが支配者になったときそれは回収できる") -- records WHO is
 * self-charging, so executor.runSetCurrentArea can later tell whether the new real owner is this SAME
 * player (discard, per the new rule) or someone else (stays collectible, unchanged from before). Set
 * every time this fires (not just once) -- harmless to overwrite with the same playerId on repeat
 * self-charges, since only 異端者 themselves can ever trigger this for their own map.
 *
 * A no-op if the borrowed row happens to carry no fee at all (falsy `fee`, same convention as every area
 * row's blank fee column) -- hereticBankerId is deliberately NOT set in that case either, matching
 * "nothing was actually banked this time".
 */
function chargeHereticFee(state, context, mapId, hereticRow) {
  const fee = parseFee(hereticRow.fee);
  if (!fee) return;
  const player = state.players.find((p) => p.id === context.playerId);
  // 2026-12-13, per user data edit (異端者のINST「使用料はそのエリアに置く」→「使用料は捨てられる」): 払うのは同じだが、
  // エリアには置かずに捨てる(discard、executor.applyTurnEnd参照)。後で支配者が回収することはできない。
  player.pendingFee = { mapId, ...fee, discard: true };
  state.maps[mapId].hereticBankerId = context.playerId;
}

/** The minimum round a SHOP201-203 (SPECIAL) card becomes purchasable, derived from its own ID's number
 * (2026-08-24 rework, per user spec): wave 1 (200-299, A201/A202 families) from round 2, wave 2 (300-399,
 * A301 family, the former A008/B008/C008) from round 3. Monuments (M-family) never gate on round at all
 * (2026-08-29: M401-403 can now land in SPECIAL via revealExtraMonumentsIfAnyShopEmptied, same as any
 * other shop -- they carry no round-purchase gate of their own, matching M001-012's own M-shop behavior)
 * -- returns 0 so `round < specialShopMinRound(...)` is never true. This is separate from *visibility* --
 * a card can already be sitting in a slot (see setup.prepareShops' own doc on the concatenated-drawPile
 * reveal) well before its own round arrives; getBuildCandidates uses this to keep it out of the buildable
 * candidate list until then, and main.js uses the exported copy of this same function to show it with a
 * locked overlay in the meantime. Exported for that reason. */
function specialShopMinRound(faceId) {
  if (faceId[0] === 'M') return 0;
  const num = Number(splitCardId(faceId).physicalId.replace(/^[A-Z]+/, ''));
  if (num < 300) return 2;
  return 3;
}

/**
 * Lists every legal choice for a BUILD command (already lowered by
 * command-builder: {categories, buildValue}). Does not mutate state or pay
 * anything -- see resolveBuild() to commit one of these.
 *
 * @param {string[]} categories - e.g. ["A","B","C","U","M"]
 * @param {number} buildValue - resolved die value (BUILD's buildValue arg, or the die that triggered it),
 *   used for the A/B/C DICE_MIN/MAX range check
 * @param {number} [monumentBuildValue] - the same, but for the M (monument) DICE>=threshold check;
 *   defaults to buildValue (2026-08-19, JOB003/hasWildcardDice: a ☆ die's own contribution differs by
 *   category -- 1 for A/B/C, 6 for M -- so the two checks can't always share one number; see
 *   placeWildcardDie's own abcBuildValue/monumentBuildValue doc)
 * @returns {({type:'BUILD_NEW', faceId:string, shopKey:string, slotId:string}|{type:'UPGRADE', physicalId:string, fromFaceId:string, toFaceId:string})[]}
 */
/** 憤怒 (CON005A, 2026-11-02, per user INST「自分の色ダイスのあるエリアにダイスを置くたびに-2VP」 + answers: any die
 * (color or white, EX slot / ☆ included); only the player's own COLOR dice already in the area count, their own
 * white dice there are ignored) -- -2VP once per placement action. */
const WRATH_CON_FACE_ID = 'CON005A';
// 2027-01-02, per user のエクセル「自分の色ダイスのあるエリアにダイスを置くたびに-1VP」(憤怒弱体化): 白ダイスを置いた時も-1VPに戻した
// (2027-01-01の「色ダイスを置くたびに」はやめた)。まとめて置く時も1回だけ。
function isWrathPenaltyPlacement(state, map, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player.ownedCardPhysicalIds.some((id) => state.cards[id] && state.cards[id].currentFaceId === WRATH_CON_FACE_ID)) return false;
  return playerHasOwnColorDieInMapSlots(state, map, playerId);
}
function applyWrathPenalty(state, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  // -2VP → -1VP (2026-11-27, per user「憤怒 かえました」: INST「…置くたびに-1VP」)
  player.resources.VP = (player.resources.VP || 0) - 1;
  player.liveConVpPenalty = (player.liveConVpPenalty || 0) - 1; // 人生の「性格」・AIDATAのVPペナルティ平均用の記録(表示だけ)
  executor.notifyActivation(state, playerId, splitCardId(WRATH_CON_FACE_ID).physicalId, WRATH_CON_FACE_ID, 'PASSIVE');
}

/** モニュメントの必要ダイス目から引く数(幾何学など、このターンの分)。臆病の+1(2026-12-22〜23)は「ラウンド開始時すべてのダイス目-1」
 * (setup.applyCowardRoundStartDice)に変わったので、今はこのターンの分だけ。 */
function monumentDiceDiscountFor(state, playerId) {
  const player = state.players.find((p) => p.id === playerId);
  return (player && player.monumentDiceDiscountThisTurn) || 0;
}

/** BUILDの取れる種類に書く印: BUILD((A,B,C,M,強化以外),1) = 強化カードは取れない。 */
const NO_SPECIAL_CATEGORY = '強化以外';

function getBuildCandidates(state, index, playerId, categories, buildValue, monumentBuildValue = buildValue) {
  const candidates = [];
  const player = state.players.find((p) => p.id === playerId);
  const blocked = player.blockedBuildCategoriesThisTurn;
  const normalCategories = categories
    .filter((c) => c === 'A' || c === 'B' || c === 'C')
    .filter((c) => !blocked.includes(c));

  if (normalCategories.length > 0) {
    // 「強化以外」: 強化カード(SPECIALの段のA/B/C)は取れない (交渉術・土木技術、2027-01-02, per user「強化カードをとれないようにして」)。
    // モニュメント・強化モニュメントは下のMの方なので、今までどおり取れる。
    for (const shopKey of categories.includes(NO_SPECIAL_CATEGORY) ? ['NORMAL'] : ['NORMAL', 'SPECIAL']) {
      for (const [slotId, faceId] of Object.entries(state.shops[shopKey].slots)) {
        if (!faceId) continue;
        if (!normalCategories.includes(faceId[0])) continue;
        if (shopKey === 'SPECIAL' && state.round < specialShopMinRound(faceId)) continue;
        const shopRow = getShopRow(index, slotId);
        if (buildValue >= shopRow.DICE_MIN && buildValue <= shopRow.DICE_MAX) {
          candidates.push({ type: 'BUILD_NEW', faceId, shopKey, slotId });
        }
      }
    }
  }

  if (categories.includes('M') && !blocked.includes('M')) {
    // Discounted by player.monumentDiceDiscountThisTurn if this player has an active MONUMENT_DICE_
    // DISCOUNT(n,THIS_TURN) grant (2026-08-18, JOB007/密使) -- floored at 0 so a large enough discount
    // just makes every monument buildable regardless of dice value, rather than going negative.
    const monumentDiscount = monumentDiceDiscountFor(state, playerId);
    const discountedThreshold = (rawThreshold) => Math.max(0, rawThreshold - monumentDiscount);
    // Monuments can sit in any of the 3 shops now (2026-08-29: M401-403, previously M-shop-only, can
    // also land in NORMAL or SPECIAL via revealExtraMonumentsIfAnyShopEmptied -- see its own doc). A
    // monument's own DICE threshold always governs it regardless of which shop slot it's sitting in --
    // NORMAL/SPECIAL's own per-slot DICE_MIN/MAX (used above for A/B/C) never applies to an M-family
    // card, and specialShopMinRound returns 0 for M-family so it never gates on round either. faceId[0]
    // ==='M' filters out the A/B/C-family cards NORMAL/SPECIAL slots otherwise hold.
    const monumentSlotSources = [
      ...Object.entries(state.shops.M.slots).map(([slotId, faceId]) => ({ slotId, faceId, shopKey: 'M' })),
      ...Object.entries(state.shops.NORMAL.slots).map(([slotId, faceId]) => ({ slotId, faceId, shopKey: 'NORMAL' })),
      ...Object.entries(state.shops.SPECIAL.slots).map(([slotId, faceId]) => ({ slotId, faceId, shopKey: 'SPECIAL' })),
    ];
    for (const { slotId, faceId, shopKey } of monumentSlotSources) {
      if (!faceId || faceId[0] !== 'M') continue;
      if (shopKey === 'SPECIAL' && state.round < specialShopMinRound(faceId)) continue;
      // SHOP001-006 (the M-shop's OWN 6 slots) are round-gated too now (2026-09-14, per user request:
      // "shop001～006 1Rはすべて裏向きにして2Rからと表示 2Rから獲得できるようになる") -- scoped to
      // shopKey==='M' specifically, not every monument regardless of shop: a monument that happened to
      // spill into a NORMAL/SPECIAL slot via revealExtraMonumentsIfAnyShopEmptied keeps whatever rule
      // already governs that shop instead (NORMAL: none; SPECIAL: specialShopMinRound above), since the
      // user's own request named these 6 slots specifically, not "every monument, wherever it sits".
      if (shopKey === 'M' && state.round < 2) continue;
      const threshold = discountedThreshold(parseMonumentThreshold(getCardRow(index, faceId).DICE));
      if (monumentBuildValue >= threshold) {
        candidates.push({ type: 'BUILD_NEW', faceId, shopKey, slotId });
      }
    }
  }

  if (categories.includes('U') && !blocked.includes('U') && !isUpgradeBlockedByQstRank(state, index, playerId)) {
    for (const physicalId of player.ownedCardPhysicalIds) {
      // UPGRADE only applies to actually-built cards (A/B/C) -- JOB/CON are drafted/dealt during
      // onboarding, never built via BUILD, so neither is upgrade-eligible even though CON happens to
      // share the same "ends in a tier letter" ID shape as A/B/C (confirmed 2026-07-30: "CONはアップ
      // グレードできません"; JOB is excluded on the same principle -- no JOB{n}B row exists in the
      // data today to make this observable, but the ID shape is identical so it's excluded on
      // principle rather than by accident of missing data).
      if (physicalId.startsWith('CON') || physicalId.startsWith('JOB')) continue;
      const inst = state.cards[physicalId];
      const { tier } = splitCardId(inst.currentFaceId);
      if (!tier) continue; // no back side (M, or a card already at its final tier's letter gap)
      const nextFace = findCardFace(index, physicalId, nextTierLetter(tier));
      if (nextFace) candidates.push({ type: 'UPGRADE', physicalId, fromFaceId: inst.currentFaceId, toFaceId: nextFace.ID });
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// BUILD / UPGRADE resolution
// ---------------------------------------------------------------------------

/** Commits a BUILD_NEW candidate from getBuildCandidates(): pay (after context.bzDiscount, if any --
 * see executor.applyBzDiscount; resolveUpgrade below applies the same discount to UPGRADE's COST since
 * 2026-08-06), remove from shop, own it, run its ONCE, then emits BUILD(category) (2026-07-31 --
 * previously never emitted at all, so ON(BUILD(...),...) reactions like JOB002's were structurally
 * unreachable; category is the built card's own sheet letter, A/B/C/M). */
function resolveBuildNew(state, index, context, candidate) {
  const row = getCardRow(index, candidate.faceId);
  // Choice-COST (2026-10-15, "15A/15B/15C" -- see isChoiceCost's own doc): auto-pick one option (same
  // rule for AI and human, no choice UI) and pay exactly that single-resource cost -- everything past
  // this point (BZ discount, actual payment) runs completely unmodified against that resolved,
  // ordinary-looking cost string.
  let chosenResource = null;
  let costString = row.COST;
  if (isChoiceCost(row.COST)) {
    const options = lowerChoiceCostOptions(row.COST);
    const bzAvailable = (state.players.find((p) => p.id === context.playerId).resources.BZ) || 0;
    chosenResource = pickChoiceCostResource(state, index, context.playerId, options, bzAvailable);
    const chosen = options.find((opt) => opt.resource === chosenResource);
    costString = `${chosen.count}${chosen.resource}`;
  }
  const discount = executor.applyBzDiscount(lowerCostList(costString), context.bzDiscount);
  if (!discount) return { success: false, reason: 'INVALID_BZ_DISCOUNT' };
  const payItems = discount.bzUsed > 0 ? [...discount.items, { resource: 'BZ', count: discount.bzUsed }] : discount.items;
  const payResult = executor.payCostList(state, index, context.playerId, payItems);
  if (!payResult.success) return payResult;

  state.shops[candidate.shopKey].slots[candidate.slotId] = null;
  // 2026-08-18: shift the row's remaining cards left immediately, so this slot never sits visibly empty
  // for the rest of the turn -- see compactShop's own doc. The actual refill (a new card from the draw
  // pile) still waits for TURNEND, unchanged.
  compactShop(state, candidate.shopKey);

  const inst = createCardInstance(candidate.faceId);
  inst.ownerId = context.playerId;
  inst.paidChoiceResource = chosenResource;
  const player = state.players.find((p) => p.id === context.playerId);
  // 取った時の手番の数(PlayerState.turnCount、executor.applyTurnEnd)。AIの「見込み」の減り方に使う (2026-11-30)。
  inst.acquiredTurn = (player && player.turnCount) || 0;
  inst.acquiredRound = state.round; // 取ったラウンド(AIの「このラウンドでまだ使えるタップ」用、2026-12-01)
  putCard(state, inst);
  player.ownedCardPhysicalIds.push(inst.physicalId);

  // 訓練場の支配(A202A) watermark (2026-09-17, see PlayerState.trainingGroundDominationOk's own doc) --
  // captured once, right here, from this exact moment's own color-dice count, before this BUILD's own
  // ONCE (if any) or anything later could change it. A202 has no ONCE granting dice itself, so reading
  // it after runProgram below would give the identical number anyway, but before is the conceptually
  // correct point (matches evaluator.js's own "at acquisition" framing) and costs nothing extra.
  if (candidate.faceId === 'A202A') {
    player.trainingGroundDominationOk = player.dice.filter((d) => d.kind === 'COLOR').length < 4;
  }

  const onceResult = executor.runProgram(state, index, { ...context, sourcePhysicalId: inst.physicalId }, row.ONCE);
  executor.emitAndResolve(state, index, context, 'BUILD', candidate.faceId[0]);

  // 食料長官(JOB002) monument-build trigger (2026-09-20, see executor.grantChefBonusIfEarned's own doc for
  // why this needs a separate, explicit call here instead of being covered by the generic VP-grant hook
  // every other trigger source funnels through): a monument's own printed VP (row.VP) is only ever summed
  // once at scoring.computeFinalScore, never actually granted into player.resources.VP during play, so
  // there's no executor.grantResourceAndEmitGet('VP',...) call anywhere in a monument's own BUILD to hook
  // into -- confirmed with the user this should still trigger 食料長官's bonus anyway, treating the printed
  // VP as the "amount". row.VP is undefined for M401/晩餐会 (no printed VP of its own -- see
  // scoring.collectFinalOnlyVpModifiers instead), so `|| 0` here is a genuine no-op, not a fallback
  // masking a bug.
  // 通常カード(A/B/C)を取った時のカードのVPも同じ (2027-01-02, per user「食料長官 通常カード獲得の 1VPで食料がもらえない」):
  // 2026-12-24 に通常カードLV1が0VP→1VPになるまでは0だったので、モニュメントだけを見ていた。
  executor.grantChefBonusIfEarned(state, index, context, Number(row.VP) || 0);

  return { success: true, physicalId: inst.physicalId, onceResult };
}

/**
 * Commits an UPGRADE candidate: pay the original (tier-A) card's COST
 * (confirmed identical to the tier-B row's COST in the data), after
 * context.bzDiscount if any (2026-08-06, per user feedback -- BZ discounts an
 * UPGRADE's COST exactly like a BUILD_NEW's, see resolveBuildNew above), flip
 * the face (2026-08-15, per user request: LVUP no longer resets tap state --
 * the upgraded card keeps whatever TAP/untapped state it already had, instead
 * of always un-tapping), run the new face's ONCE, then emit BUILD('U') (see
 * resolveBuildNew's matching comment).
 */
function resolveUpgrade(state, index, context, candidate) {
  const fromRow = getCardRow(index, candidate.fromFaceId);
  const discount = executor.applyBzDiscount(lowerCostList(fromRow.COST), context.bzDiscount);
  if (!discount) return { success: false, reason: 'INVALID_BZ_DISCOUNT' };
  const payItems = discount.bzUsed > 0 ? [...discount.items, { resource: 'BZ', count: discount.bzUsed }] : discount.items;
  const payResult = executor.payCostList(state, index, context.playerId, payItems);
  if (!payResult.success) return payResult;

  const inst = writableCard(state, candidate.physicalId);
  inst.currentFaceId = candidate.toFaceId;

  const toRow = getCardRow(index, candidate.toFaceId);
  const onceResult = executor.runProgram(state, index, { ...context, sourcePhysicalId: inst.physicalId }, toRow.ONCE);
  executor.emitAndResolve(state, index, context, 'BUILD', 'U');
  // 食料長官(JOB002): LVアップでカードに書いてあるVPが増えた分も「得たVP」に数える (2026-11-29, per user
  // 「レベルアップの1VPでも食料もらえるように」)。モニュメントBUILDと同じく、印刷VPは最後に数えるだけで
  // grantResourceAndEmitGet('VP') を通らないため、ここで明示的に呼ぶ。増えた分 = LV後VP - LV前VP。
  const vpIncrease = (Number(toRow.VP) || 0) - (Number(fromRow.VP) || 0);
  if (vpIncrease > 0) executor.grantChefBonusIfEarned(state, index, context, vpIncrease);
  return { success: true, onceResult };
}

/** Commits a candidate returned by getBuildCandidates(). */
// 食料長官(JOB002)が反応する、カードに書かれた「数えるだけ」のVP (2026-12-16, per user「食料長官の能力発動する」→
// 属州を獲得した時も、属州を持っていてあとからエリアを獲得した時も「両方」): 属州(M405)の VP_MODIFIER(AREA_COUNT*3) は
// player.resources.VP に入らないので、獲得の前後で属州の分のVPが増えた分を「得たVP」として食料長官に渡す。
const CHEF_COUNTED_LIVE_VP_FACE_IDS = new Set(['M405']);
function chefCountedLiveVp(state, index, playerId) {
  return executor.collectVpModifiers(state, index, playerId) - executor.collectVpModifiers(state, index, playerId, CHEF_COUNTED_LIVE_VP_FACE_IDS);
}

function resolveBuild(state, index, context, candidate) {
  let result;
  const liveVpBefore = chefCountedLiveVp(state, index, context.playerId);
  if (candidate.type === 'BUILD_NEW') result = resolveBuildNew(state, index, context, candidate);
  else if (candidate.type === 'UPGRADE') result = resolveUpgrade(state, index, context, candidate);
  else throw new executor.ExecutionError(`Unknown build candidate type: ${candidate.type}`);
  if (result.success) {
    const liveVpGain = chefCountedLiveVp(state, index, context.playerId) - liveVpBefore;
    if (liveVpGain > 0) executor.grantChefBonusIfEarned(state, index, context, liveVpGain);
  }
  // PlayerState.lifeStoryLog (2026-10-19, see its own doc in game-state.js): recorded here rather than
  // inside resolveBuildNew/resolveUpgrade separately, since this is the single point both already funnel
  // through regardless of which path triggered the build (AREA action, bare TAP, QST reward).
  if (result.success) {
    const player = state.players.find((p) => p.id === context.playerId);
    const faceId = candidate.type === 'BUILD_NEW' ? candidate.faceId : candidate.toFaceId;
    player.lifeStoryLog.push({ round: state.round, type: candidate.type === 'BUILD_NEW' ? 'ACQUIRE' : 'LEVELUP', faceId });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Shop restock (confirmed: restocking happens at TURNEND, not immediately)
// ---------------------------------------------------------------------------

/** Slides shopKey's row's remaining cards left to close any gap left by a build, so empty slots always
 * end up trailing at the row's right end (2026-08-07, per user request: "SHOP101のカードが建築された時、
 * 102のカードが101にズレ、103のカードが102にズレ、のような形で全部左にずれていき、カードの補充は必ず
 * SHOP106にされるように...SHOP001も同様に SHOP201も同じようにずれていくが、補充はなし" -- previously
 * each empty slot refilled independently, in place, with no shifting at all). Idempotent -- safe to call
 * on an already-compacted row, which is exactly what happens once restockShop (below) also calls this at
 * TURNEND. Split out from restockShop 2026-08-18, per user report: leaving the shift itself deferred to
 * TURNEND (its original bundled timing) meant a build left its own slot looking genuinely empty for the
 * rest of that turn -- including in the debug turn-history timeline, which snapshots real GameState and
 * so faithfully reproduced that same gap ("SHOP101が空のまま"). Now also called immediately after every
 * BUILD_NEW nulls out its own slot (resolveBuildNew), so a build's slot always shows *some* existing
 * card, shifted in, well before TURNEND -- while the refill half (a genuinely new card from the draw
 * pile) still only happens at TURNEND, unchanged, since that's the part that actually reveals new
 * information rather than just reordering what's already visible. */
function compactShop(state, shopKey) {
  const shop = state.shops[shopKey];
  const slotIds = Object.keys(shop.slots);
  const remaining = slotIds.map((id) => shop.slots[id]).filter((faceId) => faceId !== null);
  slotIds.forEach((id, i) => { shop.slots[id] = i < remaining.length ? remaining[i] : null; });
}

/** Compacts shopKey's row (see compactShop's own doc for why the shift half also now runs immediately
 * after every build, ahead of this), then refills those trailing empties from the draw pile in position
 * order. Still only called at TURNEND, unchanged -- the compactShop call here is harmless/idempotent even
 * when nothing moved since the last build.
 *
 * SPECIAL (SHOP201-203) uses this exact same refill loop, unmodified (2026-08-24 rework, replacing the
 * old "SPECIAL never restocks" exclusion this function used to have) -- its own drawPile is 3 waves'
 * worth of ids concatenated in order (see setup.prepareShops' own doc), so drawing FIFO from its front
 * via this ordinary loop is precisely what makes wave 2 progressively appear as wave 1 sells out, with no
 * dedicated wave-tracking logic needed here at all. */
function restockShop(state, shopKey) {
  compactShop(state, shopKey);
  const shop = state.shops[shopKey];
  for (const id of Object.keys(shop.slots)) {
    if (shop.slots[id] === null && shop.drawPile.length > 0) {
      shop.slots[id] = shop.drawPile.shift();
    }
  }
}

/** Called once per endTurn, right after the ordinary 3-shop restock (2026-08-29, per user spec: "どこか
 * のSHOPが空になったらそこに強化モニュメント1枚がランダムで出る。また別のSHOPが空になったらそこに強化
 * モニュメント1枚がランダムで出る" -- then revised, per user follow-up: "強化モニュメントがまだある限り
 * SHOPは空にならないように変更して 強化モニュメントもなくなったら空になる" -- no per-shop cap after all:
 * ANY of the M/NORMAL/SPECIAL shops that runs out of its own cards (drawPile empty yet still has an
 * unfilled slot after this turn's ordinary restock -- only possible once that shop's own supply is fully
 * exhausted, since restockShop always keeps every slot full while any of its own cards remain) draws one
 * more from state.extraMonumentPool (shuffled at setup, held back from every shop's own initial pool --
 * see setup.prepareShops) instead of actually sitting empty, for as long as the shared pool of 3
 * (M401-403) still has any left -- including the SAME shop repeatedly, if it's the one that keeps running
 * dry. A shop only genuinely goes empty once this pool is also exhausted. Checking every shop on every
 * call (not stopping at the first match) lets 2 shops each draw their own one on the very same turn if
 * both happen to run dry together. Taking from the front of the pre-shuffled pool is what makes "ランダム
 * で" a plain array shift rather than a fresh shuffle. Pushing the one id into the winning shop's own
 * drawPile and re-running restockShop reuses the exact same left-compacted, FIFO-refilled reveal every
 * other shop wave already uses. */
function revealExtraMonumentsIfAnyShopEmptied(state) {
  if (state.extraMonumentPool.length === 0) return;
  for (const shopKey of ['M', 'NORMAL', 'SPECIAL']) {
    const shop = state.shops[shopKey];
    // 空いている枠の数だけ出す (2026-12-11, per user のバグ報告「ショップにカードが出てこない」→「はい」-- 1回の手番で
    // 特別ショップの枠が2つ空いた時、1枚しか出ず、強化モニュメントが残っているのに1つ空いたままだった)。
    if (shop.drawPile.length === 0) {
      const empty = Object.values(shop.slots).filter((faceId) => faceId === null).length;
      if (empty === 0) continue;
      for (let i = 0; i < empty && state.extraMonumentPool.length > 0; i++) shop.drawPile.push(state.extraMonumentPool.shift());
      restockShop(state, shopKey);
      if (state.extraMonumentPool.length === 0) return;
    }
  }
}

/** Round-4-start special rule (2026-10-14, per user request: "4Rのはじめにショップの強化カードは捨て札に
 * される" -> confirmed effect: "強化モニュメントがSHOP201 202 203にならぶ") -- empties SHOP201-203
 * entirely, BOTH its 3 visible slots and whatever's still left in its own drawPile (any as-yet-unbought
 * wave1/wave2 SPECIAL card -- see setup.prepareShops' own doc on the 2-wave drawPile -- is permanently
 * discarded here, never buildable again), then immediately fills as many of its 3 slots as
 * state.extraMonumentPool still has left (up to 3; fewer if some were already revealed earlier in the
 * game via the ordinary revealExtraMonumentsIfAnyShopEmptied dribble). Unlike that function (which draws
 * one extra monument per endTurn call, only once a shop is already empty), this reveals every available
 * one at once, right as round 4 begins -- the whole point being to guarantee players see them with a
 * full round's worth of dice still ahead of them, rather than depending on when/whether a shop happens to
 * empty on its own. Reuses revealExtraMonumentsIfAnyShopEmptied's own push-then-restockShop pattern for
 * the actual fill, just batched upfront instead of one id at a time. Called once from turnFlow.startRound,
 * exactly when state.round becomes 4. */
function forceRevealExtraMonumentsAtRound4(state) {
  // 強化モニュメント(M401-405)は捨て札にしない (2026-10-31, per user request: "4R開始時に 強化モニュメントが
  // 捨て札になることはありますか？ もしあるなら 強化モニュメントは捨て札にならないようにお願い") -- 3Rまでに
  // SHOP201-203へ出ていた(またはその山札に入っていた)強化モニュメントはそのまま残し、捨てるのは強化カード
  // (2R/3Rから出るA/B/Cカード)だけ。空いたスロットの分だけ、残りの強化モニュメントを出す。
  const shop = state.shops.SPECIAL;
  const isExtraMonument = (faceId) => !!faceId && faceId[0] === 'M';
  shop.drawPile = shop.drawPile.filter(isExtraMonument);
  for (const slotId of Object.keys(shop.slots)) {
    if (!isExtraMonument(shop.slots[slotId])) shop.slots[slotId] = null;
  }
  const emptySlots = Object.values(shop.slots).filter((faceId) => faceId === null).length;
  while (shop.drawPile.length < emptySlots && state.extraMonumentPool.length > 0) {
    shop.drawPile.push(state.extraMonumentPool.shift());
  }
  restockShop(state, 'SPECIAL');
}

/** 3R開始時 (2026-11-05, per user request「強化カード 2R ショップにある時 3Rになったら 捨て札に」+ 回答「山の2Rも
 * 捨てて3Rで補充」) -- SHOP201-203 に並んでいる2Rの強化カード(200番台のA/B/C)と、山札に残っている2Rの強化カードを
 * すべて捨て札にし、空いたスロットを3Rの強化カード(300番台)で補充する。強化モニュメント(M)はそのまま。
 * ショップに並んでいて捨てたカードは state.specialShopRound3Discards に残す(main.js の捨て札の演出用)。 */
function isRound2SpecialCard(faceId) {
  return !!faceId && faceId[0] !== 'M' && specialShopMinRound(faceId) === 2;
}
function discardRound2SpecialCardsAtRound3(state) {
  const shop = state.shops.SPECIAL;
  const discarded = [];
  for (const slotId of Object.keys(shop.slots)) {
    if (isRound2SpecialCard(shop.slots[slotId])) {
      discarded.push(shop.slots[slotId]);
      shop.slots[slotId] = null;
    }
  }
  shop.drawPile = shop.drawPile.filter((faceId) => !isRound2SpecialCard(faceId));
  state.specialShopRound3Discards = discarded;
  restockShop(state, 'SPECIAL');
}

module.exports = {
  architectEarnsBz,
  monumentDiceDiscountFor,
  CASTLE_MAP_ID,
  AREA009_MAP_ID,
  pickChoiceCostResource,
  getSlotRequirements,
  slotAcceptsValue,
  placeDice,
  placeDiceQuickReject,
  placeDiceGroup,
  placeWildcardDie,
  previewPlaceDice,
  previewPlaceDiceGroup,
  previewPlaceWildcardDie,
  wildcardExAnyChoice,
  passDie,
  resolveAreaAction,
  resolveProgramOrBuild,
  completeAreaBuild,
  useBareTapAbility,
  getBuildCandidates,
  specialShopMinRound,
  isUpgradeBlockedByQstRank,
  hasAnyUpgradeEligibleCard,
  isColorDieReuseBlocked,
  isLazyTrainingGroundBlocked,
  isWrathPenaltyPlacement,
  WRATH_CON_FACE_ID,
  hasWildcardDice,
  isDieWildcard,
  hasPioneerAbility,
  hereticBorrowedAreaRow,
  hereticDieQualifies,
  isMapEmptyOfDice,
  isCandidateAffordable,
  canAffordFee,
  planFeeConversion,
  parseFee,
  whiteDieFeeUnpayable,
  resolveBuild,
  restockShop,
  compactShop,
  revealExtraMonumentsIfAnyShopEmptied,
  forceRevealExtraMonumentsAtRound4,
  discardRound2SpecialCardsAtRound3,
};

})();
