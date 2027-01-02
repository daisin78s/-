/**
 * RomaAPI -- 外のAI(Claudeのプラグインなど)がこのゲームを打つための窓口 (2026-12-12, per user
 * 「https://github.com/alfsandes/dise-wp-plugin このプラグインで AIがプレイしやすいようにできますか？」→ 案1
 * 「AI向けの決まった窓口」+「一般の人には見えないようにしたい」)。
 *
 * ・画面には何も出さない。ページでJavaScriptを実行できる人(ブラウザを操作するAI)だけが使う。
 * ・ローカル対戦だけ(オンライン・ストーリー・チュートリアル・ウィークリー・リプレイ中は使えない)。
 * ・RomaAPI.setSeats で席を「外部AI」(EXTERNAL)にすると、その席はAIの席と同じ道で進み、手を選ぶ所だけが
 *   RomaAPI.play で外から来た手になる(main.jsのisExternalSeat/externalDecisions参照)。手が来るまで待つ。
 * ・外部AIの席がある試合は、ランキング・実績に入れない。
 * ・この窓口の形(関数の名前・返す物)は、ゲームの中の作りが変わっても変えない。変える時は version を上げる。
 *
 * main.js のグローバル(STATE/INDEX/playerRoles/driveOneAiStep/resolveAiTurnContextRaw/aiMoveGenerator/aiSimulator
 * など)を使うので、main.js の後に読み込む。
 */
