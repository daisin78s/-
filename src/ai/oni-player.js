(function () {
'use strict';

/**
 * AI LV鬼 (2027-01-02, per user「LV鬼として実装／ナビAIも／実績2500点で解禁」)。
 *
 * LV1〜LV3 のように手で決めた点(評価値シート)で選ぶのではなく、C++ で作った別プロジェクト(ローマ攻略AI)で自分同士を
 * 対戦させて覚えた「盤面の良さ」を使う。先読みはしない: 打てる手を1つずつ試した盤面に点を付け、一番良い手を選ぶ。
 *
 * - 手の一覧 (oniMoves)  : ローマ攻略AI/engine/movegen.cpp の移植。好みで手を減らさない(LV3 の move-generator.js と違う)。
 * - 盤面の読み取り (extract): 同 engine/net.cpp の移植。並び順は学習した時の物(oni-net-data.js の lists)をそのまま使うので、
 *   カードが増えても減っても番号はずれない(知らないカードは無い物として扱う)。
 * - 覚えた重みは oni-net-data.js (tools/build_oni_net.js が作る)。手で書き換えない。
 *
 * 使い方は AIPlayer と同じ(selectMove / chooseUntapChoice / peekPlannedUntap / setPlannedUntap / adoptEndgamePlan)。
 * 加えて pickJob / pickConFace。手が選べない時は fallback (LV3) に任せる。
 */

const { cloneState, cloneStateCow, splitCardId } = require('../game-state');
const { getCardRow, getAreaRow, getQstRow } = require('../data-loader');
const { lowerCostList } = require('../command-builder');
const executor = require('../executor');
const board = require('../board');
const qst = require('../qst');
const scoring = require('../scoring');
const setup = require('../setup');
const rng = require('../rng');
const { applyInPlace } = require('./simulator');
const { bareTapKind } = require('./move-generator');

const RES = ['K', 'A', 'B', 'C', 'Z', 'VP', 'BZ'];
const PLACING = new Set(['PLACE_DIE', 'PLACE_WILDCARD_DIE', 'PLACE_DICE_GROUP', 'PASS_DIE']);
const DIE_ONLY_KINDS = new Set(['SET_DICE_ANY', 'SET_DIE_VALUE', 'CHANGE_DIE_VALUE', 'SET_WILDCARD']);
const GROUP_MAP_IDS = [board.CASTLE_MAP_ID, board.AREA009_MAP_ID];

// ---------------------------------------------------------------------------
// 打てる手の一覧
// ---------------------------------------------------------------------------

const keyOfCandidate = (c) => (c.type === 'UPGRADE' ? `U:${c.toFaceId}` : c.faceId);
const isFree = (d) => d.placedMapId === null && !d.passed;
const dieKindKey = (d) => `${d.kind}|${d.value}|${!!d.placeAnywhereThisTurn}|${!!d.valueChangedThisTurn}|${d.valueBeforeChangeThisTurn}|${!!d.isWildcardThisTurn}`;

function pushBuildMoves(clone, index, base, pendingBuild, out) {
  pendingBuild.candidates.forEach((c, i) => {
    if (!board.isCandidateAffordable(clone, index, base.playerId, c)) return;
    out.push({ ...base, buildCandidateIndex: i, buildCandidateKey: keyOfCandidate(c) });
  });
}

/** 取る・上げる手に「割引(BZ)をどの資源から先に使うか」の違う手を足す(move-generator.js の #withBzPreferVariants と同じ)。 */
function withBzPreferVariants(state, index, player, moves) {
  const out = [];
  for (const m of moves) {
    out.push(m);
    const key = m.buildCandidateKey;
    if (!key) continue;
    let costFaceId = key;
    if (key.startsWith('U:')) {
      const inst = state.cards[splitCardId(key.slice(2)).physicalId];
      if (!inst) continue;
      costFaceId = inst.currentFaceId;
    }
    const cost = String(getCardRow(index, costFaceId).COST || '');
    if (!cost || cost.includes('/')) continue;
    const resources = [...new Set(lowerCostList(cost).map((it) => it.resource))];
    if (resources.length < 2) continue;
    let bzComing = (player.resources.BZ || 0) > 0;
    if (!bzComing && m.type === 'BARE_TAP' && state.cards[m.physicalId]) {
      bzComing = String(getCardRow(index, state.cards[m.physicalId].currentFaceId).TAP || '').includes('BZ)');
    }
    if (!bzComing) continue;
    for (const r of resources.slice(1)) out.push({ ...m, bzPrefer: r });
  }
  return out;
}

/** どの資源でも払える支払いに、払い方の違う手を足す(move-generator.js の #withAnyPaymentVariants と同じ)。 */
function withAnyPaymentVariants(state, index, player, moves) {
  const out = [];
  let turnEndNeed = null;
  for (const m of moves) {
    out.push(m);
    let need = 0;
    if (m.type === 'PLACE_DIE' && m.buildCandidateIndex === undefined) {
      need = executor.anyPayNeedOfText(getAreaRow(index, state.maps[m.mapId].currentAreaId).ACTION, player.resources);
    } else if (m.type === 'END_TURN') {
      if (turnEndNeed === null) {
        turnEndNeed = 0;
        for (const id of player.ownedCardPhysicalIds) {
          const c = state.cards[id];
          if (c) turnEndNeed = Math.max(turnEndNeed, executor.anyPayNeedOfText(getCardRow(index, c.currentFaceId).TURNEND, player.resources));
        }
      }
      need = turnEndNeed;
    }
    if (!need) continue;
    const options = executor.anyPaymentOptions(player.resources, need, executor.anyPayPrimary(state, index, player.id));
    for (const option of options.slice(1)) out.push({ ...m, anyPayment: option });
  }
  return out;
}

/** タップで何か変わったか(何も起きないタップは手に入れない)。 */
function playerChanged(a, b) {
  if (RES.some((r) => (a.resources[r] || 0) !== (b.resources[r] || 0))) return true;
  if (a.dice.length !== b.dice.length || a.colorDiceCap !== b.colorDiceCap || a.whiteDiceCap !== b.whiteDiceCap) return true;
  if (JSON.stringify(a.blockedBuildCategoriesThisTurn || []) !== JSON.stringify(b.blockedBuildCategoriesThisTurn || [])) return true;
  if ((a.monumentDiceDiscountThisTurn || 0) !== (b.monumentDiceDiscountThisTurn || 0)) return true;
  return a.dice.some((x, i) => {
    const y = b.dice[i];
    return x.value !== y.value || !!x.placeAnywhereThisTurn !== !!y.placeAnywhereThisTurn || !!x.isWildcardThisTurn !== !!y.isWildcardThisTurn;
  });
}

function placementMoves(state, index, player, moves) {
  const playerId = player.id;
  const dice = player.dice.filter(isFree);
  const firstOfKind = new Map();
  const duplicates = new Set();
  const placeable = new Set();
  const mapIds = Object.keys(state.maps);
  const addPlacement = (clone, result, move) => {
    const pending = result.actionResult && result.actionResult.pendingBuild;
    if (!pending) { moves.push(move); return true; }
    const before = moves.length;
    pushBuildMoves(clone, index, move, pending, moves);
    return moves.length > before;
  };
  for (const d of dice) {
    const kind = dieKindKey(d);
    if (firstOfKind.has(kind)) { duplicates.add(d.id); continue; } // 同じ目のダイスは1つだけ試す
    firstOfKind.set(kind, d.id);
    const wild = board.isDieWildcard(state, index, playerId, d);
    for (const mapId of mapIds) {
      if (wild) {
        const ex = board.wildcardExAnyChoice(state, index, { playerId }, mapId);
        for (const slotIndex of ex ? [ex.exSlotIndex, ex.otherSlotIndex] : [undefined]) {
          const clone = cloneStateCow(state);
          const result = board.placeWildcardDie(clone, index, { playerId }, d.id, mapId, slotIndex);
          if (!result.success) continue;
          const move = { type: 'PLACE_WILDCARD_DIE', playerId, dieId: d.id, mapId };
          if (slotIndex !== undefined) move.slotIndex = slotIndex;
          if (addPlacement(clone, result, move)) placeable.add(d.id);
        }
        continue;
      }
      const slotCount = board.getSlotRequirements(getAreaRow(index, state.maps[mapId].currentAreaId)).length;
      for (let slotIndex = 0; slotIndex < slotCount; slotIndex++) {
        if (board.placeDiceQuickReject(state, index, { playerId }, d.id, mapId, slotIndex)) continue;
        const clone = cloneStateCow(state);
        const result = board.placeDice(clone, index, { playerId }, d.id, mapId, slotIndex);
        if (!result.success) continue;
        if (addPlacement(clone, result, { type: 'PLACE_DIE', playerId, dieId: d.id, mapId, slotIndex })) placeable.add(d.id);
      }
    }
  }
  for (const d of dice) {
    if (duplicates.has(d.id) && placeable.has(firstOfKind.get(dieKindKey(d)))) continue;
    if (!placeable.has(d.id)) moves.push({ type: 'PASS_DIE', playerId, dieId: d.id });
  }
  if (dice.length > 0 && (state.round < 4 || placeable.size === 0)) moves.push({ type: 'PASS_DIE', playerId, dieId: dice[0].id, allDice: true });
  // まとめ置き(皇帝宮殿・元老院): 2個で合計7以上、3個で合計13以上。道化師の☆は1個6として数える。
  const wildOwner = board.hasWildcardDice(state, index, playerId);
  const val = (d) => (wildOwner ? 6 : d.value);
  const group = dice.filter((d) => !d.isWildcardThisTurn);
  const tryGroup = (picked) => {
    const dieIds = picked.map((d) => d.id);
    for (const mapId of GROUP_MAP_IDS) {
      const clone = cloneStateCow(state);
      const result = board.placeDiceGroup(clone, index, { playerId }, dieIds, mapId);
      if (result.success) addPlacement(clone, result, { type: 'PLACE_DICE_GROUP', playerId, dieIds, mapId });
    }
  };
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) if (val(group[i]) + val(group[j]) > 6) tryGroup([group[i], group[j]]);
  }
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      for (let k = j + 1; k < group.length; k++) if (val(group[i]) + val(group[j]) + val(group[k]) > 12) tryGroup([group[i], group[j], group[k]]);
    }
  }
}

