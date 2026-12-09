/**
 * api_match.gs — Phase 5: 試合集計 の action ハンドラ
 *
 * チームオーナー向け:
 *   getMatchOptions   — 申請フォーム用（チーム・両軍の選手・GK候補）
 *   submitMatchResult — 試合結果の申請
 *
 * 全ロール:
 *   listMatches    — 試合一覧
 *   getMatchDetail — 1試合の明細（得点・シュート・GK）
 *
 * 主催者向け:
 *   approveMatch / rejectMatch / correctMatch
 *
 * ⚠️ 設計原則
 *   1. 書き込みはすべてここを通す
 *   5. 集計は status=承認 のみ。差戻の行と子テーブルは監査のため残す
 *
 * 確定仕様（SPEC.md §7.5）
 *   - Matches の行は申請時にその都度作る（日程表を事前生成しない）
 *   - 同一 season + stage + round で home/away の組み合わせが重複したら拒否
 *   - 得点者の件数はスコアと一致必須
 *   - オウンゴールは scorer_id = OWN_GOAL_ID（ランキングでは除外）
 *   - correctMatch は承認済みも含め全項目を差し替える
 *   - 出場選手（MatchLineups）は両チームとも先発 lineup_starters 名（既定11）。
 *     得点者・アシスト・起用GK は出場選手の中から選ぶ
 *   - 途中出場の行は replaced_id（交代で退いた選手）を持つ。行の並びが交代した順。
 *     退く選手はその時点でピッチにいる選手（先発か、それより前に途中出場した選手）
 *   - 交代は1チーム、リーグ戦 subs_max_league（既定5）人まで、
 *     GMリーグ杯・GMスーパーカップ subs_max_cup（既定6）人まで
 *   - 得点時間は MatchGoals.minute / added_time（45+2 なら 45 と 2）
 *   - 申請（submitMatchResult）では出場選手と得点時間を必須にする。
 *     訂正（correctMatch）は入力が無くても通す。機能を足す前の試合を直せるようにするため
 */

// =============================================================================
// 定数
// =============================================================================

/** Matches.status */
var MATCH_PENDING = "申請中";
var MATCH_APPROVED = "承認";
var MATCH_REJECTED = "差戻";

/** stage */
var STAGE_LEAGUE = "league";
var STAGE_TOURNAMENT = "tournament";
var STAGE_SUPERCUP = "supercup";
var MATCH_STAGES = [STAGE_LEAGUE, STAGE_TOURNAMENT, STAGE_SUPERCUP];

/**
 * オウンゴールを表す scorer_id の番兵値。
 * player_id は generateId("p_") で生成されるため衝突しない。
 * ランキング集計時はこの値を除外する（SPEC.md §10.4）。
 */
var OWN_GOAL_ID = "__OG__";

/**
 * 不戦（Matches.forfeit）。空なら通常の試合。
 *
 *   home_win  — ホームの不戦勝（スコアは forfeit_score - 0）
 *   away_win  — アウェイの不戦勝（0 - forfeit_score）
 *   both_loss — 両者不戦敗（0 - 0。両チームとも負け・勝点0）
 *
 * 登録できるのは主催者だけで、登録した時点で承認済みになる。
 * 得点者・チームスタッツ・GK は持たず、チームスタッツと個人成績の集計からも外す。
 * リーグ戦と GMリーグ杯だけ。スーパーカップは1試合で不戦の扱いを決めていない。
 */
var FORFEIT_HOME_WIN = "home_win";
var FORFEIT_AWAY_WIN = "away_win";
var FORFEIT_BOTH = "both_loss";
var FORFEIT_KINDS = [FORFEIT_HOME_WIN, FORFEIT_AWAY_WIN, FORFEIT_BOTH];

/** MatchLineups.role */
var LINEUP_STARTER = "先発";
var LINEUP_SUB = "途中出場";
var LINEUP_ROLES = [LINEUP_STARTER, LINEUP_SUB];

/** 得点時間の上限（延長後半の終わり）。アディショナルタイムは別の列 */
var GOAL_MINUTE_MAX = 120;
var GOAL_ADDED_MAX = 30;

/** アディショナルタイムを付けられる分。前後半と延長の前後半の終わり */
var GOAL_ADDED_AT = [45, 90, 105, 120];

/**
 * 得点・失点時間の区分。チームスタッツの「得点・失点時間」で使う。
 *
 * 15分ちょうどの得点は 0〜15分 に入れる（16分からが 15〜30分）。
 * 45+2 のようにアディショナルタイムが付いたものだけが前半AT・後半AT。
 * 46分は後半の1分目なので「後半開始〜60分」に入る。
 */
var GOAL_TIME_BUCKETS = [
  { key: "t0_15",  label: "0〜15分",        short: "0〜15",    half: 1, max: 15 },
  { key: "t15_30", label: "15〜30分",       short: "15〜30",   half: 1, max: 30 },
  { key: "t30_45", label: "30〜45分",       short: "30〜45",   half: 1, max: 45 },
  { key: "t45_at", label: "前半AT",         short: "AT",       half: 1, at: 45 },
  { key: "t45_60", label: "後半開始〜60分", short: "開始〜60", half: 2, max: 60 },
  { key: "t60_75", label: "60〜75分",       short: "60〜75",   half: 2, max: 75 },
  { key: "t75_90", label: "75〜90分",       short: "75〜90",   half: 2, max: 90 },
  { key: "t90_at", label: "後半AT",         short: "AT",       half: 2, at: 90 },
];

/** 延長戦（91分以降）と、時間が入っていない得点（機能を足す前の試合） */
var GOAL_TIME_EXTRA = "extra";
var GOAL_TIME_UNKNOWN = "unknown";

/**
 * 得点時間を区分のキーにする。
 *
 * @param {*} minute
 * @param {*} added アディショナルタイム（無ければ空か0）
 * @returns {string} GOAL_TIME_BUCKETS の key / GOAL_TIME_EXTRA / GOAL_TIME_UNKNOWN
 */
function _goalTimeBucket(minute, added) {
  if (_str(minute) === "") return GOAL_TIME_UNKNOWN;
  var m = _num(minute);
  var a = _num(added);
  if (m <= 0) return GOAL_TIME_UNKNOWN;

  if (a > 0) {
    for (var i = 0; i < GOAL_TIME_BUCKETS.length; i++) {
      if (GOAL_TIME_BUCKETS[i].at === m) return GOAL_TIME_BUCKETS[i].key;
    }
    return GOAL_TIME_EXTRA;
  }

  for (var j = 0; j < GOAL_TIME_BUCKETS.length; j++) {
    var b = GOAL_TIME_BUCKETS[j];
    if (b.max !== undefined && m <= b.max) return b.key;
  }
  return GOAL_TIME_EXTRA;
}

