'use client';

import { useState } from 'react';
import type { MenuItem } from '@/lib/best';
import type { PropBlock, TeamProps } from '@/lib/models/teamProps';
import type { MarketKind } from '@/lib/types';

const pct = (x: number) => `${(x * 100).toFixed(0)}%`;

interface Props {
  teamProps: TeamProps;
  match: string;
  competitionId: string;
  referee?: string;
  onAdd: (item: MenuItem, match: string) => void;
}

export default function TeamPropsCard({ teamProps, match, competitionId, referee, onAdd }: Props) {
  const [side, setSide] = useState<'home' | 'away'>('home');
  const team = side === 'home' ? teamProps.home : teamProps.away;
  const home = teamProps.home.name;
  const away = teamProps.away.name;

  function makeItem(market: MarketKind, group: string, label: string, dir: 'over' | 'under', line: number, prob: number, fairOdds: number): MenuItem {
    return {
      label,
      group,
      probability: prob,
      modelProbability: prob,
      shift: 0,
      fairOdds,
      query: { home, away, market, side: dir, line, competitionId, raw: `${match} — ${label}` },
    };
  }

  function renderBlock(title: string, unit: string, suffix: string, market: MarketKind, group: string, block: PropBlock | null, note?: string) {
    if (!block) return null;
    return (
      <div className="stack" style={{ gap: 6 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span className="eyebrow" style={{ color: 'var(--text)' }}>{title}</span>
          <span className="label num">Exp. {block.mean.toFixed(2)} {unit}</span>
        </div>
        {note && <div className="label" style={{ color: 'var(--muted)' }}>{note}</div>}
        <div style={{ overflowX: 'auto' }}>
          <table className="table">
            <thead>
              <tr>
                <th>Line</th>
                <th style={{ textAlign: 'right' }}>Over</th>
                <th style={{ textAlign: 'right' }}>Under</th>
              </tr>
            </thead>
            <tbody>
              {block.lines.map((row) => {
                const overLbl = `${team.name} Over ${row.line} ${unit}${suffix}`;
                const underLbl = `${team.name} Under ${row.line} ${unit}${suffix}`;
                return (
                  <tr key={`${market}-${row.line}`}>
                    <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap' }}>{row.line}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className="btn secondary sm"
                        style={{ minHeight: 34, padding: '0 10px', fontSize: 13 }}
                        aria-label={`Add ${overLbl} to slip`}
                        onClick={() => onAdd(makeItem(market, group, overLbl, 'over', row.line, row.over, row.overOdds), match)}
                      >
                        <span className="num">{pct(row.over)}</span>
                        <span className="label num" style={{ color: 'var(--muted)' }}>{row.overOdds.toFixed(2)}</span>
                      </button>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button
                        type="button"
                        className="btn secondary sm"
                        style={{ minHeight: 34, padding: '0 10px', fontSize: 13 }}
                        aria-label={`Add ${underLbl} to slip`}
                        onClick={() => onAdd(makeItem(market, group, underLbl, 'under', row.line, row.under, row.underOdds), match)}
                      >
                        <span className="num">{pct(row.under)}</span>
                        <span className="label num" style={{ color: 'var(--muted)' }}>{row.underOdds.toFixed(2)}</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  const prefix = side === 'home' ? 'home' : 'away';

  return (
    <div className="card stack" style={{ gap: 14 }}>
      <div className="stack" style={{ gap: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <div className="eyebrow">Team predictions</div>
            <div className="label">Model fair odds · tap any Over or Under to add to slip</div>
          </div>
        </div>
        <div className="seg" role="group" aria-label="Choose team" style={{ alignSelf: 'flex-start', maxWidth: '100%' }}>
          <button type="button" aria-pressed={side === 'home'} onClick={() => setSide('home')} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {teamProps.home.name}
          </button>
          <button type="button" aria-pressed={side === 'away'} onClick={() => setSide('away')} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {teamProps.away.name}
          </button>
        </div>
      </div>

      {renderBlock('Goals · Full match', 'goals', '', `${prefix}_goals_ou` as MarketKind, 'teamgoals', team.goalsFull)}
      {renderBlock('Goals · 1st half', 'goals', ' (1st half)', `${prefix}_fh_goals_ou` as MarketKind, 'teamgoals', team.goalsFh)}
      {renderBlock('Goals · 2nd half', 'goals', ' (2nd half)', `${prefix}_sh_goals_ou` as MarketKind, 'teamgoals', team.goalsSh)}
      {renderBlock(
        'Yellow cards (yellows only)',
        'yellow cards',
        '',
        `${prefix}_yellows_ou` as MarketKind,
        'teamyellows',
        team.yellows,
        referee ? `Adjusted for referee: ${referee}` : 'No referee assigned — based on team & league yellows.',
      )}
      {renderBlock('Corners', 'corners', '', `${prefix}_corners_ou` as MarketKind, 'teamcorners', team.corners)}

      <div className="label" style={{ color: 'var(--muted)' }}>
        Odds shown are model fair odds (no bookie margin); live bookmaker odds are only available for main FT 1X2, totals and handicaps.
      </div>
    </div>
  );
}
