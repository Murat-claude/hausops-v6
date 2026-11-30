// Gemeinsamer Speicher für die Immo-Analyse (Netlify Blobs).
// Geschützt durch einen gemeinsamen Zugangscode (Umgebungsvariable APP_ZUGANG).
//
// GET    /api/start                  -> { apiKey, objekte: [Kurzinfos] }
// PUT    /api/schluessel             -> { apiKey } speichern (für beide Geräte)
// GET    /api/objekte/:id            -> ganzes Objekt (Bericht, Daten, Rechner, Chat)
// PUT    /api/objekte/:id            -> Objekt speichern (ohne Chat; Chat bleibt erhalten)
// DELETE /api/objekte/:id            -> Objekt löschen
// POST   /api/objekte/:id/chat       -> { eintraege: [...] } an den Chat anhängen
// GET    /api/allgemein              -> allgemeiner Chat
// POST   /api/allgemein              -> { eintraege: [...] } anhängen
// GET    /api/profil                 -> Absender für Makleranfragen (für beide gleich)
// PUT    /api/profil                 -> Absender speichern
// GET    /api/archiv                 -> Archiv (ein halbes Jahr, Ordner, Preisverlauf)
// POST   /api/archiv                 -> { eintrag, ordner } anlegen oder zusammenführen
// PUT    /api/archiv/:id             -> { ordner } verschieben
// DELETE /api/archiv/:id             -> entfernen
import { getStore } from "@netlify/blobs";
import { timingSafeEqual, createHash } from "node:crypto";
import { sendePush } from "../../lib/push.mjs";
import { leseKleinanzeigenHtml } from "../../lib/inserat-parse.js";
import { einfuegen, aufraeumen, bereinige } from "../../lib/archiv.mjs";
import { anmietRechnung } from "../../lib/ferien.js";

const MAX_CHAT = 400;

