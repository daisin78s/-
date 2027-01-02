// AI LV鬼 1人 対 AI LV3 3人 の対戦 (2027-01-02)。LV3 は画面と同じ設定(考えるのは1手2秒まで・4Rは読み切り)。
// 使い方: node tools/oni_vs_lv3.js [試合数=200] [同時に動かす数=10] [結果ファイル=output/oni_vs_lv3.jsonl]
//   席は1試合ごとに回す。1試合終わるごとに結果ファイルへ1行書くので、途中で止めても残る(続きからは始めない)。
'use strict';
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const SEATS = ['P1', 'P2', 'P3', 'P4'];
const PLACING = ['PLACE_DIE', 'PLACE_WILDCARD_DIE', 'PLACE_DICE_GROUP', 'PASS_DIE'];

function runWorker() {
  const src = (m) => require(path.join(__dirname, '..', 'src', m));
  const executor = src('executor');
  const turnFlow = src('turn-flow');
  const setup = src('setup');
  const scoring = src('scoring');
  const { applyInPlace, Simulator } = src('ai/simulator');
  const { AIPlayer } = src('ai/ai-player');
  const { Evaluator } = src('ai/evaluator');
  const { MoveGenerator } = src('ai/move-generator');
  const { OniPlayer } = src('ai/oni-player');
  const { buildEvalTable } = src('ai/eval-table');
  const { buildResourceSynergyTable } = src('ai/resource-card-synergy');
  const { buildConJobSynergyTable } = src('ai/con-job-synergy');
  const { pickResourceCards } = src('ai/smart-onboarding');
  const { setupGame, driveSmartOnboarding } = src('ai/game-runner');
  const { getLevel } = src('ai/levels');
  const dataLoader = src('data-loader');
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'game.json'), 'utf8'));
  const index = dataLoader.buildDataIndex(raw);
  const level = getLevel('LV3');
  const evaluator = new Evaluator(index, buildEvalTable(raw), level.evaluatorOptions);
  const simulator = new Simulator();
  const moveGenerator = new MoveGenerator(level.moveGeneratorOptions);
  const plainGenerator = new MoveGenerator();
  const resourceTable = buildResourceSynergyTable(raw);
  const jobTable = buildConJobSynergyTable(raw);
  const oni = new OniPlayer(index, src('ai/oni-net-data'));
  const ms = { oni: [0, 0, 0], lv3: [0, 0, 0] }; // 合計, 手の数, 最大

  parentPort.on('message', (g) => {
    const oniSeat = SEATS[(g - 1) % 4];
    const state = setupGame(`oni-vs-${g}`, SEATS, index, evaluator, (ids, st, idx, p) => pickResourceCards(ids, st, idx, resourceTable, p.conPhysicalId));
    const ais = Object.fromEntries(state.players.map((p) => [p.id, p.id === oniSeat ? oni
      : new AIPlayer(index, moveGenerator, evaluator, simulator, { ...level.aiOptions, maxDecisionTimeMs: 2000, endgameSearchMs: 2000 })]));
    const untap = (pid, placed) => {
      if (state.pendingChoices.some((c) => c.playerId === pid && c.kind === 'UNTAP_CHOICE')) executor.resolveUntapChoice(state, pid, ais[pid].chooseUntapChoice(state, pid, placed));
    };
    let problem = null;
    turnFlow.startRound(state);
    for (let guard = 0; state.phase !== 'GAME_END' && guard < 2000 && !problem; guard++) {
      const next = turnFlow.getNextTurn(state);
      if (next.type === 'ROUND_OVER') { turnFlow.endRound(state, index); if (state.phase !== 'GAME_END') turnFlow.startRound(state); continue; }
      const pid = next.playerId;
      if (next.type === 'ONBOARDING_NEEDED') {
        if (pid === oniSeat) {
          setup.chooseJob(state, index, pid, oni.pickJob(state, pid));
          setup.chooseConFace(state, index, pid, oni.pickConFace(state, pid));
          setup.receiveInitialResources(state, index, pid);
          untap(pid, false);
        } else driveSmartOnboarding(state, index, pid, jobTable, plainGenerator, simulator);
        continue;
      }
      let placed = false;
      untap(pid, placed);
      for (let k = 0; ; k++) {
        const t0 = performance.now();
        const move = ais[pid].selectMove(state, pid, { hasPlacedDieThisTurn: placed });
        const dt = performance.now() - t0;
        const stat = pid === oniSeat ? ms.oni : ms.lv3;
        stat[0] += dt; stat[1]++; stat[2] = Math.max(stat[2], dt);
        const result = move && applyInPlace(state, index, move);
        if (!result || !result.success || k >= 60) { problem = `${pid} R${state.round} ${JSON.stringify(move)} ${result && result.reason}`; break; }
        placed = placed || PLACING.includes(move.type);
        untap(pid, placed);
        if (move.type === 'END_TURN') break;
      }
    }
    if (problem || state.phase !== 'GAME_END') { parentPort.postMessage({ game: g, problem: problem || '終わらなかった' }); return; }
    const ranks = scoring.rankPlayers(state, index);
    const me = state.players.find((p) => p.id === oniSeat);
    parentPort.postMessage({
      game: g, oniSeat, rank: ranks.findIndex((r) => r.playerId === oniSeat) + 1,
      score: ranks.find((r) => r.playerId === oniSeat).score, others: ranks.filter((r) => r.playerId !== oniSeat).map((r) => r.score),
      job: me.jobCardId, con: `${me.conPhysicalId}${me.conFace}`, ms,
    });
  });
}

