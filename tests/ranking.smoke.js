// ウィークリーのランキング: 同じ人・同じ性格・同じジョブは一番高い1つだけ (2026-12-21、ranking.js)。
'use strict';
let docs = [];
const calls = [];
const sorted = (cat, week) => docs.filter((d) => d.cat === cat && (week === undefined || d.weekId === week)).sort((a, b) => b.totalScore - a.totalScore);
global.window = { OnlineSync: {
  listRanking: async (cat, week) => sorted(cat, week).slice(0, 50),
  listAllRankingSorted: async (cat, week) => sorted(cat, week),
  saveRankingEntry: async (id, e, cat) => { docs.push({ ...e, id, cat }); },
  deleteRankingEntry: async (id) => { docs = docs.filter((d) => d.id !== id); },
  saveReplay: async (id) => { calls.push(id); }, deleteReplay: async () => {},
} };
require('../ranking.js');
const R = global.window.RankingStorage;
let passed = 0, failed = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++; else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok ? '' : ` expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`}`);
}
const E = (name, con, job, totalScore, category = 'weekly') => ({ name, conFaceId: con, jobCardId: job, totalScore, category, ...(category === 'weekly' ? { weekId: 'W1' } : {}) });
const scores = async (cat, week) => (await R.list(cat, week)).map((e) => `${e.name}${e.totalScore}`);
(async () => {
  check('初めての組み合わせは前の最高なし', (await R.save(E('A', 'c1', 'j1', 70), [])).previousBest, null);
  check('更新した時は前の最高が分かる', (await R.save(E('A', 'c1', 'j1', 80), [])).previousBest.totalScore, 70);
  check('前の最高は保存しない', docs.some((d) => 'previousBest' in d), false);
  check('高い記録に入れ替わる', await scores('weekly', 'W1'), ['A80']);
  const n = calls.length;
  const dup = await R.save(E('A', 'c1', 'j1', 75), []);
  check('低い記録は登録しない', [dup.duplicateOf.totalScore, calls.length, docs.length], [80, n, 2]);
  check('同じ点も登録しない', !!(await R.save(E('A', 'c1', 'j1', 80), [])).duplicateOf, true);
  await R.save(E('A', 'c1', 'j2', 60), []);
  await R.save(E('A', 'c2', 'j1', 50), []);
  await R.save(E('B', 'c1', 'j1', 40), []);
  check('ジョブ・性格・人のどれかが違えば別の記録', await scores('weekly', 'W1'), ['A80', 'A60', 'A50', 'B40']);
  check('別の週は混ざらない', (await R.save({ ...E('A', 'c1', 'j1', 10), weekId: 'W2' }, [])).duplicateOf, undefined);
  await R.save(E('A', 'c1', 'j1', 70, 'ultimate'), []);
  await R.save(E('A', 'c1', 'j1', 60, 'ultimate'), []);
  check('ローカルは今まで通り全部出る', await scores('ultimate'), ['A70', 'A60']);
  const realList = global.window.OnlineSync.listRanking;
  let reads = 0;
  global.window.OnlineSync.listRanking = (...args) => { reads++; return realList(...args); };
  await R.list('standard'); await R.list('standard');
  check('1分以内の一覧は読み直さない', reads, 1);
  await R.save(E('Z', 'c1', 'j1', 5, 'standard'), []);
  check('登録した後はすぐ読み直す', [await scores('standard'), reads], [['Z5'], 2]);
  await R.deleteOne(docs.find((d) => d.name === 'Z').id, 'standard');
  check('削除した後もすぐ読み直す', [await scores('standard'), reads], [[], 3]);
  for (let i = 0; i < 50; i++) await R.save(E(`P${i}`, 'c1', 'j1', 100 + i), []);
  const list = await R.list('weekly', 'W1');
  check('まとめた後で50件', [list.length, new Set(list.map((e) => e.name)).size], [50, 50]);
  check('外れた組み合わせは隠れた低い記録も消える', docs.filter((d) => d.weekId === 'W1' && d.name === 'A').length, 0);
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})();