/**
 * 得点時間の表示（45+2'）。時間が無ければ空文字。
 *
 * @param {*} minute
 * @param {*} added
 * @returns {string}
 */
function _goalMinuteLabel(minute, added) {
  if (_str(minute) === "") return "";
  var a = _num(added);
  return _num(minute) + (a > 0 ? "+" + a : "") + "'";
}

/**
 * 並べ替え用の得点時間。時間の無いものは最後に回す。
 *
 * @param {Object} g { minute, added_time }
 * @returns {number}
 */
function _goalSortKey(g) {
  if (_str(g.minute) === "") return 99999;
  return _num(g.minute) * 100 + _num(g.added_time);
}

/**
 * シートのヘッダー。シートが無ければ null。
 * getSheet はキャッシュを捨てるので、確かめるだけのここでは使わない。
 *
 * @param {string} name
 * @returns {string[]|null}
 */
function _sheetHeadersOrNull(name) {
  var sheet = getSpreadsheet().getSheetByName(name);
  if (!sheet) return null;
  var lastCol = sheet.getLastColumn();
  if (lastCol === 0) return [];
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
}

/**
 * MatchLineups の行。シートがまだ無ければ空配列。
 * setupAll を実行する前でも、試合一覧や順位表が止まらないようにする。
 *
 * @returns {Object[]}
 */
function _lineupRows() {
  if (!getSpreadsheet().getSheetByName("MatchLineups")) return [];
  return getSheetData("MatchLineups");
}

/**
 * 出場選手と得点時間を書く先が揃っているか。無ければエラー文。
 * 列が無いまま書くと、値だけ黙って捨てられる。
 *
 * @param {Object} p 正規化済みの申請内容
 * @returns {string}
 */
function _matchDetailSheetError(p) {
  var fix = "GAS エディタで setupAll を実行してから申請してください。";
  if (p.lineups.length > 0) {
    var lh = _sheetHeadersOrNull("MatchLineups");
    if (!lh || lh.indexOf("role") === -1) return "MatchLineups シートがありません。" + fix;
    var paired = p.lineups.some(function (l) { return l.replaced_id; });
    if (paired && lh.indexOf("replaced_id") === -1) {
      return "MatchLineups シートに交代の列（replaced_id）がありません。" + fix;
    }
  }
  var timed = p.goals.some(function (g) { return g.minute !== ""; });
  if (timed) {
    var gh = _sheetHeadersOrNull("MatchGoals") || [];
    if (gh.indexOf("minute") === -1 || gh.indexOf("added_time") === -1) {
      return "MatchGoals シートに得点時間の列（minute / added_time）がありません。" + fix;
    }
  }
  return "";
}

/**
 * 試合の不戦の種類。通常の試合なら空文字。
 *
 * @param {Object} m Matches の行
 * @returns {string}
 */
function _forfeitOf(m) {
  var v = _str(m && m.forfeit);
  return FORFEIT_KINDS.indexOf(v) === -1 ? "" : v;
}

/**
 * 不戦の試合か。
 *
 * @param {Object} m
 * @returns {boolean}
 */
function _isForfeit(m) {
  return _forfeitOf(m) !== "";
}

/**
 * 不戦の種類の表示名。
 *
 * @param {string} kind
 * @returns {string}
 */
function _forfeitLabel(kind) {
  if (kind === FORFEIT_HOME_WIN) return "ホームの不戦勝";
  if (kind === FORFEIT_AWAY_WIN) return "アウェイの不戦勝";
  if (kind === FORFEIT_BOTH) return "両者不戦敗";
  return "";
}

/**
 * Matches に forfeit 列があるか。無ければエラー文。
 * 列が無いまま書くと不戦の印だけ黙って捨てられ、ただの 3-0 の試合になる。
 *
 * @returns {string}
 */
function _forfeitHeaderError() {
  var sheet = getSheet("Matches");
  var lastCol = sheet.getLastColumn();
  var headers = lastCol > 0
    ? sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); })
    : [];
  return headers.indexOf("forfeit") === -1
    ? "Matches シートに forfeit 列がありません。GAS エディタで setupAll を実行してから登録してください。"
    : "";
}

// =============================================================================
// 読み取り
// =============================================================================

/**
 * 試合結果の申請フォームに必要な情報を返す。
 *
 * home_team / away_team を指定すると、その2チームの選手一覧を返す。
 * 得点者・アシスト・GK のプルダウンに使う。
 *
 * payload: { season_id: string, home_team?: string, away_team?: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function getMatchOptions(token, payload) {
  var auth = _requireUser(token);
  if (!auth.ok) return auth;

  var user = auth.data;
  var seasonId = _str(payload.season_id);
  if (!seasonId) return { ok: false, error: "season_id は必須です。" };

  var season = findRow("Seasons", "season_id", seasonId);
  if (!season) return { ok: false, error: "シーズンが見つかりません。" };

  var teams = getSheetData("Teams")
    .filter(function (t) { return _toBool(t.active); })
    .map(function (t) {
      return { team_id: _str(t.team_id), name: _str(t.name) };
    });

  // 大会ごとに出場できるチーム。画面は自チームが出ない大会を選択肢から外す
  var sc = _superCupRow(seasonId);
  var cupTeams = [];
  var bracket = _cupBracket(seasonId);
  if (bracket) {
    bracket.rounds[0].ties.forEach(function (t) {
      if (t.team_a) cupTeams.push(t.team_a);
      if (t.team_b) cupTeams.push(t.team_b);
    });
  }

  var data = {
    season_id:     seasonId,
    season_status: _str(season.status),
    my_team:       _str(user.team_id),
    is_organizer:  user.role === "organizer",
    teams:         teams,
    supercup_teams: sc ? [_str(sc.team_a), _str(sc.team_b)] : [],
    cup_bracket:   !!bracket,
    cup_teams:     cupTeams,
    home_players:  [],
    away_players:  [],
    own_goal_id:   OWN_GOAL_ID,
    forfeit_score: getConfigNumOr("forfeit_score", 3),
    lineup_starters: getConfigNumOr("lineup_starters", 11),
    subs_max: {
      league:     _subsMax(STAGE_LEAGUE),
      tournament: _subsMax(STAGE_TOURNAMENT),
      supercup:   _subsMax(STAGE_SUPERCUP),
    },
    goal_minute_max: GOAL_MINUTE_MAX,
    goal_added_at:   GOAL_ADDED_AT,
    home_last_starters: [],
    away_last_starters: [],
  };

  var homeTeam = _str(payload.home_team);
  var awayTeam = _str(payload.away_team);

  if (homeTeam) data.home_players = _seasonPlayersOf(seasonId, homeTeam);
  if (awayTeam) data.away_players = _seasonPlayersOf(seasonId, awayTeam);

  if (homeTeam || awayTeam) {
    var last = _lastStarters(seasonId);
    if (homeTeam) data.home_last_starters = last[homeTeam] || [];
    if (awayTeam) data.away_last_starters = last[awayTeam] || [];
  }

  return { ok: true, data: data };
}

/**
 * チームごとの、直近に報告した試合の先発。team_id → [player_id]
 *
 * 試合入力の「前の試合のスタメン」に使う。先発は試合ごとに大きくは変わらないので、
 * 11人を毎回選び直す手間を省く。差戻の試合は使わない。
 * Matches は報告順に並ぶので、後ろの行ほど新しい。
 *
 * @param {string} seasonId
 * @returns {Object}
 */
