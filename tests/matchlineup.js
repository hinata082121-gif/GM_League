const { t, eq, ok, report } = require('./harness');
const { env: stEnv, match } = require('./st-fixture');

// 試合報告の出場選手（先発・途中出場）と得点時間。
//   - 申請では両チームとも先発11名・全得点に時間が必須
//   - 得点者・アシスト・起用GK は出場選手の中から
//   - 訂正は入力が無くても通す（機能を足す前の試合を直せるように）
//   - 個人成績に出場試合数、チームスタッツに得点・失点時間を出す

/** 各チームに控えを足して、先発11名＋途中出場を組めるようにする */
function env() {
  const e = stEnv();
  // getMatchOptions が杯・スーパーカップの表を見る
  e.__store.SuperCup = { name: 'SuperCup', values: [['season_id', 'team_a', 'team_b', 'streamed', 'note']] };
  e.__store.Fixtures = { name: 'Fixtures', values: [['fixture_id', 'season_id', 'stage', 'division', 'round', 'sort_order', 'home_team', 'away_team', 'note', 'tie_id', 'leg']] };
  ['A', 'B'].forEach((k) => {
    for (let i = 1; i <= 12; i++) {
      const id = 'p' + k + '_' + i;
      e.__addRow('Players', { player_id: id, name: id, position: 'MF', detail_position: 'CMF', age: 25, eligible: true });
      e.__addRow('Rosters', { roster_id: 'r_' + id, season_id: 's2', team_id: 't_' + k, player_id: id, status: '在籍', acquisition_type: '初期', acquired_cost: 0 });
    }
  });
  return e;
}

/**
 * GK・FW と控え9名で先発11名。subs は途中出場。
 * 文字列なら先発の pK_9, pK_8 … と順に交代させる。{ in, out } なら退く選手を指定する
 */
function lineup(k, subs) {
  const team = 't_' + k;
  const starters = ['p' + k + '_gk', 'p' + k + '_fw'];
  for (let i = 1; i <= 9; i++) starters.push('p' + k + '_' + i);
  return starters.map((pid) => ({ team_id: team, player_id: pid, role: '先発' }))
    .concat((subs || []).map((s, i) => {
      const pair = typeof s === 'string' ? { in: s, out: 'p' + k + '_' + (9 - i) } : s;
      return { team_id: team, player_id: pair.in, role: '途中出場', replaced_id: pair.out };
    }));
}

function payload(over) {
  return Object.assign({
    season_id: 's2', stage: 'league', round: '1',
    home_team: 't_A', away_team: 't_B', home_score: 1, away_score: 0,
    goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 23 }],
    lineups: lineup('A', ['pA_10']).concat(lineup('B', ['pB_10', 'pB_11'])),
    team_stats: [],
    gk_stats: [
      { team_id: 't_A', gk_player_id: 'pA_gk', saves: 2 },
      { team_id: 't_B', gk_player_id: 'pB_gk', saves: 4 },
    ],
  }, over);
}

const submit = (e, over) => e.submitMatchResult('A', payload(over));
const errOf = (r) => (r.ok ? '' : r.error);

// =============================================================================
// 申請の検証（出場選手）
// =============================================================================

t('出場選手と得点時間がそろっていれば申請できる', () => {
  const e = env();
  const r = submit(e);
  eq(r.ok, true, r.error);
});

t('出場選手が無いと申請できない', () => {
  const e = env();
  const r = submit(e, { lineups: [] });
  eq(r.ok, false);
  ok(errOf(r).indexOf('先発') !== -1, r.error);
});

t('片方のチームだけでは申請できない', () => {
  const e = env();
  const r = submit(e, { lineups: lineup('A') });
  eq(r.ok, false);
  ok(errOf(r).indexOf('アウェイの先発が 0 名') !== -1, r.error);
});

