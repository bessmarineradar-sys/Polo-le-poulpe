"use client";

import { useEffect, useMemo, useState } from "react";
import styles from "./page.module.css";

type Ctx = {
  odds?: number[]; elo?: number[]; abs?: number[]; form?: string[];
  xg?: number[]; goals?: number[]; rest?: number[]; h2h?: number[];
  neutral: boolean; rain: boolean; derby: boolean;
};
type LiveFound = Record<string, { played: number; pts: number; gf: number; ga: number }>;
type Prediction = {
  labels: string[]; probabilities: number[]; weights: string;
  market: { p: number[]; margin: number } | null;
  model: number[]; scores: [number, string][]; btts: number; over: number;
  lh: number; la: number; confidence: number; signals: string[];
  liveStatus: string; missing: string; gap: number | null;
};

type Choix = { choix: string; phrase: string; source: "ia" | "hasard"; donnees?: boolean };
const CLE = "polo-historique";
const CODES: Record<string, string> = { "uefa.champions": "CL", "eng.1": "PL",
  "esp.1": "PD", "fra.1": "FL1", "ita.1": "SA", "ger.1": "BL1" };

const pct = (x: number) => `${(x * 100).toFixed(1).replace(".", ",")} %`;
const norm = (s: string) => s.toLowerCase().normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ")
  .replace(/\s+/g, " ").trim();

function parseContext(t: string): Ctx {
  const out: Ctx = { neutral: /terrain neutre|neutre/i.test(t),
    rain: /pluie|vent fort/i.test(t), derby: /derby/i.test(t) };
  let m = t.match(/cotes?\s*[: ]?\s*(\d+[.,]\d+)\s*\/\s*(\d+[.,]\d+)\s*\/\s*(\d+[.,]\d+)/i);
  if (m) { const o = m.slice(1).map((x) => parseFloat(x.replace(",", ".")));
    if (o.every((x) => x > 1.01 && x < 100)) out.odds = o; }
  m = t.match(/elo\s*[: ]?\s*(\d{3,4})\s*[-–]\s*(\d{3,4})/i);
  if (m) out.elo = [+m[1], +m[2]];
  m = t.match(/absences?\s*[: ]?\s*(\d+)\s*[-–]\s*(\d+)/i);
  if (m) out.abs = [+m[1], +m[2]];
  m = t.match(/forme\s*[: ]?\s*([VDNvdnp]{3,5})\s*[-–]\s*([VDNvdnp]{3,5})/i);
  if (m) out.form = [m[1].toUpperCase(), m[2].toUpperCase()];
  m = t.match(/xg\s*[: ]?\s*(\d+[.,]\d+)\s*[-–]\s*(\d+[.,]\d+)/i);
  if (m) out.xg = m.slice(1).map((x) => parseFloat(x.replace(",", ".")));
  m = t.match(/buts\s*[: ]?\s*(\d+)\s*[-–]\s*(\d+)\s*\/\s*(\d+)\s*[-–]\s*(\d+)/i);
  if (m) out.goals = m.slice(1).map(Number);
  m = t.match(/repos\s*[: ]?\s*(\d+)\s*[-–]\s*(\d+)/i);
  if (m) out.rest = [+m[1], +m[2]];
  m = t.match(/h2h\s*[: ]?\s*(\d+)\s*[-–]\s*(\d+)\s*[-–]\s*(\d+)/i);
  if (m) out.h2h = m.slice(1).map(Number);
  return out;
}

function demargin(o: number[]) {
  const inv = o.map((x) => 1 / x), s = inv.reduce((a, b) => a + b, 0);
  return { p: inv.map((x) => x / s), margin: s - 1 };
}
function poisson(l: number, k: number) {
  let f = 1; for (let i = 2; i <= k; i++) f *= i;
  return Math.exp(-l) * Math.pow(l, k) / f;
}
function dixonColes(lh: number, la: number) {
  const p = [0, 0, 0], scores: [number, string][] = [];
  let btts = 0, over = 0; const rho = -0.08;
  for (let h = 0; h <= 8; h++) for (let a = 0; a <= 8; a++) {
    let tau = 1;
    if (h === 0 && a === 0) tau = 1 - lh * la * rho;
    else if (h === 0 && a === 1) tau = 1 + lh * rho;
    else if (h === 1 && a === 0) tau = 1 + la * rho;
    else if (h === 1 && a === 1) tau = 1 - rho;
    const pr = poisson(lh, h) * poisson(la, a) * tau;
    p[h > a ? 0 : h === a ? 1 : 2] += pr;
    if (h > 0 && a > 0) btts += pr;
    if (h + a > 2) over += pr;
    scores.push([pr, `${h}-${a}`]);
  }
  const s = p.reduce((x, y) => x + y, 0);
  scores.sort((a, b) => b[0] - a[0]);
  return { p: p.map((x) => x / s), scores: scores.slice(0, 3),
    btts: btts / s, over: over / s };
}