function tapMoves(state, index, player, hasPlaced, moves) {
  const playerId = player.id;
  const wildOwner = board.hasWildcardDice(state, index, playerId);
  const tap = (context, physicalId) => {
    const clone = cloneStateCow(state);
    return { clone, result: board.useBareTapAbility(clone, index, { playerId, ...context }, physicalId) };
  };
  for (const physicalId of player.ownedCardPhysicalIds) {
    const card = state.cards[physicalId];
    if (!card || card.tapped) continue;
    const info = bareTapKind(index, card.currentFaceId);
    if (!info) continue;
    if (hasPlaced && DIE_ONLY_KINDS.has(info.kind)) continue;
    const dice = player.dice.filter((d) => d.placedMapId === null);
    const base = { type: 'BARE_TAP', playerId, physicalId };
    if (info.kind === 'IMMEDIATE') {
      const { clone, result } = tap({}, physicalId);
      if (result.success && playerChanged(player, clone.players.find((p) => p.id === playerId))) moves.push(base);
    } else if (info.kind === 'BUILD') {
      const { clone, result } = tap({}, physicalId);
      if (result.success && result.pendingBuild) pushBuildMoves(clone, index, base, result.pendingBuild, moves);
    } else if (info.kind === 'MONUMENT_CHANGE_DIE_VALUE' || info.kind === 'SET_WILDCARD') {
      for (const d of dice) if (tap({ chosenDieId: d.id }, physicalId).result.success) moves.push({ ...base, chosenDieId: d.id });
      if (info.kind === 'MONUMENT_CHANGE_DIE_VALUE' && tap({ skipDieChange: true }, physicalId).result.success) moves.push({ ...base, skipDieChange: true });
    } else if (!wildOwner) { // 道化師は目を変えても意味が無い
      const field = info.kind === 'CHANGE_DIE_VALUE' ? 'chosenDelta' : 'chosenValue';
      const seen = new Set();
      for (const d of dice) {
        for (const v of info.choices || [1, 2, 3, 4, 5, 6]) {
          const { clone, result } = tap({ chosenDieId: d.id, [field]: v }, physicalId);
          if (!result.success) continue;
          const after = clone.players.find((p) => p.id === playerId).dice.find((x) => x.id === d.id);
          if (!after) continue;
          if (after.value === d.value && !!after.placeAnywhereThisTurn === !!d.placeAnywhereThisTurn && !!after.isWildcardThisTurn === !!d.isWildcardThisTurn) continue;
          const key = `${dieKindKey(d)}>${after.value}|${!!after.placeAnywhereThisTurn}`;
          if (seen.has(key)) continue; // 同じダイスを同じ目にする手は1つ
          seen.add(key);
          moves.push({ ...base, chosenDieId: d.id, [field]: v });
        }
      }
    }
  }
}