t('先発が10名・12名だと申請できない', () => {
  const e = env();
  const ten = lineup('A').slice(0, 10).concat(lineup('B'));
  ok(errOf(submit(e, { lineups: ten })).indexOf('ホームの先発が 10 名') !== -1);

  const twelve = lineup('A').concat([{ team_id: 't_A', player_id: 'pA_12', role: '先発' }]).concat(lineup('B'));
  ok(errOf(submit(e, { lineups: twelve })).indexOf('ホームの先発が 12 名') !== -1);
});

t('先発の人数は Config の lineup_starters に従う', () => {
  const e = env();
  e.__addRow('Config', { key: 'lineup_starters', value: 10, note: '' });
  eq(submit(e).ok, false, '11名でも通ってしまう');
  const ten = lineup('A').slice(1).concat(lineup('B').slice(1));
  const r = submit(e, { lineups: ten, gk_stats: [] });
  eq(r.ok, true, r.error);
});

t('同じ選手を先発と途中出場の両方には入れられない', () => {
  const e = env();
  const r = submit(e, { lineups: lineup('A', ['pA_1']).concat(lineup('B')) });
  eq(r.ok, false);
  ok(errOf(r).indexOf('2回') !== -1, r.error);
});

t('相手チームの選手は出場選手に入れられない', () => {
  const e = env();
  const r = submit(e, { lineups: lineup('A', ['pB_12']).concat(lineup('B')) });
  eq(r.ok, false);
  ok(errOf(r).indexOf('所属していません') !== -1, r.error);
});

t('区分は先発か途中出場だけ', () => {
  const e = env();
  const r = submit(e, { lineups: lineup('A', []).concat(lineup('B')).concat([{ team_id: 't_A', player_id: 'pA_12', role: 'ベンチ' }]) });
  eq(r.ok, false);
  ok(errOf(r).indexOf('区分') !== -1, r.error);
});

t('得点者・アシスト・起用GK は出場選手の中から', () => {
  const e = env();
  // pA_12 は在籍しているが出場していない
  let r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_12', assist_id: '', minute: 5 }] });
  ok(errOf(r).indexOf('得点者が出場選手に入っていません') !== -1, r.error);

  r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: 'pA_12', minute: 5 }] });
  ok(errOf(r).indexOf('アシスト者が出場選手に入っていません') !== -1, r.error);

  r = submit(e, { gk_stats: [{ team_id: 't_A', gk_player_id: 'pA_12', saves: 1 }] });
  ok(errOf(r).indexOf('起用 GK が出場選手に入っていません') !== -1, r.error);
});

t('途中出場の選手は得点者にできる', () => {
  const e = env();
  const r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_10', assist_id: 'pA_fw', minute: 88 }] });
  eq(r.ok, true, r.error);
});

t('オウンゴールは出場選手に入っていなくてよい', () => {
  const e = env();
  const r = submit(e, { goals: [{ team_id: 't_A', scorer_id: '__OG__', assist_id: '', minute: 30 }] });
  eq(r.ok, true, r.error);
});

// =============================================================================
// 申請の検証（得点時間）
// =============================================================================

t('得点時間が無いと申請できない', () => {
  const e = env();
  const r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '' }] });
  eq(r.ok, false);
  ok(errOf(r).indexOf('得点時間') !== -1, r.error);
});

t('得点時間は1〜120分', () => {
  const e = env();
  [0, 121, -3].forEach((m) => {
    const r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: m }] });
    eq(r.ok, false, m + '分が通ってしまう');
  });
  eq(submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 120 }] }).ok, true);
});

t('アディショナルタイムは45分・90分（延長は105分・120分）の後にだけ付けられる', () => {
  const e = env();
  const at = (m, a) => submit(e, { round: m + '+' + a, goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: m, added_time: a }] });
  eq(at(44, 2).ok, false);
  eq(at(60, 1).ok, false);
  eq(at(45, 2).ok, true, errOf(at(45, 2)));
  eq(at(90, 5).ok, true);
  eq(at(120, 1).ok, true);
});

t('アディショナルタイムだけでは申請できない', () => {
  const e = env();
  const r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: '', added_time: 2 }] });
  eq(r.ok, false);
  ok(errOf(r).indexOf('分も入力') !== -1, r.error);
});

