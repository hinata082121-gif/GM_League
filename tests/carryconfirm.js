const { createEnv, t, eq, ok, report } = require('./harness');

// 継続チームのスカッド引継ぎは、主催者だけが「準備中」から確定できる。
// 参加者は提出しない（submitEntryList は継続チームを受け付けない）。
//
// A=鹿島（継続・在籍3） B=浦和（継続・在籍1＝範囲外） C=町田（新規）

const SHEETS = {
  Users: ['user_id','email','display_name','role','team_id','x_id'],
  Teams: ['team_id','name','owner_user_id','kind','active'],
  Seasons: ['season_id','name','status'],
  Players: ['player_id','name','position','real_club','eligible'],
  Rosters: ['roster_id','season_id','team_id','player_id','status','acquisition_type','acquired_cost','acquired_at','expires_season'],
  EntryLists: ['season_id','team_id','count','submitted_at','status'],
  Claims: ['claim_id','season_id','team_id','player_id','reason','base_cost','rate','refund_amount','choice','replacement_id','status','created_at','chosen_at','chosen_by','settled_at'],
  Transfers: ['transfer_id','season_id','window','player_id','from_team','to_team','method','gross_fee','cost_to_buyer','payout_to_seller','registered_at','status'],
  Config: ['key','value','note'],
};

function env(status) {
  const e = createEnv(SHEETS, { squad_min: 2, squad_max: 5, new_team_entry_count: 2 });
  e.__tokens.ORG = 'org@example.com';
  e.__tokens.A = 'a@example.com';
  e.__addRow('Users', { user_id: 'u_org', email: 'org@example.com', role: 'organizer' });
  e.__addRow('Users', { user_id: 'u_a', email: 'a@example.com', role: 'team', team_id: 't_a' });
  e.__addRow('Teams', { team_id: 't_a', name: '鹿島アントラーズ', kind: '継続', active: true });
  e.__addRow('Teams', { team_id: 't_b', name: '浦和レッズ', kind: '継続', active: true });
  e.__addRow('Teams', { team_id: 't_c', name: 'FC町田ゼルビア', kind: '新規', active: true });
  e.__addRow('Seasons', { season_id: 's16', name: 'Season16', status: status || '準備中' });
  ['k1', 'k2', 'k3'].forEach((p, i) => e.__addRow('Rosters', { roster_id: 'r' + i, season_id: 's16', team_id: 't_a', player_id: p, status: '在籍' }));
  e.__addRow('Rosters', { roster_id: 'rb', season_id: 's16', team_id: 't_b', player_id: 'u1', status: '在籍' });
  e.__addRow('Rosters', { roster_id: 'rx', season_id: 's16', team_id: 't_a', player_id: 'k9', status: '離脱' });
  return e;
}

const entryOf = (e, team) => {
  const rows = e.__rows('EntryLists'); const c = rows[0];
  const r = rows.slice(1).find((x) => x[c.indexOf('team_id')] === team);
  return r ? { status: r[c.indexOf('status')], count: r[c.indexOf('count')] } : null;
};

t('主催者は準備中から継続チームの引継ぎを確定できる（在籍の人数を記録）', () => {
  const e = env('準備中');
  const r = e.confirmCarryover('ORG', { season_id: 's16', team_id: 't_a' });
  eq(r.ok, true, r.error);
  eq(entryOf(e, 't_a'), { status: '承認', count: 3 });
});

t('エントリー受付でも確定できる。移籍市場以降はできない', () => {
  eq(env('エントリー受付').confirmCarryover('ORG', { season_id: 's16', team_id: 't_a' }).ok, true);
  const r = env('移籍市場1').confirmCarryover('ORG', { season_id: 's16', team_id: 't_a' });
  eq(r.ok, false);
  ok(/準備中/.test(r.error), r.error);
});

t('参加者は確定できず、継続チームの提出もできない', () => {
  const e = env('エントリー受付');
  eq(e.confirmCarryover('A', { season_id: 's16', team_id: 't_a' }).ok, false);
  const r = e.submitEntryList('A', { season_id: 's16', team_id: 't_a', player_ids: [] });
  eq(r.ok, false);
  ok(/主催者が確定/.test(r.error), r.error);
  eq(entryOf(e, 't_a'), null);
});

t('まとめて確定: 範囲内の継続チームだけ確定し、範囲外と新規は外す', () => {
  const e = env();
  const r = e.confirmCarryover('ORG', { season_id: 's16' });
  eq(r.ok, true, r.error);
  eq(r.data.confirmed.map((x) => x.team_id), ['t_a']);
  eq(r.data.skipped.map((x) => x.team_id), ['t_b']);
  ok(/範囲外/.test(r.data.skipped[0].reason));
  eq(entryOf(e, 't_b'), null);
  eq(entryOf(e, 't_c'), null);
});

t('新規チームは確定の対象外', () => {
  const r = env().confirmCarryover('ORG', { season_id: 's16', team_id: 't_c' });
  eq(r.ok, false);
  ok(/継続チームではありません/.test(r.error), r.error);
});

t('確定を取り消すと未提出に戻り、もう一度確定できる', () => {
  const e = env();
  eq(e.confirmCarryover('ORG', { season_id: 's16', team_id: 't_a' }).ok, true);
  eq(e.confirmCarryover('ORG', { season_id: 's16', team_id: 't_a' }).ok, false);
  eq(e.cancelCarryover('ORG', { season_id: 's16', team_id: 't_a' }).ok, true);
  eq(entryOf(e, 't_a').status, '未提出');
  eq(e.confirmCarryover('ORG', { season_id: 's16', team_id: 't_a' }).ok, true);
});

t('画面用: 一覧と状況に確定できるかが出る', () => {
  const e = env();
  const list = e.listEntryLists('ORG', { season_id: 's16' }).data;
  const by = {}; list.forEach((x) => { by[x.team_id] = x; });
  eq([by.t_a.can_confirm, by.t_c.can_confirm], [true, false]);
  const st = e.getEntryStatus('ORG', { season_id: 's16', team_id: 't_a' }).data;
  eq([st.can_confirm_carryover, st.can_submit], [true, false]);
  eq(e.getEntryStatus('A', { season_id: 's16', team_id: 't_a' }).data.can_confirm_carryover, false);
});

report('carryconfirm.js');
