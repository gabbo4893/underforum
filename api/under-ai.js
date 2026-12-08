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

// Risposta senza AI generativa: riassume solo i post del forum trovati,
// citandoli. Serve quando Gemini non è disponibile (es. piano gratuito
// non attivo per il progetto): Under AI resta utile e non inventa nulla.
function localAnswer(contextPosts) {
  if (!Array.isArray(contextPosts) || contextPosts.length === 0) return null;
  const lines = contextPosts.slice(0, 3).map((p) => {
    const who = p.author ? p.author : "anonimo";
    const sol = (Array.isArray(p.comments) ? p.comments : []).find((c) => c.solution);
    const extra = sol ? "\nRisposta segnata come Soluzione da " + (sol.author || "anonimo") + ": " + cleanText(sol.text, 300) : "";
    return "Nel post '" + cleanText(p.title, 150) + "' di " + who + " (" + cleanText(p.category, 40) + "): " + cleanText(p.body, 400) + extra;
  });
  return "Ecco cosa ho trovato nel forum:\n\n" + lines.join("\n\n") +
    "\n\nSe vuoi altri dettagli, apri il post dal forum e leggi i commenti.";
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

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(503).json({
      error: "Under AI non è ancora attiva: manca la chiave su Vercel. " +
        "Aggiungi la variabile d'ambiente GEMINI_API_KEY nelle impostazioni del progetto su Vercel e ripubblica.",
    });
    return;
  }

  const contextPosts = Array.isArray(body.contextPosts) ? body.contextPosts.slice(0, 8) : [];
  const contextText = forumContextText(contextPosts);

  const prompt =
    "Sei Under AI, l'assistente del forum UnderForum. Rispondi sempre in italiano, in modo chiaro e breve (al massimo 6-8 frasi).\n\n" +
    "REGOLA FONDAMENTALE: rispondi SOLO in base ai contenuti del forum riportati qui sotto. " +
    "Usa solo quello che c'è scritto nei post e nei commenti, e cita i post usati con titolo e autore (es. \"come dice SaraByte nel post 'Il PC si accende ma lo schermo resta nero'\"). " +
    "Non inventare post, autori o risposte che non esistono nei contenuti forniti.\n\n" +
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
          if (ans) { res.status(200).json({ answer: ans }); return; }
          res.status(200).json({ answer: "Nel forum non ho trovato niente su questo argomento. Apri un nuovo post nel forum per chiedere alla comunità." });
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
      res.status(200).json({ answer });
      return;
    } catch (e) {
      lastError = e;
    }
  }

  // Se Gemini non risponde per qualsiasi motivo ma abbiamo post del forum,
  // rispondi comunque con quelli invece di dare errore.
  const fallback = localAnswer(contextPosts);
  if (fallback) { res.status(200).json({ answer: fallback }); return; }
  console.error("Under AI error:", lastError && lastError.message ? lastError.message : lastError);
  res.status(502).json({
    error: "Non sono riuscito a contattare Under AI, riprova tra poco.",
  });
};