async function liveForm(league: string, teams: string[]):
  Promise<{ status: string; found?: LiveFound }> {
  if (!league) return { status: "Aucune compétition choisie : pas de recherche live." };
  try {
    const end = new Date(), start = new Date(Date.now() - 60 * 864e5);
    const fmt = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const response = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/soccer/${league}/scoreboard?dates=${fmt(start)}-${fmt(end)}&limit=300`,
      { signal: controller.signal });
    clearTimeout(timer);
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json();
    const found: LiveFound = {};
    for (const team of teams) {
      const nt = norm(team); let played = 0, pts = 0, gf = 0, ga = 0;
      const names: string[] = [];
      for (const ev of data.events || []) {
        for (const c of ev.competitions?.[0]?.competitors || []) {
          const n = norm(c.team?.displayName || c.team?.name || "");
          if (n && names.indexOf(n) < 0) names.push(n);
        }
      }
      const partial = names.filter((n) => ` ${n} `.includes(` ${nt} `));
      const target = names.indexOf(nt) >= 0 ? nt : partial.length === 1 ? partial[0] : "";
      for (const ev of data.events || []) {
        const comp = (ev.competitions || [])[0];
        if (!comp?.status?.type?.completed) continue;
        const cs = comp.competitors || [];
        const me = cs.find((c: any) => {
          const n = norm(c.team?.displayName || c.team?.name || "");
          return target !== "" && n === target;
        });
        if (!me) continue;
        const opp = cs.find((c: any) => c !== me);
        if (!opp) continue;
        played++; gf += +me.score || 0; ga += +opp.score || 0;
        pts += +me.score > +opp.score ? 3 : +me.score === +opp.score ? 1 : 0;
      }
      if (played) found[team] = { played, pts, gf, ga };
    }
    const n = Object.keys(found).length;
    return { found, status: n
      ? `ESPN consulté le ${new Date().toLocaleString("fr-FR")} : forme trouvée pour ${n}/2 équipe(s).`
      : "ESPN consulté, équipes non trouvées dans les matchs terminés renvoyés : aucune forme inventée." };
  } catch (e) {
    return { status: `ESPN injoignable depuis cette page (${e instanceof Error ? e.message : "erreur"}) : repli honnête, rien inventé.` };
  }
}

export default function Home() {
  const [options, setOptions] = useState("");
  const [context, setContext] = useState("");
  const [league, setLeague] = useState("");
  const [draw, setDraw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [avis, setAvis] = useState<Choix | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [historique, setHistorique] = useState<Choix[]>([]);
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(CLE) || "[]");
      if (Array.isArray(saved)) setHistorique(saved);
    } catch {}
  }, []);
  const sauver = (liste: Choix[]) => {
    setHistorique(liste);
    try { localStorage.setItem(CLE, JSON.stringify(liste)); } catch {}
  };
  async function demander() {
    try {
      const res = await fetch("/api/choix", { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ options: teams, contexte: context, nul: draw,
          competition: CODES[league] || "" }) });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Polo n'a pas compris."); return; }
      setAvis(data);
      sauver([data, ...historique].slice(0, 5));
    } catch { setError("Impossible de contacter Polo 🐙"); }
  }
  const [prediction, setPrediction] = useState<Prediction | null>(null);
  const [journal, setJournal] = useState<{ o: number; p: number[] }[]>([]);
  const [recorded, setRecorded] = useState(false);
  const bubbles = useMemo(() => Array.from({ length: 26 }, (_, i) => ({
    size: 5 + ((i * 37) % 20), left: (i * 41) % 100,
    duration: 9 + ((i * 29) % 13), delay: -((i * 17) % 18),
  })), []);
  const teams = options.split(",").map((s) => s.trim()).filter(Boolean);

  async function choose() {
    if (busy || !teams.length) return;
    setBusy(true); setAvis(null); setError(null); setPrediction(null); setRecorded(false);
    const reponse = demander();
    if (teams.length !== 2) { await reponse; setBusy(false); return; }
    const ctx = parseContext(context);
    const live = await liveForm(league, teams);
    let lh = 1.45, la = 1.15;
    const signals = ["Base domicile/extérieur prudente"];
    let confidence = ctx.odds ? 45 : 20;
    if (ctx.elo) { const d = (ctx.elo[0] - ctx.elo[1]) / 400;
      lh *= Math.pow(10, d / 2); la *= Math.pow(10, -d / 2);
      signals.push(`Elo ${ctx.elo.join("-")}`); confidence += 12; }
    if (ctx.abs) { lh *= Math.max(.65, 1 - .07 * ctx.abs[0]);
      la *= Math.max(.65, 1 - .07 * ctx.abs[1]);
      signals.push(`Absences ${ctx.abs.join("-")} (impact borné)`); confidence += 8; }
    if (ctx.form) {
      const pts = (f: string) => Array.from(f).reduce((a, c, i) =>
        a + ((c === "V" ? 3 : c === "N" ? 1 : 0) * (1 + i * .12)), 0);
      const d = (pts(ctx.form[0]) - pts(ctx.form[1])) / 15;
      lh *= Math.exp(.16 * d); la *= Math.exp(-.16 * d);
      signals.push(`Forme récente pondérée ${ctx.form.join("-")}`); confidence += 12;
    }
    if (ctx.xg) { lh = (lh + ctx.xg[0]) / 2; la = (la + ctx.xg[1]) / 2;
      signals.push(`xG ${ctx.xg.join("-")}`); confidence += 15; }
    if (ctx.goals) { const g = ctx.goals;
      lh = (lh + ((g[0] / 5 + g[3] / 5) / 2)) / 2;
      la = (la + ((g[2] / 5 + g[1] / 5) / 2)) / 2;
      signals.push("Attaque/défense 5 matchs"); confidence += 12; }
    if (ctx.rest) { const d = Math.max(-4, Math.min(4, ctx.rest[0] - ctx.rest[1]));
      lh *= 1 + .012 * d; la *= 1 - .012 * d;
      signals.push(`Repos ${ctx.rest.join("-")} jours`); confidence += 6; }
    if (ctx.h2h) { const tot = Math.max(1, ctx.h2h.reduce((a, b) => a + b, 0));
      const d = (ctx.h2h[0] - ctx.h2h[2]) / tot;
      lh *= 1 + .05 * d; la *= 1 - .05 * d;
      signals.push("Historique faible poids"); confidence += 4; }
    if (ctx.neutral) { lh /= 1.12; la *= 1.08;
      signals.push("Terrain neutre : avantage domicile retiré"); }
    if (ctx.rain) { lh *= .94; la *= .94;
      signals.push("Météo défavorable : buts réduits prudemment"); }
    if (ctx.derby) { lh *= .97; la *= .97; signals.push("Derby : prudence"); }
    lh = Math.min(3.4, Math.max(.25, lh)); la = Math.min(3.2, Math.max(.2, la));
    if (live.found?.[teams[0]] && live.found?.[teams[1]]) {
      const f = live.found;
      lh = Math.min(3.2, Math.max(.35, (lh + f[teams[0]].gf / f[teams[0]].played) / 2));
      la = Math.min(3.2, Math.max(.3, (la + f[teams[1]].gf / f[teams[1]].played) / 2));
      signals.push("Forme live ESPN 60 jours intégrée prudemment"); confidence += 15;
    }
    const dc = dixonColes(lh, la);
    let probabilities = dc.p, market = null;
    let weights = "100 % Polo Dixon-Coles/Elo (aucune cote fournie)";
    if (ctx.odds) { market = demargin(ctx.odds);
      const mw = confidence >= 75 ? .55 : confidence >= 55 ? .62 : .70;
      probabilities = dc.p.map((x, i) => (1 - mw) * x + mw * market!.p[i]);
      weights = `${Math.round(mw * 100)} % marché sans marge + ${Math.round((1 - mw) * 100)} % Polo (adaptatif selon données)`;
    }
    if (!draw) { const s = probabilities[0] + probabilities[2];
      probabilities = [probabilities[0] / s, 0, probabilities[2] / s]; }
    setPrediction({
      labels: [teams[0], "Match nul", teams[1]], probabilities, weights,
      market, model: dc.p, scores: dc.scores, btts: dc.btts, over: dc.over,
      lh, la, confidence: Math.min(95, confidence), signals,
      liveStatus: live.status,
      missing: [!ctx.odds && "cotes", !ctx.elo && "Elo", !ctx.form && "forme",
        !ctx.xg && "xG", !ctx.abs && "absences"].filter(Boolean).join(", ") ||
        "rien, données riches",
      gap: market ? Math.max(...dc.p.map((x, i) => Math.abs(x - market!.p[i]))) : null,
    });
    await reponse;
    setBusy(false);
  }

  const journalStats = journal.length ? (() => {
    const n = journal.length;
    const brier = journal.reduce((a, j) => a + j.p.reduce(
      (x, pi, i) => x + (pi - (i === j.o ? 1 : 0)) ** 2, 0), 0) / n;
    const logloss = journal.reduce((a, j) =>
      a - Math.log(Math.max(1e-9, j.p[j.o])), 0) / n;
    const hits = journal.filter((j) =>
      j.p.indexOf(Math.max(...j.p)) === j.o).length;
    return { n, brier, logloss, hits };
  })() : null;
  const best = prediction
    ? prediction.probabilities.indexOf(Math.max(...prediction.probabilities)) : 0;

  return (
    <div className={styles.page}>
      <div className={styles.ocean} aria-hidden="true">
        {bubbles.map((b, i) => <span key={i} className={styles.bubble} style={{
          width: b.size, height: b.size, left: `${b.left}%`,
          animationDuration: `${b.duration}s`, animationDelay: `${b.delay}s`,
        }} />)}
        <div className={styles.poloSwim}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className={styles.poloBody} src="/polo-exact.png" alt="" />
        </div>
      </div>
      <main className={styles.main}>
        <h1>Polo le Poulpe</h1>
        <p className={styles.slogan}>L&apos;oracle marin qui ne se trompe jamais</p>
        <section className={styles.card} aria-label="Interface de Polo">
          <label htmlFor="options">Tes options (séparées par des virgules)</label>
          <input id="options" type="text" value={options}
            onChange={(e) => setOptions(e.target.value)}
            placeholder="Ex: Pizza, Sushi, Burger..." autoComplete="off" onKeyDown={(e) => e.key === "Enter" && choose()} />
          <label htmlFor="context">Contexte (facultatif)</label>
          <input id="context" type="text" value={context}
            onChange={(e) => setContext(e.target.value)}
            placeholder="Ex: Il pleut et j'ai très faim" autoComplete="off" onKeyDown={(e) => e.key === "Enter" && choose()} />
          <label htmlFor="league">Compétition (facultatif, pour des données réelles)</label>
          <select id="league" value={league} onChange={(e) => setLeague(e.target.value)}>
            <option value="">Aucune</option>
            <option value="uefa.champions">Ligue des champions</option>
            <option value="eng.1">Premier League</option>
            <option value="esp.1">Liga</option>
            <option value="fra.1">Ligue 1</option>
            <option value="ita.1">Serie A</option>
            <option value="ger.1">Bundesliga</option>
          </select>
          <label className={styles.check}>
            <input type="checkbox" checked={draw}
              onChange={(e) => setDraw(e.target.checked)} />
            Autoriser le match nul 🤝
          </label>
          <button className={styles.go} disabled={!teams.length || busy} onClick={choose}>
            🐙 Polo, ton choix !
          </button>
          <div aria-live="polite">
            {busy && <div className={styles.panel}>🐙 Polo consulte ses sources…</div>}
            {error && <div className={styles.panel}>{error}</div>}
            {avis && <div className={styles.panel}>
              <p className={styles.warn}>La réponse de l&apos;océan : {avis.choix}</p>
              <p>{avis.phrase}</p>
              <p className={styles.small}>{avis.source === "ia" ? "✨ avis de l'IA" : "🎲 choix au hasard"}{avis.donnees ? " · 📊 avec le classement" : ""}</p>
            </div>}
            {prediction && <div className={styles.panel}>
              <p className={styles.warn}>Polo penche : {prediction.labels[best]} — {pct(prediction.probabilities[best])}</p>
              {prediction.labels.map((label, i) => <div key={label + i}>
                <div>{label} <b>{pct(prediction.probabilities[i])}</b></div>
                <div className={styles.bar}><i style={{ width: `${prediction.probabilities[i] * 100}%` }} /></div>
              </div>)}
              <p className={styles.small}><b>Pondération :</b> {prediction.weights}.</p>
              {prediction.market
                ? <p className={styles.small}><b>Cotes nettoyées :</b> {prediction.market.p.map(pct).join(" / ")} · marge retirée {pct(prediction.market.margin)}.</p>
                : <p className={styles.small}>Ajoute <b>cotes 2.10/3.30/3.60</b> dans Contexte pour le signal le plus fort.</p>}
              <p className={styles.small}><b>Modèle pur :</b> {prediction.model.map(pct).join(" / ")} · scores {prediction.scores.map((s) => `${s[1]} (${pct(s[0])})`).join(", ")}.</p>
              <p className={styles.small}><b>Buts attendus :</b> {prediction.lh.toFixed(2).replace(".", ",")} - {prediction.la.toFixed(2).replace(".", ",")} · les deux marquent {pct(prediction.btts)} · plus de 2,5 buts {pct(prediction.over)}.</p>
              <p className={styles.small}><b>Confiance données :</b> {prediction.confidence} % — {prediction.confidence >= 70 ? "bonne" : prediction.confidence >= 45 ? "moyenne" : "faible, ajoute cotes/forme/xG"}.</p>
              <p className={styles.small}><b>Signaux :</b> {prediction.signals.join(" · ")}.</p>
              <p className={styles.small}><b>Live :</b> {prediction.liveStatus}</p>
              {prediction.gap !== null && <p className={styles.small}><b>Écart Polo/marché :</b> {Math.round(prediction.gap * 100)} points max{prediction.gap > .10 ? " — désaccord fort, prudence" : " — accord raisonnable"}.</p>}
              <p className={styles.small}><b>Manquant pour renforcer :</b> {prediction.missing}.</p>
              <div className={styles.outcome} aria-label="Résultat réel">
                <span className={styles.small}><b>Résultat réel :</b></span>
                {prediction.labels.map((label, i) =>
                  <button key={label + i} type="button" disabled={recorded}
                    onClick={() => { setJournal((j) => [...j,
                      { o: i, p: prediction.probabilities }]); setRecorded(true); }}>
                    {label}
                  </button>)}
              </div>
              {journalStats && <p className={styles.small}><b>Journal session :</b> {journalStats.hits}/{journalStats.n} favori correct · Brier {journalStats.brier.toFixed(3).replace(".", ",")} · log loss {journalStats.logloss.toFixed(3).replace(".", ",")} (plus bas = meilleur). Session seulement, rien envoyé.</p>}
            </div>}
          </div>
        </section>
        {historique.length > 0 && <div className={styles.panel}>
          <b>Derniers choix</b> <button type="button" onClick={() => sauver([])}>Effacer</button>
          {historique.map((h, i) => <p key={i} className={styles.small}><b>{h.choix}</b> {h.phrase}</p>)}
        </div>}
        <details className={styles.details}>
          <summary>🧠 Comment Polo calcule</summary>
          <p className={styles.small}>Polo peut se tromper : probabilités, pas promesses. Pour un match, écris deux équipes, coche le nul si voulu, et mets dans Contexte par exemple <b>cotes 2.10/3.30/3.60 · elo 1780-1710 · absences: 2-0</b>.</p>
          <p className={styles.small}>Contexte accepté : <b>cotes</b>, <b>elo</b>, <b>absences</b>, <b>forme: VVDNP-VPNND</b>, <b>xg 1.8-1.2</b>, <b>buts 9-4/6-8</b>, <b>repos 6-3</b>, <b>h2h 2-1-1</b>, <b>terrain neutre</b>, <b>pluie</b>, <b>derby</b>. Aucune clé navigateur, aucun pari, aucune promesse.</p>
        </details>
        <span className={styles.badge}>POLO PEUT SE TROMPER</span>
      </main>
    </div>
  );
}
