/**
 * Code.gs — doPost エントリポイント・action ルーティング
 *
 * 役割:
 *   - フロント（app.js の callApi）からの POST を受け取る
 *   - { action, token, payload } をパースし、対応するハンドラに委譲
 *   - { ok, data } / { ok:false, error } 形式で JSON を返す
 *
 * 規約（SPEC.md §8）:
 *   リクエスト: { action: string, token: string, payload: object }
 *   成功: { ok: true,  data: any }
 *   失敗: { ok: false, error: string }
 *
 * 設計原則（SPEC.md §3）を必ず守ること:
 *   1. 書き込みは必ずここを通す（クライアントから Sheets 直書き禁止）
 *   2. 時刻判定はこのサーバー側で new Date() を使う
 *   3. 予算残高は BudgetTx の SUM で算出（残高カラム禁止）
 *   4. 移籍は cost_to_buyer / payout_to_seller を別カラムで持つ
 *   5. 集計は status=承認 のデータのみ使う
 */

// ---------------------------------------------------------------------------
// エントリポイント
// ---------------------------------------------------------------------------

/**
 * GAS Web App の POST ハンドラ。
 * フロントからのすべてのリクエストはここを通る。
 *
 * @param {GoogleAppsScript.Events.DoPost} e
 * @returns {GoogleAppsScript.Content.TextOutput}
 */
function doPost(e) {
  try {
    // リクエストボディをパース
    var body = JSON.parse(e.postData.contents);
    var action  = body.action  || "";
    var token   = body.token   || "";
    var payload = body.payload || {};

    // action ルーティング
    var result = _route(action, token, payload);
    return _jsonResponse(result);

  } catch (err) {
    Logger.log("[doPost] エラー: " + err.message);
    return _jsonResponse({ ok: false, error: "サーバーエラー: " + err.message });
  }
}

/**
 * action 名から対応するハンドラを呼び出す。
 * 未知の action は { ok:false, error } を返す。
 *
 * @param {string} action
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: any, error?: string }}
 */
