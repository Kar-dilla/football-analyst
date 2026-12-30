'use client';

import { Suspense, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import type { TeamLive } from '@/lib/livefeed';
import { allCompetitions } from '@/lib/registry';
import { loadSettings } from '@/lib/settings';
import { buildLivePick, parseLiveLabel } from '@/lib/liveLabel';
import { apiFetch } from '@/lib/apiFetch';
import { useAuth } from '@/components/AuthProvider';
import { useApp } from '@/components/AppProvider';
import { monitoredToResultLeg, monitorIdOf } from '@/lib/monitor';
import { resultKey } from '@/lib/settleLeg';
import type { LegOutcome } from '@/lib/settleLeg';
import LeaguePicker from '@/components/LeaguePicker';
import LiveStats from '@/components/LiveStats';
import OddsCheck from '@/components/OddsCheck';
import { EmptyState, Field, Notice, PageHeader, Section, Skeleton, Stepper } from '@/components/ui';

type FeedStats = { home: TeamLive; away: TeamLive };
interface FeedMatch { home: string; away: string; minute: number | null; homeGoals: number; awayGoals: number; homeReds: number | null; awayReds: number | null; stats?: FeedStats | null }
interface LivePick { label: string; group: string; probability: number; fairOdds: number; market?: string; side?: string; line?: number }
interface LiveTempoInfo { multiplier: number; sotTotal: number; shotsTotal: number; dataQuality: 'full' | 'partial' | 'none' }
interface LiveResult { top: LivePick[]; mine: LivePick | null; basis: string; note: string; modelVersion?: string; pressure?: { tilt: number; weight: number; shareHome: number }; tempo?: LiveTempoInfo; dataQuality?: 'full' | 'partial' | 'none'; estAddedMin?: number }
// The exact values a pricing response was made with. Saving uses these, not the steppers' current values.
interface Sent { home: string; away: string; comp: string; state: { minute: number; homeGoals: number; awayGoals: number; homeReds: number; awayReds: number }; stats: FeedStats | null; pressure: LiveResult['pressure'] | null; modelVersion?: string }
interface LiveCommentarySource { url: string; title?: string }
interface LiveCommentaryInfo { addedTime: string | null; notes: string[]; sources: LiveCommentarySource[]; checkedAt: string; model: string }
const urlHost = (u: string): string => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };

