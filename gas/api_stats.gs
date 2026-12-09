/**
 * api_stats.gs — Phase 6: 集計表示 の action ハンドラ
 *
 * 全ロールが閲覧できる読み取り専用の集計。
 *   getStandings  — リーグ順位表
 *   getTournament — トーナメント表（tie_id で2レグを束ねる）
 *   getTeamStats  — チーム別スタッツ（合計と1試合あたり）
 *   getRankings   — 得点 / アシスト / セーブ数 / 1試合あたりセーブ / シュートセーブ率
 *
 * 平均を出すのは GK のセーブ数だけ。
 * 得点とアシストは累計で競うものなので平均は添えない。
 *
 * 設計原則5
 *   集計対象は status=承認 の試合のみ。順位表・ランキングはシートに保存せず毎回導出する。
 *
 * 確定仕様（SPEC.md §10）
 *   - リーグ順位表はシーズン1・シーズン2を合算した1つの表
 *   - タイブレーク: 勝点 → 得失点差 → 総得点 → 直接対決（同点チーム間のミニリーグ）
 *     それでも並ぶ場合は同順位として表示する
 *   - トーナメントはアウェイゴールを採用せず合計スコアのみ。同点は PK
 *   - 得点ランキングはオウンゴール（scorer_id = OWN_GOAL_ID）を除外
 *   - シュートセーブ率は最低出場試合数（Config）を満たす GK のみ
 */

// =============================================================================
// 共通
// =============================================================================

/**
 * 指定シーズンの承認済み試合を返す。
 *
 * @param {string} seasonId
 * @param {string} [stage] 指定すると stage で絞る
 * @returns {Object[]}
 */
function _approvedMatches(seasonId, stage) {
  return getSheetData("Matches").filter(function (m) {
    if (_str(m.season_id) !== seasonId) return false;
    if (_str(m.status) !== MATCH_APPROVED) return false;
    if (stage && _str(m.stage) !== stage) return false;
    return true;
  });
}

/**
 * team_id → チーム名 の対応表を返す。
 *
 * @returns {Object}
 */
function _teamNameMap() {
  var map = {};
  getSheetData("Teams").forEach(function (t) {
    map[_str(t.team_id)] = _str(t.name);
  });
  return map;
}

/**
 * player_id → { name, position } の対応表を返す。
 *
 * @returns {Object}
 */
function _playerInfoMap() {
  var map = {};
  getSheetData("Players").forEach(function (p) {
    map[_str(p.player_id)] = { name: _str(p.name), position: _str(p.position) };
  });
  return map;
}

// =============================================================================
// 順位表
// =============================================================================