function endTurnMoves(state, index, player) {
  const playerId = player.id;
  let ends = [{ type: 'END_TURN', playerId }];
  const order = executor.turnEndOrderOptions(state, index, playerId);
  if (order) {
    let auto = executor.turnEndOrderAutoChoice(order);
    if (auto === null || auto === undefined) auto = executor.turnEndOrderPreferred(order);
    ends = (auto === null || auto === undefined ? [false, true] : [auto]).map((anyPayFirst) => ({ type: 'END_TURN', playerId, anyPayFirst }));
  }
  const fee = executor.feePaymentChoiceOptions(state, index, playerId);
  if (fee) ends = ends.flatMap((m) => fee.choices.map((c) => ({ ...m, feeChoice: c })));
  return withAnyPaymentVariants(state, index, player, ends);
}

/** 今打てる手の全部。盤面は変えない。 */
function oniMoves(state, index, playerId, hasPlaced) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return [];
  let moves = [];
  if (!hasPlaced) placementMoves(state, index, player, moves);
  // 資源を〇に換える(資源の上限にかかっている時・心配で〇が0の時だけ)
  const owns = (faceId) => player.ownedCardPhysicalIds.some((id) => state.cards[id] && state.cards[id].currentFaceId === faceId);
  const endCheck = executor.canEndTurn(state, index, playerId);
  const worryNeedsK = (player.resources.K || 0) === 0 && owns('CON006A') && !owns('JOB002');
  if (worryNeedsK || (endCheck.violations || []).length > 0) {
    for (const freeActionId of ['A_K', 'B_K', 'C_K', 'Z_K']) {
      if (player.freeActionTaps[freeActionId]) continue;
      if (executor.tryFreeAction(cloneStateCow(state), index, playerId, freeActionId).success) moves.push({ type: 'FREE_ACTION', playerId, freeActionId });
    }
  }
  for (const mapId of Object.keys(state.maps)) {
    const map = state.maps[mapId];
    if (map.feeOwnerId === playerId && map.accumulatedFee > 0) moves.push({ type: 'COLLECT_FEE', playerId, mapId });
  }
  tapMoves(state, index, player, hasPlaced, moves);
  moves = withAnyPaymentVariants(state, index, player, moves);
  moves = withBzPreferVariants(state, index, player, moves);
  for (const c of state.pendingChoices || []) {
    if (c.playerId !== playerId || c.kind !== 'TAP_REACTION_AVAILABLE') continue;
    moves.push({ type: 'TAP_REACTION', playerId, choiceId: c.id, use: true }, { type: 'TAP_REACTION', playerId, choiceId: c.id, use: false });
  }
  if (hasPlaced && endCheck.ok) moves.push(...endTurnMoves(state, index, player));
  return moves;
}

