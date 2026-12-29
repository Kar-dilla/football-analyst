'use client';

import { useEffect, useRef, useState } from 'react';
import { allCompetitions } from '@/lib/registry';
import { DEFAULT_ALLOWED, loadSettings, saveSettings } from '@/lib/settings';
import { apiFetch } from '@/lib/apiFetch';
import { loadCloudSettings, saveCloudSettings } from '@/lib/cloudStore';
import { useAuth } from '@/components/AuthProvider';
import { useApp } from '@/components/AppProvider';
import { selectRelevantLessons } from '@/lib/lossLessons';
import { monitoredToResultLeg, monitorIdOf } from '@/lib/monitor';
import { resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import type { AllowedLines, BestResult, MenuItem } from '@/lib/best';
import type { MatchesPanel } from '@/lib/types';
import FixturePicker from '@/components/FixturePicker';
import LeaguePicker from '@/components/LeaguePicker';
import OddsCheck from '@/components/OddsCheck';
import { fetchPrices, priceKey } from '@/lib/pricesClient';
import type { Price } from '@/lib/pricesClient';
import { MatchesPanelView } from '@/components/ResultCard';
import TeamPropsCard from '@/components/TeamPropsCard';
import { Accordion, EmptyState, Field, Notice, PageHeader, Section, Skeleton, Stepper } from '@/components/ui';

type G = keyof AllowedLines;
type F = keyof AllowedLines['goals'];
type Res = BestResult & { matches?: MatchesPanel };
const GROUPS: [G, string][] = [['goals', 'Goals'], ['firsthalf', '1st half goals'], ['secondhalf', '2nd half goals'], ['corners', 'Corners'], ['cards', 'Cards']];
const FIELDS: [F, string][] = [['overMin', 'Over from'], ['overMax', 'Over to'], ['underMin', 'Under from'], ['underMax', 'Under to']];
const LEAGUE_KEY = 'fa_league_v1';
const GRID2 = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 } as const;
const SPLIT = { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 } as const;
const TOGGLE = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', padding: 0, background: 'none', border: 0, color: 'var(--muted)', font: 'inherit', cursor: 'pointer' } as const;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export default function BestPick({ onAnalyze, onAdd }: {
  onAnalyze: (item: MenuItem, competitionId: string) => void;
  onAdd: (item: MenuItem, match: string) => void;
}) {
  const { user, authReady, refreshAccount } = useAuth();
  const { addMonitored, removeMonitored, isMonitored, lessons, notify } = useApp();
  const uid = user?.uid ?? null;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [comp, setComp] = useState('');
  const [match, setMatch] = useState('');
  const [mine, setMine] = useState('');
  const [allowed, setAllowed] = useState<AllowedLines>(DEFAULT_ALLOWED);
  const [maxPct, setMaxPct] = useState(100);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [res, setRes] = useState<Res | null>(null);
  const [showMatches, setShowMatches] = useState(false);
  const [used, setUsed] = useState({ match: '', comp: '' });
  const [prices, setPrices] = useState<Record<string, Price | null>>({});
  const [outcomes, setOutcomes] = useState<Record<string, LegOutcome>>({});

  useEffect(() => {
    const s = loadSettings(); setAllowed(s.allowed); setMaxPct(s.maxPct); setReady(true);
    try {
      const v = window.localStorage.getItem(LEAGUE_KEY) ?? '';
      if (v && allCompetitions().some((c) => c.id === v)) setComp(v);
    } catch { /* storage unavailable */ }
  }, []);

  useEffect(() => {
    if (!authReady || !uid) return;
    void loadCloudSettings(uid)
      .then((cs) => {
        if (!cs) return;
        setAllowed(cs.allowed);
        setMaxPct(cs.maxPct);
        saveSettings({ allowed: cs.allowed, maxPct: cs.maxPct });
        if (cs.defaultLeague && allCompetitions().some((c) => c.id === cs.defaultLeague)) {
          setComp(cs.defaultLeague);
          try { window.localStorage.setItem(LEAGUE_KEY, cs.defaultLeague); } catch { /* storage unavailable */ }
        }
      })
      .catch(() => undefined);
  }, [authReady, uid]);

  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  function queueCloudSave(a: AllowedLines, m: number, league: string) {
    if (!uid) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      void saveCloudSettings(uid, { allowed: a, maxPct: m, ...(league ? { defaultLeague: league } : {}) }).catch(() => undefined);
    }, 1000);
  }

  function chooseLeague(id: string) {
    setComp(id);
    try { window.localStorage.setItem(LEAGUE_KEY, id); } catch { /* storage unavailable */ }
    queueCloudSave(allowed, maxPct, id);
  }
  function persist(a: AllowedLines, m: number) {
    setAllowed(a); setMaxPct(m); saveSettings({ allowed: a, maxPct: m });
    queueCloudSave(a, m, comp);
  }
  function editLine(g: G, f: F, v: string) {
    const n = parseFloat(v);
    if (Number.isFinite(n)) persist({ ...allowed, [g]: { ...allowed[g], [f]: n } }, maxPct);
  }

  async function find() {
    const m = match.trim();
    if (!comp || !m) return setErr('Choose a league and type a match.');
    setBusy(true); setErr(''); setRes(null); setShowMatches(false);
    try {
      const body: Record<string, unknown> = { match: m, competitionId: comp, allowed };
      if (mine.trim()) body.mine = mine.trim();
      if (maxPct < 100) body.maxProbability = maxPct / 100;
      const parts = m.split(/\s+(?:vs\.?|v|-|–|—)\s+/i).map((x) => x.trim());
      const relevant = selectRelevantLessons(lessons, { home: parts[0], away: parts[1], competitionId: comp }, 6);
      if (relevant.length > 0) body.lessons = relevant;
      const r = await apiFetch('/api/best', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d) throw new Error((d && d.error) || `Request failed (${r.status})`);
      setRes(d as Res); setUsed({ match: m, comp });
      void refreshAccount();
      const found = [...(d.mine ? [d.mine] : []), ...(d.top ?? [])] as MenuItem[];
      void fetchPrices(found.map((it) => ({ home: it.query.home, away: it.query.away, competitionId: it.query.competitionId, market: it.query.market, side: it.query.side, line: it.query.line }))).then((p) => setPrices((o) => ({ ...o, ...p })));
    } catch (e) { setErr(e instanceof Error ? e.message : 'Request failed'); }
    setBusy(false);
  }

  function toggleMonitor(it: MenuItem) {
    const id = monitorIdOf({
      competitionId: it.query.competitionId || used.comp,
      home: it.query.home,
      away: it.query.away,
      label: it.label,
    });
    if (isMonitored(id)) {
      removeMonitored(id);
      notify('Removed from Monitor');
      return;
    }
    const compObj = allCompetitions().find((c) => c.id === (it.query.competitionId || used.comp));
    const livePrice = prices[priceKey({ home: it.query.home, away: it.query.away, market: it.query.market, side: it.query.side, line: it.query.line })];
    const game = {
      id,
      competitionId: it.query.competitionId || used.comp,
      ...(compObj?.name ? { competitionName: compObj.name } : {}),
      home: it.query.home,
      away: it.query.away,
      match: used.match || `${it.query.home} vs ${it.query.away}`,
      kickoff: new Date().toISOString(),
      label: it.label,
      probability: it.probability,
      fairOdds: it.fairOdds,
      ...(livePrice && livePrice.odd >= 1.02 ? { bookOdds: livePrice.odd } : {}),
      market: it.query.market,
      side: it.query.side,
      ...(typeof it.query.line === 'number' ? { line: it.query.line } : {}),
      addedAt: Date.now(),
    };
    const r = addMonitored(game);
    if (r === 'full') {
      notify('Monitor list is full (100 games)');
      return;
    }
    notify('Added to Monitor — track in Slips → Monitor');
    void apiFetch('/api/results', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ legs: [monitoredToResultLeg(game)] }),
    }).then(async (resp) => {
      if (!resp.ok) return;
      const j = (await resp.json()) as { results?: Record<string, LegOutcome> };
      if (j.results) setOutcomes((prev) => ({ ...prev, ...j.results }));
    }).catch(() => undefined);
  }

  const card = (it: MenuItem, own: boolean) => {
    const monId = monitorIdOf({
      competitionId: it.query.competitionId || used.comp,
      home: it.query.home,
      away: it.query.away,
      label: it.label,
    });
    const watching = isMonitored(monId);
    const out = outcomes[resultKey({
      competitionId: it.query.competitionId || used.comp,
      home: it.query.home,
      away: it.query.away,
      label: it.label,
    })];
    const phaseLabel = !out || out.status === 'pending' ? 'Not started' : out.status === 'live' ? out.badge : 'Finished';
    const phaseCls = !out || out.status === 'pending' ? 'badge' : out.status === 'live' ? 'badge accent' : 'badge';
    return (
      <div key={`${own}|${it.group}|${it.label}`} className="card stack">
        {own && <div className="eyebrow">Your bet</div>}
        <div style={SPLIT}>
          <span className="h2" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{it.label}</span>
          <span className="num" style={{ fontSize: 30, fontWeight: 700 }}>{pct(it.probability)}</span>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {!own && <span className="chip">{it.group}</span>}
          <span className="label">Fair odds <span className="num">{it.fairOdds.toFixed(2)}</span></span>
          {watching && (
            <>
              <span className={phaseCls} style={{ fontSize: 10, padding: '1px 7px' }}>{phaseLabel}</span>
              {out && (out.status === 'won' || out.status === 'lost' || out.status === 'void') && (
                <span className={out.status === 'won' ? 'badge ok' : out.status === 'lost' ? 'badge bad' : 'badge'} style={{ fontSize: 10, padding: '1px 7px' }}>
                  {out.badge}
                </span>
              )}
              {out?.status === 'unknown' && (
                <span className="badge" style={{ fontSize: 10, padding: '1px 7px' }}>{out.badge}</span>
              )}
            </>
          )}
        </div>
        <div className="meter" role="img" aria-label={`Probability ${pct(it.probability)}`}>
          <i style={{ width: `${Math.min(100, Math.max(0, it.probability * 100))}%` }} />
        </div>
        {!own && it.shift !== 0 && (
          <div className="muted">Stats {pct(it.modelProbability)} → after news {pct(it.probability)}{it.note ? ` — ${it.note}` : ''}</div>
        )}
        <OddsCheck fairOdds={it.fairOdds} probability={it.probability} live={prices[priceKey({ home: it.query.home, away: it.query.away, market: it.query.market, side: it.query.side, line: it.query.line })] ?? null} />
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn secondary" style={{ flex: 1 }} onClick={() => onAnalyze(it, used.comp)}>Analyze</button>
          <button type="button" className="btn" style={{ flex: 1 }} onClick={() => onAdd(it, used.match)}>Add to slip</button>
          <button type="button" className={watching ? 'btn ghost block' : 'btn secondary block'} onClick={() => toggleMonitor(it)}>
            {watching ? 'Monitoring (tap to remove)' : 'Add and monitor'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div>
      <PageHeader eyebrow="Matchday" title="Best picks" subtitle="The top 3 bets for one match, from team stats." />
      <div className="stack">
        <div className="card stack">
          <Field label="League">
            <LeaguePicker className="input" value={comp} onChange={chooseLeague} placeholder="Choose league" placeholderDisabled />
          </Field>
          <FixturePicker competitionId={comp} onPick={(h, a) => setMatch(h + ' vs ' + a)} />
          <Field label="Match"><input className="input" placeholder="Arsenal vs Chelsea" value={match} onChange={(e) => setMatch(e.target.value)} /></Field>
          <Field label="My bet (optional)" hint="Type it like: under 11.5 corners">
            <input className="input" placeholder="under 11.5 corners" value={mine} onChange={(e) => setMine(e.target.value)} />
          </Field>
          <Accordion title="Lines my bookmaker offers">
            <div className="stack">
              {GROUPS.map(([g, title]) => (
                <div key={g} className="stack" style={{ gap: 8 }}>
                  <div className="eyebrow" style={{ color: 'var(--muted)' }}>{title}</div>
                  <div style={GRID2}>
                    {FIELDS.map(([f, name]) => (
                      <Field key={f} label={name}>
                        <input key={String(ready)} className="input" type="number" inputMode="decimal" step={0.5} min={0} max={20} defaultValue={allowed[g][f]} onChange={(e) => editLine(g, f, e.target.value)} />
                      </Field>
                    ))}
                  </div>
                </div>
              ))}
              <Stepper label="Ignore picks above (%)" min={50} max={100} value={maxPct} onChange={(n) => persist(allowed, n)} />
            </div>
          </Accordion>
          <button type="button" className="btn block" onClick={find} disabled={busy}>{busy ? 'Finding…' : 'Find best picks'}</button>
        </div>

        {err && <Notice tone="bad">{err}</Notice>}
        {busy && <div className="card"><Skeleton lines={4} height={18} /></div>}
        {res && (
          <>
            <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {(() => {
                const n = typeof res.sampleSize === 'number' ? res.sampleSize : 0;
                const high = n >= 12 && res.tier === 'A' && res.hasStrengths !== false;
                const med = n >= 6 && res.tier !== 'C';
                const cls = high ? 'badge ok' : med ? 'badge' : 'badge warn';
                const lbl = high ? `High data · ${n}g` : med ? `Med data · ${n}g` : `Low data · ${n}g`;
                return <span className={cls}>{lbl}</span>;
              })()}
              {res.referee && <span className="chip">Ref: {res.referee}</span>}
              <span className="muted" style={{ fontSize: 13 }}>{res.basis}</span>
            </div>
            {res.matches && (
              <div className="card stack">
                <button type="button" aria-expanded={showMatches} onClick={() => setShowMatches((v) => !v)} style={TOGGLE}>
                  <span className="eyebrow" style={{ color: 'var(--muted)' }}>Matches / H2H</span>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transition: 'transform .15s', transform: showMatches ? 'rotate(180deg)' : 'none' }}><path d="m6 9 6 6 6-6" /></svg>
                </button>
                {showMatches && <MatchesPanelView m={res.matches} />}
              </div>
            )}
            {res.mine && card(res.mine, true)}
            {res.top.length === 0 ? (
              <EmptyState title="No pick reaches 55%" body={res.note} />
            ) : (
              <>
                <Section title="Top picks">{res.top.slice(0, 3).map((it) => card(it, false))}</Section>
                <div className="muted">{res.note}</div>
              </>
            )}
            {res.teamProps && (
              <TeamPropsCard
                teamProps={res.teamProps}
                match={used.match}
                competitionId={used.comp}
                referee={res.referee}
                onAdd={onAdd}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
