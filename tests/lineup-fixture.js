// 出場選手と得点時間を申請の必須にする前に書いたテストのための補助。
//
// autoLineups(e) は submitMatchResult を包み、payload に出場選手と得点時間が
// 無ければ足してから送る。テストが確かめたいこと（スタッツ・杯・不戦など）は
// 変えずに、新しい必須チェックだけを満たす。
//
//   - 先発は両チーム11名。得点者・アシスト・起用GK を先に入れ、
//     残りはそのシーズンの在籍から、足りなければ埋め合わせの選手を作って入れる
//   - 得点時間は 10分・11分… と順に入れる
//
// 出場選手と得点時間そのものの検証は matchlineup.js で行う。

const STARTERS = 11;

function rowsOf(e, sheet) {
  const values = e.__rows(sheet);
  const head = values[0];
  return values.slice(1).map((r) => {
    const o = {};
    head.forEach((h, i) => { o[h] = r[i]; });
    return o;
  });
}

function fillMatchDetail(e, p) {
  if (!p || p.forfeit || p.lineups) return p;

  const out = Object.assign({}, p);
  out.goals = (p.goals || []).map((g, i) =>
    (g.minute === undefined ? Object.assign({}, g, { minute: 10 + i }) : g));
  out.lineups = [];

  const rosters = rowsOf(e, 'Rosters');

  [p.home_team, p.away_team].forEach((tid) => {
    if (!tid) return;
    const picked = [];
    const add = (pid) => {
      if (!pid || pid === '__OG__' || picked.indexOf(pid) !== -1 || picked.length >= STARTERS) return;
      picked.push(pid);
    };

    (p.goals || []).filter((g) => g.team_id === tid).forEach((g) => { add(g.scorer_id); add(g.assist_id); });
    (p.gk_stats || []).filter((g) => g.team_id === tid).forEach((g) => add(g.gk_player_id));
    rosters
      .filter((r) => String(r.season_id) === String(p.season_id) && String(r.team_id) === tid)
      .forEach((r) => add(String(r.player_id)));

    let n = 0;
    while (picked.length < STARTERS) {
      const pid = 'fill_' + tid + '_' + (++n);
      const exists = rosters.some((r) =>
        String(r.player_id) === pid && String(r.season_id) === String(p.season_id));
      if (!exists) {
        e.__addRow('Players', { player_id: pid, name: pid, position: 'MF', eligible: true });
        e.__addRow('Rosters', {
          roster_id: 'r_' + pid + '_' + p.season_id, season_id: p.season_id, team_id: tid,
          player_id: pid, status: '在籍', acquisition_type: '初期', acquired_cost: 0,
        });
        rosters.push({ season_id: p.season_id, team_id: tid, player_id: pid });
      }
      add(pid);
    }

    picked.forEach((pid) => out.lineups.push({ team_id: tid, player_id: pid, role: '先発' }));
  });

  return out;
}

function autoLineups(e) {
  const orig = e.submitMatchResult;
  e.submitMatchResult = (token, p) => orig(token, fillMatchDetail(e, p));
  return e;
}

module.exports = { autoLineups, fillMatchDetail };