/**
 * リーグ順位表を返す。
 *
 * シーズン1・シーズン2を区別せず、承認済みのリーグ戦をすべて合算する。
 *
 * payload: { season_id: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function getStandings(token, payload) {
  if (token !== PUBLIC_ACCESS) {
    var auth = _requireUser(token);
    if (!auth.ok) return auth;
  }

  var seasonId = _str(payload.season_id);
  if (!seasonId) return { ok: false, error: "season_id は必須です。" };

  var winPts = getConfigNum("win_points", 3);
  var drawPts = getConfigNum("draw_points", 1);

  var teamNames = _teamNameMap();
  var d = _divisionsOf(seasonId);

  // division を指定するとそのリーグだけを集計する。
  // 一部制のシーズンでは全チームが GM1 なので、指定しなくても結果は同じ。
  var division = _str(payload.division);
  var inDivision = function (teamId) {
    if (!division) return true;
    return _divisionOf(d.map, teamId) === division;
  };

  var matches = _approvedMatches(seasonId, STAGE_LEAGUE).filter(function (m) {
    return inDivision(_str(m.home_team)) && inDivision(_str(m.away_team));
  });

  // 参加チーム（0試合でも表に出す）
  var rows = {};
  var ensure = function (tid) {
    if (!rows[tid]) {
      rows[tid] = {
        team_id: tid,
        team_name: teamNames[tid] || tid,
        owner_memo: d.memo[tid] || "",
        played: 0, won: 0, drawn: 0, lost: 0,
        gf: 0, ga: 0, gd: 0, points: 0,
      };
    }
    return rows[tid];
  };

  // 誰が出ていたかは SeasonTeams に名簿があればそれで決める。
  // 過去シーズンには今いないチームがいて、今のチームはいない。
  // active だけで決めると、出ていないチームが 0試合 で並んでしまう。
  //
  // 名簿が無いシーズンは、そのシーズンに在籍記録があるチームで決める。
  // 以前は active なチームで代用していたため、Season15 から参加した
  // 横浜F・マリノスが Season14 の順位表に 0試合 で並んでいた。
  // 在籍記録も無い（始まる前の）シーズンだけ active なチームで代用する。
  if (d.roster.length > 0) {
    d.roster.forEach(function (tid) {
      if (inDivision(tid)) ensure(tid);
    });
  } else {
    var inSeason = _teamsWithRosters(seasonId);
    var fromRosters = Object.keys(inSeason);

    if (fromRosters.length > 0) {
      fromRosters.forEach(function (tid) {
        if (inDivision(tid)) ensure(tid);
      });
    } else {
      getSheetData("Teams").forEach(function (t) {
        var tid = _str(t.team_id);
        if (_toBool(t.active) && inDivision(tid)) ensure(tid);
      });
    }
  }

  matches.forEach(function (m) {
    var home = _str(m.home_team);
    var away = _str(m.away_team);
    var hs = _num(m.home_score);
    var as = _num(m.away_score);

    var h = ensure(home);
    var a = ensure(away);

    h.played++; a.played++;
    h.gf += hs; h.ga += as;
    a.gf += as; a.ga += hs;

    // 両者不戦敗は 0-0 だが引き分けではない。両チームとも負け・勝点0
    if (_forfeitOf(m) === FORFEIT_BOTH) {
      h.lost++; a.lost++;
    } else if (hs > as) {
      h.won++; a.lost++;
      h.points += winPts;
    } else if (hs < as) {
      a.won++; h.lost++;
      a.points += winPts;
    } else {
      h.drawn++; a.drawn++;
      h.points += drawPts;
      a.points += drawPts;
    }
  });

  var list = Object.keys(rows).map(function (k) {
    var r = rows[k];
    r.gd = r.gf - r.ga;
    return r;
  });

  _assignStandingRanks(list, matches, winPts, drawPts);

  return {
    ok: true,
    data: {
      season_id: seasonId,
      division: division || (d.twoDivision ? "" : DIVISION_GM1),
      two_division: d.twoDivision,
      format: d.twoDivision ? "二部制" : "一部制",
      match_count: matches.length,
      win_points: winPts,
      draw_points: drawPts,
      table: list,
    },
  };
}

/**
 * 順位表を並べ替えて rank を振る。
 *
 * 比較順:
 *   1. 勝点
 *   2. 得失点差
 *   3. 総得点
 *   4. 直接対決（同点チーム同士のミニリーグ: 勝点 → 得失点差 → 総得点）
 *
 * 4段階すべて並んだ場合は同順位にする（次の順位はその分飛ぶ）。
 *
 * @param {Object[]} list    順位表の行（破壊的に並べ替える）
 * @param {Object[]} matches 承認済みリーグ戦
 * @param {number} winPts
 * @param {number} drawPts
 */
function _assignStandingRanks(list, matches, winPts, drawPts) {
  // まず上位3条件で並べる
  list.sort(function (a, b) {
    if (b.points !== a.points) return b.points - a.points;
    if (b.gd !== a.gd) return b.gd - a.gd;
    return b.gf - a.gf;
  });

  // 上位3条件が同じチームをグループにまとめ、その中を直接対決で並べ替える
  var i = 0;
  while (i < list.length) {
    var j = i + 1;
    while (
      j < list.length &&
      list[j].points === list[i].points &&
      list[j].gd === list[i].gd &&
      list[j].gf === list[i].gf
    ) {
      j++;
    }

    if (j - i > 1) {
      var group = list.slice(i, j);
      var h2h = _headToHead(group, matches, winPts, drawPts);

      group.sort(function (a, b) {
        var x = h2h[a.team_id];
        var y = h2h[b.team_id];
        if (y.points !== x.points) return y.points - x.points;
        if (y.gd !== x.gd) return y.gd - x.gd;
        return y.gf - x.gf;
      });

      group.forEach(function (g) {
        g.h2h = h2h[g.team_id];
      });

      for (var k = 0; k < group.length; k++) list[i + k] = group[k];
    }

    i = j;
  }

  // rank を振る。4条件すべて同じなら同順位
  var rank = 0;
  for (var n = 0; n < list.length; n++) {
    var same =
      n > 0 &&
      list[n].points === list[n - 1].points &&
      list[n].gd === list[n - 1].gd &&
      list[n].gf === list[n - 1].gf &&
      _sameH2H(list[n].h2h, list[n - 1].h2h);

    if (!same) rank = n + 1;
    list[n].rank = rank;
    list[n].tied = same || (n + 1 < list.length && false);
  }

  // 同順位フラグを両側に立て直す
  for (var p = 0; p < list.length; p++) {
    list[p].tied = list.filter(function (x) { return x.rank === list[p].rank; }).length > 1;
  }
}

