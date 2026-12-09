/**
 * views.js — Phase 1「マスタ & 閲覧」の画面ロジック
 *
 * 画面:
 *   1. ダッシュボード   — 全ロール。自チームの予算・スカッド概要
 *   2. チーム閲覧       — 全ロール。任意チームのスカッドと保有予算
 *   3. マスタ管理       — 主催者限定。選手/チーム/ユーザー登録・CSV取込・Config編集
 *
 * 依存:
 *   - app.js    (callApi)
 *   - index.html の各セクション DOM
 *
 * 設計メモ:
 *   - 集計・検証の最終判定は必ず GAS 側。ここでの表示はあくまで見た目のため。
 *   - 金額は「◯億◯万」形式に整形して表示する（内部では常に数値のまま扱う）。
 */

// ---------------------------------------------------------------------------
// 画面状態
// ---------------------------------------------------------------------------

/** ログイン中ユーザー（whoami の結果） */
let currentUser = null;

/** getUiState の結果。どのタブを出すかの判定に使う */
let uiState = null;

/** マスタのキャッシュ。画面遷移のたびに再取得しないための保持 */
const cache = {
  teams: null,
  seasons: null,
  players: null,
  clubs: null,
};

/** カテゴリー選択で「その他」を選んだときの値。自由入力に切り替える */
const CLUB_OTHER = '__other__';

/**
 * 金額入力の最小単位（円）。
 *
 * 大会ルール上、移籍金などの最小単位は 100万円。
 * 画面の入力欄はこの単位で受け取り、GAS へ送る直前に円へ換算する。
 * こうすると「0 を1つ多く打つ」種の入力ミスが構造的に起きなくなる。
 * シートに保存される値は従来どおり円のまま。
 */
const MONEY_UNIT = 1000000;

/**
 * 100万円単位の入力値を円に変換する。
 *
 * @param {*} v 入力欄の値
 * @returns {number} 円
 */
function unitToYen(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  // 100万円単位で入力する。小数は10万の位で四捨五入する
  // （0.4 → 0円 / 0.5 → 100万円 / 1.45 → 100万円 / 1.5 → 200万円）
  return Math.round(n) * MONEY_UNIT;
}

/**
 * 金額入力欄に「→ 2億5000万円」の確認表示を出す。
 *
 * @param {string} inputId
 * @param {string} echoId
 */
function bindMoneyEcho(inputId, echoId) {
  const input = document.getElementById(inputId);
  const echo = document.getElementById(echoId);
  if (!input || !echo) return;

  const update = () => {
    const yen = unitToYen(input.value);
    echo.textContent = yen > 0 ? '→ ' + formatMoney(yen) : '—';
    echo.className = 'money-echo' + (yen > 0 ? ' money-echo-on' : '');
  };

  input.addEventListener('input', update);
  update();
}

// ---------------------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------------------

/**
 * ログイン完了後に app.js から呼ばれる。
 * ロールに応じてタブを出し分け、初期画面を描画する。
 *
 * @param {Object} user - whoami の data
 */
async function initViews(user) {
  currentUser = user;

  // 主催者だけマスタ管理・承認タブを表示
  const organizerOnly = user.role === 'organizer';
  ['tab-master', 'tab-approval', 'tab-txapproval', 'tab-season', 'tab-signup'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = organizerOnly ? 'inline-block' : 'none';
  });

  bindTabs();
  bindMasterForms();

  // GAS は1往復ごとに1〜2秒かかる。順番に投げると待ち時間がそのまま積み上がるので、
  // 依存していないものは束ねて同時に投げる。
  //
  // getUiState はシーズンを GAS 側で決めるようにしたので、
  // チーム・シーズンの取得を待つ必要がなくなった。
  await Promise.all([
    loadTeams(),
    loadSeasons(),
    applyTabVisibility(),
  ]);

  showTab('dashboard');
}

/**
 * 最初の画面で使う読み取りを先に投げておく。app.js の onSignIn から、
 * whoami と同じ瞬間に呼ばれる。全部が1回の通信にまとまり、
 * initViews と renderDashboard が同じ読み取りを呼んだときは通信せずに受け取れる。
 *
 * 主催者だと getMyTeam は使わないが、所属チームが無いとすぐ返るので害はない。
 */
function prefetchInitialViews() {
  loadTeams();
  loadSeasons();
  prefetchApi('getUiState', {});
  prefetchApi('getMyTeam', {});
}

/**
 * 期間外のタブを参加者の画面から消す。
 *
 * 移籍市場や監督申告のように期間が決まっているものは、期間外に並んでいても
 * 押せるだけで何もできない。「今できること」を探しにくくなるので隠す。
 *
 * **主催者には常に全部見せる。** 期限を過ぎた参加者の代わりに入力するため。
 *
 * ⚠️ これは見た目の整理であって権限の仕組みではない。
 *   タブを隠しても API は叩けるので、期間の検証は各 action 側で行っている。
 */
async function applyTabVisibility() {
  // シーズンは GAS 側が進行中のものを選ぶ。ここで渡さないことで、
  // チーム・シーズンの取得を待たずに並行して投げられる
  const res = await callApi('getUiState', {});

  // 取得に失敗したときは何も隠さない。
  // 通信の不調でタブが消えると「機能が無くなった」と誤解されるため
  if (!res.ok) {
    console.warn('[views] タブの出し分けを取得できませんでした:', res.error);
    return;
  }

  uiState = res.data;

  Object.keys(uiState.tabs).forEach((key) => {
    const btn = document.querySelector('.tab-btn[data-tab="' + key + '"]');
    if (!btn) return;

    const state = uiState.tabs[key];
    btn.style.display = state.open ? '' : 'none';
    btn.title = state.reason || '';
  });

  // 今開いているタブが消えたらダッシュボードへ戻す
  const active = document.querySelector('.tab-btn.is-active');
  if (active && active.style.display === 'none') showTab('dashboard');
}

/**
 * タブボタンにクリックハンドラを割り当てる。
 */
function bindTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.onclick = () => showTab(btn.dataset.tab);
  });
}

/**
 * 指定タブを表示し、その画面の描画関数を呼ぶ。
 *
 * @param {string} name - 'dashboard' | 'teams' | 'master'
 */
function showTab(name) {
  document.querySelectorAll('.tab-panel').forEach((el) => {
    el.style.display = el.dataset.panel === name ? 'block' : 'none';
  });
  document.querySelectorAll('.tab-btn').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.tab === name);
  });

  if (name === 'dashboard') renderDashboard();
  if (name === 'teams') renderTeamViewer();
  if (name === 'search') renderPlayerSearch();
  if (name === 'archive') renderArchive();
  if (name === 'entry') renderEntry();
  if (name === 'transfer') renderTransfer();
  if (name === 'txlog') renderTransferLog();
  if (name === 'fixtures') renderFixtureView();
  if (name === 'protect') renderProtect();
  if (name === 'match') renderMatch();
  if (name === 'stats') renderStats();
  if (name === 'season') renderSeasonAdmin();
  if (name === 'signup') renderSignupAdmin();
  if (name === 'claims') renderClaims();
  if (name === 'schedule') renderSchedule();
  if (name === 'manager') renderManager();
  if (name === 'sponsor') renderSponsor();
  if (name === 'approval') renderApproval();
  if (name === 'txapproval') renderTxApproval();
  if (name === 'master') renderMaster();
}

// ---------------------------------------------------------------------------
// 共通ユーティリティ
// ---------------------------------------------------------------------------

/**
 * 金額を「◯億◯◯00万円」形式の読みやすい文字列にする。
 *
 * 大会の最小単位が 100万円なので、億の位がある場合は万の位を必ず4桁で
 * ゼロ埋めして表示する（例: 1億 → 「1億0000万円」）。
 * 一覧で並んだときに桁が揃い、読み違いを防げる。
 *
 * 100万円未満の端数が出た場合（補填金の按分など）は
 * カンマ区切りの円表記にフォールバックする。
 *
 * @param {number} n
 * @returns {string}
 */
function formatMoney(n) {
  const num = Number(n) || 0;
  const sign = num < 0 ? '−' : '';
  const abs = Math.abs(num);

  if (abs === 0) return '0円';
  if (abs % 10000 !== 0) return sign + abs.toLocaleString() + '円';

  const oku = Math.floor(abs / 100000000);
  const man = Math.floor((abs % 100000000) / 10000);

  if (oku > 0) {
    // 億がある場合は万を4桁ゼロ埋めして桁を揃える
    return sign + oku + '億' + String(man).padStart(4, '0') + '万円';
  }
  return sign + man + '万円';
}

/**
 * HTML エスケープ。シート由来の文字列を innerHTML に入れる前に必ず通す。
 *
 * @param {*} s
 * @returns {string}
 */
function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * ポジションのバッジを HTML で返す。
 *
 * 詳細（LSB / CMF など）があればそれを出し、無ければ大分類に落とす。
 * 色分けは大分類でしか行わない。詳細まで色を分けると13色になって
 * かえって読めなくなるため。
 *
 * @param {{ position?: string, detail_position?: string }} p
 * @returns {string} HTML
 */
function posBadge(p) {
  const big = String((p && p.position) || '');
  const label = String((p && p.detail_position) || '') || big || '—';
  const cls = ['GK', 'DF', 'MF', 'FW'].indexOf(big) === -1 ? '' : ' pos-' + big;
  return '<span class="pos' + cls + '">' + esc(label) + '</span>';
}

/**
 * 年齢と国籍の注記を HTML で返す。
 *
 * 外国籍だけ △ を付ける。エントリーリストの表記に合わせているので、
 * 主催者が画像の名簿と画面を見比べたときに同じ形で読める。
 * 年齢は登録時点のもので、未入力（0）なら出さない。
 *
 * @param {{ age?: number, foreign?: boolean, nationality?: string }} p
 * @returns {string} HTML
 */
function playerMeta(p) {
  if (!p) return '';
  const out = [];

  if (Number(p.age) > 0) out.push(esc(p.age) + '歳');
  if (p.foreign) out.push('△' + esc(p.nationality || '外国籍'));

  return out.length === 0 ? '' : '<span class="player-meta">' + out.join(' ') + '</span>';
}

/**
 * X（旧Twitter）のプロフィールリンクを HTML で返す。
 *
 * 試合連絡と移籍交渉は X で行うため、相手のIDが分かる場所には
 * 必ずこのリンクを出す。ID が未設定なら「—」を返す。
 *
 * target="_blank" には rel="noopener" を必ず付ける
 * （開いた先のページから window.opener を触られないようにするため）。
 *
 * @param {string} xId
 * @returns {string} HTML
 */
function xLinkHtml(xId) {
  const id = String(xId || '').trim();
  if (!id) return '<span class="muted">—</span>';
  return '<a class="x-link" href="https://x.com/' + encodeURIComponent(id) +
    '" target="_blank" rel="noopener noreferrer">@' + esc(id) + '</a>';
}

/**
 * 要素に「読み込み中」表示を出す。
 *
 * @param {string} id
 */
function setLoading(id) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = '<p class="muted">読み込み中...</p>';
}

/**
 * 要素にエラーメッセージを表示する。
 *
 * @param {string} id
 * @param {string} msg
 */
function setError(id, msg) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = '<p class="msg-error">' + esc(msg) + '</p>';
}

/**
 * フォーム操作の結果メッセージを表示する。
 *
 * @param {string} id
 * @param {boolean} ok
 * @param {string} msg
 */
function setResult(id, ok, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  el.className = ok ? 'msg-ok' : 'msg-error';
  el.textContent = msg;
}

// ---------------------------------------------------------------------------
// マスタ取得（キャッシュ付き）
// ---------------------------------------------------------------------------

/**
 * チーム一覧を取得してキャッシュする。
 *
 * active=false のチームは画面に出さない。テスト稼働で作った行や
 * 重複登録の残骸が選択肢に並ぶと、参加者がどれを選べばよいか分からなくなる。
 * データは Sheets 側に残したままで、消すのは表示だけ。
 *
 * @returns {Promise<Object[]>}
 */
async function loadTeams(force) {
  return cachedLoad('teams', force, 'listTeams', (d) => d.filter((t) => t.active), []);
}

/**
 * 一覧を1回だけ取りに行き、結果を使い回す。
 *
 * **失敗した結果はキャッシュしない。** 以前は失敗時に空配列をキャッシュしていたため、
 * GAS が混んで1回失敗すると、再読み込みするまで「シーズンが無い」画面のままになった。
 *
 * 同じ一覧を同時に複数の画面が欲しがったときは、1回の通信を共有する。
 *
 * @param {string} key cache のキー
 * @param {boolean} force
 * @param {string} action
 * @param {Function} pick 成功時の data から保存する値を作る
 * @param {*} fallback 失敗時に返す値（保存はしない）
 * @returns {Promise<*>}
 */
const inflight = {};
async function cachedLoad(key, force, action, pick, fallback) {
  if (cache[key] && !force) return cache[key];
  if (inflight[key] && !force) return inflight[key];

  inflight[key] = (async () => {
    const res = await callApi(action, {}, { fresh: !!force });
    if (res.ok) {
      cache[key] = pick(res.data);
      return cache[key];
    }
    console.warn('[views] ' + action + ' に失敗しました:', res.error);
    return fallback;
  })();

  try {
    return await inflight[key];
  } finally {
    delete inflight[key];
  }
}

/**
 * シーズン一覧を取得してキャッシュする。
 * @returns {Promise<Object[]>}
 */
async function loadSeasons(force) {
  return cachedLoad('seasons', force, 'listSeasons', sortSeasonsNewestFirst, []);
}

/**
 * シーズンを名前の番号の新しい順に並べる（Season15 → 14 → 13 → 12）。
 *
 * サーバーは作った順の逆で返すので、後から取り込んだ過去のシーズンが先頭に来る。
 * Season12 を取り込んだあと、シーズン進行の画面が Season12 を選んだ状態で開いていた。
 * 番号の無い名前は最後に置く。
 *
 * @param {Object[]} list
 * @returns {Object[]}
 */
function sortSeasonsNewestFirst(list) {
  const no = (s) => {
    const m = String(s.name || '').match(/(\d+)/);
    return m ? Number(m[1]) : -1;
  };
  return (list || []).slice().sort((a, b) => no(b) - no(a));
}

/**
 * 進行中のシーズンだけを返す。
 *
 * 終了したシーズンへ申請したり日程を触ったりできてしまうと、
 * 確定した記録を後から動かせることになる。
 * 終わったシーズンは「過去シーズン」タブでのみ見る。
 *
 * すべて終了している場合だけ全件に戻す。選択肢が空の画面を出さないため。
 *
 * @returns {Promise<Object[]>}
 */
async function loadActiveSeasons(force) {
  const all = await loadSeasons(force);
  const open = all.filter((s) => s.status !== '終了');
  return open.length > 0 ? open : all;
}

/**
 * 選手一覧を取得してキャッシュする。
 * @returns {Promise<Object[]>}
 */
async function loadPlayers(force) {
  return cachedLoad('players', force, 'listPlayers', (d) => d, []);
}

/**
 * クラブ一覧（カテゴリー別）を取得してキャッシュする。
 * @returns {Promise<{categories: string[], clubs: Object}>}
 */
async function loadClubs(force) {
  return cachedLoad('clubs', force, 'listClubs', (d) => d, { categories: [], clubs: {}, total: 0 });
}

/**
 * セレクトボックスに選択肢を流し込む。
 *
 * @param {string} selectId
 * @param {Array} items
 * @param {string} valueKey
 * @param {string} labelKey
 * @param {string} [placeholder]
 */
function fillSelect(selectId, items, valueKey, labelKey, placeholder) {
  const sel = document.getElementById(selectId);
  if (!sel) return;

  const prev = sel.value;
  let html = placeholder ? '<option value="">' + esc(placeholder) + '</option>' : '';
  items.forEach((it) => {
    html += '<option value="' + esc(it[valueKey]) + '">' + esc(it[labelKey]) + '</option>';
  });
  sel.innerHTML = html;

  if (prev && items.some((it) => String(it[valueKey]) === prev)) sel.value = prev;
}

// ---------------------------------------------------------------------------
// 画面1: ダッシュボード
// ---------------------------------------------------------------------------

/**
 * 自チームの概要を描画する。
 * 主催者は所属チームが無いため、案内文のみ表示する。
 */
async function renderDashboard() {
  const box = document.getElementById('dashboard-body');
  if (!box) return;

  if (currentUser.role === 'organizer') {
    box.innerHTML =
      '<p class="muted">主催者アカウントには所属チームがありません。' +
      '「チーム閲覧」で各チームの状況を確認できます。</p>';
    return;
  }

  setLoading('dashboard-body');

  // 開いたままにしていると期間がずれるので、タブの出し分けもここで取り直す。
  // 順に待つと通信が2回になるので、同時に投げて1回にまとめる
  const [res] = await Promise.all([callApi('getMyTeam', {}), applyTabVisibility()]);
  if (!res.ok) {
    setError('dashboard-body', 'チーム情報の取得に失敗しました: ' + res.error);
    return;
  }
  if (!res.data.team) {
    box.innerHTML =
      '<p class="msg-error">チームが割り当てられていません。主催者に連絡してください。</p>';
    return;
  }

  const { team, squad, budget, standing } = res.data;
  const c = squad.position_counts;

  // 順位はリーグ戦が始まるまで出ない。始まっていなければ枠ごと出さず、
  // 「—」を並べて意味の無い数字に見せないようにする
  const rankCell = standing
    ? (standing.rank
        ? '<span class="stat-value">' + standing.rank + ' 位' +
          (standing.tied ? '<span class="tag-none">同</span>' : '') + '</span>' +
          '<span class="stat-value stat-sm">' + standing.played + '試合 ' + standing.points + '点</span>'
        : '<span class="stat-value stat-sm">リーグ戦の記録がまだありません</span>')
    : '';

  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat">
        <span class="stat-label">チーム</span>
        <span class="stat-value">${esc(team.name)}</span>
      </div>
      ${standing ? `
      <div class="stat">
        <span class="stat-label">ディビジョン</span>
        <span class="stat-value">${esc(standing.two_division ? standing.division : '一部制')}</span>
      </div>
      <div class="stat">
        <span class="stat-label">${esc(standing.division_label)}順位</span>
        ${rankCell}
      </div>` : ''}
      <div class="stat">
        <span class="stat-label">現保有予算</span>
        <span class="stat-value">${esc(formatMoney(budget.balance))}</span>
      </div>
      <div class="stat">
        <span class="stat-label">スカッド人数</span>
        <span class="stat-value">${squad.total} 名</span>
      </div>
      <div class="stat">
        <span class="stat-label">内訳</span>
        <span class="stat-value stat-sm">GK${c.GK} / DF${c.DF} / MF${c.MF} / FW${c.FW}</span>
      </div>
    </div>
    <h3 class="sub-head">予算の内訳</h3>
    ${renderBudgetTable(budget)}
    ${renderNowAvailable()}
    <h3 class="sub-head">スカッド</h3>
    ${renderSquadTable(squad.squad)}
    ${renderProfileEditor()}
  `;

  bindProfileEditor();
}

/**
 * 「今できること」をダッシュボードに出す。
 *
 * 期間外のタブは消えるので、消えた側にも触れておかないと
 * 「機能が無くなった」と誤解される。閉じているものも理由付きで並べる。
 *
 * @returns {string} HTML
 */
function renderNowAvailable() {
  if (!uiState || !uiState.tabs) return '';

  const labels = {
    entry:    'エントリー',
    transfer: '移籍',
    protect:  'プロテクト',
    manager:  '使用監督',
    claims:   '補填の選択',
  };

  const open = [];
  const closed = [];

  Object.keys(labels).forEach((key) => {
    const state = uiState.tabs[key];
    if (!state) return;
    (state.open ? open : closed).push(
      '<li>' + esc(labels[key]) + ' — ' + esc(state.reason) + '</li>'
    );
  });

  return `
    <h3 class="sub-head">今できること</h3>
    <div class="hint-box">
      ${open.length
        ? '<ul class="detail-grid-list">' + open.join('') + '</ul>'
        : '<p class="muted">受付中の手続きはありません。</p>'}
      ${closed.length
        ? '<details><summary class="muted">受付していないもの（' + closed.length + '）</summary>' +
          '<ul class="detail-grid-list muted">' + closed.join('') + '</ul></details>'
        : ''}
      <p class="muted note-sm">
        受付中のものはタブに表示されます。期間が終わるとタブは消えますが、記録は残っています。
      </p>
    </div>`;
}

/**
 * 自分の X ID を設定する欄を返す。
 *
 * 他チームから交渉の連絡が来る窓口になるので、
 * 未設定の場合は目立つように注意書きを出す。
 *
 * @returns {string} HTML
 */
function renderProfileEditor() {
  const xid = currentUser.x_id || '';

  return `
    <h3 class="sub-head">連絡先（X）</h3>
    <p class="muted">
      試合日程の連絡と移籍交渉は X で行います。
      ここで設定した ID は参加者一覧と公開ページに表示されます。
    </p>
    ${xid
      ? '<p>現在の設定: ' + xLinkHtml(xid) + '</p>'
      : '<p class="form-msg msg-error">X ID が未設定です。相手から連絡が取れません。</p>'}
    <div class="form-grid">
      <label>
        X の ID
        <input type="text" id="pf-x" value="${esc(xid ? '@' + xid : '')}"
               placeholder="例: @gm_league / https://x.com/gm_league" />
        <span class="unit-hint">@ や URL のまま貼っても構いません。</span>
      </label>
      <div class="form-actions">
        <button type="button" id="pf-save" class="btn btn-primary">保存する</button>
        <span id="pf-result" class="form-msg"></span>
      </div>
    </div>`;
}

/**
 * プロフィール編集のボタンを結線する。
 * ダッシュボードは描画のたびに DOM を作り直すので毎回呼ぶ。
 */
function bindProfileEditor() {
  const btn = document.getElementById('pf-save');
  if (!btn) return;
  btn.onclick = onSaveProfile;
}

/**
 * 自分の X ID を保存する。
 */
async function onSaveProfile() {
  const btn = document.getElementById('pf-save');
  btn.disabled = true;
  setResult('pf-result', true, '保存中...');

  const res = await callApi('updateMyProfile', {
    x_id: document.getElementById('pf-x').value.trim(),
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('pf-result', false, '保存できません: ' + res.error);
    return;
  }

  currentUser.x_id = res.data.x_id;
  setResult('pf-result', true, res.data.x_id ? '保存しました。' : 'X ID を消しました。');
  await renderDashboard();
}

// ---------------------------------------------------------------------------
// 画面2: チーム閲覧
// ---------------------------------------------------------------------------

/**
 * チーム選択・シーズン選択の UI を用意する。
 * team ロールのユーザーは自チームを初期選択にする。
 */
async function renderTeamViewer() {
  const teams = await loadTeams();
  const seasons = await loadActiveSeasons();

  fillSelect('tv-team', teams, 'team_id', 'name', 'チームを選択');
  fillSelect('tv-season', seasons, 'season_id', 'name', '全シーズン');

  const teamSel = document.getElementById('tv-team');
  const seasonSel = document.getElementById('tv-season');

  if (!teamSel.dataset.bound) {
    teamSel.onchange = loadTeamDetail;
    seasonSel.onchange = loadTeamDetail;
    teamSel.dataset.bound = '1';
  }

  // 自チームを既定選択にする
  if (!teamSel.value && currentUser.team_id) {
    teamSel.value = currentUser.team_id;
  }

  if (teamSel.value) loadTeamDetail();
}

/**
 * 選択中チームのスカッドと予算を取得して描画する。
 *
 * 予算は「現在の保有額」を見たいので、シーズン絞り込みは
 * スカッド側にのみ適用し、予算は常に全期間の合計を表示する。
 */
async function loadTeamDetail() {
  const teamId = document.getElementById('tv-team').value;
  const seasonId = document.getElementById('tv-season').value;
  const box = document.getElementById('tv-body');
  if (!box) return;

  if (!teamId) {
    box.innerHTML = '<p class="muted">チームを選択してください。</p>';
    return;
  }

  setLoading('tv-body');

  const [rosterRes, budgetRes] = await Promise.all([
    callApi('getTeamRoster', { team_id: teamId, season_id: seasonId }),
    callApi('getTeamBudget', { team_id: teamId }),
  ]);

  if (!rosterRes.ok) {
    setError('tv-body', 'スカッドの取得に失敗しました: ' + rosterRes.error);
    return;
  }
  if (!budgetRes.ok) {
    setError('tv-body', '予算の取得に失敗しました: ' + budgetRes.error);
    return;
  }

  teamRosterData = rosterRes.data;

  const squad = teamRosterData.entry;
  const budget = budgetRes.data;
  const c = squad.position_counts;

  // 交渉相手にすぐ連絡できるよう、オーナーの X をここに出す
  const team = (cache.teams || []).find((t) => t.team_id === teamId) || {};

  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat">
        <span class="stat-label">オーナー</span>
        <span class="stat-value stat-sm">
          ${esc(team.owner_name || '—')}<br>${xLinkHtml(team.owner_x_id)}
        </span>
      </div>
      <div class="stat">
        <span class="stat-label">現保有予算</span>
        <span class="stat-value">${esc(formatMoney(budget.balance))}</span>
      </div>
      <div class="stat">
        <span class="stat-label">エントリー人数</span>
        <span class="stat-value">${squad.total} 名</span>
      </div>
      <div class="stat">
        <span class="stat-label">内訳</span>
        <span class="stat-value stat-sm">
          GK${c.GK} / DF${c.DF} / MF${c.MF} / FW${c.FW}
          ${squad.foreign_count ? '<br>外国籍 ' + squad.foreign_count : ''}
        </span>
      </div>
    </div>
    <h3 class="sub-head">予算の増減（全期間）</h3>
    ${renderBudgetTable(budget)}

    <h3 class="sub-head">選手リスト</h3>
    <div class="seg-tabs" id="tv-list-tabs">
      <button class="seg-btn is-active" data-list="entry">
        エントリーリスト <span class="seg-count">${squad.total}</span>
      </button>
      <button class="seg-btn" data-list="outside">
        エントリー外選手 <span class="seg-count">${teamRosterData.outside_total}</span>
      </button>
      <button class="seg-btn" data-list="transferred">
        移籍済選手 <span class="seg-count">${(teamRosterData.transferred || []).length}</span>
      </button>
    </div>
    <div id="tv-list"></div>
  `;


  document.querySelectorAll('#tv-list-tabs .seg-btn').forEach((btn) => {
    btn.onclick = () => showTeamList(btn.dataset.list);
  });

  showTeamList('entry');
}

/** 直近に取得したチームの選手リスト。表の切り替えで再取得しないために持つ */
let teamRosterData = null;

/**
 * エントリーリスト・エントリー外・移籍済を切り替えて描画する。
 *
 * @param {string} which - 'entry' | 'outside' | 'transferred'
 */
function showTeamList(which) {
  const d = teamRosterData;
  if (!d) return;

  document.querySelectorAll('#tv-list-tabs .seg-btn').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.list === which);
  });

  const box = document.getElementById('tv-list');
  if (!box) return;

  if (which === 'entry') {
    box.innerHTML = renderSquadTable(d.entry.squad);
    return;
  }

  if (which === 'transferred') {
    box.innerHTML = `
      <p class="muted note-sm">
        ${esc(d.team_name)} の選手のうち、いま他のGMが保有している人です。
      </p>
      ${renderTransferredTable(d.transferred)}
    `;
    return;
  }

  box.innerHTML = `
    <p class="muted note-sm">
      ${esc(d.team_name)} の選手のうち、まだ誰も保有していない人です。
      ${d.outside_held ? '申請中 ' + d.outside_held + ' 名を含みます。' : ''}
    </p>
    ${renderOutsideTable(d.outside)}
  `;
}

/**
 * 移籍済選手の表を組み立てる。
 *
 * 移籍先を必ず出す。自クラブの誰がどこへ行ったかが一覧で追える。
 *
 * @param {Object[]} rows
 * @returns {string}
 */
function renderTransferredTable(rows) {
  if (!rows || rows.length === 0) {
    return '<p class="muted">移籍で出した選手はいません。</p>';
  }

  const body = rows
    .map(
      (p) => `
      <tr>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}${playerMeta(p)}</td>
        <td><span class="tag-ng">${esc(p.moved_to_name)}</span></td>
        <td>${esc(p.acquisition_type)}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Pos</th><th>選手名</th><th>移籍先</th><th>元の獲得形態</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

/**
 * エントリー外選手の表を組み立てる。
 *
 * 保有チームを必ず出す。「自クラブの選手なのに手が出せない」理由が
 * その場で分かり、交渉に行くべき相手も同時に見える。
 *
 * @param {Object[]} rows
 * @returns {string}
 */
function renderOutsideTable(rows) {
  if (!rows || rows.length === 0) {
    return '<p class="muted">エントリー外の選手はいません。</p>';
  }

  const body = rows
    .map((p) => {
      // ここに残るのは未保有か、他チームが申請中の選手だけ。
      // 移籍が成立した選手は「移籍済選手」の欄へ移してある
      const hold = p.held_by
        ? '<span class="tag-ng">申請中 ' + esc(p.held_by_name) + '</span>'
        : '<span class="tag-ok">未保有</span>';

      return `
      <tr>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}${playerMeta(p)}${p.eligible ? '' : ' <span class="tag-ng">対象外</span>'}</td>
        <td>${hold}</td>
      </tr>`;
    })
    .join('');

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Pos</th><th>選手名</th><th>保有</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

// ---------------------------------------------------------------------------
// 画面2b: 選手検索
// ---------------------------------------------------------------------------

/**
 * 選手検索画面の初期化。プルダウンを埋めて操作を結びつける。
 *
 * 現実クラブの選択肢は**参加チーム名**から作る。
 * 使用クラブはチーム名と同じで、Jリーグ60クラブを全部並べても
 * 参加していないクラブは1件も引っかからないため。
 */
async function renderPlayerSearch() {
  const [teams, seasons] = await Promise.all([loadTeams(), loadActiveSeasons()]);

  const clubs = teams
    .filter((t) => t.active)
    .map((t) => ({ value: t.name, label: t.name }));

  fillSelect('ps-club', clubs, 'value', 'label', '指定なし');
  fillSelect('ps-season', seasons, 'season_id', 'name', '最新シーズン');

  const btn = document.getElementById('ps-run');
  if (btn && !btn.dataset.bound) {
    btn.onclick = runPlayerSearch;
    document.getElementById('ps-clear').onclick = clearPlayerSearch;

    // Enter でも引けるようにする。名前を打って即実行が一番多い使い方
    document.getElementById('ps-name').onkeydown = (ev) => {
      if (ev.key === 'Enter') runPlayerSearch();
    };

    btn.dataset.bound = '1';
  }
}

/**
 * 検索条件を集めて実行する。
 *
 * 空の条件は送らない。GAS 側は「キーが無い＝絞らない」と解釈するので、
 * 空文字を送ると意図しない絞り込みになる余地を残さない。
 */
async function runPlayerSearch() {
  const val = (id) => document.getElementById(id).value.trim();

  const payload = { season_id: val('ps-season') };

  const name = val('ps-name');
  if (name) payload.name = name;

  // 大分類か詳細かは値の接頭辞で分ける（G:MF / D:CMF）
  const pos = val('ps-pos');
  if (pos.indexOf('G:') === 0) payload.position = pos.slice(2);
  if (pos.indexOf('D:') === 0) payload.detail_position = pos.slice(2);

  const min = val('ps-age-min');
  const max = val('ps-age-max');
  if (min !== '') payload.age_min = min;
  if (max !== '') payload.age_max = max;

  const club = val('ps-club');
  if (club) payload.real_club = club;

  const hold = val('ps-hold');
  if (hold) payload.hold_status = hold;

  const foreign = val('ps-foreign');
  if (foreign !== '') payload.foreign = foreign;

  setLoading('ps-result');
  const res = await callApi('searchPlayers', payload);

  if (!res.ok) {
    setError('ps-result', '検索できません: ' + res.error);
    return;
  }

  renderSearchResult(res.data);
}

/** 条件をすべて空に戻す。結果も消す */
function clearPlayerSearch() {
  ['ps-name', 'ps-age-min', 'ps-age-max'].forEach((id) => {
    document.getElementById(id).value = '';
  });
  ['ps-pos', 'ps-club', 'ps-hold', 'ps-foreign'].forEach((id) => {
    document.getElementById(id).value = '';
  });
  document.getElementById('ps-result').innerHTML = '';
}

/**
 * 検索結果の表を描画する。
 *
 * @param {Object} d searchPlayers の戻り
 */
function renderSearchResult(d) {
  const box = document.getElementById('ps-result');

  if (d.total === 0) {
    box.innerHTML = '<p class="muted">条件に合う選手はいませんでした。</p>';
    return;
  }

  const rows = d.players
    .map((p) => {
      const hold =
        p.hold_status === '未保有'
          ? '<span class="tag-ok">未保有</span>'
          : '<span class="tag-ng">' + esc(p.held_by_name || p.hold_status) + '</span>';

      return `
      <tr>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}${playerMeta(p)}${p.eligible ? '' : ' <span class="tag-ng">対象外</span>'}</td>
        <td class="muted">${esc(p.real_club || '—')}</td>
        <td>${hold}</td>
      </tr>`;
    })
    .join('');

  const note = d.truncated
    ? `<p class="muted note-sm">${d.total} 件のうち ${d.shown} 件を表示しています。条件を足して絞り込んでください。</p>`
    : `<p class="muted note-sm">${d.total} 件</p>`;

  box.innerHTML = `
    ${note}
    <div class="table-wrap table-scroll">
      <table class="data-table">
        <thead><tr><th>Pos</th><th>選手名</th><th>現実クラブ</th><th>保有</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// ---------------------------------------------------------------------------
// 画面2c: 過去シーズン
// ---------------------------------------------------------------------------

/** 直近に取得したアーカイブ。表の切り替えで再取得しないために持つ */
let archiveData = null;

/**
 * 過去シーズン画面の初期化。終了したシーズンだけを選ばせる。
 */
async function renderArchive() {
  const res = await callApi('listArchivedSeasons', {});
  const box = document.getElementById('ar-body');

  if (!res.ok) {
    setError('ar-body', '取得に失敗しました: ' + res.error);
    return;
  }
  if (res.data.length === 0) {
    document.getElementById('ar-season').innerHTML = '';
    box.innerHTML = '<p class="muted">終了したシーズンがまだありません。</p>';
    return;
  }

  fillSelect('ar-season', res.data, 'season_id', 'name');

  const sel = document.getElementById('ar-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadArchive;
    sel.dataset.bound = '1';
  }

  await loadArchive();
}

/**
 * 選択中のシーズンの記録を取得して描画する。
 *
 * 順位表・ランキング・チームスタッツ・各チームの予算とスカッドを
 * 1回の呼び出しでまとめて受け取る。
 */
async function loadArchive() {
  const seasonId = document.getElementById('ar-season').value;
  if (!seasonId) return;

  setLoading('ar-body');
  const res = await callApi('getSeasonArchive', { season_id: seasonId });

  if (!res.ok) {
    setError('ar-body', '取得に失敗しました: ' + res.error);
    return;
  }

  archiveData = res.data;
  const d = res.data;

  document.getElementById('ar-body').innerHTML = `
    <div class="seg-tabs" id="ar-tabs">
      <button class="seg-btn is-active" data-view="standings">順位表</button>
      <button class="seg-btn" data-view="rankings">個人成績</button>
      <button class="seg-btn" data-view="teams">
        チーム情報 <span class="seg-count">${d.teams.length}</span>
      </button>
    </div>
    <div id="ar-view"></div>`;

  document.querySelectorAll('#ar-tabs .seg-btn').forEach((b) => {
    b.onclick = () => showArchiveView(b.dataset.view);
  });
  showArchiveView('standings');
}

/**
 * アーカイブの表示を切り替える。
 *
 * @param {string} which - 'standings' | 'rankings' | 'teams'
 */
function showArchiveView(which) {
  const d = archiveData;
  if (!d) return;

  document.querySelectorAll('#ar-tabs .seg-btn').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.view === which);
  });

  const box = document.getElementById('ar-view');

  if (which === 'standings') {
    box.innerHTML = renderArchiveStandings(d);
    return;
  }
  if (which === 'rankings') {
    box.innerHTML = renderArchiveRankings(d.rankings);
    return;
  }
  box.innerHTML = renderArchiveTeams(d.teams);
}

/**
 * アーカイブの順位表。
 *
 * @param {Object} d
 * @returns {string}
 */
function renderArchiveStandings(d) {
  const s = d.standings;
  if (!s || !s.table || s.table.length === 0) {
    return '<p class="muted">承認済みのリーグ戦がありませんでした。</p>';
  }

  const rows = s.table.map((r) => `
    <tr${r.rank <= 2 ? ' class="rank-top"' : ''}>
      <td class="num">${r.rank}${r.tied ? '<span class="tag-none">同</span>' : ''}</td>
      <td>${esc(r.team_name)}${r.owner_memo ? '<span class="muted note-sm"> (' + esc(r.owner_memo) + ')</span>' : ''}</td>
      <td class="num">${r.played}</td>
      <td class="num">${r.won}</td>
      <td class="num">${r.drawn}</td>
      <td class="num">${r.lost}</td>
      <td class="num">${r.gf}</td>
      <td class="num">${r.ga}</td>
      <td class="num">${r.gd >= 0 ? '+' : ''}${r.gd}</td>
      <td class="num"><strong>${r.points}</strong></td>
    </tr>`).join('');

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr>
          <th>順位</th><th>チーム</th><th class="num">試合</th>
          <th class="num">勝</th><th class="num">分</th><th class="num">敗</th>
          <th class="num">得点</th><th class="num">失点</th><th class="num">差</th>
          <th class="num">勝点</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/**
 * アーカイブの個人成績。
 *
 * @param {Object} d getRankings の戻り
 * @returns {string}
 */
function renderArchiveRankings(d) {
  if (!d || d.match_count === 0) {
    return '<p class="muted">承認済みの試合がありませんでした。</p>';
  }

  const showApps = d.lineup_match_count > 0;
  const table = (title, list, key, unit) => {
    if (!list || list.length === 0) {
      return '<div><h4 class="rank-title">' + esc(title) + '</h4><p class="muted">該当なし</p></div>';
    }
    const rows = list.slice(0, 20).map((r) => `
      <tr>
        <td class="num">${r.rank}${r.tied ? '<span class="tag-none">同</span>' : ''}</td>
        <td><span class="pos pos-${esc(r.position)}">${esc(r.position)}</span> ${esc(r.name)}</td>
        <td class="muted">${esc(r.team_name)}</td>
        <td class="num"><strong>${esc(r[key])}</strong>${esc(unit)}</td>
        ${showApps ? '<td class="num muted">出場 ' + esc(r.apps || 0) + '</td>' : ''}
      </tr>`).join('');

    return '<div><h4 class="rank-title">' + esc(title) + '</h4>' +
      '<div class="table-wrap"><table class="data-table"><tbody>' + rows +
      '</tbody></table></div></div>';
  };

  return `
    <div class="rank-grid">
      ${table('得点', d.goals, 'goals', ' 点')}
      ${table('アシスト', d.assists, 'assists', ' 回')}
      ${table('セーブ数', d.saves, 'saves', ' 本')}
      ${table('セーブ数（1試合あたり）', d.saves_avg, 'saves_avg', ' 本')}
    </div>`;
}

/**
 * アーカイブの各チーム情報。予算とスカッドを折りたたんで並べる。
 *
 * @param {Object[]} teams
 * @returns {string}
 */
function renderArchiveTeams(teams) {
  if (!teams || teams.length === 0) return '<p class="muted">チームの記録がありません。</p>';

  return teams.map((t) => {
    const c = t.position_counts;

    const budget = t.budget_breakdown.length
      ? t.budget_breakdown
          .map((b) => '<tr><td>' + esc(b.reason) + '</td><td class="num' +
            (b.amount < 0 ? ' neg' : '') + '">' + esc(formatMoney(b.amount)) + '</td></tr>')
          .join('')
      : '<tr><td colspan="2" class="muted">取引なし</td></tr>';

    const squad = t.squad.length
      ? t.squad.map((p) => `
          <tr>
            <td>${posBadge(p)}</td>
            <td>${esc(p.name)}${playerMeta(p)}</td>
            <td class="muted">${esc(p.real_club)}</td>
            <td>${esc(p.acquisition_type)}</td>
            <td class="num">${esc(formatMoney(p.acquired_cost))}</td>
          </tr>`).join('')
      : '<tr><td colspan="5" class="muted">在籍なし</td></tr>';

    return `
      <details class="archive-team">
        <summary>
          <strong>${esc(t.team_name)}</strong>
          <span class="muted">
            ${t.total}名（GK${c.GK}/DF${c.DF}/MF${c.MF}/FW${c.FW}${t.foreign_count ? '・外国籍' + t.foreign_count : ''}）
            ／ 終了時予算 ${esc(formatMoney(t.budget_total))}
            ${t.manager ? '／ 監督 ' + esc(t.manager) : ''}
          </span>
        </summary>
        <h4 class="rank-title">予算の内訳</h4>
        <div class="table-wrap">
          <table class="data-table"><tbody>${budget}</tbody></table>
        </div>
        <h4 class="rank-title">スカッド</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr>
              <th>Pos</th><th>選手名</th><th>現実クラブ</th><th>獲得形態</th><th class="num">獲得額</th>
            </tr></thead>
            <tbody>${squad}</tbody>
          </table>
        </div>
      </details>`;
  }).join('');
}

/**
 * スカッド表の HTML を組み立てる。
 *
 * @param {Object[]} squad
 * @returns {string}
 */
function renderSquadTable(squad) {
  if (!squad || squad.length === 0) {
    return '<p class="muted">在籍選手がいません。</p>';
  }

  const rows = squad
    .map(
      (p) => `
      <tr>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}${playerMeta(p)}${p.eligible ? '' : ' <span class="tag-ng">対象外</span>'}</td>
        <td class="muted">${esc(p.real_club)}</td>
        <td>${esc(p.acquisition_type)}</td>
        <td class="num">${esc(formatMoney(p.acquired_cost))}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>Pos</th><th>選手名</th><th>現実クラブ</th><th>獲得形態</th><th class="num">獲得額</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/**
 * 予算内訳表の HTML を組み立てる。
 *
 * 残高は BudgetTx の合計（GAS 側で算出済み）。
 * ここでは内訳を金額の大きい順に並べて見せるだけ。
 *
 * @param {Object} budget
 * @returns {string}
 */
function renderBudgetTable(budget) {
  if (!budget.breakdown || budget.breakdown.length === 0) {
    return '<p class="muted">取引履歴がありません。</p>';
  }

  const sorted = budget.breakdown.slice().sort((a, b) => b.amount - a.amount);
  const rows = sorted
    .map(
      (b) => `
      <tr>
        <td>${esc(b.reason)}</td>
        <td class="num ${b.amount < 0 ? 'neg' : 'pos'}">${esc(formatMoney(b.amount))}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>区分</th><th class="num">金額</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot>
          <tr>
            <th>合計（現保有額）</th>
            <th class="num">${esc(formatMoney(budget.balance))}</th>
          </tr>
        </tfoot>
      </table>
    </div>
    <p class="muted note-sm">取引 ${budget.tx_count} 件の合計。残高はシートに保存せず毎回算出しています。</p>`;
}

// ---------------------------------------------------------------------------
// 画面3: マスタ管理（主催者限定）
// ---------------------------------------------------------------------------

/**
 * マスタ管理画面を描画する。
 * チーム・ユーザーのプルダウンを更新し、選手一覧を表示する。
 */
async function renderMaster() {
  if (currentUser.role !== 'organizer') return;

  const teams = await loadTeams(true);
  fillSelect('mu-team', teams, 'team_id', 'name', '（所属なし）');

  await renderClubSelects();
  await refreshPlayerList();
  await refreshUserList();
}

/**
 * 「カテゴリー → クラブ」の2段プルダウンを組み立てる。
 * Clubs シートが空の場合は自由入力にフォールバックする。
 */
async function renderClubSelects() {
  const data = await loadClubs();
  const catSel = document.getElementById('mp-category');
  if (!catSel) return;

  let html = '';
  data.categories.forEach((c) => {
    html += '<option value="' + esc(c) + '">' + esc(c) + '</option>';
  });
  html += '<option value="' + CLUB_OTHER + '">その他（自由入力）</option>';
  catSel.innerHTML = html;

  if (!catSel.dataset.bound) {
    catSel.onchange = onCategoryChange;
    catSel.dataset.bound = '1';
  }

  // Clubs シートが空なら最初から自由入力にしておく
  if (data.categories.length === 0) catSel.value = CLUB_OTHER;

  onCategoryChange();
}

/**
 * カテゴリー選択に応じてクラブ側のUIを切り替える。
 * 「その他」ならテキスト入力、それ以外ならクラブのプルダウンを出す。
 */
function onCategoryChange() {
  const category = document.getElementById('mp-category').value;
  const clubSel = document.getElementById('mp-club-select');
  const clubInput = document.getElementById('mp-club');
  const data = cache.clubs || { clubs: {} };

  if (category === CLUB_OTHER) {
    clubSel.style.display = 'none';
    clubInput.style.display = 'block';
    return;
  }

  clubSel.style.display = 'block';
  clubInput.style.display = 'none';

  const list = data.clubs[category] || [];
  clubSel.innerHTML = list
    .map((name) => '<option value="' + esc(name) + '">' + esc(name) + '</option>')
    .join('');
}

/**
 * 選手フォームで選択中のクラブ名を返す。
 * カテゴリーが「その他」ならテキスト入力の値を使う。
 *
 * @returns {string}
 */
function getSelectedClub() {
  const category = document.getElementById('mp-category').value;
  if (category === CLUB_OTHER) {
    return document.getElementById('mp-club').value.trim();
  }
  return document.getElementById('mp-club-select').value;
}

/**
 * 選手一覧を再取得して表に描画する。
 */
async function refreshPlayerList() {
  setLoading('mp-list');
  const players = await loadPlayers(true);

  if (players.length === 0) {
    document.getElementById('mp-list').innerHTML = '<p class="muted">選手が未登録です。</p>';
    return;
  }

  const rows = players
    .map(
      (p) => `
      <tr>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}${playerMeta(p)}</td>
        <td class="muted">${esc(p.real_club)}</td>
        <td>${p.eligible ? '<span class="tag-ok">可</span>' : '<span class="tag-ng">不可</span>'}</td>
      </tr>`
    )
    .join('');

  document.getElementById('mp-list').innerHTML = `
    <div class="table-wrap table-scroll">
      <table class="data-table">
        <thead><tr><th>Pos</th><th>選手名</th><th>現実クラブ</th><th>エントリー</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">登録 ${players.length} 名</p>`;
}

/**
 * ユーザー一覧を再取得して表に描画する。
 */
async function refreshUserList() {
  setLoading('mu-list');
  const res = await callApi('listUsers', {});

  if (!res.ok) {
    setError('mu-list', 'ユーザー一覧の取得に失敗しました: ' + res.error);
    return;
  }

  const teams = await loadTeams();
  const teamName = (id) => {
    const t = teams.find((x) => x.team_id === id);
    return t ? t.name : id;
  };

  const rows = res.data
    .map(
      (u) => `
      <tr>
        <td>${esc(u.display_name)}</td>
        <td class="muted">${esc(u.email)}</td>
        <td>${u.role === 'organizer' ? '主催者' : 'チーム'}</td>
        <td class="muted">${esc(u.team_id ? teamName(u.team_id) : '—')}</td>
      </tr>`
    )
    .join('');

  document.getElementById('mu-list').innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>表示名</th><th>メール</th><th>ロール</th><th>チーム</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/**
 * マスタ管理画面の各フォームに送信ハンドラを割り当てる。
 * initViews から1回だけ呼ばれる。
 */
function bindMasterForms() {
  const playerForm = document.getElementById('form-player');
  if (playerForm) playerForm.onsubmit = onSubmitPlayer;

  const teamForm = document.getElementById('form-team');
  if (teamForm) teamForm.onsubmit = onSubmitTeam;

  const userForm = document.getElementById('form-user');
  if (userForm) userForm.onsubmit = onSubmitUser;

  const csvForm = document.getElementById('form-csv');
  if (csvForm) csvForm.onsubmit = onSubmitCsv;
}

/**
 * 選手登録フォームの送信処理。
 * @param {Event} e
 */
async function onSubmitPlayer(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  setResult('mp-result', true, '送信中...');

  // ポジションは詳細（CB / CMF など）で選ばせる。
  // 大分類は GAS 側が詳細から導くので、ここでは送らない
  const res = await callApi('upsertPlayer', {
    name: document.getElementById('mp-name').value.trim(),
    detail_position: document.getElementById('mp-pos').value,
    age: document.getElementById('mp-age').value,
    nationality: document.getElementById('mp-nationality').value.trim(),
    real_club: getSelectedClub(),
    eligible: document.getElementById('mp-eligible').checked,
  });

  btn.disabled = false;

  if (res.ok) {
    setResult('mp-result', true, '登録しました。');

    // 選手名と年齢だけクリアする。
    // 連続登録しやすいようクラブ・ポジション・国籍の選択は残す
    document.getElementById('mp-name').value = '';
    document.getElementById('mp-age').value = '';
    document.getElementById('mp-eligible').checked = true;
    document.getElementById('mp-name').focus();

    await refreshPlayerList();
  } else {
    setResult('mp-result', false, '失敗: ' + res.error);
  }
}

/**
 * チーム登録フォームの送信処理。
 * @param {Event} e
 */
async function onSubmitTeam(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  setResult('tm-result', true, '送信中...');

  const res = await callApi('upsertTeam', {
    name: document.getElementById('tm-name').value.trim(),
    kind: document.getElementById('tm-kind').value,
    active: document.getElementById('tm-active').checked,
  });

  btn.disabled = false;

  if (res.ok) {
    setResult('tm-result', true, '登録しました。');
    e.target.reset();
    document.getElementById('tm-active').checked = true;
    await renderMaster();
  } else {
    setResult('tm-result', false, '失敗: ' + res.error);
  }
}

/**
 * ユーザー登録フォームの送信処理。
 * @param {Event} e
 */
async function onSubmitUser(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  btn.disabled = true;
  setResult('mu-result', true, '送信中...');

  const res = await callApi('upsertUser', {
    email: document.getElementById('mu-email').value.trim(),
    display_name: document.getElementById('mu-name').value.trim(),
    role: document.getElementById('mu-role').value,
    team_id: document.getElementById('mu-team').value,
  });

  btn.disabled = false;

  if (res.ok) {
    setResult('mu-result', true, '登録しました。新規メンバーは OAuth のテストユーザー追加も必要です。');
    e.target.reset();
    await refreshUserList();
  } else {
    setResult('mu-result', false, '失敗: ' + res.error);
  }
}

/**
 * CSV 一括登録フォームの送信処理。
 * @param {Event} e
 */
async function onSubmitCsv(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type=submit]');
  const csv = document.getElementById('mc-csv').value.trim();

  if (!csv) {
    setResult('mc-result', false, 'CSV が空です。');
    return;
  }

  btn.disabled = true;
  setResult('mc-result', true, '取込中...');

  const res = await callApi('importPlayersCsv', { csv });
  btn.disabled = false;

  if (!res.ok) {
    setResult('mc-result', false, '失敗: ' + res.error);
    return;
  }

  const d = res.data;
  let msg = `${d.added} 件を追加、${d.skipped} 件をスキップしました。`;
  if (d.errors && d.errors.length > 0) {
    msg += '\nエラー: ' + d.errors.join(' / ');
  }
  setResult('mc-result', d.errors.length === 0, msg);

  document.getElementById('mc-csv').value = '';
  await refreshPlayerList();
}

// ---------------------------------------------------------------------------
// 画面3: エントリー提出（Phase 2）
// ---------------------------------------------------------------------------

/** エントリー画面で現在チェックされている player_id の集合 */
let entrySelection = new Set();

/** 直近に取得したエントリー状況 */
let entryData = null;

/**
 * エントリー画面のシーズン／チーム選択を用意する。
 * 主催者はチームを選べる（代理提出）。team ロールは自チーム固定。
 */
async function renderEntry() {
  const seasons = await loadActiveSeasons();
  fillSelect('en-season', seasons, 'season_id', 'name');

  const seasonSel = document.getElementById('en-season');
  const teamSel = document.getElementById('en-team');
  const teamWrap = document.getElementById('en-team-wrap');

  if (currentUser.role === 'organizer') {
    const teams = await loadTeams();
    fillSelect('en-team', teams, 'team_id', 'name', 'チームを選択');
    teamWrap.style.display = 'flex';
  } else {
    teamWrap.style.display = 'none';
  }

  if (!seasonSel.dataset.bound) {
    seasonSel.onchange = loadEntryStatus;
    teamSel.onchange = loadEntryStatus;
    seasonSel.dataset.bound = '1';
  }

  await loadEntryStatus();
}

/**
 * 選択中のシーズン・チームのエントリー状況を取得して描画する。
 */
async function loadEntryStatus() {
  const seasonId = document.getElementById('en-season').value;
  const teamId = document.getElementById('en-team').value;
  const statusBox = document.getElementById('en-status');
  const pickerBox = document.getElementById('en-picker');

  entryData = null;
  entrySelection = new Set();
  pickerBox.innerHTML = '';
  const changeBox = document.getElementById('en-change');
  if (changeBox) changeBox.innerHTML = '';

  if (!seasonId) {
    statusBox.innerHTML = '<p class="muted">シーズンを選択してください。</p>';
    return;
  }
  if (currentUser.role === 'organizer' && !teamId) {
    statusBox.innerHTML = '<p class="muted">代理提出するチームを選択してください。</p>';
    return;
  }

  setLoading('en-status');

  // エントリー変更の欄は別の通信。待ち時間を重ねないよう、同時に取りに行く
  const changeLoad = loadEntryChange(seasonId, teamId || currentUser.team_id);

  const res = await callApi('getEntryStatus', { season_id: seasonId, team_id: teamId });
  if (!res.ok) {
    setError('en-status', 'エントリー状況の取得に失敗しました: ' + res.error);
    return;
  }

  entryData = res.data;
  entrySelection = new Set(res.data.selected_ids);

  renderEntryStatusBox();
  renderEntryPicker();
  await changeLoad;
}

// ---------------------------------------------------------------------------
// エントリー変更（自クラブのエントリー外選手と無償で1対1の入れ替え）
// ---------------------------------------------------------------------------

let entryChangeData = null;

/**
 * エントリー変更の欄を読み込む。
 *
 * 受付期間は日程表から GAS が判定する。画面は結果を出すだけ。
 */
async function loadEntryChange(seasonId, teamId) {
  const box = document.getElementById('en-change');
  if (!box) return;
  box.innerHTML = '';
  entryChangeData = null;
  if (!seasonId || !teamId) return;

  const res = await callApi('getEntryChangeStatus', { season_id: seasonId, team_id: teamId });
  if (!res.ok) {
    box.innerHTML = '<p class="msg-error">エントリー変更の情報を取得できませんでした: ' + esc(res.error) + '</p>';
    return;
  }

  entryChangeData = res.data;
  renderEntryChange();
}

/** 選手1人をプルダウン用の1行にする */
function entryChangeLabel(p) {
  const meta = [];
  if (Number(p.age) > 0) meta.push(p.age + '歳');
  if (p.foreign) meta.push('△' + (p.nationality || '外国籍'));
  return (p.detail_position || p.position) + ' ' + p.name +
    (meta.length ? '（' + meta.join(' ') + '）' : '');
}

function renderEntryChange() {
  const d = entryChangeData;
  const box = document.getElementById('en-change');
  const w = d.window;

  const fmt = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }) : '未設定');

  const period = w.start_at ? fmt(w.start_at) + ' 〜 ' + fmt(w.end_at) : '未設定';

  const outs = d.entered.filter((p) => p.swappable);
  const locked = d.entered.filter((p) => !p.swappable);

  let form;
  if (d.remaining <= 0) {
    form = '<p class="muted">このシーズンのエントリー変更は上限の ' + d.max + ' 名まで使い切りました。</p>';
  } else if (!d.can_change) {
    form = '<p class="muted">' + esc(w.reason) + '</p>';
  } else {
    form = `
      <div id="ec-rows"></div>
      <div class="form-actions">
        <button type="button" id="ec-add" class="btn btn-secondary btn-sm">＋ 組を追加</button>
        <button type="button" id="ec-swap" class="btn btn-primary">入れ替えを確定する</button>
      </div>
      <p class="muted note-sm">確定するとその場で反映されます。承認や精算を待つ必要はありません。</p>
      <span id="ec-result" class="form-msg"></span>`;
  }

  const lockedHtml = locked.length === 0 ? '' : `
    <details class="note-sm">
      <summary>外せない選手（${locked.length} 名）</summary>
      <ul>${locked.map((p) => '<li>' + esc(p.name) + ' — ' + esc(p.reason) + '</li>').join('')}</ul>
    </details>`;

  const history = d.history.length === 0 ? '' : `
    <h4 class="sub-head">変更履歴</h4>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>日時</th><th>外した選手</th><th>入れた選手</th></tr></thead>
        <tbody>${d.history.map((h) =>
          '<tr><td>' + esc(fmt(h.changed_at)) + '</td><td>' + esc(h.out_name) +
          '</td><td>' + esc(h.in_name) + '</td></tr>').join('')}</tbody>
      </table>
    </div>`;

  box.innerHTML = `
    <div class="card">
      <h3 class="sub-head">エントリー変更</h3>
      <p class="muted note-sm">
        エントリー済みの選手を外し、自クラブのエントリー外の選手を入れます。費用はかかりません。
        1シーズン <strong>${d.max} 名</strong>まで（使用済み ${d.used} 名・<strong>残り ${d.remaining} 名</strong>）。<br>
        受付期間: ${esc(period)}
      </p>
      ${form}
      ${lockedHtml}
      ${history}
    </div>`;

  if (document.getElementById('ec-rows')) {
    addEntryChangeRow();
    document.getElementById('ec-add').onclick = addEntryChangeRow;
    document.getElementById('ec-swap').onclick = onEntryChangeSwap;
  }
}

/**
 * 入れ替えの組を1行足す。残り人数を超えては足せない。
 */
function addEntryChangeRow() {
  const d = entryChangeData;
  const rows = document.getElementById('ec-rows');
  if (rows.children.length >= d.remaining) {
    setResult('ec-result', false, 'このシーズンはあと ' + d.remaining + ' 名までです。');
    return;
  }

  const outOptions = d.entered.filter((p) => p.swappable)
    .map((p) => '<option value="' + esc(p.player_id) + '">' + esc(entryChangeLabel(p)) + '</option>')
    .join('');
  const inOptions = d.candidates
    .map((p) => '<option value="' + esc(p.player_id) + '">' + esc(entryChangeLabel(p)) + '</option>')
    .join('');

  const row = document.createElement('div');
  row.className = 'claim-actions ec-row';
  row.innerHTML = `
    <label>外す選手
      <select class="ec-out"><option value="">選択</option>${outOptions}</select>
    </label>
    <span class="muted">⇄</span>
    <label>入れる選手
      <select class="ec-in"><option value="">選択</option>${inOptions}</select>
    </label>
    <button type="button" class="btn btn-secondary btn-sm ec-del">削除</button>`;
  row.querySelector('.ec-del').onclick = () => {
    row.remove();
    if (rows.children.length === 0) addEntryChangeRow();
  };
  rows.appendChild(row);
}

async function onEntryChangeSwap() {
  const d = entryChangeData;
  const pairs = [];
  let incomplete = false;

  document.querySelectorAll('#ec-rows .ec-row').forEach((row) => {
    const o = row.querySelector('.ec-out').value;
    const i = row.querySelector('.ec-in').value;
    if (!o && !i) return;
    if (!o || !i) { incomplete = true; return; }
    pairs.push({ out_player_id: o, in_player_id: i });
  });

  if (incomplete) {
    setResult('ec-result', false, '外す選手と入れる選手を両方選んでください。');
    return;
  }
  if (pairs.length === 0) {
    setResult('ec-result', false, '入れ替える選手を選んでください。');
    return;
  }

  const btn = document.getElementById('ec-swap');
  btn.disabled = true;
  setResult('ec-result', true, '送信中...');

  const res = await callApi('swapEntryPlayers', {
    season_id: d.season_id, team_id: d.team_id, pairs,
  });

  if (!res.ok) {
    setResult('ec-result', false, '入れ替えできません: ' + res.error);
    btn.disabled = false;
    return;
  }

  const summary = res.data.changes.map((c) => c.out_name + ' → ' + c.in_name).join(' ／ ');
  await loadEntryChange(d.season_id, d.team_id);

  const box = document.getElementById('en-change');
  const note = document.createElement('p');
  note.className = 'msg-ok';
  note.textContent = '反映しました: ' + summary + '（残り ' + res.data.remaining + ' 名）';
  box.prepend(note);
}

/**
 * 状態サマリー（チーム・提出状態・必要人数）を描画する。
 */
function renderEntryStatusBox() {
  const d = entryData;
  const box = document.getElementById('en-status');

  const badge = {
    未提出: 'tag-none',
    提出済: 'tag-pending',
    承認: 'tag-ok',
    差戻: 'tag-ng',
  }[d.entry_status] || 'tag-none';

  let notice = '';
  if (d.team_kind === '継続') {
    notice = d.entry_status === '承認'
      ? '<p class="msg-ok">スカッドの引継ぎは主催者が確定済みです。</p>'
      : '<p class="muted">継続チームのスカッド引継ぎは主催者が確定します。参加者の提出は不要です。</p>';
  } else if (d.season_status !== 'エントリー受付') {
    notice =
      '<p class="msg-error">このシーズンは現在「' + esc(d.season_status) +
      '」のため提出できません。エントリー受付中のみ提出できます。</p>';
  } else if (d.entry_status === '承認') {
    notice = '<p class="msg-ok">承認済みです。内容を変更するには主催者に差戻を依頼してください。</p>';
  } else if (d.entry_status === '差戻') {
    notice = '<p class="msg-error">差し戻されています。選び直して再提出してください。</p>';
  }

  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat">
        <span class="stat-label">チーム</span>
        <span class="stat-value">${esc(d.team_name)} <span class="tag-kind">${esc(d.team_kind)}</span></span>
      </div>
      <div class="stat">
        <span class="stat-label">提出状態</span>
        <span class="stat-value stat-sm"><span class="${badge}">${esc(d.entry_status)}</span></span>
      </div>
      <div class="stat">
        <span class="stat-label">必要人数</span>
        <span class="stat-value stat-sm">${esc(d.required.label)}</span>
      </div>
      <div class="stat">
        <span class="stat-label">選択可能な選手</span>
        <span class="stat-value stat-sm">${d.available_count} 名</span>
      </div>
    </div>
    ${notice}`;
}

/**
 * 選手選択UIを描画する。
 * 継続チームは選手を選ばないため、確認と提出ボタンだけ出す。
 */
function renderEntryPicker() {
  const d = entryData;
  const box = document.getElementById('en-picker');
  const editable = d.can_submit;

  if (d.team_kind === '継続') {
    const orgActions = d.can_confirm_carryover || d.can_cancel_carryover ? `
      <div class="form-actions">
        ${d.can_confirm_carryover ? '<button type="button" id="en-carry" class="btn btn-primary">引継ぎを確定する</button>' : ''}
        ${d.can_cancel_carryover ? '<button type="button" id="en-carry-cancel" class="btn btn-secondary btn-sm">確定を取り消す</button>' : ''}
        <span id="en-result" class="form-msg"></span>
      </div>` : '';
    box.innerHTML = `
      <h3 class="sub-head">引継ぎスカッドの確認</h3>
      <p class="muted">
        継続チームは前シーズンのスカッドをそのまま引き継ぎます（現在 ${d.selected_count} 名）。
        内容は「チーム閲覧」で確認できます。確定は主催者が行います。
      </p>${orgActions}`;
    const run = async (action, label) => {
      setResult('en-result', true, label + '中...');
      const res = await callApi(action, { season_id: d.season_id, team_id: d.team_id });
      if (!res.ok) {
        setResult('en-result', false, label + 'できません: ' + res.error);
        return;
      }
      await loadEntryStatus();
    };
    const c1 = document.getElementById('en-carry');
    if (c1) c1.onclick = () => run('confirmCarryover', '確定');
    const c2 = document.getElementById('en-carry-cancel');
    if (c2) c2.onclick = () => run('cancelCarryover', '取消');
    return;
  }

  const byPos = { GK: [], DF: [], MF: [], FW: [] };
  d.available.forEach((p) => {
    if (byPos[p.position]) byPos[p.position].push(p);
  });

  let html = '<h3 class="sub-head">選手を選ぶ</h3>';
  html += '<div id="en-counter" class="entry-counter"></div>';

  ['GK', 'DF', 'MF', 'FW'].forEach((pos) => {
    const list = byPos[pos];
    if (list.length === 0) return;

    html += `
      <div class="pos-group">
        <div class="pos-group-head">
          <span class="pos pos-${pos}">${pos}</span>
          <span class="muted" id="en-count-${pos}"></span>
        </div>
        <div class="player-grid">`;

    list.forEach((p) => {
      const checked = entrySelection.has(p.player_id) ? 'checked' : '';
      html += `
          <label class="player-chip">
            <input type="checkbox" class="en-pick" value="${esc(p.player_id)}" ${checked} ${editable ? '' : 'disabled'} />
            <span class="player-chip-name">${esc(p.name)}</span>
            <span class="player-chip-club">${esc(p.real_club)}</span>
          </label>`;
    });

    html += '</div></div>';
  });

  html += `
    <div class="form-actions">
      <button type="button" id="en-submit" class="btn btn-primary">提出する</button>
      <button type="button" id="en-clear" class="btn btn-secondary btn-sm">選択をすべて解除</button>
      <span id="en-result" class="form-msg"></span>
    </div>`;

  box.innerHTML = html;

  box.querySelectorAll('.en-pick').forEach((cb) => {
    cb.onchange = () => {
      if (cb.checked) entrySelection.add(cb.value);
      else entrySelection.delete(cb.value);
      updateEntryCounter();
    };
  });

  document.getElementById('en-submit').onclick = onSubmitEntry;
  document.getElementById('en-clear').onclick = () => {
    entrySelection.clear();
    box.querySelectorAll('.en-pick').forEach((cb) => { cb.checked = false; });
    updateEntryCounter();
  };

  updateEntryCounter();
}

/**
 * 選択人数のカウンタとポジション別内訳を更新し、
 * 必要人数に満たない場合は提出ボタンを無効にする。
 *
 * 最終的な人数判定は GAS 側でも行う（クライアント側は操作性のため）。
 */
function updateEntryCounter() {
  const d = entryData;
  if (!d) return;

  const counts = { GK: 0, DF: 0, MF: 0, FW: 0 };
  d.available.forEach((p) => {
    if (entrySelection.has(p.player_id) && counts[p.position] !== undefined) {
      counts[p.position]++;
    }
  });

  const n = entrySelection.size;
  const exact = d.required.exact;
  const okCount = exact === null
    ? n >= d.required.min && n <= d.required.max
    : n === exact;

  const counter = document.getElementById('en-counter');
  if (counter) {
    counter.className = 'entry-counter ' + (okCount ? 'entry-ok' : 'entry-ng');
    counter.innerHTML =
      '<strong>' + n + ' / ' + esc(d.required.label) + '</strong>' +
      '<span class="muted">GK' + counts.GK + ' / DF' + counts.DF +
      ' / MF' + counts.MF + ' / FW' + counts.FW + '</span>';
  }

  ['GK', 'DF', 'MF', 'FW'].forEach((pos) => {
    const el = document.getElementById('en-count-' + pos);
    if (el) el.textContent = counts[pos] + ' 名選択中';
  });

  const btn = document.getElementById('en-submit');
  if (btn) btn.disabled = !okCount || !d.can_submit;
}

/**
 * エントリーを提出する。
 */
async function onSubmitEntry() {
  const btn = document.getElementById('en-submit');
  btn.disabled = true;
  setResult('en-result', true, '送信中...');

  const res = await callApi('submitEntryList', {
    season_id: entryData.season_id,
    team_id: entryData.team_id,
    player_ids: Array.from(entrySelection),
  });

  if (res.ok) {
    setResult('en-result', true, res.data.count + ' 名で提出しました。主催者の承認をお待ちください。');
    await loadEntryStatus();
  } else {
    setResult('en-result', false, '提出できません: ' + res.error);
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 画面4: エントリー承認（主催者限定）
// ---------------------------------------------------------------------------

/**
 * 承認画面のシーズン選択を用意する。
 */
async function renderApproval() {
  if (currentUser.role !== 'organizer') return;

  const seasons = await loadActiveSeasons();
  fillSelect('ap-season', seasons, 'season_id', 'name');

  const sel = document.getElementById('ap-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadApprovalList;
    document.getElementById('ap-status-save').onclick = onSaveSeasonStatus;
    sel.dataset.bound = '1';
  }

  await renderSeasonStatusSelect();
  await loadApprovalList();
}

/**
 * シーズン状態のプルダウンを用意し、現在の状態を選択状態にする。
 * 選択肢は GAS 側の SEASON_STATUSES を正とする。
 */
async function renderSeasonStatusSelect() {
  const seasonId = document.getElementById('ap-season').value;
  const sel = document.getElementById('ap-season-status');
  if (!sel) return;

  const res = await callApi('listSeasonStatuses', {});
  const list = res.ok ? res.data : [];

  sel.innerHTML = list
    .map((s) => '<option value="' + esc(s) + '">' + esc(s) + '</option>')
    .join('');

  const seasons = await loadSeasons(true);
  const cur = seasons.find((s) => s.season_id === seasonId);
  if (cur) sel.value = cur.status;
}

/**
 * シーズン状態を変更する。
 * エントリー受付・移籍市場などのフェーズ切替に使う。
 */
async function onSaveSeasonStatus() {
  const seasonId = document.getElementById('ap-season').value;
  const status = document.getElementById('ap-season-status').value;
  if (!seasonId) return;

  const btn = document.getElementById('ap-status-save');
  btn.disabled = true;
  setResult('ap-status-result', true, '変更中...');

  const res = await callApi('setSeasonStatus', { season_id: seasonId, status });
  btn.disabled = false;

  if (res.ok) {
    setResult('ap-status-result', true, 'シーズン状態を「' + status + '」に変更しました。');
    cache.seasons = null;
    await loadSeasons(true);
  } else {
    setResult('ap-status-result', false, '変更できません: ' + res.error);
  }
}

/**
 * 全チームの提出状況を取得して表に描画する。
 */
async function loadApprovalList() {
  const seasonId = document.getElementById('ap-season').value;
  const box = document.getElementById('ap-body');

  if (!seasonId) {
    box.innerHTML = '<p class="muted">シーズンを選択してください。</p>';
    return;
  }

  setLoading('ap-body');

  const res = await callApi('listEntryLists', { season_id: seasonId });
  if (!res.ok) {
    setError('ap-body', '提出状況の取得に失敗しました: ' + res.error);
    return;
  }

  const badgeClass = {
    未提出: 'tag-none',
    提出済: 'tag-pending',
    承認: 'tag-ok',
    差戻: 'tag-ng',
  };

  // 継続チームは参加者が提出しない。主催者が引継ぎを確定する（準備中から）
  const rows = res.data
    .map((e) => {
      const canAct = e.status === '提出済';
      const ops = e.kind === '継続' && !canAct
        ? `<button class="btn btn-sm btn-primary ap-carry" data-team="${esc(e.team_id)}" ${e.can_confirm ? '' : 'disabled'}>引継ぎ確定</button>
          <button class="btn btn-sm btn-secondary ap-carry-cancel" data-team="${esc(e.team_id)}" ${e.can_cancel ? '' : 'disabled'}>確定を取消</button>`
        : `<button class="btn btn-sm btn-primary ap-approve" data-team="${esc(e.team_id)}" ${canAct ? '' : 'disabled'}>承認</button>
          <button class="btn btn-sm btn-secondary ap-reject" data-team="${esc(e.team_id)}" ${canAct ? '' : 'disabled'}>差戻</button>`;
      return `
      <tr>
        <td>${esc(e.team_name)}</td>
        <td><span class="tag-kind">${esc(e.kind)}</span></td>
        <td><span class="${badgeClass[e.status] || 'tag-none'}">${esc(e.status)}</span></td>
        <td class="num">${e.count}</td>
        <td class="num muted">${e.pending}</td>
        <td class="num muted">${e.active}</td>
        <td>${ops}</td>
      </tr>`;
    })
    .join('');

  const carryLeft = res.data.filter((e) => e.can_confirm).length;
  const bulk = res.data.some((e) => e.kind === '継続') ? `
    <div class="form-actions">
      <button type="button" id="ap-carry-all" class="btn btn-primary" ${carryLeft > 0 ? '' : 'disabled'}>
        継続チームの引継ぎをまとめて確定（未確定 ${carryLeft} チーム）
      </button>
      <span class="muted note-sm">継続チームは参加者の提出なしで、主催者が確定します（「準備中」「エントリー受付」のあいだ）。</span>
    </div>` : '';

  box.innerHTML = `${bulk}
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>チーム</th><th>種別</th><th>状態</th>
            <th class="num">提出人数</th><th class="num">申請中</th><th class="num">在籍</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p id="ap-result" class="form-msg"></p>`;

  box.querySelectorAll('.ap-approve').forEach((b) => {
    b.onclick = () => onApprovalAction('approveEntryList', b.dataset.team, '承認');
  });
  box.querySelectorAll('.ap-reject').forEach((b) => {
    b.onclick = () => onApprovalAction('rejectEntryList', b.dataset.team, '差戻');
  });
  box.querySelectorAll('.ap-carry').forEach((b) => {
    b.onclick = () => onApprovalAction('confirmCarryover', b.dataset.team, '引継ぎを確定');
  });
  box.querySelectorAll('.ap-carry-cancel').forEach((b) => {
    b.onclick = () => onApprovalAction('cancelCarryover', b.dataset.team, '確定を取消');
  });
  const all = document.getElementById('ap-carry-all');
  if (all) all.onclick = () => onConfirmAllCarryover(seasonId, carryLeft);
}

/**
 * 未確定の継続チームの引継ぎをまとめて確定する。
 * 人数が範囲外のチームは確定せず、理由を出す。
 */
async function onConfirmAllCarryover(seasonId, n) {
  if (!confirm('未確定の継続チーム ' + n + ' チームの引継ぎを確定します。よろしいですか？')) return;
  const btn = document.getElementById('ap-carry-all');
  btn.disabled = true;
  setResult('ap-result', true, '確定中...');

  const res = await callApi('confirmCarryover', { season_id: seasonId });
  if (!res.ok) {
    btn.disabled = false;
    setResult('ap-result', false, '確定できません: ' + res.error);
    return;
  }
  const skipped = res.data.skipped.filter((s) => s.reason !== '確定済みです');
  await loadApprovalList();
  setResult('ap-result', skipped.length === 0,
    res.data.confirmed.length + ' チームの引継ぎを確定しました。' +
    (skipped.length ? ' 確定できなかったチーム: ' + skipped.map((s) => s.team_name + '（' + s.reason + '）').join(' / ') : ''));
}

/**
 * 承認／差戻を実行する。
 *
 * @param {string} action   approveEntryList | rejectEntryList
 * @param {string} teamId
 * @param {string} label    表示用の操作名
 */
async function onApprovalAction(action, teamId, label) {
  const seasonId = document.getElementById('ap-season').value;

  if (action === 'rejectEntryList') {
    if (!confirm('このチームのエントリーを差し戻します。申請中のスカッドは削除されます。よろしいですか？')) {
      return;
    }
  }

  setResult('ap-result', true, label + '中...');

  const res = await callApi(action, { season_id: seasonId, team_id: teamId });

  if (res.ok) {
    await loadApprovalList();
    setResult('ap-result', true, label + 'しました。');
  } else {
    setResult('ap-result', false, label + 'できません: ' + res.error);
  }
}

// ---------------------------------------------------------------------------
// 画面4: 移籍申請（Phase 3）
// ---------------------------------------------------------------------------

/** 直近に取得した移籍オプション */
let transferData = null;

/**
 * 移籍画面のシーズン／チーム選択を用意する。
 */
async function renderTransfer() {
  const seasons = await loadActiveSeasons();
  fillSelect('tr-season', seasons, 'season_id', 'name');

  const seasonSel = document.getElementById('tr-season');
  const teamSel = document.getElementById('tr-team');

  if (currentUser.role === 'organizer') {
    fillSelect('tr-team', await loadTeams(), 'team_id', 'name', 'チームを選択');
    document.getElementById('tr-team-wrap').style.display = 'flex';
  } else {
    document.getElementById('tr-team-wrap').style.display = 'none';
  }

  if (!seasonSel.dataset.bound) {
    seasonSel.onchange = loadTransferOptions;
    teamSel.onchange = loadTransferOptions;
    document.getElementById('tr-method').onchange = onTransferMethodChange;
    document.getElementById('tr-pos').onchange = renderTransferPlayerSelect;
    document.getElementById('tr-from').onchange = renderTransferPlayerSelect;
    document.getElementById('tr-player').onchange = updateTransferPreview;
    document.getElementById('tr-fee').oninput = updateTransferPreview;
    document.getElementById('tr-submit').onclick = onSubmitTransfer;
    bindMoneyEcho('tr-fee', 'tr-fee-echo');
    seasonSel.dataset.bound = '1';
  }

  await loadTransferOptions();
}

/**
 * 市場状況・予算・獲得候補を取得して画面を組み立てる。
 */
async function loadTransferOptions() {
  const seasonId = document.getElementById('tr-season').value;
  const teamId = document.getElementById('tr-team').value;
  const marketBox = document.getElementById('tr-market');
  const formWrap = document.getElementById('tr-form-wrap');

  transferData = null;
  formWrap.style.display = 'none';

  if (!seasonId) {
    marketBox.innerHTML = '<p class="muted">シーズンを選択してください。</p>';
    return;
  }
  if (currentUser.role === 'organizer' && !teamId) {
    document.getElementById('ea-card').style.display = 'none';
    marketBox.innerHTML = '<p class="muted">代理申請するチームを選択してください。</p>';
    document.getElementById('tr-list').innerHTML = '';
    return;
  }

  setLoading('tr-market');

  // 下の移籍一覧とエントリー追加も同時に投げておく。順に待つと通信が本数ぶん並ぶ
  prefetchApi('listTransfers', { season_id: seasonId });
  prefetchApi('getEntryAddStatus', { season_id: seasonId, team_id: teamId });

  const res = await callApi('getTransferOptions', { season_id: seasonId, team_id: teamId });
  if (!res.ok) {
    setError('tr-market', '移籍情報の取得に失敗しました: ' + res.error);
    return;
  }

  transferData = res.data;
  renderTransferMarketBox();
  loadEntryAdd(seasonId, teamId);

  if (res.data.market_open) {
    formWrap.style.display = 'block';
    renderTransferTeamSelect();
    renderTransferMethodSelect();
    renderTransferPlayerSelect();
  }

  await loadTransferList();
}

/** getEntryAddStatus の結果 */
let entryAddData = null;

/** 追加が済んだときの知らせ。画面を読み直したあとに1回だけ出す */
let entryAddFlash = '';

/**
 * エントリー追加（第一次移籍期間の初日だけ）の欄を読み込む。
 *
 * 第一次移籍期間のあいだだけ出す。主催者は代行できるので、チームを選べばいつでも出す。
 *
 * @param {string} seasonId
 * @param {string} teamId
 */
async function loadEntryAdd(seasonId, teamId) {
  const card = document.getElementById('ea-card');
  const isOrg = currentUser.role === 'organizer';
  const show = (transferData && transferData.season_status === '移籍市場1') || isOrg;
  card.style.display = show ? 'block' : 'none';
  entryAddData = null;
  if (!show) return;

  setLoading('ea-box');
  const res = await callApi('getEntryAddStatus', { season_id: seasonId, team_id: teamId });
  if (!res.ok) {
    setError('ea-box', 'エントリー追加の情報を取得できませんでした: ' + res.error);
    return;
  }
  entryAddData = res.data;
  renderEntryAdd();
}

/** エントリー追加の欄を組み立てる */
function renderEntryAdd() {
  const d = entryAddData;
  const box = document.getElementById('ea-box');
  if (!d) return;

  const b = d.budget || { available: 0 };
  const s = d.squad || { projected: 0 };
  const flash = entryAddFlash;
  entryAddFlash = '';
  const head = `
    ${flash ? '<p class="msg-ok"><strong>' + esc(flash) + '</strong></p>' : ''}
    <p class="${d.window.open ? 'msg-ok' : 'msg-error'}">${esc(d.window.reason)}</p>
    ${d.organizer_override ? '<p class="muted note-sm">主催者は期間外でも代行できます。</p>' : ''}
    <p class="muted note-sm">
      費用: ${esc(d.youth_max_age + 1)}歳以上 ${esc(formatMoney(d.cost_senior))} ／
      ${esc(d.youth_max_age)}歳以下 ${esc(formatMoney(d.cost_youth))}（年齢は名簿の値）。
      使える予算 ${esc(formatMoney(b.available))}・スカッド ${esc(s.projected)} / ${esc(d.squad_max)} 名
    </p>`;

  const history = d.history.length === 0 ? '' : `
    <h3 class="sub-head">今シーズンに追加した選手</h3>
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th>選手</th><th class="num">年齢</th><th class="num">費用</th></tr></thead>
      <tbody>${d.history.map((h) => `<tr>
        <td>${esc(h.position)} ${esc(h.name)}</td>
        <td class="num">${esc(h.age)}</td>
        <td class="num">${esc(formatMoney(h.cost))}</td></tr>`).join('')}</tbody>
    </table></div>`;

  if (!d.can_add) {
    box.innerHTML = head + history;
    return;
  }

  const rows = d.candidates.map((c) => `<tr>
    <td><input type="checkbox" class="ea-pick" value="${esc(c.player_id)}"
      data-cost="${esc(c.cost === null ? '' : c.cost)}" ${c.cost === null ? 'disabled' : ''} /></td>
    <td>${esc(c.detail_position || c.position)} ${esc(c.name)}</td>
    <td class="num">${c.age > 0 ? esc(c.age) : '<span class="muted">—</span>'}</td>
    <td class="num">${c.cost === null ? '<span class="muted">' + esc(c.reason) + '</span>' : esc(formatMoney(c.cost))}</td>
  </tr>`).join('');

  box.innerHTML = head + (d.candidates.length === 0
    ? '<p class="muted">追加できるエントリー外の選手はいません。</p>'
    : `
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th></th><th>選手</th><th class="num">年齢</th><th class="num">費用</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <div class="form-actions">
      <span id="ea-total" class="muted">選んだ選手: 0 名・合計 ${esc(formatMoney(0))}</span>
      <button type="button" id="ea-submit" class="btn btn-primary" disabled>選んだ選手を追加する</button>
      <span id="ea-result" class="form-msg"></span>
    </div>`) + history;

  const update = () => {
    const picked = [...document.querySelectorAll('.ea-pick:checked')];
    const total = picked.reduce((sum, el) => sum + Number(el.dataset.cost || 0), 0);
    document.getElementById('ea-total').textContent =
      '選んだ選手: ' + picked.length + ' 名・合計 ' + formatMoney(total);
    document.getElementById('ea-submit').disabled = picked.length === 0;
  };
  document.querySelectorAll('.ea-pick').forEach((el) => { el.onchange = update; });
  const btn = document.getElementById('ea-submit');
  if (btn) btn.onclick = onSubmitEntryAdd;
}

/** 選んだ選手をエントリー追加する */
async function onSubmitEntryAdd() {
  const picked = [...document.querySelectorAll('.ea-pick:checked')];
  if (picked.length === 0) return;
  const total = picked.reduce((sum, el) => sum + Number(el.dataset.cost || 0), 0);
  if (!confirm(picked.length + ' 名をエントリー追加します。予算から ' + formatMoney(total) +
      ' が引かれ、取り消せません。追加した選手は今シーズン中は他クラブへ移籍できません。よろしいですか？')) {
    return;
  }

  const btn = document.getElementById('ea-submit');
  btn.disabled = true;
  setResult('ea-result', true, '送信中...');

  const res = await callApi('addEntryPlayers', {
    season_id: entryAddData.season_id,
    team_id: entryAddData.team_id,
    player_ids: picked.map((el) => el.value),
  });

  if (!res.ok) {
    btn.disabled = false;
    setResult('ea-result', false, '追加できません: ' + res.error);
    return;
  }

  const names = res.data.added.map((a) => a.name).join('・');
  entryAddFlash = names + ' を追加しました（' + formatMoney(res.data.total) + '）。';
  await loadTransferOptions();
}

/**
 * 市場の状況と自チームの予算・人数を表示する。
 */
function renderTransferMarketBox() {
  const d = transferData;
  const box = document.getElementById('tr-market');

  if (!d.market_open) {
    // 閉まったあとも、下の一覧で売り手の同意・主催者の承認はできる
    const reason = d.market_closed_reason ||
      '現在は移籍市場の期間外です（シーズン状態: ' + d.season_status + '）。';
    box.innerHTML =
      '<p class="msg-error">' + esc(reason) + '</p>' +
      (d.response_until
        ? '<p class="muted note-sm">売り手の同意・主催者の承認は ' +
          esc(toDatetimeLocal(new Date(new Date(d.response_until).getTime() - 1).toISOString()).slice(0, 10)) +
          ' まで可能です。</p>'
        : '');
    return;
  }

  const b = d.budget || { balance: 0, reserved: 0, available: 0 };
  const s = d.squad || { active: 0, projected: 0 };

  const discountBadge = d.is_discount_time
    ? '<span class="tag-ok">割引時間帯</span>'
    : '<span class="tag-none">通常価格</span>';

  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat">
        <span class="stat-label">移籍市場</span>
        <span class="stat-value">第${d.window}次 ${discountBadge}</span>
      </div>
      <div class="stat">
        <span class="stat-label">使える予算</span>
        <span class="stat-value">${esc(formatMoney(b.available))}</span>
      </div>
      <div class="stat">
        <span class="stat-label">承認待ちで確保中</span>
        <span class="stat-value stat-sm">${esc(formatMoney(b.reserved))}</span>
      </div>
      <div class="stat">
        <span class="stat-label">スカッド人数</span>
        <span class="stat-value stat-sm">${s.active} 名（見込み ${s.projected}）</span>
      </div>
    </div>
    <p class="muted note-sm">
      使える予算 = 残高 ${esc(formatMoney(b.balance))} − 承認待ちで確保中 ${esc(formatMoney(b.reserved))}。
      サーバー時刻 ${esc(toDatetimeLocal(d.server_time).replace('T', ' '))}
    </p>`;
}

/**
 * 移籍形態のプルダウンを組み立てる。
 * オークションは主催者が別画面で登録するため、ここには出さない。
 */
function renderTransferMethodSelect() {
  const sel = document.getElementById('tr-method');
  const list = transferData.methods.filter((m) => m.method !== 'オークション');

  sel.innerHTML = list
    .map((m) => {
      const cost = m.needs_fee ? '交渉額' : formatMoney(m.fixed_cost);
      const disc = m.discounted ? '・割引中' : '';
      // 特別・無効化特別は最終日の23:00で終わる。選べないようにして理由を出す
      if (m.closed) {
        return '<option value="' + esc(m.method) + '" disabled>' +
          esc(m.method) + '（受付終了）</option>';
      }
      return '<option value="' + esc(m.method) + '">' +
        esc(m.method) + '（' + esc(cost) + esc(disc) + '）</option>';
    })
    .join('');

  // 先頭が選べないときは、選べる最初の形態に合わせる
  const firstOpen = list.find((m) => !m.closed);
  if (firstOpen) sel.value = firstOpen.method;

  onTransferMethodChange();
}

/**
 * 形態に応じて交渉額の入力欄を出し分ける。
 */
function onTransferMethodChange() {
  const method = document.getElementById('tr-method').value;
  const info = (transferData.methods || []).find((m) => m.method === method);
  const feeWrap = document.getElementById('tr-fee-wrap');

  feeWrap.style.display = info && info.needs_fee ? 'flex' : 'none';
  renderTransferPlayerSelect();
}

/**
 * 相手チームのプルダウンを組み立てる。
 *
 * 獲得できる選手は全チーム分で数百人になり、ポジションだけでは
 * 目当ての選手を探しきれない。どの移籍形態でも、先にチームで絞れるようにする。
 * 選び直しても、前に選んでいたチームがまだあれば残す。
 */
function renderTransferTeamSelect() {
  const sel = document.getElementById('tr-from');
  const prev = sel.value;

  const names = {};
  (transferData.targets || []).forEach((p) => {
    if (p.team_id) names[p.team_id] = p.team_name || p.team_id;
  });

  const ids = Object.keys(names).sort((a, b) => names[a].localeCompare(names[b], 'ja'));
  sel.innerHTML =
    '<option value="">すべて</option>' +
    ids.map((id) => '<option value="' + esc(id) + '">' + esc(names[id]) + '</option>').join('');

  if (prev && names[prev]) sel.value = prev;
}

/**
 * 対象選手のプルダウンを組み立てる（相手チーム・ポジション → 選手）。
 *
 * 承認待ちの申請がある選手と、特別ルールでプロテクト中の選手は選べないようにする。
 * 最終的な可否判定は GAS 側でも行う。
 */
function renderTransferPlayerSelect() {
  if (!transferData) return;

  const pos = document.getElementById('tr-pos').value;
  const from = document.getElementById('tr-from').value;
  const method = document.getElementById('tr-method').value;
  const sel = document.getElementById('tr-player');

  let list = (transferData.targets || []).slice();
  if (from) list = list.filter((p) => p.team_id === from);
  if (pos) list = list.filter((p) => p.position === pos);

  sel.innerHTML =
    '<option value="">選手を選択</option>' +
    list
      .map((p) => {
        const isSpecial = method === '特別' || method === '無効化特別';
        const blockedPending = p.pending;
        const blockedProtect = method === '特別' && p.protected;
        // 期限付き・オークション・特別で今シーズン既に動いた選手。
        // プロテクトと違い無効化特別でも破れないので、両方で落とす
        const blockedMoved = isSpecial && p.special_blocked;
        const disabled =
          blockedPending || blockedProtect || blockedMoved ? ' disabled' : '';

        let note = '';
        if (blockedPending) note = ' ⏳承認待ちあり';
        else if (blockedProtect) note = ' 🛡プロテクト中';
        else if (blockedMoved) note = ' 🔒今季移籍済';
        else if (p.protected) note = ' 🛡';

        return '<option value="' + esc(p.player_id) + '"' + disabled + '>' +
          esc(p.detail_position || p.position) + ' ' + esc(p.name) + '（' + esc(p.team_name) + '）' +
          esc(note) + '</option>';
      })
      .join('');

  updateTransferPreview();
}

/**
 * 選んだ形態と交渉額から、買い手支払・売り手受取をその場で表示する。
 *
 * これは操作性のための概算表示。確定額は申請時に GAS が再計算する。
 */
function updateTransferPreview() {
  const d = transferData;
  if (!d) return;

  const method = document.getElementById('tr-method').value;
  const info = (d.methods || []).find((m) => m.method === method);
  const box = document.getElementById('tr-preview');
  const btn = document.getElementById('tr-submit');
  if (!info) return;

  const playerId = document.getElementById('tr-player').value;
  const fee = unitToYen(document.getElementById('tr-fee').value);

  let cost;
  let payout;

  if (info.needs_fee) {
    cost = fee;
    // サーバーと同じく10万の位で四捨五入して100万円単位にする
    payout = Math.round((fee * d.seller_rate_normal) / MONEY_UNIT) * MONEY_UNIT;
  } else {
    cost = info.fixed_cost;
    payout = info.payout;
  }

  const available = d.budget ? d.budget.available : 0;
  const enough = cost > 0 && cost <= available;
  const ready = !!playerId && enough;

  const rows = [
    ['買い手の支払', formatMoney(cost)],
    ['売り手の受取', formatMoney(payout)],
    ['申請後の使える予算', formatMoney(available - cost)],
  ];

  box.className = 'cost-preview ' + (ready ? 'cost-ok' : 'cost-ng');
  box.innerHTML =
    rows
      .map((r) => '<div><span class="muted">' + esc(r[0]) + '</span><strong>' + esc(r[1]) + '</strong></div>')
      .join('') +
    (info.discounted ? '<div class="cost-note">最終日割引が適用されています</div>' : '') +
    (!enough && cost > 0 ? '<div class="cost-note">使える予算を超えています</div>' : '') +
    (info.needs_seller_approval
      ? '<div class="cost-note">申請後、売り手チームの同意 → 主催者承認 の順に進みます</div>'
      : '<div class="cost-note">交渉なしの形態です。申請後すぐ主催者承認に進みます</div>');

  btn.disabled = !ready;
}

/**
 * 移籍を申請する。
 */
async function onSubmitTransfer() {
  const btn = document.getElementById('tr-submit');
  btn.disabled = true;
  setResult('tr-result', true, '送信中...');

  const res = await callApi('requestTransfer', {
    season_id: transferData.season_id,
    // GAS 側は to_team で受け取る（team_id ではない）
    to_team: transferData.team_id,
    player_id: document.getElementById('tr-player').value,
    method: document.getElementById('tr-method').value,
    gross_fee: unitToYen(document.getElementById('tr-fee').value),
  });

  if (res.ok) {
    const d = res.data;
    setResult(
      'tr-result',
      true,
      '申請しました（' + formatMoney(d.cost_to_buyer) + '）。状態: ' + d.status +
        (d.discounted ? ' ※割引適用' : '')
    );
    document.getElementById('tr-fee').value = '';
    await loadTransferOptions();
  } else {
    setResult('tr-result', false, '申請できません: ' + res.error);
    btn.disabled = false;
  }
}

/**
 * 自チームが関与する移籍の一覧を描画する。
 */
async function loadTransferList() {
  const seasonId = document.getElementById('tr-season').value;
  const box = document.getElementById('tr-list');
  if (!seasonId) return;

  setLoading('tr-list');

  const res = await callApi('listTransfers', { season_id: seasonId });
  if (!res.ok) {
    setError('tr-list', '移籍一覧の取得に失敗しました: ' + res.error);
    return;
  }
  if (res.data.length === 0) {
    box.innerHTML = '<p class="muted">移籍の記録はまだありません。</p>';
    return;
  }

  box.innerHTML = renderTransferTable(res.data, true) + '<p id="tr-list-result" class="form-msg"></p>';

  box.querySelectorAll('.tr-agree').forEach((b) => {
    b.onclick = () => onRespondTransfer(b.dataset.id, true);
  });
  box.querySelectorAll('.tr-decline').forEach((b) => {
    b.onclick = () => onRespondTransfer(b.dataset.id, false);
  });
}

/**
 * 移籍テーブルの HTML を組み立てる。
 *
 * @param {Object[]} rows
 * @param {boolean} withRespond 売り手応答ボタンを出すか
 * @returns {string}
 */
function renderTransferTable(rows, withRespond) {
  const badge = {
    売り手承認待ち: 'tag-pending',
    主催者承認待ち: 'tag-pending',
    承認: 'tag-ok',
    売り手拒否: 'tag-ng',
    差戻: 'tag-ng',
  };

  // 交渉相手のオーナーに X で連絡できるようにする
  const teamById = {};
  (cache.teams || []).forEach((t) => { teamById[t.team_id] = t; });

  const counterparty = (t) => {
    // 自分が買い手なら相手は売り手。逆も同じ。主催者にはどちらも「相手」ではない
    const myTeam = currentUser.team_id;
    const otherId = t.to_team === myTeam ? t.from_team : t.to_team;
    const other = teamById[otherId];
    if (!other) return '<span class="muted">—</span>';
    return xLinkHtml(other.owner_x_id);
  };

  const body = rows
    .map((t) => {
      let actions = '';
      if (withRespond && t.can_respond) {
        actions =
          '<button class="btn btn-sm btn-primary tr-agree" data-id="' + esc(t.transfer_id) + '">同意</button> ' +
          '<button class="btn btn-sm btn-secondary tr-decline" data-id="' + esc(t.transfer_id) + '">拒否</button>';
      }

      return `
      <tr>
        <td>${esc(t.player_name)}</td>
        <td class="muted">${esc(t.from_team_name || '—')} → ${esc(t.to_team_name)}</td>
        <td>${esc(t.method)}</td>
        <td class="num">${esc(formatMoney(t.cost_to_buyer))}</td>
        <td class="num">${esc(formatMoney(t.payout_to_seller))}</td>
        <td><span class="${badge[t.status] || 'tag-none'}">${esc(t.status)}</span></td>
        ${withRespond ? '<td>' + counterparty(t) + '</td>' : ''}
        ${withRespond ? '<td>' + actions + '</td>' : ''}
      </tr>`;
    })
    .join('');

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>選手</th><th>移籍</th><th>形態</th>
            <th class="num">買い手支払</th><th class="num">売り手受取</th><th>状態</th>
            ${withRespond ? '<th>相手のX</th>' : ''}
            ${withRespond ? '<th>操作</th>' : ''}
          </tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

/**
 * 売り手として同意 / 拒否する。
 *
 * @param {string} transferId
 * @param {boolean} agree
 */
async function onRespondTransfer(transferId, agree) {
  if (!agree && !confirm('この移籍を拒否します。よろしいですか？')) return;

  setResult('tr-list-result', true, (agree ? '同意' : '拒否') + '中...');

  const res = await callApi('respondTransfer', { transfer_id: transferId, agree });

  if (res.ok) {
    await loadTransferList();
    setResult('tr-list-result', true, '状態を「' + res.data.status + '」に更新しました。');
  } else {
    setResult('tr-list-result', false, '失敗: ' + res.error);
  }
}

// ---------------------------------------------------------------------------
// 画面4b: 移籍ログ
// ---------------------------------------------------------------------------

/** getTransferLog の結果。絞り込みで使い回す */
let transferLog = null;

/**
 * 移籍ログの画面を描画する。
 *
 * 「移籍」タブが自チームの手続きの場所なのに対し、ここは
 * **リーグ全体で誰がどこへ動いたか**を全員が同じものとして見る場所。
 * 市場が閉じていても見られるようにしている（過去の動きを追うため）。
 */
async function renderTransferLog() {
  const seasons = await loadActiveSeasons();
  fillSelect('tl-season', seasons, 'season_id', 'name');

  ['tl-season', 'tl-window', 'tl-method'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel || sel.dataset.bound) return;
    sel.onchange = id === 'tl-season' ? loadTransferLog : renderTransferLogTable;
    sel.dataset.bound = '1';
  });

  await loadTransferLog();
}

/**
 * 選択中シーズンの移籍ログを取得する。
 */
async function loadTransferLog() {
  const seasonId = document.getElementById('tl-season').value;
  if (!seasonId) return;

  setLoading('tl-list');

  const res = await callApi('getTransferLog', { season_id: seasonId });
  if (!res.ok) {
    setError('tl-list', '移籍ログを取得できませんでした: ' + res.error);
    return;
  }

  transferLog = res.data;
  fillTransferLogMethods();
  renderTransferLogTable();
}

/**
 * 移籍形態の絞り込みに、実際に使われている形態だけを並べる。
 *
 * 全形態を固定で並べると、1件も無い形態を選んで空表になる。
 */
function fillTransferLogMethods() {
  const sel = document.getElementById('tl-method');
  if (!sel) return;

  const prev = sel.value;
  const methods = [];
  (transferLog.rows || []).forEach((r) => {
    if (r.method && methods.indexOf(r.method) === -1) methods.push(r.method);
  });

  sel.innerHTML =
    '<option value="">すべて</option>' +
    methods.map((m) => '<option value="' + esc(m) + '">' + esc(m) + '</option>').join('');

  if (prev && methods.indexOf(prev) !== -1) sel.value = prev;
}

/**
 * 移籍ログの表を描く。列は選手名・移籍元・移籍先・金額・移籍形態のみ。
 */
function renderTransferLogTable() {
  const box = document.getElementById('tl-list');
  if (!box || !transferLog) return;

  const win = document.getElementById('tl-window').value;
  const method = document.getElementById('tl-method').value;

  const rows = (transferLog.rows || []).filter((r) => {
    if (win && String(r.window) !== win) return false;
    if (method && r.method !== method) return false;
    return true;
  });

  if (rows.length === 0) {
    box.innerHTML = '<p class="muted">成立した移籍はまだありません。</p>';
    return;
  }

  const body = rows
    .map(
      (r) => `<tr>
        <td>${esc(r.player_name)}</td>
        <td>${r.from_team_name ? esc(r.from_team_name) : '<span class="muted">—</span>'}</td>
        <td>${esc(r.to_team_name)}</td>
        <td class="num">${formatMoney(r.amount)}</td>
        <td>${esc(r.method)}</td>
      </tr>`
    )
    .join('');

  box.innerHTML = `
    <p class="muted">${rows.length} 件（新しい順）</p>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>選手名</th><th>移籍元</th><th>移籍先</th><th>金額</th><th>移籍形態</th></tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

// ---------------------------------------------------------------------------
// 画面5: 移籍承認（主催者限定）
// ---------------------------------------------------------------------------

/**
 * 移籍承認画面を用意する。
 */
async function renderTxApproval() {
  if (currentUser.role !== 'organizer') return;

  const seasons = await loadActiveSeasons();
  fillSelect('ta-season', seasons, 'season_id', 'name');
  fillSelect('au-team', await loadTeams(), 'team_id', 'name', 'チームを選択');

  const sel = document.getElementById('ta-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadTxApprovalList;
    document.getElementById('ta-pending-only').onchange = loadTxApprovalList;
    document.getElementById('au-submit').onclick = onSubmitAuction;
    bindMoneyEcho('au-fee', 'au-fee-echo');
    sel.dataset.bound = '1';
  }

  await loadTxApprovalList();
}

/**
 * 移籍一覧を取得し、承認／差戻ボタン付きで描画する。
 * あわせてオークション用のフリー選手プルダウンも更新する。
 */
async function loadTxApprovalList() {
  const seasonId = document.getElementById('ta-season').value;
  const pendingOnly = document.getElementById('ta-pending-only').checked;
  const box = document.getElementById('ta-body');

  if (!seasonId) {
    box.innerHTML = '<p class="muted">シーズンを選択してください。</p>';
    return;
  }

  setLoading('ta-body');

  const [txRes, optRes] = await Promise.all([
    callApi('listTransfers', { season_id: seasonId, pending_only: pendingOnly }),
    callApi('getTransferOptions', { season_id: seasonId }),
  ]);

  if (!txRes.ok) {
    setError('ta-body', '移籍一覧の取得に失敗しました: ' + txRes.error);
    return;
  }

  // オークション対象（どのチームにも在籍していない選手）
  if (optRes.ok) {
    const free = (optRes.data.free_agents || []).filter((p) => !p.pending);
    const sel = document.getElementById('au-player');
    sel.innerHTML =
      '<option value="">選手を選択</option>' +
      free
        .map((p) => '<option value="' + esc(p.player_id) + '">' +
          esc(p.detail_position || p.position) + ' ' + esc(p.name) + '</option>')
        .join('');
  }

  if (txRes.data.length === 0) {
    box.innerHTML = '<p class="muted">' +
      (pendingOnly ? '未確定の移籍はありません。' : '移籍の記録はまだありません。') + '</p>';
    return;
  }

  const rows = txRes.data
    .map((t) => {
      const wait = t.status === '売り手承認待ち'
        ? '<span class="muted">売り手の応答待ち</span>'
        : '';
      const actions = t.can_approve
        ? '<button class="btn btn-sm btn-primary ta-approve" data-id="' + esc(t.transfer_id) + '">承認</button> '
        : wait;
      const rejectable = t.status === '売り手承認待ち' || t.status === '主催者承認待ち';
      const reject = rejectable
        ? '<button class="btn btn-sm btn-secondary ta-reject" data-id="' + esc(t.transfer_id) + '">差戻</button>'
        : '';

      const badge = {
        売り手承認待ち: 'tag-pending',
        主催者承認待ち: 'tag-pending',
        承認: 'tag-ok',
        売り手拒否: 'tag-ng',
        差戻: 'tag-ng',
      };

      const check = t.can_approve
        ? '<input type="checkbox" class="ta-check" value="' + esc(t.transfer_id) + '" data-cost="' + Number(t.cost_to_buyer) + '" />'
        : '';

      return `
      <tr>
        <td>${check}</td>
        <td>${esc(t.player_name)}</td>
        <td class="muted">${esc(t.from_team_name || '—')} → ${esc(t.to_team_name)}</td>
        <td>${esc(t.method)}<span class="muted"> 第${t.window}次</span></td>
        <td class="num neg">${esc(formatMoney(-t.cost_to_buyer))}</td>
        <td class="num pos">${t.payout_to_seller > 0 ? esc(formatMoney(t.payout_to_seller)) : '—'}</td>
        <td><span class="${badge[t.status] || 'tag-none'}">${esc(t.status)}</span></td>
        <td>${actions}${reject}</td>
      </tr>`;
    })
    .join('');

  const approvable = txRes.data.filter((t) => t.can_approve).length;

  box.innerHTML = `
    ${approvable > 0 ? `
    <div class="form-actions bulk-bar">
      <button type="button" id="ta-bulk-selected" class="btn btn-primary" disabled>選択した移籍を一括承認</button>
      <button type="button" id="ta-bulk-all" class="btn btn-secondary">主催者承認待ちをすべて承認（${approvable}件）</button>
      <span id="ta-bulk-count" class="muted note-sm">0件選択中</span>
    </div>` : ''}
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>${approvable > 0 ? '<input type="checkbox" id="ta-check-all" title="承認できるものをすべて選択" />' : ''}</th>
            <th>選手</th><th>移籍</th><th>形態</th>
            <th class="num">買い手支払</th><th class="num">売り手受取</th>
            <th>状態</th><th>操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p id="ta-result" class="form-msg"></p>
    <div id="ta-bulk-report"></div>`;

  bindBulkApproval(box, seasonId);

  box.querySelectorAll('.ta-approve').forEach((b) => {
    b.onclick = () => onTxApprovalAction('approveTransfer', b.dataset.id, '承認');
  });
  box.querySelectorAll('.ta-reject').forEach((b) => {
    b.onclick = () => onTxApprovalAction('rejectTransfer', b.dataset.id, '差戻');
  });
}

/**
 * 一括承認のチェックとボタンをつなぐ。
 *
 * @param {HTMLElement} box
 * @param {string} seasonId
 */
function bindBulkApproval(box, seasonId) {
  const checks = () => Array.from(box.querySelectorAll('.ta-check'));
  const btn = document.getElementById('ta-bulk-selected');
  const all = document.getElementById('ta-check-all');
  const count = document.getElementById('ta-bulk-count');
  if (!btn) return;

  const update = () => {
    const on = checks().filter((c) => c.checked);
    const total = on.reduce((a, c) => a + Number(c.dataset.cost || 0), 0);
    count.textContent = on.length + '件選択中' + (on.length ? '（買い手支払 計 ' + formatMoney(total) + '）' : '');
    btn.disabled = on.length === 0;
    if (all) all.checked = on.length > 0 && on.length === checks().length;
  };

  checks().forEach((c) => { c.onchange = update; });
  if (all) {
    all.onchange = () => {
      checks().forEach((c) => { c.checked = all.checked; });
      update();
    };
  }

  btn.onclick = () => {
    const ids = checks().filter((c) => c.checked).map((c) => c.value);
    onBulkApprove({ transfer_ids: ids }, ids.length);
  };
  document.getElementById('ta-bulk-all').onclick = () => {
    onBulkApprove({ season_id: seasonId, all_pending: true }, checks().length);
  };

  update();
}

/**
 * 移籍をまとめて承認する。
 *
 * 予算が足りないものなどは飛ばして残りを承認する。
 * 飛ばしたものは理由つきで一覧にする。
 *
 * @param {Object} payload approveTransfers に渡す内容
 * @param {number} n 対象件数（確認用）
 */
async function onBulkApprove(payload, n) {
  if (!confirm(n + '件の移籍をまとめて承認します。スカッドと予算がその場で更新されます。よろしいですか？')) {
    return;
  }

  ['ta-bulk-selected', 'ta-bulk-all'].forEach((id) => {
    const b = document.getElementById(id);
    if (b) b.disabled = true;
  });
  setResult('ta-result', true, '一括承認中...（件数が多いと数十秒かかります）');

  const res = await callApi('approveTransfers', payload);

  if (!res.ok) {
    setResult('ta-result', false, '一括承認できません: ' + res.error);
    ['ta-bulk-selected', 'ta-bulk-all'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.disabled = false;
    });
    return;
  }

  const d = res.data;
  await loadTxApprovalList();

  setResult(
    'ta-result',
    d.failed_count === 0,
    d.approved_count + '件を承認しました（買い手支払 計 ' + formatMoney(d.total_cost) +
      ' / 売り手受取 計 ' + formatMoney(d.total_payout) + '）' +
      (d.failed_count ? '。' + d.failed_count + '件は承認できませんでした。' : '')
  );

  const rep = document.getElementById('ta-bulk-report');
  if (rep && d.failed_count) {
    rep.innerHTML = `
      <h3 class="sub-head">承認できなかった移籍</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>選手</th><th>移籍</th><th>理由</th></tr></thead>
          <tbody>${d.failed.map((f) => `
            <tr>
              <td>${esc(f.player_name || f.transfer_id)}</td>
              <td class="muted">${esc(f.from_team_name || '—')} → ${esc(f.to_team_name || '—')}</td>
              <td>${esc(f.reason)}</td>
            </tr>`).join('')}</tbody>
        </table>
      </div>`;
  }
}

/**
 * 移籍の承認／差戻を実行する。
 *
 * @param {string} action approveTransfer | rejectTransfer
 * @param {string} transferId
 * @param {string} label
 */
async function onTxApprovalAction(action, transferId, label) {
  if (action === 'approveTransfer') {
    if (!confirm('この移籍を承認します。スカッドと予算がその場で更新されます。よろしいですか？')) {
      return;
    }
  } else if (!confirm('この移籍を差し戻します。よろしいですか？')) {
    return;
  }

  setResult('ta-result', true, label + '中...');

  const res = await callApi(action, { transfer_id: transferId });

  if (res.ok) {
    await loadTxApprovalList();
    const d = res.data;
    setResult(
      'ta-result',
      true,
      label + 'しました。' +
        (action === 'approveTransfer'
          ? '買い手 −' + formatMoney(d.cost_to_buyer) +
            ' / 売り手 +' + formatMoney(d.payout_to_seller)
          : '')
    );
  } else {
    setResult('ta-result', false, label + 'できません: ' + res.error);
  }
}

/**
 * オークション結果を登録する。
 */
async function onSubmitAuction() {
  const btn = document.getElementById('au-submit');
  const seasonId = document.getElementById('ta-season').value;
  const teamId = document.getElementById('au-team').value;
  const playerId = document.getElementById('au-player').value;
  const fee = unitToYen(document.getElementById('au-fee').value);

  if (!teamId || !playerId) {
    setResult('au-result', false, '落札チームと選手を選んでください。');
    return;
  }

  btn.disabled = true;
  setResult('au-result', true, '登録中...');

  const res = await callApi('registerAuction', {
    season_id: seasonId,
    to_team: teamId,
    player_id: playerId,
    gross_fee: fee,
  });

  btn.disabled = false;

  if (res.ok) {
    setResult('au-result', true, '登録しました。上の一覧から承認してください。');
    document.getElementById('au-fee').value = '';
    await loadTxApprovalList();
  } else {
    setResult('au-result', false, '登録できません: ' + res.error);
  }
}

// ---------------------------------------------------------------------------
// 画面5: プロテクト（Phase 4）
// ---------------------------------------------------------------------------

/** 直近に取得したプロテクト状況 */
let protectData = null;

/**
 * プロテクト画面のシーズン／チーム選択を用意する。
 */
async function renderProtect() {
  const seasons = await loadActiveSeasons();
  fillSelect('pr-season', seasons, 'season_id', 'name');

  const seasonSel = document.getElementById('pr-season');
  const teamSel = document.getElementById('pr-team');

  if (currentUser.role === 'organizer') {
    fillSelect('pr-team', await loadTeams(), 'team_id', 'name', 'チームを選択');
    document.getElementById('pr-team-wrap').style.display = 'flex';
  } else {
    document.getElementById('pr-team-wrap').style.display = 'none';
  }

  if (!seasonSel.dataset.bound) {
    seasonSel.onchange = loadProtectStatus;
    teamSel.onchange = loadProtectStatus;
    document.getElementById('pr-submit').onclick = onSubmitProtection;
    document.getElementById('pb-window').onchange = loadProtectionBoard;
    seasonSel.dataset.bound = '1';
  }

  await loadProtectStatus();
}

/**
 * 現在のフェーズ・残枠・設定可能な選手を取得して描画する。
 */
async function loadProtectStatus() {
  const seasonId = document.getElementById('pr-season').value;
  const teamId = document.getElementById('pr-team').value;
  const statusBox = document.getElementById('pr-status');
  const form = document.getElementById('pr-form');

  protectData = null;
  form.style.display = 'none';
  document.getElementById('pr-mine').innerHTML = '';

  if (!seasonId) {
    statusBox.innerHTML = '<p class="muted">シーズンを選択してください。</p>';
    return;
  }

  setLoading('pr-status');

  // 下のプロテクト一覧も同時に投げておく。順に待つと通信が2回になる
  const boardWindow = document.getElementById('pb-window').value;
  prefetchApi('getProtections', {
    season_id: seasonId,
    window: boardWindow ? Number(boardWindow) : 0,
  });

  const res = await callApi('getProtectionStatus', { season_id: seasonId, team_id: teamId });
  if (!res.ok) {
    setError('pr-status', 'プロテクト状況の取得に失敗しました: ' + res.error);
    return;
  }

  protectData = res.data;
  renderProtectStatusBox();

  if (res.data.team_id) {
    renderMyProtections();
    if (res.data.can_set) {
      form.style.display = 'block';
      renderProtectPlayerSelect();
    }
  }

  await loadProtectionBoard();
}

/**
 * フェーズ・期間・残枠・次の料金を表示する。
 */
function renderProtectStatusBox() {
  const d = protectData;
  const box = document.getElementById('pr-status');

  const phaseClass = {
    無料: 'tag-ok',
    有料: 'tag-pending',
    受付外: 'tag-none',
  }[d.phase] || 'tag-none';

  const fmt = (iso) => (iso ? String(iso).replace('T', ' ').slice(5, 16) : '—');

  let periodInfo = '';
  if (d.periods) {
    periodInfo = `
      <p class="muted note-sm">
        第${d.window}次の受付期間 —
        無料: 〜 ${esc(fmt(d.periods.free_end))} ／
        有料: ${esc(fmt(d.periods.paid_start))} 〜 ${esc(fmt(d.periods.paid_end))}
      </p>`;
  }

  let usageBlock = '';
  if (d.usage) {
    usageBlock = `
      <div class="stat">
        <span class="stat-label">無料枠</span>
        <span class="stat-value">${d.usage.free} / ${d.free_max}</span>
      </div>
      <div class="stat">
        <span class="stat-label">有料枠</span>
        <span class="stat-value">${d.usage.paid} / ${d.paid_max}</span>
      </div>`;
  }

  let nextBlock = '';
  if (d.next_tier) {
    const feeText = d.next_tier.fee > 0 ? formatMoney(d.next_tier.fee) : '無料';
    nextBlock = `
      <div class="stat">
        <span class="stat-label">次に設定する枠</span>
        <span class="stat-value">${esc(d.next_tier.tier)}<span class="stat-sm"> ${esc(feeText)}</span></span>
      </div>`;
  }

  let notice = '';
  if (d.phase === '受付外') {
    notice = '<p class="msg-error">現在はプロテクトの受付期間外です。</p>';
  } else if (d.team_id && !d.can_set) {
    notice = '<p class="msg-ok">' + esc(d.phase) + '枠をすべて使い切っています。</p>';
  } else if (d.phase === '有料') {
    notice =
      '<p class="msg-error">有料枠は<strong>設定した瞬間に料金が引かれ、後から解除できません。</strong>' +
      '選手をよく確認してください。</p>';
  }

  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat">
        <span class="stat-label">現在のフェーズ</span>
        <span class="stat-value">第${d.window || '—'}次 <span class="${phaseClass}">${esc(d.phase)}</span></span>
      </div>
      ${usageBlock}
      ${nextBlock}
    </div>
    ${periodInfo}
    ${notice}`;
}

/**
 * プロテクト可能な選手のプルダウンを組み立てる。
 */
function renderProtectPlayerSelect() {
  const sel = document.getElementById('pr-player');
  const list = protectData.protectable || [];

  sel.innerHTML =
    '<option value="">選手を選択</option>' +
    list
      .map((p) => '<option value="' + esc(p.player_id) + '">' +
        esc(p.detail_position || p.position) + ' ' + esc(p.name) + '</option>')
      .join('');
}

/**
 * 自チームの設定済みプロテクトを一覧表示する。
 */
function renderMyProtections() {
  const d = protectData;
  const box = document.getElementById('pr-mine');

  if (!d.my_protections || d.my_protections.length === 0) {
    box.innerHTML = '<h3 class="sub-head">設定済み</h3><p class="muted">まだ設定していません。</p>';
    return;
  }

  const rows = d.my_protections
    .map((p) => `
      <tr>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}</td>
        <td>${esc(p.tier)}</td>
        <td class="num">${p.fee > 0 ? esc(formatMoney(p.fee)) : '無料'}</td>
        <td class="muted">${esc(String(p.set_at).replace('T', ' ').slice(5, 16))}</td>
      </tr>`)
    .join('');

  box.innerHTML = `
    <h3 class="sub-head">設定済み（第${d.window}次）</h3>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Pos</th><th>選手</th><th>枠</th><th class="num">料金</th><th>設定日時</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">プロテクトは解除できません。放出しても枠は戻りません。</p>`;
}

/**
 * プロテクトを設定する。
 * 有料枠は取り消せないので、料金と選手名を明示して確認を取る。
 */
async function onSubmitProtection() {
  const d = protectData;
  const sel = document.getElementById('pr-player');
  const playerId = sel.value;

  if (!playerId) {
    setResult('pr-result', false, '選手を選んでください。');
    return;
  }

  const playerName = sel.options[sel.selectedIndex].text;
  const tier = d.next_tier.tier;
  const fee = d.next_tier.fee;

  const confirmMsg =
    playerName + ' を「' + tier + '」でプロテクトします。\n' +
    (fee > 0
      ? '料金 ' + formatMoney(fee) + ' が今すぐ予算から引かれます。\n'
      : '料金はかかりません。\n') +
    '\n※ 一度設定すると解除できません。放出しても枠は戻りません。\n\n実行しますか？';

  if (!confirm(confirmMsg)) return;

  const btn = document.getElementById('pr-submit');
  btn.disabled = true;
  setResult('pr-result', true, '設定中...');

  const res = await callApi('setProtection', {
    season_id: d.season_id,
    team_id: d.team_id,
    player_id: playerId,
  });

  btn.disabled = false;

  if (res.ok) {
    setResult(
      'pr-result',
      true,
      res.data.tier + ' で設定しました' +
        (res.data.fee > 0 ? '（' + formatMoney(res.data.fee) + ' を計上）' : '') + '。'
    );
    await loadProtectStatus();
  } else {
    setResult('pr-result', false, '設定できません: ' + res.error);
  }
}

/**
 * プロテクト掲示を描画する。全ロールが閲覧できる。
 */
async function loadProtectionBoard() {
  const seasonId = document.getElementById('pr-season').value;
  const windowNo = document.getElementById('pb-window').value;
  const box = document.getElementById('pb-body');
  if (!seasonId) return;

  setLoading('pb-body');

  const res = await callApi('getProtections', {
    season_id: seasonId,
    window: windowNo ? Number(windowNo) : 0,
  });

  if (!res.ok) {
    setError('pb-body', 'プロテクト掲示の取得に失敗しました: ' + res.error);
    return;
  }
  if (res.data.length === 0) {
    box.innerHTML = '<p class="muted">プロテクトされている選手はいません。</p>';
    return;
  }

  const rows = res.data
    .map((p) => `
      <tr>
        <td>第${p.window}次</td>
        <td>${esc(p.team_name)}</td>
        <td>${posBadge(p)}</td>
        <td>${esc(p.name)}${p.still_on_team ? '' : ' <span class="tag-ng">放出済</span>'}</td>
        <td>${esc(p.tier)}</td>
        <td class="num muted">${p.fee > 0 ? esc(formatMoney(p.fee)) : '—'}</td>
      </tr>`)
    .join('');

  box.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>市場</th><th>チーム</th><th>Pos</th><th>選手</th><th>枠</th><th class="num">料金</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">「放出済」は設定後に移籍などで抜けた選手です。枠は戻りません。</p>`;
}

// ---------------------------------------------------------------------------
// 画面4c: 対戦表
// ---------------------------------------------------------------------------

/** getFixtures の結果。絞り込みで使い回す */
let fixtureView = null;

/**
 * 対戦表の画面を描画する。
 *
 * 「移籍ログ」と同じく、誰が見ても同じものが出る読み取り専用の画面。
 * チーム別・節別・全表示を切り替えられる。
 */
async function renderFixtureView() {
  const seasons = await loadActiveSeasons();
  fillSelect('fv-season', seasons, 'season_id', 'name');

  ['fv-season', 'fv-stage'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel || sel.dataset.bound) return;
    sel.onchange = loadFixtureView;
    sel.dataset.bound = '1';
  });

  ['fv-division', 'fv-period', 'fv-team', 'fv-round'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel || sel.dataset.bound) return;
    sel.onchange = renderFixtureTable;
    sel.dataset.bound = '1';
  });
  document.getElementById('fv-share').onclick = onShareFixtures;

  await loadFixtureView();
}

/**
 * 選択中シーズン・種別の対戦表を取得する。
 */
async function loadFixtureView() {
  const seasonId = document.getElementById('fv-season').value;
  if (!seasonId) return;

  setLoading('fv-list');

  // GMリーグ杯はトーナメント表で見せる。節ごとの一覧では勝ち上がりが追えない
  const isCup = document.getElementById('fv-stage').value === 'tournament';
  ['fv-division', 'fv-period', 'fv-team', 'fv-round'].forEach((id) => {
    const label = document.getElementById(id).closest('label');
    if (label) label.style.display = isCup ? 'none' : '';
  });

  if (isCup) {
    const cup = await callApi('getCupBracket', { season_id: seasonId });
    if (!cup.ok) {
      setError('fv-list', 'トーナメント表を取得できませんでした: ' + cup.error);
      return;
    }
    fixtureView = null;
    fixtureCup = cup.data;
    document.getElementById('fv-list').innerHTML = cup.data.exists
      ? renderBracketHtml(cup.data, cup.data.my_team)
      : '<p class="muted">GMリーグ杯のトーナメント表はまだ作られていません。</p>';
    return;
  }

  // リーグ戦は日程表から「第1・2節［始］〜［終］」の期間を読み、期間ごとに区切る。
  // 対戦表と同時に投げて1回の通信にまとめる
  const isLeague = document.getElementById('fv-stage').value === 'league';
  const [res, sch] = await Promise.all([
    callApi('getFixtures', { season_id: seasonId, stage: document.getElementById('fv-stage').value }),
    isLeague ? callApi('getSeasonSchedule', { season_id: seasonId }) : Promise.resolve(null),
  ]);

  if (!res.ok) {
    setError('fv-list', '対戦表を取得できませんでした: ' + res.error);
    return;
  }

  fixtureView = res.data;
  fixturePeriods = sch && sch.ok ? parseRoundPeriods(sch.data.items || []) : [];
  fillFixtureFilters();
  renderFixtureTable();
}

/** 日程表から読んだリーグ戦の期間 */
let fixturePeriods = [];

/**
 * 日程表の「第1・2節［始］」「第1・2節［終］」から、リーグ戦の期間を組み立てる。
 *
 * 期間は日程表で管理する。対戦表と別に持つと、日程を直したときに食い違うため。
 * 節の書き方は「第1・2節」「第3,4,5節」「第3〜5節」「第14節」のどれでもよい。
 * ［始］か［終］の片方しかない期間は、その日だけの期間として扱う。
 *
 * @param {Object[]} items getSeasonSchedule の items
 * @returns {Array<{label: string, rounds: number[], start: Date|null, end: Date|null}>}
 */
function parseRoundPeriods(items) {
  const toHalf = (s) => String(s).replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0));
  const map = {};
  const order = [];

  (items || []).forEach((it) => {
    const label = toHalf(String(it.label || '').trim());
    const m = label.match(/^第([0-9,，、・〜~\-－\s]+)節\s*[［\[](始|終)[］\]]/);
    if (!m) return;

    const rounds = [];
    m[1].split(/[,，、・\s]+/).forEach((part) => {
      const r = part.split(/[〜~\-－]/).map(Number).filter((n) => n > 0);
      if (r.length === 1) rounds.push(r[0]);
      if (r.length === 2) for (let n = Math.min(r[0], r[1]); n <= Math.max(r[0], r[1]); n++) rounds.push(n);
    });
    if (rounds.length === 0) return;

    const key = rounds.join(',');
    if (!map[key]) {
      map[key] = { label: '第' + rounds.join('・') + '節', rounds, start: null, end: null };
      order.push(key);
    }
    const d = new Date(it.date);
    if (!isNaN(d.getTime())) {
      if (m[2] === '始') map[key].start = d;
      else map[key].end = d;
    }
  });

  return order.map((k) => map[k]).sort((a, b) => a.rounds[0] - b.rounds[0]);
}

/** 期間の日付（例: 10/16〜10/21） */
function periodDateText(p) {
  const f = (d) => (d ? (d.getMonth() + 1) + '/' + d.getDate() : '');
  const s = f(p.start);
  const e = f(p.end);
  if (s && e && s !== e) return s + '〜' + e;
  return s || e;
}

/** "第12節" から 12 を取り出す。数字が無ければ 0 */
function roundNumberOf(round) {
  const m = String(round || '').replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFEE0)).match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

/** その対戦が入る期間。無ければ null */
function periodOfFixture(f) {
  const n = roundNumberOf(f.round);
  return fixturePeriods.find((p) => p.rounds.indexOf(n) !== -1) || null;
}

/**
 * チームと節の絞り込みに、実際に対戦表へ出ているものだけを並べる。
 */
function fillFixtureFilters() {
  const rows = fixtureView.fixtures || [];

  const teams = [];
  rows.forEach((f) => {
    [f.home_team_name, f.away_team_name].forEach((n) => {
      if (n && teams.indexOf(n) === -1) teams.push(n);
    });
  });
  teams.sort((a, b) => a.localeCompare(b, 'ja'));

  const fill = (id, values, label) => {
    const sel = document.getElementById(id);
    const prev = sel.value;
    sel.innerHTML = '<option value="">' + label + '</option>' +
      values.map((v) => '<option value="' + esc(v) + '">' + esc(v) + '</option>').join('');
    if (prev && values.indexOf(prev) !== -1) sel.value = prev;
  };

  fill('fv-team', teams, 'すべてのチーム');
  fill('fv-round', (fixtureView.rounds || []).map((r) => r.round), 'すべての節');

  // 日程表に期間があるときだけ、期間で選べるようにする
  const periodSel = document.getElementById('fv-period');
  const prevPeriod = periodSel.value;
  periodSel.innerHTML = '<option value="">すべての期間</option>' +
    fixturePeriods.map((p) => '<option value="' + esc(p.label) + '">' +
      esc(p.label + (periodDateText(p) ? '（' + periodDateText(p) + '）' : '')) + '</option>').join('');
  if (prevPeriod && fixturePeriods.some((p) => p.label === prevPeriod)) periodSel.value = prevPeriod;
  document.getElementById('fv-period-wrap').style.display = fixturePeriods.length > 0 ? '' : 'none';

  // 二部制のシーズンだけディビジョンを選べるようにする
  const divs = fixtureDivisions(rows);
  document.getElementById('fv-division-wrap').style.display = divs.length > 1 ? '' : 'none';
  if (divs.length <= 1) document.getElementById('fv-division').value = '';
}

/**
 * 対戦表に出てくるディビジョン（GM1 → GM2 の順）。一部制なら空。
 *
 * @param {Object[]} rows
 * @returns {string[]}
 */
function fixtureDivisions(rows) {
  const set = new Set((rows || []).map((f) => f.division).filter((d) => d));
  return ['GM1', 'GM2'].filter((d) => set.has(d))
    .concat([...set].filter((d) => d !== 'GM1' && d !== 'GM2'));
}

/**
 * 対戦表を節ごとに並べる。
 *
 * チームで絞ったときは、そのチームが出ない節は丸ごと消す。
 * 「第1節（試合なし）」が並ぶより、休みの節は出ないほうが追いやすい。
 */
function renderFixtureTable() {
  const box = document.getElementById('fv-list');
  if (!box || !fixtureView) return;

  const team = document.getElementById('fv-team').value;
  const round = document.getElementById('fv-round').value;
  const division = document.getElementById('fv-division').value;
  const periodLabel = document.getElementById('fv-period').value;

  const rows = (fixtureView.fixtures || []).filter((f) => {
    if (division && f.division !== division) return false;
    if (periodLabel) {
      const p = periodOfFixture(f);
      if (!p || p.label !== periodLabel) return false;
    }
    if (round && f.round !== round) return false;
    if (team && f.home_team_name !== team && f.away_team_name !== team) return false;
    return true;
  });

  if (rows.length === 0) {
    box.innerHTML = '<p class="muted">対戦がありません。</p>';
    return;
  }

  const groups = [];
  rows.forEach((f) => {
    let g = groups.find((x) => x.round === f.round);
    if (!g) { g = { round: f.round, items: [] }; groups.push(g); }
    g.items.push(f);
  });

  const done = rows.filter((f) => f.reported).length;
  const roundHtml = (g) => `
      <div class="fixture-round">
        <h4>${esc(g.round)}</h4>
        ${g.items.map((f) => fixtureRowHtml(f, team)).join('')}
      </div>`;

  // 期間があるときは期間ごとに区切る（第1・2節 10/16〜10/21 のように）
  let body;
  if (fixturePeriods.length > 0) {
    const blocks = [];
    groups.forEach((g) => {
      const p = periodOfFixture(g.items[0]);
      const key = p ? p.label : '';
      let b = blocks.find((x) => x.key === key);
      if (!b) { b = { key, period: p, groups: [] }; blocks.push(b); }
      b.groups.push(g);
    });
    body = blocks.map((b) => `
      <div class="fixture-period">
        <h3 class="sub-head">${esc(b.period ? b.period.label : '期間が未設定の節')}
          ${b.period && periodDateText(b.period) ? '<span class="muted note-sm">' + esc(periodDateText(b.period)) + '</span>' : ''}</h3>
        ${b.groups.map(roundHtml).join('')}
      </div>`).join('');
  } else {
    body = groups.map(roundHtml).join('');
  }

  box.innerHTML =
    '<p class="muted">' + rows.length + ' 試合中 ' + done + ' 試合が報告済みです。</p>' + body;
}

/** getCupBracket の結果。画像の書き出しに使う */
let fixtureCup = null;

/**
 * 対戦表を X 投稿用の画像にする。
 *
 * リーグ戦は1節分。「すべての節」のときは、まだ承認されていない試合がある最初の節
 * （＝次に行う節）を選ぶ。全部終わっていれば最後の節。
 * GMリーグ杯はトーナメント表、スーパーカップは対戦カード1枚。
 */
function onShareFixtures() {
  const stage = document.getElementById('fv-stage').value;
  const seasonName = selectedText('fv-season');

  if (stage === 'tournament') {
    if (!fixtureCup || !fixtureCup.exists) {
      alert('GMリーグ杯のトーナメント表がまだありません。');
      return;
    }
    showShareImage(drawBracketImage(fixtureCup, seasonName), seasonName + '_GMリーグ杯_トーナメント');
    return;
  }

  const all = (fixtureView && fixtureView.fixtures) || [];
  if (all.length === 0) {
    alert('対戦表がまだありません。');
    return;
  }

  if (stage === 'supercup') {
    showShareImage(drawFixturesImage(all, seasonName, 'GMスーパーカップ'), seasonName + '_GMスーパーカップ');
    return;
  }

  // 二部制なら GM1・GM2 を別々の画像にする。ディビジョンを選んでいればその分だけ
  const chosenDiv = document.getElementById('fv-division').value;
  const divs = chosenDiv ? [chosenDiv] : fixtureDivisions(all);
  const targets = divs.length > 0 ? divs : [''];
  const pickedRound = document.getElementById('fv-round').value;
  const pickedPeriod = document.getElementById('fv-period').value;

  const images = [];
  targets.forEach((div) => {
    const inDiv = all.filter((f) => !div || f.division === div);
    if (inDiv.length === 0) return;

    // 何を1枚にするか。期間 → 節 → 次に行う期間（期間が無ければ次に行う節）の順に決める
    let list = [];
    let name = '';
    let dateText = '';
    if (pickedPeriod || (!pickedRound && fixturePeriods.length > 0)) {
      let period = fixturePeriods.find((p) => p.label === pickedPeriod);
      if (!period) {
        const open = inDiv.find((f) => f.match_status !== '承認' && periodOfFixture(f));
        period = open ? periodOfFixture(open) : null;
        if (!period) {
          const withRows = fixturePeriods.filter((p) => inDiv.some((f) => periodOfFixture(f) === p));
          period = withRows[withRows.length - 1] || null;
        }
      }
      if (period) {
        list = inDiv.filter((f) => periodOfFixture(f) === period);
        name = period.label;
        dateText = periodDateText(period);
      }
    } else {
      let round = pickedRound;
      if (!round) {
        const open = inDiv.find((f) => f.match_status !== '承認');
        round = open ? open.round : inDiv[inDiv.length - 1].round;
      }
      list = inDiv.filter((f) => f.round === round);
      name = round;
      const p = list.length ? periodOfFixture(list[0]) : null;
      dateText = p ? periodDateText(p) : '';
    }
    if (list.length === 0) return;

    const league = div ? div + 'リーグ' : 'リーグ戦';
    images.push({
      canvas: drawFixturesImage(list, seasonName, league + ' ' + name, dateText),
      filename: seasonName + '_' + league + '_' + name + '_対戦表',
      label: league,
    });
  });

  if (images.length === 0) {
    alert('この条件の対戦がありません。');
    return;
  }
  showShareImage(images);
}

/**
 * GMリーグ杯のトーナメント表を HTML にする。
 *
 * ラウンドを左から右へ並べる。各タイには1stレグ・2ndレグの結果と合計スコアを出し、
 * 勝ち上がりが決まったチームを太字にする。決まっていない枠は「◯◯の勝者」と出す。
 *
 * @param {Object} b getCupBracket の data
 * @param {string} [myTeam] 自チーム。下線で目立たせる
 * @returns {string}
 */
function renderBracketHtml(b, myTeam) {
  const tieName = {};
  b.rounds.forEach((r) => r.ties.forEach((t) => { tieName[t.tie_id] = r.round + ' ' + t.slot; }));

  const legLabel = (l) => (l.leg === '1' ? '1st' : l.leg === '2' ? '2nd' : l.leg === '3' ? '延長戦' : '');
  const legHtml = (l) => {
    const head = (legLabel(l) ? legLabel(l) + ' ' : '') + esc(l.home_name) + ' ';
    if (l.approved) {
      const pk = l.home_pk !== null && l.away_pk !== null ? '（PK ' + l.home_pk + '-' + l.away_pk + '）' : '';
      return '<div>' + head + forfeitScoreHtml(l.forfeit, l.home_score + ' - ' + l.away_score) + ' ' + esc(l.away_name) + pk + '</div>';
    }
    const state = l.reported ? '報告済み・承認待ち' : '未報告';
    return '<div>' + head + 'vs ' + esc(l.away_name) + ' <span class="muted">' + state + '</span></div>';
  };

  const teamRow = (id, name, agg, from, winner, gone) => {
    const label = id ? esc(name)
      : '<span class="muted">' + esc(gone ? 'なし（両者不戦敗）' : (from ? from + ' の勝者' : '未定')) + '</span>';
    return '<div class="bracket-team' + (id && winner === id ? ' is-winner' : '') +
      (id && id === myTeam ? ' is-mine' : '') + '">' +
      '<span class="bracket-name">' + label + '</span>' +
      '<span class="bracket-agg">' + (agg === null || agg === undefined ? '' : agg) + '</span></div>';
  };

  const tieHtml = (t) => {
    if (t.bye) {
      return '<div class="bracket-tie">' + teamRow(t.team_a, t.team_a_name, null, '', t.winner) +
        '<div class="bracket-legs">シード（1回戦免除）</div></div>';
    }
    const fromA = t.from[0] ? tieName[t.from[0]] : '';
    const fromB = t.from[1] ? tieName[t.from[1]] : '';
    const note = t.winner
      ? '<div class="bracket-legs">' + esc(t.winner_name) + ' が勝ち上がり（' + esc(t.decided_by) + '）</div>'
      : t.out
        ? '<div class="bracket-legs">' + (t.walkover ? '勝ち上がりなし（両方の山が両者不戦敗）' : '両者不戦敗で両チームとも敗退') + '</div>'
        : t.decided_by === '延長戦待ち'
          ? '<div class="bracket-legs">合計が同点です。延長戦を行います</div>'
          : (t.decided_by === '未決着' ? '<div class="bracket-legs">合計が同点です。PKの入力が必要です</div>' : '');
    return '<div class="bracket-tie">' +
      teamRow(t.team_a, t.team_a_name, t.agg_a, fromA, t.winner, t.walkover) +
      teamRow(t.team_b, t.team_b_name, t.agg_b, fromB, t.winner, t.walkover) +
      (t.team_a && t.team_b ? '<div class="bracket-legs">' + t.legs.map(legHtml).join('') + '</div>' : '') +
      note + '</div>';
  };

  return (b.champion ? '<div class="bracket-champion">優勝: ' + esc(b.champion_name) + '</div>' : '') +
    '<p class="muted note-sm">右の数字は合計スコアです（2レグのタイは1stレグと2ndレグの合計）。</p>' +
    '<div class="bracket">' +
    b.rounds.map((r) =>
      '<div class="bracket-round"><h4>' + esc(r.round) + '</h4>' + r.ties.map(tieHtml).join('') + '</div>'
    ).join('') +
    '</div>';
}

/**
 * 対戦1件の行。
 *
 * @param {Object} f
 * @param {string} focus 絞り込み中のチーム名。太字にする
 * @returns {string}
 */
function fixtureRowHtml(f, focus) {
  const side = (name) =>
    '<span class="fixture-home' + (focus && name === focus ? ' is-focus' : '') + '">' +
    esc(name) + '</span>';

  const result = f.reported
    ? '<span class="fixture-score">' + (f.forfeit ? forfeitScoreHtml(f.forfeit, f.score) : esc(f.score)) + '</span>' +
      (f.match_status === '承認'
        ? '<span class="badge badge-ok">承認</span>'
        : '<span class="badge">' + esc(f.match_status) + '</span>')
    : '<span class="muted">未報告</span>';

  return `<div class="fixture-row">
    ${f.division ? '<span class="chip-div">' + esc(f.division) + '</span>' : ''}
    ${side(f.home_team_name)}
    <span class="muted">vs</span>
    ${side(f.away_team_name)}
    ${result}
  </div>`;
}

// ---------------------------------------------------------------------------
// 画面6: 試合（Phase 5）
// ---------------------------------------------------------------------------

/** 申請フォーム用に取得した両軍の選手など */
let matchOptions = null;

/** 訂正モードのときの match_id。通常の申請時は null */
let correctingMatchId = null;

/** GK 入力欄の行数（チームごと） */
let gkRowSeq = 0;

/** 今開いている入力画面（1〜6） */
let matchStep = 1;

/** getFixtures の結果。節から対戦相手を引くのに使う */
let matchFixtures = null;

/** 入力画面の番号。1 が対戦とスコア、最後が確認 */
const MATCH_STEP_LINEUP = 2;
const MATCH_STEP_SUBS = 3;
const MATCH_STEP_GOALS = 4;
const MATCH_LAST_STEP = 6;

/** MatchLineups.role */
const LINEUP_STARTER = '先発';
const LINEUP_SUB = '途中出場';

/** 出場選手の選択。team_id → { starters: { player_id: true }, subs: [{ out, in }] }（lineupStateOf） */
let matchLineupState = {};

/**
 * 訂正で読み込んだ試合に、出場選手・得点時間が入っていなかったか。
 * 入力を始める前の試合は、入れずに訂正できるようにする（サーバーも訂正では求めない）。
 */
let correctingLegacy = { lineup: false, minute: false };

/**
 * ポジションの大区分。**FW を先頭にする。**
 *
 * 得点者を選ぶ場面では FW・MF を探すことがほとんどなので、
 * GK から並べると毎回下までスクロールすることになる。
 */
const POSITION_GROUPS = ['FW', 'MF', 'DF', 'GK'];

/**
 * 試合画面を初期化する。
 */
async function renderMatch() {
  const seasons = await loadActiveSeasons();
  fillSelect('mt-season', seasons, 'season_id', 'name');

  const teams = await loadTeams();
  fillSelect('mt-home', teams, 'team_id', 'name', 'チームを選択');
  fillSelect('mt-away', teams, 'team_id', 'name', 'チームを選択');
  fillSelect('mt-report-team', teams, 'team_id', 'name', 'チームを選択');

  const seasonSel = document.getElementById('mt-season');
  if (!seasonSel.dataset.bound) {
    // 対戦表より先に getMatchOptions を呼ぶ。
    // 節の一覧は「自分のチームが出る節」に絞るので、先に自分が誰かを知る必要がある
    seasonSel.onchange = async () => {
      prefetchMatchView();
      await loadMatchOptions();
      await loadFixtures();
      await loadMatchList();
    };
    document.getElementById('mt-stage').onchange = async () => {
      onMatchStageChange();
      await loadFixtures();
      renderMatchCard();
    };
    document.getElementById('mt-report-team').onchange = () => {
      fillRoundSelect();
      applyFixtureToForm();
    };
    document.getElementById('mt-round-select').onchange = applyFixtureToForm;
    document.getElementById('mt-round').oninput = renderMatchCard;
    document.getElementById('mt-home').onchange = loadMatchOptions;
    document.getElementById('mt-away').onchange = loadMatchOptions;
    document.getElementById('mt-home-score').oninput = renderGoalRows;
    document.getElementById('mt-away-score').oninput = renderGoalRows;
    document.getElementById('mt-add-gk').onclick = () => addGkRow();
    document.getElementById('mt-lineups').onclick = onLineupClick;
    document.getElementById('mt-subs').onclick = onSubClick;
    document.getElementById('mt-subs').onchange = onSubChange;
    // 不戦は出場選手・得点者・スタッツの画面を使わないので、確認画面から戻ると第1画面に戻る
    document.getElementById('mt-back').onclick = () =>
      goMatchStep(matchStep === MATCH_LAST_STEP && currentForfeit() ? 1 : matchStep - 1);
    document.getElementById('mt-forfeit').onchange = onForfeitChange;
    document.getElementById('mt-next').onclick = onMatchNext;
    document.getElementById('mt-submit').onclick = onSubmitMatch;
    document.getElementById('mt-cancel').onclick = exitCorrectionMode;
    document.getElementById('mt-filter').onchange = loadMatchList;
    seasonSel.dataset.bound = '1';
  }

  onMatchStageChange();
  prefetchMatchView();
  await loadMatchOptions();
  await loadFixtures();
  goMatchStep(1);
  await loadMatchList();
}

/**
 * 試合タブの対戦表と試合一覧を先に投げておく。
 *
 * 画面は getMatchOptions → 対戦表 → 一覧 の順に組み立てる（節の絞り込みに
 * 自チームが要るため）。順番はそのままに、通信だけ1回にまとめる。
 * payload は loadFixtures / loadMatchList と同じ形にすること。違うと使い回されない。
 */
function prefetchMatchView() {
  const seasonId = document.getElementById('mt-season').value;
  if (!seasonId) return;
  prefetchApi('getFixtures', {
    season_id: seasonId,
    stage: document.getElementById('mt-stage').value,
  });
  prefetchApi('listMatches', {
    season_id: seasonId,
    status: document.getElementById('mt-filter').value,
  });
}

// ---------------------------------------------------------------------------
// 画面の切り替え
// ---------------------------------------------------------------------------

/**
 * 指定の入力画面を開く。
 *
 * 6画面に分けているのは、1画面に全部並べると入力漏れに気づきにくいため。
 * スコアが決まってから得点者の枠を出すことで、件数の不一致が構造的に起きない。
 * 出場選手（スタメン・交代）を先に選ぶのは、得点者・GK の候補をその中に絞るため。
 *
 * @param {number} step 1〜6
 */
function goMatchStep(step) {
  matchStep = Math.max(1, Math.min(MATCH_LAST_STEP, step));

  document.querySelectorAll('#mt-steps li').forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle('is-active', n === matchStep);
    li.classList.toggle('is-done', n < matchStep);
  });

  document.querySelectorAll('.wizard-pane').forEach((pane) => {
    pane.style.display = Number(pane.dataset.step) === matchStep ? 'block' : 'none';
  });

  const last = matchStep === MATCH_LAST_STEP;
  document.getElementById('mt-back').style.display = matchStep === 1 ? 'none' : 'inline-block';
  document.getElementById('mt-next').style.display = last ? 'none' : 'inline-block';
  document.getElementById('mt-submit').style.display = last ? 'inline-block' : 'none';

  if (last) renderMatchReview();
}

/**
 * 「次へ」。今の画面を検証してから進む。
 *
 * 進めないときは理由を出す。最後まで行ってから戻されるより、
 * その場で気づけるほうが直しやすい。
 */
function onMatchNext() {
  const err = validateMatchStep(matchStep);
  if (err) {
    setResult('mt-result', false, err);
    return;
  }

  setResult('mt-result', true, '');

  // 不戦は出場選手・得点者・スタッツ・GK を持たないので、そのまま確認画面へ
  if (matchStep === 1 && currentForfeit()) {
    goMatchStep(MATCH_LAST_STEP);
    return;
  }

  if (matchStep === 1) renderLineupInputs();
  // 交代の候補は先発で決まるので、スタメンを確かめてから組む
  if (matchStep === MATCH_STEP_LINEUP) renderSubInputs();
  // スコアと出場選手が決まってから枠を組み直す。得点者・GK は出場選手から選ぶ
  if (matchStep === MATCH_STEP_SUBS) {
    renderGoalRows();
    syncGkRowsToLineup();
  }
  if (matchStep === MATCH_STEP_GOALS) renderShotInputs();

  goMatchStep(matchStep + 1);
}

/**
 * 画面ごとの入力チェック。問題なければ空文字。
 *
 * @param {number} step
 * @returns {string}
 */
function validateMatchStep(step) {
  if (step === 1) {
    const t = currentMatchTeams();
    if (!document.getElementById('mt-season').value) return 'シーズンを選んでください。';
    if (!currentRoundValue()) return '節を選んでください。';
    if (!t.home || !t.away) return '対戦チームを選んでください。';
    if (t.home === t.away) return '同じチーム同士の試合は登録できません。';

    const hs = Number(document.getElementById('mt-home-score').value);
    const as = Number(document.getElementById('mt-away-score').value);
    if (!(hs >= 0) || !(as >= 0)) return 'スコアを入力してください。';
    return '';
  }

  if (step === MATCH_STEP_LINEUP) {
    const t = currentMatchTeams();
    const need = lineupStartersNeeded();
    const sides = [[t.home, t.homeName], [t.away, t.awayName]];
    for (const [tid, name] of sides) {
      const n = starterCountOf(tid);
      // 出場選手の無い古い試合の訂正は、入れずに進める（入れたチームだけ人数を確かめる）
      if (correctingLegacy.lineup && n === 0) continue;
      if (n !== need) return name + 'の先発が ' + n + ' 名です。' + need + ' 名を選んでください。';
    }
    return '';
  }

  if (step === MATCH_STEP_SUBS) return substitutionError();

  if (step === MATCH_STEP_GOALS) {
    const rows = [...document.querySelectorAll('.goal-row')];
    if (rows.some((r) => !r.querySelector('.goal-scorer').value)) {
      return '得点者が選ばれていない枠があります。';
    }
    const timeErr = goalTimeError(rows);
    if (timeErr) return timeErr;
    const gk = [...document.querySelectorAll('.gk-row')];
    if (gk.some((r) => !r.querySelector('.gk-player').value)) {
      return '起用GKが選ばれていない行があります。使わない行は削除してください。';
    }
    return '';
  }

  return '';
}

/**
 * 試合種別の短縮表示。
 *
 * @param {string} stage
 * @returns {string}
 */
function _stageLabel(stage) {
  if (stage === 'tournament') return '杯';
  if (stage === 'supercup') return 'SC';
  return 'L';
}

/**
 * 種別の切り替え。ノックアウトのときだけ tie_id / レグ / PK を出す。
 */
function onMatchStageChange() {
  const stage = document.getElementById('mt-stage').value;
  const isKnockout = stage === 'tournament' || stage === 'supercup';

  // tie_id とレグの手入力は、トーナメント表が無い GMリーグ杯のときだけ。
  // 表があればレグは対戦表から入り、スーパーカップは1試合なのでレグが無い
  const manualLeg = stage === 'tournament' && !(matchOptions && matchOptions.cup_bracket);
  document.getElementById('mt-tie-row').style.display = manualLeg ? 'flex' : 'none';
  document.getElementById('mt-pk-row').style.display = isKnockout ? 'flex' : 'none';

  // 不戦は主催者だけ。リーグ戦と GMリーグ杯だけで、スーパーカップには無い
  const canForfeit = !!(matchOptions && matchOptions.is_organizer) && stage !== 'supercup';
  document.getElementById('mt-forfeit-row').style.display = canForfeit ? 'flex' : 'none';
  if (!canForfeit && document.getElementById('mt-forfeit').value) {
    document.getElementById('mt-forfeit').value = '';
  }
  applyForfeitToForm();

  if (stage === 'supercup') {
    document.getElementById('mt-tie').value = '';
    document.getElementById('mt-leg').value = '-';
  }
}

/**
 * 選んでいる不戦の種類。通常の試合・選べないときは空文字。
 *
 * @returns {string}
 */
function currentForfeit() {
  const row = document.getElementById('mt-forfeit-row');
  const sel = document.getElementById('mt-forfeit');
  if (!row || !sel || row.style.display === 'none') return '';
  return sel.value;
}

/** 不戦勝のスコア（Config の forfeit_score。サーバーが同じ値で記録する） */
function forfeitScore() {
  return (matchOptions && matchOptions.forfeit_score) || 3;
}

/** 「結果の種類」を変えたとき */
function onForfeitChange() {
  const kind = currentForfeit();
  document.getElementById('mt-home-score').value = kind === 'home_win' ? forfeitScore() : 0;
  document.getElementById('mt-away-score').value = kind === 'away_win' ? forfeitScore() : 0;
  document.getElementById('mt-home-pk').value = '';
  document.getElementById('mt-away-pk').value = '';
  applyForfeitToForm();
  renderGoalRows();
}

/**
 * 不戦のときはスコアを固定し、PK・案内・ボタンの文言を切り替える。
 * 通常に戻したら元に戻す。
 */
function applyForfeitToForm() {
  const kind = currentForfeit();
  const stage = document.getElementById('mt-stage').value;
  const isKnockout = stage === 'tournament' || stage === 'supercup';

  ['mt-home-score', 'mt-away-score'].forEach((id) => {
    document.getElementById(id).disabled = !!kind;
  });
  document.getElementById('mt-pk-row').style.display = isKnockout && !kind ? 'flex' : 'none';
  document.getElementById('mt-forfeit-note').style.display = kind ? 'block' : 'none';

  if (!correctingMatchId) {
    document.getElementById('mt-submit').textContent = kind ? '不戦で登録する' : '申請する';
  }
}

/**
 * スコアの表示。両者不戦敗は 0-0 だと引き分けに見えるので、文字にする。
 *
 * @param {string} kind
 * @param {string} score 「3 - 0」など
 * @returns {string} HTML
 */
function forfeitScoreHtml(kind, score) {
  if (kind === 'both_loss') return '<strong>両者不戦敗</strong>';
  return '<strong>' + esc(score) + '</strong>' +
    (kind ? ' <span class="badge badge-forfeit">不戦</span>' : '');
}

/**
 * 自チームが出ない大会を、種別の選択肢から外す。
 *
 * スーパーカップは主催者が保存した2チームだけ。GMリーグ杯はトーナメント表に
 * 入っているチームだけ（表がまだ無いときは外さない）。最終的な判定はサーバーでも行う。
 * 主催者は代理で報告するので全部出す。
 */
function applyMatchStageAvailability() {
  const sel = document.getElementById('mt-stage');
  if (!matchOptions || !sel) return;

  const me = matchOptions.my_team;
  const isOrg = matchOptions.is_organizer;
  const allowed = {
    league: true,
    tournament: isOrg || !matchOptions.cup_bracket || (matchOptions.cup_teams || []).indexOf(me) !== -1,
    supercup: isOrg || (matchOptions.supercup_teams || []).indexOf(me) !== -1,
  };

  [...sel.options].forEach((o) => {
    o.hidden = !allowed[o.value];
    o.disabled = !allowed[o.value];
  });

  if (!allowed[sel.value]) {
    sel.value = 'league';
    onMatchStageChange();
    loadFixtures();
  }
}

// ---------------------------------------------------------------------------
// 対戦表からの自動入力
// ---------------------------------------------------------------------------

/**
 * 対戦表を取得して、節のプルダウンを組む。
 *
 * 対戦表が無い大会では従来どおり節を手で入力する。
 * 表が無いからといって報告できなくなるのは困るため。
 */
async function loadFixtures() {
  const seasonId = document.getElementById('mt-season').value;
  const stage = document.getElementById('mt-stage').value;
  if (!seasonId) return;

  const res = await callApi('getFixtures', { season_id: seasonId, stage });
  matchFixtures = res.ok ? res.data : null;

  fillRoundSelect();
  applyFixtureToForm();
}

/**
 * 報告者のチームを返す。
 *
 * 参加者は自分のチーム。主催者はチームを持たないので、
 * 画面で選んだ「報告するチーム」を使う。
 *
 * @returns {string} team_id
 */
function reporterTeamId() {
  if (matchOptions && matchOptions.my_team) return matchOptions.my_team;
  return document.getElementById('mt-report-team').value;
}

/**
 * 節のプルダウンを組み直す。
 *
 * 自分のチームが出る節だけを並べる。全節を並べても、
 * 自分と関係ない節を選ぶ意味がない。
 */
function fillRoundSelect() {
  const wrapSel = document.getElementById('mt-round-select-wrap');
  const wrapText = document.getElementById('mt-round-wrap');
  const sel = document.getElementById('mt-round-select');

  const me = reporterTeamId();
  const all = (matchFixtures ? matchFixtures.fixtures : [])
    .filter((f) => f.home_team === me || f.away_team === me);

  // 報告済みの節は選択肢から外す。二重申請はサーバーでも弾かれるが、
  // 選べてしまうと「選んだのに送れない」になる。訂正は一覧の訂正ボタンから
  const mine = all.filter((f) => !f.reported);

  const stageNow = document.getElementById('mt-stage').value;
  const fixedStage = stageNow === 'supercup' || (stageNow === 'tournament' && matchFixtures && matchFixtures.bracket);

  if (!me || all.length === 0) {
    // スーパーカップと GMリーグ杯（表あり）は、自チームの対戦が無ければ報告するものが無い
    if (fixedStage && me) {
      sel.innerHTML = '<option value="">この大会に報告できる試合はありません</option>';
      wrapSel.style.display = '';
      wrapText.style.display = 'none';
      return;
    }
    wrapSel.style.display = 'none';
    wrapText.style.display = '';
    return;
  }

  const prev = sel.value;
  const doneCount = all.length - mine.length;

  sel.innerHTML =
    '<option value="">' +
    (mine.length === 0 ? '報告できる節がありません' : '節を選択') + '</option>' +
    mine.map((f) => {
      const other = f.home_team === me ? f.away_team_name : f.home_team_name;
      const side = f.home_team === me ? 'H' : 'A';
      return '<option value="' + esc(f.fixture_id) + '">' +
        esc(f.label || f.round) + '　vs ' + esc(other) + '（' + side + '）</option>';
    }).join('') +
    (doneCount > 0
      ? '<option value="" disabled>── 報告済み ' + doneCount + ' 節は非表示 ──</option>'
      : '') +
    // GMリーグ杯（トーナメント表あり）とスーパーカップは、表にある対戦しか報告できない
    (fixedStage ? '' : '<option value="__free__">— 対戦表にない試合 —</option>');

  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;

  wrapSel.style.display = '';
  wrapText.style.display = sel.value === '__free__' ? '' : 'none';
}

/**
 * 選んだ節の対戦を、節名・ホーム・アウェイに流し込む。
 *
 * チームを手で選び直すこともできる。対戦表と違う相手と
 * 対戦した場合に報告できなくなると困るため、上書きは妨げない。
 */
function applyFixtureToForm() {
  const sel = document.getElementById('mt-round-select');
  const wrapText = document.getElementById('mt-round-wrap');

  if (sel.value === '__free__') {
    wrapText.style.display = '';
    renderMatchCard();
    return;
  }

  const f = (matchFixtures ? matchFixtures.fixtures : [])
    .find((x) => x.fixture_id === sel.value);

  if (!f) {
    renderMatchCard();
    return;
  }

  document.getElementById('mt-round').value = f.round;
  document.getElementById('mt-home').value = f.home_team;
  document.getElementById('mt-away').value = f.away_team;

  // GMリーグ杯はタイとレグも対戦表から入れる（1stレグと2ndレグを別々に報告する）
  if (f.tie_id !== undefined) {
    document.getElementById('mt-tie').value = f.tie_id || '';
    document.getElementById('mt-leg').value = f.leg || '-';
  }

  loadMatchOptions();
}

/**
 * 今の節の値。プルダウンを使っていても最終的にはここを見る。
 *
 * @returns {string}
 */
function currentRoundValue() {
  return document.getElementById('mt-round').value.trim();
}

/**
 * 対戦カードを大きく出す。
 *
 * 自動入力された相手が合っているかを、スコアを入れる前に確かめてもらう。
 */
function renderMatchCard() {
  const box = document.getElementById('mt-card');
  if (!box) return;

  const t = currentMatchTeams();
  const picked = (matchFixtures ? matchFixtures.fixtures : [])
    .find((x) => x.fixture_id === document.getElementById('mt-round-select').value);
  const round = (picked && picked.label) || currentRoundValue();

  if (!t.home || !t.away) {
    box.innerHTML = '<p class="muted">節を選ぶと対戦カードが出ます。</p>';
    return;
  }

  const me = reporterTeamId();
  const mark = (id) => (id && id === me ? '<span class="chip-mine">自チーム</span>' : '');

  box.innerHTML = `
    <div class="match-card-round">${esc(round || '節が未入力です')}</div>
    <div class="match-card-teams">
      <span class="match-card-side">${esc(t.homeName)}${mark(t.home)}<em>ホーム</em></span>
      <span class="match-card-vs">vs</span>
      <span class="match-card-side">${esc(t.awayName)}${mark(t.away)}<em>アウェイ</em></span>
    </div>`;
}

/**
 * 両軍の選手一覧を取得し、得点者・GK のプルダウンを組み直す。
 */
async function loadMatchOptions() {
  const seasonId = document.getElementById('mt-season').value;
  const home = document.getElementById('mt-home').value;
  const away = document.getElementById('mt-away').value;

  if (!seasonId) return;

  const res = await callApi('getMatchOptions', {
    season_id: seasonId,
    home_team: home,
    away_team: away,
  });

  if (!res.ok) {
    setResult('mt-result', false, '選手情報の取得に失敗しました: ' + res.error);
    return;
  }

  matchOptions = res.data;
  applyMatchStageAvailability();
  onMatchStageChange();

  // 主催者はチームを持たないので、誰の代理で報告するかを選んでもらう。
  // 対戦表から相手を引くのに報告者のチームが要る
  document.getElementById('mt-team-wrap').style.display =
    matchOptions.my_team ? 'none' : '';

  renderMatchCard();
  renderLineupInputs();
  renderSubInputs();
  renderGoalRows();
  renderShotInputs();
  ensureGkRows();
}

/**
 * 両チームぶんの GK 入力欄を用意する。
 *
 * 起用GKは必ず両チーム1人ずついるので、最初から枠を出しておく。
 * 出場選手を選んであれば、出場した GK（先発と交代で入った GK）を1人1行で入れる。
 * GK 登録でない選手が守ったときなどは「GK を追加」を押してもらう。
 */
function ensureGkRows() {
  const box = document.getElementById('mt-gks');
  if (!box || box.querySelectorAll('.gk-row').length > 0) return;

  const t = currentMatchTeams();
  [t.home, t.away].forEach((tid) => {
    if (!tid) return;
    const gks = lineupGksOf(tid);
    if (gks.length === 0) addGkRow(tid, '');
    else gks.forEach((pid) => addGkRow(tid, pid));
  });
}

/**
 * 選択中のチームIDと表示名を返す。
 *
 * @returns {{home: string, away: string, homeName: string, awayName: string}}
 */
function currentMatchTeams() {
  const homeSel = document.getElementById('mt-home');
  const awaySel = document.getElementById('mt-away');

  // 対戦表から流し込んだチームが一覧に無いと selectedIndex が -1 になる。
  // 辞退したチームの試合を後から訂正する場合などに起きる
  const label = (sel, fallback) => {
    const opt = sel.options[sel.selectedIndex];
    return sel.value && opt ? opt.text : fallback;
  };

  return {
    home: homeSel.value,
    away: awaySel.value,
    homeName: label(homeSel, 'ホーム'),
    awayName: label(awaySel, 'アウェイ'),
  };
}

/**
 * 選手プルダウンの option 群を組み立てる。
 *
 * @param {Object[]} players
 * @param {boolean} withOwnGoal オウンゴールの選択肢を入れるか
 * @param {string} [selected]
 * @returns {string}
 */
function playerOptions(players, withOwnGoal, selected) {
  let html = '<option value="">選択</option>';
  if (withOwnGoal) {
    html += '<option value="' + esc(matchOptions.own_goal_id) + '">— オウンゴール —</option>';
  }
  // 移籍などでチームを離れた選手は出さない。サーバーは移籍前の試合を後から
  // 報告できるよう全員を返すが、並べると放出した選手を誤って選んでしまう。
  // 訂正で既に選ばれている選手だけは、選択が消えないよう残す
  // 出場選手に入れた選手（picked）は、離脱していても出す（入力を始める前の試合の訂正）
  const shown = (players || []).filter((p) => p.current || p.picked || p.player_id === selected);
  sortByPositionGroup(shown).forEach((p) => {
    const mark = p.current ? '' : '（離脱）';
    html +=
      '<option value="' + esc(p.player_id) + '"' +
      (selected === p.player_id ? ' selected' : '') + '>' +
      esc(p.detail_position || p.position) + ' ' + esc(p.name) + esc(mark) + '</option>';
  });
  return html;
}

/**
 * 試合入力の数字欄（スコア・チームスタッツ・GKのセーブ数）。
 *
 * 初期値の「0」は見せておくが、数字を打つと「05」のように0が残って邪魔だと指摘された。
 * 触ったときに「0」だけなら消し、何も入れずに離れたら「0」に戻す。
 * 先頭に残った0（「05」）も消す。スマホは選択（select）が効かないことがあるので、
 * 選択に頼らず値そのものを消す。
 *
 * 欄は画面の組み直しで作り直されるので、document で受ける。
 */
const ZERO_CLEAR_SELECTOR = '.score-input, .shot-input, .gk-saves';

document.addEventListener('focusin', (e) => {
  const el = e.target;
  if (!el.matches || !el.matches(ZERO_CLEAR_SELECTOR)) return;
  if (el.value === '0') el.value = '';
  else el.select();
});

document.addEventListener('focusout', (e) => {
  const el = e.target;
  if (!el.matches || !el.matches(ZERO_CLEAR_SELECTOR)) return;
  if (String(el.value).trim() === '') el.value = '0';
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.matches || !el.matches(ZERO_CLEAR_SELECTOR)) return;
  const v = String(el.value);
  if (/^0\d/.test(v)) el.value = v.replace(/^0+(?=\d)/, '');
});

/**
 * 選手を FW → MF → DF → GK の順に並べる。
 *
 * サーバーは GK から並べて返す（スカッド表示はその順が読みやすい）が、
 * 得点者を選ぶ場面では逆で、FW と MF が上にあってほしい。
 *
 * @param {Object[]} players
 * @returns {Object[]} 元の配列は変えない
 */
function sortByPositionGroup(players) {
  return (players || []).slice().sort((a, b) => {
    const ia = POSITION_GROUPS.indexOf(a.position);
    const ib = POSITION_GROUPS.indexOf(b.position);
    if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return String(a.name).localeCompare(String(b.name), 'ja');
  });
}

/**
 * ポジション大区分のプルダウン。
 *
 * @param {string} [selected]
 * @returns {string}
 */
function positionGroupOptions(selected) {
  return '<option value="">すべて</option>' +
    POSITION_GROUPS.map((g) =>
      '<option value="' + g + '"' + (selected === g ? ' selected' : '') + '>' + g + '</option>'
    ).join('');
}

/**
 * 大区分の選択に合わせて選手プルダウンを絞り込む。
 *
 * 13チームぶんのスカッドから1人を探すのは長い。先に FW・MF などを
 * 選べば候補が数人に減る。大区分を選ばなければ全員が FW 順で並ぶので、
 * 絞り込まずに探すこともできる。
 *
 * @param {HTMLSelectElement} groupSel
 * @param {HTMLSelectElement} playerSel
 * @param {Object[]} players
 * @param {boolean} withOwnGoal
 */
function bindPositionFilter(groupSel, playerSel, players, withOwnGoal, initial) {
  // 絞り込みを変えるたびに option を作り直すので、選ばれていた選手を覚えておく。
  // 覚えないと、区分を見比べて戻ってきたときに選択が消える
  let desired = initial || '';

  const refill = () => {
    const g = groupSel.value;
    const list = g ? (players || []).filter((p) => p.position === g) : players;

    playerSel.innerHTML = playerOptions(list, withOwnGoal, desired);

    // 絞り込みで候補から外れたら空に戻す
    if (playerSel.value !== desired) playerSel.value = '';
    playerSel.dispatchEvent(new Event('change'));
  };

  playerSel.addEventListener('change', () => { desired = playerSel.value; });
  groupSel.onchange = refill;
  refill();
}

// ---------------------------------------------------------------------------
// 出場選手（第2画面：スタメン／第3画面：交代）
// ---------------------------------------------------------------------------

/**
 * チームの出場選手の選択。無ければ作る。
 *
 *   starters: 先発の player_id → true
 *   subs:     交代を起きた順に { out: 退いた選手, in: 入った選手 }
 *
 * 途中出場した選手をさらに交代させるときは、その選手が入った行より後ろの行で out に置く。
 *
 * @param {string} teamId
 * @returns {{starters: Object, subs: Object[]}}
 */
function lineupStateOf(teamId) {
  if (!matchLineupState[teamId]) matchLineupState[teamId] = { starters: {}, subs: [] };
  return matchLineupState[teamId];
}

/** 先発の人数（Config の lineup_starters。既定11） */
function lineupStartersNeeded() {
  return (matchOptions && matchOptions.lineup_starters) || 11;
}

/** 選んだ先発の人数 */
function starterCountOf(teamId) {
  return Object.keys(lineupStateOf(teamId).starters).length;
}

/**
 * そのチームの選手一覧（getMatchOptions の順。GK から並ぶ）。
 *
 * @param {string} teamId
 * @returns {Object[]}
 */
function teamPlayersOf(teamId) {
  if (!matchOptions || !teamId) return [];
  const t = currentMatchTeams();
  return (teamId === t.home ? matchOptions.home_players : matchOptions.away_players) || [];
}

/**
 * 出場選手の欄に出す選手。
 *
 * 移籍などで離れた選手は出さない（得点者のプルダウンと同じ）。
 * 訂正で既に選ばれている選手だけは、選択が消えないよう残す。
 *
 * @param {string} teamId
 * @returns {Object[]}
 */
function lineupCandidatesOf(teamId) {
  const st = lineupStateOf(teamId);
  const used = {};
  st.subs.forEach((s) => {
    if (s.in) used[s.in] = true;
    if (s.out) used[s.out] = true;
  });
  return teamPlayersOf(teamId).filter((p) => p.current || st.starters[p.player_id] || used[p.player_id]);
}

/**
 * スタメンの入力欄を両チームぶん組み立てる。
 *
 * 選手を押すと先発に入り、もう一度押すと外れる。スカッドは22〜35名いるので、
 * プルダウンで11回選ぶより、一覧を上から押していくほうが速い。
 * 選んだ内容は matchLineupState に持つので、画面を行き来しても消えない。
 */
function renderLineupInputs() {
  const box = document.getElementById('mt-lineups');
  if (!box || !matchOptions) return;

  const t = currentMatchTeams();
  if (!t.home || !t.away) {
    box.innerHTML = '<p class="muted">第1画面で対戦チームを選ぶと、スタメンの欄が出ます。</p>';
    return;
  }

  box.innerHTML =
    starterSideHtml(t.home, t.homeName, matchOptions.home_last_starters) +
    starterSideHtml(t.away, t.awayName, matchOptions.away_last_starters);
  updateLineupCounts();
}

/**
 * 1チームぶんのスタメンの入力欄。
 *
 * @param {string} teamId
 * @param {string} teamName
 * @param {string[]} lastStarters 直近に報告した試合の先発
 * @returns {string} HTML
 */
function starterSideHtml(teamId, teamName, lastStarters) {
  const st = lineupStateOf(teamId);
  const shown = lineupCandidatesOf(teamId);
  const canCopy = (lastStarters || []).some((pid) => shown.some((p) => p.player_id === pid));

  const rows = shown.map((p) => {
    const on = !!st.starters[p.player_id];
    return `
      <button type="button" class="lineup-row${on ? ' is-starter' : ''}" aria-pressed="${on}"
        data-team="${esc(teamId)}" data-player="${esc(p.player_id)}">
        ${posBadge(p)}
        <span class="lineup-name">${esc(p.name)}${p.current ? '' : '<span class="muted">（離脱）</span>'}</span>
        <span class="lineup-btn${on ? ' is-active' : ''}" data-role="${LINEUP_STARTER}">先発</span>
      </button>`;
  }).join('');

  return `
    <div class="lineup-side" data-team="${esc(teamId)}">
      <div class="lineup-head">
        <span class="lineup-team">${esc(teamName)}</span>
        <span class="lineup-count" data-count-team="${esc(teamId)}"></span>
      </div>
      <div class="lineup-tools">
        ${canCopy ? '<button type="button" class="btn btn-secondary btn-sm lineup-copy" data-team="' + esc(teamId) + '">前の試合のスタメンを入れる</button>' : ''}
        <button type="button" class="btn btn-secondary btn-sm lineup-clear" data-team="${esc(teamId)}">先発をすべて外す</button>
      </div>
      <p class="lineup-msg" data-msg-team="${esc(teamId)}"></p>
      ${shown.length ? '<div class="lineup-list">' + rows + '</div>' : '<p class="muted">選手が登録されていません。</p>'}
    </div>`;
}

/**
 * スタメンの欄のクリック。選手の行・スタメンの写し・全解除をまとめて受ける。
 * 欄は組み直すたびに作り直すので、箱（#mt-lineups）で受ける。
 *
 * @param {MouseEvent} e
 */
function onLineupClick(e) {
  const btn = e.target.closest('button');
  if (!btn || !matchOptions) return;
  const teamId = btn.dataset.team;
  if (!teamId) return;
  const st = lineupStateOf(teamId);
  const need = lineupStartersNeeded();
  const msg = document.querySelector('.lineup-msg[data-msg-team="' + teamId + '"]');
  if (msg) msg.textContent = '';

  if (btn.classList.contains('lineup-row')) {
    const pid = btn.dataset.player;
    if (st.starters[pid]) {
      delete st.starters[pid];
    } else if (starterCountOf(teamId) >= need) {
      // 12人目は入れない。誰かを外してから選び直してもらう
      if (msg) msg.textContent = '先発は ' + need + ' 名までです。入れ替えるときは、先に外す選手を押してください。';
      return;
    } else {
      st.starters[pid] = true;
    }
    paintLineupRow(btn, !!st.starters[pid]);
    updateLineupCounts();
    return;
  }

  const rows = [...document.querySelectorAll('#mt-lineups .lineup-row')].filter((r) => r.dataset.team === teamId);
  if (btn.classList.contains('lineup-copy')) {
    const t = currentMatchTeams();
    const last = (teamId === t.home ? matchOptions.home_last_starters : matchOptions.away_last_starters) || [];
    const shown = rows.map((r) => r.dataset.player);
    st.starters = {};
    last.forEach((pid) => { if (shown.indexOf(pid) !== -1) st.starters[pid] = true; });
  } else if (btn.classList.contains('lineup-clear')) {
    st.starters = {};
  } else {
    return;
  }

  rows.forEach((r) => paintLineupRow(r, !!st.starters[r.dataset.player]));
  updateLineupCounts();
}

/**
 * スタメンの1行の見た目を、先発に入れたかどうかに合わせる。
 *
 * @param {HTMLElement} row
 * @param {boolean} on
 */
function paintLineupRow(row, on) {
  row.classList.toggle('is-starter', on);
  row.setAttribute('aria-pressed', String(on));
  const mark = row.querySelector('.lineup-btn');
  if (mark) mark.classList.toggle('is-active', on);
}

/** 各チームの「先発 n/11」。ちょうどになったら色を変える */
function updateLineupCounts() {
  const need = lineupStartersNeeded();
  document.querySelectorAll('.lineup-count').forEach((el) => {
    const n = starterCountOf(el.dataset.countTeam);
    el.textContent = '先発 ' + n + '/' + need;
    el.classList.toggle('is-ok', n === need);
  });
}

/**
 * 交代を起きた順にたどり、各行で選べる選手を求める。
 *
 * OUT はその時点でピッチにいる選手（先発と、それより前の行で入った選手から、
 * 前の行で退いた選手を除く）。IN はベンチの選手（先発でも、他の行の IN でもない）。
 * 前の行や先発を変えたせいで成り立たなくなった選択は空に戻す。
 *
 * @param {string} teamId
 * @returns {{out: string[], in: string[]}[]} 行ごとの候補（player_id）
 */
function substitutionChoices(teamId) {
  const st = lineupStateOf(teamId);
  const candidates = lineupCandidatesOf(teamId).map((p) => p.player_id);
  let onPitch = candidates.filter((pid) => st.starters[pid]);
  const usedIn = {};

  const result = st.subs.map((s) => {
    if (s.out && onPitch.indexOf(s.out) === -1) s.out = '';
    if (s.in && (st.starters[s.in] || usedIn[s.in] || s.in === s.out)) s.in = '';
    const outChoices = onPitch.slice();
    // 行が埋まりきっていなくても、選んだ分だけ顔ぶれに反映する。
    // 後ろの行で同じ選手を OUT に選べないようにするため
    if (s.out) onPitch = onPitch.filter((pid) => pid !== s.out);
    if (s.in) {
      onPitch.push(s.in);
      usedIn[s.in] = true;
    }
    return { out: outChoices };
  });

  // IN は、先発でも他の行の IN でもない選手
  st.subs.forEach((s, i) => {
    result[i].in = candidates.filter((pid) =>
      !st.starters[pid] && (pid === s.in || !usedIn[pid]));
  });
  return result;
}

/**
 * 1チームが1試合で交代できる人数。今選んでいる大会で決まる
 * （リーグ戦5人、GMリーグ杯・GMスーパーカップ6人。Config で変えられる）。
 *
 * @returns {number}
 */
function subsMaxNow() {
  const stage = document.getElementById('mt-stage').value || 'league';
  const m = matchOptions && matchOptions.subs_max;
  if (m && m[stage]) return m[stage];
  return stage === 'league' ? 5 : 6;
}

/** 今選んでいる大会の名前（交代の上限の案内に使う） */
function matchStageName() {
  const sel = document.getElementById('mt-stage');
  const opt = sel.options[sel.selectedIndex];
  return opt ? opt.text : 'この大会';
}

/** 新しい交代の行で IN に選べる選手が残っているか */
function hasBenchLeft(teamId) {
  const st = lineupStateOf(teamId);
  const usedIn = {};
  st.subs.forEach((s) => { if (s.in) usedIn[s.in] = true; });
  return lineupCandidatesOf(teamId).some((p) => !st.starters[p.player_id] && !usedIn[p.player_id]);
}

/**
 * 交代の入力欄を両チームぶん組み立てる。
 *
 * 1件ごとに OUT（退いた選手）と IN（入った選手）を選び、誰と誰が代わったかを残す。
 */
function renderSubInputs() {
  const box = document.getElementById('mt-subs');
  if (!box || !matchOptions) return;

  const t = currentMatchTeams();
  if (!t.home || !t.away) {
    box.innerHTML = '<p class="muted">第1画面で対戦チームを選ぶと、交代の欄が出ます。</p>';
    return;
  }
  box.innerHTML = subSideHtml(t.home, t.homeName) + subSideHtml(t.away, t.awayName);
}

/**
 * 1チームぶんの交代の入力欄。
 *
 * @param {string} teamId
 * @param {string} teamName
 * @returns {string} HTML
 */
function subSideHtml(teamId, teamName) {
  const st = lineupStateOf(teamId);
  const head = (count) => `
      <div class="lineup-head">
        <span class="lineup-team">${esc(teamName)}</span>
        <span class="sub-count">${count}</span>
      </div>`;

  // 出場選手の無い古い試合の訂正では、先発を選ばずに進めることがある
  if (starterCountOf(teamId) === 0) {
    return '<div class="lineup-side">' + head('') +
      '<p class="muted">先発が選ばれていないので、交代は入れられません。</p></div>';
  }

  const byId = {};
  lineupCandidatesOf(teamId).forEach((p) => { byId[p.player_id] = p; });
  const label = (pid) => {
    const p = byId[pid];
    return p ? (p.detail_position || p.position || '') + ' ' + p.name : pid;
  };
  const options = (pids, selected, placeholder) =>
    '<option value="">' + placeholder + '</option>' +
    pids.map((pid) => '<option value="' + esc(pid) + '"' + (pid === selected ? ' selected' : '') + '>' +
      esc(label(pid)) + '</option>').join('');

  const choices = substitutionChoices(teamId);
  const rows = st.subs.map((s, i) => `
      <div class="sub-row" data-team="${esc(teamId)}" data-idx="${i}">
        <div class="sub-row-head">
          <span class="sub-no">交代 ${i + 1}</span>
          <button type="button" class="btn btn-secondary btn-sm sub-remove" data-team="${esc(teamId)}" data-idx="${i}">削除</button>
        </div>
        <label class="sub-field">
          <span class="sub-tag is-out">OUT</span>
          <select class="sub-out" data-team="${esc(teamId)}" data-idx="${i}">${options(choices[i].out, s.out, '退いた選手を選択')}</select>
        </label>
        <label class="sub-field">
          <span class="sub-tag is-in">IN</span>
          <select class="sub-in" data-team="${esc(teamId)}" data-idx="${i}">${options(choices[i].in, s.in, '入った選手を選択')}</select>
        </label>
      </div>`).join('');

  const max = subsMaxNow();
  const full = st.subs.length >= max;
  const canAdd = !full && hasBenchLeft(teamId);
  const count = '<span class="' + (st.subs.length > max ? 'is-over' : '') + '">交代 ' + st.subs.length + '/' + max + '</span>';
  return `
    <div class="lineup-side" data-team="${esc(teamId)}">
      ${head(count)}
      ${rows ? '<div class="sub-list">' + rows + '</div>' : ''}
      <button type="button" class="btn btn-secondary btn-sm sub-add" data-team="${esc(teamId)}"${canAdd ? '' : ' disabled'}>＋ 交代を追加</button>
      ${full ? '<span class="muted note-sm sub-full">' + esc(matchStageName()) + 'の交代は ' + max + ' 人までです。</span>' : ''}
    </div>`;
}

/**
 * 交代の欄のクリック（行の追加・削除）。
 *
 * @param {MouseEvent} e
 */
function onSubClick(e) {
  const btn = e.target.closest('button');
  if (!btn || !btn.dataset.team) return;
  const st = lineupStateOf(btn.dataset.team);

  if (btn.classList.contains('sub-add')) {
    if (st.subs.length >= subsMaxNow()) return;
    st.subs.push({ out: '', in: '' });
  } else if (btn.classList.contains('sub-remove')) {
    st.subs.splice(Number(btn.dataset.idx), 1);
  } else {
    return;
  }
  renderSubInputs();
}

/**
 * 交代の OUT / IN を選んだとき。後ろの行の候補が変わるので組み直す。
 *
 * @param {Event} e
 */
function onSubChange(e) {
  const sel = e.target;
  if (!sel.dataset || !sel.dataset.team) return;
  const s = lineupStateOf(sel.dataset.team).subs[Number(sel.dataset.idx)];
  if (!s) return;
  if (sel.classList.contains('sub-out')) s.out = sel.value;
  else if (sel.classList.contains('sub-in')) s.in = sel.value;
  else return;
  renderSubInputs();
}

/**
 * 交代の入力チェック。問題なければ空文字。
 *
 * @returns {string}
 */
function substitutionError() {
  const t = currentMatchTeams();
  const max = subsMaxNow();
  for (const [tid, name] of [[t.home, t.homeName], [t.away, t.awayName]]) {
    if (!tid) continue;
    substitutionChoices(tid);
    const subs = lineupStateOf(tid).subs;
    // 大会を選び直して上限が下がった場合（杯で6人入れてからリーグ戦に変えたなど）
    if (subs.length > max) {
      return name + 'の交代が ' + subs.length + ' 人です。' + matchStageName() + 'の交代は ' + max +
        ' 人までなので、行を削除してください。';
    }
    for (let i = 0; i < subs.length; i++) {
      const where = name + 'の交代 ' + (i + 1) + ' で、';
      if (!subs[i].out) return where + '退いた選手（OUT）が選ばれていません。使わない行は削除してください。';
      if (!subs[i].in) return where + '入った選手（IN）が選ばれていません。使わない行は削除してください。';
    }
  }
  return '';
}

/**
 * 得点者・GK のプルダウンに出す選手。出場選手（先発と途中出場）を選んでいればその中から。
 *
 * 選んでいなければ全員を出す（入力を始める前の試合を訂正する場合など）。
 *
 * @param {string} teamId
 * @returns {Object[]}
 */
function matchPlayersOf(teamId) {
  const all = teamPlayersOf(teamId);
  const st = lineupStateOf(teamId);
  const played = Object.assign({}, st.starters);
  st.subs.forEach((s) => { if (s.in) played[s.in] = true; });
  const picked = all.filter((p) => played[p.player_id]).map((p) => Object.assign({}, p, { picked: true }));
  return picked.length ? picked : all;
}

/**
 * 出場した GK。先発の GK、続いて交代で入った GK（入った順）。
 *
 * @param {string} teamId
 * @returns {string[]} player_id
 */
function lineupGksOf(teamId) {
  const st = lineupStateOf(teamId);
  const isGk = {};
  teamPlayersOf(teamId).forEach((p) => { if (p.position === 'GK') isGk[p.player_id] = true; });
  const starters = teamPlayersOf(teamId)
    .filter((p) => st.starters[p.player_id] && isGk[p.player_id])
    .map((p) => p.player_id);
  const subs = st.subs.filter((s) => s.in && isGk[s.in]).map((s) => s.in);
  return starters.concat(subs.filter((pid) => starters.indexOf(pid) === -1));
}

/**
 * 出場選手を選んだあと、起用GK の欄を組み直す。
 *
 * 出場した GK（先発の GK と、交代で入った GK）を1人1行で入れる。
 * 入力済みのセーブ数は選手ごとに引き継ぐ。GK 登録でない選手を手で選んだ行は、
 * その選手が出場していれば残す（特例で守った場合）。
 * 出場選手の無いチーム（古い試合の訂正）は、今の行をそのまま残す。
 */
function syncGkRowsToLineup() {
  const box = document.getElementById('mt-gks');
  if (!box) return;

  const prev = [...box.querySelectorAll('.gk-row')].map((r) => ({
    team: r.querySelector('.gk-team').value,
    player: r.querySelector('.gk-player').value,
    saves: r.querySelector('.gk-saves').value,
  }));
  box.innerHTML = '';

  const t = currentMatchTeams();
  [t.home, t.away].forEach((tid) => {
    if (!tid) return;
    const mine = prev.filter((g) => g.team === tid);
    const played = matchPlayersOf(tid).map((p) => p.player_id);
    const savesOf = {};
    mine.forEach((g) => { if (g.player && savesOf[g.player] === undefined) savesOf[g.player] = g.saves; });

    const gks = lineupGksOf(tid);
    const extra = [];
    mine.forEach((g) => {
      if (g.player && played.indexOf(g.player) !== -1 && gks.indexOf(g.player) === -1 &&
          extra.indexOf(g.player) === -1) extra.push(g.player);
    });
    const list = gks.concat(extra);

    if (list.length === 0) {
      addGkRow(tid, '', mine.length ? mine[0].saves : 0);
      return;
    }
    // 先発の GK を選び直したときなど、行の選手が出場選手から外れたら、
    // その行のセーブ数は新しく入った GK に回す（入れ直しの手間を省く）
    const orphan = mine.filter((g) => !g.player || played.indexOf(g.player) === -1).map((g) => g.saves);
    list.forEach((pid) => {
      const saves = savesOf[pid] !== undefined ? savesOf[pid] : orphan.shift();
      addGkRow(tid, pid, saves);
    });
  });
}

/**
 * 1チームぶんの出場選手を { name, role, replaced_name } にして返す（確認画面用）。
 * 先発は選手一覧の順、途中出場は交代した順。
 *
 * @param {string} teamId
 * @returns {Object[]}
 */
function lineupOfTeam(teamId) {
  const st = lineupStateOf(teamId);
  const nameOf = {};
  teamPlayersOf(teamId).forEach((p) => { nameOf[p.player_id] = p.name; });
  const starters = teamPlayersOf(teamId)
    .filter((p) => st.starters[p.player_id])
    .map((p) => ({ name: p.name, role: LINEUP_STARTER, replaced_name: '' }));
  const subs = st.subs
    .filter((s) => s.in)
    .map((s) => ({ name: nameOf[s.in] || s.in, role: LINEUP_SUB, replaced_name: s.out ? (nameOf[s.out] || s.out) : '' }));
  return starters.concat(subs);
}

/**
 * 出場選手を「先発」と「交代（OUT → IN）」で返す（確認画面と試合一覧の明細）。
 *
 * @param {Object[]} list { name, role, replaced_name } の配列（1チームぶん。途中出場は交代した順）
 * @returns {string} HTML
 */
function lineupNamesHtml(list) {
  const starters = list.filter((l) => l.role === LINEUP_STARTER).map((l) => esc(l.name)).join('、');
  const subs = list.filter((l) => l.role === LINEUP_SUB);
  const subHtml = subs.length === 0
    ? '<span class="muted">なし</span>'
    : '<ol class="sub-names">' + subs.map((l) =>
      '<li>' + (l.replaced_name
        ? '<span class="sub-tag is-out">OUT</span>' + esc(l.replaced_name) +
          '<span class="sub-arrow">→</span>'
        : '<span class="muted">（退いた選手の記録なし）</span>') +
      '<span class="sub-tag is-in">IN</span>' + esc(l.name) + '</li>').join('') + '</ol>';
  return '<p class="lineup-names"><span class="lineup-names-label">先発</span>' +
    (starters || '<span class="muted">—</span>') + '</p>' +
    '<div class="lineup-names"><span class="lineup-names-label">交代</span>' + subHtml + '</div>';
}

/**
 * 得点時間の表示（45+2'）。分が無ければ空文字。
 *
 * @param {number|string|null} minute
 * @param {number|string|null} added
 * @returns {string}
 */
function goalMinuteLabel(minute, added) {
  if (minute === null || minute === undefined || String(minute).trim() === '') return '';
  const a = Number(added) || 0;
  return Number(minute) + (a > 0 ? '+' + a : '') + "'";
}

/**
 * 得点時間の入力チェック。サーバーと同じ決まりで、送る前に気づけるようにする。
 *
 * @param {HTMLElement[]} rows .goal-row
 * @returns {string} 問題なければ空文字
 */
function goalTimeError(rows) {
  const max = (matchOptions && matchOptions.goal_minute_max) || 120;
  const atList = (matchOptions && matchOptions.goal_added_at) || [45, 90, 105, 120];

  for (const r of rows) {
    const m = r.querySelector('.goal-minute').value.trim();
    const a = r.querySelector('.goal-added').value.trim();
    if (m === '') {
      if (a !== '' && Number(a) !== 0) return 'アディショナルタイムだけでなく、得点した分も入れてください。';
      if (correctingLegacy.minute) continue;
      return '得点時間（分）が入っていない枠があります。';
    }
    const mn = Number(m);
    if (!Number.isInteger(mn) || mn < 1 || mn > max) return '得点時間は1〜' + max + '分で入れてください。';
    if (a === '' || Number(a) === 0) continue;
    const an = Number(a);
    if (!Number.isInteger(an) || an < 0 || an > 30) return 'アディショナルタイムは0〜30分で入れてください。';
    if (atList.indexOf(mn) === -1) {
      return 'アディショナルタイムは45分・90分（延長は105分・120分）の後にだけ付けられます。45+2 なら「45」と「2」に分けて入れてください。';
    }
  }
  return '';
}

/**
 * スコアの数だけ得点者の入力行を生成する。
 *
 * 行数をスコアに連動させることで、件数の不一致が構造的に起きなくなる。
 * 既に選ばれている内容はできるだけ引き継ぐ。
 */
function renderGoalRows() {
  const box = document.getElementById('mt-goals');
  if (!matchOptions) return;

  const t = currentMatchTeams();
  const homeScore = Math.max(0, Number(document.getElementById('mt-home-score').value) || 0);
  const awayScore = Math.max(0, Number(document.getElementById('mt-away-score').value) || 0);

  // 既存の入力を保持する
  const prev = [...box.querySelectorAll('.goal-row')].map((r) => ({
    team: r.dataset.team,
    scorer: r.querySelector('.goal-scorer').value,
    assist: r.querySelector('.goal-assist').value,
    minute: r.querySelector('.goal-minute').value,
    added: r.querySelector('.goal-added').value,
  }));

  const pick = (team, n) => {
    const same = prev.filter((p) => p.team === team);
    return same[n] || { scorer: '', assist: '', minute: '', added: '' };
  };

  if (homeScore + awayScore === 0) {
    box.innerHTML = '<p class="muted">スコアを入力すると得点者の欄が出ます。</p>';
    return;
  }

  let html = '';
  const build = (teamId, teamName, count) => {
    for (let i = 0; i < count; i++) {
      html += `
        <div class="goal-row" data-team="${esc(teamId)}">
          <span class="goal-team">${esc(teamName)}<em>${i + 1}点目</em></span>
          <div class="goal-pick goal-time">
            <span class="goal-pick-label">時間</span>
            <input type="number" class="goal-minute" min="1" max="120" inputmode="numeric" placeholder="分" />
            <span class="goal-time-plus">+</span>
            <input type="number" class="goal-added" min="0" max="30" inputmode="numeric" placeholder="AT" />
            <span class="goal-time-unit">分</span>
          </div>
          <div class="goal-pick">
            <span class="goal-pick-label">得点者</span>
            <select class="goal-scorer-pos">${positionGroupOptions()}</select>
            <select class="goal-scorer"></select>
          </div>
          <div class="goal-pick">
            <span class="goal-pick-label">アシスト</span>
            <select class="goal-assist-pos">${positionGroupOptions()}</select>
            <select class="goal-assist"></select>
          </div>
        </div>`;
    }
  };

  build(t.home, t.homeName, homeScore);
  build(t.away, t.awayName, awayScore);

  box.innerHTML = html;

  // 選手プルダウンの中身は大区分の選択に連動させる。
  // ここで初期値の復元も済ませる
  const counter = {};
  box.querySelectorAll('.goal-row').forEach((row) => {
    const teamId = row.dataset.team;
    counter[teamId] = counter[teamId] || 0;
    const p = pick(teamId, counter[teamId]++);

    const players = matchPlayersOf(teamId);
    const scorer = row.querySelector('.goal-scorer');
    const assist = row.querySelector('.goal-assist');
    row.querySelector('.goal-minute').value = p.minute || '';
    row.querySelector('.goal-added').value = p.added || '';

    bindPositionFilter(row.querySelector('.goal-scorer-pos'), scorer, players, true, p.scorer);
    bindPositionFilter(row.querySelector('.goal-assist-pos'), assist, players, false, p.assist);

    // オウンゴールにアシストは付けられない
    const sync = () => {
      const isOg = scorer.value === matchOptions.own_goal_id;
      assist.disabled = isOg;
      row.querySelector('.goal-assist-pos').disabled = isOg;
      if (isOg) assist.value = '';
    };
    scorer.addEventListener('change', sync);
    sync();
  });
}

/**
 * チームスタッツの入力項目。
 *
 * kind が payload のキーになる。並び順はそのまま入力欄の並びになるので、
 * eFootball のリザルト画面を上から書き写せる順にしてある。
 */
const TEAM_STAT_FIELDS = [
  { kind: 'possession',     label: '支配率(%)', step: '0.1' },
  { kind: 'shots',          label: 'シュート' },
  { kind: 'shots_on_target',label: '枠内' },
  { kind: 'passes',         label: 'パス' },
  { kind: 'passes_success', label: 'パス成功' },
  { kind: 'crosses',        label: 'クロス' },
];

/**
 * チームスタッツの入力欄を組み立てる。
 */
function renderShotInputs() {
  const t = currentMatchTeams();
  const box = document.getElementById('mt-shots');

  const prev = {};
  box.querySelectorAll('.shot-input').forEach((i) => { prev[i.dataset.key] = i.value; });

  const side = (teamId, teamName) => {
    const inputs = TEAM_STAT_FIELDS.map((f) => {
      const key = teamId + '_' + f.kind;
      // スマホで数字キーボードを出す。支配率だけ小数がある
      return `
      <label>${esc(f.label)}
        <input type="number" min="0" ${f.step ? 'step="' + f.step + '"' : ''}
               inputmode="${f.step ? 'decimal' : 'numeric'}"
               class="shot-input" data-key="${esc(key)}"
               data-team="${esc(teamId)}" data-kind="${esc(f.kind)}"
               value="${esc(prev[key] === undefined ? 0 : prev[key])}" />
      </label>`;
    }).join('');

    return '<div class="shot-side"><span class="goal-team">' + esc(teamName) + '</span>' + inputs + '</div>';
  };

  box.innerHTML =
    side(t.home, t.homeName) + side(t.away, t.awayName) +
    '<p class="muted note-sm" id="mt-poss-note"></p>';

  // 支配率は両チームで100%。片方を入れたら、もう片方に残りを自動で入れる。
  // 後から触ったほうの値で相手を書き直すので、どちらから入れてもよい。
  // 小数（57.5 など）も入れられるので、残りも小数第1位まで出す
  const poss = [...box.querySelectorAll('.shot-input[data-kind="possession"]')];
  poss.forEach((i) => {
    i.oninput = () => {
      const other = poss.find((x) => x !== i);
      const v = Number(i.value);
      if (other && String(i.value).trim() !== '' && isFinite(v)) {
        const rest = Math.round((100 - Math.min(100, Math.max(0, v))) * 10) / 10;
        other.value = String(rest);
      }
      checkPossession();
    };
  });

  checkPossession();
}

/** 支配率の合計が100から離れていたら注意書きを出す */
function checkPossession() {
  const note = document.getElementById('mt-poss-note');
  if (!note) return;

  const vals = [...document.querySelectorAll('.shot-input[data-kind="possession"]')]
    .map((i) => Number(i.value) || 0);
  const sum = vals.reduce((a, b) => a + b, 0);

  if (sum === 0 || Math.abs(sum - 100) <= 1) {
    note.textContent = '';
    return;
  }
  note.textContent = '支配率の合計が ' + Math.round(sum * 10) / 10 + '% です。入力はこのまま保存できます。';
}

/**
 * GK の入力行を1つ追加する。
 *
 * @param {string} [teamId] 初期選択するチーム
 * @param {string} [playerId]
 * @param {number} [saves]
 */
function addGkRow(teamId, playerId, saves) {
  const t = currentMatchTeams();
  const box = document.getElementById('mt-gks');
  const id = 'gk' + ++gkRowSeq;

  const row = document.createElement('div');
  row.className = 'gk-row';
  row.dataset.id = id;
  row.innerHTML = `
    <label>チーム
      <select class="gk-team">
        <option value="${esc(t.home)}">${esc(t.homeName)}</option>
        <option value="${esc(t.away)}">${esc(t.awayName)}</option>
      </select>
    </label>
    <label>区分<select class="gk-pos">${positionGroupOptions('GK')}</select></label>
    <label>起用GK<select class="gk-player"></select></label>
    <label>セーブ<input type="number" min="0" class="gk-saves" value="${esc(saves || 0)}" /></label>
    <button type="button" class="btn btn-secondary btn-sm gk-remove">削除</button>`;

  box.appendChild(row);

  const teamSel = row.querySelector('.gk-team');
  if (teamId) teamSel.value = teamId;

  // 区分は GK で始める。特例で GK 登録でない選手が守った場合に備えて
  // 区分を変えれば他のポジションからも選べる（サーバー側も GK 必須にしていない）
  // 出場選手を選んでいれば、その中から選ぶ
  const fillPlayers = () => {
    bindPositionFilter(row.querySelector('.gk-pos'), row.querySelector('.gk-player'),
      matchPlayersOf(teamSel.value), false, playerId);
  };

  teamSel.onchange = fillPlayers;
  row.querySelector('.gk-remove').onclick = () => row.remove();
  fillPlayers();
}

/**
 * フォームの内容を submitMatchResult / correctMatch の payload に変換する。
 *
 * @returns {Object}
 */
function collectMatchPayload() {
  const t = currentMatchTeams();
  const stage = document.getElementById('mt-stage').value;

  const goals = [...document.querySelectorAll('.goal-row')].map((r) => ({
    team_id: r.dataset.team,
    scorer_id: r.querySelector('.goal-scorer').value,
    assist_id: r.querySelector('.goal-assist').value,
    minute: r.querySelector('.goal-minute').value.trim(),
    added_time: r.querySelector('.goal-added').value.trim(),
  }));

  // 出場選手。先発は選手一覧の順（GK から）、途中出場は交代した順（サーバーはこの順で交代をたどる）
  const lineups = [];
  [t.home, t.away].forEach((tid) => {
    if (!tid) return;
    const st = lineupStateOf(tid);
    teamPlayersOf(tid).forEach((p) => {
      if (st.starters[p.player_id]) lineups.push({ team_id: tid, player_id: p.player_id, role: LINEUP_STARTER });
    });
    st.subs.forEach((s) => {
      if (s.in) lineups.push({ team_id: tid, player_id: s.in, role: LINEUP_SUB, replaced_id: s.out });
    });
  });

  const shots = {};
  document.querySelectorAll('.shot-input').forEach((i) => {
    const tid = i.dataset.team;
    if (!shots[tid]) {
      shots[tid] = { team_id: tid };
      TEAM_STAT_FIELDS.forEach((f) => { shots[tid][f.kind] = 0; });
    }
    shots[tid][i.dataset.kind] = Number(i.value) || 0;
  });

  const gkStats = [...document.querySelectorAll('.gk-row')]
    .map((r) => ({
      team_id: r.querySelector('.gk-team').value,
      gk_player_id: r.querySelector('.gk-player').value,
      saves: Number(r.querySelector('.gk-saves').value) || 0,
    }))
    .filter((g) => g.gk_player_id);

  const forfeit = currentForfeit();
  if (forfeit) {
    const p = {
      season_id: document.getElementById('mt-season').value,
      stage,
      round: document.getElementById('mt-round').value.trim(),
      home_team: t.home,
      away_team: t.away,
      home_score: forfeit === 'home_win' ? forfeitScore() : 0,
      away_score: forfeit === 'away_win' ? forfeitScore() : 0,
      forfeit,
      goals: [],
      lineups: [],
      team_stats: [],
      gk_stats: [],
    };
    if (stage === 'tournament') {
      p.tie_id = document.getElementById('mt-tie').value.trim();
      p.leg = document.getElementById('mt-leg').value;
    }
    return p;
  }

  const payload = {
    season_id: document.getElementById('mt-season').value,
    stage,
    round: document.getElementById('mt-round').value.trim(),
    home_team: t.home,
    away_team: t.away,
    home_score: Number(document.getElementById('mt-home-score').value) || 0,
    away_score: Number(document.getElementById('mt-away-score').value) || 0,
    goals,
    lineups,
    team_stats: Object.keys(shots).map((k) => shots[k]),
    gk_stats: gkStats,
  };

  if (stage === 'tournament' || stage === 'supercup') {
    payload.tie_id = document.getElementById('mt-tie').value.trim();
    payload.leg = document.getElementById('mt-leg').value;
    payload.home_pk = document.getElementById('mt-home-pk').value;
    payload.away_pk = document.getElementById('mt-away-pk').value;
  }

  return payload;
}

/**
 * 第4画面。申請する内容をそのまま並べて見せる。
 *
 * 入力欄のままだと、4画面ぶんを見返すのに行き来が要る。
 * 送る直前に一枚で見えると、チーム違い・スコア違いに気づける。
 */
function renderMatchReview() {
  const box = document.getElementById('mt-review');
  if (!box) return;

  const p = collectMatchPayload();
  const t = currentMatchTeams();

  if (p.forfeit) {
    const label = p.forfeit === 'home_win' ? t.homeName + ' の不戦勝'
      : p.forfeit === 'away_win' ? t.awayName + ' の不戦勝' : '両者不戦敗（両チームとも負け・勝点0）';
    box.innerHTML = `
      <div class="match-card">
        <div class="match-card-round">${esc(p.round)}</div>
        <div class="match-card-teams">
          <span class="match-card-side">${esc(t.homeName)}<em>ホーム</em></span>
          <span class="match-card-score">${esc(p.home_score)} — ${esc(p.away_score)}</span>
          <span class="match-card-side">${esc(t.awayName)}<em>アウェイ</em></span>
        </div>
        <p><span class="badge badge-forfeit">不戦</span> ${esc(label)}</p>
      </div>
      <p class="muted">出場選手・得点者・チームスタッツ・GK は記録しません。登録すると承認済みになり、
        チームスタッツと個人成績には入りません。</p>`;
    return;
  }

  const nameOf = (teamId, playerId) => {
    if (!playerId) return '';
    if (playerId === (matchOptions && matchOptions.own_goal_id)) return 'オウンゴール';
    const players = teamId === t.home ? matchOptions.home_players : matchOptions.away_players;
    const hit = (players || []).find((x) => x.player_id === playerId);
    return hit ? hit.name : playerId;
  };

  const goalRows = p.goals.map((g) => {
    const team = g.team_id === t.home ? t.homeName : t.awayName;
    const assist = nameOf(g.team_id, g.assist_id);
    const minute = goalMinuteLabel(g.minute, g.added_time);
    return `<tr>
      <td class="num">${minute ? esc(minute) : '<span class="muted">—</span>'}</td>
      <td>${esc(team)}</td>
      <td>${esc(nameOf(g.team_id, g.scorer_id) || '未選択')}</td>
      <td>${assist ? esc(assist) : '<span class="muted">—</span>'}</td>
    </tr>`;
  }).join('');

  const statRow = (f) => {
    const cell = (teamId) => {
      const s = p.team_stats.find((x) => x.team_id === teamId);
      return s ? s[f.kind] : 0;
    };
    return `<tr><td>${esc(f.label)}</td><td class="num">${esc(cell(t.home))}</td>
            <td class="num">${esc(cell(t.away))}</td></tr>`;
  };

  const gkRows = p.gk_stats.map((g) => {
    const team = g.team_id === t.home ? t.homeName : t.awayName;
    return `<tr><td>${esc(team)}</td><td>${esc(nameOf(g.team_id, g.gk_player_id))}</td>
            <td class="num">${esc(g.saves)}</td></tr>`;
  }).join('');

  const pk = (p.home_pk !== undefined && p.home_pk !== '' && p.away_pk !== '')
    ? `<p class="muted">PK ${esc(p.home_pk)} — ${esc(p.away_pk)}</p>` : '';

  box.innerHTML = `
    <div class="match-card">
      <div class="match-card-round">${esc(p.round)}</div>
      <div class="match-card-teams">
        <span class="match-card-side">${esc(t.homeName)}<em>ホーム</em></span>
        <span class="match-card-score">${esc(p.home_score)} — ${esc(p.away_score)}</span>
        <span class="match-card-side">${esc(t.awayName)}<em>アウェイ</em></span>
      </div>
      ${pk}
    </div>

    <h4 class="sub-head">出場選手</h4>
    ${p.lineups.length === 0 ? '<p class="muted">入力なし</p>' : `
    <div class="detail-grid lineup-review">
      <div><h4>${esc(t.homeName)}</h4>${lineupNamesHtml(lineupOfTeam(t.home))}</div>
      <div><h4>${esc(t.awayName)}</h4>${lineupNamesHtml(lineupOfTeam(t.away))}</div>
    </div>`}

    <h4 class="sub-head">得点者</h4>
    ${p.goals.length === 0 ? '<p class="muted">スコアレスドローです。</p>' : `
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th class="num">時間</th><th>チーム</th><th>得点者</th><th>アシスト</th></tr></thead>
      <tbody>${goalRows}</tbody>
    </table></div>`}

    <h4 class="sub-head">起用 GK</h4>
    ${p.gk_stats.length === 0 ? '<p class="muted">入力なし</p>' : `
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th>チーム</th><th>GK</th><th>セーブ</th></tr></thead>
      <tbody>${gkRows}</tbody>
    </table></div>`}

    <h4 class="sub-head">チームスタッツ</h4>
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th>項目</th><th>${esc(t.homeName)}</th><th>${esc(t.awayName)}</th></tr></thead>
      <tbody>${TEAM_STAT_FIELDS.map(statRow).join('')}</tbody>
    </table></div>`;
}

/**
 * 試合を申請、または訂正モードなら訂正する。
 */
async function onSubmitMatch() {
  const btn = document.getElementById('mt-submit');
  const payload = collectMatchPayload();

  // 得点者の未選択はサーバーに投げる前に気づけるようにする
  const missing = payload.goals.some((g) => !g.scorer_id);
  if (missing) {
    setResult('mt-result', false, '得点者が選ばれていない行があります。');
    goMatchStep(MATCH_STEP_GOALS);
    return;
  }

  btn.disabled = true;
  setResult('mt-result', true, '送信中...');

  let res;
  if (correctingMatchId) {
    payload.match_id = correctingMatchId;
    res = await callApi('correctMatch', payload);
  } else {
    res = await callApi('submitMatchResult', payload);
  }

  btn.disabled = false;

  if (res.ok) {
    setResult(
      'mt-result',
      true,
      correctingMatchId ? '訂正しました。'
        : (payload.forfeit ? '不戦として登録しました（承認済み）。' : '申請しました。主催者の承認をお待ちください。')
    );
    if (correctingMatchId) exitCorrectionMode();
    else resetMatchForm();

    // 報告した節を選択肢から消すため、対戦表を取り直す
    await loadFixtures();
    await loadMatchList();
  } else {
    setResult('mt-result', false, (correctingMatchId ? '訂正' : '申請') + 'できません: ' + res.error);
  }
}

/**
 * 申請が通ったあと、次の試合を入れられる状態に戻す。
 *
 * スコアと得点者を残したまま第1画面に戻ると、次の試合の入力に
 * 前の試合の得点者が紛れ込む。節とチームも選び直してもらう。
 */
function resetMatchForm() {
  document.getElementById('mt-forfeit').value = '';
  applyForfeitToForm();
  document.getElementById('mt-home-score').value = 0;
  document.getElementById('mt-away-score').value = 0;
  document.getElementById('mt-home-pk').value = '';
  document.getElementById('mt-away-pk').value = '';
  document.getElementById('mt-goals').innerHTML = '';
  document.getElementById('mt-gks').innerHTML = '';
  document.querySelectorAll('.shot-input').forEach((i) => { i.value = 0; });
  matchLineupState = {};
  correctingLegacy = { lineup: false, minute: false };

  const sel = document.getElementById('mt-round-select');
  if (sel) sel.value = '';

  renderLineupInputs();
  renderSubInputs();
  ensureGkRows();
  renderGoalRows();
  goMatchStep(1);
}

/**
 * 訂正モードを抜けてフォームを申請用に戻す。
 */
function exitCorrectionMode() {
  correctingMatchId = null;
  document.getElementById('mt-form-title').textContent = '試合結果の申請';
  document.getElementById('mt-submit').textContent = '申請する';
  document.getElementById('mt-cancel').style.display = 'none';
  setResult('mt-result', true, '');
  resetMatchForm();
}

/**
 * 既存の試合をフォームに読み込んで訂正モードに入る。
 *
 * @param {string} matchId
 */
async function startCorrection(matchId) {
  setResult('mt-result', true, '読み込み中...');

  const res = await callApi('getMatchDetail', { match_id: matchId });
  if (!res.ok) {
    setResult('mt-result', false, '取得に失敗しました: ' + res.error);
    return;
  }

  const { match, goals, team_stats, gk_stats } = res.data;
  const lineups = res.data.lineups || [];

  document.getElementById('mt-stage').value = match.stage;
  onMatchStageChange();
  document.getElementById('mt-round').value = match.round;
  document.getElementById('mt-tie').value = match.tie_id;
  document.getElementById('mt-leg').value = match.leg || '-';
  document.getElementById('mt-home').value = match.home_team;
  document.getElementById('mt-away').value = match.away_team;
  document.getElementById('mt-home-score').value = match.home_score;
  document.getElementById('mt-away-score').value = match.away_score;
  document.getElementById('mt-home-pk').value = match.home_pk === null ? '' : match.home_pk;
  document.getElementById('mt-away-pk').value = match.away_pk === null ? '' : match.away_pk;
  document.getElementById('mt-forfeit').value = match.forfeit || '';

  matchLineupState = {};
  await loadMatchOptions();
  applyForfeitToForm();

  // 出場選手を反映。得点者・GK の候補はこの中に絞られるので、得点者より先に入れる。
  // 途中出場はシートの並び（交代した順）のまま交代の行にする
  lineups.forEach((l) => {
    const st = lineupStateOf(l.team_id);
    if (l.role === LINEUP_SUB) st.subs.push({ out: l.replaced_id || '', in: l.player_id });
    else st.starters[l.player_id] = true;
  });
  correctingLegacy = {
    lineup: !match.forfeit && lineups.length === 0,
    minute: goals.some((g) => g.minute === null),
  };
  renderLineupInputs();
  renderSubInputs();
  // 前の入力が枠に残らないよう、得点者の枠は空から作り直す
  document.getElementById('mt-goals').innerHTML = '';
  renderGoalRows();

  // 訂正では節を直せるようにしておく。
  // 対戦表のプルダウンに合う節とは限らない（訂正の理由がそこにある場合もある）
  const roundSel = document.getElementById('mt-round-select');
  if (roundSel && [...roundSel.options].some((o) => o.value === '__free__')) {
    roundSel.value = '__free__';
  }
  document.getElementById('mt-round-wrap').style.display = '';
  document.getElementById('mt-round').value = match.round;

  // 得点者を反映
  const rows = [...document.querySelectorAll('.goal-row')];
  const byTeam = {};
  goals.forEach((g) => {
    if (!byTeam[g.team_id]) byTeam[g.team_id] = [];
    byTeam[g.team_id].push(g);
  });
  const used = {};
  rows.forEach((r) => {
    const tid = r.dataset.team;
    used[tid] = (used[tid] || 0);
    const g = (byTeam[tid] || [])[used[tid]++];
    if (!g) return;

    // 区分は「すべて」のままなので全員が候補に並んでいる。
    // change を飛ばして、絞り込み側にも選択を覚えさせる
    const scorer = r.querySelector('.goal-scorer');
    const assist = r.querySelector('.goal-assist');

    scorer.value = g.scorer_id;
    scorer.dispatchEvent(new Event('change'));
    r.querySelector('.goal-minute').value = g.minute === null ? '' : g.minute;
    r.querySelector('.goal-added').value = g.added_time ? g.added_time : '';

    if (g.assist_id) {
      assist.value = g.assist_id;
      assist.dispatchEvent(new Event('change'));
    }
  });

  // チームスタッツを反映
  team_stats.forEach((s) => {
    TEAM_STAT_FIELDS.forEach((f) => {
      const el = document.querySelector('.shot-input[data-key="' + s.team_id + '_' + f.kind + '"]');
      if (el) el.value = s[f.kind] === undefined ? 0 : s[f.kind];
    });
  });
  checkPossession();

  // GK を反映
  document.getElementById('mt-gks').innerHTML = '';
  gk_stats.forEach((g) => addGkRow(g.team_id, g.gk_player_id, g.saves));
  if (gk_stats.length === 0) addGkRow();

  correctingMatchId = matchId;
  document.getElementById('mt-form-title').textContent = '試合結果の訂正';
  document.getElementById('mt-submit').textContent = 'この内容で訂正する';
  document.getElementById('mt-cancel').style.display = 'inline-block';
  setResult('mt-result', true, '訂正モードです。第1画面から順に見直して、最後に「訂正する」を押してください。' +
    (correctingLegacy.lineup || correctingLegacy.minute
      ? '出場選手・得点時間の入力を始める前の試合なので、入れずに訂正することもできます。' : ''));

  renderMatchCard();
  goMatchStep(1);

  document.getElementById('mt-form-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/**
 * 試合一覧を描画する。
 */
async function loadMatchList() {
  const seasonId = document.getElementById('mt-season').value;
  const status = document.getElementById('mt-filter').value;
  const box = document.getElementById('mt-list');
  if (!seasonId) return;

  setLoading('mt-list');

  const res = await callApi('listMatches', { season_id: seasonId, status });
  if (!res.ok) {
    setError('mt-list', '試合一覧の取得に失敗しました: ' + res.error);
    return;
  }
  if (res.data.length === 0) {
    box.innerHTML = '<p class="muted">該当する試合はありません。</p>';
    return;
  }

  const badge = { 申請中: 'tag-pending', 承認: 'tag-ok', 差戻: 'tag-ng' };
  const isOrganizer = currentUser.role === 'organizer';

  const rows = res.data
    .map((m) => {
      const pk =
        m.home_pk !== null && m.away_pk !== null
          ? ' <span class="muted">(PK ' + m.home_pk + '-' + m.away_pk + ')</span>'
          : '';

      let actions =
        '<button class="btn btn-sm btn-secondary mt-detail" data-id="' + esc(m.match_id) + '">明細</button> ';
      if (isOrganizer) {
        if (m.can_approve) {
          actions +=
            '<button class="btn btn-sm btn-primary mt-approve" data-id="' + esc(m.match_id) + '">承認</button> ' +
            '<button class="btn btn-sm btn-secondary mt-reject" data-id="' + esc(m.match_id) + '">差戻</button> ';
        } else if (m.status === '承認') {
          actions +=
            '<button class="btn btn-sm btn-secondary mt-reject" data-id="' + esc(m.match_id) + '">差戻</button> ';
        }
        actions +=
          '<button class="btn btn-sm btn-secondary mt-correct" data-id="' + esc(m.match_id) + '">訂正</button>';
      }

      return `
      <tr>
        <td class="muted">${esc(_stageLabel(m.stage))} ${esc(m.round)}</td>
        <td>${esc(m.home_name)} ${forfeitScoreHtml(m.forfeit, m.home_score + ' - ' + m.away_score)} ${esc(m.away_name)}${pk}</td>
        <td><span class="${badge[m.status] || 'tag-none'}">${esc(m.status)}</span></td>
        <td>${actions}</td>
      </tr>
      <tr class="detail-row" id="det-${esc(m.match_id)}" style="display:none;">
        <td colspan="4" class="detail-cell"></td>
      </tr>`;
    })
    .join('');

  box.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>節</th><th>対戦</th><th>状態</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p id="mt-list-result" class="form-msg"></p>`;

  box.querySelectorAll('.mt-detail').forEach((b) => {
    b.onclick = () => toggleMatchDetail(b.dataset.id);
  });
  box.querySelectorAll('.mt-approve').forEach((b) => {
    b.onclick = () => onMatchAction('approveMatch', b.dataset.id, '承認');
  });
  box.querySelectorAll('.mt-reject').forEach((b) => {
    b.onclick = () => onMatchAction('rejectMatch', b.dataset.id, '差戻');
  });
  box.querySelectorAll('.mt-correct').forEach((b) => {
    b.onclick = () => startCorrection(b.dataset.id);
  });
}

/**
 * 試合明細の開閉。
 *
 * @param {string} matchId
 */
async function toggleMatchDetail(matchId) {
  const row = document.getElementById('det-' + matchId);
  if (!row) return;

  if (row.style.display !== 'none') {
    row.style.display = 'none';
    return;
  }

  const cell = row.querySelector('.detail-cell');
  cell.innerHTML = '<p class="muted">読み込み中...</p>';
  row.style.display = 'table-row';

  const res = await callApi('getMatchDetail', { match_id: matchId });
  if (!res.ok) {
    cell.innerHTML = '<p class="msg-error">' + esc(res.error) + '</p>';
    return;
  }

  const { match, goals, team_stats, gk_stats } = res.data;
  const lineups = res.data.lineups || [];

  const goalList = goals.length
    ? goals
        .map((g) =>
          '<li>' + (g.minute_label ? '<span class="goal-min">' + esc(g.minute_label) + '</span> ' : '') +
          esc(g.team_name) + ' — ' + esc(g.scorer_name) +
          (g.assist_name ? '<span class="muted">（A: ' + esc(g.assist_name) + '）</span>' : '') +
          '</li>')
        .join('')
    : '<li class="muted">得点なし</li>';

  const shotList = team_stats
    .map((s) => '<li>' + esc(s.team_name) + ' — 支配率 ' + (s.possession || 0) + '% ／ ' +
      'シュート ' + s.shots + '（枠内 ' + s.shots_on_target + '） ／ ' +
      'パス ' + s.passes + '（成功 ' + s.passes_success + '） ／ ' +
      'クロス ' + s.crosses + '</li>')
    .join('') || '<li class="muted">未入力</li>';

  const gkList = gk_stats
    .map((g) => '<li>' + esc(g.team_name) + ' — ' + esc(g.gk_name) + ' ' + g.saves + ' セーブ</li>')
    .join('') || '<li class="muted">未入力</li>';

  // 出場選手はホーム → アウェイの順。入力を始める前の試合には無い
  const lineupTeams = [match.home_team, match.away_team]
    .filter((tid) => lineups.some((l) => l.team_id === tid));
  const lineupHtml = lineupTeams.length === 0 ? '' : `
    <div class="detail-grid">
      ${lineupTeams.map((tid) => {
        const list = lineups.filter((l) => l.team_id === tid);
        return '<div><h4>出場選手（' + esc(list[0].team_name) + '）</h4>' + lineupNamesHtml(list) + '</div>';
      }).join('')}
    </div>`;

  cell.innerHTML = `
    <div class="detail-grid">
      <div><h4>得点</h4><ul>${goalList}</ul></div>
      <div><h4>シュート</h4><ul>${shotList}</ul></div>
      <div><h4>GK</h4><ul>${gkList}</ul></div>
    </div>${lineupHtml}`;
}

/**
 * 試合の承認／差戻を実行する。
 *
 * @param {string} action
 * @param {string} matchId
 * @param {string} label
 */
async function onMatchAction(action, matchId, label) {
  if (action === 'rejectMatch' && !confirm('この試合を差し戻します。よろしいですか？')) return;

  setResult('mt-list-result', true, label + '中...');

  const res = await callApi(action, { match_id: matchId });

  if (res.ok) {
    await loadMatchList();
    setResult('mt-list-result', true, label + 'しました。');
  } else {
    setResult('mt-list-result', false, label + 'できません: ' + res.error);
  }
}

// ---------------------------------------------------------------------------
// 画面7: 順位・記録（Phase 6）
// ---------------------------------------------------------------------------

/**
 * 集計画面を初期化する。
 */
async function renderStats() {
  const seasons = await loadActiveSeasons();
  fillSelect('st-season', seasons, 'season_id', 'name');

  const seasonSel = document.getElementById('st-season');
  if (!seasonSel.dataset.bound) {
    seasonSel.onchange = loadStatsView;
    document.getElementById('st-view').onchange = loadStatsView;
    document.getElementById('st-division').onchange = loadStatsView;
    seasonSel.dataset.bound = '1';
  }

  await loadStatsView();
}

/**
 * 選択中の表示種別に応じて描画する。
 */
async function loadStatsView() {
  const seasonId = document.getElementById('st-season').value;
  const view = document.getElementById('st-view').value;
  const box = document.getElementById('st-body');

  if (!seasonId) {
    box.innerHTML = '<p class="muted">シーズンを選択してください。</p>';
    return;
  }

  setLoading('st-body');

  // 絞り込み欄は表示種別によって選択肢が変わる。
  // 順位表はディビジョン（GM1/GM2）、個人ランキングは大会単位。
  const divWrap = document.getElementById('st-division-wrap');
  const divSel = document.getElementById('st-division');
  const showFilter = view === 'standings' || view === 'rankings' || view === 'teamstats';
  divWrap.style.display = showFilter ? '' : 'none';

  if (showFilter) {
    const opts =
      view === 'standings'
        ? [['GM1', 'GM1リーグ'], ['GM2', 'GM2リーグ']]
        : [['', '全大会'], ['GM1リーグ', 'GM1リーグ'], ['GM2リーグ', 'GM2リーグ'],
           ['GMリーグ杯', 'GMリーグ杯'], ['GMスーパーカップ', 'GMスーパーカップ']];

    const signature = view + ':' + opts.length;
    if (divSel.dataset.signature !== signature) {
      const keep = divSel.value;
      divSel.innerHTML = opts
        .map((o) => '<option value="' + esc(o[0]) + '">' + esc(o[1]) + '</option>')
        .join('');
      divSel.dataset.signature = signature;
      // 種別を切り替えても同じ値があれば維持する
      if (opts.some((o) => o[0] === keep)) divSel.value = keep;
    }
  }

  const filter = divSel.value;

  if (view === 'standings') return renderStandings(seasonId, filter);
  if (view === 'teamstats') return renderTeamStats(seasonId, filter);
  if (view === 'tournament') return renderTournament(seasonId, 'tournament');
  if (view === 'supercup') return renderTournament(seasonId, 'supercup');
  return renderRankings(seasonId, filter);
}

/**
 * チームスタッツを描画する。
 *
 * 合計と平均を切り替えて見る。消化試合数が違うチームが混ざるので、
 * 途中経過を比べたいときは平均のほうが読める。
 *
 * @param {string} seasonId
 * @param {string} competition
 */
async function renderTeamStats(seasonId, competition) {
  const res = await callApi('getTeamStats', { season_id: seasonId, competition: competition || '' });
  if (!res.ok) {
    setError('st-body', 'チームスタッツの取得に失敗しました: ' + res.error);
    return;
  }

  teamStatsData = res.data;
  const box = document.getElementById('st-body');

  if (res.data.match_count === 0) {
    box.innerHTML = '<h3 class="sub-head">チームスタッツ</h3>' +
      '<p class="muted">承認済みの試合がまだありません。</p>';
    return;
  }

  box.innerHTML = `
    <h3 class="sub-head">チームスタッツ</h3>
    <div class="seg-tabs" id="ts-section">
      <button class="seg-btn" data-section="stats">スタッツ</button>
      <button class="seg-btn" data-section="time">得点・失点時間</button>
    </div>
    <div id="ts-time-pane"></div>
    <div id="ts-stats-pane">
    <div class="seg-tabs" id="ts-mode">
      <button class="seg-btn is-active" data-mode="total">合計</button>
      <button class="seg-btn" data-mode="avg">1試合あたり</button>
    </div>
    <div class="filter-row">
      <label>
        並べ替え
        <select id="ts-sort">${TEAM_STAT_COLUMNS.map((c, i) =>
          '<option value="' + i + '">' + esc(c.label) + '</option>').join('')}</select>
      </label>
      <label>
        順番
        <select id="ts-dir">
          <option value="desc">多い順（降順）</option>
          <option value="asc">少ない順（昇順）</option>
        </select>
      </label>
    </div>
    <div class="form-actions">
      <button type="button" id="ts-share" class="btn btn-secondary btn-sm">画像を保存（X投稿用）</button>
    </div>
    <div id="ts-table"></div>
    </div>`;

  document.querySelectorAll('#ts-section .seg-btn').forEach((b) => {
    b.onclick = () => showTeamStatsSection(b.dataset.section);
  });

  document.getElementById('ts-sort').value = String(teamStatsSort.col);
  document.getElementById('ts-dir').value = teamStatsSort.dir;

  document.querySelectorAll('#ts-mode .seg-btn').forEach((b) => {
    b.onclick = () => showTeamStats(b.dataset.mode);
  });
  document.getElementById('ts-sort').onchange = (e) => {
    teamStatsSort.col = Number(e.target.value);
    showTeamStats(teamStatsMode);
  };
  document.getElementById('ts-dir').onchange = (e) => {
    teamStatsSort.dir = e.target.value;
    showTeamStats(teamStatsMode);
  };
  document.getElementById('ts-share').onclick = onShareTeamStats;
  showTeamStats(teamStatsMode);
  showTeamStatsSection(teamStatsSection);
}

/** チームスタッツの表示：スタッツ（stats）か得点・失点時間（time）か */
let teamStatsSection = 'stats';

/**
 * チームスタッツの「スタッツ」と「得点・失点時間」を切り替える。
 *
 * @param {string} section 'stats' | 'time'
 */
function showTeamStatsSection(section) {
  teamStatsSection = section === 'time' ? 'time' : 'stats';
  document.querySelectorAll('#ts-section .seg-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.section === teamStatsSection);
  });
  document.getElementById('ts-stats-pane').style.display = teamStatsSection === 'stats' ? '' : 'none';
  document.getElementById('ts-time-pane').style.display = teamStatsSection === 'time' ? '' : 'none';
  if (teamStatsSection === 'time') renderGoalTimePane();
}

/**
 * 得点・失点時間の表示条件。
 *   half: all（全時間）/ h1（前半のみ）/ h2（後半のみ）
 *   kind: for（得点）/ against（失点）
 *   sort: 並べ替えに使う列の key（空なら区分の合計の列）
 */
const goalTimeView = { half: 'all', kind: 'for', sort: '', dir: 'desc' };

/**
 * 得点・失点時間の列。表示の区分（全時間・前半のみ・後半のみ）で変わる。
 *
 * 区分の値はサーバー（getTeamStats の time_buckets）から受け取る。
 * 延長と時間不明は、該当する得点があるときだけ全時間の表に出す。
 *
 * @param {Object} d getTeamStats の data
 * @returns {Object[]} { key, label, head（表の見出し。無ければ label）, value(r) }
 */
function goalTimeColumns(d) {
  const half = goalTimeView.half;
  const field = goalTimeView.kind === 'against' ? 'time_against' : 'time_for';
  const cell = (key) => (r) => ((r[field] || {})[key] || 0);

  const cols = [{ key: 'matches', label: '試合', value: (r) => r.matches }];
  (d.time_buckets || [])
    .filter((b) => half === 'all' || b.half === (half === 'h1' ? 1 : 2))
    .forEach((b) => cols.push({ key: b.key, label: b.label, head: b.short, value: cell(b.key) }));

  if (half !== 'h2') cols.push({ key: 'h1', label: '前半計', value: cell('h1') });
  if (half !== 'h1') cols.push({ key: 'h2', label: '後半計', value: cell('h2') });
  if (half === 'all') {
    if (d.time_extra_count > 0) cols.push({ key: 'extra', label: '延長', value: cell('extra') });
    if (d.time_unknown_count > 0) cols.push({ key: 'unknown', label: '不明', value: cell('unknown') });
    cols.push({ key: 'total', label: '合計', value: cell('total') });
  }
  return cols;
}

/** 得点・失点時間の並べ替えに使う列。指定が無い・今の表に無いときは最後の列（合計） */
function goalTimeSortIndex(cols) {
  const i = cols.findIndex((c) => c.key === goalTimeView.sort);
  return i >= 0 ? i : cols.length - 1;
}

/**
 * 得点・失点時間の表と切り替えを描く。
 *
 * 区分は 0〜15分 / 15〜30分 / 30〜45分 / 前半AT / 後半開始〜60分 / 60〜75分 / 75〜90分 / 後半AT。
 * 得点と失点を1つの表に並べると列が16を超えてスマホで読めないので、切り替えにする。
 */
function renderGoalTimePane() {
  const d = teamStatsData;
  const pane = document.getElementById('ts-time-pane');
  if (!d || !pane) return;

  const seg = (id, items, current) =>
    '<div class="seg-tabs" id="' + id + '">' +
    items.map(([v, label]) => '<button class="seg-btn' + (v === current ? ' is-active' : '') +
      '" data-v="' + v + '">' + esc(label) + '</button>').join('') + '</div>';

  const cols = goalTimeColumns(d);
  const sortIdx = goalTimeSortIndex(cols);

  pane.innerHTML = `
    ${seg('tt-kind', [['for', '得点'], ['against', '失点']], goalTimeView.kind)}
    ${seg('tt-half', [['all', '全時間'], ['h1', '前半のみ'], ['h2', '後半のみ']], goalTimeView.half)}
    <div class="filter-row">
      <label>
        並べ替え
        <select id="tt-sort">${cols.map((c, i) =>
          '<option value="' + esc(c.key) + '"' + (i === sortIdx ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('')}</select>
      </label>
      <label>
        順番
        <select id="tt-dir">
          <option value="desc"${goalTimeView.dir === 'desc' ? ' selected' : ''}>多い順（降順）</option>
          <option value="asc"${goalTimeView.dir === 'asc' ? ' selected' : ''}>少ない順（昇順）</option>
        </select>
      </label>
    </div>
    <div class="form-actions">
      <button type="button" id="tt-share" class="btn btn-secondary btn-sm">画像を保存（X投稿用）</button>
    </div>
    <div class="table-wrap table-scroll">
      <table class="data-table">
        <thead>${goalTimeHead(cols, sortIdx)}</thead>
        <tbody>${sortedGoalTimeRows(cols, sortIdx).map((r) =>
          '<tr><td>' + esc(r.team_name) + '</td>' +
          cols.map((c, i) => '<td class="num' + (i === sortIdx ? ' is-sorted' : '') +
            (c.key === 'h1' || c.key === 'h2' || c.key === 'total' ? ' tt-sum' : '') + '">' +
            esc(c.value(r)) + '</td>').join('') + '</tr>').join('')}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      ${goalTimeView.kind === 'against' ? '失点は、その試合の相手チームの得点（オウンゴールを含む）です。' : 'オウンゴールは得点したチームに数えます。'}
      15分ちょうどの得点は「0〜15分」、16分からが「15〜30分」です。
      前半AT・後半AT は 45+1・90+2 のようにアディショナルタイムに入ってからの得点で、46分は「後半開始〜60分」に入ります。
      ${d.time_extra_count > 0 ? '延長は91分以降（延長戦）の得点です。' : ''}
      ${d.time_unknown_count > 0 ? '「不明」は得点時間が入力されていない得点（得点時間の入力を始める前の試合）です。前半のみ・後半のみには入りません。' : ''}
    </p>`;

  pane.querySelectorAll('#tt-kind .seg-btn').forEach((b) => {
    b.onclick = () => { goalTimeView.kind = b.dataset.v; renderGoalTimePane(); };
  });
  pane.querySelectorAll('#tt-half .seg-btn').forEach((b) => {
    b.onclick = () => { goalTimeView.half = b.dataset.v; renderGoalTimePane(); };
  });
  document.getElementById('tt-sort').onchange = (e) => { goalTimeView.sort = e.target.value; renderGoalTimePane(); };
  document.getElementById('tt-dir').onchange = (e) => { goalTimeView.dir = e.target.value; renderGoalTimePane(); };
  document.getElementById('tt-share').onclick = onShareGoalTime;
}

/**
 * 得点・失点時間の表の見出し。前半・後半のまとまりを上の段に出す。
 *
 * @param {Object[]} cols
 * @param {number} sortIdx
 * @returns {string} HTML（tr 2行）
 */
function goalTimeHead(cols, sortIdx) {
  const halfOf = (key) => {
    const b = ((teamStatsData && teamStatsData.time_buckets) || []).find((x) => x.key === key);
    return b ? b.half : 0;
  };
  // 区分の列だけを前半・後半でまとめる。試合・計の列は上の段を空ける
  const groups = [];
  cols.forEach((c) => {
    const h = halfOf(c.key);
    const label = h === 1 ? '前半' : h === 2 ? '後半' : '';
    const last = groups[groups.length - 1];
    if (last && last.label === label && label) last.span++;
    else groups.push({ label, span: 1 });
  });
  const top = '<tr><th></th>' + groups.map((g) =>
    '<th class="tt-group" colspan="' + g.span + '">' + esc(g.label) + '</th>').join('') + '</tr>';
  const arrow = goalTimeView.dir === 'asc' ? ' ▲' : ' ▼';
  // 区分の列は上の段に前半・後半が出るので、短い名前（0〜15・AT など）にする
  const bottom = '<tr><th>チーム</th>' + cols.map((c, i) =>
    '<th class="num' + (i === sortIdx ? ' is-sorted' : '') + '">' + esc(c.head || c.label) +
    (i === sortIdx ? arrow : '') + '</th>').join('') + '</tr>';
  return top + bottom;
}

/**
 * 今の並べ替えでチームを並べる。同じ値ならチーム名順。
 *
 * @param {Object[]} cols
 * @param {number} sortIdx
 * @returns {Object[]}
 */
function sortedGoalTimeRows(cols, sortIdx) {
  const col = cols[sortIdx];
  const sign = goalTimeView.dir === 'asc' ? 1 : -1;
  return (teamStatsData ? teamStatsData.teams : []).slice().sort((a, b) => {
    const va = Number(col.value(a)) || 0;
    const vb = Number(col.value(b)) || 0;
    if (va !== vb) return (va - vb) * sign;
    return String(a.team_name).localeCompare(String(b.team_name), 'ja');
  });
}

/** 得点・失点時間を X 投稿用の画像にする（今の表示・並べ替えのまま） */
function onShareGoalTime() {
  const d = teamStatsData;
  if (!d) return;
  const cols = goalTimeColumns(d);
  const sortIdx = goalTimeSortIndex(cols);
  const kind = goalTimeView.kind === 'against' ? '失点' : '得点';
  const half = { all: '全時間', h1: '前半のみ', h2: '後半のみ' }[goalTimeView.half];
  const seasonName = selectedText('st-season');
  const scope = selectedText('st-division') || '全大会';
  const order = cols[sortIdx].label + (goalTimeView.dir === 'asc' ? 'の少ない順' : 'の多い順');
  const title = kind + '時間（' + half + '）';
  showShareImage(
    drawTeamStatsImage(sortedGoalTimeRows(cols, sortIdx),
      cols.map((c) => ({ label: c.label, text: (r) => c.value(r) })),
      sortIdx, title, seasonName + ' ／ ' + scope + ' ／ ' + order),
    seasonName + '_' + kind + '時間_' + half + '_' + order
  );
}

/**
 * チームスタッツの列。value は並べ替えに使う数値、text は表示。
 *
 * 支配率とパス成功率・枠内率は割合なので、合計を出しても意味を持たない。
 * どちらのモードでも同じ値を出す。
 */
const TEAM_STAT_COLUMNS = [
  { label: '試合',     value: (r) => r.matches, text: (r) => r.matches },
  { label: '支配率',   value: (r) => r.possession, text: (r) => r.possession + '%' },
  { label: '得点',     value: (r, a) => (a ? r.goals_for_avg : r.goals_for) },
  { label: '失点',     value: (r, a) => (a ? r.goals_against_avg : r.goals_against) },
  { label: 'シュート', value: (r, a) => (a ? r.shots_avg : r.shots) },
  { label: '枠内',     value: (r, a) => (a ? r.shots_on_target_avg : r.shots_on_target) },
  { label: '枠内率',   value: (r) => r.shot_accuracy, text: (r) => r.shot_accuracy + '%' },
  { label: 'パス',     value: (r, a) => (a ? r.passes_avg : r.passes) },
  { label: 'パス成功', value: (r, a) => (a ? r.passes_success_avg : r.passes_success) },
  { label: '成功率',   value: (r) => r.pass_rate, text: (r) => r.pass_rate + '%' },
  { label: 'クロス',   value: (r, a) => (a ? r.crosses_avg : r.crosses) },
];

/** チームスタッツの並べ替え。既定はサーバーと同じ「支配率の多い順」 */
const teamStatsSort = { col: 1, dir: 'desc' };

/** 合計（total）か1試合あたり（avg）か */
let teamStatsMode = 'total';

/**
 * 今の並べ替えでチームを並べた配列を返す。同じ値ならチーム名順。
 *
 * @param {boolean} avg
 * @returns {Object[]}
 */
function sortedTeamStats(avg) {
  const col = TEAM_STAT_COLUMNS[teamStatsSort.col] || TEAM_STAT_COLUMNS[1];
  const sign = teamStatsSort.dir === 'asc' ? 1 : -1;
  return (teamStatsData ? teamStatsData.teams : []).slice().sort((a, b) => {
    const va = Number(col.value(a, avg)) || 0;
    const vb = Number(col.value(b, avg)) || 0;
    if (va !== vb) return (va - vb) * sign;
    return String(a.team_name).localeCompare(String(b.team_name), 'ja');
  });
}

/** チームスタッツを X 投稿用の画像にする（今の表示・並べ替えのまま） */
function onShareTeamStats() {
  const avg = teamStatsMode === 'avg';
  const seasonName = selectedText('st-season');
  const scope = selectedText('st-division') || '全大会';
  const col = TEAM_STAT_COLUMNS[teamStatsSort.col];
  const order = col.label + (teamStatsSort.dir === 'asc' ? 'の少ない順' : 'の多い順');
  const cols = TEAM_STAT_COLUMNS.map((c) => ({
    label: c.label,
    text: (r) => (c.text ? c.text(r) : c.value(r, avg)),
  }));
  const title = 'チームスタッツ（' + (avg ? '1試合あたり' : '合計') + '）';
  showShareImage(
    drawTeamStatsImage(sortedTeamStats(avg), cols, teamStatsSort.col, title, seasonName + ' ／ ' + scope + ' ／ ' + order),
    seasonName + '_チームスタッツ_' + (avg ? '1試合あたり' : '合計') + '_' + order
  );
}

/** 直近に取得したチームスタッツ。合計と平均の切り替えで再取得しないために持つ */
let teamStatsData = null;

/**
 * 合計か平均かを切り替えて表を描く。
 *
 * @param {string} mode - 'total' | 'avg'
 */
function showTeamStats(mode) {
  const d = teamStatsData;
  if (!d) return;

  document.querySelectorAll('#ts-mode .seg-btn').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.mode === mode);
  });

  teamStatsMode = mode;
  const avg = mode === 'avg';
  const sortCol = teamStatsSort.col;

  // 並べ替えの基準にした列は見出しと値を目立たせる
  const head = '<tr><th>チーム</th>' +
    TEAM_STAT_COLUMNS.map((c, i) => '<th class="num' + (i === sortCol ? ' is-sorted' : '') + '">' +
      esc(c.label) + (i === sortCol ? (teamStatsSort.dir === 'asc' ? ' ▲' : ' ▼') : '') + '</th>').join('') + '</tr>';

  const rows = sortedTeamStats(avg).map((r) =>
    '<tr><td>' + esc(r.team_name) + '</td>' +
    TEAM_STAT_COLUMNS.map((c, i) => '<td class="num' + (i === sortCol ? ' is-sorted' : '') + '">' +
      esc(c.text ? c.text(r) : c.value(r, avg)) + '</td>').join('') +
    '</tr>').join('');

  document.getElementById('ts-table').innerHTML = `
    <div class="table-wrap table-scroll">
      <table class="data-table">
        <thead>${head}</thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      支配率・枠内率・成功率は割合なので、どちらの表示でも1試合あたりの値です。
    </p>`;
}

/**
 * リーグ順位表を描画する。
 *
 * @param {string} seasonId
 */
async function renderStandings(seasonId, division) {
  const res = await callApi('getStandings', { season_id: seasonId, division: division || '' });
  if (!res.ok) {
    setError('st-body', '順位表の取得に失敗しました: ' + res.error);
    return;
  }

  const d = res.data;
  const box = document.getElementById('st-body');

  const leagueName = d.two_division
    ? (division === 'GM2' ? 'GM2リーグ' : 'GM1リーグ')
    : 'GM1リーグ（一部制）';

  if (d.match_count === 0) {
    box.innerHTML =
      '<h3 class="sub-head">' + esc(leagueName) + ' 順位表</h3>' +
      '<p class="muted">承認済みのリーグ戦がまだありません。' +
      (d.two_division ? '' : '<br>このシーズンは一部制のため、GM2リーグは開催されません。') +
      '</p>';
    return;
  }

  const anyH2H = d.table.some((r) => r.h2h);

  const rows = d.table
    .map((r) => {
      const h2h = r.h2h
        ? '<span class="muted">' + r.h2h.points + '点 / ' +
          (r.h2h.gd >= 0 ? '+' : '') + r.h2h.gd + '</span>'
        : '<span class="muted">—</span>';

      return `
      <tr${r.rank <= 2 ? ' class="rank-top"' : ''}>
        <td class="num">${r.rank}${r.tied ? '<span class="tag-none">同</span>' : ''}</td>
        <td>${esc(r.team_name)}</td>
        <td class="num">${r.played}</td>
        <td class="num">${r.won}</td>
        <td class="num">${r.drawn}</td>
        <td class="num">${r.lost}</td>
        <td class="num">${r.gf}</td>
        <td class="num">${r.ga}</td>
        <td class="num">${r.gd >= 0 ? '+' : ''}${r.gd}</td>
        <td class="num"><strong>${r.points}</strong></td>
        ${anyH2H ? '<td class="num">' + h2h + '</td>' : ''}
      </tr>`;
    })
    .join('');

  box.innerHTML = `
    <h3 class="sub-head">${esc(leagueName)} 順位表</h3>
    <div class="form-actions">
      <button type="button" id="st-share" class="btn btn-secondary btn-sm">画像を保存（X投稿用）</button>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th class="num">順位</th><th>チーム</th>
            <th class="num">試合</th><th class="num">勝</th><th class="num">分</th><th class="num">敗</th>
            <th class="num">得点</th><th class="num">失点</th><th class="num">得失</th><th class="num">勝点</th>
            ${anyH2H ? '<th class="num">直接対決</th>' : ''}
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      承認済み ${d.match_count} 試合を集計（シーズン1・シーズン2の合算）。
      勝${d.win_points}・分${d.draw_points}・敗0。
      同点時は 得失点差 → 総得点 → 直接対決 の順で比較し、すべて並ぶ場合は同順位（「同」表示）です。
    </p>`;

  document.getElementById('st-share').onclick = () => {
    const seasonName = selectedText('st-season');
    const name = leagueName.replace('（一部制）', '');
    showShareImage(drawStandingsImage(d, seasonName, name), seasonName + '_' + name + '_順位表');
  };
}

/**
 * セレクトボックスで選ばれている項目の表示名。
 *
 * @param {string} id
 * @returns {string}
 */
function selectedText(id) {
  const sel = document.getElementById(id);
  const opt = sel && sel.options[sel.selectedIndex];
  return opt ? opt.text : '';
}

/**
 * トーナメント表を描画する。
 *
 * @param {string} seasonId
 */
async function renderTournament(seasonId, stage) {
  const isCup = stage !== 'supercup';
  const title = isCup ? 'GMリーグ杯' : 'GMスーパーカップ';

  const res = await callApi('getTournament', { season_id: seasonId, stage: stage || 'tournament' });
  if (!res.ok) {
    setError('st-body', title + 'の取得に失敗しました: ' + res.error);
    return;
  }

  const d = res.data;
  const box = document.getElementById('st-body');

  if (d.ties.length === 0) {
    box.innerHTML =
      '<h3 class="sub-head">' + esc(title) + '</h3>' +
      '<p class="muted">承認済みの試合がまだありません。' +
      (isCup ? '' : '<br>スーパーカップの出場チームは「運営・進行」タブで設定します。') +
      '</p>';
    return;
  }

  const cards = d.ties
    .map((t) => {
      const legRows = t.legs
        .map((l) => {
          const pk =
            l.home_pk !== null && l.away_pk !== null
              ? ' <span class="muted">PK ' + l.home_pk + '-' + l.away_pk + '</span>'
              : '';
          return `
          <li>
            <span class="muted">${esc(l.leg === '1' ? '1stレグ' : l.leg === '2' ? '2ndレグ' : l.leg === '3' ? '延長戦' : '単発')}</span>
            ${esc(l.home_name)} ${forfeitScoreHtml(l.forfeit, l.home_score + ' - ' + l.away_score)} ${esc(l.away_name)}${pk}
          </li>`;
        })
        .join('');

      const pkAgg =
        t.pk_a !== null && t.pk_b !== null
          ? '<span class="muted">（PK ' + t.pk_a + '-' + t.pk_b + '）</span>'
          : '';

      const decided =
        t.winner
          ? '<span class="tag-ok">' + esc(t.winner_name) + ' 勝ち上がり</span>' +
            '<span class="muted"> — ' + esc(t.decided_by) + '</span>'
          : '<span class="tag-pending">未決着</span>';

      return `
      <div class="tie-card">
        <div class="tie-head">
          <span class="tie-round">${esc(t.round || t.tie_id || '—')}</span>
          ${decided}
        </div>
        <div class="tie-agg">
          <span${t.winner === t.team_a ? ' class="tie-winner"' : ''}>${esc(t.team_a_name)}</span>
          <strong>${t.agg_a} - ${t.agg_b}</strong>
          <span${t.winner === t.team_b ? ' class="tie-winner"' : ''}>${esc(t.team_b_name)}</span>
          ${pkAgg}
        </div>
        <ul class="tie-legs">${legRows}</ul>
      </div>`;
    })
    .join('');

  box.innerHTML = `
    <h3 class="sub-head">トーナメント</h3>
    <div class="tie-grid">${cards}</div>
    <p class="muted note-sm">
      合計スコアで判定します（アウェイゴールは採用しません）。合計が同点の場合は PK 戦の結果で決まります。
      各レグの結果も併記しています。
    </p>`;
}

/**
 * 個人ランキング4種を描画する。
 *
 * @param {string} seasonId
 */
async function renderRankings(seasonId, competition) {
  const res = await callApi('getRankings', {
    season_id: seasonId,
    competition: competition || '',
  });
  if (!res.ok) {
    setError('st-body', 'ランキングの取得に失敗しました: ' + res.error);
    return;
  }

  const d = res.data;
  const box = document.getElementById('st-body');

  const rkTitle = '個人成績' + (competition ? '（' + competition + '）' : '（全大会）');

  if (d.match_count === 0) {
    box.innerHTML =
      '<h3 class="sub-head">' + esc(rkTitle) + '</h3>' +
      '<p class="muted">承認済みの試合がまだありません。</p>';
    return;
  }

  // 出場試合数は、出場選手が入っている試合があるときだけ出す（入力を始める前のシーズンは全員0になる）
  const showApps = d.lineup_match_count > 0;

  const table = (title, list, valueKey, unit, extra) => {
    if (!list || list.length === 0) {
      return '<div><h4 class="rank-title">' + esc(title) + '</h4><p class="muted">該当なし</p></div>';
    }

    const rows = list
      .slice(0, 20)
      .map((r) => `
        <tr>
          <td class="num">${r.rank}${r.tied ? '<span class="tag-none">同</span>' : ''}</td>
          <td><span class="pos pos-${esc(r.position)}">${esc(r.position)}</span> ${esc(r.name)}</td>
          <td class="muted">${esc(r.team_name)}</td>
          <td class="num"><strong>${esc(r[valueKey])}</strong>${esc(unit)}</td>
          ${showApps ? '<td class="num muted">出場 ' + esc(r.apps || 0) + '</td>' : ''}
          ${extra ? '<td class="num muted">' + esc(extra(r)) + '</td>' : ''}
        </tr>`)
      .join('');

    return `
      <div>
        <h4 class="rank-title">${esc(title)}</h4>
        <div class="table-wrap">
          <table class="data-table">
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
  };

  box.innerHTML = `
    <h3 class="sub-head">${esc(rkTitle)}</h3>
    <div class="form-actions">
      <button type="button" id="rk-share" class="btn btn-secondary btn-sm">画像を保存（X投稿用・各項目TOP20）</button>
    </div>
    <div class="rank-grid">
      ${table('得点', d.goals, 'goals', ' 点')}
      ${table('アシスト', d.assists, 'assists', ' 回')}
      ${table('セーブ数', d.saves, 'saves', ' 本')}
      ${table('セーブ数（1試合あたり）', d.saves_avg, 'saves_avg', ' 本', (r) => r.saves + '/' + r.team_matches + '試合')}
      ${table('シュートセーブ率', d.save_rate, 'rate', ' %', (r) => r.saves + '/' + r.faced)}
    </div>
    <p class="muted note-sm">
      承認済み ${d.match_count} 試合を集計。得点ランキングにオウンゴールは含めません。<br>
      ${showApps ? '「出場」は先発と途中出場を合わせた出場試合数です。' +
        (d.lineup_match_count < d.match_count
          ? '出場選手が入力されていない ' + (d.match_count - d.lineup_match_count) + ' 試合は数えていません。'
          : '') + '<br>' : ''}
      <strong>1試合あたりのセーブ数は所属チームの消化試合数で割った値です。</strong>
      控え GK も同じ分母になります。
      得点とアシストは累計で競うものなので平均は出していません。<br>
      シュートセーブ率は ${d.min_matches_for_save_rate} 試合以上出場した GK のみを対象とし、
      分母は出場試合における相手チームの枠内シュート数です。
    </p>`;

  // 項目ごとに TOP20 を1枚ずつ。プレビューで1枚ずつ保存でき、共有はまとめて送れる
  document.getElementById('rk-share').onclick = () => {
    const seasonName = selectedText('st-season');
    const scope = competition || '全大会';
    const apps = showApps ? { extraLabel: '出場', extra: (r) => String(r.apps || 0) } : {};
    const specs = [
      Object.assign({ list: d.goals, title: '得点', valueKey: 'goals', unit: '' }, apps),
      Object.assign({ list: d.assists, title: 'アシスト', valueKey: 'assists', unit: '' }, apps),
      Object.assign({ list: d.saves, title: 'セーブ数', valueKey: 'saves', unit: '' }, apps),
      { list: d.saves_avg, title: 'セーブ数（1試合平均）', valueKey: 'saves_avg', unit: '',
        extraLabel: 'セーブ/試合', extra: (r) => r.saves + '/' + r.team_matches },
      { list: d.save_rate, title: 'シュートセーブ率', valueKey: 'rate', unit: '%',
        extraLabel: 'セーブ/被枠内', extra: (r) => r.saves + '/' + r.faced },
    ];
    showShareImage(specs.map((s) => ({
      canvas: drawRankingImage(s.list, s, seasonName, scope),
      filename: seasonName + '_' + scope + '_' + s.title + 'ランキング',
      label: s.title,
    })));
  };
}

// ---------------------------------------------------------------------------
// 画面8: 運営・進行（主催者限定・Phase 7）
// ---------------------------------------------------------------------------

/** 直近に取得したシーズン進行状況 */
let seasonProgress = null;

/**
 * 運営画面を初期化する。
 */
async function renderSeasonAdmin() {
  if (currentUser.role !== 'organizer') return;

  const seasons = await loadSeasons(true);
  fillSelect('sp-season', seasons, 'season_id', 'name');

  const teams = await loadTeams();
  fillSelect('pn-team', teams, 'team_id', 'name', 'チームを選択');
  fillSelect('cp-team', teams, 'team_id', 'name', 'チームを選択');

  // シーズンが0件でも押せる必要があるので、loadSeasonAdmin より先につなぐ
  bindCreateSeason();

  const sel = document.getElementById('sp-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadSeasonAdmin;
    document.getElementById('sp-advance').onclick = onAdvanceSeason;
    document.getElementById('sp-close').onclick = onCloseSeason;
    document.getElementById('sp-sponsor-submit').onclick = onSubmitSponsor;
    document.getElementById('pn-submit').onclick = onSubmitPenalty;
    document.getElementById('cp-submit').onclick = onSubmitCompensation;
    document.getElementById('cp-team').onchange = loadCompensationPlayers;
    document.getElementById('dv-save').onclick = onSaveDivisions;
    document.getElementById('dv-all-gm1').onclick = onAllGm1;
    document.getElementById('sc-save').onclick = onSaveSuperCup;
    document.getElementById('fx-generate').onclick = onGenerateFixtures;
    document.getElementById('fx-stage').onchange = loadFixtureAdmin;
    document.getElementById('au-run').onclick = onAuditEligibility;
    bindMoneyEcho('pn-amount', 'pn-amount-echo');
    sel.dataset.bound = '1';
  }

  await loadSeasonAdmin();
}

// ---------------------------------------------------------------------------
// 取りこぼしの点検（主催者）
// ---------------------------------------------------------------------------

/**
 * 現実クラブと保有の食い違いを洗い出す。
 *
 * 読み取りだけで、ここからは何も書き換えない。
 * 直すのは「現実移籍の反映」と「補填の請求」の各画面から行う。
 */
async function onAuditEligibility() {
  const btn = document.getElementById('au-run');
  btn.disabled = true;
  setResult('au-result', true, '点検中...');

  const res = await callApi('auditPlayerEligibility', {
    season_id: document.getElementById('sp-season').value,
  });

  btn.disabled = false;
  const box = document.getElementById('au-list');

  if (!res.ok) {
    setResult('au-result', false, '点検できません: ' + res.error);
    return;
  }

  const d = res.data;

  if (d.clean) {
    setResult('au-result', true, '');
    box.innerHTML = '<p class="msg-ok">取りこぼしはありません。</p>';
    return;
  }

  setResult('au-result', false,
    (d.to_release.length + d.stale_club.length) + ' 件の要確認があります。');

  const release = d.to_release.length === 0 ? '' : `
    <h4 class="sub-head">新規クラブへ移ったのに手放されていない（${d.to_release.length}名）</h4>
    <p class="muted note-sm">
      保有されている選手は新クラブのエントリーに入れられません。
      <strong>「現実移籍の反映」の新規クラブへの手放しで処理してください。</strong>
      保有チームには補填の請求が立ちます。
    </p>
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th>選手</th><th>現実クラブ</th><th>保有</th><th>獲得額</th></tr></thead>
      <tbody>${d.to_release.map((x) => `<tr>
        <td>${esc(x.name)}</td>
        <td>${esc(x.real_club)}</td>
        <td>${esc(x.held_by)}</td>
        <td class="num">${formatMoney(x.acquired_cost)}</td>
      </tr>`).join('')}</tbody>
    </table></div>`;

  const wrong = d.stale_club.length === 0 ? '' : `
    <h4 class="sub-head">大会対象外なのに現実クラブが参加クラブのまま（${d.stale_club.length}名）</h4>
    <p class="muted note-sm">
      <strong>どちらが正しいかは人が見ないと決まりません。</strong>
      本当に大会外へ移ったのなら<strong>名簿の現実クラブを直す</strong>のが筋です。
      反映のほうが誤りなら「戻す」で大会対象に戻し、請求を無効にしてください。
      確定済みの請求はGMが入れ替え先を選んだ後なので、無効にすると選択が取り消されます。
    </p>
    <div class="table-wrap"><table class="data-table">
      <thead><tr><th>選手</th><th>現実クラブ</th><th>保有</th><th>請求</th></tr></thead>
      <tbody>${d.stale_club.map((x) => `<tr>
        <td>${esc(x.name)}</td>
        <td>${esc(x.real_club)}</td>
        <td>${x.held_by ? esc(x.held_by) : '<span class="muted">なし</span>'}</td>
        <td>${x.claim_status ? esc(x.claim_status) : '<span class="muted">なし</span>'}</td>
      </tr>`).join('')}</tbody>
    </table></div>`;

  box.innerHTML = release + wrong;
}

// ---------------------------------------------------------------------------
// 対戦表（主催者）
// ---------------------------------------------------------------------------

/**
 * 対戦表を作る。既にあれば上書きの確認を求める。
 */
async function onGenerateFixtures() {
  const btn = document.getElementById('fx-generate');
  const legs = document.getElementById('fx-legs').value;
  const replace = document.getElementById('fx-replace').checked;
  const isCup = document.getElementById('fx-stage').value === 'tournament';

  if (replace && !confirm('今ある対戦表を消して作り直します。よろしいですか？')) return;

  btn.disabled = true;
  setResult('fx-result', true, '作成中...');

  const payload = {
    season_id: document.getElementById('sp-season').value,
    stage: document.getElementById('fx-stage').value,
    replace,
  };
  if (legs && !isCup) payload.legs = Number(legs);
  if (isCup) {
    payload.seeds = [...document.querySelectorAll('.fx-seed:checked')].map((c) => c.value);
  }

  const res = await callApi('generateFixtures', payload);
  btn.disabled = false;

  if (res.ok && isCup) {
    const d = res.data;
    setResult('fx-result', true,
      d.teams + 'チームのトーナメント表を作りました（' + d.rounds + 'ラウンド・シード ' + d.byes + '）。' +
      '組み合わせは下で入れ替えられます。');
    document.getElementById('fx-replace').checked = false;
    await loadFixtureAdmin();
  } else if (res.ok) {
    const d = res.data;
    setResult('fx-result', true,
      d.rounds + '節・' + d.added + '試合を作りました' +
      (d.divisions > 1 ? '（' + d.divisions + 'ディビジョン）' : '') + '。');
    document.getElementById('fx-replace').checked = false;
    await loadFixtureAdmin();
  } else {
    setResult('fx-result', false, '作れません: ' + res.error);
  }
}

/**
 * 今の対戦表を節ごとに並べる。ホームとアウェイはその場で入れ替えられる。
 */
async function loadFixtureAdmin() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  const stageSel = document.getElementById('fx-stage');
  document.getElementById('fx-swap-teams').onclick = onSwapCupTeams;

  setLoading('fx-list');

  // GMリーグ杯はトーナメント表。巡回の指定は使わず、シードと入れ替えの欄を出す
  const isCup = stageSel.value === 'tournament';
  document.getElementById('fx-legs-wrap').style.display = isCup ? 'none' : '';
  document.getElementById('fx-cup-wrap').style.display = isCup ? '' : 'none';
  document.getElementById('fx-cup-edit').style.display = 'none';

  if (isCup) {
    await loadCupAdmin(seasonId);
    return;
  }

  const res = await callApi('getFixtures', {
    season_id: seasonId,
    stage: document.getElementById('fx-stage').value,
  });

  if (!res.ok) {
    setError('fx-list', '対戦表を取得できませんでした: ' + res.error);
    return;
  }

  const rows = res.data.fixtures;
  const box = document.getElementById('fx-list');

  if (rows.length === 0) {
    box.innerHTML = '<p class="muted">まだ対戦表がありません。</p>';
    return;
  }

  // 節ごとにまとめる。節をまたいで並べると、どこが1節分か読めない
  const byRound = [];
  rows.forEach((f) => {
    let g = byRound.find((x) => x.round === f.round);
    if (!g) { g = { round: f.round, items: [] }; byRound.push(g); }
    g.items.push(f);
  });

  box.innerHTML = byRound.map((g) => `
    <div class="fixture-round">
      <h4>${esc(g.round)}</h4>
      ${g.items.map((f) => `
        <div class="fixture-row">
          ${f.division ? '<span class="chip-div">' + esc(f.division) + '</span>' : ''}
          <span class="fixture-home">${esc(f.home_team_name)}</span>
          <span class="muted">vs</span>
          <span class="fixture-away">${esc(f.away_team_name)}</span>
          <button type="button" class="btn btn-sm btn-secondary fx-swap"
                  data-id="${esc(f.fixture_id)}">H/A 入替</button>
        </div>`).join('')}
    </div>`).join('');

  box.querySelectorAll('.fx-swap').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      const r = await callApi('swapFixtureSides', { fixture_id: b.dataset.id });
      if (r.ok) await loadFixtureAdmin();
      else { b.disabled = false; setResult('fx-result', false, '入れ替えできません: ' + r.error); }
    };
  });
}

/**
 * 主催者の GMリーグ杯。トーナメント表を出し、シードと手直しの欄を組む。
 *
 * @param {string} seasonId
 */
async function loadCupAdmin(seasonId) {
  const teams = await loadTeams();
  const seedBox = document.getElementById('fx-seeds');
  const checked = new Set([...seedBox.querySelectorAll('.fx-seed:checked')].map((c) => c.value));
  seedBox.innerHTML = '<span class="muted note-sm">シード（空欄なら前シーズンの GMリーグ杯の成績順で自動）:</span>' +
    teams.map((t) => '<label class="check-label"><input type="checkbox" class="fx-seed" value="' +
      esc(t.team_id) + '"' + (checked.has(t.team_id) ? ' checked' : '') + ' />' + esc(t.name) + '</label>').join('');

  const res = await callApi('getCupBracket', { season_id: seasonId });
  const box = document.getElementById('fx-list');
  if (!res.ok) {
    setError('fx-list', 'トーナメント表を取得できませんでした: ' + res.error);
    return;
  }
  if (!res.data.exists) {
    box.innerHTML = '<p class="muted">まだトーナメント表がありません。</p>';
    return;
  }

  // 1回戦のチームで「2チームの位置を入れ替える」を組む
  const inBracket = [];
  res.data.rounds[0].ties.forEach((t) => {
    if (t.team_a) inBracket.push({ team_id: t.team_a, name: t.team_a_name });
    if (t.team_b) inBracket.push({ team_id: t.team_b, name: t.team_b_name });
  });
  fillSelect('fx-swap-a', inBracket, 'team_id', 'name', 'チームを選択');
  fillSelect('fx-swap-b', inBracket, 'team_id', 'name', 'チームを選択');
  document.getElementById('fx-cup-edit').style.display = 'flex';

  const swaps = res.data.rounds[0].ties.filter((t) => !t.bye && t.legs[0] && t.legs[0].fixture_id)
    .map((t) => `<div class="fixture-row">
        <span class="chip-div">${esc(res.data.rounds[0].round)} ${t.slot}</span>
        <span class="fixture-home">${esc(t.team_a_name)}</span>
        <span class="muted">vs</span>
        <span class="fixture-away">${esc(t.team_b_name)}</span>
        <button type="button" class="btn btn-sm btn-secondary fx-swap"
                data-id="${esc(t.legs[0].fixture_id)}">H/A 入替</button>
      </div>`).join('');

  box.innerHTML = renderBracketHtml(res.data) +
    '<h4 class="sub-head">1回戦のホーム／アウェイ</h4>' +
    '<p class="muted note-sm">1stレグのホームを入れ替えると、2ndレグも自動で入れ替わります。' +
    '試合が1件でも報告されたら組み合わせは動かせません。</p>' + swaps;

  box.querySelectorAll('.fx-swap').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      const r = await callApi('swapFixtureSides', { fixture_id: b.dataset.id });
      if (r.ok) await loadFixtureAdmin();
      else { b.disabled = false; setResult('fx-result', false, '入れ替えできません: ' + r.error); }
    };
  });
}

/**
 * 抽選の手直し。1回戦で2チームの位置を入れ替える（シードも移る）。
 */
async function onSwapCupTeams() {
  const a = document.getElementById('fx-swap-a').value;
  const b = document.getElementById('fx-swap-b').value;
  if (!a || !b) {
    setResult('fx-result', false, '入れ替える2チームを選んでください。');
    return;
  }
  const res = await callApi('swapCupTeams', {
    season_id: document.getElementById('sp-season').value, team_a: a, team_b: b,
  });
  if (!res.ok) {
    setResult('fx-result', false, '入れ替えできません: ' + res.error);
    return;
  }
  setResult('fx-result', true, '2チームの位置を入れ替えました。');
  await loadFixtureAdmin();
}

/**
 * 進行状況・引継ぎ先候補・スポンサー入力欄を組み立てる。
 */
async function loadSeasonAdmin() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  setLoading('sp-status');

  const res = await callApi('getSeasonProgress', { season_id: seasonId });
  if (!res.ok) {
    setError('sp-status', '進行状況の取得に失敗しました: ' + res.error);
    return;
  }

  seasonProgress = res.data;
  renderSeasonStatusBox();

  // 引継ぎ先は自分以外のシーズン
  const seasons = (await loadActiveSeasons()).filter((s) => s.season_id !== seasonId);
  fillSelect('sp-next', seasons, 'season_id', 'name', '引継ぎしない');

  renderSponsorInputs(await loadTeams());

  // 各欄はそれぞれ別の箱に描くだけで、互いの結果を使わない。
  // 1つずつ待つと十数回の通信が順番待ちに並ぶので、同時に投げて数回にまとめる。
  // 1つが失敗しても残りは描けるよう allSettled で待つ
  await Promise.allSettled([
    loadCompensationPlayers(),
    loadDivisions(),
    loadSuperCup(),
    loadRealTransfers(),
    loadClaimAdmin(),
    loadWithdraw(),
    loadMarketWindows(),
    loadFixtureAdmin(),
    loadScheduleAdmin(),
    loadManagerAdmin(),
    loadSponsorAdmin(),
  ]);
}

// ---------------------------------------------------------------------------
// シーズンの作成
// ---------------------------------------------------------------------------

/**
 * 「シーズンを作成」ボタンをつなぐ。
 *
 * シーズンが1つも無いとどの画面も動かないが、作る手段がシートの直接編集しか
 * 無かったので画面から作れるようにした。
 */
function bindCreateSeason() {
  const btn = document.getElementById('ns-create');
  if (btn.dataset.bound) return;

  btn.onclick = onCreateSeason;
  btn.dataset.bound = '1';
}

/**
 * 新しいシーズンを作る。状態は「準備中」から始まる。
 */
async function onCreateSeason() {
  const name = document.getElementById('ns-name').value.trim();
  if (!name) {
    setResult('ns-result', false, 'シーズン名を入れてください。');
    return;
  }

  const btn = document.getElementById('ns-create');
  btn.disabled = true;
  setResult('ns-result', true, '作成中...');

  const res = await callApi('upsertSeason', {
    name,
    status: '準備中',
    leg_enabled: document.getElementById('ns-leg').checked,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('ns-result', false, '作成できません: ' + res.error);
    return;
  }

  setResult('ns-result', true, name + ' を作成しました。');
  document.getElementById('ns-name').value = '';

  cache.seasons = null;
  const seasons = await loadSeasons(true);
  fillSelect('sp-season', seasons, 'season_id', 'name');
  document.getElementById('sp-season').value = res.data.season_id;
  await loadSeasonAdmin();
}

// ---------------------------------------------------------------------------
// 移籍市場の開幕日時
// ---------------------------------------------------------------------------

/**
 * 移籍市場の開幕日時を読み込む。
 *
 * プロテクトの無料期・有料期はこの日時からの逆算で決まる（SPEC.md §7.3）。
 * シートを直接触らないと設定できない状態だったので、画面から直せるようにした。
 */
async function loadMarketWindows() {
  const seasonId = document.getElementById('sp-season').value;
  const season = (await loadActiveSeasons()).find((s) => s.season_id === seasonId);
  if (!season) return;

  const btn = document.getElementById('mw-save');
  if (!btn.dataset.bound) {
    btn.onclick = onSaveMarketWindows;
    btn.dataset.bound = '1';
  }

  document.getElementById('mw-window1').value = toDatetimeLocal(season.window1_open_at);
  document.getElementById('mw-window2').value = toDatetimeLocal(season.window2_open_at);

  renderMarketDerived();
}

/**
 * datetime-local の入力欄に入れられる形（YYYY-MM-DDTHH:mm）へ変換する。
 *
 * @param {string} value
 * @returns {string}
 */
function toDatetimeLocal(value) {
  if (!value) return '';

  const d = new Date(value);
  if (isNaN(d.getTime())) return '';

  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/**
 * 入力された日時から、プロテクトの期間がいつになるかを出す。
 *
 * 保存する前に「無料はいつからいつまでか」が見えないと、
 * 日程表と食い違っていても気づけない。
 */
function renderMarketDerived() {
  const box = document.getElementById('mw-derived');
  const raw = document.getElementById('mw-window1').value;

  if (!raw) {
    box.innerHTML = '';
    return;
  }

  const open = new Date(raw);
  if (isNaN(open.getTime())) {
    box.innerHTML = '';
    return;
  }

  const shift = (days) => {
    const d = new Date(open.getTime());
    d.setDate(d.getDate() + days);
    return d;
  };

  const fmt = (d) => (d.getMonth() + 1) + '/' + d.getDate() +
    '（' + '日月火水木金土'[d.getDay()] + '）';

  box.innerHTML = `
    <div class="hint-box">
      この日時にすると、第1次のプロテクトはこうなります。
      <ul class="detail-grid-list">
        <li>無料期: ${esc(fmt(shift(-6)))} 〜 ${esc(fmt(shift(-3)))}</li>
        <li>有料期: ${esc(fmt(shift(-1)))} 23:00 〜 市場最終日</li>
      </ul>
      <p class="muted note-sm">日数は Config で変えられます。</p>
    </div>`;
}

/**
 * 移籍市場の開幕日時を保存する。
 */
async function onSaveMarketWindows() {
  const seasonId = document.getElementById('sp-season').value;
  const season = (await loadActiveSeasons()).find((s) => s.season_id === seasonId);
  if (!season) return;

  const btn = document.getElementById('mw-save');
  btn.disabled = true;
  setResult('mw-result', true, '保存中...');

  // upsertSeason は全項目を受け取るので、他の値は今のまま渡す
  const res = await callApi('upsertSeason', {
    season_id: seasonId,
    name: season.name,
    status: season.status,
    leg_enabled: season.leg_enabled,
    window1_open_at: document.getElementById('mw-window1').value,
    window2_open_at: document.getElementById('mw-window2').value,
    claim_deadline_at: toDatetimeLocal(season.claim_deadline_at),
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('mw-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult('mw-result', true, '日時を保存しました。');
  cache.seasons = null;
  await loadSeasons(true);
  renderMarketDerived();
}

// ---------------------------------------------------------------------------
// ディビジョン設定
// ---------------------------------------------------------------------------

/** getSeasonDivisions の結果を保持する（保存時の再取得を避けるため） */
let divisionData = null;

/**
 * ディビジョン割り当ての現状を読み込んで描画する。
 */
async function loadDivisions() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  setLoading('dv-list');

  const res = await callApi('getSeasonDivisions', { season_id: seasonId });
  if (!res.ok) {
    setError('dv-list', 'ディビジョンの取得に失敗しました: ' + res.error);
    return;
  }

  divisionData = res.data;
  renderDivisionBox();
}

/**
 * ディビジョンの状態表示とチーム別セレクトを描画する。
 */
function renderDivisionBox() {
  const d = divisionData;

  document.getElementById('dv-status').innerHTML = `
    <div class="status-line">
      <span class="tag-${d.two_division ? 'ok' : 'none'}">${esc(d.format)}</span>
      <span class="muted">
        参加 ${d.team_count} チーム（GM1 ${d.counts.GM1} / GM2 ${d.counts.GM2}）
        ／ 二部制の要件: ${d.min_teams} チーム以上
      </span>
    </div>
    ${d.can_two_division
      ? ''
      : '<p class="muted note-sm">現在は ' + d.min_teams +
        ' チームに達していないため、GM2 を選ぶと保存時に拒否されます。</p>'}`;

  const rows = d.teams
    .map(
      (t) => `
      <label class="division-row">
        <span>${esc(t.team_name)}</span>
        <select class="division-input" data-team="${esc(t.team_id)}"${d.can_two_division ? '' : ' disabled'}>
          <option value="GM1"${t.division === 'GM1' ? ' selected' : ''}>GM1リーグ</option>
          <option value="GM2"${t.division === 'GM2' ? ' selected' : ''}>GM2リーグ</option>
        </select>
      </label>`
    )
    .join('');

  document.getElementById('dv-list').innerHTML = '<div class="form-grid">' + rows + '</div>';
  document.getElementById('dv-save').disabled = !d.can_two_division;
  document.getElementById('dv-all-gm1').disabled = !d.can_two_division;
}

/**
 * 全チームを GM1 に戻す（画面上のみ。保存は「割り当てを保存」）。
 */
function onAllGm1() {
  document.querySelectorAll('.division-input').forEach((sel) => {
    sel.value = 'GM1';
  });
  setResult('dv-result', true, '全て GM1 にしました。保存を押すと確定します。');
}

/**
 * ディビジョン割り当てを保存する。
 */
async function onSaveDivisions() {
  const assignments = [...document.querySelectorAll('.division-input')].map((sel) => ({
    team_id: sel.dataset.team,
    division: sel.value,
  }));

  if (assignments.length === 0) {
    setResult('dv-result', false, '対象チームがありません。');
    return;
  }

  const btn = document.getElementById('dv-save');
  btn.disabled = true;
  setResult('dv-result', true, '保存中...');

  const res = await callApi('setSeasonDivisions', {
    season_id: document.getElementById('sp-season').value,
    assignments: assignments,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('dv-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult(
    'dv-result', true,
    res.data.format + 'として保存しました（GM1 ' + res.data.counts.GM1 +
    ' / GM2 ' + res.data.counts.GM2 + '）。'
  );
  await loadDivisions();
}

// ---------------------------------------------------------------------------
// GMスーパーカップ
// ---------------------------------------------------------------------------

/**
 * スーパーカップの設定を読み込んでフォームに反映する。
 */
async function loadSuperCup() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  const teams = (await loadTeams()).filter((t) => t.active);
  fillSelect('sc-team-a', teams, 'team_id', 'name', 'チームを選択');
  fillSelect('sc-team-b', teams, 'team_id', 'name', 'チームを選択');

  const res = await callApi('getSuperCup', { season_id: seasonId });
  if (!res.ok) {
    setError('sc-info', 'スーパーカップの取得に失敗しました: ' + res.error);
    return;
  }

  const d = res.data;

  document.getElementById('sc-team-a').value = d.team_a || '';
  document.getElementById('sc-team-b').value = d.team_b || '';
  document.getElementById('sc-streamed').checked = !!d.streamed;
  document.getElementById('sc-note').value = d.note || '';

  renderSuperCupSuggestion(d);

  document.getElementById('sc-info').innerHTML = `
    <p class="muted note-sm">
      配信料 各 ${formatMoney(d.stream_fee)}
      ／ 優勝 ${formatMoney(d.prize_1)}
      ／ 準優勝 ${formatMoney(d.prize_2)}
      <br>
      ${d.configured
        ? '設定済み。' + (d.streamed
            ? '配信ありのため、シーズン終了時に両チームへ配信料が入ります。'
            : '配信なしのため、配信料は発生しません。')
        : '未設定です。'}
      優勝・準優勝の賞金は「スーパーカップ」の試合が承認されている場合のみ支給されます。
    </p>`;
}

/**
 * 前シーズン王者の候補を表示する。参考情報であり自動では入力しない。
 *
 * @param {Object} d getSuperCup のレスポンス
 */
function renderSuperCupSuggestion(d) {
  const box = document.getElementById('sc-suggestion');
  const sg = d.suggestion;

  if (!sg) {
    box.innerHTML = '<p class="muted note-sm">前シーズンがないため、候補は表示できません。</p>';
    return;
  }

  const line = (label, champ) =>
    '<li>' + esc(label) + ': ' +
    (champ ? '<strong>' + esc(champ.team_name) + '</strong>' : '<span class="muted">未確定</span>') +
    '</li>';

  box.innerHTML = `
    <div class="hint-box">
      <strong>${esc(sg.prev_season_name)} の王者（候補）</strong>
      <ul class="detail-grid-list">
        ${line('GM1リーグ', sg.league_champion)}
        ${line('GMリーグ杯', sg.cup_champion)}
      </ul>
      ${sg.same_team
        ? '<p class="muted note-sm">両方が同じチームです。もう1枠は主催者の判断で選んでください。</p>'
        : ''}
    </div>`;
}

/**
 * スーパーカップの出場チーム・配信有無を保存する。
 */
async function onSaveSuperCup() {
  const teamA = document.getElementById('sc-team-a').value;
  const teamB = document.getElementById('sc-team-b').value;

  if (!teamA || !teamB) {
    setResult('sc-result', false, '出場チームを2つとも選んでください。');
    return;
  }

  const btn = document.getElementById('sc-save');
  btn.disabled = true;
  setResult('sc-result', true, '保存中...');

  const res = await callApi('setSuperCup', {
    season_id: document.getElementById('sp-season').value,
    team_a: teamA,
    team_b: teamB,
    streamed: document.getElementById('sc-streamed').checked,
    note: document.getElementById('sc-note').value,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('sc-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult(
    'sc-result', true,
    res.data.streamed
      ? '保存しました。配信料 各 ' + formatMoney(res.data.stream_fee_each) +
        ' をシーズン終了時に計上します。'
      : '保存しました。配信なしのため配信料はありません。'
  );
  await loadSuperCup();
}

/**
 * 現在の状態と実施済みの経済処理を表示する。
 */
function renderSeasonStatusBox() {
  const d = seasonProgress;
  const box = document.getElementById('sp-status');

  const flag = (label, done) =>
    `<div class="stat">
      <span class="stat-label">${esc(label)}</span>
      <span class="stat-value stat-sm">${done ? '<span class="tag-ok">計上済</span>' : '<span class="tag-none">未</span>'}</span>
    </div>`;

  // 前シーズンの終了処理を引継ぎ先なしで実行していたら、ここから後で移す
  const carry = d.carry_from ? `
    <div class="msg-error">
      <p><strong>${esc(d.carry_from.name)} からのスカッドと予算の引継ぎがまだです。</strong>
      ${esc(d.carry_from.name)} の終了処理を、このシーズンを作る前（引継ぎ先なし）で実行したためです。</p>
      <div class="form-actions">
        <button type="button" id="sp-carry-late" class="btn btn-primary">${esc(d.carry_from.name)} から引き継ぐ</button>
        <span id="sp-carry-result" class="form-msg"></span>
      </div>
    </div>` : '';

  const nextLine = d.can_advance
    ? '<strong>' + esc(d.next_status) + '</strong> へ進めます'
    : (d.closed ? '終了済みです' : 'これ以上は進められません（終了処理へ）');

  box.innerHTML = `
    <div class="stat-grid">
      <div class="stat">
        <span class="stat-label">現在の状態</span>
        <span class="stat-value">${esc(d.status)}</span>
      </div>
      <div class="stat">
        <span class="stat-label">次の状態</span>
        <span class="stat-value stat-sm">${nextLine}</span>
      </div>
      ${flag('シーズン賞金', d.applied.season_prize)}
      ${flag('スポンサー', d.applied.sponsor)}
      ${flag('順位賞金', d.applied.rank_prize)}
      ${flag('終了手数料', d.applied.season_fee)}
    </div>
    <p class="muted note-sm">
      進行順: ${d.statuses.join(' → ')}
    </p>`;

  if (carry) box.insertAdjacentHTML('afterbegin', carry);
  const cl = document.getElementById('sp-carry-late');
  if (cl) cl.onclick = onCarryOverLate;

  document.getElementById('sp-advance').disabled = !d.can_advance;
  document.getElementById('sp-close').disabled = !d.can_close;
}

/**
 * 終了済みの前シーズンから、スカッドと予算を後で引き継ぐ。
 */
async function onCarryOverLate() {
  const d = seasonProgress;
  const from = d.carry_from;
  if (!confirm(from.name + ' のスカッドと予算を「' + d.season_name + '」へ引き継ぎます。\n\n' +
      '・在籍中の選手をコピー（大会対象外は除く）\n・期限付きで出ていた選手を戻す\n・残予算を繰越\n\n' +
      '取り消せません。実行しますか？')) return;

  const btn = document.getElementById('sp-carry-late');
  btn.disabled = true;
  setResult('sp-carry-result', true, '実行中...');

  const res = await callApi('carryOverLate', { season_id: d.season_id, from_season_id: from.season_id });
  if (!res.ok) {
    await loadSeasonAdmin();
    setResult('sp-result', false, '引き継げません: ' + res.error);
    return;
  }
  const r = res.data.report;
  await loadSeasonAdmin();
  setResult('sp-result', true,
    from.name + ' から引き継ぎました: 選手 ' + r.carried + ' 名・繰越 ' + r.carried_budget.length + ' チーム' +
    (r.loans_returned.length ? '・期限付きから復帰 ' + r.loans_returned.length + ' 名' : '') +
    (r.dropped_ineligible.length ? '・大会対象外で除外 ' + r.dropped_ineligible.length + ' 名' : '') +
    (r.released.length ? '・スポンサー罰則でオークションへ ' + r.released.map((x) => x.name).join('・') : ''));
}

/**
 * シーズンを1つ進める。
 */
async function onAdvanceSeason() {
  const d = seasonProgress;
  if (!confirm('シーズンを「' + d.next_status + '」へ進めます。よろしいですか？')) return;

  const btn = document.getElementById('sp-advance');
  btn.disabled = true;
  setResult('sp-result', true, '実行中...');

  // 画面が見ていた状態を添える。通信が遅れて結果を受け取れず押し直しても、
  // 1つ進んだところからもう1つ進めてしまわないよう、サーバーが断る
  const res = await callApi('advanceSeason', { season_id: d.season_id, from_status: d.status });

  if (res.ok) {
    const effects = res.data.effects || [];
    setResult(
      'sp-result',
      true,
      '「' + res.data.status + '」に進みました。' + (effects.length ? ' ' + effects.join(' / ') : '')
    );
    cache.seasons = null;
    await loadSeasons(true);
    await loadSeasonAdmin();
  } else {
    // 結果を受け取れなかっただけで、サーバーでは進んでいることがある。
    // ボタンを戻す前に今の状態を取り直し、画面を実際の状態に合わせる
    cache.seasons = null;
    await loadSeasons(true);
    await loadSeasonAdmin();
    setResult('sp-result', false, '進められません: ' + res.error);
  }
}

/**
 * シーズン終了処理を実行する。取り消せないので二重に確認する。
 */
async function onCloseSeason() {
  const d = seasonProgress;
  const nextSel = document.getElementById('sp-next');
  const nextId = nextSel.value;
  const nextName = nextId ? nextSel.options[nextSel.selectedIndex].text : 'なし';

  // 引継ぎ先なしはスカッドと予算が移らない。大会を終えるとき以外は選ばない
  if (!nextId && !confirm(
    '引継ぎ先が「引継ぎしない」になっています。\n\n' +
    'このまま終了すると、スカッドと予算は次のシーズンへ移りません。\n' +
    '次のシーズンがある場合は、先にシーズンを作成して引継ぎ先に選んでください。\n\n' +
    '大会をこれで終える場合だけ OK を押してください。')) return;

  const msg =
    'シーズン「' + d.season_name + '」を終了します。\n\n' +
    '・順位賞金と得点王賞金を計上\n' +
    '・残予算から手数料を控除\n' +
    '・期限付き選手を離脱\n' +
    '・引継ぎ先: ' + nextName + '\n\n' +
    'この操作は取り消せません。実行しますか？';

  if (!confirm(msg)) return;

  const btn = document.getElementById('sp-close');
  btn.disabled = true;
  setResult('sp-close-result', true, '実行中...');

  const res = await callApi('closeSeason', {
    season_id: d.season_id,
    next_season_id: nextId,
    no_next: !nextId,
  });

  if (!res.ok) {
    btn.disabled = false;
    setResult('sp-close-result', false, '終了できません: ' + res.error);
    return;
  }

  setResult('sp-close-result', true, 'シーズンを終了しました。');
  renderCloseReport(res.data.report);
  cache.seasons = null;
  await loadSeasons(true);
  await loadSeasonAdmin();
}

/**
 * 終了処理の結果を表示する。
 *
 * @param {Object} report
 */
function renderCloseReport(report) {
  const box = document.getElementById('sp-report');
  const teams = cache.teams || [];
  const nameOf = (id) => {
    const t = teams.find((x) => x.team_id === id);
    return t ? t.name : id;
  };

  const list = (title, rows, fmt) =>
    rows.length
      ? '<div><h4 class="rank-title">' + esc(title) + '</h4><ul class="detail-grid-list">' +
        rows.map((r) => '<li>' + esc(fmt(r)) + '</li>').join('') + '</ul></div>'
      : '';

  box.innerHTML = `
    <h3 class="sub-head">終了処理の結果（${esc(report.format || '')}）</h3>
    <div class="detail-grid">
      ${list('リーグ順位賞金', report.rank_prizes,
        (r) => (r.competition ? r.competition + ' ' : '') + nameOf(r.team_id) + ' ' + r.rank + '位 ' + formatMoney(r.amount))}
      ${list('GMリーグ杯', report.cup_prizes || [],
        (r) => nameOf(r.team_id) + ' ' + r.label + ' ' + formatMoney(r.amount))}
      ${list('GMスーパーカップ', report.supercup_prizes || [],
        (r) => nameOf(r.team_id) + ' ' + r.label + ' ' + formatMoney(r.amount))}
      ${list('配信料', report.stream_fees || [],
        (r) => nameOf(r.team_id) + ' ' + formatMoney(r.amount))}
      ${list('得点王賞金', report.top_scorer_prizes,
        (r) => (r.competition ? r.competition + ' ' : '') + nameOf(r.team_id) + ' ' + r.goals + '点 ' + formatMoney(r.amount))}
      ${list('終了手数料', report.fees, (r) => nameOf(r.team_id) + ' −' + formatMoney(r.fee))}
      ${list('現実移籍で離脱', report.dropped_ineligible || [],
        (r) => nameOf(r.team_id) + ' ' + r.name)}
      ${list('期限付きから復帰', report.loans_returned || [],
        (r) => r.player_name + ' → ' + r.team_name)}
      ${list('次シーズンへの繰越', report.carried_budget || [],
        (r) => r.team_name + ' ' + formatMoney(r.amount))}
      ${list('スポンサーのノルマ', report.sponsor_results || [],
        (r) => r.team_name + ' ' + r.sponsor_name + ' ' + (r.met ? '達成' : '未達（' + r.actual + '）−' + formatMoney(r.penalty)) +
          (r.released
            ? (r.released.done
              ? ' ／ 放出: ' + r.released.name + '（' + r.released.goals + '点）→ 翌シーズンのオークションへ'
              : ' ／ 放出できず: ' + r.released.reason +
                (r.released.tied && r.released.tied.length ? '（' + r.released.tied.join('・') + '）' : ''))
            : ''))}
    </div>
    <p class="muted note-sm">
      期限切れで離脱: ${report.expired} 名
      ／ 現実移籍で離脱: ${(report.dropped_ineligible || []).length} 名
      ／ 次シーズンへ引継ぎ: ${report.carried} 名
    </p>`;
}

/**
 * スポンサー収益の入力欄をチーム分だけ生成する。
 *
 * @param {Object[]} teams
 */
function renderSponsorInputs(teams) {
  const box = document.getElementById('sp-sponsor');
  const active = teams.filter((t) => t.active);

  box.innerHTML =
    '<div class="form-grid">' +
    active
      .map(
        (t) => `
      <label>
        ${esc(t.name)} <span class="unit-hint">100万円単位</span>
        <input type="number" min="0" step="1" class="sponsor-input" data-team="${esc(t.team_id)}" />
        <span class="money-echo" data-echo="${esc(t.team_id)}">—</span>
      </label>`
      )
      .join('') +
    '</div>';

  box.querySelectorAll('.sponsor-input').forEach((input) => {
    input.oninput = () => {
      const echo = box.querySelector('[data-echo="' + input.dataset.team + '"]');
      const yen = unitToYen(input.value);
      echo.textContent = yen > 0 ? '→ ' + formatMoney(yen) : '—';
      echo.className = 'money-echo' + (yen > 0 ? ' money-echo-on' : '');
    };
  });
}

/**
 * スポンサー収益を反映する。
 */
async function onSubmitSponsor() {
  const entries = [...document.querySelectorAll('.sponsor-input')]
    .map((i) => ({ team_id: i.dataset.team, amount: unitToYen(i.value) }))
    .filter((e) => e.amount > 0);

  if (entries.length === 0) {
    setResult('sp-sponsor-result', false, '金額を入力してください。');
    return;
  }

  const total = entries.reduce((s, e) => s + e.amount, 0);
  if (!confirm(entries.length + ' チームに合計 ' + formatMoney(total) + ' を計上します。よろしいですか？')) {
    return;
  }

  const btn = document.getElementById('sp-sponsor-submit');
  btn.disabled = true;
  setResult('sp-sponsor-result', true, '反映中...');

  const res = await callApi('applySponsorIncome', {
    season_id: document.getElementById('sp-season').value,
    entries,
  });

  btn.disabled = false;

  if (res.ok) {
    setResult('sp-sponsor-result', true, res.data.count + ' チームに反映しました。');
    document.querySelectorAll('.sponsor-input').forEach((i) => {
      i.value = '';
      i.dispatchEvent(new Event('input'));
    });
    await loadSeasonAdmin();
  } else {
    setResult('sp-sponsor-result', false, '反映できません: ' + res.error);
  }
}

/**
 * 罰金を計上する。
 */
async function onSubmitPenalty() {
  const teamSel = document.getElementById('pn-team');
  const teamId = teamSel.value;
  const amount = unitToYen(document.getElementById('pn-amount').value);

  if (!teamId || amount <= 0) {
    setResult('pn-result', false, 'チームと金額を入力してください。');
    return;
  }

  const teamName = teamSel.options[teamSel.selectedIndex].text;
  if (!confirm(teamName + ' に ' + formatMoney(amount) + ' の罰金を計上します。よろしいですか？')) return;

  const btn = document.getElementById('pn-submit');
  btn.disabled = true;
  setResult('pn-result', true, '計上中...');

  const res = await callApi('addPenalty', {
    season_id: document.getElementById('sp-season').value,
    team_id: teamId,
    amount,
    note: document.getElementById('pn-note').value.trim(),
  });

  btn.disabled = false;

  if (res.ok) {
    setResult('pn-result', true, formatMoney(-res.data.amount) + ' を計上しました。');
    document.getElementById('pn-amount').value = '';
    document.getElementById('pn-amount').dispatchEvent(new Event('input'));
    document.getElementById('pn-note').value = '';
  } else {
    setResult('pn-result', false, '計上できません: ' + res.error);
  }
}

/**
 * 補填金の対象になりうる選手を読み込む。
 *
 * 獲得額が母数になるため、そのシーズンにそのチームで在籍記録がある選手を出す。
 */
async function loadCompensationPlayers() {
  const seasonId = document.getElementById('sp-season').value;
  const teamId = document.getElementById('cp-team').value;
  const sel = document.getElementById('cp-player');

  if (!seasonId || !teamId) {
    sel.innerHTML = '<option value="">チームを選択してください</option>';
    return;
  }

  const res = await callApi('getMatchOptions', {
    season_id: seasonId,
    home_team: teamId,
  });

  if (!res.ok) {
    sel.innerHTML = '<option value="">取得に失敗しました</option>';
    return;
  }

  const list = res.data.home_players || [];
  sel.innerHTML =
    '<option value="">選手を選択</option>' +
    list
      .map((p) => '<option value="' + esc(p.player_id) + '">' +
        esc(p.detail_position || p.position) + ' ' + esc(p.name) + (p.current ? '' : '（離脱）') + '</option>')
      .join('');
}

/**
 * 補填金を計上する。
 */
async function onSubmitCompensation() {
  const teamSel = document.getElementById('cp-team');
  const playerSel = document.getElementById('cp-player');
  const kind = document.getElementById('cp-kind').value;

  if (!teamSel.value || !playerSel.value) {
    setResult('cp-result', false, 'チームと選手を選んでください。');
    return;
  }

  const btn = document.getElementById('cp-submit');
  btn.disabled = true;
  setResult('cp-result', true, '計上中...');

  const res = await callApi('addCompensation', {
    season_id: document.getElementById('sp-season').value,
    team_id: teamSel.value,
    player_id: playerSel.value,
    kind,
  });

  btn.disabled = false;

  if (res.ok) {
    const d = res.data;
    setResult(
      'cp-result',
      true,
      '獲得額 ' + formatMoney(d.acquired_cost) + ' × ' + Math.round(d.rate * 100) + '% = ' +
        formatMoney(d.amount) + ' を計上しました。'
    );
  } else {
    setResult('cp-result', false, '計上できません: ' + res.error);
  }
}

// ---------------------------------------------------------------------------
// 画面: 参加登録承認（主催者のみ）
// ---------------------------------------------------------------------------

/**
 * 合言葉の設定と申請一覧を描画する。
 */
async function renderSignupAdmin() {
  if (currentUser.role !== 'organizer') return;

  const btn = document.getElementById('sg-save-config');
  if (!btn.dataset.bound) {
    btn.onclick = onSaveSignupConfig;
    btn.dataset.bound = '1';
  }

  // 設定の読み込みで失敗しても申請一覧は出す。
  // 片方の不具合でもう片方が見えなくなるのを避ける。
  try {
    await loadSignupConfig();
  } catch (e) {
    console.error('[signup] 設定の読み込みに失敗:', e);
    setResult('sg-config-result', false, '設定を読み込めませんでした: ' + e.message);
  }

  await loadSignups();
}

/**
 * Config から合言葉と受付フラグを読み込む。
 *
 * 合言葉は主催者しか見られない（listConfig が主催者専用のため）。
 */
async function loadSignupConfig() {
  const res = await callApi('listConfig');
  if (!res.ok) {
    setResult('sg-config-result', false, '設定の取得に失敗しました: ' + res.error);
    return;
  }

  // listConfig は配列ではなく { key: value } のオブジェクトを返す
  const map = res.data || {};

  document.getElementById('sg-code').value = map.signup_code || '';
  document.getElementById('sg-open').checked =
    map.signup_open === true || String(map.signup_open).toLowerCase() === 'true';

  renderSignupLink();
}

/**
 * 参加者に案内する URL を表示する。
 *
 * 現在開いているページと同じ場所の register.html を指すので、
 * ローカル確認でも本番でもそのまま使える。
 */
function renderSignupLink() {
  const url = location.href.replace(/[^/]*$/, '') + 'register.html';
  const pub = location.href.replace(/[^/]*$/, '') + 'public.html';

  document.getElementById('sg-link').innerHTML = `
    <div class="hint-box">
      <strong>案内用のURL</strong>
      <ul class="detail-grid-list">
        <li>参加登録: <a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a></li>
        <li>公開ページ: <a href="${esc(pub)}" target="_blank" rel="noopener">${esc(pub)}</a></li>
      </ul>
      <p class="muted note-sm">
        合言葉はこのURLとは別に伝えてください。URLだけでは登録できません。
      </p>
    </div>`;
}

/**
 * 合言葉と受付フラグを保存する。
 */
async function onSaveSignupConfig() {
  const code = document.getElementById('sg-code').value.trim();
  const open = document.getElementById('sg-open').checked;

  if (open && !code) {
    setResult('sg-config-result', false, '受け付けるには合言葉を設定してください。');
    return;
  }

  const btn = document.getElementById('sg-save-config');
  btn.disabled = true;
  setResult('sg-config-result', true, '保存中...');

  const a = await callApi('setConfig', { key: 'signup_code', value: code });
  const b = await callApi('setConfig', { key: 'signup_open', value: open });

  btn.disabled = false;

  if (!a.ok || !b.ok) {
    setResult('sg-config-result', false, '保存できません: ' + (a.error || b.error));
    return;
  }

  setResult(
    'sg-config-result', true,
    open ? '受付中にしました。' : '受付を停止しました。'
  );
}

/**
 * 申請一覧を読み込んで描画する。
 */
async function loadSignups() {
  setLoading('sg-list');

  // 下で使う空きクラブの一覧も同時に投げておく（通信を1回にまとめる）
  prefetchApi('getSignupClubs', {});

  const res = await callApi('listSignups', {});
  if (!res.ok) {
    setError('sg-list', '申請一覧の取得に失敗しました: ' + res.error);
    return;
  }

  const box = document.getElementById('sg-list');

  if (res.data.length === 0) {
    box.innerHTML = '<p class="muted">まだ申請はありません。</p>';
    return;
  }

  // 承認時にクラブを差し替えられるよう、空きクラブの一覧を取っておく
  const clubRes = await callApi('getSignupClubs', {});
  const clubData = clubRes.ok ? clubRes.data : null;

  const clubSelect = (signupId, current) => {
    if (!clubData) {
      // 一覧が取れないときは表示だけにする（自由記入に戻さない）
      return esc(current);
    }

    const opts = clubData.categories
      .map((cat) => {
        const items = clubData.clubs[cat]
          .map((c) => {
            // 申請者本人が押さえているクラブは taken にならない
            const label = c.taken ? c.club_name + '（' + c.taken_reason + '）' : c.club_name;
            return '<option value="' + esc(c.club_name) + '"' +
              (c.taken && c.club_name !== current ? ' disabled' : '') +
              (c.club_name === current ? ' selected' : '') +
              '>' + esc(label) + '</option>';
          })
          .join('');
        return '<optgroup label="' + esc(cat) + '">' + items + '</optgroup>';
      })
      .join('');

    return '<select class="sg-team-input" data-id="' + esc(signupId) + '">' + opts + '</select>' +
      // 引き継げるスカッドか予算が残っているクラブを選んだときだけ出す
      '<select class="sg-mode" data-id="' + esc(signupId) + '" style="display:none;">' +
      '<option value="">始め方を選択</option>' +
      '<option value="引継ぎ">引継ぎ（スカッド・予算をそのまま）</option>' +
      '<option value="新規">完全新規（スカッド解散・予算は初期値）</option>' +
      '</select>';
  };

  // 引き継げるものが残っているクラブ
  const continuingClubs = new Set();
  if (clubData) {
    clubData.categories.forEach((cat) => clubData.clubs[cat].forEach((c) => {
      if (c.continuing) continuingClubs.add(c.club_name);
    }));
  }

  const rows = res.data
    .map((r) => {
      const pending = r.status === '申請中';
      const tag =
        r.status === '承認' ? '<span class="tag-ok">承認</span>'
        : r.status === '却下' ? '<span class="tag-ng">却下</span>'
        : '<span class="tag-wait">申請中</span>';

      const actions = pending
        ? `<button type="button" class="btn btn-primary btn-sm sg-approve" data-id="${esc(r.signup_id)}">承認</button>
           <button type="button" class="btn btn-secondary btn-sm sg-reject" data-id="${esc(r.signup_id)}">却下</button>`
        : '<span class="muted">—</span>';

      return `
        <tr>
          <td class="muted">${esc(toDatetimeLocal(r.created_at).slice(0, 10))}</td>
          <td>${esc(r.display_name)}</td>
          <td>${pending ? clubSelect(r.signup_id, r.team_name) : esc(r.team_name)}</td>
          <td>${xLinkHtml(r.x_id)}</td>
          <td class="muted">${esc(r.note)}</td>
          <td>${tag}</td>
          <td>${actions}</td>
        </tr>`;
    })
    .join('');

  box.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>申請日</th><th>表示名</th><th>チーム名</th><th>X</th>
            <th>連絡事項</th><th>状態</th><th>操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      チームは承認前なら主催者が差し替えられます。既に使われているクラブは選べません。
      選択肢に出るのは Config の <code>signup_club_categories</code> で許可したカテゴリだけです。
      <br>
      前任のスカッドや予算が残っているクラブでは「始め方」を選びます。
      <strong>引継ぎ</strong>はそのまま受け取り、<strong>完全新規</strong>はスカッドを解散して予算を初期値にそろえます。
      どちらにするかは参加者に確認してください。
    </p>`;

  // クラブを選び直したら、始め方の欄を出し入れする
  box.querySelectorAll('.sg-team-input').forEach((sel) => {
    const mode = box.querySelector('.sg-mode[data-id="' + sel.dataset.id + '"]');
    const sync = () => {
      const on = continuingClubs.has(sel.value);
      mode.style.display = on ? '' : 'none';
      if (!on) mode.value = '';
    };
    sel.onchange = sync;
    sync();
  });

  box.querySelectorAll('.sg-approve').forEach((b) => {
    b.onclick = () => onApproveSignup(b.dataset.id);
  });
  box.querySelectorAll('.sg-reject').forEach((b) => {
    b.onclick = () => onRejectSignup(b.dataset.id);
  });
}

/**
 * 申請を承認する。チーム名は画面の入力欄の値を使う。
 *
 * @param {string} signupId
 */
async function onApproveSignup(signupId) {
  const input = document.querySelector('.sg-team-input[data-id="' + signupId + '"]');
  const teamName = input ? input.value.trim() : '';

  // 前任のスカッドや予算が残っているクラブは、始め方を選んでから承認する。
  // 黙って引継ぎにすると、完全新規を望んだ参加者が前任の戦力を持って始まってしまう
  const modeSel = document.querySelector('.sg-mode[data-id="' + signupId + '"]');
  const needsMode = modeSel && modeSel.style.display !== 'none';
  const mode = needsMode ? modeSel.value : '';

  if (needsMode && !mode) {
    alert('「' + teamName + '」には前任のスカッドか予算が残っています。\n' +
      '始め方（引継ぎ / 完全新規）を選んでから承認してください。');
    return;
  }

  const modeNote =
    mode === '引継ぎ' ? '\n\n【引継ぎ】前任のスカッドと予算をそのまま受け取ります。'
    : mode === '新規' ? '\n\n【完全新規】前任のスカッドは解散し、予算は初期値にそろえます。取り消せません。'
    : '';

  if (!confirm('この申請を承認します。\nチーム「' + teamName + '」とユーザーが作成されます。' + modeNote)) return;

  const res = await callApi('approveSignup', { signup_id: signupId, team_name: teamName, start_mode: mode });

  if (!res.ok) {
    alert('承認できません: ' + res.error);
    return;
  }

  // 新しいチームができたのでキャッシュを捨てる
  cache.teams = null;
  await loadTeams(true);
  await loadSignups();
}

/**
 * 申請を却下する。
 *
 * @param {string} signupId
 */
async function onRejectSignup(signupId) {
  const note = prompt('却下の理由（任意・申請者には表示されません）', '');
  if (note === null) return;

  const res = await callApi('rejectSignup', { signup_id: signupId, note });

  if (!res.ok) {
    alert('却下できません: ' + res.error);
    return;
  }

  await loadSignups();
}

// ---------------------------------------------------------------------------
// 現実移籍の反映（主催者のみ）
// ---------------------------------------------------------------------------

/** getRealTransferTargets の結果 */
let realTransferData = null;

/**
 * 現実移籍の反映画面を読み込む。
 * 運営タブの loadSeasonAdmin から呼ばれる。
 */
async function loadRealTransfers() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  const searchBtn = document.getElementById('rt-search');
  if (!searchBtn.dataset.bound) {
    searchBtn.onclick = loadRealTransfers;
    document.getElementById('rt-owned').onchange = loadRealTransfers;
    document.getElementById('rt-apply').onclick = onApplyRealTransfers;
    document.getElementById('rt-keyword').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadRealTransfers();
    });
    searchBtn.dataset.bound = '1';
  }

  setLoading('rt-list');

  const res = await callApi('getRealTransferTargets', {
    season_id: seasonId,
    keyword: document.getElementById('rt-keyword').value.trim(),
    only_owned: document.getElementById('rt-owned').checked,
  });

  if (!res.ok) {
    setError('rt-list', '選手一覧の取得に失敗しました: ' + res.error);
    return;
  }

  realTransferData = res.data;
  renderRealTransferList();
}

/**
 * 選手一覧を描画する。
 *
 * 既に対象外の選手も表示する。誤って外した場合に気づけるようにするため。
 */
function renderRealTransferList() {
  const d = realTransferData;
  const box = document.getElementById('rt-list');

  if (d.players.length === 0) {
    box.innerHTML = '<p class="muted">該当する選手がいません。</p>';
    document.getElementById('rt-summary').innerHTML = '';
    document.getElementById('rt-apply').disabled = true;
    return;
  }

  const rows = d.players
    .map((p) => {
      if (!p.eligible) {
        return `
        <tr class="row-ineligible">
          <td><span class="muted">対象外</span></td>
          <td><span class="pos pos-${esc(p.position)}">${esc(p.position)}</span> ${esc(p.name)}</td>
          <td class="muted">${esc(p.real_club)}</td>
          <td class="muted">${esc(p.team_name || '—')}</td>
          <td class="num muted">—</td>
          <td>
            <button type="button" class="btn btn-secondary btn-sm rt-restore"
                    data-id="${esc(p.player_id)}">戻す</button>
          </td>
        </tr>`;
      }

      const comp = p.compensable
        ? formatMoney(p.compensation)
        : '<span class="muted">なし</span>';

      return `
      <tr>
        <td>
          <input type="checkbox" class="rt-check" data-id="${esc(p.player_id)}"
                 data-team="${esc(p.team_id)}" data-amount="${p.compensation}" />
        </td>
        <td><span class="pos pos-${esc(p.position)}">${esc(p.position)}</span> ${esc(p.name)}</td>
        <td class="muted">${esc(p.real_club)}</td>
        <td>${p.owned ? esc(p.team_name) : '<span class="muted">保有なし</span>'}</td>
        <td class="num">${comp}</td>
        <td class="muted">${esc(p.acquisition_type)}</td>
      </tr>`;
    })
    .join('');

  box.innerHTML = `
    <div class="table-wrap scroll-list">
      <table class="data-table">
        <thead>
          <tr>
            <th>選択</th><th>選手</th><th>実クラブ</th><th>保有チーム</th>
            <th class="num">補填金</th><th>獲得方法</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      補填金は獲得額 × ${Math.round(d.rate * 100)}%。
      オークション獲得と獲得額0の選手は補填の対象外です。
    </p>`;

  box.querySelectorAll('.rt-check').forEach((c) => {
    c.onchange = renderRealTransferSummary;
  });
  box.querySelectorAll('.rt-restore').forEach((b) => {
    b.onclick = () => onRestorePlayer(b.dataset.id);
  });

  renderRealTransferSummary();
}

/**
 * 選択内容から、補填の合計と各チームの残り人数を出す。
 *
 * 人数が squad_min を割るチームは警告する。
 * 反映してから気づくと、参加者に説明が必要になるため。
 */
function renderRealTransferSummary() {
  const d = realTransferData;
  const checked = [...document.querySelectorAll('.rt-check:checked')];
  const box = document.getElementById('rt-summary');

  document.getElementById('rt-apply').disabled = checked.length === 0;

  if (checked.length === 0) {
    box.innerHTML = '';
    return;
  }

  let total = 0;
  const lossByTeam = {};

  checked.forEach((c) => {
    total += Number(c.dataset.amount) || 0;
    const tid = c.dataset.team;
    if (tid) lossByTeam[tid] = (lossByTeam[tid] || 0) + 1;
  });

  const affected = d.teams
    .filter((t) => lossByTeam[t.team_id])
    .map((t) => {
      const after = t.squad - lossByTeam[t.team_id];
      const short = after < d.squad_min;
      return `
        <li>
          ${esc(t.team_name)}: ${t.squad} → <strong>${after}</strong> 名
          ${short ? '<span class="tag-ng">下限' + d.squad_min + '名を下回る</span>' : ''}
        </li>`;
    })
    .join('');

  const anyShort = d.teams.some(
    (t) => lossByTeam[t.team_id] && t.squad - lossByTeam[t.team_id] < d.squad_min
  );

  box.innerHTML = `
    <div class="${anyShort ? 'warn-box' : 'hint-box'}">
      <strong>${checked.length} 名を対象外にします。</strong>
      補填金の合計 ${esc(formatMoney(total))}
      <ul class="detail-grid-list">${affected || '<li class="muted">保有チームなし</li>'}</ul>
      <p class="muted note-sm">
        人数は翌シーズンの見込みです。今シーズンのスカッドは変わりません。
        ${anyShort
          ? '<strong>下限を割るチームがあります。</strong>移籍市場で補充が必要になることを伝えてください。'
          : ''}
      </p>
    </div>`;
}

/**
 * 選択した選手をまとめて対象外にする。
 */
async function onApplyRealTransfers() {
  const checked = [...document.querySelectorAll('.rt-check:checked')];
  if (checked.length === 0) return;

  const ids = checked.map((c) => c.dataset.id);
  const names = checked.map((c) => c.closest('tr').children[1].textContent.trim());

  const msg =
    ids.length + ' 名を大会の対象外にします。\n\n' +
    names.slice(0, 10).join('\n') +
    (names.length > 10 ? '\n...ほか ' + (names.length - 10) + ' 名' : '') +
    '\n\n補填金がこの場で計上されます。よろしいですか？';

  if (!confirm(msg)) return;

  const btn = document.getElementById('rt-apply');
  btn.disabled = true;
  setResult('rt-result', true, '反映中...');

  const res = await callApi('applyRealTransfers', {
    season_id: document.getElementById('sp-season').value,
    player_ids: ids,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('rt-result', false, '反映できません: ' + res.error);
    return;
  }

  setResult('rt-result', true, res.data.applied_count + ' 名を対象外にしました。');
  renderRealTransferReport(res.data);

  await loadRealTransfers();
}

/**
 * 反映結果を表示する。
 *
 * @param {Object} d applyRealTransfers のレスポンス
 */
function renderRealTransferReport(d) {
  const box = document.getElementById('rt-report');

  const comp = d.compensations.length
    ? '<ul class="detail-grid-list">' +
      d.compensations
        .map((c) =>
          '<li>' + esc(c.team_name) + ' ← ' + esc(c.name) + ' ' +
          esc(formatMoney(c.amount)) + '（獲得額 ' + esc(formatMoney(c.acquired_cost)) + '）</li>'
        )
        .join('') +
      '</ul>'
    : '<p class="muted">補填金の発生はありません。</p>';

  const skipped = d.skipped.length
    ? '<p class="muted note-sm">対象外にできなかった選手: ' +
      d.skipped.map((s) => esc((s.name || s.player_id) + '（' + s.reason + '）')).join(' / ') +
      '</p>'
    : '';

  box.innerHTML = `
    <h3 class="sub-head">反映結果</h3>
    <p>対象外にした選手: <strong>${d.applied_count} 名</strong>
       ／ 補填金の合計: <strong>${esc(formatMoney(d.total_amount))}</strong></p>
    ${comp}
    ${skipped}
    <p class="muted note-sm">
      この選手たちはシーズン終了処理のときにスカッドから外れます。
      今シーズンの試合には引き続き出場できます。
    </p>`;
}

/**
 * 誤って対象外にした選手を戻す。
 *
 * @param {string} playerId
 */
async function onRestorePlayer(playerId) {
  if (!confirm('この選手を大会の対象に戻します。\n\n補填金は取り消されません。よろしいですか？')) return;

  const res = await callApi('restorePlayerEligible', { player_id: playerId });

  if (!res.ok) {
    setResult('rt-result', false, '戻せません: ' + res.error);
    return;
  }

  setResult('rt-result', true, res.data.name + ' を対象に戻しました。補填金は残っています。');
  await loadRealTransfers();
}

// ---------------------------------------------------------------------------
// 画面: 補填の選択（参加者）
// ---------------------------------------------------------------------------

/** getMyClaims の結果 */
let myClaimData = null;

/**
 * 補填の選択画面を初期化する。
 */
async function renderClaims() {
  const seasons = await loadActiveSeasons();
  fillSelect('cl-season', seasons, 'season_id', 'name');

  const sel = document.getElementById('cl-season');

  // 主催者は代理で他チームの選択を入力できる
  const teamWrap = document.getElementById('cl-team-wrap');
  if (currentUser.role === 'organizer') {
    teamWrap.style.display = '';
    fillSelect('cl-team', (await loadTeams()).filter((t) => t.active), 'team_id', 'name');
  } else {
    teamWrap.style.display = 'none';
  }

  if (!sel.dataset.bound) {
    sel.onchange = loadMyClaims;
    document.getElementById('cl-team').onchange = loadMyClaims;
    sel.dataset.bound = '1';
  }

  await loadMyClaims();
}

/**
 * 自分（または選択したチーム）の請求を読み込む。
 */
async function loadMyClaims() {
  const seasonId = document.getElementById('cl-season').value;
  if (!seasonId) return;

  setLoading('cl-list');

  const payload = { season_id: seasonId };
  if (currentUser.role === 'organizer') {
    payload.team_id = document.getElementById('cl-team').value;
  }

  const res = await callApi('getMyClaims', payload);
  if (!res.ok) {
    setError('cl-list', '補填の情報を取得できませんでした: ' + res.error);
    return;
  }

  myClaimData = res.data;
  renderClaimStatus();
  renderClaimList();
}

/**
 * 期限と残件数を上部に出す。
 */
function renderClaimStatus() {
  const d = myClaimData;
  const box = document.getElementById('cl-status');

  if (d.claims.length === 0) {
    box.innerHTML = '';
    return;
  }

  const deadline = d.deadline
    ? new Date(d.deadline).toLocaleString('ja-JP')
    : '未設定';

  box.innerHTML = `
    <div class="${d.window_open ? 'hint-box' : 'warn-box'}">
      <strong>${esc(d.team_name)}</strong>
      ／ 選択期限: ${esc(deadline)}
      ／ 未選択 ${d.pending_count} 件
      <p class="muted note-sm">
        ${d.window_open
          ? '期限までに選んでください。選ばなかった場合は「' + esc(d.default_choice) + '」として扱われます。'
          : '<strong>選択期限を過ぎています。</strong>変更したい場合は主催者に連絡してください。'}
      </p>
    </div>`;
}

/**
 * 請求を1件ずつカードで出す。
 *
 * 選択肢が2つしかないので、ラジオではなくボタン2つにして
 * 「押したら決まる」ことが分かるようにする。
 */
function renderClaimList() {
  const d = myClaimData;
  const box = document.getElementById('cl-list');

  if (d.claims.length === 0) {
    box.innerHTML = '<p class="muted">補填の対象はありません。</p>';
    return;
  }

  const canEdit = (c) =>
    c.status !== '精算済' && c.status !== '無効' &&
    (d.window_open || currentUser.role === 'organizer');

  // 入れ替え候補は同じ現実クラブの選手ばかりなので、名前だけでは選びにくい。
  // ポジションの詳細・年齢・外国籍を並べて、誰なのか判る形にする
  const optionHtml = (c, selected) => {
    const meta = [];
    if (Number(c.age) > 0) meta.push(c.age + '歳');
    if (c.foreign) meta.push('△' + (c.nationality || '外国籍'));

    const label = (c.detail_position || c.position) + ' ' + c.name +
      (meta.length ? '（' + meta.join(' ') + '）' : '');

    return '<option value="' + esc(c.player_id) + '"' +
      (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
  };

  // 候補は「まだ誰も予約していない選手」なので、自分が選んだ相手は入っていない。
  // その1人を足して選択状態にしないと、選び直せないように見える
  const optionsFor = (claim) => {
    const picked = claim.replacement_id || '';
    const listed = d.candidates.some((c) => c.player_id === picked);

    const head = (picked && !listed)
      ? optionHtml({
          player_id: picked,
          name: claim.replacement_name || picked,
          position: '', detail_position: '', age: 0, foreign: false,
        }, true)
      : '';

    return head + d.candidates
      .map((c) => optionHtml(c, c.player_id === picked))
      .join('');
  };

  box.innerHTML = d.claims
    .map((c) => {
      const settled = c.status === '精算済';
      const chosen = c.choice !== '未選択';

      const state = settled
        ? '<span class="tag-ok">精算済（' + esc(c.choice) + '）</span>'
        : chosen
          ? '<span class="tag-ok">' + esc(c.choice) + ' で確定</span>'
          : '<span class="tag-wait">未選択</span>';

      // 獲得額0円の選手は払い戻す原資が無い。入れ替えだけを出す
      const swapArea = canEdit(c)
        ? `
          <div class="claim-actions">
            ${c.swap_only ? '' : `
            <button type="button" class="btn btn-primary btn-sm cl-refund" data-id="${esc(c.claim_id)}">
              払い戻し ${esc(formatMoney(c.refund_amount))}
            </button>
            <span class="muted">または</span>`}
            <select class="cl-swap-select" data-id="${esc(c.claim_id)}">
              <option value=""${c.replacement_id ? '' : ' selected'}>入れ替える選手を選択</option>
              ${optionsFor(c)}
            </select>
            <button type="button" class="btn btn-primary btn-sm cl-swap" data-id="${esc(c.claim_id)}">
              入れ替える
            </button>
          </div>`
        : '';

      return `
        <div class="card claim-card">
          <div class="claim-head">
            <strong><span class="pos pos-${esc(c.position)}">${esc(c.position)}</span>
              ${esc(c.player_name)}</strong>
            ${state}
          </div>
          <p class="muted note-sm">
            理由: ${esc(c.reason)}
            ${c.swap_only
              ? '／ 獲得額が0円のため、入れ替えのみ選べます'
              : '／ 獲得額 ' + esc(formatMoney(c.base_cost)) + ' × ' + Math.round(c.rate * 100) + '%'
                + ' ＝ 払い戻し ' + esc(formatMoney(c.refund_amount))}
            ${c.replacement_name ? '／ 入れ替え先: <strong>' + esc(c.replacement_name) + '</strong>' : ''}
          </p>
          ${swapArea}
        </div>`;
    })
    .join('');

  // 既に選んだ入れ替え先を選択状態にしておく
  d.claims.forEach((c) => {
    if (!c.replacement_id) return;
    const sel = box.querySelector('.cl-swap-select[data-id="' + c.claim_id + '"]');
    if (!sel) return;
    if (![...sel.options].some((o) => o.value === c.replacement_id)) {
      const opt = document.createElement('option');
      opt.value = c.replacement_id;
      opt.textContent = c.replacement_name;
      sel.appendChild(opt);
    }
    sel.value = c.replacement_id;
  });

  box.querySelectorAll('.cl-refund').forEach((b) => {
    b.onclick = () => onChooseClaim(b.dataset.id, '払い戻し');
  });
  box.querySelectorAll('.cl-swap').forEach((b) => {
    b.onclick = () => {
      const sel = box.querySelector('.cl-swap-select[data-id="' + b.dataset.id + '"]');
      onChooseClaim(b.dataset.id, '入れ替え', sel.value);
    };
  });
}

/**
 * 払い戻しか入れ替えかを送る。
 *
 * @param {string} claimId
 * @param {string} choice
 * @param {string} [replacementId]
 */
async function onChooseClaim(claimId, choice, replacementId) {
  if (choice === '入れ替え' && !replacementId) {
    alert('入れ替える選手を選んでください。');
    return;
  }

  // 主催者が代理で入力する場合は override を使う（期限後でも通る）
  const action = currentUser.role === 'organizer' ? 'overrideClaim' : 'chooseClaim';

  const res = await callApi(action, {
    claim_id: claimId,
    choice,
    replacement_player_id: replacementId || '',
  });

  if (!res.ok) {
    alert('選択できません: ' + res.error);
    return;
  }

  await loadMyClaims();
}

// ---------------------------------------------------------------------------
// 補填の請求と精算（主催者）
// ---------------------------------------------------------------------------

/**
 * 請求一覧と精算の画面を読み込む。
 */
async function loadClaimAdmin() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  const btn = document.getElementById('cs-settle');
  if (!btn.dataset.bound) {
    btn.onclick = onSettleClaims;
    document.getElementById('cs-save-deadline').onclick = onSaveClaimDeadline;
    btn.dataset.bound = '1';
  }

  setLoading('cs-list');

  const res = await callApi('listClaims', { season_id: seasonId });
  if (!res.ok) {
    setError('cs-list', '請求一覧を取得できませんでした: ' + res.error);
    return;
  }

  const d = res.data;

  // UTC の文字列を切り取ると9時間ずれた時刻が入り、そのまま保存すると
  // 期限が早まる（23:59 → 14:59 → 5:59 と起きた）。日本時間に直して入れる
  document.getElementById('cs-deadline').value = toDatetimeLocal(d.deadline);

  document.getElementById('cs-summary').innerHTML = `
    <div class="${d.window_open ? 'hint-box' : 'warn-box'}">
      未選択 <strong>${d.waiting}</strong> 件
      ／ 選択済み <strong>${d.fixed}</strong> 件
      ／ 精算済み <strong>${d.settled}</strong> 件
      <p class="muted note-sm">
        ${d.window_open
          ? '選択期限内です。期限を過ぎるまで精算はできません。'
          : '期限を過ぎています。精算を実行できます。'}
        未選択のまま精算すると「${esc(d.default_choice)}」として処理されます。
      </p>
    </div>`;

  document.getElementById('cs-settle').disabled = d.window_open || (d.waiting + d.fixed) === 0;

  const box = document.getElementById('cs-list');

  if (d.claims.length === 0) {
    box.innerHTML = '<p class="muted">補填の請求はありません。</p>';
    return;
  }

  const rows = d.claims
    .map((c) => `
      <tr>
        <td>${esc(c.team_name)}</td>
        <td>${esc(c.player_name)}</td>
        <td class="muted">${esc(c.reason)}</td>
        <td class="num">${esc(formatMoney(c.refund_amount))}</td>
        <td>${c.choice === '未選択'
          ? '<span class="tag-wait">未選択</span>'
          : esc(c.choice) + (c.replacement_name ? '（' + esc(c.replacement_name) + '）' : '')}</td>
        <td>${esc(c.status)}</td>
        <td>${c.status === '精算済'
          ? '<span class="muted">—</span>'
          : '<button type="button" class="btn btn-secondary btn-sm cs-void" data-id="' +
            esc(c.claim_id) + '">無効化</button>'}</td>
      </tr>`)
    .join('');

  box.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>チーム</th><th>選手</th><th>理由</th>
            <th class="num">払い戻し額</th><th>選択</th><th>状態</th><th>操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      参加者の代わりに選ぶ場合は「補填の選択」タブでチームを切り替えてください。期限後でも入力できます。
    </p>`;

  box.querySelectorAll('.cs-void').forEach((b) => {
    b.onclick = () => onVoidClaim(b.dataset.id);
  });
}

/**
 * 選択期限を保存する。
 */
async function onSaveClaimDeadline() {
  const seasonId = document.getElementById('sp-season').value;
  const seasons = await loadActiveSeasons();
  const season = seasons.find((s) => s.season_id === seasonId);
  if (!season) return;

  const btn = document.getElementById('cs-save-deadline');
  btn.disabled = true;
  setResult('cs-deadline-result', true, '保存中...');

  // upsertSeason は全項目を受け取るので、既存値を維持したまま期限だけ差し替える
  const res = await callApi('upsertSeason', {
    season_id: seasonId,
    name: season.name,
    status: season.status,
    leg_enabled: season.leg_enabled,
    window1_open_at: toDatetimeLocal(season.window1_open_at),
    window2_open_at: toDatetimeLocal(season.window2_open_at),
    claim_deadline_at: document.getElementById('cs-deadline').value,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('cs-deadline-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult('cs-deadline-result', true, '期限を保存しました。');
  cache.seasons = null;
  await loadSeasons(true);
  await loadClaimAdmin();
}

/**
 * 期限後の一括精算。
 */
async function onSettleClaims() {
  if (!confirm(
    '補填をまとめて精算します。\n\n' +
    '払い戻しは予算に入金され、入れ替えは選手がスカッドに加わります。\n' +
    '未選択の請求は既定の扱いになります。よろしいですか？'
  )) return;

  const btn = document.getElementById('cs-settle');
  btn.disabled = true;
  setResult('cs-result', true, '精算中...');

  const res = await callApi('settleClaims', {
    season_id: document.getElementById('sp-season').value,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('cs-result', false, '精算できません: ' + res.error);
    return;
  }

  setResult('cs-result', true, res.data.settled_count + ' 件を精算しました。');
  renderSettleReport(res.data);
  await loadClaimAdmin();
}

/**
 * 精算結果を表示する。
 *
 * @param {Object} d settleClaims のレスポンス
 */
function renderSettleReport(d) {
  const box = document.getElementById('cs-report');

  const list = (title, rows, fmt) =>
    rows.length
      ? '<div><h4 class="rank-title">' + esc(title) + '</h4><ul class="detail-grid-list">' +
        rows.map((r) => '<li>' + esc(fmt(r)) + '</li>').join('') + '</ul></div>'
      : '';

  box.innerHTML = `
    <h3 class="sub-head">精算の結果</h3>
    <p>払い戻しの合計: <strong>${esc(formatMoney(d.refund_total))}</strong></p>
    <div class="detail-grid">
      ${list('払い戻し', d.refunds, (r) => r.team_name + ' ' + r.player_name + ' ' + formatMoney(r.amount))}
      ${list('入れ替え', d.swaps, (r) => r.team_name + ' ' + r.lost_player + ' → ' + r.got_player)}
      ${list('払い戻しに変更', d.failed, (r) => r.team_name + ' ' + r.reason)}
    </div>`;
}

/**
 * 請求を無効にする。
 *
 * @param {string} claimId
 */
async function onVoidClaim(claimId) {
  if (!confirm('この請求を無効にします。補填は行われません。よろしいですか？')) return;

  const res = await callApi('voidClaim', { claim_id: claimId });

  if (!res.ok) {
    setResult('cs-result', false, '無効にできません: ' + res.error);
    return;
  }

  await loadClaimAdmin();
}

// ---------------------------------------------------------------------------
// 辞退・チーム変更（主催者）
// ---------------------------------------------------------------------------

/**
 * 辞退・チーム変更の画面を用意する。
 */
async function loadWithdraw() {
  const teams = (await loadTeams()).filter((t) => t.active);
  fillSelect('wd-team', teams, 'team_id', 'name', 'チームを選択');

  const kindSel = document.getElementById('wd-kind');
  if (!kindSel.dataset.bound) {
    kindSel.onchange = onWithdrawKindChange;
    document.getElementById('wd-submit').onclick = onSubmitWithdraw;
    kindSel.dataset.bound = '1';
  }

  await onWithdrawKindChange();
}

/**
 * 種別に応じて「変更後のクラブ」を出し入れする。
 */
async function onWithdrawKindChange() {
  const isChange = document.getElementById('wd-kind').value === 'チーム変更';
  document.getElementById('wd-club-wrap').style.display = isChange ? '' : 'none';

  if (!isChange) return;

  const res = await callApi('getSignupClubs', {});
  if (!res.ok) return;

  const opts = res.data.categories
    .map((cat) => {
      const items = res.data.clubs[cat]
        .map((c) => '<option value="' + esc(c.club_name) + '"' + (c.taken ? ' disabled' : '') + '>' +
          esc(c.taken ? c.club_name + '（' + c.taken_reason + '）' : c.club_name) + '</option>')
        .join('');
      return '<optgroup label="' + esc(cat) + '">' + items + '</optgroup>';
    })
    .join('');

  document.getElementById('wd-club').innerHTML =
    '<option value="">クラブを選択</option>' + opts;
}

/**
 * GM交代を実行する。オーナーだけを外し、スカッドと予算は残す。
 *
 * 辞退と違ってクラブは大会に残るので、選手が対象外になることも、
 * 他チームに補填が立つこともない。
 *
 * @param {string} teamId
 * @param {string} teamName
 */
async function onSubmitOwnerRelease(teamId, teamName) {
  const msg = teamName + ' のGMを外し、後任を募集する状態にします。\n\n' +
    '  ・スカッドと予算はそのまま残ります\n' +
    '  ・今のGMはこのチームを操作できなくなります\n' +
    '  ・参加登録でこのクラブが選べるようになります\n\n' +
    '後任の申請を承認するときに、引継ぎか完全新規かを選びます。よろしいですか？';

  if (!confirm(msg)) return;

  const btn = document.getElementById('wd-submit');
  btn.disabled = true;
  setResult('wd-result', true, '実行中...');

  const res = await callApi('releaseTeamOwner', { team_id: teamId });

  btn.disabled = false;

  if (!res.ok) {
    setResult('wd-result', false, '実行できません: ' + res.error);
    return;
  }

  setResult('wd-result', true, 'GM交代を反映しました。');
  document.getElementById('wd-report').innerHTML =
    '<div class="hint-box"><p><strong>' + esc(res.data.team_name) + '</strong> は後任待ちです。</p>' +
    '<p class="muted note-sm">' + esc(res.data.note) + '</p></div>';

  cache.teams = null;
  await loadTeams(true);
}

/**
 * 辞退・チーム変更を実行する。
 */
async function onSubmitWithdraw() {
  const teamId = document.getElementById('wd-team').value;
  const kind = document.getElementById('wd-kind').value;
  const newClub = document.getElementById('wd-club').value;

  if (!teamId) {
    setResult('wd-result', false, 'チームを選んでください。');
    return;
  }
  if (kind === 'チーム変更' && !newClub) {
    setResult('wd-result', false, '変更後のクラブを選んでください。');
    return;
  }

  const teamName = document.getElementById('wd-team')
    .selectedOptions[0].textContent;

  if (kind === 'GM交代') {
    await onSubmitOwnerRelease(teamId, teamName);
    return;
  }

  const msg = kind === '辞退'
    ? teamName + ' を大会から外します。\n\n' +
      'このクラブの選手は全員が大会の対象外になり、\n' +
      '保有している他チームには補填の請求が立ちます。\n\n取り消せません。よろしいですか？'
    : teamName + ' を ' + newClub + ' に変更します。\n\n' +
      '【完全リセット】新規参加者と同じ状態から始まります。\n' +
      '  ・スカッドは全員解散（移籍で獲得した選手も含む）\n' +
      '  ・予算は初期値に戻る\n' +
      '  ・プロテクト、エントリー、進行中の移籍申請は無効\n\n' +
      '変更前のクラブの選手は大会の対象外になり、\n' +
      '保有している他チームには補填の請求が立ちます。\n\n取り消せません。よろしいですか？';

  if (!confirm(msg)) return;

  const btn = document.getElementById('wd-submit');
  btn.disabled = true;
  setResult('wd-result', true, '実行中...');

  const res = await callApi('withdrawTeam', {
    season_id: document.getElementById('sp-season').value,
    team_id: teamId,
    kind,
    new_club: newClub,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('wd-result', false, '実行できません: ' + res.error);
    return;
  }

  const d = res.data;
  setResult('wd-result', true, d.kind + ' を反映しました。');

  const reset = d.reset
    ? `
      <p><strong>リセットの内容</strong></p>
      <ul class="detail-grid-list">
        <li>予算: ${esc(formatMoney(d.reset.budget_before))} → <strong>${esc(formatMoney(d.reset.budget_after))}</strong></li>
        <li>解除したプロテクト: ${d.reset.protections} 件</li>
        <li>取り消したエントリー: ${d.reset.entries} 件</li>
        <li>差し戻した移籍申請: ${d.reset.transfers} 件</li>
        <li>無効にした補填請求: ${d.reset.claims} 件</li>
      </ul>
      <p class="muted note-sm">
        新規参加者と同じ状態です。新しいクラブでエントリーし直してもらってください。
      </p>`
    : '';

  document.getElementById('wd-report').innerHTML = `
    <div class="hint-box">
      <strong>${esc(d.old_club)}</strong> が大会から外れました
      ${d.new_club ? '（新しいクラブ: <strong>' + esc(d.new_club) + '</strong>）' : ''}
      <ul class="detail-grid-list">
        <li>対象外になった選手: ${d.ineligible} 名</li>
        <li>スカッドから外れた選手: ${d.released} 名</li>
        <li>立った請求: ${d.claims.length} 件（払い戻しなら合計 ${esc(formatMoney(d.claim_total))}）</li>
      </ul>
      ${reset}
      <p class="muted note-sm">${esc(d.note)}</p>
    </div>`;

  cache.teams = null;
  await loadTeams(true);
  await loadSeasonAdmin();
}

// ---------------------------------------------------------------------------
// 画面: 日程（全ロール）
// ---------------------------------------------------------------------------

/**
 * 日程タブを初期化する。
 */
async function renderSchedule() {
  const seasons = await loadActiveSeasons();
  fillSelect('sd-season', seasons, 'season_id', 'name');

  const sel = document.getElementById('sd-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadScheduleView;
    sel.dataset.bound = '1';
  }

  await loadScheduleView();
}

/**
 * 選択中シーズンの日程を描画する。
 */
async function loadScheduleView() {
  const seasonId = document.getElementById('sd-season').value;
  if (!seasonId) return;

  setLoading('sd-list');

  const res = await callApi('getSeasonSchedule', { season_id: seasonId });
  if (!res.ok) {
    setError('sd-list', '日程を取得できませんでした: ' + res.error);
    return;
  }

  scheduleView = res.data;
  renderScheduleNext(res.data);
  renderScheduleFilter();
  applyScheduleFilter();
}

/** getSeasonSchedule の結果（絞り込みで使い回す） */
let scheduleView = null;

/** 選択中の分類。空文字はすべて */
let scheduleFilter = '';

/**
 * 分類の絞り込みボタンを出す。
 *
 * 予定が20件を超えると、目当ての締切を探すのに一覧を上から追うことになる。
 * 「プロテクトだけ」「監督だけ」に絞れれば、その1本だけを追える。
 *
 * 選択肢はサーバーが返した**実際に使われている分類だけ**。
 * 空の絞り込みが並んでも押す意味がない。
 */
function renderScheduleFilter() {
  const box = document.getElementById('sd-filter');
  const cats = (scheduleView && scheduleView.categories) || [];

  if (cats.length <= 1) {
    box.innerHTML = '';
    return;
  }

  const chip = (value, label) => {
    const on = scheduleFilter === value;
    return '<button type="button" class="chip' + (on ? ' chip-on' : '') +
      '" data-cat="' + esc(value) + '">' + esc(label) + '</button>';
  };

  box.innerHTML =
    '<div class="chip-row">' +
    chip('', 'すべて') +
    cats.map((c) => chip(c, c)).join('') +
    '</div>';

  box.querySelectorAll('.chip').forEach((b) => {
    b.onclick = () => {
      scheduleFilter = b.dataset.cat;
      renderScheduleFilter();
      applyScheduleFilter();
    };
  });
}

/**
 * 絞り込みを反映して一覧を描き直す。
 */
function applyScheduleFilter() {
  const d = scheduleView;
  if (!d) return;

  const items = scheduleFilter
    ? d.items.filter((i) => i.category === scheduleFilter)
    : d.items;

  const view = Object.assign({}, d, { items, count: items.length });

  document.getElementById('sd-list').innerHTML = scheduleFilter && items.length === 0
    ? '<p class="muted">「' + esc(scheduleFilter) + '」の予定はありません。</p>'
    : scheduleTableHtml(view, false);
}

/**
 * 「今日」と「次の予定」を上部に出す。
 *
 * 一覧を上から探させるより、まずここを見れば済むようにする。
 */
function renderScheduleNext(d) {
  const box = document.getElementById('sd-next');

  if (d.count === 0) {
    box.innerHTML = '';
    return;
  }

  const today = d.today_items.length
    ? '<li><strong>今日:</strong> ' +
      d.today_items.map((i) => esc(i.label)).join(' / ') + '</li>'
    : '';

  const next = d.next
    ? '<li><strong>次:</strong> ' + esc(d.next.date_label) +
      '（' + esc(d.next.weekday) + '） ' + esc(d.next.label) +
      ' — あと <strong>' + d.next.days_left + '</strong> 日</li>'
    : '<li class="muted">この先の予定はありません。</li>';

  const rest = d.upcoming.slice(1)
    .map((i) => '<li class="muted">' + esc(i.date_label) + '（' + esc(i.weekday) + '） ' +
      esc(i.label) + '</li>')
    .join('');

  box.innerHTML = `
    <div class="hint-box">
      <ul class="detail-grid-list">
        ${today}
        ${next}
        ${rest}
      </ul>
    </div>`;
}

/**
 * 日程表の HTML を作る。主催者向けは編集ボタンを付ける。
 *
 * 同じ日付が続く場合は2行目以降の日付欄を空にして、
 * 「その日にまとめて起きること」が見た目で分かるようにする。
 *
 * @param {Object} d getSeasonSchedule の結果
 * @param {boolean} editable
 * @returns {string} HTML
 */
function scheduleTableHtml(d, editable) {
  if (d.count === 0) {
    return '<p class="muted">日程はまだ作成されていません。</p>';
  }

  let prevDate = '';

  const rows = d.items
    .map((i) => {
      // date は時刻まで持つので、同じ日でも一致しない項目がある
      // （有料プロテクト開始は23:00）。表示用の日付で比べる
      const sameDay = i.date_label === prevDate;
      prevDate = i.date_label;

      const cls = [
        i.is_today ? 'row-today' : '',
        i.is_past ? 'row-past' : '',
        i.done ? 'row-done' : '',
      ].filter(Boolean).join(' ');

      const dateCell = sameDay
        ? '<td class="muted">〃</td>'
        : '<td><strong>' + esc(i.date_label) + '</strong>' +
          '<span class="muted">（' + esc(i.weekday) + '）</span></td>';

      const state = i.done
        ? '<span class="tag-ok">済</span>'
        : i.is_today
          ? '<span class="tag-wait">本日</span>'
          : i.is_past
            ? '<span class="muted">—</span>'
            : '<span class="muted">あと' + i.days_left + '日</span>';

      // 導出項目は SeasonSchedule に行が無いので編集も削除もできない
      const actions = editable
        ? (i.derived
          ? '<td><span class="muted">自動</span></td>'
          : `<td>
               <button type="button" class="btn btn-secondary btn-sm sd-edit"
                       data-id="${esc(i.schedule_id)}">編集</button>
               <button type="button" class="btn btn-secondary btn-sm sd-del"
                       data-id="${esc(i.schedule_id)}">削除</button>
             </td>`)
        : '';

      return `
        <tr class="${cls}">
          ${dateCell}
          <td>${esc(i.label)}${i.note ? '<br><span class="muted note-sm">' + esc(i.note) + '</span>' : ''}</td>
          <td>${state}</td>
          ${actions}
        </tr>`;
    })
    .join('');

  return `
    <div class="table-wrap">
      <table class="data-table schedule-table">
        <thead>
          <tr>
            <th>日付</th><th>予定</th><th>状況</th>${editable ? '<th>操作</th>' : ''}
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

// ---------------------------------------------------------------------------
// 日程表の管理（主催者）
// ---------------------------------------------------------------------------

/** getScheduleTemplate の結果 */
let scheduleTemplateRows = [];

/**
 * 運営タブの日程表セクションを読み込む。
 */
async function loadScheduleAdmin() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  const btn = document.getElementById('sg-generate');
  if (!btn.dataset.bound) {
    btn.onclick = onGenerateSchedule;
    document.getElementById('sg-add-item').onclick = () => onEditScheduleItem(null);
    document.getElementById('sg-template-add').onclick = onAddTemplateRow;
    document.getElementById('sg-template-save').onclick = onSaveTemplate;
    btn.dataset.bound = '1';
  }

  await Promise.all([loadAdminSchedule(), loadTemplateEditor()]);
}

/**
 * そのシーズンの日程を編集モードで描画する。
 */
async function loadAdminSchedule() {
  const seasonId = document.getElementById('sp-season').value;

  setLoading('sg-schedule');

  const res = await callApi('getSeasonSchedule', { season_id: seasonId });
  if (!res.ok) {
    setError('sg-schedule', '日程を取得できませんでした: ' + res.error);
    return;
  }

  const box = document.getElementById('sg-schedule');
  box.innerHTML = scheduleTableHtml(res.data, true);

  box.querySelectorAll('.sd-edit').forEach((b) => {
    const item = res.data.items.find((i) => i.schedule_id === b.dataset.id);
    b.onclick = () => onEditScheduleItem(item);
  });
  box.querySelectorAll('.sd-del').forEach((b) => {
    b.onclick = () => onDeleteScheduleItem(b.dataset.id);
  });
}

/**
 * 開幕日からひな型を展開する。
 */
async function onGenerateSchedule() {
  const seasonId = document.getElementById('sp-season').value;
  const date = document.getElementById('sg-open-date').value;
  const overwrite = document.getElementById('sg-overwrite').checked;

  if (!date) {
    setResult('sg-gen-result', false, 'リーグ戦の開幕日を入れてください。');
    return;
  }

  if (overwrite && !confirm(
    '既存の日程をすべて削除して作り直します。\n' +
    '個別に調整した内容も消えます。よろしいですか？'
  )) return;

  const btn = document.getElementById('sg-generate');
  btn.disabled = true;
  setResult('sg-gen-result', true, '作成中...');

  const res = await callApi('generateSchedule', {
    season_id: seasonId,
    opening_date: date,
    overwrite,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('sg-gen-result', false, res.error);
    return;
  }

  // 準備期間は開幕の23日前から始まる。開幕日が近すぎると締切が過去日になるので知らせる
  const past = res.data.past_count || 0;
  const mo = res.data.market_open || {};
  const fdt = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const synced = [
    mo.window1_open_at ? '第1次移籍市場の開幕 ' + fdt(mo.window1_open_at) : '',
    mo.window2_open_at ? '第2次移籍市場の開幕 ' + fdt(mo.window2_open_at) : '',
    res.data.claim_deadline ? '補填の選択期限 ' + fdt(res.data.claim_deadline) : '',
  ].filter(Boolean);
  setResult(
    'sg-gen-result', past === 0,
    res.data.count + ' 件の日程を作成しました。' +
    (synced.length ? ' シーズンに反映: ' + synced.join(' ／ ') + '。' : '') +
    (past > 0
      ? ' ただし ' + past + ' 件が過去の日付です。開幕日を後ろへずらすか、個別に編集してください。'
      : '')
  );
  document.getElementById('sg-overwrite').checked = false;
  await loadAdminSchedule();
}

/**
 * 予定を1件追加・編集する。
 *
 * @param {Object|null} item 既存の予定。null なら新規
 */
async function onEditScheduleItem(item) {
  const seasonId = document.getElementById('sp-season').value;

  const label = prompt('予定の名前', item ? item.label : '');
  if (label === null || !label.trim()) return;

  const date = prompt(
    '日付（YYYY-MM-DD）',
    item ? toDatetimeLocal(item.date).slice(0, 10) : ''
  );
  if (date === null || !date.trim()) return;

  const note = prompt('補足（任意）', item ? item.note : '');
  if (note === null) return;

  const res = await callApi('upsertScheduleItem', {
    schedule_id: item ? item.schedule_id : '',
    season_id: seasonId,
    date: date.trim(),
    label: label.trim(),
    note,
    sort_order: item ? item.sort_order : 999,
    done: item ? item.done : false,
  });

  if (!res.ok) {
    alert('保存できません: ' + res.error);
    return;
  }

  await loadAdminSchedule();
}

/**
 * 予定を1件削除する。
 *
 * @param {string} scheduleId
 */
async function onDeleteScheduleItem(scheduleId) {
  if (!confirm('この予定を削除します。よろしいですか？')) return;

  const res = await callApi('deleteScheduleItem', { schedule_id: scheduleId });
  if (!res.ok) {
    alert('削除できません: ' + res.error);
    return;
  }

  await loadAdminSchedule();
}

// ---------------------------------------------------------------------------
// ひな型の編集
// ---------------------------------------------------------------------------

/**
 * ひな型を読み込んで編集欄を作る。
 */
async function loadTemplateEditor() {
  const res = await callApi('getScheduleTemplate', {});
  if (!res.ok) {
    setResult('sg-template-result', false, 'ひな型を取得できませんでした: ' + res.error);
    return;
  }

  scheduleTemplateRows = res.data.rows;
  renderTemplateEditor();
}

/**
 * ひな型の編集欄を描く。
 *
 * 行の追加・削除は画面上だけで行い、「保存」で丸ごと差し替える。
 * 1行ずつ通信すると、並べ替え中の中途半端な状態が保存されてしまう。
 */
function renderTemplateEditor() {
  const rows = scheduleTemplateRows
    .map((r, i) => `
      <tr>
        <td><input type="number" class="tpl-offset" data-i="${i}" value="${r.day_offset}" step="1" /></td>
        <td><input type="text" class="tpl-label" data-i="${i}" value="${esc(r.label)}" /></td>
        <td><input type="text" class="tpl-note" data-i="${i}" value="${esc(r.note)}" /></td>
        <td><button type="button" class="btn btn-secondary btn-sm tpl-del" data-i="${i}">削除</button></td>
      </tr>`)
    .join('');

  document.getElementById('sg-template').innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:90px;">日数</th><th>予定</th><th>補足</th><th style="width:70px;">操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="muted note-sm">
      例: 開幕14日前なら <code>-14</code>、開幕当日なら <code>0</code>。
      同じ日数の行は上から順に並びます。
    </p>`;

  document.querySelectorAll('.tpl-del').forEach((b) => {
    b.onclick = () => {
      collectTemplateRows();
      scheduleTemplateRows.splice(Number(b.dataset.i), 1);
      renderTemplateEditor();
    };
  });
}

/**
 * 画面の入力値を scheduleTemplateRows に取り込む。
 */
function collectTemplateRows() {
  document.querySelectorAll('.tpl-offset').forEach((el) => {
    scheduleTemplateRows[el.dataset.i].day_offset = Number(el.value) || 0;
  });
  document.querySelectorAll('.tpl-label').forEach((el) => {
    scheduleTemplateRows[el.dataset.i].label = el.value;
  });
  document.querySelectorAll('.tpl-note').forEach((el) => {
    scheduleTemplateRows[el.dataset.i].note = el.value;
  });
}

/**
 * ひな型に空行を1つ足す。
 */
function onAddTemplateRow() {
  collectTemplateRows();
  scheduleTemplateRows.push({ day_offset: 0, label: '', note: '' });
  renderTemplateEditor();
}

/**
 * ひな型を保存する。
 */
async function onSaveTemplate() {
  collectTemplateRows();

  const rows = scheduleTemplateRows.filter((r) => r.label.trim());
  if (rows.length === 0) {
    setResult('sg-template-result', false, '少なくとも1件は必要です。');
    return;
  }

  const btn = document.getElementById('sg-template-save');
  btn.disabled = true;
  setResult('sg-template-result', true, '保存中...');

  const res = await callApi('saveScheduleTemplate', { rows });

  btn.disabled = false;

  if (!res.ok) {
    setResult('sg-template-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult(
    'sg-template-result', true,
    res.data.count + ' 件を保存しました。次に作成する日程から反映されます。'
  );
  await loadTemplateEditor();
}

// ---------------------------------------------------------------------------
// 画面: 使用監督の申告（参加者）
// ---------------------------------------------------------------------------

/** getManagerStatus の結果 */
let managerData = null;

/**
 * 使用監督タブを初期化する。
 */
async function renderManager() {
  const seasons = await loadActiveSeasons();
  fillSelect('mg-season', seasons, 'season_id', 'name');

  const wrap = document.getElementById('mg-team-wrap');
  if (currentUser.role === 'organizer') {
    wrap.style.display = '';
    fillSelect('mg-team', (await loadTeams()).filter((t) => t.active), 'team_id', 'name');
  } else {
    wrap.style.display = 'none';
  }

  const sel = document.getElementById('mg-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadManagerStatus;
    document.getElementById('mg-team').onchange = loadManagerStatus;
    document.getElementById('mg-category').onchange = renderManagerSelect;
    document.getElementById('mg-submit').onclick = onDeclareManager;
    sel.dataset.bound = '1';
  }

  await loadManagerStatus();
}

/**
 * 監督の選択肢と自分の申告状況を読み込む。
 */
async function loadManagerStatus() {
  const seasonId = document.getElementById('mg-season').value;
  if (!seasonId) return;

  setLoading('mg-list');

  const payload = { season_id: seasonId };
  if (currentUser.role === 'organizer') {
    payload.team_id = document.getElementById('mg-team').value;
  }

  const res = await callApi('getManagerStatus', payload);
  if (!res.ok) {
    setError('mg-list', '監督の情報を取得できませんでした: ' + res.error);
    return;
  }

  managerData = res.data;
  renderManagerStatus();
  renderManagerList();
}

/**
 * 受付状態と自分の申告を上部に出す。
 */
function renderManagerStatus() {
  const d = managerData;
  const box = document.getElementById('mg-status');
  const form = document.getElementById('mg-form');

  // 確定済みなら申告フォームを閉じる
  const fixed = d.my_pick && d.my_pick.status === '確定';
  form.style.display = d.open && !fixed ? '' : 'none';

  if (!d.open) {
    box.innerHTML = `
      <div class="warn-box">
        <strong>現在は使用監督の申告を受け付けていません。</strong>
        <p class="muted note-sm">受付が始まると、ここから申告できるようになります。</p>
      </div>`;
    if (d.my_pick) box.innerHTML += myManagerPickHtml(d);
    return;
  }

  const rule = d.first_come
    ? '<strong>第二次は先着順です。</strong>申告した時点で確定し、あとから変更できません。'
    : '<strong>第一次は締切まで他チームの申告が見えません。</strong>' +
      '締切後に主催者が抽選し、重複した監督だけ当選者を決めます。締切までは何度でも変更できます。';

  box.innerHTML = `
    <div class="hint-box">
      <strong>${esc(d.team_name)}</strong> ／ 受付: ${esc(d.round_label)}
      ／ 空き ${d.available} / ${d.total} 人
      <p class="muted note-sm">${rule}</p>
    </div>
    ${myManagerPickHtml(d)}`;
}

/**
 * 自分の申告状況の表示。
 *
 * @param {Object} d
 * @returns {string} HTML
 */
function myManagerPickHtml(d) {
  if (!d.my_pick) {
    return '<p class="muted">まだ申告していません。</p>';
  }

  const all = [].concat(...d.categories.map((c) => d.managers[c]));
  const m = all.find((x) => x.manager_id === d.my_pick.manager_id);
  const name = m ? m.name + '（' + m.club + '）' : d.my_pick.manager_id;

  const tag = {
    確定: '<span class="tag-ok">確定</span>',
    申告中: '<span class="tag-wait">申告中</span>',
    落選: '<span class="tag-ng">落選</span>',
  }[d.my_pick.status] || esc(d.my_pick.status);

  return `<p>あなたの申告: <strong>${esc(name)}</strong> ${tag}</p>`;
}

/**
 * カテゴリのプルダウンを作り、監督の選択肢を描く。
 */
function renderManagerList() {
  const d = managerData;

  const catSel = document.getElementById('mg-category');
  const keep = catSel.value;
  catSel.innerHTML = d.categories
    .map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>')
    .join('');
  if (d.categories.indexOf(keep) !== -1) catSel.value = keep;

  renderManagerSelect();

  // 確定済みの一覧（第二次以降は誰がどの監督か見える）
  const fixedList = [].concat(...d.categories.map((c) => d.managers[c]))
    .filter((m) => m.taken);

  const box = document.getElementById('mg-list');

  if (fixedList.length === 0) {
    box.innerHTML = '<p class="muted note-sm">確定した監督はまだいません。</p>';
    return;
  }

  box.innerHTML = `
    <h3 class="sub-head">確定した監督</h3>
    <p class="muted note-sm">
      1人の監督は <strong>${managerData.max_teams}</strong> チームまで使えます。
    </p>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>監督</th><th>クラブ</th><th>チーム</th></tr></thead>
        <tbody>
          ${fixedList.map((m) => `
            <tr${m.is_mine ? ' class="row-today"' : ''}>
              <td>${esc(m.name)}</td>
              <td class="muted">${esc(m.club)}</td>
              <td>${esc(m.taken_by)}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

/**
 * 選択中カテゴリの監督でプルダウンを組み直す。
 *
 * 埋まっている監督は選択肢に残したうえで無効にする。
 * 消してしまうと「なぜ選べないのか」が分からない。
 */
function renderManagerSelect() {
  const d = managerData;
  const cat = document.getElementById('mg-category').value;
  const list = (d.managers && d.managers[cat]) || [];
  const sel = document.getElementById('mg-select');

  sel.innerHTML =
    '<option value="">監督を選択</option>' +
    list
      .map((m) => {
        // 同じ監督は上限まで使える。残り枠を出さないと
        // 「使われているのに選べる」理由が分からない
        const label = m.taken
          ? m.name + '（' + m.club + '・満枠 ' + m.taken_by + '）'
          : m.used > 0
            ? m.name + '（' + m.club + '・残り' + m.remaining + '枠 使用中: ' + m.taken_by + '）'
            : m.name + '（' + m.club + '）';
        const selected = d.my_pick && d.my_pick.manager_id === m.manager_id;
        return '<option value="' + esc(m.manager_id) + '"' +
          (m.taken && !m.is_mine ? ' disabled' : '') +
          (selected ? ' selected' : '') +
          '>' + esc(label) + '</option>';
      })
      .join('');
}

/**
 * 使用監督を申告する。
 */
async function onDeclareManager() {
  const managerId = document.getElementById('mg-select').value;
  if (!managerId) {
    setResult('mg-result', false, '監督を選んでください。');
    return;
  }

  if (managerData.first_come &&
      !confirm('第二次は先着順です。\n申告するとその場で確定し、あとから変更できません。\n\nよろしいですか？')) {
    return;
  }

  const btn = document.getElementById('mg-submit');
  btn.disabled = true;
  setResult('mg-result', true, '申告中...');

  const payload = {
    season_id: document.getElementById('mg-season').value,
    manager_id: managerId,
  };
  if (currentUser.role === 'organizer') {
    payload.team_id = document.getElementById('mg-team').value;
  }

  const res = await callApi('declareManager', payload);
  btn.disabled = false;

  if (!res.ok) {
    setResult('mg-result', false, res.error);
    return;
  }

  setResult(
    'mg-result', true,
    res.data.manager_name + ' を申告しました（' + res.data.status + '）。'
  );
  await loadManagerStatus();
}

// ---------------------------------------------------------------------------
// 使用監督の受付（主催者）
// ---------------------------------------------------------------------------

/** listManagers の結果 */
let managerMasterRows = [];

/**
 * 運営タブの監督セクションを読み込む。
 */
async function loadManagerAdmin() {
  const btn = document.getElementById('mr-save-round');
  if (!btn.dataset.bound) {
    btn.onclick = onSaveManagerRound;
    document.getElementById('mr-draw').onclick = onDrawManagers;
    document.getElementById('mr-master-save').onclick = onSaveManagerMaster;
    btn.dataset.bound = '1';
  }

  await Promise.all([loadManagerPicks(), loadManagerMaster()]);
}

/**
 * 申告の一覧を描画する。
 */
async function loadManagerPicks() {
  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  setLoading('mr-list');

  const res = await callApi('listManagerPicks', { season_id: seasonId });
  if (!res.ok) {
    setError('mr-list', '申告一覧を取得できませんでした: ' + res.error);
    return;
  }

  const d = res.data;
  document.getElementById('mr-round').value = String(d.round);

  const dupes = d.duplicates.length
    ? '<p><strong>抽選が必要な監督:</strong></p><ul class="detail-grid-list">' +
      d.duplicates
        .map((x) => '<li>' + esc(x.manager_name) + ' — ' + esc(x.teams.join(' / ')) + '</li>')
        .join('') + '</ul>'
    : '<p class="muted note-sm">上限を超えた重複はありません。抽選なしで全員確定します。</p>';

  const undeclared = d.undeclared.length
    ? '<p class="muted note-sm">未申告: ' +
      d.undeclared.map((t) => esc(t.team_name)).join(' / ') + '</p>'
    : '<p class="muted note-sm">全チームが申告済みです。</p>';

  document.getElementById('mr-summary').innerHTML = `
    <div class="${d.duplicates.length ? 'warn-box' : 'hint-box'}">
      申告中 <strong>${d.declared}</strong> 件 ／ 確定 <strong>${d.fixed}</strong> 件
      ${dupes}
      ${undeclared}
    </div>`;

  document.getElementById('mr-draw').disabled = d.declared === 0;

  const box = document.getElementById('mr-list');

  if (d.picks.length === 0) {
    box.innerHTML = '<p class="muted">まだ申告がありません。</p>';
    return;
  }

  box.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>チーム</th><th>監督</th><th>クラブ</th><th>回</th><th>状態</th><th>操作</th></tr>
        </thead>
        <tbody>
          ${d.picks.map((p) => `
            <tr>
              <td>${esc(p.team_name)}</td>
              <td>${esc(p.manager_name)}</td>
              <td class="muted">${esc(p.club)}</td>
              <td class="num">${p.round}</td>
              <td>${esc(p.status)}</td>
              <td>
                <button type="button" class="btn btn-secondary btn-sm mr-clear"
                        data-id="${esc(p.pick_id)}">取消</button>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  box.querySelectorAll('.mr-clear').forEach((b) => {
    b.onclick = () => onClearManagerPick(b.dataset.id);
  });
}

/**
 * 受付状態を保存する。
 */
async function onSaveManagerRound() {
  const round = Number(document.getElementById('mr-round').value);

  const btn = document.getElementById('mr-save-round');
  btn.disabled = true;
  setResult('mr-result', true, '保存中...');

  const res = await callApi('setManagerRound', { round });
  btn.disabled = false;

  if (!res.ok) {
    setResult('mr-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult('mr-result', true, '受付を「' + res.data.label + '」にしました。');
  await loadManagerPicks();
}

/**
 * 第一次の抽選を実行する。
 */
async function onDrawManagers() {
  if (!confirm(
    '第一次の抽選を実行します。\n\n' +
    '重複した監督は無作為に1チームが選ばれ、他は落選になります。\n' +
    '重複していない申告はそのまま確定します。\n\n取り消せません。よろしいですか？'
  )) return;

  const btn = document.getElementById('mr-draw');
  btn.disabled = true;
  setResult('mr-result', true, '抽選中...');

  const res = await callApi('drawManagers', {
    season_id: document.getElementById('sp-season').value,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('mr-result', false, '抽選できません: ' + res.error);
    return;
  }

  const d = res.data;
  setResult('mr-result', true, d.fixed_count + ' 件が確定しました。');

  const lots = d.lotteries.length
    ? '<h4 class="rank-title">抽選の結果</h4><ul class="detail-grid-list">' +
      d.lotteries
        .map((l) =>
          '<li>' + esc(l.manager_name) + '：' + esc(l.entries.join(' / ')) +
          ' → <strong>' + esc(l.winners.join(' / ')) + '</strong> が当選' +
          '（落選: ' + esc(l.losers.join(' / ')) + '）</li>')
        .join('') + '</ul>'
    : '<p class="muted">抽選が必要な重複はありませんでした。</p>';

  document.getElementById('mr-report').innerHTML = `
    <h3 class="sub-head">抽選の結果</h3>
    <p>確定 <strong>${d.fixed_count}</strong> 件 ／ 落選 <strong>${d.lost_count}</strong> 件</p>
    ${lots}
    <p class="muted note-sm">${esc(d.note)}</p>`;

  await loadManagerPicks();
}

/**
 * 申告を取り消す。
 *
 * @param {string} pickId
 */
async function onClearManagerPick(pickId) {
  if (!confirm('この申告を取り消します。監督は空きに戻ります。よろしいですか？')) return;

  const res = await callApi('clearManagerPick', { pick_id: pickId });
  if (!res.ok) {
    setResult('mr-result', false, '取り消せません: ' + res.error);
    return;
  }

  await loadManagerPicks();
}

/**
 * 監督マスタを読み込んで編集欄を作る。
 */
async function loadManagerMaster() {
  const res = await callApi('listManagers', {});
  if (!res.ok) {
    setResult('mr-master-result', false, 'マスタを取得できませんでした: ' + res.error);
    return;
  }

  managerMasterRows = res.data.managers;

  const rows = managerMasterRows
    .map((m, i) => `
      <tr>
        <td class="muted">${esc(m.category)}</td>
        <td>${esc(m.club)}</td>
        <td><input type="text" class="mgm-name" data-i="${i}" value="${esc(m.name)}"
                   placeholder="監督名" /></td>
        <td>
          <label class="check-label">
            <input type="checkbox" class="mgm-active" data-i="${i}" ${m.active ? 'checked' : ''} />
            使う
          </label>
        </td>
      </tr>`)
    .join('');

  document.getElementById('mr-master').innerHTML = `
    <p class="muted note-sm">
      名前が未入力: <strong>${res.data.unnamed}</strong> / ${res.data.total} クラブ
    </p>
    <div class="table-wrap scroll-list">
      <table class="data-table">
        <thead><tr><th>区分</th><th>クラブ</th><th>監督名</th><th>選択肢</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/**
 * 監督名をまとめて保存する。
 *
 * 変更のあった行だけ送る。40行を毎回全部送ると通信が重いため。
 */
async function onSaveManagerMaster() {
  const changed = [];

  document.querySelectorAll('.mgm-name').forEach((el) => {
    const i = Number(el.dataset.i);
    const row = managerMasterRows[i];
    const active = document.querySelector('.mgm-active[data-i="' + i + '"]').checked;

    if (el.value.trim() === row.name && active === row.active) return;
    changed.push({ ...row, name: el.value.trim(), active });
  });

  if (changed.length === 0) {
    setResult('mr-master-result', true, '変更はありません。');
    return;
  }

  const btn = document.getElementById('mr-master-save');
  btn.disabled = true;
  setResult('mr-master-result', true, changed.length + ' 件を保存中...');

  let failed = 0;
  for (const m of changed) {
    // 名前が空のまま「使う」にすると選択肢に出ないので、そのまま送って構わない
    const res = await callApi('upsertManager', {
      manager_id: m.manager_id,
      name: m.name || '（未定）',
      club: m.club,
      category: m.category,
      active: m.active,
    });
    if (!res.ok) failed++;
  }

  btn.disabled = false;

  setResult(
    'mr-master-result',
    failed === 0,
    failed === 0
      ? changed.length + ' 件を保存しました。'
      : failed + ' 件の保存に失敗しました。'
  );

  await loadManagerMaster();
}

// ---------------------------------------------------------------------------
// 画面: スポンサー契約（参加者）
// ---------------------------------------------------------------------------

/** getSponsorOptions の結果 */
let sponsorData = null;

/**
 * スポンサータブを初期化する。
 */
async function renderSponsor() {
  const seasons = await loadActiveSeasons();
  fillSelect('sn-season', seasons, 'season_id', 'name');

  const wrap = document.getElementById('sn-team-wrap');
  if (currentUser.role === 'organizer') {
    wrap.style.display = '';
    fillSelect('sn-team', (await loadTeams()).filter((t) => t.active), 'team_id', 'name');
  } else {
    wrap.style.display = 'none';
  }

  const sel = document.getElementById('sn-season');
  if (!sel.dataset.bound) {
    sel.onchange = loadSponsorOptions;
    document.getElementById('sn-team').onchange = loadSponsorOptions;
    sel.dataset.bound = '1';
  }

  await loadSponsorOptions();
}

/**
 * スポンサー一覧と自分の契約を読み込む。
 */
async function loadSponsorOptions() {
  const seasonId = document.getElementById('sn-season').value;
  if (!seasonId) return;

  setLoading('sn-list');

  const payload = { season_id: seasonId };
  if (currentUser.role === 'organizer') {
    payload.team_id = document.getElementById('sn-team').value;
  }

  const res = await callApi('getSponsorOptions', payload);
  if (!res.ok) {
    setError('sn-list', 'スポンサーの情報を取得できませんでした: ' + res.error);
    return;
  }

  sponsorData = res.data;
  renderSponsorStatus();
  renderSponsorList();
}

/**
 * 受付状態と自分の契約を上部に出す。
 */
function renderSponsorStatus() {
  const d = sponsorData;
  const box = document.getElementById('sn-status');

  const mine = d.my_contract
    ? `
      <p>
        現在の契約: <strong>${esc(d.my_contract.sponsor_name)}</strong>
        （契約金 ${esc(formatMoney(d.my_contract.contract_fee))}
        ／ ${esc(d.my_contract.quota_label)}
        ／ 未達なら ${esc(formatMoney(d.my_contract.penalty))}）
        ${d.my_contract.result !== '未判定'
          ? '<span class="' + (d.my_contract.result === '達成' ? 'tag-ok' : 'tag-ng') + '">' +
            esc(d.my_contract.result) + '</span>'
          : ''}
      </p>`
    : '<p class="muted">まだ契約していません。</p>';

  box.innerHTML = `
    <div class="${d.open ? 'hint-box' : 'warn-box'}">
      <strong>${esc(d.team_name)}</strong>
      ${d.open
        ? '／ 契約を受け付けています。締切までは何度でも変更できます。'
        : '／ <strong>受付期間外です。</strong>変更が必要な場合は主催者に連絡してください。'}
      ${mine}
    </div>`;
}

/**
 * スポンサーをカードで並べる。
 *
 * 契約金・ノルマ・罰金を同じ大きさで並べる。
 * 契約金だけが目立つと、罰金を見落としたまま選んでしまう。
 */
function renderSponsorList() {
  const d = sponsorData;
  const box = document.getElementById('sn-list');

  if (d.sponsors.length === 0) {
    box.innerHTML = '<p class="muted">このシーズンのスポンサーはまだ設定されていません。</p>';
    return;
  }

  const settled = d.my_contract && d.my_contract.result !== '未判定';
  const canChoose = (d.open || currentUser.role === 'organizer') && !settled;

  box.innerHTML = d.sponsors
    .map((s) => `
      <div class="card sponsor-card${s.is_mine ? ' sponsor-mine' : ''}${s.unlocked ? '' : ' sponsor-locked'}">
        <div class="claim-head">
          <strong>${esc(s.name)}</strong>
          ${s.is_mine ? '<span class="tag-ok">契約中</span>' : ''}
          ${s.unlocked ? '' : '<span class="tag-ng">条件未達</span>'}
        </div>
        <div class="sponsor-terms">
          <div>
            <span class="stat-label">契約金</span>
            <span class="stat-value stat-sm">${esc(formatMoney(s.contract_fee))}</span>
          </div>
          <div>
            <span class="stat-label">ノルマ</span>
            <span class="stat-value stat-sm">${esc(s.quota_label)}</span>
          </div>
          <div>
            <span class="stat-label">未達の罰金</span>
            <span class="stat-value stat-sm">${s.penalty > 0 ? esc(formatMoney(s.penalty)) : 'なし'}</span>
          </div>
        </div>
        ${s.penalty_release
          ? '<p class="note-sm text-ng">未達の場合、<strong>チーム内得点王をフリー放出</strong>し、翌シーズンのオークションに回します。</p>'
          : ''}
        ${s.unlock_label
          ? '<p class="note-sm' + (s.unlocked ? ' muted' : ' text-ng') + '">解放条件: ' +
            esc(s.unlock_label) +
            (s.unlocked ? '' : '（' + esc(s.unlock_reason) + '）') + '</p>'
          : ''}
        ${s.note ? '<p class="muted note-sm">' + esc(s.note) + '</p>' : ''}
        <p class="muted note-sm">契約中のチーム: ${s.contracted} 件</p>
        ${canChoose && !s.is_mine && s.unlocked
          ? '<button type="button" class="btn btn-primary btn-sm sn-choose" data-id="' +
            esc(s.sponsor_id) + '">このスポンサーと契約</button>'
          : ''}
        ${canChoose && !s.is_mine && !s.unlocked
          ? '<p class="muted note-sm">条件を満たすと選べるようになります。</p>'
          : ''}
      </div>`)
    .join('');

  box.querySelectorAll('.sn-choose').forEach((b) => {
    b.onclick = () => onChooseSponsor(b.dataset.id);
  });
}

/**
 * スポンサーと契約する。
 *
 * @param {string} sponsorId
 */
async function onChooseSponsor(sponsorId) {
  const d = sponsorData;
  const s = d.sponsors.find((x) => x.sponsor_id === sponsorId);
  if (!s) return;

  const msg =
    esc(s.name) + ' と契約します。\n\n' +
    '契約金 ' + formatMoney(s.contract_fee) + ' がすぐに予算へ入ります。\n' +
    'ノルマ: ' + s.quota_label + '\n' +
    (s.penalty > 0
      ? '未達の場合、シーズン終了時に ' + formatMoney(s.penalty) + ' が引かれます。\n'
      : '') +
    (s.penalty_release
      ? '未達の場合、チーム内得点王をフリー放出し、翌シーズンのオークションに回します。\n'
      : '') +
    (d.my_contract ? '\n現在の契約は解除され、契約金は返金されます。\n' : '') +
    '\nよろしいですか？';

  if (!confirm(msg)) return;

  const payload = {
    season_id: document.getElementById('sn-season').value,
    sponsor_id: sponsorId,
  };
  if (currentUser.role === 'organizer') {
    payload.team_id = document.getElementById('sn-team').value;
  }

  const res = await callApi('chooseSponsor', payload);
  if (!res.ok) {
    alert('契約できません: ' + res.error);
    return;
  }

  await loadSponsorOptions();
}

// ---------------------------------------------------------------------------
// スポンサーの設定（主催者）
// ---------------------------------------------------------------------------

/**
 * 運営タブのスポンサーセクションを読み込む。
 */
async function loadSponsorAdmin() {
  const btn = document.getElementById('sa-save-open');
  if (!btn.dataset.bound) {
    btn.onclick = onSaveSponsorOpen;
    document.getElementById('sa-add').onclick = () => onEditSponsor(null);
    document.getElementById('sa-copy').onclick = onCopySponsors;
    btn.dataset.bound = '1';
  }

  const seasonId = document.getElementById('sp-season').value;
  if (!seasonId) return;

  // 複製元の候補は自分以外のシーズン
  const seasons = (await loadActiveSeasons()).filter((s) => s.season_id !== seasonId);
  fillSelect('sa-copy-from', seasons, 'season_id', 'name', '複製元を選択');

  setLoading('sa-list');

  const res = await callApi('listSponsors', { season_id: seasonId });
  if (!res.ok) {
    setError('sa-list', 'スポンサーを取得できませんでした: ' + res.error);
    return;
  }

  const d = res.data;
  // 解放条件の「判定するシーズン」の選択肢は GAS が unlock_season_options で返す。
  // 以前は進行中のシーズンだけを並べていたため、今のシーズンしか選べなかった
  sponsorAdminData = d;

  document.getElementById('sa-open').checked = d.open;

  document.getElementById('sa-summary').innerHTML = `
    <div class="${d.uncontracted.length ? 'warn-box' : 'hint-box'}">
      スポンサー <strong>${d.sponsors.length}</strong> 社
      ／ 契約済み <strong>${d.contracts.length}</strong> チーム
      ${d.uncontracted.length
        ? '<p class="muted note-sm">未契約: ' +
          d.uncontracted.map((t) => esc(t.team_name)).join(' / ') + '</p>'
        : '<p class="muted note-sm">全チームが契約済みです。</p>'}
    </div>`;

  renderSponsorAdminList(d);
  renderSponsorContracts(d);
}

/**
 * スポンサー一覧（主催者）を描く。
 *
 * @param {Object} d listSponsors の結果
 */
function renderSponsorAdminList(d) {
  const box = document.getElementById('sa-list');

  if (d.sponsors.length === 0) {
    box.innerHTML = '<p class="muted">まだスポンサーがありません。</p>';
    return;
  }

  box.innerHTML = `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>スポンサー</th><th class="num">契約金</th><th>ノルマ</th>
            <th class="num">罰金</th><th>解放条件</th><th>契約チーム</th><th>使う</th><th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${d.sponsors.map((s) => `
            <tr${s.active ? '' : ' class="row-inactive"'}>
              <td>${esc(s.name)}${s.note ? '<br><span class="muted note-sm">' + esc(s.note) + '</span>' : ''}</td>
              <td class="num">${esc(formatMoney(s.contract_fee))}</td>
              <td>${esc(s.quota_label)}</td>
              <td class="num">${s.penalty > 0 ? esc(formatMoney(s.penalty)) : '—'}${s.penalty_release
                ? '<br><span class="note-sm text-ng">＋主力放出</span>' : ''}</td>
              <td class="muted">${s.unlock_label
                ? esc(s.unlock_label) +
                  (s.unlock_type === '指定'
                    ? '<br><span class="note-sm">' + s.unlock_teams.length + 'チームに解放</span>'
                    : '')
                : '—'}</td>
              <td class="muted">${s.teams.length ? esc(s.teams.join(' / ')) : '—'}</td>
              <td>${s.active ? '○' : '×'}</td>
              <td>
                <button type="button" class="btn btn-secondary btn-sm sa-edit"
                        data-id="${esc(s.sponsor_id)}">編集</button>
                <button type="button" class="btn btn-secondary btn-sm sa-del"
                        data-id="${esc(s.sponsor_id)}">削除</button>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  box.querySelectorAll('.sa-edit').forEach((b) => {
    b.onclick = () => onEditSponsor(d.sponsors.find((s) => s.sponsor_id === b.dataset.id));
  });
  box.querySelectorAll('.sa-del').forEach((b) => {
    b.onclick = () => onDeleteSponsor(b.dataset.id);
  });
}

/**
 * 契約状況を出す。判定済みなら結果も出す。
 *
 * @param {Object} d
 */
function renderSponsorContracts(d) {
  const box = document.getElementById('sa-contracts');

  if (d.contracts.length === 0) {
    box.innerHTML = '';
    return;
  }

  box.innerHTML = `
    <h3 class="sub-head">契約状況</h3>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>チーム</th><th>スポンサー</th><th class="num">契約金</th><th>結果</th><th class="num">罰金</th><th>操作</th></tr>
        </thead>
        <tbody>
          ${d.contracts.map((c) => `
            <tr>
              <td>${esc(c.team_name)}</td>
              <td>${esc(c.sponsor_name)}<br><span class="muted note-sm">${esc(c.quota_label)}</span></td>
              <td class="num">${esc(formatMoney(c.contract_fee))}</td>
              <td>${c.result === '未判定'
                ? '<span class="muted">未判定</span>'
                : '<span class="' + (c.result === '達成' ? 'tag-ok' : 'tag-ng') + '">' + esc(c.result) + '</span>'}</td>
              <td class="num">${c.penalty_paid > 0 ? '−' + esc(formatMoney(c.penalty_paid)) : '—'}</td>
              <td>${c.result === '未判定'
                ? '<button type="button" class="btn btn-secondary btn-sm sa-clear" data-id="' +
                  esc(c.contract_id) + '">取消</button>'
                : '<span class="muted">—</span>'}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
    <p class="muted note-sm">
      ノルマの判定はシーズン終了処理で自動的に行われ、未達なら罰金が引かれます。
    </p>`;

  box.querySelectorAll('.sa-clear').forEach((b) => {
    b.onclick = () => onClearTeamSponsor(b.dataset.id);
  });
}

/**
 * 受付状態を保存する。
 */
async function onSaveSponsorOpen() {
  const open = document.getElementById('sa-open').checked;

  const btn = document.getElementById('sa-save-open');
  btn.disabled = true;
  setResult('sa-open-result', true, '保存中...');

  const res = await callApi('setSponsorOpen', { open });
  btn.disabled = false;

  if (!res.ok) {
    setResult('sa-open-result', false, '保存できません: ' + res.error);
    return;
  }

  setResult('sa-open-result', true, open ? '受付中にしました。' : '受付を停止しました。');
}

/** listSponsors の結果（設定フォームで使い回す） */
let sponsorAdminData = null;

/**
 * スポンサーの追加・編集フォームを出す。
 *
 * 項目が10近くあるので、prompt を連打させると
 * 途中で間違えたときに最初からやり直しになる。
 * 1枚のフォームにまとめて、保存前に全体を見直せるようにする。
 *
 * @param {Object|null} s 既存のスポンサー。null なら新規
 */
function onEditSponsor(s) {
  const d = sponsorAdminData;
  if (!d) return;

  const box = document.getElementById('sa-form');
  const v = s || {
    sponsor_id: '', name: '', contract_fee: 0,
    quota_type: 'なし', quota_value: '', quota_type2: 'なし', quota_value2: '',
    penalty: 0, penalty_release: false, unlock_type: 'なし', unlock_season_id: '', unlock_value: '',
    unlock_teams: [], unlock_note: '', note: '', active: true,
  };

  const million = (n) => (Number(n) || 0) / 1000000;

  box.innerHTML = `
    <div class="card sponsor-form">
      <h3 class="sub-head">${s ? 'スポンサーを編集' : 'スポンサーを追加'}</h3>

      <div class="form-grid">
        <label>
          スポンサー名
          <input type="text" id="sf-name" value="${esc(v.name)}" />
        </label>
        <label>
          契約金 <span class="unit-hint">100万円単位</span>
          <input type="number" id="sf-fee" min="0" step="1" value="${million(v.contract_fee)}" />
        </label>
      </div>

      <h4 class="sub-head-sm">ノルマ</h4>
      <p class="muted note-sm">
        2つ設定すると<strong>どちらか達成すればよい</strong>という条件になります。
      </p>
      ${quotaRowHtml(1, v.quota_type, v.quota_value, d)}
      ${quotaRowHtml(2, v.quota_type2, v.quota_value2, d)}

      <div class="form-grid">
        <label>
          未達時の罰金 <span class="unit-hint">100万円単位</span>
          <input type="number" id="sf-penalty" min="0" step="1" value="${million(v.penalty)}" />
        </label>
        <label class="check-label">
          <input type="checkbox" id="sf-release" ${v.penalty_release ? 'checked' : ''} />
          未達ならチーム内得点王をフリー放出（翌シーズンのオークションへ）
        </label>
      </div>
      <p class="muted note-sm">
        得点王はそのシーズンの承認済みの全試合で、そのチームの得点として記録された数で決めます。
        シーズン終了時に在籍している選手が対象で、期限付き・オークションで預かっている選手は除きます。
        得点もアシストも同数なら自動では放出せず、終了処理の結果に出します。
      </p>

      <h4 class="sub-head-sm">解放条件</h4>
      <p class="muted note-sm">
        条件を満たしたチームだけが選べるようになります。
        <strong>順位</strong>はツールに入っている過去シーズンの順位表から自動で判定し、
        <strong>指定</strong>は選んだチームだけに開きます。
        「直近3シーズン」はいずれかのシーズンで条件を満たせば解放します。
        <strong>GM1リーグ所属／GM2リーグ所属</strong>は今シーズンのディビジョン割り当てで、
        <strong>過去シーズン参加経験無</strong>はツールに入っている過去シーズン（Season13以降）に
        在籍記録が無いチームだけに開きます。
        二部制のシーズンは GM1→GM2 の通し順位で判定します（GM2 の1位は GM1 の最下位の次）。
        ツールに無いシーズンの成績で判定したい場合は「指定」を使ってください。
      </p>
      <div class="form-grid">
        <label>
          種別
          <select id="sf-unlock-type">
            ${d.unlock_types.map((t) =>
              '<option value="' + esc(t) + '"' + (v.unlock_type === t ? ' selected' : '') +
              '>' + esc(t) + '</option>').join('')}
          </select>
        </label>
        <label id="sf-unlock-season-wrap">
          判定するシーズン
          <select id="sf-unlock-season"></select>
        </label>
        <label id="sf-unlock-value-wrap">
          何位以内
          <input type="number" id="sf-unlock-value" min="1" step="1" value="${esc(v.unlock_value)}" />
        </label>
      </div>
      <div id="sf-unlock-teams-wrap">
        <p class="muted note-sm">選べるチーム</p>
        <div class="check-grid">
          ${d.teams.map((t) =>
            '<label class="check-label"><input type="checkbox" class="sf-team" value="' +
            esc(t.team_id) + '"' +
            (v.unlock_teams.indexOf(t.team_id) !== -1 ? ' checked' : '') + ' /> ' +
            esc(t.team_name) + '</label>').join('')}
        </div>
      </div>

      <div class="form-grid">
        <label>
          解放条件の説明文 <span class="unit-hint">参加者の画面にこのまま出ます</span>
          <input type="text" id="sf-unlock-note" value="${esc(v.unlock_note)}"
                 placeholder="例: Season7〜13でGM1所属かつタイトル獲得" />
        </label>
        <label>
          備考
          <input type="text" id="sf-note" value="${esc(v.note)}" />
        </label>
        <label class="check-label">
          <input type="checkbox" id="sf-active" ${v.active ? 'checked' : ''} />
          選択肢に出す
        </label>
      </div>

      <div class="form-actions">
        <button type="button" id="sf-save" class="btn btn-primary">保存</button>
        <button type="button" id="sf-cancel" class="btn btn-secondary">キャンセル</button>
        <span id="sf-result" class="form-msg"></span>
      </div>
    </div>`;

  // 判定シーズンは「前シーズン」「直近3シーズン」と過去の各シーズン。今のシーズンは出さない
  document.getElementById('sf-unlock-season').innerHTML =
    '<option value="">シーズンを選択</option>' +
    (d.unlock_season_options || []).map((o) =>
      '<option value="' + esc(o.value) + '"' + (o.available ? '' : ' disabled') + '>' +
      esc(o.label) + (o.available ? '' : '（' + esc(o.reason) + '）') + '</option>').join('');
  document.getElementById('sf-unlock-season').value = v.unlock_season_id || '';

  [1, 2].forEach((n) => {
    document.getElementById('sf-qtype' + n).onchange = () => syncQuotaRow(n);
    syncQuotaRow(n);
  });

  document.getElementById('sf-unlock-type').onchange = syncUnlockRow;
  syncUnlockRow();

  document.getElementById('sf-save').onclick = () => onSaveSponsorForm(v.sponsor_id);
  document.getElementById('sf-cancel').onclick = () => { box.innerHTML = ''; };

  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/**
 * ノルマ1行ぶんの HTML。
 *
 * @param {number} n 1 か 2
 * @param {string} type
 * @param {string} value
 * @param {Object} d listSponsors の結果
 * @returns {string}
 */
function quotaRowHtml(n, type, value, d) {
  return `
    <div class="form-grid">
      <label>
        ${n === 1 ? 'ノルマ' : 'または'}
        <select id="sf-qtype${n}">
          ${d.quota_types.map((t) =>
            '<option value="' + esc(t) + '"' + (type === t ? ' selected' : '') +
            '>' + esc(t) + '</option>').join('')}
        </select>
      </label>
      <label id="sf-qrank-wrap${n}">
        何位以内
        <input type="number" id="sf-qrank${n}" min="1" step="1"
               value="${type === 'リーグ順位' ? esc(value) : ''}" />
      </label>
      <label id="sf-qcup-wrap${n}">
        リーグ杯の成績
        <select id="sf-qcup${n}">
          ${d.cup_goals.map((g) =>
            '<option value="' + esc(g) + '"' + (value === g ? ' selected' : '') +
            '>' + esc(g) + '</option>').join('')}
        </select>
      </label>
    </div>`;
}

/**
 * ノルマの種別に応じて入力欄を出し分ける。
 *
 * @param {number} n
 */
function syncQuotaRow(n) {
  const t = document.getElementById('sf-qtype' + n).value;
  document.getElementById('sf-qrank-wrap' + n).style.display = t === 'リーグ順位' ? '' : 'none';
  document.getElementById('sf-qcup-wrap' + n).style.display = t === 'リーグ杯' ? '' : 'none';
}

/**
 * 解放条件の種別に応じて入力欄を出し分ける。
 */
function syncUnlockRow() {
  const t = document.getElementById('sf-unlock-type').value;
  document.getElementById('sf-unlock-season-wrap').style.display = t === '順位' ? '' : 'none';
  document.getElementById('sf-unlock-value-wrap').style.display = t === '順位' ? '' : 'none';
  document.getElementById('sf-unlock-teams-wrap').style.display = t === '指定' ? '' : 'none';
}

/**
 * フォームの内容を保存する。
 *
 * @param {string} sponsorId 空なら新規
 */
async function onSaveSponsorForm(sponsorId) {
  const q = (n) => {
    const t = document.getElementById('sf-qtype' + n).value;
    if (t === 'リーグ順位') return { type: t, value: document.getElementById('sf-qrank' + n).value };
    if (t === 'リーグ杯') return { type: t, value: document.getElementById('sf-qcup' + n).value };
    return { type: 'なし', value: '' };
  };

  const q1 = q(1);
  const q2 = q(2);

  const teams = [...document.querySelectorAll('.sf-team:checked')].map((c) => c.value);

  const btn = document.getElementById('sf-save');
  btn.disabled = true;
  setResult('sf-result', true, '保存中...');

  const res = await callApi('upsertSponsor', {
    sponsor_id: sponsorId,
    season_id: document.getElementById('sp-season').value,
    name: document.getElementById('sf-name').value.trim(),
    contract_fee: (Number(document.getElementById('sf-fee').value) || 0) * 1000000,
    quota_type: q1.type,
    quota_value: q1.value,
    quota_type2: q2.type,
    quota_value2: q2.value,
    penalty: (Number(document.getElementById('sf-penalty').value) || 0) * 1000000,
    penalty_release: document.getElementById('sf-release').checked,
    unlock_type: document.getElementById('sf-unlock-type').value,
    unlock_season_id: document.getElementById('sf-unlock-season').value,
    unlock_value: document.getElementById('sf-unlock-value').value,
    unlock_teams: teams,
    unlock_note: document.getElementById('sf-unlock-note').value.trim(),
    note: document.getElementById('sf-note').value.trim(),
    active: document.getElementById('sf-active').checked,
  });

  btn.disabled = false;

  if (!res.ok) {
    setResult('sf-result', false, '保存できません: ' + res.error);
    return;
  }

  document.getElementById('sa-form').innerHTML = '';
  await loadSponsorAdmin();
}

/**
 * スポンサーを削除する。
 *
 * @param {string} sponsorId
 */
async function onDeleteSponsor(sponsorId) {
  if (!confirm('このスポンサーを削除します。よろしいですか？')) return;

  const res = await callApi('deleteSponsor', { sponsor_id: sponsorId });
  if (!res.ok) {
    setResult('sa-result', false, res.error);
    return;
  }

  await loadSponsorAdmin();
}

/**
 * 別のシーズンから複製する。
 */
async function onCopySponsors() {
  const from = document.getElementById('sa-copy-from').value;
  if (!from) {
    setResult('sa-result', false, '複製元のシーズンを選んでください。');
    return;
  }

  const res = await callApi('copySponsors', {
    from_season_id: from,
    to_season_id: document.getElementById('sp-season').value,
  });

  if (!res.ok) {
    setResult('sa-result', false, res.error);
    return;
  }

  setResult(
    'sa-result', true,
    res.data.copied + ' 社を複製しました。' +
    (res.data.skipped ? '（同名の ' + res.data.skipped + ' 社はスキップ）' : '')
  );
  await loadSponsorAdmin();
}

/**
 * チームの契約を取り消す。
 *
 * @param {string} contractId
 */
async function onClearTeamSponsor(contractId) {
  if (!confirm('この契約を取り消します。契約金も返金されます。よろしいですか？')) return;

  const res = await callApi('clearTeamSponsor', { contract_id: contractId });
  if (!res.ok) {
    setResult('sa-result', false, res.error);
    return;
  }

  setResult('sa-result', true, '契約を取り消しました（返金 ' + formatMoney(res.data.refunded) + '）。');
  await loadSponsorAdmin();
}
