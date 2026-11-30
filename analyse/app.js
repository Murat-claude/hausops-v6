// Immo-Analyse Hamm – regelbasiert, ohne KI und ohne laufende Kosten.
import { rechneSzenario, maxKaufpreisCashflowNull, num } from "./rechner.js";
import { speicher, geraet, ZugangFalsch, extras, lese, schreibe } from "./speicher.js";
import { leseInserat } from "./lib/inserat-parse.js";
import { auswerten, STANDARD_ANNAHMEN } from "./lib/auswertung.js";
import { makleranfrage, ABSENDER_STANDARD } from "./lib/makler.js";
import { ORDNER, idAusUrl, restTage } from "./lib/archiv.mjs";
import { profilText } from "./lib/suchprofil.js";

const SZENARIEN = [["vorsichtig", "Vorsichtig"], ["realistisch", "Realistisch"], ["gut", "Gut"]];
const $ = (id) => document.getElementById(id);
const eur = (v) => (v == null || !Number.isFinite(v) ? "–" : v.toLocaleString("de-DE", { maximumFractionDigits: 0 }) + " €");
const pct = (v) => (v == null || !Number.isFinite(v) ? "–" : v.toLocaleString("de-DE", { maximumFractionDigits: 2 }) + " %");
const dez = (v, d = 1) => (v == null || !Number.isFinite(v) ? "–" : v.toLocaleString("de-DE", { maximumFractionDigits: d }));

let aktuell = null; // { id, datum, titel, link, bericht, daten, finanz, eingabe, autor, chat }

function hinweis(text, art = "info") { if (text && window.zeigeHinweis) window.zeigeHinweis(text, art); }
function fehler(text) {
  if (text) hinweis(text, "fehler");
  $("fehler").textContent = text || "";
  $("fehler").classList.toggle("versteckt", !text);
}

// ---------- Anmeldung ----------
function zeigeStatus() {
  const gemeinsam = speicher.modus === "gemeinsam";
  $("verbunden").textContent = gemeinsam ? `${geraet.name || "?"} · verbunden` : "nicht angemeldet";
  $("abmelden").classList.toggle("versteckt", !gemeinsam);
}

async function verbinden() {
  try {
    const d = await speicher.start();
    if (speicher.modus === "gemeinsam") {
      const n = await speicher.lokaleHochladen();
      zeigeVerlauf(n ? await speicher.liste() : d.objekte);
    } else {
      zeigeVerlauf(d.objekte);
    }
  } catch (e) {
    if (e instanceof ZugangFalsch) {
      geraet.zugang = "";
      $("login-fehler").textContent = "Zugangscode falsch – bitte prüfen.";
      return verbinden();
    }
    $("login-fehler").textContent = e.message;
  }
  zeigeStatus();
  ladeFunde();
  ladeMerkliste();
  ladeProfil();
  pushStatus();
  route();
  if (geteiltOffen && speicher.modus === "gemeinsam") { const t = geteiltOffen; geteiltOffen = null; formularLeeren(); $("text").value = t; location.hash = "#neu"; analysieren(); }
}

$("anmelden").onclick = async () => {
  const code = $("zugang").value.trim();
  const name = $("name").value.trim();
  if (!code || !name) { $("login-fehler").textContent = "Bitte Zugangscode und Namen eingeben."; return; }
  $("login-fehler").textContent = "";
  geraet.zugang = code;
  geraet.name = name;
  $("zugang").value = "";
  await verbinden();
  if (speicher.modus !== "gemeinsam") return;
  const ziel = offenerLink || "#funde";
  offenerLink = "";
  location.hash = ziel;
  hinweis(`Angemeldet als ${geraet.name}.`);
};
$("abmelden").onclick = () => { geraet.zugang = ""; verbinden(); };
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || speicher.modus !== "gemeinsam") return;
  try { zeigeVerlauf(await speicher.liste()); ladeFunde(); } catch { /* still */ }
});

// ---------- Eingabe: Link/Text auslesen, Formular, Annahmen ----------
const FELDER = ["titel", "objektart", "ort", "kaufpreis", "wohnflaeche_m2", "grundstueck_m2", "einheiten", "zimmer", "baujahr", "energieklasse", "ist_miete_monat", "hausgeld_monat", "makler_prozent", "sanierung", "eigenkapital"];
const ZAHLFELDER = new Set(["kaufpreis", "wohnflaeche_m2", "grundstueck_m2", "einheiten", "zimmer", "baujahr", "ist_miete_monat", "hausgeld_monat", "makler_prozent", "sanierung", "eigenkapital"]);
const MERKMALE = ["sanierungsbeduerftig", "renovierungsbeduerftig", "vermietet", "leer", "denkmal", "erbpacht", "zweites_grundstueck", "baurecht", "oelheizung"];
const ANNAHMEN_SPEICHER = "immo-annahmen";
let eingabeLink = "";
let zusatzAngaben = {};

