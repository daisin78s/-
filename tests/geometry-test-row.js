// 昔の幾何学(ダイス目+2のタップ)のテスト用の行 (2026-12-22)。幾何学(B003A/B)のタップはモニュメントの必要ダイス目を下げる効果に
// なり(per user「幾何学変えたい エクセル見て」)、CHANGE_DIE_VALUE(SELF+n)を使うカードはもう無い。その仕組みは残っているので、
// 昔の幾何学LV1の行を別の番号(B903A)でテストの中だけに足して確かめ続ける。ゲームのデータには入れない。
'use strict';
const OLD_GEOMETRY_TEST_ID = 'B903A';
const OLD_GEOMETRY_TEST_ROW = {
  ID: OLD_GEOMETRY_TEST_ID, NAME: '旧幾何学LV1', DICE: '', COST: '2B', VP: 0, LEVEL: 1, ONCE: 'ADD(wD)',
  TAP: 'CHANGE_DIE_VALUE(SELF+2)', PASSIVE: '', TURNEND: '', START_ORDER: '', AUTO: '',
  INST: '未配置の自分のダイス１個またはカードのダイス目を「+2」する',
};
/** raw(loadGameDataの結果)に昔の幾何学の行を足して返す(buildDataIndexの前に呼ぶ)。 */
function withOldGeometryTestRow(raw) {
  if (!raw.B.some((r) => r.ID === OLD_GEOMETRY_TEST_ID)) raw.B.push({ ...OLD_GEOMETRY_TEST_ROW });
  return raw;
}
module.exports = { OLD_GEOMETRY_TEST_ID, withOldGeometryTestRow };