function json(status, daten) {
  return new Response(JSON.stringify(daten), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function codeOk(gegeben, erwartet) {
  if (!erwartet || typeof gegeben !== "string") return false;
  const a = Buffer.from(gegeben);
  const b = Buffer.from(erwartet);
  return a.length === b.length && timingSafeEqual(a, b);
}

const gueltigeId = (id) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

function kurzinfo(o) {
  return {
    id: String(o.id),
    titel: String(o.titel || "Objekt").slice(0, 200),
    datum: o.datum || null,
    ampel: o.daten?.ampel || null,
    autor: o.autor || null,
    link: o.link || null,
  };
}

function bereinigeEintraege(eintraege) {
  if (!Array.isArray(eintraege)) return [];
  return eintraege.slice(0, 20).map((e) => ({
    rolle: e.rolle === "assistant" ? "assistant" : "user",
    text: String(e.text || "").slice(0, 60000),
    autor: String(e.autor || "").slice(0, 40),
    zeit: e.zeit || new Date().toISOString(),
  }));
}

// Claude-Tiefenanalyse: ein geplanter Claude-Lauf holt Kandidaten und speichert seine Analyse.
// Eigener, eingeschränkter Schlüssel (CLAUDE_TOKEN) – kann nur diese zwei Dinge, nicht die ganze App.
const MAX_ANALYSEN = 400;
function bereinigeAnalyse(b = {}) {
  const t = (v, n) => String(v ?? "").slice(0, n);
  const liste = (v, n, m) => (Array.isArray(v) ? v.slice(0, n).map((x) => t(x, m)) : []);
  const zahl = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  return {
    id: t(b.id, 80).replace(/[^\w-]/g, ""), url: t(b.url, 500), titel: t(b.titel, 200),
    note: t(b.note, 3), score: zahl(b.score), urteil: t(b.urteil, 400),
    max_kaufpreis: zahl(b.max_kaufpreis), verhandlungsziel: zahl(b.verhandlungsziel), cf_nach_steuer: zahl(b.cf_nach_steuer),
    gruende: liste(b.gruende, 5, 240), risiken: liste(b.risiken, 5, 240), naechste_schritte: liste(b.naechste_schritte, 5, 240),
    nein_wenn: t(b.nein_wenn, 400), quellen: liste(b.quellen, 12, 300), bericht: t(b.bericht, 20000),
    zeit: new Date().toISOString(),
  };
}
async function claudeRoute(req, store, teile, benachrichtige) {
  const KEY = "claude/analysen";
  if (teile[1] === "kandidaten" && req.method === "GET") {
    // Die besten noch nicht von Claude geprüften Funde der letzten 4 Tage, dazu Favoriten aus dem Archiv
    const funde = (await store.get("funde/liste", { type: "json" })) || [];
    const analysen = (await store.get(KEY, { type: "json" })) || {};
    const archiv = (await store.get("archiv/liste", { type: "json" })) || [];
    const grenze = new Date(Date.now() - 4 * 86400000).toISOString();
    const rang = (f) => (f.gut ? 3 : f.verhandeln ? 2 : 0) + (f.bewertung?.score || 0) / 100;
    const kandidaten = funde.filter((f) => f.bewertung && !analysen[f.id] && (f.gefunden || "") > grenze && (f.gut || f.verhandeln || (f.bewertung.score || 0) >= 50))
      .sort((a, b) => rang(b) - rang(a)).slice(0, 5)
      .map((f) => ({ id: f.id, url: f.url, titel: f.titel, ort: f.ort, kategorie: f.kategorie, preis: f.preis, flaeche: f.flaeche, miete: Boolean(f.miete), app: { stufe: f.bewertung.stufe, empfehlung: f.bewertung.empfehlung, score: f.bewertung.score, cashflow_monat: f.bewertung.cashflow_monat, beste: f.bewertung.beste } }));
    const favoriten = archiv.filter((x) => x.ordner === "favoriten" && x.url?.startsWith("https://") && !analysen[x.id]).slice(0, 2)
      .map((x) => ({ id: x.id, url: x.url, titel: x.titel, ort: x.ort, kategorie: x.kategorie, preis: x.preis, favorit: true }));
    return json(200, { kandidaten: [...favoriten, ...kandidaten].slice(0, 5) });
  }
  if (teile[1] === "analyse" && req.method === "POST") {
    let b; try { b = await req.json(); } catch { b = null; }
    const a = bereinigeAnalyse(b || {});
    if (!a.id || !a.urteil) return json(400, { fehler: "id und urteil fehlen" });
    const analysen = (await store.get(KEY, { type: "json" })) || {};
    analysen[a.id] = a;
    const neueste = Object.fromEntries(Object.entries(analysen).sort((x, y) => (y[1].zeit || "").localeCompare(x[1].zeit || "")).slice(0, MAX_ANALYSEN));
    await store.setJSON(KEY, neueste);
    if (["A+", "A"].includes(a.note)) await benachrichtige({ titel: `🧠 Claude: Note ${a.note} – ${a.titel}`.slice(0, 90), text: a.urteil.slice(0, 160), url: "/#funde" }).catch(() => 0);
    return json(200, { ok: true });
  }
  return json(404, { fehler: "Unbekannte Anfrage" });
}

export function erstelleHandler(store, zugang, benachrichtige = (n) => sendePush(store, n), claudeToken = process.env.CLAUDE_TOKEN) {
  return async (req) => {
    const url = new URL(req.url);
    const teile = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
    const methode = req.method;
    if (teile[0] === "claude" && req.headers.get("x-claude-token")) {
      if (!codeOk(req.headers.get("x-claude-token"), claudeToken)) return json(401, { fehler: "Schlüssel falsch" });
      return claudeRoute(req, store, teile, benachrichtige);
    }
    if (!codeOk(req.headers.get("x-zugang"), zugang)) return json(401, { fehler: "Zugangscode falsch" });
    const body = async () => { try { return await req.json(); } catch { return null; } };

    if (teile[0] === "start" && methode === "GET") {
      const apiKey = (await store.get("einstellungen/apiKey", { type: "text" })) || "";
      const { blobs } = await store.list({ prefix: "objekte/" });
      const objekte = (await Promise.all(blobs.map(async (b) => (await store.getMetadata(b.key))?.metadata || null))).filter(Boolean);
      objekte.sort((a, b) => String(b.datum).localeCompare(String(a.datum)));
      return json(200, { apiKey, objekte });
    }

    if (teile[0] === "schluessel" && methode === "PUT") {
      const b = await body();
      const k = String(b?.apiKey || "").trim();
      if (!k.startsWith("sk-ant-") || k.length > 300) return json(400, { fehler: "Ungültiger Schlüssel" });
      await store.set("einstellungen/apiKey", k);
      return json(200, { ok: true });
    }

    if (teile[0] === "objekte" && teile[1] && gueltigeId(teile[1])) {
      const key = `objekte/${teile[1]}`;
      if (teile[2] === "chat" && methode === "POST") {
        const alt = await store.get(key, { type: "json" });
        if (!alt) return json(404, { fehler: "Objekt nicht gefunden" });
        const neu = bereinigeEintraege((await body())?.eintraege);
        alt.chat = [...(alt.chat || []), ...neu].slice(-MAX_CHAT);
        await store.setJSON(key, alt, { metadata: kurzinfo(alt) });
        const frage = neu.find((e) => e.rolle === "user");
        if (frage) await benachrichtige({ titel: `📝 ${frage.autor || "Partner"}: Notiz zu ${alt.titel || "einem Objekt"}`, text: frage.text.slice(0, 140), url: `/#objekt-${teile[1]}`, ausser: frage.autor }).catch(() => 0);
        return json(200, { chat: alt.chat });
      }
      if (methode === "GET") {
        const o = await store.get(key, { type: "json" });
        return o ? json(200, o) : json(404, { fehler: "Objekt nicht gefunden" });
      }
      if (methode === "PUT") {
        const o = await body();
        if (!o || typeof o !== "object") return json(400, { fehler: "Ungültige Daten" });
        const alt = await store.get(key, { type: "json" });
        const neu = { ...o, id: teile[1], chat: alt?.chat || o.chat || [] };
        const groesse = JSON.stringify(neu).length;
        if (groesse > 4_000_000) return json(413, { fehler: "Objekt zu groß" });
        await store.setJSON(key, neu, { metadata: kurzinfo(neu) });
        if (!alt) {
          const ampel = { gruen: "🟢", gelb: "🟡", rot: "🔴" }[neu.daten?.ampel] || "🏠";
          await benachrichtige({ titel: `${ampel} ${neu.autor || "Partner"} hat ein Objekt analysiert`, text: `${neu.titel}${neu.daten?.empfehlung ? " – " + neu.daten.empfehlung : ""}`.slice(0, 160), url: `/#objekt-${teile[1]}`, ausser: neu.autor }).catch(() => 0);
        }
        return json(200, { ok: true });
      }
      if (methode === "DELETE") {
        await store.delete(key);
        return json(200, { ok: true });
      }
    }

    if (teile[0] === "push" && teile[1] === "abo") {
      const b = await body();
      const endpoint = b?.subscription?.endpoint || b?.endpoint;
      if (!endpoint || !/^https:\/\//.test(endpoint)) return json(400, { fehler: "Ungültiges Abo" });
      const key = "abos/" + createHash("sha256").update(endpoint).digest("hex").slice(0, 24);
      if (methode === "POST") {
        await store.setJSON(key, { subscription: b.subscription, name: String(b.name || "").slice(0, 40), seit: new Date().toISOString() });
        return json(200, { ok: true });
      }
      if (methode === "DELETE") { await store.delete(key); return json(200, { ok: true }); }
    }

    if (teile[0] === "push" && teile[1] === "test" && methode === "POST") {
      const n = await benachrichtige({ titel: "🔔 Benachrichtigungen aktiv", text: "So sehen Meldungen der Immo-Analyse aus.", url: "/" });
      return json(200, { gesendet: n });
    }

    // Kleinanzeigen-Anzeige serverseitig auslesen (nur diese Adresse, kein beliebiger Abruf)
    if (teile[0] === "inserat" && methode === "GET") {
      const ziel = url.searchParams.get("url") || "";
      let u;
      try { u = new URL(ziel); } catch { return json(400, { fehler: "Ungültiger Link" }); }
      if (u.protocol !== "https:" || !/^(www\.)?kleinanzeigen\.de$/.test(u.hostname) || !u.pathname.startsWith("/s-anzeige/")) {
        return json(400, { fehler: "Automatisch auslesen geht nur bei Kleinanzeigen-Anzeigen. Bei anderen Portalen den Text der Anzeige kopieren und einfügen." });
      }
      let html;
      try {
        const r = await fetch(`https://www.kleinanzeigen.de${u.pathname}`, { headers: { "User-Agent": "immo-scout/1.0 (private Objektsuche, wenige Abrufe)", "Accept-Language": "de-DE" } });
        if (!r.ok) return json(502, { fehler: `Anzeige nicht erreichbar (${r.status}). Ist sie noch online?` });
        // Gelöschte Anzeigen leiten auf andere Seiten weiter – dann nichts übernehmen
        const id = (/\/(\d+)-\d+-\d+\/?$/.exec(u.pathname) || [])[1];
        if (id && !new URL(r.url).pathname.includes(`/${id}-`)) return json(404, { fehler: "Diese Anzeige gibt es nicht mehr (Kleinanzeigen leitet weiter). Bitte prüfen, ob der Link stimmt." });
        html = await r.text();
        if (id && !html.includes(`/${id}-`)) return json(404, { fehler: "Diese Anzeige gibt es nicht mehr. Bitte prüfen, ob der Link stimmt." });
      } catch {
        return json(502, { fehler: "Kleinanzeigen ist gerade nicht erreichbar. Bitte den Anzeigentext kopieren und einfügen." });
      }
      const daten = leseKleinanzeigenHtml(html);
      return json(200, { daten: { ...daten, link: `https://www.kleinanzeigen.de${u.pathname}` } });
    }

    // Als "gut" markierte Funde mit den aktuellen Regeln neu bewerten (nach Regeländerungen)
    if (teile[0] === "funde" && teile[1] === "neubewerten" && methode === "POST") {
      const { bewerteDetail } = await import("./scout.mjs");
      const funde = (await store.get("funde/liste", { type: "json" })) || [];
      // In Häppchen (von/anzahl), damit die Funktion unter dem Zeitlimit bleibt
      const von = Math.max(0, parseInt(url.searchParams.get("von") || "0", 10));
      const anzahl = Math.min(10, Math.max(1, parseInt(url.searchParams.get("anzahl") || "8", 10)));
      const alle = funde.filter((f) => f.gut || f.verhandeln || f.bewertung);
      const ziele = alle.slice(von, von + anzahl);
      const ergebnis = [];
      for (const f of ziele) {
        // Mietangebote (Anmieten zur Ferienvermietung) nie mit der Kauf-Rechnung bewerten
        if (f.miete || /mieten/.test(f.kategorie || "")) {
          f.miete = true;
          f.bewertung = anmietRechnung(f);
          f.gut = f.bewertung?.stufe === "top";
          f.verhandeln = ["verhandeln", "pruefen"].includes(f.bewertung?.stufe);
          ergebnis.push({ titel: f.titel, gut: f.gut, verhandeln: f.verhandeln, miete: true });
          continue;
        }
        try {
          const r = await fetch(f.url, { headers: { "User-Agent": "immo-scout/1.0 (private Objektsuche, wenige Abrufe)", "Accept-Language": "de-DE" } });
          if (!r.ok) { ergebnis.push({ titel: f.titel, fehler: r.status }); continue; }
          f.bewertung = bewerteDetail(f, await r.text());
          f.gut = f.bewertung?.stufe === "top";
          f.verhandeln = ["verhandeln", "pruefen"].includes(f.bewertung?.stufe);
          ergebnis.push({ titel: f.titel, gut: f.gut, verhandeln: f.verhandeln, ampel: f.bewertung?.ampel });
        } catch (e) { ergebnis.push({ titel: f.titel, fehler: e.message }); }
        await new Promise((ok) => setTimeout(ok, 300));
      }
      await store.setJSON("funde/liste", funde);
      return json(200, { ergebnis, gesamt: alle.length, naechste: von + anzahl < alle.length ? von + anzahl : null });
    }

    if (teile[0] === "funde" && methode === "GET") {
      const funde = (await store.get("funde/liste", { type: "json" })) || [];
      const status = await store.get("scout/status", { type: "json" });
      const claude = (await store.get("claude/analysen", { type: "json" })) || {};
      return json(200, { funde, status, claude });
    }

    // ---------- Merkliste: Favoriten und To-dos (gemeinsam) ----------
    if (teile[0] === "merkliste" && methode === "GET") {
      const favoriten = (await store.get("merkliste/favoriten", { type: "json" })) || [];
      const todos = (await store.get("merkliste/todos", { type: "json" })) || [];
      return json(200, { favoriten, todos });
    }
    if (teile[0] === "favoriten" && methode === "POST") {
      const b = (await body()) || {};
      const e = b.eintrag || {};
      const id = String(e.id || "").slice(0, 80);
      if (!id) return json(400, { fehler: "Eintrag fehlt" });
      let liste = (await store.get("merkliste/favoriten", { type: "json" })) || [];
      liste = liste.filter((x) => x.id !== id);
      if (b.aktion !== "entfernen") {
        liste.unshift({
          id, art: e.art === "objekt" ? "objekt" : "fund",
          titel: String(e.titel || "").slice(0, 200), url: String(e.url || "").slice(0, 500),
          preis_text: String(e.preis_text || "").slice(0, 40), ort: String(e.ort || "").slice(0, 80),
          info: String(e.info || "").slice(0, 200), ampel: e.ampel || null,
          von: String(e.von || "").slice(0, 40), zeit: new Date().toISOString(),
        });
        await benachrichtige({ titel: `⭐ ${e.von || "Partner"} hat einen Favoriten gemerkt`, text: `${e.titel || ""}${e.preis_text ? " · " + e.preis_text : ""}`.slice(0, 160), url: "/#merkliste", ausser: e.von }).catch(() => 0);
      }
      await store.setJSON("merkliste/favoriten", liste.slice(0, 300));
      return json(200, { favoriten: liste });
    }
    if (teile[0] === "todos" && methode === "POST") {
      const b = (await body()) || {};
      let liste = (await store.get("merkliste/todos", { type: "json" })) || [];
      if (b.aktion === "neu") {
        const text = String(b.text || "").trim().slice(0, 300);
        if (!text) return json(400, { fehler: "Text fehlt" });
        const t = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text, fuer: String(b.fuer || "").slice(0, 40), von: String(b.von || "").slice(0, 40), objekt: b.objekt ? { id: String(b.objekt.id).slice(0, 80), titel: String(b.objekt.titel || "").slice(0, 120), url: String(b.objekt.url || "").slice(0, 500) } : null, faellig: b.faellig || null, erledigt: false, zeit: new Date().toISOString() };
        liste.unshift(t);
        if (t.fuer && t.fuer !== t.von) await benachrichtige({ titel: `✅ Neues To-do von ${t.von || "Partner"}`, text: t.text.slice(0, 160), url: "/#merkliste", ausser: t.von }).catch(() => 0);
      } else if (b.aktion === "umschalten") {
        liste = liste.map((t) => (t.id === b.id ? { ...t, erledigt: !t.erledigt, erledigt_von: b.von || null } : t));
      } else if (b.aktion === "entfernen") {
        liste = liste.filter((t) => t.id !== b.id);
      } else return json(400, { fehler: "Unbekannte Aktion" });
      await store.setJSON("merkliste/todos", liste.slice(0, 500));
      return json(200, { todos: liste });
    }

    // ---------- Absender (gemeinsam für beide) ----------
    if (teile[0] === "profil") {
      if (methode === "GET") return json(200, { profil: (await store.get("profil/absender", { type: "json" })) || {} });
      if (methode === "PUT") {
        const b = (await body()) || {};
        const profil = Object.fromEntries(["name", "telefon", "email", "ort"].map((k) => [k, String(b[k] ?? "").trim().slice(0, 120)]));
        await store.setJSON("profil/absender", profil);
        return json(200, { profil });
      }
    }

    // ---------- Archiv ----------
    if (teile[0] === "archiv") {
      const KEY = "archiv/liste";
      let liste = aufraeumen((await store.get(KEY, { type: "json" })) || []);
      if (methode === "GET") {
        // Einmalig: alte Favoriten ins Archiv übernehmen
        if (!(await store.get("archiv/migriert"))) {
          const fav = (await store.get("merkliste/favoriten", { type: "json" })) || [];
          for (const f of fav) {
            const id = f.art === "objekt" ? f.id : undefined;
            liste = einfuegen(liste, { ...f, id, url: f.art === "objekt" ? "#objekt-" + String(f.id).replace(/^o/, "") : f.url, preis: parseInt(String(f.preis_text || "").replace(/\D/g, ""), 10) || null }, "favoriten").liste;
          }
          await store.setJSON(KEY, liste);
          await store.set("archiv/migriert", "1");
        }
        return json(200, { archiv: liste });
      }
      if (methode === "POST") {
        const b = (await body()) || {};
        const r = einfuegen(liste, b.eintrag || {}, b.ordner);
        if (!r.eintrag) return json(400, { fehler: "Eintrag unvollständig" });
        await store.setJSON(KEY, r.liste.slice(0, 1500));
        if (b.ordner === "favoriten" && b.eintrag?.von) await benachrichtige({ titel: `⭐ ${b.eintrag.von} hat einen Favoriten gemerkt`, text: `${r.eintrag.titel}${r.eintrag.preis ? " · " + r.eintrag.preis.toLocaleString("de-DE") + " €" : ""}`.slice(0, 160), url: "/#archiv", ausser: b.eintrag.von }).catch(() => 0);
        return json(200, { archiv: r.liste, eintrag: r.eintrag });
      }
      if (teile[1] && gueltigeId(teile[1]) && methode === "PUT") {
        const b = (await body()) || {};
        const alt = liste.find((x) => x.id === teile[1]);
        if (!alt || !bereinige({ id: alt.id }, b.ordner)) return json(404, { fehler: "Nicht im Archiv" });
        liste = einfuegen(liste, alt, b.ordner).liste;
        await store.setJSON(KEY, liste);
        return json(200, { archiv: liste });
      }
      if (teile[1] && gueltigeId(teile[1]) && methode === "DELETE") {
        liste = liste.filter((x) => x.id !== teile[1]);
        await store.setJSON(KEY, liste);
        return json(200, { archiv: liste });
      }
    }

    if (teile[0] === "allgemein") {
      const key = "chat/allgemein";
      const chat = (await store.get(key, { type: "json" })) || [];
      if (methode === "GET") return json(200, { chat });
      if (methode === "POST") {
        const neu = [...chat, ...bereinigeEintraege((await body())?.eintraege)].slice(-MAX_CHAT);
        await store.setJSON(key, neu);
        return json(200, { chat: neu });
      }
    }

    return json(404, { fehler: "Unbekannte Anfrage" });
  };
}

export default async (req) => erstelleHandler(getStore({ name: "immo", consistency: "strong" }), process.env.APP_ZUGANG)(req);

export const config = { path: "/api/*" };