/**
 * 直接対決の成績が同じかどうか。どちらも未算出なら同じとみなす。
 *
 * @param {Object|undefined} a
 * @param {Object|undefined} b
 * @returns {boolean}
 */
function _sameH2H(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.points === b.points && a.gd === b.gd && a.gf === b.gf;
}

/**
 * 指定チーム群の中だけで行われた試合を集計する（ミニリーグ）。
 *
 * @param {Object[]} group
 * @param {Object[]} matches
 * @param {number} winPts
 * @param {number} drawPts
 * @returns {Object} team_id → { points, gd, gf, played }
 */
function _headToHead(group, matches, winPts, drawPts) {
  var inGroup = {};
  group.forEach(function (g) { inGroup[g.team_id] = true; });

  var acc = {};
  group.forEach(function (g) {
    acc[g.team_id] = { points: 0, gf: 0, ga: 0, gd: 0, played: 0 };
  });

  matches.forEach(function (m) {
    var home = _str(m.home_team);
    var away = _str(m.away_team);
    if (!inGroup[home] || !inGroup[away]) return;

    var hs = _num(m.home_score);
    var as = _num(m.away_score);

    acc[home].played++; acc[away].played++;
    acc[home].gf += hs; acc[home].ga += as;
    acc[away].gf += as; acc[away].ga += hs;

    if (_forfeitOf(m) === FORFEIT_BOTH) return;
    if (hs > as) acc[home].points += winPts;
    else if (hs < as) acc[away].points += winPts;
    else { acc[home].points += drawPts; acc[away].points += drawPts; }
  });

  Object.keys(acc).forEach(function (k) {
    acc[k].gd = acc[k].gf - acc[k].ga;
  });

  return acc;
}

// =============================================================================
// トーナメント
// =============================================================================

