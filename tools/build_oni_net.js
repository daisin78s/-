// AI LV鬼の重み (src/ai/oni-net-data.js) を、ローマ攻略AI の学習結果(.bin)から作る。
// 使い方: node tools/build_oni_net.js <学習結果.bin> <学習した時の game.json>
//   .bin: int32 x4 {0x524F4D41, 入力の数, 128, 32}, int64 試合数, float32 の重み (ローマ攻略AI/engine/net.cpp の Net::save)
//   重みは128個ごとに倍率を付けた16ビットの整数にして小さくする(ずれは最大でもその中の一番大きい重みの 1/65534)。
'use strict';
const fs = require('fs');
const path = require('path');

const [, , binPath, gameJsonPath] = process.argv;
if (!binPath || !gameJsonPath) { console.error('使い方: node tools/build_oni_net.js <学習結果.bin> <学習した時の game.json>'); process.exit(2); }
const BLOCK = 128;
const bin = fs.readFileSync(binPath);
if (bin.readInt32LE(0) !== 0x524F4D41 || bin.readInt32LE(8) !== 128 || bin.readInt32LE(12) !== 32) throw new Error('学習結果の形が違う');
const nIn = bin.readInt32LE(4);
const games = Number(bin.readBigInt64LE(16));
const count = (bin.length - 24) / 4;

const parts = [];
for (let start = 0; start < count; start += BLOCK) {
  const n = Math.min(BLOCK, count - start);
  const values = Array.from({ length: n }, (_, i) => bin.readFloatLE(24 + (start + i) * 4));
  const scale = Math.max(...values.map(Math.abs)) / 32767 || 1;
  const buf = Buffer.alloc(4 + n * 2);
  buf.writeFloatLE(scale, 0);
  values.forEach((v, i) => buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v / scale))), 4 + i * 2));
  parts.push(buf);
}

// 番号の並び (engine/net.cpp の FeatureMap と同じ順)
const raw = JSON.parse(fs.readFileSync(gameJsonPath, 'utf8'));
const ids = (...sheets) => [...new Set(sheets.flatMap((s) => raw[s].map((r) => r.ID)).filter(Boolean))];
const lists = { face: ids('A', 'B', 'C', 'M', 'CON', 'JOB'), area: ids('AREA'), quest: ids('QST'), map: ids('MAP') };

const data = { source: path.basename(binPath), games, nIn, count, block: BLOCK, lists, weights: Buffer.concat(parts).toString('base64') };
const out = path.join(__dirname, '..', 'src', 'ai', 'oni-net-data.js');
fs.writeFileSync(out, `(function () {\n// AI LV鬼が覚えた重み。tools/build_oni_net.js が作る(手で書き換えない)。\nmodule.exports = ${JSON.stringify(data)};\n})();\n`);
console.log(`${out}: 入力${nIn} 重み${count} 学習${games}試合 ${(fs.statSync(out).size / 1024).toFixed(0)}KB`);