const LEAGUE_KEY = 'fa_league_v1';
const MINFAIR_KEY = 'fa_minfair_v1';
const INIT = { minute: 1, hg: 0, ag: 0, hr: 0, ar: 0 };
type Key = keyof typeof INIT;
const clamp = (n: number, lo: number, hi: number) => (Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : lo);
const parseFair = (v: string): number => { const n = parseFloat(v); return Number.isFinite(n) ? Math.min(3, Math.max(1.01, n)) : 1.1; };
const splitMatch = (t: string): [string, string] | null => {
  const p = t.trim().split(/\s+(?:vs\.?|v|-)\s+/i).map((x) => x.trim());
  return p.length === 2 && p[0] && p[1] ? [p[0], p[1]] : null;
};
const GRID2 = { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 } as const;
const SPLIT = { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 } as const;
const ROW = { width: '100%', minHeight: 52, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 4px', color: 'var(--text)', font: 'inherit', textAlign: 'left', cursor: 'pointer' } as const;
const noEnter = (e: KeyboardEvent<HTMLElement>) => { if (e.key === 'Enter') e.preventDefault(); };

function LivePageInner() {
  const searchParams = useSearchParams();
  const deepLinkedRef = useRef(false);
  const { refreshAccount } = useAuth();
  const { addLeg, addPickRecord, picks, notify, addMonitored, removeMonitored, isMonitored } = useApp();
  const [outcomes, setOutcomes] = useState<Record<string, LegOutcome>>({});
  const [league, setLeague] = useState('');
  const [match, setMatch] = useState('');
  const [f, setF] = useState(INIT);
  const [mine, setMine] = useState('');
  const [maxPct, setMaxPct] = useState(100);
  const [minFair, setMinFair] = useState('1.10');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [res, setRes] = useState<LiveResult | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const [at, setAt] = useState('');
  const [used, setUsed] = useState({ match: '', minute: 1, home: '' });
  const [feed, setFeed] = useState<{ comp: string; list: FeedMatch[]; msg: string; failed: boolean } | null>(null);
  const [feedBusy, setFeedBusy] = useState(false);
  const [redNote, setRedNote] = useState(false);
  const [picked, setPicked] = useState<{ home: string; away: string; stats: FeedStats; at: string } | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMsg, setSyncMsg] = useState('');
  const [liveCtx, setLiveCtx] = useState<LiveCommentaryInfo | null>(null);
  const [liveCtxBusy, setLiveCtxBusy] = useState(false);
  const [liveCtxErr, setLiveCtxErr] = useState('');

  useEffect(() => {
    setMaxPct(loadSettings().maxPct);
    const qComp = searchParams.get('comp')?.trim() ?? '';
    const qMatch = searchParams.get('match')?.trim() ?? '';
    const comps = allCompetitions();
    const validQComp = qComp && comps.some((c) => c.id === qComp) ? qComp : '';
    if (validQComp && qMatch && !deepLinkedRef.current) {
      deepLinkedRef.current = true;
      setLeague(validQComp);
      setMatch(qMatch);
      try { window.localStorage.setItem(LEAGUE_KEY, validQComp); } catch { /* storage unavailable */ }
      void (async () => {
        setFeedBusy(true);
        try {
          const d = await (await fetch(`/api/livefeed?comp=${encodeURIComponent(validQComp)}`)).json();
          const list = Array.isArray(d?.matches) ? (d.matches as FeedMatch[]) : [];
          const sp = splitMatch(qMatch);
          const norm = (s: string) => s.trim().toLowerCase();
          const found = sp
            ? list.find((m) =>
                (norm(m.home).includes(norm(sp[0])) || norm(sp[0]).includes(norm(m.home))) &&
                (norm(m.away).includes(norm(sp[1])) || norm(sp[1]).includes(norm(m.away))))
            : undefined;
          if (found) {
            setMatch(`${found.home} vs ${found.away}`);
            setF((s) => ({
              ...s,
              ...(found.minute !== null ? { minute: clamp(found.minute, 1, 120) } : {}),
              hg: clamp(found.homeGoals, 0, 20),
              ag: clamp(found.awayGoals, 0, 20),
              ...(found.homeReds !== null ? { hr: clamp(found.homeReds, 0, 4) } : {}),
              ...(found.awayReds !== null ? { ar: clamp(found.awayReds, 0, 4) } : {}),
            }));
            setRedNote(found.homeReds === null || found.awayReds === null);
            setPicked(found.stats ? { home: found.home, away: found.away, stats: found.stats, at: new Date().toTimeString().slice(0, 8) } : null);
          } else if (list.length > 0) {
            setFeed({ comp: validQComp, list, msg: String(d?.note || ''), failed: false });
          }
        } catch { /* leave user-filled match ready */ }
        setFeedBusy(false);
      })();
    } else {
      try {
        const v = window.localStorage.getItem(LEAGUE_KEY) ?? '';
        if (v && comps.some((c) => c.id === v)) setLeague(v);
      } catch { /* storage unavailable */ }
    }
    try {
      const mf = window.localStorage.getItem(MINFAIR_KEY);
      if (mf) setMinFair(parseFair(mf).toFixed(2));
    } catch { /* storage unavailable */ }
  }, [searchParams]);

  const upd = (k: Key) => (n: number) => setF((s) => ({ ...s, [k]: n }));
  function chooseLeague(id: string) {
    setLeague(id);
    setPicked(null);
    setLiveCtx(null);
    setLiveCtxErr('');
    try { window.localStorage.setItem(LEAGUE_KEY, id); } catch { /* storage unavailable */ }
  }

  function changeMinFair(v: string) {
    setMinFair(v);
    try { window.localStorage.setItem(MINFAIR_KEY, v); } catch { /* storage unavailable */ }
  }

  function editMatch(v: string) {
    setMatch(v);
    if (picked && v.trim() !== `${picked.home} vs ${picked.away}`) setPicked(null);
    setLiveCtx(null);
    setLiveCtxErr('');
  }

  async function loadFeed() {
    setFeedBusy(true);
    setRedNote(false);
    let next = { comp: league, list: [] as FeedMatch[], msg: '', failed: true };
    try {
      const d = await (await fetch(`/api/livefeed?comp=${encodeURIComponent(league)}`)).json();
      if (Array.isArray(d?.matches)) next = { comp: league, list: d.matches, msg: String(d.note || ''), failed: false };
    } catch { /* keep the failed state */ }
    setFeed(next);
    setFeedBusy(false);
  }

  function pickMatch(m: FeedMatch) {
    setMatch(`${m.home} vs ${m.away}`);
    setF((s) => ({
      ...s,
      ...(m.minute !== null ? { minute: clamp(m.minute, 1, 120) } : {}),
      hg: clamp(m.homeGoals, 0, 20),
      ag: clamp(m.awayGoals, 0, 20),
      ...(m.homeReds !== null ? { hr: clamp(m.homeReds, 0, 4) } : {}),
      ...(m.awayReds !== null ? { ar: clamp(m.awayReds, 0, 4) } : {}),
    }));
    setRedNote(m.homeReds === null || m.awayReds === null);
    setPicked(m.stats ? { home: m.home, away: m.away, stats: m.stats, at: new Date().toTimeString().slice(0, 8) } : null);
    setLiveCtx(null);
    setLiveCtxErr('');
    setSyncMsg('');
    setFeed(null);
  }

  async function refreshFeed() {
    if (!picked || !league) return;
    setSyncBusy(true);
    let list = null as FeedMatch[] | null;
    try {
      const d = await (await fetch(`/api/livefeed?comp=${encodeURIComponent(league)}`)).json();
      if (Array.isArray(d?.matches)) list = d.matches;
    } catch { /* keep the failed state */ }
    const m = list?.find((x) => x.home === picked.home && x.away === picked.away);
    if (m) pickMatch(m);
    else setSyncMsg(list ? 'This game is no longer in the live list. It may have ended.' : 'Could not reach the live feed. Try again.');
    setSyncBusy(false);
  }

  async function checkLiveCommentary() {
    const names = splitMatch(match);
    if (!league) { setLiveCtxErr('Choose a league first.'); return; }
    if (!names) { setLiveCtxErr('Enter a match like Arsenal vs Chelsea first.'); return; }
    setLiveCtxBusy(true);
    setLiveCtxErr('');
    try {
      const r = await apiFetch('/api/live-context', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ home: names[0], away: names[1], competitionId: league, minute: clamp(f.minute, 1, 120) }),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data || data.error) throw new Error((data && data.error) || `Request failed (${r.status})`);
      setLiveCtx(data as LiveCommentaryInfo);
    } catch (x) {
      setLiveCtxErr(x instanceof Error ? x.message : 'Could not fetch live commentary right now.');
    } finally {
      setLiveCtxBusy(false);
    }
  }

  async function run() {
    if (!league) return setErr('Choose a league.');
    if (!match.trim()) return setErr('Type the match, e.g. Arsenal vs Chelsea.');
    setErr('');
    setLoading(true);
    try {
      const st = { minute: clamp(f.minute, 1, 120), homeGoals: clamp(f.hg, 0, 20), awayGoals: clamp(f.ag, 0, 20), homeReds: clamp(f.hr, 0, 4), awayReds: clamp(f.ar, 0, 4) };
      const limit = clamp(maxPct, 50, 100);
      const live = picked && match.trim() === `${picked.home} vs ${picked.away}` ? picked : null;
      const body: Record<string, unknown> = { match: match.trim(), competitionId: league, state: live ? { ...st, stats: live.stats } : st, allowedGoals: loadSettings().allowed.goals, minFairOdds: parseFair(minFair) };
      if (mine.trim()) body.mine = mine.trim();
      if (limit < 100) body.maxProbability = limit / 100;
      const r = await apiFetch('/api/live', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data || data.error) throw new Error((data && data.error) || `Request failed (${r.status})`);
      const out = data as LiveResult;
      const names = splitMatch(match);
      setRes(out);
      void refreshAccount();
      setSent(names ? { home: names[0], away: names[1], comp: league, state: st, stats: live ? live.stats : null, pressure: out.pressure ?? null, modelVersion: out.modelVersion } : null);
      setAt(new Date().toTimeString().slice(0, 8));
      setUsed({ match: match.trim(), minute: st.minute, home: live ? live.home : '' });
    } catch (x) {
      setErr(x instanceof Error ? x.message : 'Request failed');
    } finally {
      setLoading(false);
    }
  }

  function add(p: LivePick) {
    const r = addLeg({ id: `${used.match}|${p.label}|live`, match: used.match, label: `${p.label} (live ${used.minute}')`, probability: p.probability });
    notify(r === 'added' ? 'Added to Slips → My slip' : r === 'duplicate' ? 'Already on your slip' : 'Slip is full (30 legs)');
  }

  const savable = (p: LivePick) => !!sent && !!parseLiveLabel(p.label, sent.home, sent.away);

  function save(p: LivePick) {
    if (!sent) return;
    const pick = buildLivePick({ home: sent.home, away: sent.away, competitionId: sent.comp, label: p.label, group: p.group, probability: p.probability, fairOdds: p.fairOdds, state: sent.state, stats: sent.stats ?? undefined, pressure: sent.pressure, modelVersion: sent.modelVersion });
    if (!pick) return;
    const q = pick.analysis.query;
    const dup = picks.some((x) => x.result === undefined && !!x.live && x.analysis.query.home === q.home && x.analysis.query.away === q.away && x.analysis.query.market === q.market && x.analysis.query.side === q.side && x.analysis.query.line === q.line);
    if (dup) return notify('Already saved. Check Log > Open.');
    addPickRecord(pick);
    notify('Live pick saved. Find it in Log > Open.');
  }

  function toggleMonitorLive(p: LivePick) {
    const names = sent ? { home: sent.home, away: sent.away, comp: sent.comp } : null;
    const pair = names ?? (() => {
      const sp = splitMatch(used.match || match);
      return sp ? { home: sp[0], away: sp[1], comp: league } : null;
    })();
    if (!pair) return;
    const id = monitorIdOf({ competitionId: pair.comp, home: pair.home, away: pair.away, label: p.label });
    if (isMonitored(id)) {
      removeMonitored(id);
      notify('Removed from Monitor');
      return;
    }
    const compObj = allCompetitions().find((c) => c.id === pair.comp);
    const game = {
      id,
      competitionId: pair.comp,
      ...(compObj?.name ? { competitionName: compObj.name } : {}),
      home: pair.home,
      away: pair.away,
      match: `${pair.home} vs ${pair.away}`,
      kickoff: new Date().toISOString(),
      label: p.label,
      probability: p.probability,
      fairOdds: p.fairOdds,
      ...(p.market ? { market: p.market } : {}),
      ...(p.side ? { side: p.side } : {}),
      ...(typeof p.line === 'number' ? { line: p.line } : {}),
      isLive: true,
      addedAt: Date.now(),
    };
    const r = addMonitored(game);
    if (r === 'full') { notify('Monitor list is full (50 games)'); return; }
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

  const card = (p: LivePick, own: boolean) => {
    const sp = sent ? [sent.home, sent.away] : splitMatch(used.match || match);
    const compId = sent?.comp || league;
    const monId = sp ? monitorIdOf({ competitionId: compId, home: sp[0], away: sp[1], label: p.label }) : '';
    const watching = monId ? isMonitored(monId) : false;
    const out = sp ? outcomes[resultKey({ competitionId: compId, home: sp[0], away: sp[1], label: p.label })] : undefined;
    return (
      <div key={`${own}|${p.group}|${p.label}`} className="card stack">
        {own && <div className="eyebrow">Your bet</div>}
        <div style={SPLIT}>
          <span className="h2" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{p.label}</span>
          <span className="num" style={{ fontSize: 30, fontWeight: 700 }}>{Math.round(p.probability * 100)}%</span>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {!own && <span className="chip">{p.group}</span>}
          <span className="label">Fair odds <span className="num">{p.fairOdds.toFixed(2)}</span></span>
          {watching && (
            <>
              <span className={!out || out.status === 'pending' ? 'badge' : out.status === 'live' ? 'badge accent' : 'badge'} style={{ fontSize: 10, padding: '1px 7px' }}>
                {!out || out.status === 'pending' ? 'Not started' : out.status === 'live' ? out.badge : 'Finished'}
              </span>
              {out && (out.status === 'won' || out.status === 'lost' || out.status === 'void' || out.status === 'unknown') && (
                <span className={out.status === 'won' ? 'badge ok' : out.status === 'lost' ? 'badge bad' : 'badge'} style={{ fontSize: 10, padding: '1px 7px' }}>
                  {out.badge}
                </span>
              )}
            </>
          )}
        </div>
        <div className="meter" role="img" aria-label={`Probability ${Math.round(p.probability * 100)}%`}>
          <i style={{ width: `${Math.min(100, Math.max(0, p.probability * 100))}%` }} />
        </div>
        <OddsCheck fairOdds={p.fairOdds} probability={p.probability} />
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button type="button" className="btn" style={{ flex: 1, minWidth: 0 }} onClick={() => add(p)}>Add to slip</button>
          {savable(p) && <button type="button" className="btn secondary" style={{ flex: 1, minWidth: 0 }} onClick={() => save(p)}>Save pick</button>}
          {sp && (
            <button type="button" className={watching ? 'btn ghost block' : 'btn secondary block'} onClick={() => toggleMonitorLive(p)}>
              {watching ? 'Monitoring (tap to remove)' : 'Add and monitor'}
            </button>
          )}
        </div>
      </div>
    );
  };

  const shown = !!res && res.top.length > 0;
  const here = feed && feed.comp === league ? feed : null;

  return (
    <main>
      <PageHeader eyebrow="Live" title="Live picks" subtitle="Reprices the bets for the rest of the match." />
      <div className="stack">
        <form className="stack" onSubmit={(e: FormEvent) => { e.preventDefault(); run(); }}>
          <div className="card stack">
            <Field label="League">
              <LeaguePicker className="input" value={league} onChange={chooseLeague} placeholder="Choose league" placeholderDisabled />
            </Field>
            <button type="button" className="btn secondary block" disabled={!league || feedBusy} onClick={loadFeed}>{feedBusy ? 'Loading…' : 'Fill from live feed'}</button>
            {here?.failed && <Notice tone="warn">Could not reach the live feed. Type the details instead.</Notice>}
            {here && !here.failed && here.list.length > 0 && (
              <div>
                {here.list.map((m, i) => (
                  <button key={`${m.home}|${m.away}|${i}`} type="button" className="card flat" style={ROW} onClick={() => pickMatch(m)}>
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere', fontWeight: 600 }}>{m.home} vs {m.away}</span>
                    <span className="num muted">{`${m.minute ?? '?'}' · ${m.homeGoals}-${m.awayGoals}`}</span>
                  </button>
                ))}
              </div>
            )}
            {here && !here.failed && here.list.length === 0 && here.msg && <div className="muted">{here.msg}</div>}
            {redNote && <Notice tone="info">Red cards are not in the feed for this match. Check them yourself.</Notice>}
            <Field label="Match"><input className="input" type="text" placeholder="Arsenal vs Chelsea" value={match} onChange={(e) => editMatch(e.target.value)} /></Field>
          </div>

          <Section title="Match state" hint="minute, score, red cards">
            <div className="stack" onKeyDown={noEnter}>
              <Stepper label="Minute" min={1} max={120} value={f.minute} onChange={upd('minute')} />
              <div style={GRID2}>
                <Stepper label="Home goals" min={0} max={20} value={f.hg} onChange={upd('hg')} />
                <Stepper label="Away goals" min={0} max={20} value={f.ag} onChange={upd('ag')} />
              </div>
              <div style={GRID2}>
                <Stepper label="Home reds" min={0} max={4} value={f.hr} onChange={upd('hr')} />
                <Stepper label="Away reds" min={0} max={4} value={f.ar} onChange={upd('ar')} />
              </div>
            </div>
            {picked && (
              <div className="stack">
                <LiveStats home={picked.home} away={picked.away} stats={picked.stats} minute={f.minute} fetchedAt={picked.at} />
                <div className="row">
                  <button type="button" className="btn secondary sm" onClick={refreshFeed} disabled={syncBusy}>{syncBusy ? 'Loading…' : 'Refresh from feed'}</button>
                </div>
                {syncMsg && <Notice tone="warn">{syncMsg}</Notice>}
              </div>
            )}
            <div className="stack" style={{ paddingTop: 4 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button type="button" className="btn secondary sm" onClick={checkLiveCommentary} disabled={!league || !splitMatch(match) || liveCtxBusy}>
                  {liveCtxBusy ? 'Checking commentary…' : liveCtx ? 'Refresh live commentary' : 'Check live commentary'}
                </button>
                <span className="label">Optional · stoppage time, injuries, subs (never odds)</span>
              </div>
              {liveCtxErr && <Notice tone="warn">{liveCtxErr}</Notice>}
              {liveCtx && (
                <div className="card flat stack" style={{ padding: 12, gap: 8 }}>
                  <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span className="label">Checked at {new Date(liveCtx.checkedAt).toTimeString().slice(0, 8)}</span>
                    <span className="chip">{liveCtx.model}</span>
                  </div>
                  {liveCtx.addedTime && (
                    <div className="row">
                      <span className="badge accent">Reported added time: {liveCtx.addedTime}</span>
                    </div>
                  )}
                  {liveCtx.notes.length > 0 ? (
                    <ul style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4 }}>
                      {liveCtx.notes.map((n, i) => (
                        <li key={i} className="muted" style={{ fontSize: 13 }}>{n}</li>
                      ))}
                    </ul>
                  ) : (
                    <div className="muted" style={{ fontSize: 13 }}>No verified live commentary notes found right now.</div>
                  )}
                  {liveCtx.sources.length > 0 && (
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <span className="label">Sources:</span>
                      {liveCtx.sources.map((s) => (
                        <a key={s.url} href={s.url} target="_blank" rel="noopener noreferrer" className="label" style={{ textDecoration: 'underline', color: 'var(--accent)' }}>
                          {s.title || urlHost(s.url)}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </Section>

          <div className="card stack">
            <Field label="My bet (optional)" hint="Type it like: over 2.5 goals">
              <input className="input" type="text" placeholder="over 2.5 goals" value={mine} onChange={(e) => setMine(e.target.value)} />
            </Field>
            <div onKeyDown={noEnter}><Stepper label="Ignore picks above (%)" min={50} max={100} value={maxPct} onChange={setMaxPct} /></div>
            <Field label="Hide picks paying below" hint="Fair odds under this are hidden because they pay almost nothing. 1.10 is a good start.">
              <input className="input" type="number" inputMode="decimal" step="0.01" min="1.01" max="3" value={minFair} onChange={(e) => changeMinFair(e.target.value)} />
            </Field>
            <button className="btn block" type="submit" disabled={loading}>{loading ? 'Pricing…' : 'Find live picks'}</button>
            {loading && <Skeleton lines={3} />}
          </div>
        </form>

        {err && <Notice tone="bad">{err}</Notice>}
        {res && (
          <div className="stack">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div className="row">
                <span className="label">Updated at {at}</span>
                {res.modelVersion && <span className="chip">{res.modelVersion}</span>}
              </div>
              <button type="button" className="btn secondary sm" onClick={run} disabled={loading}>Refresh</button>
            </div>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {res.dataQuality === 'full' && <span className="badge ok">Full live stats</span>}
              {res.dataQuality === 'partial' && <span className="badge">Partial live stats</span>}
              {res.dataQuality === 'none' && <span className="badge warn">No live shot stats</span>}
              {res.tempo && (
                <span className={res.tempo.multiplier >= 1.12 ? 'badge accent' : 'badge'}>
                  Tempo {res.tempo.multiplier >= 1.12 ? 'High' : res.tempo.multiplier <= 0.88 ? 'Low' : 'Normal'} ×{res.tempo.multiplier.toFixed(2)} ({res.tempo.sotTotal} SoT / {res.tempo.shotsTotal} shots)
                </span>
              )}
              {typeof res.estAddedMin === 'number' && <span className="badge">+~{res.estAddedMin}&apos; est. added</span>}
            </div>
            <div className="muted">{res.pressure ? `Pressure: ${used.home || 'Home'} ${Math.round(50 + 50 * res.pressure.tilt)}% (weight ${res.pressure.weight.toFixed(2)})` : 'Match stats not used.'}</div>
            {shown && <div className="label">{res.basis}</div>}
            {res.mine && card(res.mine, true)}
            {shown
              ? <Section title="Top live picks">{res.top.slice(0, 3).map((p) => card(p, false))}</Section>
              : <EmptyState title="No live pick reaches 55%" body={res.note} />}
            {shown && <div className="muted">{res.note}</div>}
            <div className="label">Live picks change quickly. Update from feed and compare against your sportsbook&apos;s real live odd before betting.</div>
          </div>
        )}
        <Notice tone="info">Live v3 uses pre-match stats + live shots/SoT tempo, pressure, fouls pace, and estimated stoppage time. Compare our fair odds against your sportsbook (live margin is usually 7–10%).</Notice>
      </div>
    </main>
  );
}

export default function LivePage() {
  return (
    <Suspense fallback={<main><PageHeader eyebrow="Live" title="Live picks" subtitle="Reprices the bets for the rest of the match." /></main>}>
      <LivePageInner />
    </Suspense>
  );
}
