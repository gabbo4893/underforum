// Under AI — Vercel Serverless Function per UnderForum.
// Riceve { question, contextPosts } dal frontend e risponde usando SOLO
// i contenuti del forum passati in contextPosts. La chiave API resta solo
// come variabile d'ambiente GEMINI_API_KEY su Vercel: MAI scriverla qui
// dentro, nel frontend o su GitHub.

const MODELS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"];

function cleanText(value, max) {
  const s = typeof value === "string" ? value : "";
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function readBody(req) {
  return new Promise((resolve) => {
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === "string") {
        try { resolve(JSON.parse(req.body)); return; } catch (e) { resolve({}); return; }
      }
      resolve(req.body);
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try { resolve(JSON.parse(raw || "{}")); } catch (e) { resolve({}); }
    });
  });
}

function forumContextText(contextPosts) {
  if (!Array.isArray(contextPosts) || contextPosts.length === 0) {
    return "Nessun post pertinente trovato nel forum per questa domanda.";
  }
  return contextPosts.map((p, i) => {
    const comments = (Array.isArray(p.comments) ? p.comments : []).map((c) => {
      const who = c.author ? c.author : "anonimo";
      return "  - " + who + (c.solution ? " (risposta segnata come Soluzione)" : "") + ": " + cleanText(c.text, 300);
    }).join("\n");
    return (
      (i + 1) + ". Titolo: " + cleanText(p.title, 150) +
      " | Categoria: " + cleanText(p.category, 40) +
      " | Autore: " + (p.author || "anonimo") + "\n" +
      "   Testo: " + cleanText(p.body, 600) +
      (comments ? "\n   Commenti:\n" + comments : "\n   Commenti: nessuno")
    );
  }).join("\n\n");
}

const NOT_FOUND_ANSWER = "Nel forum non ho trovato niente su questo argomento. Apri un nuovo post nel forum per chiedere alla comunità.";

// Filtro contenuti offensivi: Under AI non usa mai post/commenti che
// contengono una di queste parole (titolo, corpo, tag, testo del
// commento o nickname dell'autore). Stessa lista del frontend: se un
// contenuto offensivo arrivasse qui (client vecchio o richiesta
// diretta), viene scartato lo stesso. La segnalazione all'admin la fa
// il frontend (reporter "Under AI").
const OFFENSIVE_WORDS = ["bastarda", "bastardo", "cazzi", "cazzo", "checca", "cogliona", "coglione", "coglioni", "cretino", "deficiente", "fanculo", "fottiti", "frocio", "idiota", "imbecille", "merda", "minchia", "negro", "porca", "porco", "puttana", "stronza", "stronzo", "terrone", "troia", "vaffanculo"];
function isOffensiveText(s) {
  if (!s) return false;
  const t = " " + String(s).toLowerCase().replace(/[^a-zàèéìòù0-9]+/g, " ") + " ";
  return OFFENSIVE_WORDS.some((w) => t.indexOf(" " + w + " ") !== -1);
}
function isOffensiveNick(nick) {
  if (!nick) return false;
  const t = String(nick).toLowerCase();
  return OFFENSIVE_WORDS.some((w) => t.indexOf(w) !== -1);
}
// Restituisce null se il post è offensivo, altrimenti il post con i
// commenti offensivi tolti (così non vengono mai citati).
function stripOffensive(p) {
  if (!p || typeof p !== "object") return null;
  if (isOffensiveNick(p.author) || isOffensiveText(p.title) || isOffensiveText(p.body)) return null;
  if (Array.isArray(p.tags) && p.tags.some((t) => isOffensiveText(t))) return null;
  const comments = (Array.isArray(p.comments) ? p.comments : []).filter((c) =>
    !isOffensiveNick(c.author) && !isOffensiveText(c.text));
  return Object.assign({}, p, { comments });
}

// Il frontend manda già solo i post pertinenti (max 3, con punteggio).
// Difesa in più per client vecchi o richieste dirette: scarta i post con
// punteggio troppo basso e taglia comunque a 3. Se non resta niente,
// la risposta è "non ho trovato niente", mai post a caso. Soglia 5, non
// 10: le domande corte (es. "muffa a casa") mandano post con punteggio
// tra 5 e 10, selezionati dal frontend con sinonimo + categoria.
function filterContextPosts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(stripOffensive).filter((p) => {
    if (!p) return false;
    if (typeof p.score === "number" && p.score < 5) return false;
    return true;
  }).slice(0, 3);
}
function usedIds(contextPosts) {
  return contextPosts.map((p) => String(p.id));
}