t('不戦は出場選手も得点時間も要らない', () => {
  const e = env();
  const r = e.submitMatchResult('ORG', { season_id: 's2', stage: 'league', round: '1', home_team: 't_A', away_team: 't_B', forfeit: 'home_win' });
  eq(r.ok, true, r.error);
});

// =============================================================================
// 保存と読み出し
// =============================================================================

t('出場選手と得点時間が保存され、得点は時間の順に返る', () => {
  const e = env();
  const r = submit(e, {
    home_score: 2, away_score: 1,
    goals: [
      { team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 90, added_time: 3 },
      { team_id: 't_A', scorer_id: 'pA_10', assist_id: '', minute: 12 },
      { team_id: 't_B', scorer_id: 'pB_fw', assist_id: '', minute: 45, added_time: 1 },
    ],
  });
  eq(r.ok, true, r.error);

  const d = e.getMatchDetail('ORG', { match_id: r.data.match_id }).data;
  eq(d.goals.map((g) => g.minute_label), ["12'", "45+1'", "90+3'"]);
  eq(d.goals[1].added_time, 1);

  const a = d.lineups.filter((l) => l.team_id === 't_A');
  eq(a.filter((l) => l.role === '先発').length, 11);
  eq(a.filter((l) => l.role === '途中出場').map((l) => l.player_id), ['pA_10']);
  eq(d.lineups.filter((l) => l.team_id === 't_B' && l.role === '途中出場').length, 2);
});

t('0 のアディショナルタイムは空として残す', () => {
  const e = env();
  const r = submit(e, { goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 45, added_time: 0 }] });
  eq(r.ok, true, r.error);
  const g = e.getMatchDetail('ORG', { match_id: r.data.match_id }).data.goals[0];
  eq(g.minute_label, "45'");
});

// =============================================================================
// 訂正
// =============================================================================

t('訂正は出場選手と得点時間が無くても通る（機能を足す前の試合）', () => {
  const e = env();
  match(e, { id: 'old', home: 't_A', away: 't_B', hs: 1, as: 0, goals: [{ team: 't_A', scorer: 'pA_fw' }] });

  const r = e.correctMatch('ORG', {
    match_id: 'old', stage: 'league', round: '1', home_team: 't_A', away_team: 't_B',
    home_score: 2, away_score: 0,
    goals: [{ team_id: 't_A', scorer_id: 'pA_fw' }, { team_id: 't_A', scorer_id: 'pA_1' }],
  });
  eq(r.ok, true, r.error);
});

t('訂正でも、入れたチームの先発は11名にする', () => {
  const e = env();
  const mid = submit(e).data.match_id;
  const r = e.correctMatch('ORG', Object.assign({ match_id: mid }, payload({ lineups: lineup('A').slice(0, 9) })));
  eq(r.ok, false);
  ok(errOf(r).indexOf('ホームの先発が 9 名') !== -1, r.error);
});

t('訂正すると出場選手が入れ替わり、古い行が残らない', () => {
  const e = env();
  const mid = submit(e).data.match_id;
  const r = e.correctMatch('ORG', Object.assign({ match_id: mid }, payload({
    lineups: lineup('A', ['pA_11', 'pA_12']).concat(lineup('B')),
  })));
  eq(r.ok, true, r.error);

  const d = e.getMatchDetail('ORG', { match_id: mid }).data;
  eq(d.lineups.filter((l) => l.role === '途中出場').map((l) => l.player_id).sort(), ['pA_11', 'pA_12']);
  eq(d.lineups.length, 24);
});

// =============================================================================
// 前の試合のスタメン
// =============================================================================