function _lastStarters(seasonId) {
  var order = {};
  getSheetData("Matches").forEach(function (m, i) {
    if (_str(m.season_id) !== seasonId) return;
    if (_str(m.status) === MATCH_REJECTED) return;
    order[_str(m.match_id)] = i;
  });

  var byTeam = {};
  _lineupRows().forEach(function (l) {
    var mid = _str(l.match_id);
    if (order[mid] === undefined) return;
    if (_str(l.role) !== LINEUP_STARTER) return;
    var tid = _str(l.team_id);
    var cur = byTeam[tid];
    if (!cur || order[mid] > cur.idx) {
      cur = byTeam[tid] = { idx: order[mid], mid: mid, pids: [] };
    }
    if (cur.mid === mid) cur.pids.push(_str(l.player_id));
  });

  var out = {};
  Object.keys(byTeam).forEach(function (tid) { out[tid] = byTeam[tid].pids; });
  return out;
}

/**
 * 指定シーズンに当該チームの Rosters 行がある選手を返す。
 *
 * status は問わない。シーズン途中に移籍した選手について、
 * 移籍前の試合を後から報告できるようにするため（SPEC.md §7.5）。
 *
 * 同じ選手に行が複数あるとき（離脱のあと在籍に戻した等）は、
 * どれか1行でも在籍なら current にする。最初の行だけで決めると、
 * 戻した選手が離脱扱いのまま試合入力の一覧から消える（エリキ リマで起きた）。
 *
 * @param {string} seasonId
 * @param {string} teamId
 * @returns {Object[]}
 */
function _seasonPlayersOf(seasonId, teamId) {
  var playerInfo = {};
  getSheetData("Players").forEach(function (p) {
    playerInfo[_str(p.player_id)] = p;
  });

  var seen = {};
  var list = [];

  getSheetData("Rosters").forEach(function (r) {
    if (_str(r.season_id) !== seasonId) return;
    if (_str(r.team_id) !== teamId) return;

    var pid = _str(r.player_id);
    var active = _str(r.status) === ROSTER_ACTIVE;
    if (seen[pid]) {
      if (active) seen[pid].current = true;
      return;
    }

    var info = playerInfo[pid] || {};
    var item = {
      player_id: pid,
      name:      _str(info.name),
      position:  _str(info.position),
      detail_position: _str(info.detail_position),
      current:   active,
    };
    seen[pid] = item;
    list.push(item);
  });

  list.sort(_comparePlayers);
  return list;
}

/**
 * 試合一覧を返す。
 *
 * payload: { season_id: string, stage?: string, status?: string, pending_only?: boolean }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object[], error?: string }}
 */
function listMatches(token, payload) {
  var auth = _requireUser(token);
  if (!auth.ok) return auth;

  var user = auth.data;
  var seasonId = _str(payload.season_id);
  if (!seasonId) return { ok: false, error: "season_id は必須です。" };

  var stage = _str(payload.stage);
  var status = _str(payload.status);
  var pendingOnly = _toBool(payload.pending_only);

  var teamNames = {};
  getSheetData("Teams").forEach(function (t) {
    teamNames[_str(t.team_id)] = _str(t.name);
  });

  var myTeam = _str(user.team_id);
  var isOrganizer = user.role === "organizer";

  var rows = [];
  getSheetData("Matches").forEach(function (m) {
    if (_str(m.season_id) !== seasonId) return;
    if (stage && _str(m.stage) !== stage) return;
    if (status && _str(m.status) !== status) return;
    if (pendingOnly && _str(m.status) !== MATCH_PENDING) return;

    var home = _str(m.home_team);
    var away = _str(m.away_team);

    rows.push({
      match_id:    _str(m.match_id),
      stage:       _str(m.stage),
      round:       _str(m.round),
      tie_id:      _str(m.tie_id),
      leg:         _str(m.leg),
      home_team:   home,
      home_name:   teamNames[home] || home,
      away_team:   away,
      away_name:   teamNames[away] || away,
      home_score:  _num(m.home_score),
      away_score:  _num(m.away_score),
      home_pk:     _str(m.home_pk) === "" ? null : _num(m.home_pk),
      away_pk:     _str(m.away_pk) === "" ? null : _num(m.away_pk),
      status:      _str(m.status),
      reported_by: _str(m.reported_by),
      forfeit:       _forfeitOf(m),
      forfeit_label: _forfeitLabel(_forfeitOf(m)),
      // 画面のボタン出し分け用
      can_edit:    _str(m.status) !== MATCH_APPROVED &&
                   (isOrganizer || myTeam === home || myTeam === away),
      can_approve: isOrganizer && _str(m.status) === MATCH_PENDING,
    });
  });

  rows.reverse();
  return { ok: true, data: rows };
}