// Post correlati mandati dal frontend (campo relatedPosts, separato dagli
// esatti): al massimo 2, con punteggio più basso e un motivo
// (reason, es. 'parla di "corona"' oppure 'un commento parla di
// "corona"') e, se il collegamento sta in un commento, il suo id
// (relatedCommentId). Difesa per client vecchi o richieste dirette.
function filterRelatedPosts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(stripOffensive).filter((p) => {
    if (!p || !p.title) return false;
    if (typeof p.score === "number" && p.score < 3) return false;
    if (!p.reason || typeof p.reason !== "string") return false;
    return true;
  }).slice(0, 2);
}

// Risposta di suggerimento: nessun post esatto, ma ci sono correlati.
// Dice che sull'argomento chiesto non c'è niente e suggerisce i
// correlati, citando il commento quando il collegamento sta lì dentro
// (es. un commento che parla della corona in un post sulla moto).
function relatedAnswer(question, relatedPosts) {
  const lines = relatedPosts.slice(0, 2).map((p) => {
    const who = p.author ? p.author : "anonimo";
    const comments = Array.isArray(p.comments) ? p.comments : [];
    const matched = p.relatedCommentId
      ? comments.find((c) => String(c.id) === String(p.relatedCommentId))
      : null;
    const head = "Nel post '" + cleanText(p.title, 150) + "' di " + who +
      " (" + cleanText(p.category, 40) + ")";
    if (matched) {
      return "• " + head + ", un commento di " + (matched.author || "anonimo") + " dice: " +
        cleanText(matched.text, 400) +
        "\n  Potrebbe esserti utile perché " + cleanText(p.reason, 120) + ".";
    }
    const sol = comments.find((c) => c.solution);
    const best = sol || comments[0];
    let line = "• " + head + ": " + cleanText(p.body, 300);
    if (best) {
      line += "\n  " + (sol ? "Risposta segnata come Soluzione da " : "Risposta di ") +
        (best.author || "anonimo") + ": " + cleanText(best.text, 300);
    }
    line += "\n  Potrebbe esserti utile perché " + cleanText(p.reason, 120) + ".";
    return line;
  });
  return "Su \"" + cleanText(question, 200) + "\" non ho trovato nessun post nel forum, " +
    "però forse qua puoi trovare qualcosa di utile:\n\n" + lines.join("\n\n") +
    "\n\nSe non ti basta, apri un nuovo post nel forum per chiedere alla comunità.";
}

// Risposta senza AI generativa: riassume solo i post del forum trovati,
// citandoli. Serve quando Gemini non è disponibile (es. piano gratuito
// non attivo per il progetto): Under AI resta utile e non inventa nulla.
// Per ogni post cita la risposta migliore dei commenti (la Soluzione se
// c'è, altrimenti il primo commento, già ordinato per Soluzione/voti):
// prima il corpo veniva citato da solo, quindi se il post era solo una
// domanda la "risposta" ripeteva la domanda. Se un post non ha commenti,
// lo dice chiaramente invece di presentarlo come risposta.
function localAnswer(contextPosts) {
  if (!Array.isArray(contextPosts) || contextPosts.length === 0) return null;
  const lines = contextPosts.slice(0, 3).map((p) => {
    const who = p.author ? p.author : "anonimo";
    const comments = Array.isArray(p.comments) ? p.comments : [];
    const sol = comments.find((c) => c.solution);
    const best = sol || comments[0];
    const head = "Nel post '" + cleanText(p.title, 150) + "' di " + who + " (" + cleanText(p.category, 40) + "): ";
    if (!best) {
      return head + cleanText(p.body, 400) +
        "\nIn questo post c'è solo la domanda, ancora senza risposta nel forum.";
    }
    const label = sol
      ? "Risposta segnata come Soluzione da " + (best.author || "anonimo")
      : "Risposta di " + (best.author || "anonimo");
    return head + cleanText(p.body, 250) + "\n" + label + ": " + cleanText(best.text, 400);
  });
  const allUnanswered = contextPosts.slice(0, 3).every((p) => !(Array.isArray(p.comments) && p.comments.length));
  const tail = allUnanswered
    ? "\n\nPer ora nessuno ha ancora risposto a queste domande nel forum: se sai la risposta, apri il post e rispondi tu, oppure apri un nuovo post per chiedere alla comunità."
    : "\n\nSe vuoi altri dettagli, apri il post dal forum e leggi i commenti.";
  return "Ecco cosa ho trovato nel forum:\n\n" + lines.join("\n\n") + tail;
}