t('直近に報告した試合の先発を返す（差戻は使わない）', () => {
  const e = env();
  const first = submit(e, { round: '1' }).data.match_id;
  e.approveMatch('ORG', { match_id: first });

  const changed = lineup('A').map((l) => (l.player_id === 'pA_9' ? Object.assign({}, l, { player_id: 'pA_12' }) : l));
  const second = submit(e, { round: '2', lineups: changed.concat(lineup('B')) }).data.match_id;

  let o = e.getMatchOptions('A', { season_id: 's2', home_team: 't_A', away_team: 't_B' }).data;
  ok(o.home_last_starters.indexOf('pA_12') !== -1, '直近の先発になっていない');
  ok(o.home_last_starters.indexOf('pA_9') === -1);
  eq(o.home_last_starters.length, 11);
  eq(o.lineup_starters, 11);

  e.rejectMatch('ORG', { match_id: second });
  o = e.getMatchOptions('A', { season_id: 's2', home_team: 't_A', away_team: 't_B' }).data;
  ok(o.home_last_starters.indexOf('pA_9') !== -1, '差戻の試合を使っている');
});

// =============================================================================
// 個人成績の出場試合数
// =============================================================================

t('出場試合数と先発数を、承認済みの試合だけで数える', () => {
  const e = env();
  const m1 = submit(e, { round: '1' }).data.match_id;
  const m2 = submit(e, { round: '2', goals: [{ team_id: 't_A', scorer_id: 'pA_10', assist_id: '', minute: 70 }] }).data.match_id;
  submit(e, { round: '3' });
  e.approveMatch('ORG', { match_id: m1 });
  e.approveMatch('ORG', { match_id: m2 });

  const d = e.getRankings('ORG', { season_id: 's2' }).data;
  eq(d.lineup_match_count, 2);

  const fw = d.goals.find((r) => r.player_id === 'pA_fw');
  eq([fw.goals, fw.apps, fw.starts], [1, 2, 2]);
  const sub = d.goals.find((r) => r.player_id === 'pA_10');
  eq([sub.goals, sub.apps, sub.starts], [1, 2, 0]);

  const gk = d.saves.find((r) => r.player_id === 'pB_gk');
  eq(gk.apps, 2);
  eq(d.saves_avg.find((r) => r.player_id === 'pB_gk').apps, 2);
  eq(d.save_rate.length > 0 ? d.save_rate.find((r) => r.player_id === 'pB_gk').apps : 2, 2);
});

t('出場選手の無い試合（機能を足す前）は出場試合数に入らない', () => {
  const e = env();
  match(e, { id: 'old', home: 't_A', away: 't_B', hs: 1, as: 0, goals: [{ team: 't_A', scorer: 'pA_fw' }] });
  const d = e.getRankings('ORG', { season_id: 's2' }).data;
  eq(d.match_count, 1);
  eq(d.lineup_match_count, 0);
  eq(d.goals[0].apps, 0);
});

// =============================================================================
// チームスタッツの得点・失点時間
// =============================================================================

t('得点時間を区分に分ける（境目）', () => {
  const e = env();
  const cases = [
    [1, '', 't0_15'], [15, '', 't0_15'], [16, '', 't15_30'], [30, '', 't15_30'],
    [31, '', 't30_45'], [45, '', 't30_45'], [45, 1, 't45_at'], [46, '', 't45_60'],
    [60, '', 't45_60'], [61, '', 't60_75'], [75, '', 't60_75'], [76, '', 't75_90'],
    [90, '', 't75_90'], [90, 4, 't90_at'], [91, '', 'extra'], [105, 2, 'extra'],
    ['', '', 'unknown'],
  ];
  cases.forEach(([m, a, want]) => eq(e._goalTimeBucket(m, a), want, m + '+' + a));
});