/**
 * 1試合の明細を返す。得点・シュート・GK をまとめて取得する。
 *
 * payload: { match_id: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function getMatchDetail(token, payload) {
  var auth = _requireUser(token);
  if (!auth.ok) return auth;

  var matchId = _str(payload.match_id);
  if (!matchId) return { ok: false, error: "match_id は必須です。" };

  var m = findRow("Matches", "match_id", matchId);
  if (!m) return { ok: false, error: "試合が見つかりません。" };

  var playerNames = {};
  getSheetData("Players").forEach(function (p) {
    playerNames[_str(p.player_id)] = _str(p.name);
  });

  var nameOf = function (pid) {
    if (pid === OWN_GOAL_ID) return "オウンゴール";
    return playerNames[pid] || pid;
  };

  var teamNames = {};
  getSheetData("Teams").forEach(function (t) {
    teamNames[_str(t.team_id)] = _str(t.name);
  });

  var goals = [];
  getSheetData("MatchGoals").forEach(function (g) {
    if (_str(g.match_id) !== matchId) return;
    var sid = _str(g.scorer_id);
    var aid = _str(g.assist_id);
    var minute = _str(g.minute) === "" ? null : _num(g.minute);
    var added = _num(g.added_time);
    goals.push({
      team_id:     _str(g.team_id),
      team_name:   teamNames[_str(g.team_id)] || _str(g.team_id),
      scorer_id:   sid,
      scorer_name: nameOf(sid),
      is_own_goal: sid === OWN_GOAL_ID,
      assist_id:   aid,
      assist_name: aid ? nameOf(aid) : "",
      minute:       minute,
      added_time:   minute === null ? null : added,
      minute_label: _goalMinuteLabel(g.minute, g.added_time),
    });
  });

  // 時間の順に並べる。時間の無い得点（機能を足す前の試合）は入力順のまま後ろに置く
  goals.forEach(function (g, i) { g._i = i; });
  goals.sort(function (a, b) {
    var d = _goalSortKey(a) - _goalSortKey(b);
    return d !== 0 ? d : a._i - b._i;
  });
  goals.forEach(function (g) { delete g._i; });

  var positions = {};
  getSheetData("Players").forEach(function (p) {
    positions[_str(p.player_id)] = _str(p.position);
  });

  // 並びはシートの順のまま。途中出場の行は交代した順に並んでいる
  var lineups = [];
  _lineupRows().forEach(function (l) {
    if (_str(l.match_id) !== matchId) return;
    var pid = _str(l.player_id);
    var rid = _str(l.replaced_id);
    lineups.push({
      team_id:       _str(l.team_id),
      team_name:     teamNames[_str(l.team_id)] || _str(l.team_id),
      player_id:     pid,
      name:          nameOf(pid),
      position:      positions[pid] || "",
      role:          _str(l.role),
      replaced_id:   rid,
      replaced_name: rid ? nameOf(rid) : "",
    });
  });

  var teamStats = [];
  getSheetData("MatchTeamStats").forEach(function (s) {
    if (_str(s.match_id) !== matchId) return;
    teamStats.push({
      team_id:         _str(s.team_id),
      team_name:       teamNames[_str(s.team_id)] || _str(s.team_id),
      possession:      _num(s.possession),
      shots:           _num(s.shots),
      shots_on_target: _num(s.shots_on_target),
      passes:          _num(s.passes),
      passes_success:  _num(s.passes_success),
      crosses:         _num(s.crosses),
    });
  });

  var gkStats = [];
  getSheetData("MatchGKStats").forEach(function (s) {
    if (_str(s.match_id) !== matchId) return;
    gkStats.push({
      team_id:      _str(s.team_id),
      team_name:    teamNames[_str(s.team_id)] || _str(s.team_id),
      gk_player_id: _str(s.gk_player_id),
      gk_name:      nameOf(_str(s.gk_player_id)),
      saves:        _num(s.saves),
    });
  });

  return {
    ok: true,
    data: {
      match: {
        match_id:   matchId,
        season_id:  _str(m.season_id),
        stage:      _str(m.stage),
        round:      _str(m.round),
        tie_id:     _str(m.tie_id),
        leg:        _str(m.leg),
        home_team:  _str(m.home_team),
        home_name:  teamNames[_str(m.home_team)] || _str(m.home_team),
        away_team:  _str(m.away_team),
        away_name:  teamNames[_str(m.away_team)] || _str(m.away_team),
        home_score: _num(m.home_score),
        away_score: _num(m.away_score),
        home_pk:    _str(m.home_pk) === "" ? null : _num(m.home_pk),
        away_pk:    _str(m.away_pk) === "" ? null : _num(m.away_pk),
        status:     _str(m.status),
        forfeit:       _forfeitOf(m),
        forfeit_label: _forfeitLabel(_forfeitOf(m)),
      },
      goals: goals,
      lineups: lineups,
      team_stats: teamStats,
      gk_stats: gkStats,
    },
  };
}

// =============================================================================
// 検証
// =============================================================================

/**
 * 申請内容を検証する。問題があればエラーメッセージを返す。
 *
 * @param {Object} p        正規化済みの申請内容
 * @param {string} [selfId] 訂正時に自分自身を重複判定から除外する match_id
 * @param {boolean} [strict] 出場選手と得点時間を必須にするか（申請は true、訂正は false）
 * @returns {string|null} エラーメッセージ。問題なければ null
 */