async function callModel(model, apiKey, prompt) {
  // Le chiavi nuove di AI Studio (formato AQ...) vanno mandate come header
  // x-goog-api-key, non come ?key= in URL (quello valeva per le vecchie AIza...).
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    model + ":generateContent";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 900 },
    }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Metodo non consentito." });
    return;
  }

  const body = await readBody(req);
  const question = cleanText(body.question, 1000).trim();
  if (!question) {
    res.status(400).json({ error: "Scrivi una domanda prima di inviare." });
    return;
  }

  // Nessun post esatto: se ci sono correlati, suggeriscili (senza
  // chiamare Gemini e senza lamentarsi della chiave); se non c'è
  // nemmeno un correlato, la risposta è "non ho trovato niente", con
  // zero fonti: non ha senso chiedere al modello di rispondere dal nulla.
  const contextPosts = filterContextPosts(body.contextPosts);
  const relatedPosts = filterRelatedPosts(body.relatedPosts);
  if (contextPosts.length === 0) {
    if (relatedPosts.length > 0) {
      res.status(200).json({
        answer: relatedAnswer(question, relatedPosts),
        used: usedIds(relatedPosts),
      });
      return;
    }
    res.status(200).json({ answer: NOT_FOUND_ANSWER, used: [] });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(503).json({
      error: "Under AI non è ancora attiva: manca la chiave su Vercel. " +
        "Aggiungi la variabile d'ambiente GEMINI_API_KEY nelle impostazioni del progetto su Vercel e ripubblica.",
    });
    return;
  }

  const contextText = forumContextText(contextPosts);

  const prompt =
    "Sei Under AI, l'assistente del forum UnderForum. Rispondi sempre in italiano, in modo chiaro e breve (al massimo 6-8 frasi).\n\n" +
    "REGOLA FONDAMENTALE: rispondi SOLO in base ai contenuti del forum riportati qui sotto. " +
    "Usa solo quello che c'è scritto nei post e nei commenti, e cita solo i post elencati qui sotto, con titolo e autore (es. \"come dice SaraByte nel post 'Il PC si accende ma lo schermo resta nero'\"). " +
    "Non inventare post, autori o risposte che non esistono nei contenuti forniti.\n\n" +
    "Se un post non ha commenti, è solo una domanda ancora senza risposta: dillo chiaramente e non presentare la domanda come se fosse la risposta. " +
    "Se invece un commento è segnato come Soluzione, quella è la risposta da riportare.\n\n" +
    "Se nei contenuti del forum non c'è niente di utile per rispondere alla domanda, NON usare la tua conoscenza generale e NON inventare una risposta: " +
    "dillo chiaramente con una frase tipo \"Nel forum non ho trovato niente su questo argomento\" e suggerisci all'utente di aprire un nuovo post nel forum per chiedere alla comunità.\n\n" +
    "Non dire mai di essere un modello di un'altra azienda e non nominare mai il fornitore del modello: sei solo Under AI, l'assistente di UnderForum.\n\n" +
    "CONTENUTI DEL FORUM:\n" + contextText + "\n\n" +
    "DOMANDA DELL'UTENTE:\n" + question;

  let lastError = null;
  for (const model of MODELS) {
    try {
      const { status, data } = await callModel(model, apiKey, prompt);
      if (status === 404) { lastError = { status, data }; continue; } // modello non disponibile: prova il successivo
      if (status === 400 || status === 403) {
        const detail = data && data.error && data.error.message ? data.error.message : "";
        // Piano gratuito non disponibile per questo progetto Google: invece
        // di dare errore, rispondi con i post del forum (senza inventare).
        if (detail.indexOf("free tier is not available") !== -1) {
          const ans = localAnswer(contextPosts);
          if (ans) { res.status(200).json({ answer: ans, used: usedIds(contextPosts) }); return; }
          res.status(200).json({ answer: NOT_FOUND_ANSWER, used: [] });
          return;
        }
        res.status(502).json({
          error: "La chiave di Under AI non sembra valida o non ha i permessi giusti. Controlla la variabile GEMINI_API_KEY su Vercel. (Google " + status + ": " + detail + ")",
        });
        return;
      }
      if (status === 429) {
        res.status(502).json({
          error: "Under AI è un po' occupata in questo momento, riprova tra qualche minuto.",
        });
        return;
      }
      if (status < 200 || status >= 300) {
        lastError = { status, data };
        continue;
      }
      const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
      const answer = parts.map((part) => part.text || "").join("").trim();
      if (!answer) {
        res.status(502).json({ error: "Under AI non è riuscita a formulare una risposta, riprova con una domanda diversa." });
        return;
      }
      res.status(200).json({ answer, used: usedIds(contextPosts) });
      return;
    } catch (e) {
      lastError = e;
    }
  }

  // Se Gemini non risponde per qualsiasi motivo ma abbiamo post del forum,
  // rispondi comunque con quelli invece di dare errore.
  const fallback = localAnswer(contextPosts);
  if (fallback) { res.status(200).json({ answer: fallback, used: usedIds(contextPosts) }); return; }
  console.error("Under AI error:", lastError && lastError.message ? lastError.message : lastError);
  res.status(502).json({
    error: "Non sono riuscito a contattare Under AI, riprova tra poco.",
  });
};