/**
 * トーナメント表を返す。
 *
 * tie_id が同じ試合を1つのタイとして束ね、合計スコアで勝ち上がりを判定する。
 * アウェイゴールは採用しない。合計が並んだ場合は PK で決める。
 * tie_id が空の試合は単発として1試合＝1タイ扱いにする。
 *
 * payload: { season_id: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function getTournament(token, payload) {
  if (token !== PUBLIC_ACCESS) {
    var auth = _requireUser(token);
    if (!auth.ok) return auth;
  }

  var seasonId = _str(payload.season_id);
  if (!seasonId) return { ok: false, error: "season_id は必須です。" };

  var teamNames = _teamNameMap();

  // stage を指定できるようにする。既定は GMリーグ杯（tournament）。
  // スーパーカップは1試合なので stage=supercup で別に取得する。
  var stage = _str(payload.stage) || STAGE_TOURNAMENT;
  var matches = _approvedMatches(seasonId, stage);

  var ties = {};
  var order = [];

  matches.forEach(function (m) {
    var key = _str(m.tie_id) || "single_" + _str(m.match_id);
    if (!ties[key]) {
      ties[key] = { tie_id: _str(m.tie_id), round: _str(m.round), legs: [] };
      order.push(key);
    }
    ties[key].legs.push(m);
  });

  var result = order.map(function (key) {
    var tie = ties[key];

    // レグ順に並べる（1st → 2nd）。leg が無ければ入力順
    tie.legs.sort(function (a, b) {
      var la = _num(a.leg) || 0;
      var lb = _num(b.leg) || 0;
      return la - lb;
    });

    var first = tie.legs[0];
    // 合計は「1stレグのホーム側」を基準にする
    var teamA = _str(first.home_team);
    var teamB = _str(first.away_team);

    var aggA = 0;
    var aggB = 0;
    var pkA = null;
    var pkB = null;

    var legs = tie.legs.map(function (m) {
      var home = _str(m.home_team);
      var away = _str(m.away_team);
      var hs = _num(m.home_score);
      var as = _num(m.away_score);

      if (home === teamA) { aggA += hs; aggB += as; }
      else { aggA += as; aggB += hs; }

      // PK は入力されている試合のもの（通常は最終レグ）を採用
      if (_str(m.home_pk) !== "" && _str(m.away_pk) !== "") {
        if (home === teamA) { pkA = _num(m.home_pk); pkB = _num(m.away_pk); }
        else { pkA = _num(m.away_pk); pkB = _num(m.home_pk); }
      }

      return {
        match_id:   _str(m.match_id),
        leg:        _str(m.leg),
        round:      _str(m.round),
        home_team:  home,
        home_name:  teamNames[home] || home,
        away_team:  away,
        away_name:  teamNames[away] || away,
        home_score: hs,
        away_score: as,
        home_pk:    _str(m.home_pk) === "" ? null : _num(m.home_pk),
        away_pk:    _str(m.away_pk) === "" ? null : _num(m.away_pk),
        forfeit:    _forfeitOf(m),
      };
    });

    // 勝者判定（両者不戦敗 → 合計 → PK）
    var winner = "";
    var decided_by = "";
    var bothOut = legs.some(function (l) { return l.forfeit === FORFEIT_BOTH; });

    if (bothOut) { decided_by = "両者不戦敗"; }
    else if (aggA > aggB) { winner = teamA; decided_by = "合計スコア"; }
    else if (aggB > aggA) { winner = teamB; decided_by = "合計スコア"; }
    else if (pkA !== null && pkB !== null && pkA !== pkB) {
      winner = pkA > pkB ? teamA : teamB;
      decided_by = "PK戦";
    } else {
      decided_by = "未決着";
    }

    return {
      tie_id:      tie.tie_id,
      round:       tie.round,
      team_a:      teamA,
      team_a_name: teamNames[teamA] || teamA,
      team_b:      teamB,
      team_b_name: teamNames[teamB] || teamB,
      agg_a:       aggA,
      agg_b:       aggB,
      pk_a:        pkA,
      pk_b:        pkB,
      leg_count:   legs.length,
      winner:      winner,
      winner_name: winner ? (teamNames[winner] || winner) : "",
      decided_by:  decided_by,
      both_out:    bothOut,
      legs:        legs,
    };
  });

  // トーナメント表があれば、その並び（ラウンド順・山の順）にそろえる。
  // 賞金とスポンサーは「最後のタイ＝決勝」「その前のラウンド＝準決勝」で読むので、
  // 承認した順に並んでいると、決勝より後に承認した準決勝が決勝扱いになる
  if (stage === STAGE_TOURNAMENT) {
    var bracket = _cupBracket(seasonId);
    if (bracket) {
      // 相手が両者不戦敗で消え、試合をせずに勝ち上がったタイは Matches に無い。
      // 賞金・スポンサーは「最後のタイ＝決勝」で読むので、表から補って並びを保つ
      var have = {};
      result.forEach(function (t) { have[t.tie_id] = true; });
      bracket.rounds.forEach(function (r) {
        r.ties.forEach(function (t) {
          if (have[t.tie_id] || !t.walkover) return;
          result.push({
            tie_id: t.tie_id, round: t.round,
            team_a: t.team_a, team_a_name: t.team_a_name,
            team_b: t.team_b, team_b_name: t.team_b_name,
            agg_a: 0, agg_b: 0, pk_a: null, pk_b: null, leg_count: 0,
            winner: t.winner, winner_name: t.winner_name,
            decided_by: t.decided_by, both_out: !t.winner, legs: [],
          });
        });
      });

      var orderOf = {};
      bracket.rounds.forEach(function (r) {
        r.ties.forEach(function (t) { orderOf[t.tie_id] = r.round_no * 1000 + t.slot; });
      });
      result.sort(function (a, b) {
        var oa = orderOf.hasOwnProperty(a.tie_id) ? orderOf[a.tie_id] : 999999;
        var ob = orderOf.hasOwnProperty(b.tie_id) ? orderOf[b.tie_id] : 999999;
        return oa - ob;
      });
    }
  }

  return {
    ok: true,
    data: { season_id: seasonId, stage: stage, match_count: matches.length, ties: result },
  };
}


/**
 * 大会（competition）で承認済み試合を絞り込む。
 *
 * competition を省略するとシーズンの全試合を返す。
 * リーグ戦は出場チームのディビジョンで GM1 / GM2 を判定する。
 *
 * @param {string} seasonId
 * @param {string} [competition] COMP_GM1 / COMP_GM2 / COMP_CUP / COMP_SUPERCUP
 * @returns {Object[]}
 */
