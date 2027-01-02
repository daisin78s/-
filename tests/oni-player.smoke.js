// AI LV鬼 (src/ai/oni-player.js) の確かめ: 重みが今のデータで読めること、打てる手だけを選んで最後まで打てること、
// 同じ盤面なら同じ手を選ぶこと、考えても盤面が変わらないこと、選べない性格の面を選ばないこと。
'use strict';
const fs = require('fs');
const path = require('path');
const { buildDataIndex } = require('../src/data-loader');
const setup = require('../src/setup');
const turnFlow = require('../src/turn-flow');
const executor = require('../src/executor');
const { setupGame } = require('../src/ai/game-runner');
const { applyInPlace } = require('../src/ai/simulator');
const { OniPlayer, oniMoves } = require('../src/ai/oni-player');
const netData = require('../src/ai/oni-net-data');

let passed = 0;
let failed = 0;
function check(label, actual, expected) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { passed++; return; }
  failed++;
  console.log(`FAIL ${label}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`);
}

const index = buildDataIndex(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'game.json'), 'utf8')));
const oni = new OniPlayer(index, netData);
const SEATS = ['P1', 'P2', 'P3', 'P4'];
const PLACING = ['PLACE_DIE', 'PLACE_WILDCARD_DIE', 'PLACE_DICE_GROUP', 'PASS_DIE'];

// 今のカードを全部知っているか(増えたカードがあれば、学習し直して tools/build_oni_net.js を動かす合図)
const known = new Set(netData.lists.face);
const unknown = ['A', 'B', 'C', 'M', 'CON', 'JOB'].flatMap((s) => index.raw[s].map((r) => r.ID)).filter((id) => id && !known.has(id));
if (unknown.length > 0) console.log(`注意: LV鬼が知らないカード ${unknown.join(',')} (学習し直すまで無い物として打つ)`);

for (const seed of ['oni-smoke-1', 'oni-smoke-2', 'oni-smoke-3']) {
  const state = setupGame(seed, SEATS, index);
  let illegal = 0;
  let changed = 0;
  let unstable = 0;
  const untap = (pid) => {
    if (!state.pendingChoices.some((c) => c.playerId === pid && c.kind === 'UNTAP_CHOICE')) return;
    if (!executor.resolveUntapChoice(state, pid, oni.chooseUntapChoice(state, pid)).success) illegal++;
  };
  turnFlow.startRound(state);
  for (let guard = 0; state.phase !== 'GAME_END' && guard < 400 && illegal === 0; guard++) {
    const next = turnFlow.getNextTurn(state);
    if (next.type === 'ROUND_OVER') { turnFlow.endRound(state, index); if (state.phase !== 'GAME_END') turnFlow.startRound(state); continue; }
    const pid = next.playerId;
    if (next.type === 'ONBOARDING_NEEDED') {
      const conB = `${state.players.find((p) => p.id === pid).conPhysicalId}B`;
      state.lockedFaceIds = [conB];
      check(`${seed} ${pid}: 選べない裏面は選ばない`, oni.pickConFace(state, pid), 'A');
      state.lockedFaceIds = [];
      const job = oni.pickJob(state, pid);
      check(`${seed} ${pid}: 場にあるジョブを選ぶ`, state.jobPool.includes(job), true);
      check(`${seed} ${pid}: 除いたジョブは選ばない`, oni.pickJob(state, pid, [job]) !== job, true);
      setup.chooseJob(state, index, pid, job);
      setup.chooseConFace(state, index, pid, oni.pickConFace(state, pid));
      setup.receiveInitialResources(state, index, pid);
      untap(pid);
      continue;
    }
    let placed = false;
    untap(pid);
    for (let k = 0; k < 60; k++) {
      const before = JSON.stringify(state);
      const move = oni.selectMove(state, pid, { hasPlacedDieThisTurn: placed });
      if (JSON.stringify(state) !== before) changed++;
      if (k === 0 && JSON.stringify(oni.selectMove(state, pid, { hasPlacedDieThisTurn: placed })) !== JSON.stringify(move)) unstable++;
      if (!move || !applyInPlace(state, index, move).success) { illegal++; break; }
      placed = placed || PLACING.includes(move.type);
      untap(pid);
      if (move.type === 'END_TURN') break;
    }
  }
  check(`${seed}: 打てない手を選ばない`, illegal, 0);
  check(`${seed}: 考えても盤面が変わらない`, changed, 0);
  check(`${seed}: 同じ盤面なら同じ手`, unstable, 0);
  check(`${seed}: 最後まで打てる`, state.phase, 'GAME_END');
}

// 手が選べない時はLV3(fallback)に任せる
const stub = { selectMove: () => ({ type: 'STUB' }) };
const empty = setupGame('oni-smoke-fallback', SEATS, index);
check('手が無い時はfallbackの手', new OniPlayer(index, netData, stub).selectMove(empty, 'NOBODY', {}), { type: 'STUB' });
check('いない人の手は無い', oniMoves(empty, index, 'NOBODY', false), []);

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