// ---------------------------------------------------------------------------
// 盤面の読み取り
// ---------------------------------------------------------------------------

const G_N = 16;
const ME_N = 7 + 6 * 10 + 2 * 9 + 24;
const OPP_SMALL = 7 + 12;
const indexMap = (ids) => new Map(ids.map((id, i) => [id, i]));

/** 学習した時のカードなどの並び(oni-net-data.js の lists)から番号の表を作る。 */
function buildFeatureMap(index, lists) {
  const cost = lists.face.map((id) => {
    let text = '';
    try { text = String(getCardRow(index, id).COST || ''); } catch (e) { return []; } // 今は無いカード
    if (!text || text.includes('/')) return [];
    return lowerCostList(text).filter((it) => RES.includes(it.resource)).map((it) => [it.resource, it.count]);
  });
  const fm = {
    cost, face: indexMap(lists.face), area: indexMap(lists.area), quest: indexMap(lists.quest), map: indexMap(lists.map),
    job: indexMap(lists.face.filter((id) => id.startsWith('JOB'))), con: indexMap(lists.face.filter((id) => id.startsWith('CON'))),
  };
  const nFace = fm.face.size;
  fm.total = G_N + ME_N + nFace * 2 + fm.quest.size * 6 + fm.area.size + fm.map.size * 8 + nFace * 2 + 3 * (OPP_SMALL + fm.job.size + fm.con.size + nFace);
  return fm;
}

