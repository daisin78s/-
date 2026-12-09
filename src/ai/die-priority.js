(function () {
'use strict';

/**
 * AI LV4 die-scarcity tie-break (2026-08-28, per user request, given as: "カードを獲得する時置けるダイス
 * が複数あるなら、まだ置いていないダイスの目で多いものから使う(ダイス目3が場に多く残っているならそれ
 * から先に使う) 同じなら1、2Rなら大きい目から3、4Rなら小さい目から使う wDとDならDから使う" -- confirmed
 * via follow-up Q&A to apply to EVERY placement decision (not just card acquisition), to count across
 * ALL players' currently-unplaced dice (not just this AI's own), and to use the die-value-count
 * comparison BEFORE the wD(white/wildcard)-vs-D(color) fallback).
 *
 * This is a pure tie-break: it only distinguishes between moves the Evaluator already scored exactly
 * equally (e.g. several of the AI's own dice can all reach the same outcome) -- it never changes which
 * move wins when scores differ. See AIPlayer's own dieScarcityTieBreak option doc for where this plugs
 * in; LV1/2/3 never pass that option, so they stay byte-for-byte unaffected.
 */

/** @returns {Object<number,number>} count of not-yet-placed dice across every player, keyed by die
 * value (1-6). "Not yet placed" = placedMapId still null (mirrors board.js's own placement bookkeeping). */
function countUnplacedDiceByValue(state) {
  const counts = {};
  for (const player of state.players) {
    for (const die of player.dice) {
      if (die.placedMapId !== null || die.value === null) continue;
      counts[die.value] = (counts[die.value] || 0) + 1;
    }
  }
  return counts;
}

function findDie(state, dieId) {
  for (const player of state.players) {
    const die = player.dice.find((d) => d.id === dieId);
    if (die) return die;
  }
  return null;
}

/** @returns {string[]} the die id(s) a Move consumes -- PLACE_DIE/PLACE_WILDCARD_DIE carry one
 * (`dieId`), PLACE_DICE_GROUP carries two (`dieIds`); anything else (PASS_DIE, free actions, ...)
 * carries none and is left untouched by this tie-break. */
function moveDieIds(move) {
  if (move.dieIds) return move.dieIds;
  if (move.dieId) return [move.dieId];
  return [];
}

/** Per-die priority key: lower sorts first (more preferred to spend now). */
function dieRank(state, dieId, round, countsByValue, placesOf) {
  const die = findDie(state, dieId);
  if (!die) return null;
  return {
    places: placesOf ? placesOf(die) : 0,
    count: countsByValue[die.value] || 0,
    value: die.value,
    isWild: die.kind === 'WHITE',
  };
}

/** Compares two same-value-shaped dieRank objects; negative = a preferred over b. */
function compareRanks(a, b, round) {
  if (a.places !== b.places) return a.places - b.places; // 置けるエリアが少ない目から (2026-12-09)
  if (a.count !== b.count) return b.count - a.count; // higher remaining count spent first
  if (a.value !== b.value) return round <= 2 ? b.value - a.value : a.value - b.value;
  if (a.isWild !== b.isWild) return a.isWild ? 1 : -1; // real color die before white/wildcard
  return 0;
}

/**
 * @param {GameState} state
 * @param {number} round
 * @param {Object<number,number>} [countsByValue] - pass a precomputed countUnplacedDiceByValue(state)
 *   result to avoid recomputing it for every comparison in a sort; defaults to computing it fresh.
 * @returns {(a:Object,b:Object)=>number} a comparator over Move objects for Array#sort -- negative
 *   means `a` should be preferred (sort first). Moves with no die (PASS_DIE, free actions) always
 *   compare equal (0) to anything, leaving their relative order to whatever tie-break runs next.
 */
/**
 * 置けるエリアの数 (2026-12-09, per user のナビのバグ報告「ダイス目1の使い道が少ない(皇帝宮殿元老院に1が置いてある)ため1を
 * 使っておきたい」→「置ける場所が少ない目から(おすすめ)」): 同じ点の時は、今そのダイスを置けるエリアの数が少ない目から使う
 * (同じなら今まで通り、残り数→目の大きさ)。数えるのは目だけで決まる決まり: 空いているスロットのうち、ANYかその目の数字の
 * スロット(EXは自分のエリアだけ)があり、そのエリアに同じ目のダイス(☆以外)がまだ無いこと。資源・使用料などは見ない。
 * ☆(目が無い)ダイスはどこでも置けるとして一番後ろ。indexが無い時はこの比べ方をしない(今まで通り)。
 */
function makePlacesOf(state, index, playerId) {
  if (!index) return null;
  const { getAreaRow } = require('../data-loader');
  const { getSlotRequirements } = require('../board');
  const cache = new Map();
  return function placesOf(die) {
    if (die.isWildcardThisTurn || die.value === null || die.value === undefined) return Infinity;
    if (cache.has(die.value)) return cache.get(die.value);
    let n = 0;
    for (const map of Object.values(state.maps || {})) {
      let req;
      try { req = getSlotRequirements(getAreaRow(index, map.currentAreaId)); } catch (e) { continue; }
      const slots = map.slots || [];
      if (slots.some((occ) => occ.some((o) => !o.isWildcard && o.value === die.value))) continue;
      const ok = req.some((r, i) => slots[i] && slots[i].length === 0
        && (r === 'ANY' || Number(r) === die.value || (r === 'EX' && map.feeOwnerId === playerId)));
      if (ok) n += 1;
    }
    cache.set(die.value, n);
    return n;
  };
}

function compareDicePriority(state, round, countsByValue, index, playerId) {
  const counts = countsByValue || countUnplacedDiceByValue(state);
  const placesOf = makePlacesOf(state, index, playerId);
  return function comparePlaceDieMoves(a, b) {
    const idsA = moveDieIds(a);
    const idsB = moveDieIds(b);
    if (idsA.length === 0 || idsB.length === 0) return 0;
    const ranksA = idsA.map((id) => dieRank(state, id, round, counts, placesOf)).sort((x, y) => compareRanks(x, y, round));
    const ranksB = idsB.map((id) => dieRank(state, id, round, counts, placesOf)).sort((x, y) => compareRanks(x, y, round));
    const len = Math.min(ranksA.length, ranksB.length);
    for (let i = 0; i < len; i++) {
      const cmp = compareRanks(ranksA[i], ranksB[i], round);
      if (cmp !== 0) return cmp;
    }
    if (ranksA.length !== ranksB.length) return ranksA.length - ranksB.length;
    // Fully tied on priority -- fall back to a stable, deterministic order (sorted dieIds joined).
    const keyA = idsA.slice().sort().join(',');
    const keyB = idsB.slice().sort().join(',');
    return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
  };
}

module.exports = { countUnplacedDiceByValue, compareDicePriority };

})();