function findeLinks(text) {
  return [...new Set((text.match(/https?:\/\/[^\s<>"')]+/g) || []).map((u) => u.replace(/[.,;]+$/, "")))];
}

function formularFuellen(f, nurLeere = false) {
  for (const k of FELDER) {
    let v = f[k];
    if (k === "ist_miete_monat" && v == null && f.ist_miete_jahr) v = Math.round(f.ist_miete_jahr / 12);
    if (v == null || v === "") continue;
    const el = $("e-" + k);
    if (nurLeere && el.value !== "") continue;
    el.value = v;
    el.classList.add("erkannt");
  }
  if (f.merkmale) for (const m of MERKMALE) if (f.merkmale[m]) $("m-" + m).checked = true;
  if (f.link) eingabeLink = f.link;
  // Zusatzangaben, die kein eigenes Feld haben, für die Auswertung merken
  const anbieter = f.anbieter || zusatzAngaben.anbieter ? { ...(f.anbieter || {}), ...(zusatzAngaben.anbieter || {}) } : undefined; // zuerst gelesene Quelle (Link) hat Vorrang
  zusatzAngaben = { ...zusatzAngaben, ...Object.fromEntries(["sanierungsjahr", "faktor_angabe", "einheiten_im_haus", "grundstueck_gemeinschaft", "ist_miete_jahr"].filter((k) => f[k] != null).map((k) => [k, f[k]])), ...(anbieter ? { anbieter } : {}) };
  kontrolleZeigen();
}

// Live-Kontrolle beim Ausfüllen: Preis/m², Monatsmiete und Faktor – macht Lesefehler sofort sichtbar
function kontrolleZeigen() {
  const kp = num($("e-kaufpreis").value), fl = num($("e-wohnflaeche_m2").value), miete = num($("e-ist_miete_monat").value);
  const teile = [], warn = [];
  if (kp && fl) {
    const pm2 = kp / fl;
    teile.push(`${Math.round(pm2).toLocaleString("de-DE")} €/m²`);
    if (pm2 < 400 || pm2 > 7000) warn.push("Preis/m² unplausibel");
  }
  if (miete) {
    teile.push(`Miete ${Math.round(miete).toLocaleString("de-DE")} €/Monat`);
    if (kp) {
      const f = kp / (miete * 12);
      teile.push(`Faktor ${f.toLocaleString("de-DE", { maximumFractionDigits: 1 })}`);
      // Nur echte Verwechslungen melden (Jahresmiete als Monatsmiete ergibt Faktor < 5, umgekehrt > 70)
      if (f < 5 || f > 70) warn.push("Faktor unplausibel – Monats- oder Jahresmiete?");
      else if (f > 35) teile.push("sehr teuer");
    }
  }
  $("kontrolle").textContent = teile.length ? "Kontrolle: " + teile.join(" · ") + (warn.length ? " – ⚠️ " + warn.join(", ") : "") : "";
  $("kontrolle").classList.toggle("warn", warn.length > 0);
}
["e-kaufpreis", "e-wohnflaeche_m2", "e-ist_miete_monat"].forEach((id) => $(id).addEventListener("input", kontrolleZeigen));

function formularLesen() {
  const e = { merkmale: {} };
  for (const k of FELDER) {
    const v = $("e-" + k).value.trim();
    if (v === "") continue;
    e[k] = ZAHLFELDER.has(k) ? num(v) : v;
  }
  for (const m of MERKMALE) e.merkmale[m] = $("m-" + m).checked;
  for (const k of ["sanierungsjahr", "faktor_angabe", "einheiten_im_haus", "grundstueck_gemeinschaft", "anbieter"]) if (zusatzAngaben[k] != null) e[k] = zusatzAngaben[k];
  return e;
}

function formularLeeren() {
  for (const k of FELDER) { $("e-" + k).value = ""; $("e-" + k).classList.remove("erkannt"); }
  for (const m of MERKMALE) $("m-" + m).checked = false;
  $("text").value = "";
  eingabeLink = "";
  zusatzAngaben = {};
  $("kontrolle").textContent = "";
}

function annahmenLesen() {
  const a = {};
  for (const k of Object.keys(STANDARD_ANNAHMEN)) { const v = $("a-" + k)?.value; if (v !== undefined && v !== "") a[k] = num(v); }
  return a;
}
function annahmenZeigen() {
  const gespeichert = lese(ANNAHMEN_SPEICHER, {});
  for (const [k, v] of Object.entries(STANDARD_ANNAHMEN)) { const el = $("a-" + k); if (el) el.value = gespeichert[k] ?? v; }
}
document.querySelectorAll("[id^='a-']").forEach((el) => el.addEventListener("change", () => schreibe(ANNAHMEN_SPEICHER, annahmenLesen())));
$("annahmen-zurueck").onclick = () => { schreibe(ANNAHMEN_SPEICHER, {}); annahmenZeigen(); hinweis("Standardwerte wiederhergestellt."); };

async function auslesen() {
  fehler("");
  const text = $("text").value.trim();
  if (!text) { fehler("Bitte zuerst einen Link oder den Anzeigentext einfügen."); return; }
  const links = findeLinks(text);
  const ka = links.find((l) => /kleinanzeigen\.de\/s-anzeige\//.test(l));
  let gefunden = 0;
  if (ka) {
    if (speicher.modus !== "gemeinsam") { fehler("Zum automatischen Auslesen von Links bitte unter „Konto“ anmelden. Alternativ den Text der Anzeige einfügen."); }
    else {
      $("auslesen").disabled = true;
      $("auslesen").textContent = "Lese Anzeige …";
      try {
        const r = await fetch("api/inserat?url=" + encodeURIComponent(ka), { headers: { "x-zugang": geraet.zugang } });
        const d = await r.json();
        if (!r.ok) throw new Error(d.fehler || "Auslesen fehlgeschlagen");
        formularFuellen(d.daten);
        gefunden = Object.keys(d.daten).length;
      } catch (e) { fehler(e.message); }
      finally { $("auslesen").disabled = false; $("auslesen").textContent = "Daten übernehmen"; }
    }
  }
  // Eingefügter Text ergänzt, was der Link nicht geliefert hat
  const ohneLinks = text.replace(/https?:\/\/\S+/g, " ").trim();
  if (ohneLinks.length > 20) {
    const f = leseInserat(ohneLinks);
    formularFuellen(f, gefunden > 0);
    gefunden += Object.keys(f).length - 1;
  }
  if (!eingabeLink && links[0]) eingabeLink = links[0];
  return gefunden;
}

// Ein Knopf für alles: auslesen und sofort rechnen. Fehlt etwas Wichtiges, öffnet sich das Formular mit Hinweis.
function eckdatenOeffnen(meldung) {
  $("eckdaten").open = true;
  if (meldung) fehler(meldung);
  setTimeout(() => $("eckdaten").scrollIntoView({ behavior: "smooth", block: "start" }), 50);
}
let analyseLaeuft = false;
async function analysieren() {
  if (analyseLaeuft) return;
  fehler("");
  if (!$("text").value.trim()) { $("text").focus(); fehler("Bitte zuerst einen Link oder den Anzeigentext einfügen."); return; }
  analyseLaeuft = true;
  const knopf = $("analysieren");
  knopf.disabled = true; knopf.textContent = "Lese und rechne …";
  try {
    const gefunden = await auslesen();
    const e = formularLesen();
    const grundstueck = /grundst/i.test(e.objektart || "");
    if (e.kaufpreis && (e.wohnflaeche_m2 || (grundstueck && e.grundstueck_m2))) await starteAnalyse();
    else eckdatenOeffnen(gefunden ? `Fast fertig – bitte noch ${!e.kaufpreis ? "den Kaufpreis" : grundstueck ? "die Grundstücksgröße" : "die Wohnfläche"} eintragen und „Mit diesen Daten rechnen“ tippen.` : "In der Anzeige wurden keine Zahlen gefunden. Bitte Kaufpreis und Wohnfläche eintragen.");
  } finally { analyseLaeuft = false; knopf.disabled = false; knopf.textContent = "Analysieren"; }
}
$("analysieren").onclick = analysieren;
// Link eingefügt? Dann gleich los
$("text").addEventListener("paste", () => setTimeout(() => { if (/kleinanzeigen\.de\/s-anzeige\//.test($("text").value)) analysieren(); }, 60));
if (navigator.clipboard?.readText) {
  $("einfuegen").classList.remove("versteckt");
  $("einfuegen").onclick = async () => {
    try { const t = await navigator.clipboard.readText(); if (t) { $("text").value = t; analysieren(); } else fehler("Die Zwischenablage ist leer."); }
    catch { fehler("Einfügen wurde nicht erlaubt – bitte lange ins Feld tippen und „Einfügen“ wählen."); }
  };
}
// Aus Kleinanzeigen geteilt (Android: Teilen → Immo-Analyse; iPhone: Kurzbefehl mit ?url=…)
const geteilt = (() => { const q = new URLSearchParams(location.search); const t = [q.get("titel"), q.get("text"), q.get("url")].filter(Boolean).join("\n").trim(); return t || null; })();
let geteiltOffen = geteilt;
if (geteilt) { history.replaceState(null, "", location.pathname + "#neu"); }
$("auslesen").onclick = auslesen;

async function starteAnalyse() {
  fehler("");
  const e = formularLesen();
  if (!e.kaufpreis) { eckdatenOeffnen("Bitte mindestens den Kaufpreis eintragen."); $("e-kaufpreis").focus(); return; }
  if (!e.wohnflaeche_m2 && !/grundst/i.test(e.objektart || "")) { eckdatenOeffnen("Bitte die Wohnfläche eintragen (bei Grundstücken: Objektart „Grundstück“ wählen)."); $("e-wohnflaeche_m2").focus(); return; }
  if (/grundst/i.test(e.objektart || "") && !e.grundstueck_m2) { eckdatenOeffnen("Bitte die Grundstücksgröße eintragen."); return; }
  const { daten, finanz, bericht } = auswerten(e, annahmenLesen());
  aktuell = {
    id: String(Date.now()),
    datum: new Date().toISOString(),
    autor: geraet.name || null,
    chat: [],
    titel: daten.titel,
    link: eingabeLink || null,
    eingabe: e,
    bericht,
    daten,
    finanz,
  };
  zeigeErgebnis();
  await speichereAktuell();
}
$("start").onclick = starteAnalyse;
$("leeren").onclick = () => { formularLeeren(); fehler(""); };

// Bericht nach Änderung im Rechner neu schreiben, damit Text und Zahlen zusammenpassen
function berichtAktualisieren() {
  if (!aktuell?.eingabe) return;
  const { bericht } = auswerten({ ...aktuell.eingabe, eigenkapital: aktuell.finanz?.eigenkapital }, { ...annahmenLesen(), zins: aktuell.finanz?.zins_prozent, tilgung: aktuell.finanz?.tilgung_prozent });
  aktuell.bericht = bericht;
  $("bericht").innerHTML = DOMPurify.sanitize(marked.parse(bericht));
}

// ---------- Ergebnis ----------
function zeigeErgebnis() {
  $("ergebnis").classList.remove("versteckt");
  $("bericht").innerHTML = DOMPurify.sanitize(marked.parse(aktuell.bericht));
  $("bericht").querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener"; });
  const f = aktuell.finanz;
  $("f-ek").value = f.eigenkapital ?? "";
  $("f-zins").value = f.zins_prozent ?? "";
  $("f-tilg").value = f.tilgung_prozent ?? 2;
  $("f-stress").value = "";
  $("rechner-karte").classList.toggle("versteckt", !aktuell.daten);
  zeigeStrategien();
  rechne();
  aktuell.chat ||= [];
  zeigeChat();
  teilenVorbereiten();
  zeigeMakler();
  objektSternSetzen();
  const ziel = "#objekt-" + aktuell.id;
  if (location.hash !== ziel) { stillerWechsel = true; location.hash = ziel; }
  zeigeAnsicht("objekt");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function zeigeStrategien() {
  const liste = Array.isArray(aktuell.daten?.strategien) ? aktuell.daten.strategien : [];
  $("strategien-karte").classList.toggle("versteckt", !liste.length);
  const box = $("strategien");
  box.innerHTML = "";
  const rang = { gut: 0, bedingt: 1, nein: 2 };
  const sortiert = [...liste].sort((a, b) => (rang[a.eignung] ?? 3) - (rang[b.eignung] ?? 3));
  // Nur was in Frage kommt sofort zeigen – der Rest auf Wunsch
  const schwach = sortiert.filter((s) => s.eignung === "nein");
  let mehr = null;
  if (schwach.length && schwach.length < sortiert.length) {
    mehr = document.createElement("details");
    mehr.innerHTML = `<summary class="hinweis">${schwach.length} weitere Strategie${schwach.length > 1 ? "n" : ""}, die sich nicht rechnen</summary>`;
  }
  for (const s of sortiert) {
    const d = document.createElement("div");
    d.className = "strategie " + (rang[s.eignung] !== undefined ? s.eignung : "");
    const zahl = s.cashflow_monat != null ? `Cashflow ${eur(s.cashflow_monat)}/Monat` : s.gewinn != null ? `Gewinn ${eur(s.gewinn)}` : "";
    const symbol = { gut: "✅", bedingt: "⚠️", nein: "❌" }[s.eignung] || "•";
    d.innerHTML = `<b></b><div class="zahl"></div><div class="hinweis"></div><details><summary>Warum?</summary><div style="margin-top:6px;font-size:.88rem"></div></details>`;
    d.children[0].textContent = `${symbol} ${s.buchstabe ? s.buchstabe + " · " : ""}${s.name ?? ""}`;
    d.children[1].textContent = zahl;
    d.children[1].className = "zahl " + ((s.cashflow_monat ?? s.gewinn ?? 0) < 0 ? "neg" : "pos");
    d.children[2].textContent = s.max_kaufpreis ? `lohnt sich bis ca. ${eur(s.max_kaufpreis)} Kaufpreis${s.max_kaufpreis_vorsichtig ? ` (vorsichtig: ${eur(s.max_kaufpreis_vorsichtig)})` : ""}` : "";
    d.querySelector("details div").textContent = s.begruendung ?? "";
    if (!s.begruendung) d.querySelector("details").remove();
    (mehr && s.eignung === "nein" ? mehr : box).appendChild(d);
  }
  if (mehr) box.appendChild(mehr);
}

function finanzAusEingabe() {
  const stress = $("f-stress").value;
  const ek = $("f-ek").value === "" ? null : num($("f-ek").value);
  aktuell.finanz = { eigenkapital: ek, zins_prozent: num($("f-zins").value), tilgung_prozent: num($("f-tilg").value) };
  return {
    ...aktuell.finanz,
    eigenkapital: ek ?? 0,
    zins_aufschlag: stress === "zins" || stress === "alle" ? 1 : 0,
    miete_aenderung_prozent: stress === "miete" || stress === "alle" ? -10 : 0,
    sanFaktor: stress === "san" || stress === "alle" ? 1.2 : 1,
  };
}

const BASIS_FELDER = [
  ["kaufpreis", "Kaufpreis (€)"],
  ["wohnflaeche_m2", "Wohnfläche (m²)"],
  ["grunderwerbsteuer_prozent", "Grunderwerbsteuer (%)"],
  ["notar_grundbuch_prozent", "Notar & Grundbuch (%)"],
  ["makler_prozent", "Makler (%)"],
];
const SZ_FELDER = [
  ["kaltmiete_monat", "Kaltmiete / Monat (€)"],
  ["sanierung", "Sanierung / Modernisierung (€)"],
  ["leerstand_prozent", "Leerstand / Mietausfall (%)"],
  ["nicht_umlagefaehig_monat", "Nicht umlagefähige Kosten / Monat (€)"],
  ["instandhaltung_m2_jahr", "Instandhaltung (€/m² · Jahr)"],
  ["verwaltung_monat", "Verwaltung / Monat (€)"],
];

function rechne() {
  const d = aktuell.daten;
  if (!d) { zeigeUeberblick(null); return; }
  d.szenarien ??= {};
  for (const [k] of SZENARIEN) d.szenarien[k] ??= {};
  const fin = finanzAusEingabe();
  const erg = {};
  for (const [k] of SZENARIEN) {
    const s = { ...d.szenarien[k], sanierung: num(d.szenarien[k].sanierung) * fin.sanFaktor };
    erg[k] = rechneSzenario(d, s, fin);
  }

  const zelle = (pfad, wert, span) => `<td${span ? ` colspan="${span}" style="text-align:left"` : ""}><input data-pfad="${pfad}" type="number" step="any" value="${wert ?? ""}" /></td>`;
  let html = `<tr><th>Position</th>${SZENARIEN.map(([, n]) => `<th>${n}</th>`).join("")}</tr>`;
  for (const [k, n] of BASIS_FELDER) html += `<tr><td>${n}</td>${zelle("basis." + k, d[k], 3)}</tr>`;
  for (const [k, n] of SZ_FELDER) html += `<tr><td>${n}</td>${SZENARIEN.map(([s]) => zelle(`${s}.${k}`, d.szenarien[s][k])).join("")}</tr>`;
  const zeile = (name, fn, cls = "") => `<tr class="${cls}"><td>${name}</td>${SZENARIEN.map(([s]) => { const v = fn(erg[s]); return `<td class="${typeof v === "object" ? v.c : ""}">${typeof v === "object" ? v.t : v}</td>`; }).join("")}</tr>`;
  const vorz = (v) => ({ t: eur(v), c: v < 0 ? "neg" : "pos" });
  html += zeile("Kaufnebenkosten", (e) => eur(e.nebenkosten));
  html += zeile("Gesamtinvestition", (e) => eur(e.invest), "summe");
  html += zeile("Darlehen", (e) => eur(e.darlehen));
  html += zeile("Rate / Monat", (e) => eur(e.rateMonat));
  html += zeile("Jahreskaltmiete", (e) => eur(e.jahresKaltmiete));
  html += zeile("Bewirtschaftung / Jahr", (e) => eur(e.bewirtschaftung));
  html += zeile("Reinertrag / Jahr", (e) => eur(e.reinertrag));
  html += zeile("Cashflow / Monat (vor Steuern)", (e) => vorz(e.cashflowMonat), "summe");
  html += zeile("Bruttorendite", (e) => pct(e.bruttorendite));
  html += zeile("Nettorendite", (e) => pct(e.nettorendite));
  html += zeile("Kaufpreisfaktor", (e) => dez(e.faktor));
  html += zeile("Eigenkapitalrendite", (e) => pct(e.ekRendite));
  html += zeile("Eigenkapital für Cashflow 0", (e) => eur(e.ekFuerCashflow0));
  $("rechner").innerHTML = html;
  const real = { ...d.szenarien.realistisch, sanierung: num(d.szenarien.realistisch.sanierung) * fin.sanFaktor };
  erg.realistisch.maxKpCf0 = maxKaufpreisCashflowNull(d, real, fin);
  zeigeUeberblick(erg.realistisch);
}

$("rechner").addEventListener("change", (ev) => {
  const p = ev.target.dataset?.pfad;
  if (!p) return;
  const [bereich, feld] = p.split(".");
  const wert = ev.target.value === "" ? null : num(ev.target.value);
  if (bereich === "basis") aktuell.daten[feld] = wert;
  else aktuell.daten.szenarien[bereich][feld] = wert;
  rechne();
  speichereSpaeter();
});
for (const id of ["f-ek", "f-zins", "f-tilg", "f-stress"]) $(id).addEventListener("change", () => { rechne(); berichtAktualisieren(); speichereSpaeter(); });

function zeigeUeberblick(r) {
  const d = aktuell.daten || {};
  const farbe = { gruen: "var(--gut)", gelb: "var(--warn)", rot: "var(--kritisch)" }[d.ampel] || "var(--leise)";
  const markt = d.markt_kaufpreis_m2;
  const marktText = markt?.min && markt?.max ? `${eur(markt.min)} – ${eur(markt.max)}` : "–";
  const esc = (s) => DOMPurify.sanitize(String(s ?? ""), { ALLOWED_TAGS: [] });
  const sc = d.schnell || {};
  const kpi = (wert, text, cls = "") => `<div class="kpi ${cls}"><b>${wert}</b><span>${text}</span></div>`;
  const stufeText = { top: "Top-Objekt", verhandeln: "Mit Verhandlung", pruefen: "Erst prüfen", nein: "Lohnt sich nicht" }[d.stufe] || { gruen: "Interessant", gelb: "Prüfenswert", rot: "Lohnt sich nicht" }[d.ampel] || "Bewertung";
  $("ueberblick").innerHTML = `
    <div class="hero ${esc(d.ampel || "")}">
      <div class="hero-kopf"><span class="badge ${esc(d.stufe || d.ampel || "")}">${esc(stufeText)}</span><span class="score" title="Score nach Tiefenanalyse (0–100)">${d.tiefe?.note ? `<small>Note</small> ${esc(d.tiefe.note.note)} · ` : ""}${d.score ?? "?"}<small>/100</small></span></div>
      <span class="eyebrow">${esc([d.objektart, d.ort, d.baujahr && "Bj. " + d.baujahr].filter(Boolean).join(" · "))}</span>
      <h2>${esc(aktuell.titel)}</h2>
      ${d.urteil || d.empfehlung ? `<p class="urteil">${esc(d.urteil || d.empfehlung)}</p>` : ""}
      ${d.nein_wenn ? `<p class="hinweis">Die Antwort wäre NEIN, wenn ${esc(d.nein_wenn)}.</p>` : ""}
      <div class="hinweis">${aktuell.autor ? "Analysiert von " + esc(aktuell.autor) + " · " : ""}${aktuell.datum ? new Date(aktuell.datum).toLocaleDateString("de-DE") : ""}${aktuell.link ? ` · <a href="${esc(aktuell.link)}" target="_blank" rel="noopener">Zum Inserat</a>` : ""}</div>
    </div>
    <div id="claude-im-objekt"></div>
    ${d.warnungen?.length ? `<div class="warnbox"><b>Bitte zuerst prüfen – die Daten wirken nicht plausibel:</b><ul>${d.warnungen.map((w) => `<li>${esc(w)}</li>`).join("")}</ul><span class="hinweis">Mit „Eingaben ändern“ korrigieren und neu auswerten.</span></div>` : ""}
    ${r ? `<div class="kpis haupt-kpis">
      ${kpi(eur(d.verhandlung?.ziel ?? d.verhandlungsziel), d.verhandlung ? `Verhandlungsziel · Einstieg ${eur(d.verhandlung.einstieg)} · max. ${eur(d.verhandlung.schmerzgrenze)}` : "Verhandlungsziel", "messing")}
      ${d.tiefe?.cf_nach_steuer != null
        ? kpi(`<span class="${d.tiefe.cf_nach_steuer < 0 ? "neg" : "pos"}">${eur(d.tiefe.cf_nach_steuer)}</span>`, `Cashflow nach Steuer im Monat · vor Steuer ${eur(r.cashflowMonat)}`)
        : kpi(`<span class="${r.cashflowMonat < 0 ? "neg" : "pos"}">${eur(r.cashflowMonat)}</span>`, "Cashflow im Monat (realistisch)")}
      ${sc.wert ? kpi(eur(sc.wert.wert), `${esc(sc.wert.methode)} · Angebot ${sc.wert.abweichung >= 0 ? sc.wert.abweichung + " % darüber" : -sc.wert.abweichung + " % darunter"}`) : kpi(eur(r.preisM2), "Preis pro m²")}
      ${kpi(dez(r.faktor), "Kaufpreisfaktor")}
    </div>
    <details class="mehr-kpis"><summary>Weitere Kennzahlen</summary><div class="kpis">
      ${kpi(`<span class="${d.schnell?.preis_ok === false ? "neg" : ""}">${eur(r.preisM2)}</span>`, `Preis/m² ${sc.vergleich_m2 ? `(Ø ${esc(sc.vergleich_ort || "")} ${eur(sc.vergleich_m2)})` : `(Markt ${marktText})`}`)}
      ${kpi(pct(r.bruttorendite), "Bruttorendite")}
      ${sc.cashflow_stress != null ? kpi(`<span class="${sc.cashflow_stress < 0 ? "neg" : "pos"}">${eur(sc.cashflow_stress)}</span>`, "Cashflow bei Zins +1 %") : ""}
      ${sc.dscr ? kpi(dez(sc.dscr, 2), "Kapitaldienstdeckung (Bank ≥ 1,2)") : ""}
      ${sc.break_even_leerstand != null ? kpi(sc.break_even_leerstand + " %", "Leerstand verkraftbar") : ""}
      ${kpi(eur(r.ekFuerCashflow0), "Eigenkapital für Cashflow 0")}
      ${kpi(`<span class="${r.maxKpCf0 >= num(d.kaufpreis) ? "pos" : "neg"}">${eur(r.maxKpCf0)}</span>`, `Max. Kaufpreis für Cashflow ≥ 0 (bei ${eur(r.eigenkapital)} EK)`)}
    </div></details>` : `<p class="hinweis">Für den Rechner fehlten strukturierte Zahlen – siehe Bericht.</p>`}`;
  const caId = idAusUrl(aktuell.link);
  if (caId && claudeAnalysen[caId]) $("claude-im-objekt").appendChild(claudeBlock(claudeAnalysen[caId]));
}

// ---------- Makleranfrage ----------
const ABSENDER_SPEICHER = "immo-absender";
let profil = {};
function absenderLesen() { try { return JSON.parse(localStorage.getItem(ABSENDER_SPEICHER)) || {}; } catch { return {}; } }
// Gemeinsames Profil vom Server hat Vorrang, lokale Eingaben füllen Lücken
const absenderAktuell = () => ({ ...ABSENDER_STANDARD, ...Object.fromEntries(Object.entries({ ...absenderLesen(), ...profil }).filter(([, v]) => v)) });
function absenderZeigen() {
  const ab = absenderAktuell();
  for (const k of ["name", "telefon", "email"]) { const el = $("abs-" + k); if (el && document.activeElement !== el) el.value = ab[k] || ""; }
}
async function ladeProfil() {
  try { profil = (await extras.profil()).profil || {}; } catch { profil = {}; }
  // Einmalig: lokal eingetragene Daten für beide übernehmen
  const lokal = absenderLesen();
  if (speicher.modus === "gemeinsam" && !profil.telefon && !profil.email && (lokal.telefon || lokal.email)) {
    try { profil = (await extras.profilSpeichern({ ...absenderAktuell(), ...lokal })).profil; } catch { /* egal */ }
  }
  absenderZeigen();
  if (aktuell) zeigeMakler();
}
for (const k of ["name", "telefon", "email"]) $("abs-" + k)?.addEventListener("change", async () => {
  const ab = absenderLesen(); ab[k] = $("abs-" + k).value.trim();
  try { localStorage.setItem(ABSENDER_SPEICHER, JSON.stringify(ab)); } catch { /* egal */ }
  if (speicher.modus === "gemeinsam") {
    try { profil = (await extras.profilSpeichern({ ...absenderAktuell(), [k]: ab[k] })).profil; hinweis("Absender für euch beide gespeichert."); } catch (e) { fehler(e.message); }
  }
  if (aktuell) zeigeMakler();
});
absenderZeigen();
let maklerKurz = "";
function maklerMailLink() {
  const an = makleranfrage(aktuell.eingabe || {}, aktuell.daten || {}, absenderAktuell()).empfaenger;
  return `mailto:${encodeURIComponent(an)}?subject=${encodeURIComponent($("makler-betreff").value)}&body=${encodeURIComponent($("makler-text").value)}`;
}
function zeigeMakler() {
  const m = makleranfrage(aktuell.eingabe || {}, aktuell.daten || {}, absenderAktuell());
  $("makler-karte").classList.toggle("versteckt", !aktuell.daten);
  $("makler-an").textContent = [m.ansprechpartner && "An: " + m.ansprechpartner, m.empfaenger && "E-Mail: " + m.empfaenger, m.telefon_makler && "Tel.: " + m.telefon_makler].filter(Boolean).join(" · ") || "Ansprechpartner nicht erkannt – Empfänger in der Mail eintragen.";
  $("makler-betreff").value = m.betreff;
  $("makler-text").value = m.email;
  maklerKurz = m.kurz;
  $("makler-mail").href = maklerMailLink();
  const an = aktuell.eingabe?.anbieter;
  const lohntNicht = aktuell.daten?.stufe === "nein" || (!aktuell.daten?.stufe && aktuell.daten?.ampel === "rot");
  $("objekt-anfrage").textContent = imArchiv(objektArchivId())?.ordner === "angefragt" ? "✓ Angefragt – nochmal senden" : lohntNicht ? "Trotzdem anfragen" : an?.email ? `Anfrage an ${an.name || "den Anbieter"} senden` : "Anfrage an den Anbieter senden";
  $("objekt-anfrage").className = lohntNicht ? "zweit haupt" : "haupt";
  $("makler-fehlt").textContent = m.fehlt.length ? `Noch fehlt im Absender: ${m.fehlt.join(" und ")} – unter „Konto“ eintragen.` : "";
}
for (const id of ["makler-betreff", "makler-text"]) $(id).addEventListener("input", () => { $("makler-mail").href = maklerMailLink(); });
$("objekt-anfrage").onclick = () => {
  if (!aktuell) return;
  anfrageSenden({ titel: aktuell.titel, ort: aktuell.daten?.ort, objektart: aktuell.daten?.objektart, kategorie: aktuell.daten?.objektart, anbieter: aktuell.eingabe?.anbieter, url: aktuell.link }, speicher.modus === "gemeinsam" ? objektEintrag() : null);
};
$("makler-mail").addEventListener("click", () => { if (aktuell && speicher.modus === "gemeinsam") archivieren(objektEintrag(), "angefragt"); });
$("makler-kurz").addEventListener("click", () => { if (aktuell && speicher.modus === "gemeinsam") archivieren(objektEintrag(), "angefragt"); });
async function kopiere(text, knopf, label) {
  try { await navigator.clipboard.writeText(text); knopf.textContent = "✓ Kopiert"; } catch { knopf.textContent = "Kopieren nicht möglich"; }
  setTimeout(() => (knopf.textContent = label), 2000);
}
$("makler-kopieren").onclick = () => kopiere(`Betreff: ${$("makler-betreff").value}\n\n${$("makler-text").value}`, $("makler-kopieren"), "E-Mail kopieren");
$("makler-kurz").onclick = () => kopiere(maklerKurz, $("makler-kurz"), "Kurzfassung für Kleinanzeigen kopieren");

// ---------- Aktionen ----------
$("drucken").onclick = () => window.print();
$("kopieren").onclick = async () => {
  try { await navigator.clipboard.writeText(aktuell.bericht); $("kopieren").textContent = "✓ Kopiert"; } catch { $("kopieren").textContent = "Kopieren nicht möglich"; }
  setTimeout(() => ($("kopieren").textContent = "Bericht kopieren"), 2000);
};
$("neu").onclick = () => {
  formularLeeren();
  location.hash = "#neu";
};
// Eingaben dieses Objekts zum Ändern zurück ins Formular holen
$("bearbeiten").onclick = () => {
  if (!aktuell?.eingabe) { hinweis("Für dieses Objekt sind keine Eingaben gespeichert."); return; }
  formularLeeren();
  formularFuellen({ ...aktuell.eingabe, link: aktuell.link });
  location.hash = "#neu";
  eckdatenOeffnen();
  hinweis("Eingaben übernommen – ändern und „Mit diesen Daten rechnen“ tippen.");
};

// ---------- Gemeinsame Objektliste ----------
let speicherTimer = null;
async function speichereAktuell() {
  if (!aktuell) return;
  try {
    await speicher.speichern(aktuell);
    zeigeVerlauf(await speicher.liste());
  } catch (e) {
    fehler("Speichern fehlgeschlagen: " + e.message);
  }
}
// Rechner-Änderungen gebündelt speichern
function speichereSpaeter() {
  clearTimeout(speicherTimer);
  speicherTimer = setTimeout(speichereAktuell, 1500);
}

const AMPEL = { gruen: "gruen", gelb: "gelb", rot: "rot" };
function zeigeVerlauf(liste = []) {
  const box = $("verlauf");
  $("verlauf-titel").textContent = speicher.modus === "gemeinsam" ? `Eigene Analysen (${liste.length})` : "Analysen auf diesem Gerät";
  if (!liste.length) { box.innerHTML = `<p class="hinweis">Noch keine Analysen. Leg unter „Analysieren“ das erste Objekt an.</p>`; return; }
  box.innerHTML = "";
  for (const e of liste) {
    const zeile = document.createElement("div");
    zeile.className = "zeile";
    zeile.innerHTML = `<span class="streifen"></span><div style="min-width:0"><a class="titel"></a><div class="meta"></div></div><div class="rechts"></div>`;
    zeile.firstChild.classList.add(AMPEL[e.ampel] || "x");
    const titel = zeile.querySelector(".titel");
    titel.textContent = e.titel;
    titel.href = "#objekt-" + e.id;
    zeile.querySelector(".meta").textContent = `${e.autor ? e.autor + " · " : ""}${e.datum ? new Date(e.datum).toLocaleDateString("de-DE") : ""}`;
    const loeschen = document.createElement("button");
    loeschen.className = "leise";
    loeschen.textContent = "Löschen";
    loeschen.onclick = async () => {
      if (loeschen.dataset.sicher !== "1") { loeschen.dataset.sicher = "1"; loeschen.textContent = "Für beide löschen?"; setTimeout(() => { loeschen.dataset.sicher = ""; loeschen.textContent = "Löschen"; }, 4000); return; }
      await speicher.loeschen(e.id);
      if (aktuell && String(aktuell.id) === String(e.id)) { aktuell = null; $("ergebnis").classList.add("versteckt"); }
      zeigeVerlauf(await speicher.liste());
    };
    zeile.querySelector(".rechts").appendChild(loeschen);
    box.appendChild(zeile);
  }
}

// ---------- Notizen zum Objekt (zwischen euch beiden, ohne KI) ----------
function md(text) {
  const el = document.createElement("div");
  el.innerHTML = DOMPurify.sanitize(marked.parse(text || ""));
  el.querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener"; });
  return el;
}
function zeigeChat() {
  const box = $("chat-verlauf");
  box.innerHTML = "";
  for (const e of aktuell?.chat || []) {
    const d = document.createElement("div");
    d.className = "blase " + (e.autor && e.autor === geraet.name ? "ich" : "ki");
    const kopf = document.createElement("div");
    kopf.className = "hinweis";
    kopf.textContent = `${e.autor || "?"}` + (e.zeit ? " · " + new Date(e.zeit).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" }) : "");
    d.append(kopf, md(e.text));
    box.appendChild(d);
  }
  box.scrollTop = box.scrollHeight;
}
async function notizSenden() {
  const text = $("chat-eingabe").value.trim();
  if (!text || !aktuell) return;
  const eintrag = { rolle: "user", text, autor: geraet.name || "Ich", zeit: new Date().toISOString() };
  $("chat-senden").disabled = true;
  try {
    aktuell.chat = await speicher.chatAnhaengen(aktuell.id, [eintrag]);
    $("chat-eingabe").value = "";
    zeigeChat();
  } catch (e) { fehler("Notiz nicht gespeichert: " + e.message); }
  finally { $("chat-senden").disabled = false; }
}
$("chat-senden").onclick = notizSenden;
$("chat-eingabe").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); notizSenden(); } });

// ---------- Navigation (Hash: #neu, #objekte, #funde, #fragen, #konto, #objekt-<id>) ----------
let stillerWechsel = false;
let offenerLink = "";
function zeigeAnsicht(name) {
  document.querySelectorAll("[data-ansicht]").forEach((el) => { el.hidden = el.dataset.ansicht !== name; });
  document.querySelectorAll("[data-tab]").forEach((a) => {
    const aktiv = a.dataset.tab === name || (name === "objekt" && a.dataset.tab === "archiv");
    if (aktiv) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (name === "funde") { schreibe("immo-funde-gesehen", new Date().toISOString()); zeigeFundeZahl(); }
}
function geheZu(name) {
  if (location.hash !== "#" + name) location.hash = "#" + name; else zeigeAnsicht(name);
}
async function route() {
  if (stillerWechsel) { stillerWechsel = false; return; }
  const h = location.hash.slice(1) || (speicher.modus === "gemeinsam" ? "funde" : "konto");
  const m = /^objekt-([A-Za-z0-9_-]+)$/.exec(h);
  if (m) {
    if (aktuell && String(aktuell.id) === m[1]) { zeigeAnsicht("objekt"); return; }
    try {
      const o = await speicher.laden(m[1]);
      if (o) { aktuell = o; zeigeErgebnis(); return; }
      if (speicher.modus !== "gemeinsam") { offenerLink = "#" + h; $("login-fehler").textContent = "Bitte anmelden – danach öffnet sich das geteilte Objekt."; }
      else fehler("Dieses Objekt gibt es nicht mehr.");
    } catch (e) { fehler(e.message); }
    zeigeAnsicht(speicher.modus === "gemeinsam" ? "archiv" : "konto");
    return;
  }
  const ziel = { objekte: "archiv", merkliste: "archiv" }[h] || h;
  zeigeAnsicht(["neu", "archiv", "funde", "konto", "objekt"].includes(ziel) ? ziel : "funde");
}
window.addEventListener("hashchange", route);

// ---------- Teilen (WhatsApp, Teilen-Menü, Link) ----------
function objektLink() { return `${location.origin}${location.pathname}#objekt-${aktuell.id}`; }
function teilenText() {
  const d = aktuell.daten || {};
  const fin = finanzAusEingabe();
  const real = d.szenarien?.realistisch ? rechneSzenario(d, { ...d.szenarien.realistisch }, fin) : null;
  const ampel = { gruen: "🟢", gelb: "🟡", rot: "🔴" }[d.ampel] || "🏠";
  const zeilen = [
    `${ampel} *${aktuell.titel}*`,
    d.empfehlung ? d.empfehlung : null,
    d.kaufpreis ? `Preis: ${eur(d.kaufpreis)}${d.wohnflaeche_m2 ? ` · ${d.wohnflaeche_m2} m² · ${eur(d.kaufpreis / d.wohnflaeche_m2)}/m²` : ""}` : null,
    real ? `Faktor ${dez(real.faktor)} · Cashflow ${eur(real.cashflowMonat)}/Monat` : null,
    d.verhandlungsziel ? `Verhandlungsziel: ${eur(d.verhandlungsziel)}` : null,
    "",
    `Analyse: ${objektLink()}`,
    aktuell.link ? `Inserat: ${aktuell.link}` : null,
  ];
  return zeilen.filter((z) => z !== null).join("\n");
}
// Fertige Anfrage für Claude (läuft über das Claude-Abo, keine API-Kosten)
function claudeAnfrage(o) {
  const d = o.daten || {};
  const e = o.eingabe || {};
  const fin = o.finanz || {};
  const real = d.szenarien?.realistisch && d.wohnflaeche_m2 ? rechneSzenario(d, d.szenarien.realistisch, { eigenkapital: fin.eigenkapital, zins_prozent: fin.zins_prozent, tilgung_prozent: fin.tilgung_prozent }) : null;
  const zeile = (k, v) => (v == null || v === "" ? null : `- ${k}: ${v}`);
  const teile = [
    "Bitte prüfe dieses Immobilienangebot für uns (Murat & Yasemin, Investoren aus Hamm) vollständig mit dem Skill immobilien-analyse, falls vorhanden.",
    "Unser Suchprofil: " + profilText().join(" · "),
    o.link ? `Anzeige: ${o.link}` : null,
    "",
    "Eckdaten (aus der Anzeige bzw. von uns ergänzt):",
    zeile("Objekt", d.titel),
    zeile("Objektart", d.objektart), zeile("Ort", d.ort),
    zeile("Kaufpreis", d.kaufpreis ? eur(d.kaufpreis) : null),
    zeile("Wohnfläche", d.wohnflaeche_m2 ? d.wohnflaeche_m2 + " m²" : null),
    zeile("Grundstück", d.grundstueck_m2 ? d.grundstueck_m2 + " m²" : null),
    zeile("Einheiten", d.einheiten), zeile("Baujahr", d.baujahr), zeile("Energieklasse", d.energieklasse),
    zeile("Ist-Kaltmiete", e.ist_miete_monat ? eur(e.ist_miete_monat) + "/Monat" : null),
    zeile("Hausgeld", e.hausgeld_monat ? eur(e.hausgeld_monat) + "/Monat" : null),
    zeile("Makler", d.makler_prozent != null ? String(d.makler_prozent).replace(".", ",") + " %" : null),
    zeile("Merkmale", Object.entries(e.merkmale || {}).filter(([, v]) => v).map(([k]) => k.replace(/_/g, " ")).join(", ") || null),
    "",
    "Unsere Vorab-Rechnung aus der App (Ortsdurchschnitte von Portalen, Stand Nov. 2026, keine Live-Recherche):",
    real ? `- Faktor ${dez(real.faktor)}, Cashflow ${eur(real.cashflowMonat)}/Monat bei ${eur(fin.eigenkapital)} Eigenkapital, ${fin.zins_prozent} % Zins` : null,
    ...(d.strategien || []).map((st) => `- ${st.name}: ${st.eignung}${st.max_kaufpreis ? ", lohnt sich bis ca. " + eur(st.max_kaufpreis) : ""}`),
    d.verhandlungsziel ? `- Verhandlungsziel: ${eur(d.verhandlungsziel)}` : null,
    "",
    "Bitte die komplette Analyse nach dem Skill immobilien-analyse (Schritte 0–6): Anzeige lesen, Mietspiegel, Vergleichspreise, Bodenrichtwert (BORIS NRW) und aktuelle Bau-/Sanierungskosten mit Quelle und Datum recherchieren, die passenden Strategien A–E mit höchstens 10.000 € Eigenkapital in drei Szenarien als Tabelle rechnen, Stresstest, Top 3 Risiken, Verhandlungsziel (Einstieg / Ziel / Schmerzgrenze), offene Fragen und die Makleranfrage als E-Mail-Karte.",
  ];
  return teile.filter((t) => t !== null).join("\n");
}
function claudeLink(text) {
  // claude.ai übernimmt den Text als neue Nachricht; sehr lange Texte kürzen
  return "https://claude.ai/new?q=" + encodeURIComponent(text.slice(0, 6000));
}
$("claude-pruefen").addEventListener("click", async () => {
  // Zusätzlich in die Zwischenablage, falls die Claude-App den Text nicht übernimmt
  try { await navigator.clipboard.writeText(claudeAnfrage(aktuell)); hinweis("Anfrage auch in die Zwischenablage kopiert – falls Claude leer öffnet, einfach einfügen."); } catch { /* egal */ }
});

function teilenVorbereiten() {
  $("claude-pruefen").href = claudeLink(claudeAnfrage(aktuell));
  $("whatsapp").href = "https://wa.me/?text=" + encodeURIComponent(teilenText());
  $("teilen").hidden = !navigator.share;
}
$("teilen").onclick = async () => {
  try { await navigator.share({ title: aktuell.titel, text: teilenText(), url: objektLink() }); } catch { /* abgebrochen */ }
};
$("link-kopieren").onclick = async () => {
  try { await navigator.clipboard.writeText(objektLink()); $("link-kopieren").textContent = "✓ Link kopiert"; }
  catch { $("link-kopieren").textContent = objektLink(); }
  setTimeout(() => ($("link-kopieren").textContent = "Link kopieren"), 2500);
};

// ---------- Funde des Scouts ----------
let funde = [];
let claudeAnalysen = {}; // Tiefenanalysen aus dem täglichen Claude-Lauf (Skill immobilien-tiefenanalyse)
let fundeFilter = "gut";
async function ladeFunde() {
  if (speicher.modus !== "gemeinsam") { $("funde-status").textContent = "Melde dich unter „Konto“ an, um die Funde des Scouts zu sehen."; $("funde").innerHTML = ""; return; }
  try {
    const d = await extras.funde();
    funde = d.funde || [];
    claudeAnalysen = d.claude || {};
    zeigeArchiv();
    const st = d.status;
    const zeit = st && new Date(st.zeit);
    const heute = zeit && zeit.toDateString() === new Date().toDateString();
    $("funde-status").textContent = st ? `Zuletzt gesucht ${heute ? "heute" : zeit.toLocaleDateString("de-DE")} ${zeit.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })} · ${st.neu} neu · ${st.gut} Top${st.fehler?.length ? ` · ⚠️ ${st.fehler.length} Suche(n) gestört` : ""}` : "Der Scout hat noch nicht gesucht. Er läuft alle 15 Minuten zwischen 6 und 22 Uhr.";
    zeigeFunde();
    zeigeFundeZahl();
  } catch (e) { $("funde-status").textContent = e.message; }
}
// Preissenkungen der letzten 14 Tage aus dem Archiv – ganz oben auf der Startseite
function zeigeSenkungen() {
  const box = $("funde-senkungen");
  if (!box) return;
  const grenze = new Date(Date.now() - 14 * 86400000).toISOString();
  const liste = archiv.filter((x) => senkungAktiv(x) && x.gesenkt.d > grenze).sort((a, b) => b.gesenkt.d.localeCompare(a.gesenkt.d)).slice(0, 5);
  box.innerHTML = "";
  if (!liste.length) return;
  const d = document.createElement("div");
  d.className = "senkungen-box";
  d.innerHTML = `<b>📉 Preis gesenkt</b><div class="liste"></div>`;
  for (const x of liste) d.querySelector(".liste").appendChild(archivZeile(x));
  box.appendChild(d);
}
function zeigeFundeZahl() {
  const seit = lese("immo-funde-gesehen", "");
  const n = funde.filter((f) => f.gut && (!seit || f.gefunden > seit)).length;
  $("funde-zahl").hidden = !n;
  $("funde-zahl").textContent = n;
}
function zeigeFunde() {
  const box = $("funde");
  const art = $("funde-art").value;
  const passt = (f) => fundeFilter === "alle" || (fundeFilter === "gut" ? f.gut : fundeFilter === "verhandeln" ? f.verhandeln : fundeFilter === "ferien" ? f.rubrik === "ferien" : f.bewertung);
  let liste = funde.filter((f) => passt(f) && (!art || f.kategorie === art) && !istWeggelegt(f.id));
  // Zahlen in den Filter-Knöpfen
  const sicht = funde.filter((f) => (!art || f.kategorie === art) && !istWeggelegt(f.id));
  const zahlen = { gut: sicht.filter((f) => f.gut).length, verhandeln: sicht.filter((f) => f.verhandeln).length, ferien: sicht.filter((f) => f.rubrik === "ferien").length, geprueft: sicht.filter((f) => f.bewertung).length, alle: sicht.length };
  // Rubrik Winterberg: die besten zuerst (Top, Verhandlung, dann durchgerechnete nach Cashflow)
  if (fundeFilter === "ferien") {
    const rang = (f) => (f.gut ? 0 : f.verhandeln ? 1 : f.bewertung ? 2 : 3);
    liste.sort((a, b) => rang(a) - rang(b) || (b.bewertung?.cashflow_monat ?? -9e9) - (a.bewertung?.cashflow_monat ?? -9e9));
  }
  document.querySelectorAll("#funde-filter [data-filter]").forEach((b) => { const n = b.querySelector(".n") || b.appendChild(el("span", "n")); n.textContent = zahlen[b.dataset.filter] ?? ""; });
  zeigeSenkungen();
  // Kein Top-Objekt? Dann gleich die Objekte zeigen, die sich mit Verhandlung rechnen – statt einer leeren Seite
  let ersatz = "";
  if (fundeFilter === "gut" && !liste.length) {
    const verh = funde.filter((f) => f.verhandeln && (!art || f.kategorie === art) && !istWeggelegt(f.id));
    if (verh.length) { liste = verh; ersatz = `<p class="hinweis">Gerade kein Top-Objekt. Diese ${verh.length} rechnen sich mit Verhandlung:</p>`; }
  }
  const leer = {
    gut: "Gerade kein Top-Fund. Top heißt: trägt sich zum Angebotspreis – auch im vorsichtigen Fall, mit 10.000 € Eigenkapital und vollständigen Daten. Unter „Mit Verhandlung“ stehen Objekte, die sich mit bis zu 15 % Nachlass rechnen.",
    verhandeln: "Gerade kein Fund, der sich mit bis zu 15 % Nachlass rechnet.",
    ferien: "Noch keine Ferienimmobilien. Der Scout sucht stündlich im Umkreis von 20 km um Winterberg: Wohnungen, Häuser, Pensionen und Grundstücke.",
  }[fundeFilter] || "Keine Funde mit diesem Filter.";
  if (!liste.length) { box.innerHTML = `<p class="hinweis">${leer}</p>`; return; }
  box.innerHTML = ersatz;
  for (const f of liste.slice(0, 120)) box.appendChild(fundKarte(f));
}

// Ergebnis der Claude-Tiefenanalyse (täglicher Lauf mit dem Skill immobilien-tiefenanalyse und Live-Recherche)
function claudeBlock(ca) {
  const box = el("details", "claude-analyse");
  const sum = el("summary");
  sum.append(el("span", "badge " + (["A+", "A"].includes(ca.note) ? "top" : ca.note === "B" ? "verhandeln" : "nein"), `🧠 Claude · Note ${ca.note || "?"}`), el("span", "claude-urteil", ca.urteil || ""));
  box.append(sum);
  const zahlen = [ca.max_kaufpreis ? `max. ${tsd(ca.max_kaufpreis)} €` : null, ca.verhandlungsziel ? `Ziel ${tsd(ca.verhandlungsziel)} €` : null, ca.cf_nach_steuer != null ? `Cashflow n. St. ${tsd(ca.cf_nach_steuer)} €/M.` : null, ca.score != null ? `Score ${ca.score}/100` : null].filter(Boolean).join(" · ");
  if (zahlen) box.append(el("p", "hinweis", zahlen));
  const liste = (titel, l) => { if (!l?.length) return; box.append(el("b", null, titel)); const u = el("ul"); for (const x of l) u.append(el("li", null, x)); box.append(u); };
  liste("Dafür", ca.gruende); liste("Risiken", ca.risiken); liste("Nächste Schritte", ca.naechste_schritte);
  if (ca.nein_wenn) box.append(el("p", "hinweis", "Die Antwort wäre NEIN, wenn " + ca.nein_wenn));
  if (ca.bericht) { const b = el("div", "claude-bericht"); b.innerHTML = DOMPurify.sanitize(marked.parse(ca.bericht)); b.querySelectorAll("a").forEach((a) => { a.target = "_blank"; a.rel = "noopener"; }); box.append(b); }
  box.append(el("p", "hinweis", `Geprüft am ${new Date(ca.zeit).toLocaleDateString("de-DE")} – Entscheidungshilfe, keine Rechts-, Steuer- oder Anlageberatung.`));
  return box;
}

// Eine Fund-Karte: Status, Preis groß, drei Kennzahlen als Chips, Urteil in einer Zeile, Details aufklappbar, klare Aktionen
const tsd = (v) => Math.round(v).toLocaleString("de-DE");
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function fundKarte(f) {
  const bw = f.bewertung;
  const stufe = f.gut ? "top" : f.verhandeln ? (bw?.stufe === "pruefen" ? "pruefen" : "verhandeln") : bw ? "geprueft" : "neu";
  const k = el("article", "fund " + stufe);
  const kopf = el("div", "fund-kopf");
  const badgeText = { top: "Top", verhandeln: "Mit Verhandlung", pruefen: "Erst prüfen", geprueft: bw?.warnungen?.length ? "Daten prüfen" : "Geprüft", neu: "Neu" }[stufe];
  kopf.append(el("span", "badge " + stufe, badgeText), el("span", "fund-ort", `${f.km ?? "?"} km · ${String(f.ort || "").replace(/^\d{5}\s*/, "")}`), el("span", "fund-zeit", f.eingestellt || ""));
  const titel = el("a", "fund-titel", f.titel || "(ohne Titel)");
  titel.href = f.url; titel.target = "_blank"; titel.rel = "noopener";
  const preis = el("div", "fund-preis");
  if (f.miete) preis.append(el("b", null, f.preis ? tsd(f.preis) + " € Miete" : f.preis_text), el("span", null, ["kalt im Monat", f.groesse_text, "zum Anmieten"].filter(Boolean).join(" · ")));
  else preis.append(el("b", null, f.preis ? tsd(f.preis) + " €" : f.preis_text), el("span", null, [f.preis_m2 ? tsd(f.preis_m2) + " €/m²" : null, f.groesse_text, f.kategorie].filter(Boolean).join(" · ")));
  k.append(kopf, titel, preis);
  const chips = el("div", "chips");
  const fak = bw?.faktor ?? f.faktor_inserat ?? f.faktor;
  if (bw?.note && bw.note !== "–") chips.append(el("span", "chip " + (["A+", "A"].includes(bw.note) ? "pos" : ["D", "F"].includes(bw.note) ? "neg" : ""), `Note ${bw.note}`));
  const cfAnz = bw?.cf_nach_steuer ?? bw?.cashflow_monat;
  if (cfAnz != null) chips.append(el("span", "chip " + (cfAnz >= 0 ? "pos" : "neg"), `Cashflow ${cfAnz >= 0 ? "+" : ""}${tsd(cfAnz)} €/M.${bw?.cf_nach_steuer != null ? " n. St." : ""}`));
  if (fak) chips.append(el("span", "chip", `Faktor ${String(fak).replace(".", ",")}`));
  if (bw?.startkapital != null) chips.append(el("span", "chip", `Startkapital ${tsd(bw.startkapital)} €`));
  if (bw?.max_kaltmiete) chips.append(el("span", "chip " + (bw.max_kaltmiete >= (f.preis || 0) ? "pos" : ""), `lohnt bis ${tsd(bw.max_kaltmiete)} € Miete`));
  if (bw?.beste?.max_kaufpreis) chips.append(el("span", "chip " + (bw.beste.max_kaufpreis >= (f.preis || 0) ? "pos" : ""), `lohnt bis ${tsd(bw.beste.max_kaufpreis)} €`));
  if (chips.children.length) k.append(chips);
  if (bw?.empfehlung) k.append(el("p", "fund-urteil", bw.empfehlung));
  if (bw?.anmieten) {
    const mehr = el("details", "fund-mehr");
    mehr.append(el("summary", null, "Rechnung & Bedingungen"), el("p", "hinweis", bw.hinweis), el("p", "hinweis", "Die Antwort wäre NEIN, wenn " + bw.nein_wenn + "."));
    k.append(mehr);
  } else if (bw && (bw.verhandlung || bw.nein_wenn || bw.beste)) {
    const mehr = el("details", "fund-mehr");
    mehr.append(el("summary", null, "Verhandlung & Details"));
    if (bw.verhandlung) {
      const v = el("div", "verh-leiste");
      for (const [n, w] of [["Einstieg", bw.verhandlung.einstieg], ["Ziel", bw.verhandlung.ziel], ["Schmerzgrenze", bw.verhandlung.schmerzgrenze]]) { const d = el("div"); d.append(el("span", null, n), el("b", null, tsd(w) + " €")); v.append(d); }
      mehr.append(v);
    }
    if (bw.nein_wenn) mehr.append(el("p", "hinweis", "Die Antwort wäre NEIN, wenn " + bw.nein_wenn + "."));
    mehr.append(el("p", "hinweis", `${bw.beste?.name ? "Bester Weg: " + bw.beste.name + " · " : ""}${bw.ist_miete ? "mit Ist-Miete aus der Anzeige" : "Miete geschätzt (Marktmiete)"}${bw.warnungen?.length ? " · ⚠️ " + bw.warnungen[0] : ""}`));
    k.append(mehr);
  }
  const ca = claudeAnalysen[f.id];
  if (ca) k.append(claudeBlock(ca));
  // Aktionen: Hauptaktion groß, Merken und Weglegen als Symbol-Knöpfe
  const akt = el("div", "fund-aktionen");
  const analysieren = el("button", f.gut || f.verhandeln ? "zweit" : "", "Analysieren");
  analysieren.onclick = async () => {
    formularLeeren();
    $("text").value = `${f.url}\n\n${f.titel}\n${f.preis_text} · ${f.groesse_text} · ${f.ort}\n${f.beschreibung || ""}`;
    location.hash = "#neu";
    await analysieren();
  };
  if (f.gut || f.verhandeln) {
    const angefragt = imArchiv(f.id)?.ordner === "angefragt";
    const anfrage = el("button", "haupt", angefragt ? "✓ Angefragt" : "Anfrage senden");
    anfrage.title = bw?.anbieter?.email ? `E-Mail an ${bw.anbieter.name || bw.anbieter.email}` : "Text kopieren und Anzeige öffnen";
    anfrage.onclick = () => anfrageSenden({ ...f, objektart: bw?.objektart, anbieter: bw?.anbieter, anmieten: f.miete }, fundEintrag(f));
    akt.append(anfrage);
  } else analysieren.classList.add("haupt");
  if (!f.miete) akt.append(analysieren);
  const stern = sternKnopf(fundEintrag(f));
  stern.classList.add("icon");
  const weg = el("button", "icon leise", "✕");
  weg.title = "Weglegen – Preissenkungen werden trotzdem gemeldet"; weg.setAttribute("aria-label", "Weglegen");
  weg.onclick = () => archivieren(fundEintrag(f), "weggelegt", "Weggelegt. Sinkt der Preis deutlich, meldet sich die App.");
  akt.append(stern, weg);
  k.append(akt);
  return k;
}
document.querySelectorAll("#funde-filter [data-filter]").forEach((b) => {
  b.onclick = () => {
    fundeFilter = b.dataset.filter;
    document.querySelectorAll("#funde-filter [data-filter]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    zeigeFunde();
  };
});

// ---------- Push-Benachrichtigungen ----------
const VAPID_PUBLIC = "BAHdvRSml9GULT2Qv1SpcV2-jOC_0J88L_cjOQiTmbpBJ5SJmrAVgNVDkEXlGCHm_U9luLOWQjnqpoJa-QkfofE";
const pushMoeglich = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
function b64ZuBytes(b64) {
  const s = atob((b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
async function swRegistrierung() { return navigator.serviceWorker.register("sw.js"); }
async function pushStatus() {
  const st = $("push-status");
  if (!pushMoeglich()) {
    st.textContent = /iPhone|iPad/.test(navigator.userAgent) ? "Auf dem iPhone zuerst über Teilen → „Zum Home-Bildschirm“ installieren und die App von dort öffnen." : "Dieser Browser unterstützt keine Benachrichtigungen.";
    $("push-an").disabled = true; return;
  }
  if (speicher.modus !== "gemeinsam") { st.textContent = "Erst anmelden, dann Benachrichtigungen einschalten."; $("push-an").disabled = true; return; }
  $("push-an").disabled = false;
  const reg = await swRegistrierung();
  const abo = await reg.pushManager.getSubscription();
  const an = !!abo && Notification.permission === "granted";
  $("push-an").classList.toggle("versteckt", an);
  $("push-test").classList.toggle("versteckt", !an);
  $("push-aus").classList.toggle("versteckt", !an);
  st.textContent = an ? `Benachrichtigungen sind auf diesem Gerät an (für ${geraet.name}).` : Notification.permission === "denied" ? "Benachrichtigungen sind in den Geräte-Einstellungen blockiert." : "";
  if (an) extras.pushAbo(abo.toJSON(), geraet.name).catch(() => {}); // Abo aktuell halten
}
$("push-an").onclick = async () => {
  try {
    const erlaubt = await Notification.requestPermission();
    if (erlaubt !== "granted") { $("push-status").textContent = "Ohne Erlaubnis keine Benachrichtigungen."; return; }
    const reg = await swRegistrierung();
    await navigator.serviceWorker.ready;
    const abo = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ZuBytes(VAPID_PUBLIC) }));
    await extras.pushAbo(abo.toJSON(), geraet.name);
    await pushStatus();
  } catch (e) { $("push-status").textContent = "Einschalten fehlgeschlagen: " + e.message; }
};
$("push-test").onclick = async () => {
  try { const r = await extras.pushTest(); $("push-status").textContent = `Test an ${r.gesendet} Gerät(e) geschickt.`; } catch (e) { $("push-status").textContent = e.message; }
};
$("push-aus").onclick = async () => {
  const reg = await swRegistrierung();
  const abo = await reg.pushManager.getSubscription();
  if (abo) { await extras.pushAbmelden(abo.endpoint).catch(() => {}); await abo.unsubscribe(); }
  await pushStatus();
};
if ("serviceWorker" in navigator) swRegistrierung().catch(() => {});

$("funde-art").addEventListener("change", zeigeFunde);

// ---------- Merkliste: Favoriten und To-dos ----------
let merk = { todos: [] };
let archiv = [];
const imArchiv = (id) => archiv.find((x) => x.id === id);
const istFavorit = (id) => imArchiv(id)?.ordner === "favoriten";
const istWeggelegt = (id) => imArchiv(id)?.ordner === "weggelegt";

// Ins Archiv legen oder verschieben (Ordner: favoriten, beobachten, angefragt, weggelegt)
async function archivieren(eintrag, ordner, meldung) {
  if (speicher.modus !== "gemeinsam") { fehler("Dafür bitte unter „Konto“ anmelden."); return false; }
  try {
    archiv = (await extras.archivSpeichern({ ...eintrag, von: geraet.name }, ordner)).archiv;
    zeigeArchiv(); zeigeFunde(); objektSternSetzen();
    if (meldung) hinweis(meldung);
    return true;
  } catch (e) { fehler(e.message); return false; }
}
function sternKnopf(eintrag) {
  const b = document.createElement("button");
  b.className = "stern";
  b.dataset.favorit = eintrag.id;
  const an = istFavorit(eintrag.id);
  b.textContent = an ? "★" : "☆";
  b.setAttribute("aria-pressed", String(an));
  b.title = an ? "Aus Favoriten nehmen (bleibt unter Beobachten)" : "Als Favorit merken";
  b.onclick = () => archivieren(eintrag, istFavorit(eintrag.id) ? "beobachten" : "favoriten", istFavorit(eintrag.id) ? "Unter „Beobachten“ abgelegt." : "Als Favorit gemerkt – Preisänderungen werden gemeldet.");
  return b;
}
async function ladeMerkliste() {
  try { merk = await extras.merkliste(); } catch { merk = { todos: [] }; }
  try { archiv = (await extras.archiv()).archiv || []; } catch { archiv = []; }
  zeigeMerkliste();
  zeigeArchiv();
  zeigeFunde();
  objektSternSetzen();
}

// Eintrag fürs Archiv aus einem Scout-Fund
function fundEintrag(f) {
  return { id: f.id, url: f.url, titel: f.titel, ort: f.ort, kategorie: f.kategorie, preis: f.preis, flaeche: f.flaeche, bewertung: f.bewertung, anbieter: f.bewertung?.anbieter };
}

// ---------- Ein-Klick-Anfrage ----------
// Mit E-Mail des Anbieters: Mail-App öffnet sich fertig ausgefüllt. Ohne: Kurztext in die Zwischenablage und Anzeige öffnen.
async function anfrageSenden(info, archivEintrag) {
  const p = absenderAktuell();
  if (!p.telefon || !p.email) {
    hinweis("Bitte einmal eure Telefonnummer und E-Mail eintragen – danach geht jede Anfrage mit einem Klick.");
    location.hash = "#konto";
    setTimeout(() => $("abs-telefon")?.focus(), 200);
    return;
  }
  const m = makleranfrage({ anbieter: info.anbieter, titel: info.titel, ort: info.ort, anmieten: info.anmieten }, { titel: info.titel, ort: info.ort, objektart: info.objektart || info.kategorie }, p);
  if (m.empfaenger) {
    location.href = `mailto:${encodeURIComponent(m.empfaenger)}?subject=${encodeURIComponent(m.betreff)}&body=${encodeURIComponent(m.email)}`;
    hinweis(`Mail an ${m.ansprechpartner || m.empfaenger} ist vorbereitet – nur noch auf Senden tippen.`);
  } else {
    try { await navigator.clipboard.writeText(m.kurz); } catch { /* egal */ }
    if (info.url) window.open(info.url, "_blank", "noopener");
    hinweis("Anfrage-Text kopiert. In der Anzeige auf „Nachricht schreiben“ tippen, einfügen, senden.");
  }
  if (archivEintrag) archivieren(archivEintrag, "angefragt");
}

// ---------- Archiv mit Ordnern ----------
const eurK = (v) => (v ? v.toLocaleString("de-DE") + " €" : "–");
// Eine Senkung zählt nur, solange der aktuelle Preis der gesenkte ist
const senkungAktiv = (x) => x.gesenkt && x.preis === x.gesenkt.auf;
function archivZeile(x) {
  const z = document.createElement("div");
  z.className = "zeile";
  z.innerHTML = `<span class="streifen"></span><div style="min-width:0"><a class="titel"></a><div class="meta"></div><div class="meta bewertung"></div></div><div class="rechts"></div>`;
  z.firstChild.classList.add({ gruen: "gruen", gelb: "gelb", rot: "rot" }[x.bewertung?.ampel] || "x");
  const t = z.querySelector(".titel");
  t.textContent = x.titel;
  t.href = x.url || (x.objekt_id ? "#objekt-" + x.objekt_id : "#archiv");
  if (x.url?.startsWith("https://")) { t.target = "_blank"; t.rel = "noopener"; }
  const meta = z.querySelector(".meta");
  meta.append(`${x.kategorie ? x.kategorie + " · " : ""}${x.ort || ""} · `);
  const preis = document.createElement("span");
  preis.className = "zahl";
  preis.textContent = eurK(x.preis);
  meta.append(preis);
  if (senkungAktiv(x)) { const g = document.createElement("span"); g.className = "senkung"; g.textContent = ` ↓ ${String(x.gesenkt.prozent).replace(".", ",")} % (vorher ${eurK(x.gesenkt.von)})`; meta.append(g); }
  meta.append(` · noch ${restTage(x)} Tage${x.status === "offline" ? " · ⚠️ Anzeige nicht mehr online" : ""}`);
  z.querySelector(".bewertung").textContent = x.bewertung?.empfehlung || "";
  if (claudeAnalysen[x.id]) z.children[1].appendChild(claudeBlock(claudeAnalysen[x.id]));
  const r = z.querySelector(".rechts");
  const sel = document.createElement("select");
  sel.className = "klein"; sel.setAttribute("aria-label", "Ordner");
  for (const [id, name] of ORDNER) sel.add(new Option(name, id, false, id === x.ordner));
  sel.onchange = async () => { try { archiv = (await extras.archivOrdner(x.id, sel.value)).archiv; zeigeArchiv(); zeigeFunde(); } catch (e) { fehler(e.message); } };
  r.append(sel);
  if (x.url?.startsWith("https://")) {
    const an = document.createElement("button");
    an.textContent = "Anfrage";
    an.onclick = () => anfrageSenden({ ...x, objektart: x.kategorie }, x);
    r.append(an);
  }
  const del = document.createElement("button");
  del.className = "leise"; del.textContent = "Entfernen";
  del.onclick = async () => {
    if (del.dataset.sicher !== "1") { del.dataset.sicher = "1"; del.textContent = "Wirklich?"; setTimeout(() => { del.dataset.sicher = ""; del.textContent = "Entfernen"; }, 4000); return; }
    try { archiv = (await extras.archivLoeschen(x.id)).archiv; zeigeArchiv(); zeigeFunde(); } catch (e) { fehler(e.message); }
  };
  r.append(del);
  return z;
}
function zeigeArchiv() {
  const box = $("archiv");
  if (!box) return;
  const q = ($("archiv-suche")?.value || "").trim().toLowerCase();
  const passt = (x) => !q || `${x.titel} ${x.ort} ${x.kategorie}`.toLowerCase().includes(q);
  const offen = new Set([...box.querySelectorAll("details[open]")].map((d) => d.dataset.ordner));
  box.innerHTML = "";
  if (speicher.modus !== "gemeinsam") { box.innerHTML = `<p class="hinweis">Zum Archiv bitte unter „Konto“ anmelden.</p>`; return; }
  for (const [id, name] of ORDNER) {
    const liste = archiv.filter((x) => x.ordner === id && passt(x)).sort((a, b) => (b.gesenkt?.d || b.aktualisiert || "").localeCompare(a.gesenkt?.d || a.aktualisiert || ""));
    const d = document.createElement("details");
    d.className = "ordner"; d.dataset.ordner = id;
    d.open = offen.size ? offen.has(id) : id !== "weggelegt" && liste.length > 0;
    const gesenkt = liste.filter(senkungAktiv).length;
    d.innerHTML = `<summary>${name}${gesenkt ? ` <span class="senkung">↓ ${gesenkt}</span>` : ""}<span class="anzahl">${liste.length}</span></summary><div class="liste"></div>`;
    const l = d.querySelector(".liste");
    if (!liste.length) l.innerHTML = `<p class="hinweis">${q ? "Nichts gefunden." : { favoriten: "Mit dem Stern merken.", beobachten: "Top- und Verhandlungs-Funde landen hier automatisch.", angefragt: "Nach einer Anfrage landet das Objekt hier.", weggelegt: "Mit „Weglegen“ aus den Funden hierher." }[id]}</p>`;
    for (const x of liste) l.appendChild(archivZeile(x));
    box.appendChild(d);
  }
}
$("archiv-suche")?.addEventListener("input", zeigeArchiv);

function zeigeMerkliste() {
  const offen = merk.todos.filter((t) => !t.erledigt && (!t.fuer || t.fuer === geraet.name)).length;
  $("todo-zahl").hidden = !offen;
  $("todo-zahl").textContent = offen;
  const tb = $("todos");
  tb.innerHTML = merk.todos.length ? "" : `<p class="hinweis">Keine To-dos. Oben eintragen oder bei einem Objekt „+ To-do“ wählen.</p>`;
  for (const t of [...merk.todos].sort((a, b) => a.erledigt - b.erledigt)) {
    const z = document.createElement("div");
    z.className = "zeile todo" + (t.erledigt ? " erledigt" : "");
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = t.erledigt; cb.setAttribute("aria-label", "Erledigt");
    cb.onchange = async () => { try { merk.todos = (await extras.todo({ aktion: "umschalten", id: t.id, von: geraet.name })).todos; zeigeMerkliste(); } catch (e) { fehler(e.message); } };
    const mitte = document.createElement("div");
    mitte.style.minWidth = "0";
    const titel = document.createElement(t.objekt?.url || t.objekt?.id ? "a" : "span");
    titel.className = "titel"; titel.textContent = t.text;
    if (t.objekt?.id && !t.objekt.url) titel.href = "#objekt-" + t.objekt.id;
    else if (t.objekt?.url) { titel.href = t.objekt.url; titel.target = "_blank"; titel.rel = "noopener"; }
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = [t.fuer ? "für " + t.fuer : "für uns", t.objekt?.titel ? "· " + t.objekt.titel : null, t.von ? "· von " + t.von : null, t.erledigt && t.erledigt_von ? "· erledigt von " + t.erledigt_von : null].filter(Boolean).join(" ");
    mitte.append(titel, meta);
    const x = document.createElement("button");
    x.className = "leise"; x.textContent = "Löschen";
    x.onclick = async () => { try { merk.todos = (await extras.todo({ aktion: "entfernen", id: t.id })).todos; zeigeMerkliste(); } catch (e) { fehler(e.message); } };
    z.append(cb, mitte, x);
    tb.appendChild(z);
  }
}
async function todoAnlegen(text, fuer, objekt) {
  if (speicher.modus !== "gemeinsam") { fehler("Für To-dos bitte unter „Konto“ anmelden."); return false; }
  try { merk.todos = (await extras.todo({ aktion: "neu", text, fuer, von: geraet.name, objekt })).todos; zeigeMerkliste(); return true; }
  catch (e) { fehler(e.message); return false; }
}
$("todo-hinzu").onclick = async () => {
  const text = $("todo-text").value.trim();
  if (!text) return;
  if (await todoAnlegen(text, $("todo-fuer").value, todoObjekt)) {
    $("todo-text").value = "";
    todoObjekt = null;
    $("todo-text").placeholder = "z. B. Makler anrufen, Mieterliste anfordern";
    hinweis("To-do gespeichert.");
  }
};
$("todo-text").addEventListener("keydown", (e) => { if (e.key === "Enter") $("todo-hinzu").click(); });
const objektArchivId = () => idAusUrl(aktuell?.link) || "o" + aktuell?.id;
function objektEintrag() {
  return { id: objektArchivId(), url: aktuell.link || "#objekt-" + aktuell.id, objekt_id: aktuell.id, titel: aktuell.titel, ort: aktuell.daten?.ort || "", kategorie: aktuell.daten?.objektart || "", preis: aktuell.daten?.kaufpreis, flaeche: aktuell.daten?.wohnflaeche_m2, bewertung: { stufe: aktuell.daten?.stufe, ampel: aktuell.daten?.ampel, empfehlung: aktuell.daten?.urteil || aktuell.daten?.empfehlung, max_kaufpreis: aktuell.daten?.verhandlung?.schmerzgrenze }, anbieter: aktuell.eingabe?.anbieter };
}
function objektSternSetzen() {
  if (!aktuell) return;
  const an = istFavorit(objektArchivId());
  $("objekt-stern").textContent = an ? "★ Gemerkt" : "☆ Merken";
  $("objekt-stern").setAttribute("aria-pressed", String(an));
}
$("objekt-stern").onclick = () => {
  if (!aktuell) return;
  sternKnopf(objektEintrag()).click();
};
let todoObjekt = null;
$("objekt-todo").onclick = () => {
  if (!aktuell) return;
  todoObjekt = { id: aktuell.id, titel: aktuell.titel };
  location.hash = "#archiv";
  $("todo-text").placeholder = `To-do zu „${aktuell.titel}“, z. B. Makler anrufen`;
  setTimeout(() => $("todo-text").focus(), 50);
};
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && speicher.modus === "gemeinsam") ladeMerkliste(); });

// Suchprofil im Konto anzeigen
for (const z of profilText()) { const li = document.createElement("li"); li.textContent = z; $("suchprofil")?.appendChild(li); }

annahmenZeigen();
verbinden();
window.__appBereit = true;