function _matchesOfCompetition(seasonId, competition) {
  if (!competition) return _approvedMatches(seasonId);

  if (competition === COMP_CUP) return _approvedMatches(seasonId, STAGE_TOURNAMENT);
  if (competition === COMP_SUPERCUP) return _approvedMatches(seasonId, STAGE_SUPERCUP);

  var wantDivision = competition === COMP_GM2 ? DIVISION_GM2 : DIVISION_GM1;
  var d = _divisionsOf(seasonId);

  return _approvedMatches(seasonId, STAGE_LEAGUE).filter(function (m) {
    return (
      _divisionOf(d.map, _str(m.home_team)) === wantDivision &&
      _divisionOf(d.map, _str(m.away_team)) === wantDivision
    );
  });
}

// =============================================================================
// ランキング
// =============================================================================

/**
 * 4種のランキングをまとめて返す。
 *
 * payload: { season_id: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function getRankings(token, payload) {
  if (token !== PUBLIC_ACCESS) {
    var auth = _requireUser(token);
    if (!auth.ok) return auth;
  }

  var seasonId = _str(payload.season_id);
  if (!seasonId) return { ok: false, error: "season_id は必須です。" };

  // competition を指定すると、その大会の試合だけを集計する。
  // 得点王賞金が大会別（GM1リーグ / GM2リーグ / GMリーグ杯）なので、
  // 大会ごとの得点1位を出せるようにしている。
  var competition = _str(payload.competition);
  // 不戦の試合は数えない。得点者は持たないが、GK の1試合あたりセーブ数の
  // 分母（チームの試合数）に入ると、戦っていない試合で平均が下がる
  var matches = _matchesOfCompetition(seasonId, competition).filter(function (m) {
    return !_isForfeit(m);
  });

  var approvedIds = {};
  var matchById = {};
  matches.forEach(function (m) {
    var id = _str(m.match_id);
    approvedIds[id] = true;
    matchById[id] = m;
  });

  var players = _playerInfoMap();
  var teamNames = _teamNameMap();

  var scorers = {};
  var assists = {};

  getSheetData("MatchGoals").forEach(function (g) {
    if (!approvedIds[_str(g.match_id)]) return;

    var teamId = _str(g.team_id);
    var sid = _str(g.scorer_id);
    var aid = _str(g.assist_id);

    // オウンゴールは得点ランキングに載せない（SPEC.md §10.4）
    if (sid && sid !== OWN_GOAL_ID) {
      _bumpCount(scorers, sid, teamId);
    }
    if (aid && aid !== OWN_GOAL_ID) {
      _bumpCount(assists, aid, teamId);
    }
  });

  // GK 統計
  var gkSaves = {};
  var gkFaced = {};
  var gkMatches = {};

  // 試合ごとの枠内シュート数（チーム別）
  var sotByMatch = {};
  getSheetData("MatchTeamStats").forEach(function (s) {
    var mid = _str(s.match_id);
    if (!approvedIds[mid]) return;
    if (!sotByMatch[mid]) sotByMatch[mid] = {};
    sotByMatch[mid][_str(s.team_id)] = _num(s.shots_on_target);
  });

  getSheetData("MatchGKStats").forEach(function (s) {
    var mid = _str(s.match_id);
    if (!approvedIds[mid]) return;

    var pid = _str(s.gk_player_id);
    var teamId = _str(s.team_id);
    if (!pid) return;

    var m = matchById[mid];
    var opponent = _str(m.home_team) === teamId ? _str(m.away_team) : _str(m.home_team);
    var faced = (sotByMatch[mid] || {})[opponent] || 0;

    if (!gkSaves[pid]) {
      gkSaves[pid] = { player_id: pid, team_id: teamId, saves: 0 };
      gkFaced[pid] = 0;
      gkMatches[pid] = 0;
    }
    gkSaves[pid].saves += _num(s.saves);
    gkFaced[pid] += faced;
    gkMatches[pid]++;
  });

  var decorate = function (obj, valueKey) {
    return Object.keys(obj).map(function (pid) {
      var e = obj[pid];
      var info = players[pid] || {};
      var row = {
        player_id: pid,
        name:      info.name || pid,
        position:  info.position || "",
        team_id:   e.team_id,
        team_name: teamNames[e.team_id] || e.team_id,
      };
      row[valueKey] = e.count !== undefined ? e.count : e.saves;
      return row;
    });
  };

  // チーム別の消化試合数。GK の1試合あたりセーブ数の分母に使う。
  //
  // 所属チームの試合数で割る。控えGKも同じ分母になるが、
  // 消化数の違うチーム同士を並べられるようにするのが狙い。
  // 出場選手（MatchLineups）は機能を足す前の試合に無いので、分母には使っていない。
  var teamMatches = {};
  matches.forEach(function (m) {
    var h = _str(m.home_team), a = _str(m.away_team);
    teamMatches[h] = (teamMatches[h] || 0) + 1;
    teamMatches[a] = (teamMatches[a] || 0) + 1;
  });

  var goalRank = decorate(scorers, "goals");
  var assistRank = decorate(assists, "assists");
  var saveRank = decorate(gkSaves, "saves");

  // 出場試合数。MatchLineups に入っている試合だけを数える。
  // 出場選手の入力を足す前の試合は数えられないので、lineup_match_count を添えて画面で断る
  var app = _appearances(approvedIds);
  var withApps = function (list) {
    list.forEach(function (r) {
      r.apps = app.apps[r.player_id] || 0;
      r.starts = app.starts[r.player_id] || 0;
    });
  };
  withApps(goalRank);
  withApps(assistRank);
  withApps(saveRank);

  // 平均を出すのは GK のセーブ数だけ。
  // 得点とアシストは累計で競うものなので平均は添えない
  saveRank.forEach(function (r) {
    var n = teamMatches[r.team_id] || 0;
    r.team_matches = n;
    r.saves_avg = n > 0 ? Math.round((r.saves / n) * 10) / 10 : 0;
  });

  goalRank.sort(function (a, b) { return b.goals - a.goals; });
  assistRank.sort(function (a, b) { return b.assists - a.assists; });
  saveRank.sort(function (a, b) { return b.saves - a.saves; });

  _assignSimpleRank(goalRank, "goals");
  _assignSimpleRank(assistRank, "assists");
  _assignSimpleRank(saveRank, "saves");

  // シュートセーブ率
  var minMatches = getConfigNum("min_matches_for_save_rate", 2);
  var rateRank = [];

  Object.keys(gkSaves).forEach(function (pid) {
    var faced = gkFaced[pid];
    var played = gkMatches[pid];
    if (played < minMatches) return;
    if (faced <= 0) return;

    var info = players[pid] || {};
    rateRank.push({
      player_id: pid,
      name:      info.name || pid,
      position:  info.position || "",
      team_id:   gkSaves[pid].team_id,
      team_name: teamNames[gkSaves[pid].team_id] || gkSaves[pid].team_id,
      saves:     gkSaves[pid].saves,
      faced:     faced,
      matches:   played,
      rate:      Math.round((gkSaves[pid].saves / faced) * 1000) / 10,
      apps:      app.apps[pid] || 0,
      starts:    app.starts[pid] || 0,
    });
  });

  rateRank.sort(function (a, b) {
    if (b.rate !== a.rate) return b.rate - a.rate;
    return b.faced - a.faced;
  });
  _assignSimpleRank(rateRank, "rate");

  // 1試合あたりのセーブ数。累計とは別の並びになるので独立した表にする。
  // 試合数の少ないチームの GK が埋もれないようにするため
  var saveAvgRank = saveRank
    .filter(function (r) { return r.team_matches > 0; })
    .map(function (r) {
      return {
        player_id: r.player_id, name: r.name, position: r.position,
        team_id: r.team_id, team_name: r.team_name,
        saves: r.saves, team_matches: r.team_matches, saves_avg: r.saves_avg,
        apps: r.apps, starts: r.starts,
      };
    });

  saveAvgRank.sort(function (a, b) {
    if (b.saves_avg !== a.saves_avg) return b.saves_avg - a.saves_avg;
    return b.saves - a.saves;
  });
  _assignSimpleRank(saveAvgRank, "saves_avg");

  return {
    ok: true,
    data: {
      season_id:   seasonId,
      competition: competition || "",
      match_count: matches.length,
      lineup_match_count: app.match_count,
      min_matches_for_save_rate: minMatches,
      goals:       goalRank,
      assists:     assistRank,
      saves:       saveRank,
      saves_avg:   saveAvgRank,
      save_rate:   rateRank,
    },
  };
}

// =============================================================================
// チームスタッツ
// =============================================================================

/**
 * チーム別の試合スタッツを、合計と1試合あたりの平均で返す。
 *
 * 何のための機能か
 *   順位表は勝敗しか映さない。「勝てていないが押し込んではいる」
 *   のような内容の差は、支配率やシュート数を並べて初めて見える。
 *
 * **試合数が違うチームが混ざる。** 消化数がずれている途中経過では
 * 合計だけを並べても比べられないので、平均を併記する。
 * 支配率とパス成功率は割合なので平均しか出さない。
 *
 * payload: { season_id: string, competition?: string }
 *
 * @param {string} token
 * @param {Object} payload
 * @returns {{ ok: boolean, data?: Object, error?: string }}
 */