function _route(action, token, payload) {
  switch (action) {

    // ---- 認証・共通 ----
    case "whoami":
      return whoami(token);

    case "batch":
      return _runBatch(token, payload);

    // ---- 公開（トークン不要）----
    // ここに追加する action は必ず読み取り専用にすること。
    case "getPublicData":
      return _cachedPublicData(payload);

    case "getSignupInfo":
      return getSignupInfo();

    case "verifySignupCode":
      return verifySignupCode(payload);

    case "getSignupClubs":
      return getSignupClubs(token, payload);

    // ---- スポンサー ----
    case "getSponsorOptions":
      return getSponsorOptions(token, payload);

    case "chooseSponsor":
      return chooseSponsor(token, payload);

    case "listSponsors":
      return listSponsors(token, payload);

    case "upsertSponsor":
      return upsertSponsor(token, payload);

    case "deleteSponsor":
      return deleteSponsor(token, payload);

    case "copySponsors":
      return copySponsors(token, payload);

    case "setSponsorOpen":
      return setSponsorOpen(token, payload);

    case "clearTeamSponsor":
      return clearTeamSponsor(token, payload);

    // ---- 画面の出し分け ----
    case "getUiState":
      return getUiState(token, payload);

    // ---- 使用監督 ----
    case "getManagerStatus":
      return getManagerStatus(token, payload);

    case "declareManager":
      return declareManager(token, payload);

    case "setManagerRound":
      return setManagerRound(token, payload);

    case "listManagerPicks":
      return listManagerPicks(token, payload);

    case "drawManagers":
      return drawManagers(token, payload);

    case "assignManager":
      return assignManager(token, payload);

    case "clearManagerPick":
      return clearManagerPick(token, payload);

    case "listManagers":
      return listManagers(token);

    case "upsertManager":
      return upsertManager(token, payload);

    // ---- 日程表 ----
    case "getSeasonSchedule":
      return getSeasonSchedule(token, payload);

    case "getScheduleTemplate":
      return getScheduleTemplate(token);

    case "saveScheduleTemplate":
      return saveScheduleTemplate(token, payload);

    case "generateSchedule":
      return generateSchedule(token, payload);

    case "upsertScheduleItem":
      return upsertScheduleItem(token, payload);

    case "deleteScheduleItem":
      return deleteScheduleItem(token, payload);

    // ---- 参加登録（Google ログインのみ。Users 未登録でも可）----
    case "submitSignup":
      return submitSignup(token, payload);

    case "getMySignup":
      return getMySignup(token);

    // ---- 参加登録の承認（主催者専用）----
    case "listSignups":
      return listSignups(token, payload);

    case "approveSignup":
      return approveSignup(token, payload);

    case "rejectSignup":
      return rejectSignup(token, payload);

    case "releaseTeamOwner":
      return releaseTeamOwner(token, payload);

    // ---- Phase 1: マスタ読み取り（ログイン済みなら誰でも） ----
    case "listPlayers":
      return listPlayers(token, payload);

    case "listTeams":
      return listTeams(token, payload);

    case "listSeasons":
      return listSeasons(token);

    case "listClubs":
      return listClubs(token);

    case "getTeamSquad":
      return getTeamSquad(token, payload);

    case "getTeamBudget":
      return getTeamBudget(token, payload);

    case "getMyTeam":
      return getMyTeam(token, payload);

    // ---- Phase 1: マスタ書き込み（主催者専用） ----
    case "listUsers":
      return listUsers(token);

    case "listConfig":
      return listConfig(token);

    case "getTeamStats":
      return getTeamStats(token, payload);

    case "listArchivedSeasons":
      return listArchivedSeasons(token);

    case "getSeasonArchive":
      return getSeasonArchive(token, payload);

    case "getTeamRoster":
      return getTeamRoster(token, payload);

    case "searchPlayers":
      return searchPlayers(token, payload);

    case "upsertPlayer":
      return upsertPlayer(token, payload);

    case "deletePlayer":
      return deletePlayer(token, payload);

    case "upsertTeam":
      return upsertTeam(token, payload);

    case "upsertUser":
      return upsertUser(token, payload);

    case "importPlayersCsv":
      return importPlayersCsv(token, payload);

    case "importMatches":
      return importMatches(token, payload);

    case "importSeasonTeams":
      return importSeasonTeams(token, payload);

    case "setRosterAcquisition":
      return setRosterAcquisition(token, payload);

    case "syncPlayerProfiles":
      return syncPlayerProfiles(token, payload);

    case "setConfig":
      return setConfig(token, payload);

    case "updateMyProfile":
      return updateMyProfile(token, payload);

    // ---- Phase 2: エントリー ----
    case "getEntryStatus":
      return getEntryStatus(token, payload);

    case "submitEntryList":
      return submitEntryList(token, payload);

    case "listEntryLists":
      return listEntryLists(token, payload);

    case "confirmCarryover":
      return confirmCarryover(token, payload);

    case "carryOverLate":
      return carryOverLate(token, payload);

    case "revertLateCarry":
      return revertLateCarry(token, payload);

    case "backfillClubExitClaims":
      return backfillClubExitClaims(token, payload);

    case "cancelCarryover":
      return cancelCarryover(token, payload);

    case "approveEntryList":
      return approveEntryList(token, payload);

    case "rejectEntryList":
      return rejectEntryList(token, payload);

    case "listSeasonStatuses":
      return listSeasonStatuses(token);

    case "setSeasonStatus":
      return setSeasonStatus(token, payload);

    // ---- エントリー変更 ----
    case "getEntryChangeStatus":
      return getEntryChangeStatus(token, payload);

    case "swapEntryPlayer":
      return swapEntryPlayer(token, payload);

    case "swapEntryPlayers":
      return swapEntryPlayers(token, payload);

    case "listEntryChanges":
      return listEntryChanges(token, payload);

    // ---- エントリー追加（第一次移籍期間の初日だけ） ----
    case "getEntryAddStatus":
      return getEntryAddStatus(token, payload);

    case "addEntryPlayers":
      return addEntryPlayers(token, payload);

    // ---- Phase 3: 移籍 ----
    case "getTransferOptions":
      return getTransferOptions(token, payload);

    case "listTransfers":
      return listTransfers(token, payload);

    case "getTransferLog":
      return getTransferLog(token, payload);

    case "requestTransfer":
      return requestTransfer(token, payload);

    case "respondTransfer":
      return respondTransfer(token, payload);

    case "registerAuction":
      return registerAuction(token, payload);

    case "approveTransfer":
      return approveTransfer(token, payload);

    case "approveTransfers":
      return approveTransfers(token, payload);

    case "rejectTransfer":
      return rejectTransfer(token, payload);

    // ---- チームオーナー向け（未実装） ----

    // ---- Phase 4: プロテクト ----
    case "getProtectionStatus":
      return getProtectionStatus(token, payload);

    case "setProtection":
      return setProtection(token, payload);

    case "getProtections":
      return getProtections(token, payload);

    // ---- 対戦表 ----
    case "getFixtures":
      return getFixtures(token, payload);

    case "generateFixtures":
      return generateFixtures(token, payload);

    case "upsertFixture":
      return upsertFixture(token, payload);

    case "swapFixtureSides":
      return swapFixtureSides(token, payload);

    case "deleteFixture":
      return deleteFixture(token, payload);

    case "getCupBracket":
      return getCupBracket(token, payload);

    case "generateCupBracket":
      return generateCupBracket(token, payload);

    case "swapCupTeams":
      return swapCupTeams(token, payload);

    // ---- Phase 5: 試合集計 ----
    case "getMatchOptions":
      return getMatchOptions(token, payload);

    case "listMatches":
      return listMatches(token, payload);

    case "getMatchDetail":
      return getMatchDetail(token, payload);

    case "submitMatchResult":
      return submitMatchResult(token, payload);

    // ---- 主催者向け（未実装） ----
    case "approveMatch":
      return approveMatch(token, payload);

    case "rejectMatch":
      return rejectMatch(token, payload);

    case "correctMatch":
      return correctMatch(token, payload);

    // ---- Phase 7: 経済周辺 & シーズン進行 ----
    case "getSeasonProgress":
      return getSeasonProgress(token, payload);

    case "addPenalty":
      return addPenalty(token, payload);

    case "addCompensation":
      return addCompensation(token, payload);

    case "applySponsorIncome":
      return applySponsorIncome(token, payload);

    case "advanceSeason":
      return advanceSeason(token, payload);

    case "closeSeason":
      return closeSeason(token, payload);

    case "importRoster":
      return importRoster(token, payload);

    case "adjustBudget":
      return adjustBudget(token, payload);

    case "upsertSeason":
      return upsertSeason(token, payload);

    // ---- 現実移籍の反映 ----
    case "getRealTransferTargets":
      return getRealTransferTargets(token, payload);

    case "applyRealTransfers":
      return applyRealTransfers(token, payload);

    case "releaseToLeagueClub":
      return releaseToLeagueClub(token, payload);

    case "auditPlayerEligibility":
      return auditPlayerEligibility(token, payload);

    case "restorePlayerEligible":
      return restorePlayerEligible(token, payload);

    case "withdrawTeam":
      return withdrawTeam(token, payload);

    // ---- 補填の請求（払い戻し / 入れ替え）----
    case "getMyClaims":
      return getMyClaims(token, payload);

    case "chooseClaim":
      return chooseClaim(token, payload);

    case "listClaims":
      return listClaims(token, payload);

    case "overrideClaim":
      return overrideClaim(token, payload);

    case "voidClaim":
      return voidClaim(token, payload);

    case "settleClaims":
      return settleClaims(token, payload);

    case "releaseClaimedPlayers":
      return releaseClaimedPlayers(token, payload);

    // ---- ディビジョン & スーパーカップ ----
    case "getSeasonDivisions":
      return getSeasonDivisions(token, payload);

    case "setSeasonDivisions":
      return setSeasonDivisions(token, payload);

    case "getSuperCup":
      return getSuperCup(token, payload);

    case "setSuperCup":
      return setSuperCup(token, payload);

    // ---- Phase 6: 集計表示 ----
    case "getStandings":
      return getStandings(token, payload);

    case "getTournament":
      return getTournament(token, payload);

    case "getRankings":
      return getRankings(token, payload);

    // ---- Phase 8: 過去大会記録 ----
    case "getHistory":
      return getHistory(token, payload);

    // ---- 不明な action ----
    default:
      return { ok: false, error: "Unknown action: " + action };
  }
}