function _validateMatchPayload(p, selfId, strict) {
  if (MATCH_STAGES.indexOf(p.stage) === -1) {
    return "stage が不正です: " + p.stage + "（許可: league / tournament / supercup）";
  }
  if (p.forfeit) {
    if (FORFEIT_KINDS.indexOf(p.forfeit) === -1) return "不戦の種類が不正です: " + p.forfeit;
    if (p.stage === STAGE_SUPERCUP) return "GMスーパーカップは不戦で登録できません。";
  }

  // スーパーカップは保存した2チームだけ。GMリーグ杯はトーナメント表のタイとレグにそろえる。
  // 以前は大会を選べば誰でも報告できてしまい、出場しないチームでもスーパーカップを選べた
  if (!p.homeTeam || !p.awayTeam) return "対戦チームを選んでください。";
  if (p.stage === STAGE_SUPERCUP) {
    var scErr = _applySuperCupRules(p);
    if (scErr) return scErr;
  }
  if (p.stage === STAGE_TOURNAMENT) {
    var cupErr = _applyCupBracketRules(p);
    if (cupErr) return cupErr;
  }
  if (!p.round) return "節（round）を入力してください。";
  if (!p.homeTeam || !p.awayTeam) return "対戦チームを選んでください。";
  if (p.homeTeam === p.awayTeam) return "同じチーム同士の試合は登録できません。";

  if (!findRow("Teams", "team_id", p.homeTeam)) return "ホームチームが見つかりません。";
  if (!findRow("Teams", "team_id", p.awayTeam)) return "アウェイチームが見つかりません。";

  if (p.homeScore < 0 || p.awayScore < 0) return "スコアに負の数は入力できません。";

  // 同一カード重複チェック（順不同。差戻は再申請できる）
  //
  // ⚠️ leg も比較に含める。2レグ制のトーナメントでは
  //    1stレグと2ndレグが「同じ節・同じ対戦（home/away 反転）」になるため、
  //    leg を見ないと 2ndレグが重複と誤判定されて登録できなくなる。
  var dup = null;
  getSheetData("Matches").forEach(function (m) {
    if (dup) return;
    if (_str(m.match_id) === selfId) return;
    if (_str(m.season_id) !== p.seasonId) return;
    if (_str(m.stage) !== p.stage) return;
    if (_str(m.round) !== p.round) return;
    if (_normalizeLeg(m.leg) !== _normalizeLeg(p.leg)) return;
    if (_str(m.status) === MATCH_REJECTED) return;

    var h = _str(m.home_team);
    var a = _str(m.away_team);
    var same =
      (h === p.homeTeam && a === p.awayTeam) ||
      (h === p.awayTeam && a === p.homeTeam);
    if (same) dup = m;
  });

  if (dup) {
    return (
      "同じ節・同じ対戦の試合が既に登録されています（状態: " +
      _str(dup.status) + "）。差し戻されたものは再申請できます。" +
      (p.stage === STAGE_TOURNAMENT ? "2レグ制の場合はレグ（1st / 2nd）を指定してください。" : "")
    );
  }

  // 不戦は得点者・スタッツ・GK を持たない（_normalizeMatchPayload で空にしてある）
  if (p.forfeit) return null;

  // 得点者の件数とスコアの一致
  var homeGoals = 0;
  var awayGoals = 0;
  for (var i = 0; i < p.goals.length; i++) {
    var g = p.goals[i];
    if (g.team_id === p.homeTeam) homeGoals++;
    else if (g.team_id === p.awayTeam) awayGoals++;
    else return "得点の team_id が対戦チームのどちらでもありません。";
  }

  if (homeGoals !== p.homeScore) {
    return "ホームの得点者が " + homeGoals + " 件ですが、スコアは " + p.homeScore + " です。一致させてください。";
  }
  if (awayGoals !== p.awayScore) {
    return "アウェイの得点者が " + awayGoals + " 件ですが、スコアは " + p.awayScore + " です。一致させてください。";
  }

  // 得点者・アシストの所属確認
  var rosterOf = _rosterMembership(p.seasonId);

  var lineupErr = _validateLineups(p, rosterOf, strict);
  if (lineupErr) return lineupErr;
  var timeErr = _validateGoalTimes(p, strict);
  if (timeErr) return timeErr;

  // 出場選手を入れたチームは、得点者・アシスト・GK をその中から選ぶ
  var played = {};
  var lineupTeams = {};
  p.lineups.forEach(function (l) {
    played[_pairKey(l.team_id, l.player_id)] = true;
    lineupTeams[l.team_id] = true;
  });
  var notPlayed = function (teamId, playerId) {
    return lineupTeams[teamId] && !played[_pairKey(teamId, playerId)];
  };

  for (var j = 0; j < p.goals.length; j++) {
    var goal = p.goals[j];

    if (goal.scorer_id === OWN_GOAL_ID) {
      if (goal.assist_id) return "オウンゴールにアシストは付けられません。";
      continue;
    }

    if (!goal.scorer_id) return "得点者を選んでください。";
    if (!rosterOf[_pairKey(goal.team_id, goal.scorer_id)]) {
      return "得点者がそのチームに所属していません。";
    }
    if (notPlayed(goal.team_id, goal.scorer_id)) {
      return "得点者が出場選手に入っていません。先発か途中出場に入れてください。";
    }
    if (goal.assist_id) {
      if (goal.assist_id === goal.scorer_id) {
        return "得点者とアシストが同じ選手になっています。";
      }
      if (goal.assist_id === OWN_GOAL_ID) {
        return "アシストにオウンゴールは指定できません。";
      }
      if (!rosterOf[_pairKey(goal.team_id, goal.assist_id)]) {
        return "アシスト者がそのチームに所属していません。";
      }
      if (notPlayed(goal.team_id, goal.assist_id)) {
        return "アシスト者が出場選手に入っていません。先発か途中出場に入れてください。";
      }
    }
  }

  // チームスタッツ
  //
  // 支配率の合計が100にならない場合は弾かない。
  // eFootball の表示は四捨五入で 49/50 のようにずれることがあり、
  // 入力どおりに残せないと写し取る意味が薄れる。おかしければ画面側で知らせる。
  for (var k = 0; k < p.teamStats.length; k++) {
    var s = p.teamStats[k];
    if (s.team_id !== p.homeTeam && s.team_id !== p.awayTeam) {
      return "チームスタッツの team_id が対戦チームのどちらでもありません。";
    }
    if (s.shots < 0 || s.shots_on_target < 0 || s.passes < 0 ||
        s.passes_success < 0 || s.crosses < 0 || s.possession < 0) {
      return "チームスタッツに負の数は入力できません。";
    }
    if (s.shots_on_target > s.shots) {
      return "枠内シュートがシュート数を上回っています。";
    }
    if (s.passes_success > s.passes) {
      return "パス成功数がパス数を上回っています。";
    }
    if (s.possession > 100) {
      return "ボール支配率は100%以下で入力してください。";
    }
  }

  // GK 統計（position=GK は必須にしない。特例の手打ち追加を許容するため）
  for (var l = 0; l < p.gkStats.length; l++) {
    var gk = p.gkStats[l];
    if (gk.team_id !== p.homeTeam && gk.team_id !== p.awayTeam) {
      return "GK 統計の team_id が対戦チームのどちらでもありません。";
    }
    if (!gk.gk_player_id) return "起用 GK を選んでください。";
    if (!rosterOf[_pairKey(gk.team_id, gk.gk_player_id)]) {
      return "起用 GK がそのチームに所属していません。";
    }
    if (notPlayed(gk.team_id, gk.gk_player_id)) {
      return "起用 GK が出場選手に入っていません。先発か途中出場に入れてください。";
    }
    if (gk.saves < 0) return "セーブ数に負の数は入力できません。";
  }

  return null;
}

