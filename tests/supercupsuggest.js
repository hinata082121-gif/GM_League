const { createEnv, t, eq, report } = require('./harness');

// GMスーパーカップの候補は「直近のシーズン」の王者から出す。
// Seasons シートの並びが番号順でなくても（過去シーズンを後から取り込んだ場合）、
// シーズン名の番号で直近を選ぶ。

const SHEETS = {
  Users: ['user_id','email','display_name','role','team_id','x_id'],
  Teams: ['team_id','name','owner_user_id','kind','active'],
  Seasons: ['season_id','name','status','leg_enabled'],
  Matches: ['match_id','season_id','stage','round','tie_id','leg','home_team','away_team','home_score','away_score','home_pk','away_pk','status','reported_by','created_at'],
  MatchGoals: ['goal_id','match_id','team_id','scorer_id','assist_id'],
  MatchTeamStats: ['id','match_id','team_id','shots','shots_on_target'],
  MatchGKStats: ['id','match_id','team_id','gk_player_id','saves'],
  SeasonTeams: ['season_id','team_id','division'],
  SuperCup: ['season_id','team_a','team_b','streamed','note'],
  Fixtures: ['fixture_id','season_id','stage','round','tie_id','leg','home_team','away_team'],
  Players: ['player_id','name','position','real_club','eligible'],
  Rosters: ['roster_id','season_id','team_id','player_id','status','acquisition_type','acquired_cost','acquired_at','expires_season'],
  Config: ['key','value','note'],
};

function env(order) {
  const e = createEnv(SHEETS, { win_points: 3, draw_points: 1 });
  e.__tokens.ORG = 'org@example.com';
  e.__addRow('Users', { user_id: 'u_org', email: 'org@example.com', role: 'organizer' });
  e.__addRow('Teams', { team_id: 't_a', name: '鹿島アントラーズ', active: true });
  e.__addRow('Teams', { team_id: 't_b', name: '浦和レッズ', active: true });
  order.forEach(([id, name]) => e.__addRow('Seasons', { season_id: id, name, status: id === 's16' ? '準備中' : '終了' }));
  // S12 は浦和、S15 は鹿島が GM1 で勝つ
  [['s12', 't_b'], ['s15', 't_a']].forEach(([sid, win], i) => {
    e.__addRow('Matches', {
      match_id: 'm' + i, season_id: sid, stage: 'league', round: 1,
      home_team: win, away_team: win === 't_a' ? 't_b' : 't_a', home_score: 2, away_score: 0, status: '承認',
    });
  });
  return e;
}

t('シートの並びが番号順でなくても、直近のシーズン（Season15）から候補を出す', () => {
  const e = env([['s14', 'Season14'], ['s15', 'Season15'], ['s12', 'Season12'], ['s16', 'Season16']]);
  const r = e.getSuperCup('ORG', { season_id: 's16' });
  eq(r.ok, true, r.error);
  eq(r.data.suggestion.prev_season_name, 'Season15');
  eq(r.data.suggestion.league_champion && r.data.suggestion.league_champion.team_id, 't_a');
});

t('Season17 になれば Season16 を見る', () => {
  const e = env([['s15', 'Season15'], ['s12', 'Season12'], ['s17', 'Season17'], ['s16', 'Season16']]);
  eq(e.getSuperCup('ORG', { season_id: 's17' }).data.suggestion.prev_season_id, 's16');
});

t('前のシーズンが無ければ候補なし', () => {
  const e = env([['s12', 'Season12'], ['s15', 'Season15']]);
  eq(e.getSuperCup('ORG', { season_id: 's12' }).data.suggestion, null);
});

report('supercupsuggest.js');
