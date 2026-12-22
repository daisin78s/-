// 宮廷人のテスト用の行 (2026-12-22)。宮廷人の番号JOB010は建築家になり(per user「宮廷人の代わりに建築家入れました」→「宮廷人の番号を使う」)、
// 宮廷人のカードはもう無い。ダイスの目を変えて軽減をもらうタップ(MONUMENT_CHANGE_DIE_VALUE など)の仕組みは残っているので、
// 昔の宮廷人の行を別の番号(JOB910)でテストの中だけに足して、その仕組みを確かめ続ける。ゲームのデータには入れない。
'use strict';
const COURTIER_TEST_ID = 'JOB910';
const COURTIER_TEST_ROW = {
  ID: COURTIER_TEST_ID, NAME: '宮廷人', DICE: '', COST: '', VP: '', ONCE: '',
  TAP: 'ADD(BZ);MONUMENT_CHANGE_DIE_VALUE(SELF+4);BLOCK_BUILD(A,THIS_TURN);BLOCK_BUILD(B,THIS_TURN);BLOCK_BUILD(C,THIS_TURN)',
  PASSIVE: '', TURNEND: 'UNTAP()', START_ORDER: '', AUTO: 'A',
  INST: 'タップすると１資源軽減を得る\nこのターン自分のダイス目１個を+4する\nこのターン通常カードと強化カードを建築できない\n毎ターンアンタップする',
};
/** raw(loadGameDataの結果)に宮廷人の行を足して返す(buildDataIndexの前に呼ぶ)。 */
function withCourtierTestRow(raw) {
  if (!raw.JOB.some((r) => r.ID === COURTIER_TEST_ID)) raw.JOB.push({ ...COURTIER_TEST_ROW });
  return raw;
}
module.exports = { COURTIER_TEST_ID, withCourtierTestRow };