/**
 * 出場選手を検証する。問題なければ空文字。
 *
 * 先発はチームごとに lineup_starters 名（既定11）。途中出場の人数は決めない。
 * 申請（strict）では両チームとも必須。訂正では、入れたチームだけ人数を確かめる。
 *
 * @param {Object} p
 * @param {Object} rosterOf _rosterMembership の戻り
 * @param {boolean} strict
 * @returns {string}
 */
function _validateLineups(p, rosterOf, strict) {
  var need = getConfigNumOr("lineup_starters", 11);
  var seen = {};
  var starters = {};
  var has = {};

  for (var i = 0; i < p.lineups.length; i++) {
    var l = p.lineups[i];
    if (l.team_id !== p.homeTeam && l.team_id !== p.awayTeam) {
      return "出場選手の team_id が対戦チームのどちらでもありません。";
    }
    if (!l.player_id) return "出場選手を選んでください。";
    if (LINEUP_ROLES.indexOf(l.role) === -1) return "出場の区分が不正です: " + l.role;
    if (seen[l.player_id]) return "同じ選手が出場選手に2回入っています。";
    seen[l.player_id] = true;
    if (!rosterOf[_pairKey(l.team_id, l.player_id)]) {
      return "出場選手がそのチームに所属していません。";
    }
    has[l.team_id] = true;
    if (l.role === LINEUP_STARTER) starters[l.team_id] = (starters[l.team_id] || 0) + 1;
  }

  var sides = [[p.homeTeam, "ホーム"], [p.awayTeam, "アウェイ"]];
  for (var k = 0; k < sides.length; k++) {
    var tid = sides[k][0];
    if (!strict && !has[tid]) continue;
    var n = starters[tid] || 0;
    if (n !== need) {
      return sides[k][1] + "の先発が " + n + " 名です。" + need + " 名にしてください。";
    }
  }
  return _validateSubstitutions(p, strict);
}

/**
 * 交代を検証する。問題なければ空文字。
 *
 * 途中出場の行の並びを交代した順として、1件ずつピッチの顔ぶれを入れ替えていく。
 * 退く選手（replaced_id）は、その時点でピッチにいる同じチームの選手であること。
 * 途中出場した選手をさらに交代させるときは、その選手が入った行より後に置く。
 * 訂正（strict でない）では replaced_id の無い途中出場も通す（古い入力を直せるように）。
 *
 * @param {Object} p
 * @param {boolean} strict
 * @returns {string}
 */
function _validateSubstitutions(p, strict) {
  var onPitch = {};
  p.lineups.forEach(function (l) {
    if (l.role === LINEUP_STARTER) onPitch[_pairKey(l.team_id, l.player_id)] = true;
  });

  var max = _subsMax(p.stage);
  var count = {};
  for (var i = 0; i < p.lineups.length; i++) {
    var s = p.lineups[i];
    if (s.role !== LINEUP_SUB) continue;
    count[s.team_id] = (count[s.team_id] || 0) + 1;
    if (count[s.team_id] > max) {
      var side = s.team_id === p.homeTeam ? "ホーム" : "アウェイ";
      return side + "の交代が " + max + " 人を超えています。" +
        _stageName(p.stage) + "の交代は1チーム " + max + " 人までです。";
    }
    var inKey = _pairKey(s.team_id, s.player_id);
    if (!s.replaced_id) {
      if (strict) return "途中出場の選手と交代で退いた選手（OUT）を選んでください。";
      onPitch[inKey] = true;
      continue;
    }
    if (s.replaced_id === s.player_id) return "交代で入った選手と退いた選手が同じです。";
    var outKey = _pairKey(s.team_id, s.replaced_id);
    if (!onPitch[outKey]) {
      return "交代で退いた選手が、その時点でピッチにいません。" +
        "先発か、その交代より前に途中出場した同じチームの選手を選んでください。";
    }
    delete onPitch[outKey];
    onPitch[inKey] = true;
  }
  return "";
}

/**
 * 1チームが1試合で交代できる人数。
 * リーグ戦は subs_max_league（既定5）、GMリーグ杯・GMスーパーカップは subs_max_cup（既定6）。
 *
 * @param {string} stage
 * @returns {number}
 */
function _subsMax(stage) {
  return stage === STAGE_LEAGUE
    ? getConfigNumOr("subs_max_league", 5)
    : getConfigNumOr("subs_max_cup", 6);
}

/**
 * 大会の表示名（エラー文に使う）。
 *
 * @param {string} stage
 * @returns {string}
 */
function _stageName(stage) {
  if (stage === STAGE_TOURNAMENT) return "GMリーグ杯";
  if (stage === STAGE_SUPERCUP) return "GMスーパーカップ";
  return "リーグ戦";
}

/**
 * 得点時間を検証する。問題なければ空文字。
 *
 * @param {Object} p
 * @param {boolean} strict 申請では全得点に時間を求める
 * @returns {string}
 */
function _validateGoalTimes(p, strict) {
  for (var i = 0; i < p.goals.length; i++) {
    var g = p.goals[i];
    if (g.minute === "") {
      if (g.added_time !== "") return "アディショナルタイムだけでなく、得点した分も入力してください。";
      if (strict) return "得点時間（分）を入力してください。";
      continue;
    }
    if (g.minute < 1 || g.minute > GOAL_MINUTE_MAX) {
      return "得点時間は1〜" + GOAL_MINUTE_MAX + "分で入力してください。";
    }
    if (g.added_time === "") continue;
    if (g.added_time < 0 || g.added_time > GOAL_ADDED_MAX) {
      return "アディショナルタイムは0〜" + GOAL_ADDED_MAX + "分で入力してください。";
    }
    if (GOAL_ADDED_AT.indexOf(g.minute) === -1) {
      return "アディショナルタイムは45分・90分（延長は105分・120分）の後にだけ付けられます（" +
        g.minute + "+" + g.added_time + " になっています）。";
    }
  }
  return "";
}

/**
 * leg の表記ゆれを吸収する。
 * 空文字・"-"・未入力はすべて「レグ指定なし」として同一に扱う。
 *
 * @param {*} v
 * @returns {string}
 */
function _normalizeLeg(v) {
  var s = _str(v);
  return s === "-" ? "" : s;
}