t('得点はそのチーム、失点は相手チームの区分に入る', () => {
  const e = env();
  const mid = submit(e, {
    home_score: 3, away_score: 2,
    goals: [
      { team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 10 },
      { team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 45, added_time: 2 },
      { team_id: 't_A', scorer_id: '__OG__', assist_id: '', minute: 90, added_time: 1 },
      { team_id: 't_B', scorer_id: 'pB_fw', assist_id: '', minute: 50 },
      { team_id: 't_B', scorer_id: 'pB_fw', assist_id: '', minute: 77 },
    ],
  }).data.match_id;
  e.approveMatch('ORG', { match_id: mid });

  const d = e.getTeamStats('ORG', { season_id: 's2' }).data;
  eq(d.time_buckets.map((b) => b.key), ['t0_15', 't15_30', 't30_45', 't45_at', 't45_60', 't60_75', 't75_90', 't90_at']);
  eq(d.time_buckets.filter((b) => b.half === 1).length, 4);

  const a = d.teams.find((r) => r.team_id === 't_A');
  eq([a.time_for.t0_15, a.time_for.t45_at, a.time_for.t90_at], [1, 1, 1]);
  eq([a.time_for.h1, a.time_for.h2, a.time_for.total], [2, 1, 3]);
  eq([a.time_against.t45_60, a.time_against.t75_90, a.time_against.h1, a.time_against.h2], [1, 1, 0, 2]);

  const b = d.teams.find((r) => r.team_id === 't_B');
  eq([b.time_against.t0_15, b.time_against.t45_at, b.time_against.t90_at, b.time_against.total], [1, 1, 1, 3]);
  eq(b.time_for.total, b.goals_for);
});

t('時間の無い得点は「不明」、延長は「延長」に入り、合計はスコアと一致する', () => {
  const e = env();
  match(e, { id: 'old', home: 't_A', away: 't_B', hs: 2, as: 0, goals: [{ team: 't_A', scorer: 'pA_fw' }, { team: 't_A', scorer: 'pA_fw' }] });
  const mid = submit(e, { round: '2', goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 103 }] }).data.match_id;
  e.approveMatch('ORG', { match_id: mid });

  const d = e.getTeamStats('ORG', { season_id: 's2' }).data;
  eq([d.time_unknown_count, d.time_extra_count], [2, 1]);
  const a = d.teams.find((r) => r.team_id === 't_A');
  eq([a.time_for.unknown, a.time_for.extra, a.time_for.total], [2, 1, 3]);
  eq(a.time_for.total, a.goals_for);
});

t('申請中・不戦の試合は得点・失点時間に入らない', () => {
  const e = env();
  submit(e);
  e.submitMatchResult('ORG', { season_id: 's2', stage: 'league', round: '9', home_team: 't_B', away_team: 't_A', forfeit: 'home_win' });
  const d = e.getTeamStats('ORG', { season_id: 's2' }).data;
  eq(d.match_count, 0);
  eq([d.time_extra_count, d.time_unknown_count], [0, 0]);
});

// =============================================================================
// 交代（途中出場 ⇔ 退いた選手）
// =============================================================================

t('途中出場には交代で退いた選手が要る（申請）', () => {
  const e = env();
  const lu = lineup('A').concat([{ team_id: 't_A', player_id: 'pA_10', role: '途中出場' }]).concat(lineup('B'));
  const r = submit(e, { lineups: lu, goals: [{ team_id: 't_A', scorer_id: 'pA_fw', assist_id: '', minute: 23 }] });
  eq(r.ok, false);
  ok(errOf(r).indexOf('OUT') !== -1, r.error);
});

t('退いた選手はその時点でピッチにいる同じチームの選手', () => {
  const e = env();
  // 出場していない控え
  let r = submit(e, { lineups: lineup('A', [{ in: 'pA_10', out: 'pA_11' }]).concat(lineup('B')) });
  ok(errOf(r).indexOf('ピッチにいません') !== -1, r.error);
  // 相手チームの選手
  r = submit(e, { lineups: lineup('A', [{ in: 'pA_10', out: 'pB_1' }]).concat(lineup('B')) });
  ok(errOf(r).indexOf('ピッチにいません') !== -1, r.error);
  // 自分自身
  r = submit(e, { lineups: lineup('A', [{ in: 'pA_10', out: 'pA_10' }]).concat(lineup('B')) });
  ok(errOf(r).indexOf('同じ') !== -1, r.error);
});

