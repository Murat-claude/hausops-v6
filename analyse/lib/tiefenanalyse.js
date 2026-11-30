// Tiefenanalyse nach dem Skill "immobilien-tiefenanalyse" (Underwriting wie AI Real Estate Analyst + real-estate-investing,
// auf deutsches Recht umgestellt): Cashflow nach Steuer, Höchstpreis aus zwei Bedingungen, Score aus fünf Bereichen,
// K.-o.-Kriterien und Stresstests. Vereinfachte Steuerrechnung – ersetzt keinen Steuerberater.
import { rechneSzenario, num } from "../rechner.js";

export const STEUER_ANNAHMEN = { steuersatz: 35 }; // % persönlicher Grenzsteuersatz (Annahme laut Skill, wenn unbekannt)

// Lineare AfA nach § 7 Abs. 4 EStG: vor 1925 fertig 2,5 %, 1925–2022 2 %, ab 2023 3 %
export function afaSatz(baujahr) {
  if (baujahr && baujahr < 1925) return 2.5;
  if (baujahr && baujahr >= 2023) return 3;
  return 2;
}

// Anteil Gebäude an den Anschaffungskosten: über den Bodenwert (Bodenrichtwert × Grundstück), sonst Erfahrungswerte
export function gebaeudeAnteil(e, bodenrichtwert, kp) {
  const gfl = num(e.grundstueck_m2);
  if (/wohnung/i.test(e.objektart || "")) return 0.8; // Eigentumswohnung: Bodenanteil meist 15–25 %
  if (gfl && bodenrichtwert && kp) return Math.min(0.9, Math.max(0.4, 1 - (gfl * bodenrichtwert) / kp));
  return 0.75;
}

/**
 * Cashflow nach Steuer für ein Szenario.
 * r: Ergebnis von rechneSzenario; s: Szenario; o: { kp, nkProzent, baujahr, anteil, steuersatz, zins }
 */
export function nachSteuer(r, s, o) {
  const anschaffung = o.kp * (1 + o.nkProzent / 100);
  // Sanierung kurz nach Kauf meist "anschaffungsnah" (über 15 % des Gebäudewerts) → wird mit abgeschrieben
  const afaBasis = anschaffung * o.anteil + num(s.sanierung);
  const afa = afaBasis * afaSatz(o.baujahr) / 100;
  const zinsen = r.zinsMonat * 12;
  const ergebnis = r.jahresKaltmiete * (1 - num(s.leerstand_prozent) / 100) - r.bewirtschaftung - zinsen - afa;
  const steuer = ergebnis * o.steuersatz / 100; // negativ = Erstattung (Verrechnung mit anderem Einkommen)
  return { afa, zinsen, ergebnis, steuer, cfNachSteuer: r.cashflowMonat - steuer / 12 };
}

// Kaufpreis per Halbierung, bei dem eine Bedingung gerade noch erfüllt ist
export function grenzpreis(fn, obergrenze) {
  let lo = 0, hi = Math.max(obergrenze, 1000);
  if (!fn(lo)) return 0;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (fn(mid)) lo = mid; else hi = mid; }
  return lo;
}

// Score 0–100 je Bereich, gewichtet wie im Skill: A Wert 25 %, B Miete & Cashflow 20 %, C Lage 20 %, D Strategien 20 %, E Markt & Zins 15 %
const klemme = (v) => Math.max(0, Math.min(100, Math.round(v)));
const GROSSSTADT = /Dortmund|Bochum|Münster/;
const MITTELSTADT = /Hamm|Hagen|Lünen|Kamen|Lippstadt|Soest/;

export function scoreBerechnen({ abweichungWert, wertUnsicher, cfNachSteuer, dscr, ortName, besteEignung, faktor, zins, mieteBelegt, ferien }) {
  let A = abweichungWert == null ? 50 : klemme(55 - abweichungWert * 1.2); // 0 % = 55 Punkte, 30 % unter Wert = 91
  // Ohne eigene Gutachterdaten für den Ort (Vergleich mit Hamm als Ersatz) nur "geringe Sicherheit": höchstens 60 Punkte
  if (wertUnsicher) A = Math.min(A, 60);
  let B = cfNachSteuer == null ? 40 : cfNachSteuer >= 200 ? 95 : cfNachSteuer >= 0 ? 65 + cfNachSteuer * 0.15 : klemme(65 + cfNachSteuer * 0.15);
  if (dscr) B += dscr >= 1.2 ? 5 : dscr < 1 ? -10 : 0;
  if (mieteBelegt) B += 5;
  B = klemme(B);
  const C = ferien ? 65 : GROSSSTADT.test(ortName || "") ? 70 : MITTELSTADT.test(ortName || "") ? 60 : /Kreis/.test(ortName || "") ? 55 : 50;
  const D = { gut: 85, bedingt: 60, nein: 25 }[besteEignung] ?? 40;
  let E = faktor == null ? 50 : faktor <= 12 ? 85 : faktor <= 15 ? 70 : faktor <= 18 ? 55 : faktor <= 22 ? 40 : 20;
  if (zins > 4) E -= 5;
  E = klemme(E);
  const gesamt = Math.round(A * 0.25 + B * 0.2 + C * 0.2 + D * 0.2 + E * 0.15);
  return { A, B, C, D, E, gesamt, note: note(gesamt), unsicher: Boolean(wertUnsicher) };
}

export function note(score) {
  if (score >= 85) return { note: "A+", text: "Klar kaufen" };
  if (score >= 70) return { note: "A", text: "Kaufen – Risiken beherrschbar" };
  if (score >= 55) return { note: "B", text: "Nur mit Nachverhandlung oder weiterer Prüfung" };
  if (score >= 40) return { note: "C", text: "Vorsicht – erhebliche Schwächen" };
  if (score >= 25) return { note: "D", text: "Nicht kaufen zu diesem Preis" };
  return { note: "F", text: "Finger weg" };
}

// Stresstests aus dem Skill (Phase 5): jeweils Cashflow vor Steuer und Kapitaldienstdeckung
export function stresstests(basis, s, fin, heizung = 25000) {
  const lauf = (name, sz, f) => {
    const r = rechneSzenario(basis, sz, f);
    return { name, cf: Math.round(r.cashflowMonat), dscr: r.rateMonat ? Math.round(r.reinertrag / (r.rateMonat * 12) * 100) / 100 : null };
  };
  const tests = [
    lauf("Zins +2 %-Punkte (Anschlussfinanzierung)", s, { ...fin, zins_aufschlag: 2 }),
    lauf("Mietausfall 10 % (z. B. eine Einheit 6 Monate leer)", { ...s, leerstand_prozent: num(s.leerstand_prozent) + 10 }, fin),
    lauf("Sanierung 30 % teurer", { ...s, sanierung: num(s.sanierung) * 1.3 }, fin),
    lauf(`Großreparatur ${heizung.toLocaleString("de-DE")} € (z. B. Heizung) mitfinanziert`, { ...s, sanierung: num(s.sanierung) + heizung }, fin),
    lauf("Alles zusammen (schlechtester realistischer Fall)", { ...s, leerstand_prozent: num(s.leerstand_prozent) + 10, sanierung: num(s.sanierung) * 1.3 + heizung }, { ...fin, zins_aufschlag: 2 }),
  ];
  return tests;
}