/**
 * 「team_id|player_id」をキーに、そのシーズンの在籍履歴を引けるようにする。
 * status は問わない（移籍前の試合を報告できるようにするため）。
 *
 * @param {string} seasonId
 * @returns {Object}
 */
function _rosterMembership(seasonId) {
  var map = {};
  getSheetData("Rosters").forEach(function (r) {
    if (_str(r.season_id) !== seasonId) return;
    map[_pairKey(r.team_id, r.player_id)] = true;
  });
  return map;
}

/**
 * 申請 payload を正規化する。
 *
 * @param {Object} payload
 * @returns {Object}
 */
function _normalizeMatchPayload(payload) {
  var homeTeam = _str(payload.home_team);
  var awayTeam = _str(payload.away_team);

  var goals = (payload.goals || []).map(function (g) {
    var minute = _str(g.minute) === "" ? "" : Math.floor(_num(g.minute));
    var added = _str(g.added_time) === "" ? "" : Math.floor(_num(g.added_time));
    if (added === 0) added = "";
    return {
      team_id:    _str(g.team_id),
      scorer_id:  _str(g.scorer_id),
      assist_id:  _str(g.assist_id),
      minute:     minute,
      added_time: added,
    };
  });

  var lineups = (payload.lineups || []).map(function (l) {
    var role = _str(l.role);
    return {
      team_id:     _str(l.team_id),
      player_id:   _str(l.player_id),
      role:        role,
      replaced_id: role === LINEUP_SUB ? _str(l.replaced_id) : "",
    };
  });

  var teamStats = (payload.team_stats || []).map(function (s) {
    return {
      team_id:         _str(s.team_id),
      possession:      Math.round(_num(s.possession) * 10) / 10,
      shots:           Math.floor(_num(s.shots)),
      shots_on_target: Math.floor(_num(s.shots_on_target)),
      passes:          Math.floor(_num(s.passes)),
      passes_success:  Math.floor(_num(s.passes_success)),
      crosses:         Math.floor(_num(s.crosses)),
    };
  });

  var gkStats = (payload.gk_stats || []).map(function (s) {
    return {
      team_id:      _str(s.team_id),
      gk_player_id: _str(s.gk_player_id),
      saves:        Math.floor(_num(s.saves)),
    };
  });

  // 不戦はスコアをこちらで決め、得点者・スタッツ・GK は捨てる。
  // 画面から何が送られてきても、集計に入る値は同じになるようにする
  var forfeit = _str(payload.forfeit);
  if (FORFEIT_KINDS.indexOf(forfeit) !== -1) {
    var fs = getConfigNumOr("forfeit_score", 3);
    var out = {
      seasonId:  _str(payload.season_id),
      stage:     _str(payload.stage) || STAGE_LEAGUE,
      round:     _str(payload.round),
      tieId:     _str(payload.tie_id),
      leg:       _str(payload.leg),
      homeTeam:  homeTeam,
      awayTeam:  awayTeam,
      homeScore: forfeit === FORFEIT_HOME_WIN ? fs : 0,
      awayScore: forfeit === FORFEIT_AWAY_WIN ? fs : 0,
      homePk:    "",
      awayPk:    "",
      goals:     [],
      lineups:   [],
      teamStats: [],
      gkStats:   [],
      forfeit:   forfeit,
    };
    return out;
  }

  return {
    forfeit:   forfeit,
    seasonId:  _str(payload.season_id),
    stage:     _str(payload.stage) || STAGE_LEAGUE,
    round:     _str(payload.round),
    tieId:     _str(payload.tie_id),
    leg:       _str(payload.leg),
    homeTeam:  homeTeam,
    awayTeam:  awayTeam,
    homeScore: Math.floor(_num(payload.home_score)),
    awayScore: Math.floor(_num(payload.away_score)),
    homePk:    _str(payload.home_pk) === "" ? "" : Math.floor(_num(payload.home_pk)),
    awayPk:    _str(payload.away_pk) === "" ? "" : Math.floor(_num(payload.away_pk)),
    goals:     goals,
    lineups:   lineups,
    teamStats: teamStats,
    gkStats:   gkStats,
  };
}

// =============================================================================
// 申請
// =============================================================================

/**
 * 試合結果を申請する。
 *
 * Matches + MatchGoals + MatchTeamStats + MatchGKStats をまとめて保存する。
 * status は 申請中。集計に載るのは主催者が承認してから。
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function submitMatchResult(token, payload) {
  var auth = _requireUser(token);
  if (!auth.ok) return auth;

  var user = auth.data;
  var p = _normalizeMatchPayload(payload);

  if (!p.seasonId) return { ok: false, error: "season_id は必須です。" };
  if (!findRow("Seasons", "season_id", p.seasonId)) {
    return { ok: false, error: "シーズンが見つかりません。" };
  }

  // 申請できるのは当事者チームのオーナーか主催者
  var isOrganizer = user.role === "organizer";
  var myTeam = _str(user.team_id);
  if (!isOrganizer && myTeam !== p.homeTeam && myTeam !== p.awayTeam) {
    return { ok: false, error: "自チームが出場していない試合は申請できません。" };
  }
  if (p.forfeit && !isOrganizer) {
    return { ok: false, error: "不戦の登録は主催者だけができます。" };
  }

  return withLock(function () {
    var err = _validateMatchPayload(p, null, true);
    if (err) return { ok: false, error: err };
    if (p.forfeit) {
      var colErr = _forfeitHeaderError();
      if (colErr) return { ok: false, error: colErr };
    }
    var detailErr = _matchDetailSheetError(p);
    if (detailErr) return { ok: false, error: detailErr };

    // 不戦は主催者の判定なので、登録した時点で承認済みにする
    var status = p.forfeit ? MATCH_APPROVED : MATCH_PENDING;
    var matchId = generateId("m_");

    appendRow("Matches", {
      match_id:    matchId,
      season_id:   p.seasonId,
      stage:       p.stage,
      round:       p.round,
      tie_id:      p.tieId,
      leg:         p.leg,
      home_team:   p.homeTeam,
      away_team:   p.awayTeam,
      home_score:  p.homeScore,
      away_score:  p.awayScore,
      home_pk:     p.homePk,
      away_pk:     p.awayPk,
      status:      status,
      reported_by: _str(user.user_id),
      forfeit:     p.forfeit,
    });

    _writeMatchChildren(matchId, p);

    return {
      ok: true,
      data: { match_id: matchId, status: status, forfeit: p.forfeit },
    };
  });
}

/**
 * 子テーブル（得点・シュート・GK）を書き込む。
 * 呼び出し元で withLock 済みであること。
 *
 * @param {string} matchId
 * @param {Object} p
 */