function getTeamStats(token, payload) {
  if (token !== PUBLIC_ACCESS) {
    var auth = _requireUser(token);
    if (!auth.ok) return auth;
  }

  var seasonId = _str(payload.season_id);
  if (!seasonId) return { ok: false, error: "season_id は必須です。" };

  var competition = _str(payload.competition);
  // 不戦の試合は数えない。試合数に入るとスタッツ0の試合で平均が下がり、
  // 3-0 の得点が得点数に混ざる
  var matches = _matchesOfCompetition(seasonId, competition).filter(function (m) {
    return !_isForfeit(m);
  });

  var approvedIds = {};
  matches.forEach(function (m) { approvedIds[_str(m.match_id)] = true; });

  var teamNames = _teamNameMap();
  var acc = {};

  var touch = function (teamId) {
    if (!acc[teamId]) {
      acc[teamId] = {
        team_id: teamId,
        team_name: teamNames[teamId] || teamId,
        matches: 0, possession_sum: 0,
        shots: 0, shots_on_target: 0,
        passes: 0, passes_success: 0, crosses: 0,
        goals_for: 0, goals_against: 0,
        time_for: _emptyTimeCounts(),
        time_against: _emptyTimeCounts(),
      };
    }
    return acc[teamId];
  };

  // 得点は Matches から取る。スタッツ未入力の試合でも試合数に数えたいので、
  // 先に対戦カードを回してから統計を足し込む
  matches.forEach(function (m) {
    var home = _str(m.home_team);
    var away = _str(m.away_team);
    var hs = _num(m.home_score);
    var as = _num(m.away_score);

    var h = touch(home);
    var a = touch(away);
    h.matches++; a.matches++;
    h.goals_for += hs; h.goals_against += as;
    a.goals_for += as; a.goals_against += hs;
  });

  // 得点・失点時間。得点の時間は MatchGoals にしか無いので、Matches のスコアとは別に数える。
  // 失点は同じ試合の相手チームの得点（オウンゴールは得点した側に付いている）
  var opponentOf = {};
  matches.forEach(function (m) {
    var mid = _str(m.match_id);
    opponentOf[mid] = {};
    opponentOf[mid][_str(m.home_team)] = _str(m.away_team);
    opponentOf[mid][_str(m.away_team)] = _str(m.home_team);
  });
  var timeTotals = { extra: 0, unknown: 0 };
  getSheetData("MatchGoals").forEach(function (g) {
    var mid = _str(g.match_id);
    if (!approvedIds[mid]) return;
    var tid = _str(g.team_id);
    var opp = opponentOf[mid][tid];
    var key = _goalTimeBucket(g.minute, g.added_time);
    if (key === GOAL_TIME_EXTRA) timeTotals.extra++;
    if (key === GOAL_TIME_UNKNOWN) timeTotals.unknown++;
    if (acc[tid]) acc[tid].time_for[key]++;
    if (opp && acc[opp]) acc[opp].time_against[key]++;
  });

  getSheetData("MatchTeamStats").forEach(function (s) {
    if (!approvedIds[_str(s.match_id)]) return;
    var e = acc[_str(s.team_id)];
    if (!e) return;

    e.possession_sum  += _num(s.possession);
    e.shots           += _num(s.shots);
    e.shots_on_target += _num(s.shots_on_target);
    e.passes          += _num(s.passes);
    e.passes_success  += _num(s.passes_success);
    e.crosses         += _num(s.crosses);
  });

  var round1 = function (n) { return Math.round(n * 10) / 10; };
  var pct = function (num, den) {
    return den > 0 ? Math.round((num / den) * 1000) / 10 : 0;
  };

  var rows = Object.keys(acc).map(function (tid) {
    var e = acc[tid];
    var n = e.matches || 1;

    return {
      team_id:   e.team_id,
      team_name: e.team_name,
      matches:   e.matches,

      goals_for:     e.goals_for,
      goals_against: e.goals_against,

      possession:      round1(e.possession_sum / n),
      shots:           e.shots,
      shots_on_target: e.shots_on_target,
      passes:          e.passes,
      passes_success:  e.passes_success,
      crosses:         e.crosses,

      shots_avg:           round1(e.shots / n),
      shots_on_target_avg: round1(e.shots_on_target / n),
      passes_avg:          round1(e.passes / n),
      passes_success_avg:  round1(e.passes_success / n),
      crosses_avg:         round1(e.crosses / n),
      goals_for_avg:       round1(e.goals_for / n),
      goals_against_avg:   round1(e.goals_against / n),

      // 割合は合計を出しても意味を持たない
      pass_rate:     pct(e.passes_success, e.passes),
      shot_accuracy: pct(e.shots_on_target, e.shots),

      time_for:     _withHalfTotals(e.time_for),
      time_against: _withHalfTotals(e.time_against),
    };
  });

  rows.sort(function (a, b) {
    if (b.possession !== a.possession) return b.possession - a.possession;
    return b.shots - a.shots;
  });

  return {
    ok: true,
    data: {
      season_id:   seasonId,
      competition: competition || "",
      match_count: matches.length,
      teams:       rows,
      time_buckets: GOAL_TIME_BUCKETS.map(function (b) {
        return { key: b.key, label: b.label, short: b.short, half: b.half };
      }),
      time_extra_count:   timeTotals.extra,
      time_unknown_count: timeTotals.unknown,
    },
  };
}