// ---------------------------------------------------------------------------
// まとめて実行
// ---------------------------------------------------------------------------

/** 1回の batch で受け付ける件数の上限 */
var BATCH_MAX = 12;

/**
 * 読み取りの action を1回の通信でまとめて実行する。
 *
 * **GAS は同時に動ける数に上限があり、通信の数そのものが混雑の原因になる。**
 * 画面を開くと一覧を3〜5本同時に取りに行くので、参加者が一斉に使うと
 * 順番待ちで1回20〜40秒かかった。まとめれば実行は1回で済み、
 * 同じ表を読み直すこともない（1リクエスト内のキャッシュが効く）。
 *
 * **読み取りだけを受け付ける。** 書き込みを混ぜると、通信が切れたときに
 * どこまで処理されたか分からなくなるため。判定はフロントの _isReadAction と同じ。
 *
 * payload: { calls: [{ action, payload }] }
 * 戻り値:  { ok: true, data: { results: [{ ok, data?, error? }] } }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function _runBatch(token, payload) {
  var calls = (payload && payload.calls) || [];
  if (Object.prototype.toString.call(calls) !== "[object Array]" || calls.length === 0) {
    return { ok: false, error: "calls が空です。" };
  }
  if (calls.length > BATCH_MAX) {
    return { ok: false, error: "一度にまとめられるのは " + BATCH_MAX + " 件までです。" };
  }

  var results = calls.map(function (c) {
    var action = String((c && c.action) || "");
    if (!_isBatchableAction(action)) {
      return { ok: false, error: "まとめて実行できない action です: " + action };
    }
    try {
      return _route(action, token, (c && c.payload) || {});
    } catch (err) {
      Logger.log("[batch] " + action + ": " + err.message);
      return { ok: false, error: "サーバーエラー: " + err.message };
    }
  });

  return { ok: true, data: { results: results } };
}

/**
 * まとめて実行してよい action か。読み取りだけ。
 *
 * @param {string} action
 * @returns {boolean}
 */