(function () {
  'use strict';

  const API_VERSION = 1;
  const SEATS = ['P1', 'P2', 'P3', 'P4'];
  const ROLES = ['EXTERNAL', 'HUMAN', 'AI_LV1', 'AI_LV2', 'AI_LV3', 'AI_ONI'];
  const RES_NAMES = { K: '〇(食料)', A: '赤〇', B: '青〇', C: '黄〇', Z: '人脈', BZ: '割引', VP: 'VP' };

  function blockedReason() {
    if (typeof onlineRoomCode !== 'undefined' && onlineRoomCode) return 'オンライン対戦では使えません';
    if (typeof storyRun !== 'undefined' && storyRun) return 'ストーリーでは使えません';
    if (typeof tutorialModeActive !== 'undefined' && tutorialModeActive) return 'チュートリアルでは使えません';
    if (typeof weeklyChallengeActive !== 'undefined' && weeklyChallengeActive) return 'ウィークリーチャレンジでは使えません';
    if (typeof replayMode !== 'undefined' && replayMode) return 'リプレイ中は使えません';
    if (typeof STATE === 'undefined' || !STATE) return 'ゲームが始まっていません';
    return null;
  }

  // ---- 名前 ----
  function cardRow(faceId) {
    const e = INDEX.byId.get(faceId);
    return e ? e.row : null;
  }
  function cardName(faceId) {
    const r = cardRow(faceId);
    return (r && r.NAME) || faceId;
  }
  function areaRowOf(map) {
    return (INDEX.raw.AREA || []).find((a) => a.ID === map.currentAreaId) || {};
  }
  function mapName(mapId) {
    const m = STATE.maps[mapId];
    return m ? (areaRowOf(m).NAME || mapId) : mapId;
  }
  function player(pid) { return STATE.players.find((p) => p.id === pid); }
  function dieText(die, pid) {
    if (!die) return '?';
    const ownerId = pid || (STATE.players.find((p) => p.dice.includes(die)) || {}).id;
    let wild = false;
    try { wild = boardMod.isDieWildcard(STATE, INDEX, ownerId, die); } catch (e) { wild = false; }
    return (die.kind === 'WHITE' ? '白' : '') + (wild ? '☆' : String(die.value));
  }
  function dieOf(pid, dieId) {
    const p = player(pid);
    return p ? p.dice.find((d) => d.id === dieId) : null;
  }
  function effectText(faceId) {
    const r = cardRow(faceId) || {};
    return ['ONCE', 'TAP', 'PASSIVE', 'TURNEND'].filter((k) => r[k]).map((k) => `${k}:${r[k]}`).join(' ');
  }
  function instText(faceId) {
    const r = cardRow(faceId) || {};
    return r.INST ? String(r.INST) : '';
  }
  function buildText(key) {
    if (!key) return '';
    const s = String(key);
    if (s.startsWith('U:')) return `${cardName(s.slice(2))}にLVアップ`;
    return `${cardName(s)}を取る`;
  }

  // ---- 盤面 ----
  function state() {
    const blocked = blockedReason();
    if (blocked) return { error: blocked };
    const s = STATE;
    const score = {};
    try { for (const r of scoringMod.rankPlayers(s, INDEX)) score[r.playerId] = r.score; } catch (e) { /* 途中は無いこともある */ }
    const owner = {};
    for (const p of s.players) for (const d of p.dice) owner[d.id] = `${p.id}:${dieText(d)}`;
    const players = s.players.map((p) => ({
      id: p.id,
      name: p.name,
      seat: playerRoles.get(p.id),
      job: p.jobCardId ? { id: p.jobCardId, name: cardName(p.jobCardId), effect: effectText(p.jobCardId), inst: instText(p.jobCardId) } : null,
      con: p.conPhysicalId && p.conFace ? { id: `${p.conPhysicalId}${p.conFace}`, name: cardName(`${p.conPhysicalId}${p.conFace}`), effect: effectText(`${p.conPhysicalId}${p.conFace}`), inst: instText(`${p.conPhysicalId}${p.conFace}`) } : null,
      resources: { ...p.resources },
      score: score[p.id],
      dice: p.dice.map((d) => ({ id: d.id, text: dieText(d), placedAt: d.placedMapId ? mapName(d.placedMapId) : null, passed: !!d.passed })),
      cards: p.ownedCardPhysicalIds.filter((id) => !/^(R|JOB|CON)/.test(id) && s.cards[id]).map((id) => {
        const c = s.cards[id];
        const r = cardRow(c.currentFaceId) || {};
        return { id, face: c.currentFaceId, name: r.NAME || c.currentFaceId, tapped: !!c.tapped, vp: r.VP || 0, effect: effectText(c.currentFaceId), inst: instText(c.currentFaceId) };
      }),
    }));
    const maps = Object.values(s.maps).map((m) => {
      const a = areaRowOf(m);
      const slots = [1, 2, 3, 4, 5, 6].map((i) => a[`SLOT${i}`]).filter((x) => x !== undefined && x !== '' && x !== 'NONE');
      return {
        mapId: m.mapId,
        area: a.NAME || m.currentAreaId,
        action: a.ACTION || '',
        fee: a.fee || '',
        owner: m.feeOwnerId || null,
        storedFee: m.accumulatedFee || 0,
        slots: slots.map((kind, i) => ({ kind: String(kind), dice: (m.slots[i] || []).map((x) => owner[x && (x.dieId || x.id)] || '?') })),
      };
    });
    const shops = {};
    for (const [group, shop] of Object.entries(s.shops)) {
      shops[group] = Object.entries(shop.slots).map(([slotId, faceId]) => {
        if (!faceId) return { slot: slotId, card: null };
        const r = cardRow(faceId) || {};
        const sr = (INDEX.raw.SHOP || []).find((x) => x.ID === slotId) || {};
        return { slot: slotId, card: faceId, name: r.NAME || faceId, cost: r.COST || '', vp: r.VP || 0, dice: r.DICE || (sr.DICE_MIN !== '' && sr.DICE_MIN !== undefined ? `${sr.DICE_MIN}-${sr.DICE_MAX}` : ''), effect: effectText(faceId), inst: instText(faceId) };
      });
    }
    const quests = Object.keys(s.quests || {}).map((q) => {
      const r = (INDEX.raw.QST || []).find((x) => x.ID === q) || {};
      return { id: q, name: r.NAME || q, icon: r['アイコン'] || '', goal: r.GOAL || '' };
    });
    return {
      version: API_VERSION,
      appVersion: typeof appVersionLabel === 'function' ? appVersionLabel() : undefined,
      phase: s.phase,
      round: s.round,
      turnOrder: s.turnOrder,
      waitingFor: waitingFor(),
      players,
      maps,
      shops,
      quests,
      jobPool: (s.jobPool || []).map((id) => ({ id, name: cardName(id), effect: effectText(id), inst: instText(id) })),
      resourceNames: RES_NAMES,
    };
  }

  /** 今、外部AIの席のうち誰が選ぶ番か(無ければnull)。 */
  function waitingFor() {
    for (const pid of SEATS) if (pending(pid)) return pid;
    return null;
  }

  // ---- 今選ぶこと ----
  /** pidが今選ぶこと {kind, ...} か null。kind: RESOURCE_CARDS / JOB / JOB_REPLACEMENT / CON / UNTAP / TURN */
  function pending(pid) {
    if (blockedReason() || !isExternalSeat(pid)) return null;
    if (typeof pendingBuildChoice !== 'undefined' && pendingBuildChoice) return null;
    const s = STATE;
    const res = s.pendingChoices.find((c) => c.kind === 'SELECT_RESOURCE_CARDS' && c.playerId === pid);
    if (res) return { kind: 'RESOURCE_CARDS', choice: res };
    const untap = s.pendingChoices.find((c) => c.kind === 'UNTAP_CHOICE' && c.playerId === pid);
    if (untap) return { kind: 'UNTAP', choice: untap };
    const ctx = resolveAiTurnContextRaw(s);
    if (!ctx || aiContextPlayerId(ctx) !== pid) return null;
    if (ctx.type === 'ONBOARDING') {
      const repl = s.pendingChoices.find((c) => c.playerId === pid && c.kind === 'PICK_JOB_REPLACEMENT');
      if (repl) return { kind: 'JOB_REPLACEMENT', choice: repl };
      if (!ctx.player.jobCardId) return { kind: 'JOB' };
      return { kind: 'CON' };
    }
    if (ctx.type === 'TURN') return { kind: 'TURN', hasPlacedDieThisTurn: !!ctx.hasPlacedDieThisTurn };
    return null;
  }

  function combinations(items, k) {
    const out = [];
    const rec = (start, acc) => {
      if (acc.length === k) { out.push(acc.slice()); return; }
      for (let i = start; i < items.length; i++) { acc.push(items[i]); rec(i + 1, acc); acc.pop(); }
    };
    rec(0, []);
    return out;
  }

  function describeMove(pid, m) {
    const parts = [];
    if (m.preConvert) parts.push(`先に${Object.entries(m.preConvert).map(([r, n]) => `${RES_NAMES[r] || r}${n}個`).join('・')}を〇に替えて`);
    if (m.preTap) parts.push(`先に${cardName(STATE.cards[m.preTap.physicalId] ? STATE.cards[m.preTap.physicalId].currentFaceId : m.preTap.physicalId)}をタップして`);
    const card = m.physicalId && STATE.cards[m.physicalId] ? cardName(STATE.cards[m.physicalId].currentFaceId) : m.physicalId;
    switch (m.type) {
      case 'PLACE_DIE':
      case 'PLACE_WILDCARD_DIE':
        parts.push(`ダイス${dieText(dieOf(pid, m.dieId))}を${mapName(m.mapId)}の${(m.slotIndex || 0) + 1}番目の枠に置く`);
        break;
      case 'PLACE_DICE_GROUP':
        parts.push(`ダイス${(m.dieIds || []).map((id) => dieText(dieOf(pid, id))).join('と')}をまとめて${mapName(m.mapId)}に置く`);
        break;
      case 'PASS_DIE':
        parts.push(`ダイス${dieText(dieOf(pid, m.dieId))}をパスする`);
        break;
      case 'BARE_TAP':
        parts.push(`${card}をタップする`);
        if (m.chosenDieId) parts.push(`(ダイス${dieText(dieOf(pid, m.chosenDieId))}${m.chosenValue !== undefined ? `を${m.chosenValue}に` : ''}${m.chosenDelta !== undefined ? `を${m.chosenDelta > 0 ? '+' : ''}${m.chosenDelta}` : ''})`);
        if (m.chosenCardPhysicalId && STATE.cards[m.chosenCardPhysicalId]) parts.push(`(対象: ${cardName(STATE.cards[m.chosenCardPhysicalId].currentFaceId)})`);
        break;
      case 'TAP_REACTION':
        parts.push(`${card}の効果を使う`);
        break;
      case 'FREE_ACTION':
        parts.push(`フリーアクション ${String(m.freeActionId).split('_').map((r) => RES_NAMES[r] || r).join('→')}`);
        break;
      case 'COLLECT_FEE':
        parts.push(`${m.mapId ? mapName(m.mapId) + 'の' : ''}使用料を受け取る`);
        break;
      case 'END_TURN':
        parts.push('ターンを終える');
        break;
      default:
        parts.push(m.type);
    }
    if (m.buildCandidateKey) parts.push(`→ ${buildText(m.buildCandidateKey)}`);
    if (m.bzPrefer) parts.push(`(割引は${RES_NAMES[m.bzPrefer] || m.bzPrefer}から使う)`);
    if (m.anyPayment) parts.push(`(支払い: ${Object.entries(m.anyPayment).map(([r, n]) => `${RES_NAMES[r] || r}${n}`).join('・')})`);
    return parts.join(' ');
  }

  /** pidが今選べる手の一覧 [{n, text, decision}]。decisionは play が使う中身(外から見る必要は無い)。 */
  function options(pid) {
    const p = pending(pid);
    if (!p) return [];
    const s = STATE;
    if (p.kind === 'RESOURCE_CARDS') {
      const count = p.choice.context.count || 2;
      return combinations(p.choice.context.candidates, count).map((pick) => ({
        text: pick.map((id) => `${cardName(id)}(${effectText(id)})`).join(' + '),
        decision: { pick },
      }));
    }
    if (p.kind === 'UNTAP') {
      const { candidates, count } = p.choice.context;
      const out = [];
      for (let k = Math.min(count, candidates.length); k >= 1; k--) {
        for (const pick of combinations(candidates, k)) {
          out.push({ text: `アンタップ: ${pick.map((id) => cardName(s.cards[id].currentFaceId)).join('・')}`, decision: { untap: pick } });
        }
      }
      return out;
    }
    if (p.kind === 'JOB') return (s.jobPool || []).map((id) => ({ text: `ジョブ ${cardName(id)}(${effectText(id)})`, decision: { pick: id } }));
    if (p.kind === 'JOB_REPLACEMENT') return p.choice.context.candidates.map((id) => ({ text: `入れ替え ${cardName(id)}`, decision: { pick: id } }));
    if (p.kind === 'CON') {
      const me = player(pid);
      return ['A', 'B'].filter((f) => !(s.lockedFaceIds || []).includes(`${me.conPhysicalId}${f}`)).map((f) => {
        const id = `${me.conPhysicalId}${f}`;
        return { text: `性格 ${cardName(id)}(${effectText(id)})`, decision: { pick: f } };
      });
    }
    // TURN: AIと同じ手の作り方(AIの好みで手を減らす決まりは入れない)。
    const moves = aiMoveGenerator.generateMoves(s, INDEX, pid, { hasPlacedDieThisTurn: p.hasPlacedDieThisTurn });
    const seen = new Set();
    const out = [];
    for (const m of moves) {
      const key = JSON.stringify(m);
      if (seen.has(key)) continue;
      seen.add(key);
      // 本当に打てる手だけ(払えない建設などは、AIの手の作り方では候補に入っていることがある)。
      let ok = false;
      try { const r = aiSimulator.apply(s, INDEX, m); ok = !!(r.result && r.result.success); } catch (e) { ok = false; }
      if (!ok) continue;
      out.push({ text: describeMove(pid, m), decision: { move: m } });
    }
    return out;
  }

  // ---- 公開する関数 ----
  window.RomaAPI = Object.freeze({
    version: API_VERSION,

    /** 席の種類を決める。例: RomaAPI.setSeats({P1:'EXTERNAL', P2:'AI_LV3', P3:'AI_LV3', P4:'AI_LV3'})
     * 'EXTERNAL'(外部AI) / 'HUMAN' / 'AI_LV1' / 'AI_LV2' / 'AI_LV3'。書かなかった席はそのまま。 */
    setSeats(seats) {
      const blocked = blockedReason();
      if (blocked) return { ok: false, error: blocked };
      for (const [pid, role] of Object.entries(seats || {})) {
        if (!SEATS.includes(pid) || !ROLES.includes(role)) return { ok: false, error: `席 ${pid} / 種類 ${role} は使えません` };
      }
      for (const [pid, role] of Object.entries(seats || {})) {
        playerRoles.set(pid, role);
        if (role !== 'EXTERNAL') externalDecisions.delete(pid);
      }
      render(STATE);
      return { ok: true, seats: Object.fromEntries(SEATS.map((pid) => [pid, playerRoles.get(pid)])) };
    },

    /** 盤面(カード名・エリア名入り)。 */
    state,

    /** pidが今選ぶこと。{kind, options:[{n, text}]}。選ぶことが無ければ {kind:null}。 */
    legalMoves(pid) {
      const blocked = blockedReason();
      if (blocked) return { kind: null, error: blocked };
      const p = pending(pid);
      if (!p) return { kind: null, waitingFor: waitingFor(), phase: STATE.phase, round: STATE.round };
      return { kind: p.kind, round: STATE.round, options: options(pid).map((o, n) => ({ n, text: o.text })) };
    },

    /** pidが legalMoves の n 番を打つ。結果と、次に誰が選ぶかを返す。 */
    play(pid, n) {
      const blocked = blockedReason();
      if (blocked) return { ok: false, error: blocked };
      const list = options(pid);
      if (list.length === 0) return { ok: false, error: 'いまは選ぶ番ではありません', waitingFor: waitingFor() };
      const opt = list[n];
      if (!opt) return { ok: false, error: `番号 ${n} はありません(0〜${list.length - 1})` };
      lastExternalError = null;
      externalDecisions.set(pid, opt.decision);
      // ほかのAIの席の準備などが先に進むこともあるので、この選びが使われるまで進める。
      for (let i = 0; i < 50 && externalDecisions.has(pid); i++) {
        if (!driveOneAiStep(STATE)) break;
      }
      if (externalDecisions.has(pid) || lastExternalError) {
        externalDecisions.delete(pid);
        render(STATE);
        return { ok: false, error: `打てませんでした: ${lastExternalError || '進められない状態です'}` };
      }
      render(STATE);
      return { ok: true, played: opt.text, next: pending(pid) ? 'もう一度あなたの番です' : null, waitingFor: waitingFor(), phase: STATE.phase, round: STATE.round };
    },

    /** pidが選ぶ番になるか、ゲームが終わるまで待つ(最大 timeoutMs、既定30秒)。 */
    async waitTurn(pid, timeoutMs) {
      const end = Date.now() + Math.min(timeoutMs || 30000, 120000);
      for (;;) {
        const blocked = blockedReason();
        if (blocked) return { myTurn: false, error: blocked };
        if (STATE.phase === 'GAME_END') return { myTurn: false, gameEnd: true };
        const p = pending(pid);
        if (p) return { myTurn: true, kind: p.kind, round: STATE.round };
        if (Date.now() > end) return { myTurn: false, waitingFor: waitingFor(), round: STATE.round };
        await new Promise((r) => setTimeout(r, 200));
      }
    },

    /** 終わった試合の順位と点。 */
    result() {
      if (!STATE || STATE.phase !== 'GAME_END') return { finished: false };
      return { finished: true, ranking: scoringMod.rankPlayers(STATE, INDEX).map((r, i) => ({ rank: i + 1, playerId: r.playerId, score: r.score })) };
    },
  });
})();
