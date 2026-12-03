const { t, eq, ok, report } = require('./harness');
const sp = require('./sp-fixture');

// 引継ぎ前にチーム変更すると、旧クラブの選手を持つ他チームの補填が立たない
// （Season16 の清水 → 川崎で起きた）。
// - 引継ぎが済むまで withdrawTeam を断る
// - 立たなかった補填は backfillClubExitClaims で後から立てる

function env() {
  const e = sp.env({ claim_rate_withdrawal: 0.9 });
  // t_D が旧クラブ「チームD」。チームDの選手を A（移籍1.5億）・B（初期0円）・C（オークション）が持つ
  const P = (id, club, eligible) => e.__addRow('Players', { player_id: id, name: '選手' + id, position: 'MF', real_club: club, eligible });
  P('d1', 'チームD', false); P('d2', 'チームD', false); P('d3', 'チームD', false); P('a1', 'チームA', true);
  const R = (id, team, pid, type, cost) => e.__addRow('Rosters', { roster_id: id, season_id: 's1', team_id: team, player_id: pid, status: '在籍', acquisition_type: type, acquired_cost: cost });
  R('r1', 't_A', 'd1', '完全移籍', 150000000);
  R('r2', 't_B', 'd2', '初期', 0);
  R('r3', 't_C', 'd3', 'オークション', 50000000);
  R('r4', 't_A', 'a1', '初期', 0);
  return e;
}

t('前シーズンからの引継ぎが済むまで、チーム変更・辞退はできない', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  const r = e.withdrawTeam('ORG', { season_id: 's2', team_id: 't_D', kind: 'チーム変更', new_club: '別クラブ' });
  eq(r.ok, false);
  ok(/引継ぎがまだ/.test(r.error), r.error);
});

t('立たなかった補填を後から立てる（オークション・0円は除く、90%を100万円単位）', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', next_season_id: 's2' });
  const r = e.backfillClubExitClaims('ORG', { season_id: 's2', from_season_id: 's1', team_id: 't_D', old_club: 'チームD', kind: 'チーム変更' });
  eq(r.ok, true, r.error);
  eq(r.data.created.map((c) => [c.team_id, c.player_id, c.amount]), [['t_A', 'd1', 135000000]]);
  eq(r.data.skipped.map((s) => s.reason).sort(), ['オークション', '獲得額0円']);
  const claims = e.__rows('Claims').slice(1);
  eq(claims.length, 1);
  eq([claims[0][1], claims[0][4]], ['s2', 'チーム変更']);
});

t('二度押しても請求は増えない', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', next_season_id: 's2' });
  const p = { season_id: 's2', from_season_id: 's1', team_id: 't_D', old_club: 'チームD' };
  e.backfillClubExitClaims('ORG', p);
  const r = e.backfillClubExitClaims('ORG', p);
  eq(r.data.created.length, 0);
  eq(e.__rows('Claims').slice(1).length, 1);
});

t('主催者だけ・直前のシーズンからだけ', () => {
  const e = env();
  eq(e.backfillClubExitClaims('A', { season_id: 's2', from_season_id: 's1', team_id: 't_D', old_club: 'チームD' }).ok, false);
  eq(e.backfillClubExitClaims('ORG', { season_id: 's1', from_season_id: 's2', team_id: 't_D', old_club: 'チームD' }).ok, false);
});

report('clubexit.js');