function _isBatchableAction(action) {
  if (action === "batch") return false;
  return /^(get|list|search|audit)/.test(action) || action === "whoami";
}

// ---------------------------------------------------------------------------
// 公開ページ
// ---------------------------------------------------------------------------

/** 公開データを使い回す秒数 */
var PUBLIC_CACHE_TTL = 60;

/**
 * 公開ページのデータを1分間使い回す。
 *
 * 公開ページはログイン不要で、誰が開いても中身は同じ。X で告知すると
 * 一度に大勢が開き、そのたびに順位表や移籍を集計すると GAS が詰まる。
 * 1分遅れで困る内容ではないので、同じシーズンの結果を使い回す。
 *
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function _cachedPublicData(payload) {
  var key = "pub:" + String((payload && payload.season_id) || "");
  var hit = cacheGetJson(key);
  if (hit) return hit;

  var res = getPublicData(payload);
  if (res && res.ok) cachePutJson(key, res, PUBLIC_CACHE_TTL);
  return res;
}

// ---------------------------------------------------------------------------
// ユーティリティ
// ---------------------------------------------------------------------------

/**
 * オブジェクトを JSON テキストレスポンスに変換する。
 * CORS ヘッダーは GAS Web App が自動付与するため不要。
 *
 * @param {Object} data
 * @returns {GoogleAppsScript.Content.TextOutput}
 */
function _jsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}