function _writeMatchChildren(matchId, p) {
  var goalRows = p.goals.map(function (g) {
    return {
      match_id:   matchId,
      team_id:    g.team_id,
      scorer_id:  g.scorer_id,
      assist_id:  g.assist_id,
      minute:     g.minute,
      added_time: g.added_time,
    };
  });

  var lineupRows = (p.lineups || []).map(function (l) {
    return {
      match_id:    matchId,
      team_id:     l.team_id,
      player_id:   l.player_id,
      role:        l.role,
      replaced_id: l.replaced_id || "",
    };
  });

  var statRows = p.teamStats.map(function (s) {
    return {
      match_id:        matchId,
      team_id:         s.team_id,
      possession:      s.possession,
      shots:           s.shots,
      shots_on_target: s.shots_on_target,
      passes:          s.passes,
      passes_success:  s.passes_success,
      crosses:         s.crosses,
    };
  });

  var gkRows = p.gkStats.map(function (s) {
    return {
      match_id:     matchId,
      team_id:      s.team_id,
      gk_player_id: s.gk_player_id,
      saves:        s.saves,
    };
  });

  _appendRowsBatch("MatchGoals", goalRows);
  _appendRowsBatch("MatchLineups", lineupRows);
  _appendRowsBatch("MatchTeamStats", statRows);
  _appendRowsBatch("MatchGKStats", gkRows);
}

/**
 * 指定試合の子テーブル行をすべて削除する。訂正時に使う。
 *
 * @param {string} matchId
 * @returns {number} 削除した行数
 */
function _deleteMatchChildren(matchId) {
  var total = 0;
  ["MatchGoals", "MatchLineups", "MatchTeamStats", "MatchGKStats"].forEach(function (name) {
    // MatchLineups は setupAll を実行するまで無い
    if (!getSpreadsheet().getSheetByName(name)) return;
    var sheet = getSheet(name);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) return;

    var idx = values[0].indexOf("match_id");
    if (idx === -1) return;

    for (var i = values.length - 1; i >= 1; i--) {
      if (String(values[i][idx]) === matchId) {
        sheet.deleteRow(i + 1);
        total++;
      }
    }
  });
  return total;
}

// =============================================================================
// 承認・差戻・訂正（主催者専用）
// =============================================================================

/**
 * 試合を承認する。承認された試合だけが順位表・ランキングに載る。
 *
 * payload: { match_id: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function approveMatch(token, payload) {
  var auth = _requireOrganizer(token);
  if (!auth.ok) return auth;

  var matchId = _str(payload.match_id);
  if (!matchId) return { ok: false, error: "match_id は必須です。" };

  return withLock(function () {
    var m = findRow("Matches", "match_id", matchId);
    if (!m) return { ok: false, error: "試合が見つかりません。" };
    if (_str(m.status) !== MATCH_PENDING) {
      return { ok: false, error: "申請中の試合のみ承認できます（現在: " + _str(m.status) + "）。" };
    }

    updateRow("Matches", "match_id", matchId, { status: MATCH_APPROVED });
    return { ok: true, data: { match_id: matchId, status: MATCH_APPROVED } };
  });
}

/**
 * 試合を差し戻す。行と子テーブルは監査のため残す。
 *
 * payload: { match_id: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function rejectMatch(token, payload) {
  var auth = _requireOrganizer(token);
  if (!auth.ok) return auth;

  var matchId = _str(payload.match_id);
  if (!matchId) return { ok: false, error: "match_id は必須です。" };

  return withLock(function () {
    var m = findRow("Matches", "match_id", matchId);
    if (!m) return { ok: false, error: "試合が見つかりません。" };
    if (_str(m.status) === MATCH_REJECTED) {
      return { ok: false, error: "既に差戻済みです。" };
    }

    updateRow("Matches", "match_id", matchId, { status: MATCH_REJECTED });
    return { ok: true, data: { match_id: matchId, status: MATCH_REJECTED } };
  });
}

/**
 * 試合を訂正する。承認済みも含め全項目を差し替える。
 *
 * 子テーブルは一度削除してから入れ直す。
 * status は指定があればそれに、無ければ元の status を維持する。
 *
 * payload: submitMatchResult と同じ + { match_id: string, status?: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function correctMatch(token, payload) {
  var auth = _requireOrganizer(token);
  if (!auth.ok) return auth;

  var matchId = _str(payload.match_id);
  if (!matchId) return { ok: false, error: "match_id は必須です。" };

  return withLock(function () {
    var m = findRow("Matches", "match_id", matchId);
    if (!m) return { ok: false, error: "試合が見つかりません。" };

    var p = _normalizeMatchPayload(payload);
    // season_id は元の試合のものを正とする（付け替えは想定しない）
    p.seasonId = _str(m.season_id);

    // 出場選手と得点時間は必須にしない。機能を足す前の試合を直せなくなるため
    var err = _validateMatchPayload(p, matchId, false);
    if (err) return { ok: false, error: err };
    if (p.forfeit) {
      var colErr = _forfeitHeaderError();
      if (colErr) return { ok: false, error: colErr };
    }
    var detailErr = _matchDetailSheetError(p);
    if (detailErr) return { ok: false, error: detailErr };

    // 不戦に直したものは承認済みにする（主催者の判定なので、改めて承認を待たない）
    var nextStatus = _str(payload.status) || (p.forfeit ? MATCH_APPROVED : _str(m.status));
    if ([MATCH_PENDING, MATCH_APPROVED, MATCH_REJECTED].indexOf(nextStatus) === -1) {
      return { ok: false, error: "status が不正です: " + nextStatus };
    }

    updateRow("Matches", "match_id", matchId, {
      stage:      p.stage,
      round:      p.round,
      tie_id:     p.tieId,
      leg:        p.leg,
      home_team:  p.homeTeam,
      away_team:  p.awayTeam,
      home_score: p.homeScore,
      away_score: p.awayScore,
      home_pk:    p.homePk,
      away_pk:    p.awayPk,
      status:     nextStatus,
      forfeit:    p.forfeit,
    });

    var removed = _deleteMatchChildren(matchId);
    _writeMatchChildren(matchId, p);

    return {
      ok: true,
      data: { match_id: matchId, status: nextStatus, replaced_rows: removed },
    };
  });
}
