'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiFetch } from '@/lib/apiFetch';
import { selectRelevantLessons } from '@/lib/lossLessons';
import { allCompetitions } from '@/lib/registry';
import { useApp } from '@/components/AppProvider';
import type { Analysis } from '@/lib/types';
import FixturePicker from '@/components/FixturePicker';
import LeaguePicker from '@/components/LeaguePicker';
import { Field, Notice, Stepper } from '@/components/ui';

const LEAGUE_KEY = 'fa_league_v1';

const QUICK_MARKETS = [
  'over 1.5 goals',
  'over 2.5 goals',
  'under 3.5 goals',
  'btts yes',
  'over 8.5 corners',
  'under 4.5 cards',
  '1X double chance',
];

function extractMatchPart(text: string): string | null {
  const m = text.match(/^(.+?\s+(?:vs\.?|v)\s+[^,\n]+?)(?:\s+(?:over|under|btts|both|corners?|cards?|goals?|1x|x2|12|draw|win|to win|handicap|first|second|1st|2nd|fh|sh|\d+\.\d+)|$)/i);
  if (!m) return null;
  const base = m[1].trim();
  return /\s+(?:vs\.?|v)\s+/i.test(base) ? base : null;
}

export default function AnalyzeForm(props: { onResult: (analysis: Analysis, threshold: number, raw: string, competitionId: string) => void; resetKey?: number }) {
  const { lessons } = useApp();
  const [competitionId, setCompetitionId] = useState('');
  const [raw, setRaw] = useState('');
  const [percent, setPercent] = useState(80);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const lastKey = useRef(props.resetKey);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try {
      const v = window.localStorage.getItem(LEAGUE_KEY) ?? '';
      if (v && allCompetitions().some((c) => c.id === v)) setCompetitionId(v);
    } catch { /* storage unavailable */ }
  }, []);

  useEffect(() => {
    if (lastKey.current === props.resetKey) return;
    lastKey.current = props.resetKey;
    setRaw('');
    setError('');
  }, [props.resetKey]);

  function chooseLeague(id: string) {
    setCompetitionId(id);
    try { window.localStorage.setItem(LEAGUE_KEY, id); } catch { /* storage unavailable */ }
  }

  function pick(home: string, away: string) {
    const v = `${home} vs ${away} `;
    setRaw(v);
    setError('');
    inputRef.current?.focus();
    setTimeout(() => inputRef.current?.setSelectionRange(v.length, v.length), 0);
  }

  function applyMarket(mkt: string) {
    const matchPart = extractMatchPart(raw.trim());
    if (!matchPart) return;
    setRaw(`${matchPart} ${mkt}`);
    setError('');
    inputRef.current?.focus();
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const text = raw.trim();
    if (!text) { setError('Enter a match and bet first.'); return; }
    const pct = Math.min(99, Math.max(50, Math.round(percent) || 80));
    setLoading(true);
    setError('');
    try {
      const body: Record<string, unknown> = { raw: text, threshold: pct / 100 };
      if (competitionId) body.competitionId = competitionId;
      const matchPart = extractMatchPart(text);
      const teamPair = matchPart ? matchPart.split(/\s+(?:vs\.?|v)\s+/i) : [];
      const chosenLessons = selectRelevantLessons(
        lessons,
        {
          home: teamPair[0]?.trim(),
          away: teamPair[1]?.trim(),
          competitionId: competitionId || undefined,
        },
        6,
      );
      if (chosenLessons.length > 0) body.lessons = chosenLessons;
      const res = await apiFetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        setError((data && data.error) || `Request failed (${res.status})`);
      } else {
        props.onResult(data as Analysis, pct / 100, text, competitionId);
      }
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  const hasMatch = !!extractMatchPart(raw.trim());

  return (
    <form className="card stack" onSubmit={submit}>
      <Field label="League">
        <LeaguePicker className="input" value={competitionId} onChange={chooseLeague} placeholder="Auto-detect league" />
      </Field>
      <FixturePicker competitionId={competitionId} onPick={pick} />
      <Field label="Match and bet" hint="Pick a fixture above, then tap a market or type your bet">
        <input ref={inputRef} className="input" type="text" value={raw} onChange={(e) => setRaw(e.target.value)} placeholder="Arsenal vs Chelsea over 2.5 goals" />
      </Field>
      {hasMatch && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
          {QUICK_MARKETS.map((m) => (
            <button
              key={m}
              type="button"
              className="chip"
              style={{ cursor: 'pointer', border: '1px solid var(--border)' }}
              onClick={() => applyMarket(m)}
            >
              {m}
            </button>
          ))}
        </div>
      )}
      <div onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}>
        <Stepper label="Safe threshold (%)" min={50} max={99} value={percent} onChange={setPercent} />
      </div>
      <button className="btn block" type="submit" disabled={loading}>{loading ? 'Analyzing…' : 'Analyze'}</button>
      {error && <Notice tone="bad">{error}</Notice>}
    </form>
  );
}