/**
 * 得点・失点時間の入れ物。区分ごとに0。
 *
 * @returns {Object}
 */
function _emptyTimeCounts() {
  var o = {};
  GOAL_TIME_BUCKETS.forEach(function (b) { o[b.key] = 0; });
  o[GOAL_TIME_EXTRA] = 0;
  o[GOAL_TIME_UNKNOWN] = 0;
  return o;
}

/**
 * 前半計（h1）・後半計（h2）・合計（total）を足して返す。
 * 合計には延長と時間不明も入れる。Matches のスコアの合計と一致させるため。
 *
 * @param {Object} counts _emptyTimeCounts の形
 * @returns {Object}
 */
function _withHalfTotals(counts) {
  var o = {};
  var h1 = 0, h2 = 0;
  GOAL_TIME_BUCKETS.forEach(function (b) {
    o[b.key] = counts[b.key];
    if (b.half === 1) h1 += counts[b.key];
    else h2 += counts[b.key];
  });
  o[GOAL_TIME_EXTRA] = counts[GOAL_TIME_EXTRA];
  o[GOAL_TIME_UNKNOWN] = counts[GOAL_TIME_UNKNOWN];
  o.h1 = h1;
  o.h2 = h2;
  o.total = h1 + h2 + counts[GOAL_TIME_EXTRA] + counts[GOAL_TIME_UNKNOWN];
  return o;
}