t('途中出場した選手をさらに交代させられる', () => {
  const e = env();
  const lu = lineup('A', [{ in: 'pA_10', out: 'pA_9' }, { in: 'pA_11', out: 'pA_10' }]).concat(lineup('B'));
  const r = submit(e, { lineups: lu });
  eq(r.ok, true, r.error);

  const d = e.getMatchDetail('ORG', { match_id: r.data.match_id }).data;
  const subs = d.lineups.filter((l) => l.team_id === 't_A' && l.role === '途中出場');
  eq(subs.map((l) => [l.player_id, l.replaced_id, l.replaced_name]),
    [['pA_10', 'pA_9', 'pA_9'], ['pA_11', 'pA_10', 'pA_10']]);
  eq(d.lineups.find((l) => l.player_id === 'pA_1').replaced_id, '');

  e.approveMatch('ORG', { match_id: r.data.match_id });
  const g = e.getRankings('ORG', { season_id: 's2' }).data.goals.find((x) => x.player_id === 'pA_fw');
  eq(g.apps, 1);
});

t('交代の順番が逆（入る前に退く）なら断る', () => {
  const e = env();
  const lu = lineup('A', [{ in: 'pA_11', out: 'pA_10' }, { in: 'pA_10', out: 'pA_9' }]).concat(lineup('B'));
  const r = submit(e, { lineups: lu });
  eq(r.ok, false);
  ok(errOf(r).indexOf('ピッチにいません') !== -1, r.error);
});

t('一度退いた選手は、もう一度退けない', () => {
  const e = env();
  const lu = lineup('A', [{ in: 'pA_10', out: 'pA_9' }, { in: 'pA_11', out: 'pA_9' }]).concat(lineup('B'));
  const r = submit(e, { lineups: lu });
  eq(r.ok, false);
  ok(errOf(r).indexOf('ピッチにいません') !== -1, r.error);
});

t('先発の行に送られた replaced_id は捨てる', () => {
  const e = env();
  const lu = lineup('A').map((l, i) => (i === 0 ? Object.assign({}, l, { replaced_id: 'pA_12' }) : l)).concat(lineup('B'));
  const r = submit(e, { lineups: lu });
  eq(r.ok, true, r.error);
  const d = e.getMatchDetail('ORG', { match_id: r.data.match_id }).data;
  eq(d.lineups.filter((l) => l.replaced_id).length, 0);
});

t('訂正では退いた選手の無い途中出場も通す（古い入力）', () => {
  const e = env();
  const mid = submit(e).data.match_id;
  const lu = lineup('A').concat([{ team_id: 't_A', player_id: 'pA_10', role: '途中出場' }]).concat(lineup('B'));
  const r = e.correctMatch('ORG', Object.assign({ match_id: mid }, payload({ lineups: lu })));
  eq(r.ok, true, r.error);
});

/** 控えを足す（交代の上限を試すため。既定の控えは3名） */
function addBench(e, k, n) {
  for (let i = 13; i < 13 + n; i++) {
    const id = 'p' + k + '_' + i;
    e.__addRow('Players', { player_id: id, name: id, position: 'MF', detail_position: 'CMF', age: 25, eligible: true });
    e.__addRow('Rosters', { roster_id: 'r_' + id, season_id: 's2', team_id: 't_' + k, player_id: id, status: '在籍', acquisition_type: '初期', acquired_cost: 0 });
  }
}

const benchIds = (k, n) => Array.from({ length: n }, (_, i) => 'p' + k + '_' + (10 + i));

t('リーグ戦の交代は1チーム5人まで', () => {
  const e = env();
  addBench(e, 'A', 4);
  let r = submit(e, { lineups: lineup('A', benchIds('A', 5)).concat(lineup('B')) });
  eq(r.ok, true, r.error);

  r = submit(e, { round: '2', lineups: lineup('A', benchIds('A', 6)).concat(lineup('B')) });
  eq(r.ok, false);
  ok(errOf(r).indexOf('リーグ戦の交代は1チーム 5 人まで') !== -1, r.error);
  ok(errOf(r).indexOf('ホーム') !== -1, r.error);
});

