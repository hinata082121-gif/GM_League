const { t, eq, ok, report } = require('./harness');
const sp = require('./sp-fixture');

// 終了処理を引継ぎ先なしで実行してしまったとき（Season15 → Season16 で起きた）、
// 後から carryOverLate でスカッドと予算を移せる。
// また、closeSeason は引継ぎ先なしを明示（no_next）しないと断る。

const bal = (e, sid, tid) => e.__rows('BudgetTx').slice(1)
  .filter((r) => r[1] === sid && r[2] === tid).reduce((s, r) => s + (Number(r[3]) || 0), 0);
const squadOf = (e, sid, tid) => e.__rows('Rosters').slice(1)
  .filter((r) => r[1] === sid && r[2] === tid && r[4] === '在籍').map((r) => r[3]).sort();

function env() {
  const e = sp.env({ season_end_fee_rate: 0.1 });
  e.__addRow('Players', { player_id: 'p1', name: '選手1', position: 'FW', real_club: 'チームA', eligible: true });
  e.__addRow('Players', { player_id: 'p2', name: '選手2', position: 'MF', real_club: 'チームA', eligible: true });
  e.__addRow('Players', { player_id: 'px', name: '海外へ', position: 'DF', real_club: '', eligible: false });
  ['p1', 'p2', 'px'].forEach((p, i) => e.__addRow('Rosters', {
    roster_id: 'r' + i, season_id: 's1', team_id: 't_A', player_id: p, status: '在籍', acquisition_type: '完全移籍', acquired_cost: 30000000,
  }));
  e.adjustBudget('ORG', { season_id: 's1', team_id: 't_A', amount: 50000000 });
  return e;
}

t('引継ぎ先を選ばずに終了しようとすると断る', () => {
  const e = env();
  const r = e.closeSeason('ORG', { season_id: 's1' });
  eq(r.ok, false);
  ok(/引継ぎ先/.test(r.error), r.error);
});

t('引継ぎ先なしで終了したあと、次シーズンの画面に「引継ぎがまだ」と出る', () => {
  const e = env();
  eq(e.closeSeason('ORG', { season_id: 's1', no_next: true }).ok, true);
  const p = e.getSeasonProgress('ORG', { season_id: 's2' }).data;
  eq(p.carry_from && p.carry_from.season_id, 's1');
});

t('後から引き継ぐと、スカッド（獲得額つき）と予算が移る', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  const r = e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' });
  eq(r.ok, true, r.error);
  eq(squadOf(e, 's2', 't_A'), ['p1', 'p2']);
  eq(r.data.report.dropped_ineligible.map((x) => x.player_id), ['px']);
  const row = e.__rows('Rosters').slice(1).find((x) => x[1] === 's2' && x[3] === 'p1');
  eq([row[5], row[6]], ['完全移籍', 30000000]);
  // 5000万 − 手数料500万 = 4500万
  eq(bal(e, 's2', 't_A'), 45000000);
  eq(bal(e, 's1', 't_A'), 0);
  eq(e.getSeasonProgress('ORG', { season_id: 's2' }).data.carry_from, null);
});

t('二度は引き継げない（予算が二重に入らない）', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  eq(e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' }).ok, true);
  eq(e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' }).ok, false);
  eq(bal(e, 's2', 't_A'), 45000000);
});

t('通常どおり引継ぎ先つきで終了していれば出ない・使えない', () => {
  const e = env();
  eq(e.closeSeason('ORG', { season_id: 's1', next_season_id: 's2' }).ok, true);
  eq(e.getSeasonProgress('ORG', { season_id: 's2' }).data.carry_from, null);
  eq(e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' }).ok, false);
});

t('主催者だけ・引継ぎ先が準備中かエントリー受付のときだけ', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  eq(e.carryOverLate('A', { season_id: 's2', from_season_id: 's1' }).ok, false);
  e.__rows('Seasons')[2][2] = '移籍市場1';
  eq(e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' }).ok, false);
});

t('スカッドの無かったチームは継続にしない（次シーズンからの新規参加を守る）', () => {
  const e = env();
  e.__rows('Teams').slice(1).find((x) => x[0] === 't_D')[3] = '新規';
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' });
  const kind = (id) => e.__rows('Teams').slice(1).find((x) => x[0] === id)[3];
  eq([kind('t_A'), kind('t_D')], ['継続', '新規']);
});

t('引継ぎ先で先にチーム変更したチームは引き継がない（予算もスカッドも）', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  e.__rows('Teams').slice(1).find((x) => x[0] === 't_A')[3] = '新規';
  e.__addRow('BudgetTx', { tx_id: 'rs', season_id: 's2', team_id: 't_A', amount: 50000000, reason: 'チーム変更リセット', ref: 'チーム変更による初期化' });
  eq(e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' }).ok, true);
  eq(squadOf(e, 's2', 't_A'), []);
  eq(bal(e, 's2', 't_A'), 50000000);
  eq(e.__rows('Teams').slice(1).find((x) => x[0] === 't_A')[3], '新規');
});

t('チーム変更の後に入ってしまった引継ぎを取り消せる（1回だけ）', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  eq(e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' }).ok, true);
  // 引継ぎより前にチーム変更していた（判定が無かった頃の状態を再現）
  e.__addRow('BudgetTx', { tx_id: 'rs', season_id: 's2', team_id: 't_A', amount: 0, reason: 'チーム変更リセット', ref: 'チーム変更による初期化' });
  e.__addRow('Rosters', { roster_id: 'own', season_id: 's2', team_id: 't_A', player_id: 'p9', status: '在籍', acquired_at: new Date(2020, 0, 1) });
  const r = e.revertLateCarry('ORG', { season_id: 's2', team_id: 't_A' });
  eq(r.ok, true, r.error);
  eq(r.data.removed.sort(), ['p1', 'p2']);
  eq(squadOf(e, 's2', 't_A'), ['p9']);
  eq(bal(e, 's2', 't_A'), 0);
  eq(e.__rows('Teams').slice(1).find((x) => x[0] === 't_A')[3], '新規');
  eq(e.revertLateCarry('ORG', { season_id: 's2', team_id: 't_A' }).ok, false);
});

t('リセットしていないチームの引継ぎは取り消せない', () => {
  const e = env();
  e.closeSeason('ORG', { season_id: 's1', no_next: true });
  e.carryOverLate('ORG', { season_id: 's2', from_season_id: 's1' });
  eq(e.revertLateCarry('ORG', { season_id: 's2', team_id: 't_A' }).ok, false);
  eq(e.revertLateCarry('A', { season_id: 's2', team_id: 't_A' }).ok, false);
});

report('carrylate.js');
