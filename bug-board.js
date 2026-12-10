/* バグ報告の掲示板 (2026-10-27, per user request: "バグで進行不能になったときのために途中でもリプレイをとる仕組みと
 * バグ報告用の掲示板(リプレイを保存できてバグの内容も書き込める)が欲しい" + 回答「誰でも見られる」) --
 * 設定タブ(PCは下のボタン列)の「バグ報告」から開く。
 * ・上の欄にバグの内容を書いて「送信」すると、その時点までのゲームの進行(リプレイ、main.jsのreplayHistory)も
 *   一緒に保存される。ゲームの途中でも送れる。
 * ・下に、これまでの報告(手で書いた報告と、AIの自動進行が異常を見つけた時の自動の報告)が新しい順に並び、
 *   誰でも読める。リプレイ付きの報告は「▶ リプレイ」で、いつものリプレイ画面で1手ずつ見られる。
 * 保存先は自動の報告と同じ(online-sync.jsのbugReportsコレクション + StorageのbugReplays/)。手で書いた報告は
 * kind:'manual'。main.jsのグローバル(replayHistory/enterReplayMode/appVersionLabel/STATE/el)を使うので
 * main.jsの後に読み込む。 */
(function () {
  'use strict';

  const MAX_TEXT = 1000;

  function overlay() { return document.getElementById('bug-board-overlay'); }

  function formatDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function currentModeLabel() {
    if (typeof storyRun !== 'undefined' && storyRun) {
      const no = typeof storyChapterNo === 'function' ? storyChapterNo() : null;
      return no ? `ストーリー第${no}章` : 'ストーリー';
    }
    if (onlineRoomCode) return 'オンライン対戦';
    if (weeklyChallengeActive) return 'ウィークリーチャレンジ';
    if (tutorialModeActive) return 'チュートリアル';
    return 'ローカル対戦';
  }

  // 自動の報告の理由(main.jsのdriveOneAiStepInnerの検知箇所)を読める言葉に。
  const AUTO_REASON_LABELS = {
    AI_MOVE_APPLY_FAILED: 'AIが不正な手を選んだ',
    AI_TURN_MOVE_COUNT_EXCEEDED: 'AIのターン内の手数が異常に多い',
    AI_ONBOARDING_REENTRY_EXCEEDED: 'AIのジョブ/性格選択が終わらない',
    // オンライン対戦の同期ミスの自動検知(main.jsのcheckIncomingOnlineState)。
    ONLINE_OWN_TURN_OVERWRITTEN: 'オンライン: 自分の手番中に、ほかの端末の状態で上書きされた',
    ONLINE_CARD_LOST: 'オンライン: 手番でない人のカードが消えた',
    ONLINE_CARD_DOWNGRADED: 'オンライン: 手番でない人のカードのLVが下がった',
    ONLINE_DIE_UNPLACED: 'オンライン: 手番でない人の置いたダイスが戻った/消えた',
    ONLINE_RESOURCE_DECREASED: 'オンライン: 手番でない人の資源が減った',
    ONLINE_STALE_PUSH_REJECTED: 'オンライン: 古い状態からの送信を受け付けなかった(その端末の操作は取り消し)',
  };

  function renderList(listEl) {
    listEl.innerHTML = '';
    listEl.appendChild(el('div', 'bug-board__empty', '読み込み中...'));
    OnlineSync.listBugReports().then((reports) => {
      listEl.innerHTML = '';
      if (reports.length === 0) {
        listEl.appendChild(el('div', 'bug-board__empty', 'まだ報告はありません'));
        return;
      }
      for (const report of reports) {
        const row = el('div', 'bug-board__row');
        const head = el('div', 'bug-board__row-head');
        head.appendChild(el('span', 'bug-board__date', formatDate(report.detectedAt)));
        const kind = report.kind === 'manual' ? '報告' : '自動検知';
        head.appendChild(el('span', `bug-board__kind bug-board__kind--${report.kind === 'manual' ? 'manual' : 'auto'}`, kind));
        // 報告者の名前(2026-11-15, per user「バグ報告 報告者の名前もあるといい」、その端末の名前。前の報告には無い)。
        if (report.reporter) head.appendChild(el('span', 'bug-board__meta', report.reporter));
        const meta = [report.appVersion, report.mode, report.round !== undefined && report.round !== null ? `${report.round}R` : null].filter(Boolean).join(' / ');
        if (meta) head.appendChild(el('span', 'bug-board__meta', meta));
        // 対応済み (2026-11-15, per user「対応したら対応済みとクロードコードさんが書いて」) -- tools/mark_bug_resolved.js が
        // resolved / resolvedNote(どの版で直したか等)を書く。
        if (report.resolved) {
          head.appendChild(el('span', 'bug-board__kind bug-board__kind--resolved', '対応済み'));
          row.classList.add('bug-board__row--resolved');
        }
        row.appendChild(head);
        if (report.resolved && report.resolvedNote) row.appendChild(el('div', 'bug-board__resolved-note', `対応: ${report.resolvedNote}`));
        const text = report.kind === 'manual'
          ? report.text
          : `${AUTO_REASON_LABELS[report.reason] || report.reason || '不明'}${report.playerId ? `（${report.playerId}）` : ''}${report.detail ? ` ${report.detail}` : ''}`;
        row.appendChild(el('div', 'bug-board__text', text || ''));
        if (report.storyLine) row.appendChild(el('div', 'bug-board__meta', `セリフ: ${report.storyLine}`));
        // ストーリーの途中ではリプレイを開かない(ストーリーの盤面に上書きしてしまうため)。
        if (report.hasReplay !== false && !(typeof storyRun !== 'undefined' && storyRun)) {
          const play = el('button', 'undo-button bug-board__replay', '▶ リプレイ');
          play.type = 'button';
          play.addEventListener('click', () => {
            play.disabled = true;
            play.textContent = '読み込み中...';
            OnlineSync.loadBugReplay(report.id).then((history) => {
              if (history && history.length) {
                overlay().hidden = true;
                enterReplayMode(history);
              } else {
                play.textContent = 'リプレイがありません';
              }
            });
          });
          row.appendChild(play);
        }
        listEl.appendChild(row);
      }
    }).catch(() => {
      listEl.innerHTML = '';
      listEl.appendChild(el('div', 'bug-board__empty', '読み込みに失敗しました'));
    });
  }

  function submit(textarea, sendButton, statusEl, listEl) {
    const text = textarea.value.trim().slice(0, MAX_TEXT);
    if (!text) { statusEl.textContent = 'バグの内容を書いてください'; return; }
    const id = (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const hasReplay = Array.isArray(replayHistory) && replayHistory.length > 0;
    const report = {
      kind: 'manual',
      text,
      detectedAt: new Date().toISOString(),
      appVersion: appVersionLabel(),
      mode: currentModeLabel(),
      round: STATE && typeof STATE.round === 'number' ? STATE.round : null,
      phase: STATE ? STATE.phase || null : null,
      hasReplay,
    };
    // 報告者の名前: この端末の名前(ランキング・ストーリーの名前)。無ければ付けない。
    const reporter = typeof loadRememberedRankingName === 'function' ? loadRememberedRankingName() : null;
    if (reporter) report.reporter = reporter;
    // ストーリー中は、その時に出ていたセリフも付ける(2026-11-15, per user「ストーリーにもバグ報告掲示板が欲しい」)。
    if (typeof storyRun !== 'undefined' && storyRun && storyRun.dom && storyRun.dom.dialogText) {
      const line = (storyRun.dom.dialogText.textContent || '').trim().slice(0, 200);
      if (line) report.storyLine = line;
    }
    // 画面が上下に動く件の調べ用(main.jsのsetupScrollDiagnostics、2026-12-10): 直近90秒の画面の位置などの記録。
    try {
      if (Array.isArray(window.__scrollLog) && window.__scrollLog.length > 0) report.scrollLog = JSON.stringify(window.__scrollLog).slice(-60000);
    } catch (e) { /* 付けないだけ */ }
    sendButton.disabled = true;
    statusEl.textContent = '送信中...';
    const saves = [OnlineSync.saveBugReport(id, report)];
    if (hasReplay) saves.push(OnlineSync.saveBugReplay(id, replayHistory));
    Promise.all(saves).then(() => {
      textarea.value = '';
      statusEl.textContent = hasReplay ? '送信しました（リプレイも保存しました）' : '送信しました';
      renderList(listEl);
    }).catch(() => {
      statusEl.textContent = '送信に失敗しました。通信状態を確かめて、もう一度お試しください';
    }).finally(() => {
      sendButton.disabled = false;
    });
  }

  let onClose = null;
  function close() {
    overlay().hidden = true;
    const cb = onClose; onClose = null;
    if (cb) cb();
  }

  /** closeCallback: 閉じた時に呼ぶ(ストーリーが止めていた時間を動かす)。 */
  function open(closeCallback) {
    onClose = typeof closeCallback === 'function' ? closeCallback : null;
    const ov = overlay();
    ov.hidden = false;
    const body = document.getElementById('bug-board-body');
    body.innerHTML = '';
    const form = el('div', 'bug-board__form');
    const hasReplay = Array.isArray(replayHistory) && replayHistory.length > 0;
    form.appendChild(el('div', 'bug-board__note', hasReplay
      ? 'どんなバグが起きたか書いてください。今のゲームのここまでの進行(リプレイ)も一緒に送られます。'
      : 'どんなバグが起きたか書いてください。'));
    const textarea = document.createElement('textarea');
    textarea.className = 'bug-board__input';
    textarea.maxLength = MAX_TEXT;
    textarea.rows = 3;
    textarea.placeholder = '例: 3ラウンド目に皇帝宮殿にダイスを置いたら進まなくなった';
    form.appendChild(textarea);
    const actions = el('div', 'bug-board__actions');
    const sendButton = el('button', 'undo-button', '送信');
    sendButton.type = 'button';
    const statusEl = el('span', 'bug-board__status', '');
    actions.append(sendButton, statusEl);
    form.appendChild(actions);
    body.appendChild(form);
    body.appendChild(el('div', 'bug-board__list-title', 'これまでの報告'));
    const listEl = el('div', 'bug-board__list');
    body.appendChild(listEl);
    sendButton.addEventListener('click', () => submit(textarea, sendButton, statusEl, listEl));
    renderList(listEl);
  }

  function init() {
    const button = document.getElementById('bug-board-open-button');
    if (!button || !overlay()) return;
    button.addEventListener('click', open);
    document.getElementById('bug-board-close-button').addEventListener('click', close);
    overlay().addEventListener('click', (e) => { if (e.target === overlay()) close(); });
  }

  init();
  window.BugBoard = { open };
})();