t('GMスーパーカップの交代は1チーム6人まで', () => {
  const e = env();
  addBench(e, 'B', 5);
  e.__addRow('SuperCup', { season_id: 's2', team_a: 't_A', team_b: 't_B', streamed: '', note: '' });
  const sc = (n) => submit(e, { stage: 'supercup', round: '', lineups: lineup('A').concat(lineup('B', benchIds('B', n))) });
  let r = sc(7);
  eq(r.ok, false);
  ok(errOf(r).indexOf('アウェイの交代') !== -1 && errOf(r).indexOf('GMスーパーカップの交代は1チーム 6 人まで') !== -1, r.error);
  r = sc(6);
  eq(r.ok, true, r.error);
});

t('交代の上限は Config で変えられ、画面にも大会ごとに渡す', () => {
  const d = env();
  eq([d._subsMax('league'), d._subsMax('tournament'), d._subsMax('supercup')], [5, 6, 6]);
  // Config はリクエストの中で使い回すので、読む前に足す
  const e = env();
  e.__addRow('Config', { key: 'subs_max_league', value: 3, note: '' });
  e.__addRow('Config', { key: 'subs_max_cup', value: 4, note: '' });
  eq([e._subsMax('league'), e._subsMax('tournament'), e._subsMax('supercup')], [3, 4, 4]);
  const o = e.getMatchOptions('A', { season_id: 's2', home_team: 't_A', away_team: 't_B' }).data;
  eq(o.subs_max, { league: 3, tournament: 4, supercup: 4 });
});

t('訂正でも交代の上限を超えられない', () => {
  const e = env();
  addBench(e, 'A', 4);
  const mid = submit(e).data.match_id;
  const r = e.correctMatch('ORG', Object.assign({ match_id: mid }, payload({ lineups: lineup('A', benchIds('A', 6)).concat(lineup('B')) })));
  eq(r.ok, false);
  ok(errOf(r).indexOf('5 人まで') !== -1, r.error);
});

t('交代の列が無ければ申請を断る', () => {
  const e = env();
  const s = e.__store.MatchLineups;
  const idx = s.values[0].indexOf('replaced_id');
  s.values.forEach((row) => row.splice(idx, 1));
  const r = submit(e);
  eq(r.ok, false);
  ok(errOf(r).indexOf('replaced_id') !== -1, r.error);
  // 交代が無ければ列が無くても通る
  eq(submit(e, { lineups: lineup('A').concat(lineup('B')) }).ok, true);
});

// =============================================================================
// setupAll の前
// =============================================================================

t('MatchLineups シートが無ければ申請を断り、setupAll を案内する', () => {
  const e = env();
  delete e.__store.MatchLineups;
  const r = submit(e);
  eq(r.ok, false);
  ok(errOf(r).indexOf('setupAll') !== -1, r.error);
  eq(e.getMatchDetail('ORG', { match_id: 'none' }).ok, false);
});

t('得点時間の列が無ければ申請を断る', () => {
  const e = env();
  const g = e.__store.MatchGoals;
  const idx = g.values[0].indexOf('minute');
  g.values.forEach((row) => row.splice(idx, 2));
  const r = submit(e);
  eq(r.ok, false);
  ok(errOf(r).indexOf('minute') !== -1, r.error);
});

t('MatchLineups シートが無くても、順位・成績・明細の読み取りは止まらない', () => {
  const e = env();
  match(e, { id: 'old', home: 't_A', away: 't_B', hs: 1, as: 0, goals: [{ team: 't_A', scorer: 'pA_fw' }] });
  delete e.__store.MatchLineups;
  eq(e.getRankings('ORG', { season_id: 's2' }).ok, true);
  eq(e.getTeamStats('ORG', { season_id: 's2' }).ok, true);
  eq(e.getMatchDetail('ORG', { match_id: 'old' }).data.lineups, []);
  eq(e.getMatchOptions('A', { season_id: 's2', home_team: 't_A', away_team: 't_B' }).ok, true);
});

report('matchlineup');