/**
 * 出場試合数と先発数。player_id → 回数
 *
 * 同じ試合に同じ選手が2行あっても1試合と数える。
 *
 * @param {Object} matchIds 数える試合（match_id → true）
 * @returns {{ apps: Object, starts: Object, match_count: number }}
 */
function _appearances(matchIds) {
  var apps = {};
  var starts = {};
  var seen = {};
  var withLineup = {};

  _lineupRows().forEach(function (l) {
    var mid = _str(l.match_id);
    if (!matchIds[mid]) return;
    var pid = _str(l.player_id);
    if (!pid) return;
    withLineup[mid] = true;

    var k = mid + "|" + pid;
    if (seen[k]) return;
    seen[k] = true;
    apps[pid] = (apps[pid] || 0) + 1;
    if (_str(l.role) === LINEUP_STARTER) starts[pid] = (starts[pid] || 0) + 1;
  });

  return { apps: apps, starts: starts, match_count: Object.keys(withLineup).length };
}

/**
 * カウント用のアキュムレータを1つ進める。
 *
 * @param {Object} acc
 * @param {string} playerId
 * @param {string} teamId
 */
function _bumpCount(acc, playerId, teamId) {
  if (!acc[playerId]) acc[playerId] = { count: 0, team_id: teamId };
  acc[playerId].count++;
}

/**
 * 値が同じなら同順位として rank を振る。
 *
 * @param {Object[]} list  ソート済みの配列
 * @param {string} key     比較に使うキー
 */
function _assignSimpleRank(list, key) {
  var rank = 0;
  for (var i = 0; i < list.length; i++) {
    if (i === 0 || list[i][key] !== list[i - 1][key]) rank = i + 1;
    list[i].rank = rank;
  }
  for (var j = 0; j < list.length; j++) {
    list[j].tied = list.filter(function (x) { return x.rank === list[j].rank; }).length > 1;
  }
}

/**
 * そのシーズンに在籍記録（離脱を含む）があるチーム。team_id → true
 *
 * @param {string} seasonId
 * @returns {Object}
 */
function _teamsWithRosters(seasonId) {
  var out = {};
  getSheetData("Rosters").forEach(function (r) {
    if (_str(r.season_id) !== seasonId) return;
    var tid = _str(r.team_id);
    if (tid) out[tid] = true;
  });
  return out;
}