function runMain() {
  const total = Number(process.argv[2] || 200);
  const parallel = Math.min(total, Number(process.argv[3] || 10));
  const outPath = process.argv[4] || path.join(__dirname, '..', 'output', 'oni_vs_lv3.jsonl');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, '');
  const done = [];
  const problems = [];
  const time = new Map();
  let nextGame = 1;
  const report = () => {
    const n = done.length;
    const avg = (f) => done.reduce((s, r) => s + f(r), 0) / Math.max(1, n);
    const rank = avg((r) => r.rank);
    const se = Math.sqrt(avg((r) => (r.rank - rank) ** 2) / Math.max(1, n));
    const places = [1, 2, 3, 4].map((k) => `${k}位${(100 * avg((r) => r.rank === k)).toFixed(0)}%`).join(' ');
    const t = [...time.values()];
    const speed = (k) => `平均${(t.reduce((s, m) => s + m[k][0], 0) / Math.max(1, t.reduce((s, m) => s + m[k][1], 0))).toFixed(0)}ms 最大${Math.max(0, ...t.map((m) => m[k][2])).toFixed(0)}ms`;
    console.log(`${n}試合 LV鬼の平均順位 ${rank.toFixed(2)}±${(1.96 * se).toFixed(2)} (${places}) 平均点 ${avg((r) => r.score).toFixed(1)} / LV3 ${avg((r) => r.others.reduce((a, b) => a + b, 0) / 3).toFixed(1)}  1手 LV鬼 ${speed('oni')} / LV3 ${speed('lv3')}  失敗${problems.length}`);
  };
  for (let i = 0; i < parallel; i++) {
    const w = new Worker(__filename, { workerData: { run: true } });
    const give = () => { if (nextGame <= total) w.postMessage(nextGame++); else w.terminate(); };
    w.on('message', (r) => {
      if (r.ms) { time.set(i, r.ms); delete r.ms; }
      fs.appendFileSync(outPath, `${JSON.stringify(r)}\n`);
      if (r.problem) { problems.push(r); console.log('止まった試合', JSON.stringify(r)); } else done.push(r);
      if ((done.length + problems.length) % 20 === 0 || done.length + problems.length === total) report();
      give();
    });
    w.on('error', (e) => { console.error(e); process.exitCode = 1; });
    give();
  }
}

if (isMainThread) runMain(); else if (workerData && workerData.run) runWorker();