function questRewardVp(row, rank) {
  const m = /ADD\((\d*)VP/.exec(String(row[`REWARD${rank}`] || ''));
  return m ? (m[1] === '' ? 1 : Number(m[1])) : 0;
}

/** playerId から見た盤面を数の並びにする。add(番号, 値) を0でない物だけ呼ぶ。戻り値: 今のままで取れる点。 */
function extract(fm, state, index, playerId, myTurn, placed, add) {
  const players = state.players;
  const np = players.length;
  const me = players.findIndex((p) => p.id === playerId);
  let o = 0;
  const put = (i, v) => { const n = Number(v); if (n !== 0) add(o + i, n); };
  // 今のままで取れる点 (カード・VP・終了時の点・クエスト)
  const proj = players.map((p) => p.resources.VP || 0);
  const seatOf = new Map(players.map((p, i) => [p.id, i]));
  for (const id in state.cards) {
    const c = state.cards[id];
    const i = id[0] === 'R' ? undefined : seatOf.get(c.ownerId);
    if (i === undefined) continue;
    const vp = getCardRow(index, c.currentFaceId).VP;
    if (typeof vp === 'number') proj[i] += vp;
  }
  players.forEach((p, i) => {
    proj[i] += executor.collectVpModifiers(state, index, p.id) + executor.collectFinalOnlyVpModifiers(state, index, p.id, true) + scoring.conCardVpAdjustment(state, index, p.id);
  });
  const quests = [];
  for (const questId of Object.keys(state.quests)) {
    const q = fm.quest.get(questId);
    if (q === undefined) continue;
    const val = new Array(np).fill(0);
    const rank = new Array(np).fill(4);
    for (const e of qst.rankPlayersForQuest(state, index, questId)) { val[seatOf.get(e.playerId)] = e.value; rank[seatOf.get(e.playerId)] = e.rank; }
    if (state.phase !== 'GAME_END') {
      const row = getQstRow(index, questId);
      players.forEach((p, i) => { if (rank[i] <= 3 && !qst.forfeitsQuestRewards(state, p.id)) proj[i] += questRewardVp(row, rank[i]); });
    }
    quests.push({ q, val, rank });
  }
  const p = players[me];
  const res = p.resources;
  const r0 = (r) => res[r] || 0;
  // 全体
  put(Math.min(Math.max(state.round, 1), 4) - 1, 1);
  put(4, myTurn); put(5, placed); put(6, 1);
  let best = -1e9;
  let sum = 0;
  proj.forEach((v, i) => { if (i !== me) { best = Math.max(best, v); sum += v; } });
  put(7, (proj[me] - best) / 10); put(8, (proj[me] - sum / Math.max(1, np - 1)) / 10); put(9, proj[me] / 30);
  put(10, players.reduce((n, q) => n + q.dice.filter(isFree).length, 0) / 10);
  put(11, (state.jobPool || []).length > 0 && !p.jobCardId);
  if (p.pendingFee) put(12, p.pendingFee.amount / 3);
  put(13, (p.turnCount || 0) / 10);
  o += G_N;
  // 自分
  RES.forEach((r, i) => put(i, r0(r) / 6));
  ['K', 'A', 'B', 'C', 'Z', 'BZ'].forEach((r, i) => { const n = r0(r); for (let k = 0; k < 10; k++) if (n > k) put(7 + i * 10 + k, 1); });
  const count = [new Array(9).fill(0), new Array(9).fill(0)];
  const total = [0, 0];
  const unplaced = [0, 0];
  let wild = 0;
  let anywhere = 0;
  for (const d of p.dice) {
    const k = d.kind === 'COLOR' ? 0 : 1;
    total[k]++;
    if (!isFree(d)) continue;
    unplaced[k]++;
    if (d.value >= 0 && d.value <= 7) count[k][d.value || 0]++;
    if (d.isWildcardThisTurn) wild++;
    if (d.placeAnywhereThisTurn) anywhere++;
  }
  for (let k = 0; k < 2; k++) for (let v = 0; v < 9; v++) put(67 + k * 9 + v, count[k][v]);
  put(85, total[0] / 5); put(86, total[1] / 5); put(87, unplaced[0] / 5); put(88, unplaced[1] / 5); put(89, wild); put(90, anywhere);
  for (let k = 0; k < 5; k++) if (total[0] > 3 + k) put(91 + k, 1);
  if (state.round >= 1 && state.round <= 4) {
    put(96 + state.round, unplaced[0] / 5); put(100 + state.round, (r0('A') + r0('B') + r0('C') + r0('Z')) / 8); put(104 + state.round, r0('K') / 8);
  }
  o += ME_N;
  const nFace = fm.face.size;
  for (const id of p.ownedCardPhysicalIds) {
    const c = state.cards[id];
    const f = c ? fm.face.get(c.currentFaceId) : undefined;
    if (f === undefined) continue;
    put(f, 1);
    if (!c.tapped) put(nFace + f, 1);
  }
  o += nFace * 2;
  for (const { q, val, rank } of quests) {
    let bestOther = 0;
    val.forEach((v, i) => { if (i !== me) bestOther = Math.max(bestOther, v); });
    put(q * 6, 1);
    if (rank[me] <= 3) put(q * 6 + rank[me], 1);
    put(q * 6 + 4, Math.max(-3, Math.min(3, (val[me] - bestOther) / 3)));
    put(q * 6 + 5, val[me] / 6);
  }
  o += fm.quest.size * 6;
  for (const mapId in state.maps) { const a = fm.area.get(state.maps[mapId].currentAreaId); if (a !== undefined) put(a, 1); }
  o += fm.area.size;
  for (const mapId in state.maps) {
    const mi = fm.map.get(mapId);
    if (mi === undefined) continue;
    const m = state.maps[mapId];
    const free = m.slots.filter((s) => s.length === 0).length;
    const mine = m.slots.reduce((n, s) => n + s.filter((d) => d.playerId === playerId).length, 0);
    const own = m.feeOwnerId === playerId;
    put(mi * 8, own); put(mi * 8 + 1, !!m.feeOwnerId && !own); put(mi * 8 + 2, own ? (m.accumulatedFee || 0) / 3 : 0);
    put(mi * 8 + 3, free / 3); put(mi * 8 + 4, mine); put(mi * 8 + 5, free === 0);
  }
  o += fm.map.size * 8;
  for (const shopId in state.shops) {
    const slots = state.shops[shopId].slots;
    for (const slotId in slots) {
      const f = fm.face.get(slots[slotId]);
      if (f === undefined) continue;
      put(f, 1);
      let lack = 0;
      for (const [r, n] of fm.cost[f]) lack += Math.max(0, n - r0(r));
      if (lack <= r0('Z') + r0('BZ')) put(nFace + f, 1);
    }
  }
  o += nFace * 2;
  // 相手(席の順)
  for (let k = 1; k < np && k <= 3; k++) {
    const qi = (me + k) % np;
    const q = players[qi];
    RES.forEach((r, i) => put(i, (q.resources[r] || 0) / 6));
    const color = q.dice.filter((d) => d.kind === 'COLOR');
    const freeColor = color.filter(isFree).length;
    put(7, freeColor / 5); put(8, (q.dice.filter(isFree).length - freeColor) / 5); put(9, color.length / 5);
    put(10, proj[qi] / 30); put(11, (proj[me] - proj[qi]) / 10); put(12, q.ownedCardPhysicalIds.length / 10);
    const j = fm.job.get(q.jobCardId);
    if (j !== undefined) put(OPP_SMALL + j, 1);
    const c = fm.con.get(`${q.conPhysicalId}${q.conFace}`);
    if (c !== undefined) put(OPP_SMALL + fm.job.size + c, 1);
    for (const id of q.ownedCardPhysicalIds) {
      const f = state.cards[id] ? fm.face.get(state.cards[id].currentFaceId) : undefined;
      if (f !== undefined) put(OPP_SMALL + fm.job.size + fm.con.size + f, 1);
    }
    o += OPP_SMALL + fm.job.size + fm.con.size + nFace;
  }
  return proj[me];
}

// ---------------------------------------------------------------------------
// 覚えた重み
// ---------------------------------------------------------------------------

const H1 = 128;
const H2 = 32;
const OUTS = 2;
const SCORE_WEIGHT = 0.4; // 順位のよさに足す、点の見込みの割合 (学習と同じ)

/** oni-net-data.js の data (16ビットの整数を128個ずつの倍率つきでbase64にした物) を小数に戻す。 */
function decodeNet(data) {
  const text = atob(data.weights);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const n = data.count;
  const w = new Float32Array(n);
  let pos = 0;
  for (let start = 0; start < n; start += data.block) {
    const scale = view.getFloat32(pos, true);
    pos += 4;
    const end = Math.min(n, start + data.block);
    for (let i = start; i < end; i++, pos += 2) w[i] = view.getInt16(pos, true) * scale;
  }
  let at = 0;
  const take = (size) => { const part = w.subarray(at, at + size); at += size; return part; };
  const nIn = data.nIn;
  return { nIn, w1: take(nIn * H1), b1: take(H1), w2: take(H1 * H2), b2: take(H2), w3: take(H2 * OUTS), b3: take(OUTS) };
}

// ---------------------------------------------------------------------------
// プレイヤー
// ---------------------------------------------------------------------------

class OniPlayer {
  /** @param data oni-net-data.js の中身 @param fallback 手が選べない時に代わりに打つ AIPlayer (LV3) */
  constructor(index, data, fallback = null) {
    this.index = index;
    this.fallback = fallback;
    this.net = decodeNet(data);
    this.features = buildFeatureMap(index, data.lists);
    if (this.features.total !== this.net.nIn) throw new Error(`LV鬼の重みの大きさが合わない: ${this.net.nIn} / ${this.features.total}`);
    this.h1 = new Float32Array(H1);
    this.plannedUntap = null;
  }

  // AIPlayer と同じ呼び方のため(LV鬼は読み切りをしないので覚える手順は無い)
  get lastEndgame() { return null; }
  get lastRootScores() { return null; }
  get lastDeepResults() { return null; }
  get lastRootMoveCount() { return null; }
  adoptEndgamePlan() {}
  peekPlannedUntap() { return this.plannedUntap; }
  setPlannedUntap(untap) { this.plannedUntap = untap || null; }

  /** 盤面の良さ。 */
  value(state, playerId, myTurn, placed) {
    const { w1, b1, w2, b2, w3, b3 } = this.net;
    const h1 = this.h1;
    h1.set(b1);
    const add = (i, v) => { for (let j = 0, at = i * H1; j < H1; j++, at++) h1[j] += v * w1[at]; };
    const baseVp = executor.withReadOnlyOwnedCache(() => extract(this.features, state, this.index, playerId, myTurn, placed, add));
    for (let j = 0; j < H1; j++) if (h1[j] < 0) h1[j] *= 0.01;
    let rank = b3[0];
    let gain = b3[1];
    for (let k = 0; k < H2; k++) {
      let a = b2[k];
      for (let j = 0, at = k * H1; j < H1; j++, at++) a += w2[at] * h1[j];
      if (a < 0) a *= 0.01;
      rank += w3[k] * a;
      gain += w3[H2 + k] * a;
    }
    return rank + SCORE_WEIGHT * (gain + baseVp / 20);
  }

  /** 見えない物(山札の順・これから振るダイス)を混ぜた写し。めくれるカードを先に知って打たないように。 */
  #hideUnknown(state, seed) {
    const r = rng.createRng(seed);
    const s = cloneState({ ...state, log: [], progressLog: [], undoCheckpoint: null });
    const pile = (id, f) => { if (s.shops[id]) s.shops[id].drawPile = f(s.shops[id].drawPile); };
    pile('M', (p) => rng.shuffle(r, p));
    pile('NORMAL', (p) => rng.shuffle(r, p));
    // 特別ショップの山は「2Rの札 → 3Rの札 → 強化モニュメント」の順と分かっているので、その中だけ混ぜる
    pile('SPECIAL', (p) => {
      const isM = (f) => f[0] === 'M';
      const early = (f) => !isM(f) && board.specialShopMinRound(f) === 2;
      return [p.filter(early), p.filter((f) => !isM(f) && !early(f)), p.filter(isM)].flatMap((part) => rng.shuffle(r, part));
    });
    if (Array.isArray(s.extraMonumentPool)) s.extraMonumentPool = rng.shuffle(r, s.extraMonumentPool);
    s.rng.state = Math.floor(rng.next(r) * 4294967296) >>> 0;
    return s;
  }

  selectMove(state, playerId, context = {}) {
    let move = null;
    try { move = this.pickMove(state, playerId, !!context.hasPlacedDieThisTurn, context.seed); } catch (e) { console.warn('LV鬼の計算に失敗:', e); }
    return move || (this.fallback ? this.fallback.selectMove(state, playerId, context) : null);
  }

  pickMove(state, playerId, hasPlaced, seed = (state.rng.state ^ 0x5bd1e995) >>> 0) {
    const hidden = cloneStateCow(this.#hideUnknown(state, seed));
    let best = null;
    let bestValue = -Infinity;
    for (const move of oniMoves(hidden, this.index, playerId, hasPlaced)) {
      const clone = cloneStateCow(hidden);
      if (!applyInPlace(clone, this.index, move).success) continue;
      const v = this.value(clone, playerId, move.type !== 'END_TURN', hasPlaced || PLACING.has(move.type));
      if (v > bestValue) { bestValue = v; best = move; }
    }
    return best;
  }

  /** アンタップするカード: 1枚ずつ、足すと一番良くなる物を選ぶ。 */
  chooseUntapChoice(state, playerId) {
    const choice = (state.pendingChoices || []).find((c) => c.playerId === playerId && c.kind === 'UNTAP_CHOICE');
    if (!choice) return [];
    const { candidates, count, weights } = choice.context;
    const weightOf = (id) => (weights && weights[id] !== undefined ? weights[id] : 1);
    const picked = [];
    let used = 0;
    for (;;) {
      let best = null;
      let bestValue = -Infinity;
      for (const id of candidates) {
        if (picked.includes(id) || used + weightOf(id) > count) continue;
        const clone = cloneState(state);
        if (!executor.resolveUntapChoice(clone, playerId, [...picked, id]).success) continue;
        const v = this.value(clone, playerId, true, false);
        if (v > bestValue) { bestValue = v; best = id; }
      }
      if (best === null) return picked;
      picked.push(best);
      used += weightOf(best);
    }
  }

  /** 性格の面を選んで最初の資源をもらった盤面の良さ。選べない面なら -Infinity。 */
  #valueWithFace(state, playerId, face) {
    const player = state.players.find((p) => p.id === playerId);
    if ((state.lockedFaceIds || []).includes(`${player.conPhysicalId}${face}`)) return -Infinity;
    const clone = cloneState(state);
    const r = setup.chooseConFace(clone, this.index, playerId, face);
    if (r && r.success === false) return -Infinity;
    setup.receiveInitialResources(clone, this.index, playerId);
    return this.value(clone, playerId, false, false);
  }

  pickJob(state, playerId, excluded = []) {
    let best = null;
    let bestValue = -Infinity;
    for (const job of state.jobPool) {
      if (excluded.includes(job)) continue;
      const clone = cloneState(state);
      const r = setup.chooseJob(clone, this.index, playerId, job);
      if (r && r.success === false) continue;
      const v = Math.max(this.#valueWithFace(clone, playerId, 'A'), this.#valueWithFace(clone, playerId, 'B'));
      if (v > bestValue || best === null) { bestValue = v; best = job; }
    }
    return best;
  }

  pickConFace(state, playerId) {
    return this.#valueWithFace(state, playerId, 'B') > this.#valueWithFace(state, playerId, 'A') ? 'B' : 'A';
  }
}

module.exports = { OniPlayer, oniMoves };

})();
