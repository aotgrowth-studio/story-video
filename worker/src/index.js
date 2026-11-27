// Story-to-video bot. Telegram in, script + images in Cloudflare, video built by GitHub Actions.
const TG = (env, m) => `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${m}`;

async function tg(env, method, body) {
  const r = await fetch(TG(env, method), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}
const say = (env, chat, text) => tg(env, "sendMessage", { chat_id: chat, text });

async function sendPhoto(env, chat, bytes, caption) {
  const f = new FormData();
  f.append("chat_id", String(chat));
  f.append("caption", caption.slice(0, 1000));
  f.append("photo", new Blob([bytes], { type: "image/jpeg" }), "scene.jpg");
  return (await fetch(TG(env, "sendPhoto"), { method: "POST", body: f })).json();
}

// ---------- brain: Gemini -> Groq -> OpenRouter -> Workers AI ----------
async function brain(env, prompt) {
  const errs = [];
  const tries = [];
  if (env.GEMINI_KEY) tries.push(async () => {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${env.GEMINI_KEY}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } }) });
    const j = await r.json(); return j.candidates[0].content.parts[0].text; });
  if (env.GROQ_KEY) tries.push(async () => {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_KEY}` },
      body: JSON.stringify({ model: "llama-3.3-70b-versatile", response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] }) });
    const j = await r.json(); return j.choices[0].message.content; });
  if (env.OPENROUTER_KEY) tries.push(async () => {
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.OPENROUTER_KEY}` },
      body: JSON.stringify({ model: "meta-llama/llama-3.3-70b-instruct:free", messages: [{ role: "user", content: prompt }] }) });
    const j = await r.json(); return j.choices[0].message.content; });
  tries.push(async () => {
    const j = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: prompt }], max_tokens: 6000 });
    return j.response; });
  for (const t of tries) {
    try { const txt = await t(); if (txt && typeof txt === 'object') return txt; const m = String(txt).match(/\{[\s\S]*\}/); if (!m) throw new Error('no json: ' + JSON.stringify(txt).slice(0, 150)); return JSON.parse(m[0]); }
    catch (e) { errs.push(String(e).slice(0, 80)); }
  }
  throw new Error("all brains failed: " + errs.join(" | "));
}

// ---------- story research (Wikipedia, free, no key) ----------
async function research(topic) {
  try {
    const s = await (await fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(topic)}&format=json&srlimit=1`)).json();
    const title = s.query.search[0].title;
    const e = await (await fetch(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&exsectionformat=plain&titles=${encodeURIComponent(title)}&format=json&exchars=6000`)).json();
    const page = Object.values(e.query.pages)[0];
    return { title, text: page.extract || "" };
  } catch { return { title: topic, text: "" }; }
}

const CAMS = ["wide establishing shot, the hero small in the frame", "medium shot of the hero doing the action", "close-up on the most important object or detail of the scene", "dramatic low angle shot from a different side"];
const STYLE = "cartoon man from the reference image with big round white head, two small black dot eyes, no mouth, thick black outline, dark grey trench coat and black scarf, in a dark moody painted horror scene, polished digital painting, cinematic, no text, no letters";
function scriptPrompt(topic, src, lines, prev, part, parts) {
  return `You write narrated story videos in second person ("you"), hook in the first 3 seconds, a cliffhanger at the end of the part. Topic: "${topic}". This is part ${part} of ${parts}.
${prev ? "Story so far: " + prev + "\nContinue from there, do not repeat." : ""}
Facts (${src.title}):\n${src.text}\n
Write exactly ${lines} narration lines. Each line is one spoken sentence of 10 to 14 words. Each line has a "scene": ONE concrete picture of exactly what that sentence says, 25 to 35 words, in English: the place, what the hero is doing, the key objects or other people, the light and mood. It must be understandable without the other lines (name the place and objects every time). Never write sounds, music or feelings only. No text in the image, no real person names.
Return ONLY JSON: {"title": str, "summary": str (3 sentences of the story so far including this part), "lines": [{"narration": str, "scene": str}]}`;
}


const LEGENDS = ["Bloody Mary (folklore)","Slender Man","La Llorona","Jersey Devil","Wendigo","Mothman","Black Shuck","Headless Horseman","Banshee","Baba Yaga","Kuchisake-onna","Aokigahara","Hook Man urban legend","Resurrection Mary","Mary Celeste","Winchester Mystery House","Bell Witch","Flatwoods Monster","Skinwalker","Dyatlov Pass incident","Lady in White (ghost)","Phantom hitchhiker","Chupacabra","Ouija","Roanoke Colony"];
async function pickStory(env, genre) {
  const used = (await env.KV.get("used", "json")) || [];
  const g = /horror|scary|creepy|ghost|nosleep/i.test(genre) ? "nosleep" : "shortscarystories";
  try {
    const r = await fetch(`https://www.reddit.com/r/${g}/top/.rss?t=week&limit=15`, { headers: { "user-agent": "story-video-bot/1.0" } });
    if (r.ok) {
      const x = await r.text();
      const items = [...x.matchAll(/<entry>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link href="([^"]+)"[\s\S]*?<content[^>]*>([\s\S]*?)<\/content>/g)];
      for (const m of items) {
        if (used.includes(m[2])) continue;
        const text = m[3].replace(/&lt;[^&]*?&gt;/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/\s+/g, " ").slice(0, 4000);
        used.push(m[2]); await env.KV.put("used", JSON.stringify(used.slice(-200)));
        return { title: m[1].trim(), text, source: "Reddit r/" + g + " top of the week", link: m[2] };
      }
    }
  } catch (e) {}
  const pool = LEGENDS.filter(l => !used.includes(l));
  const t = (pool.length ? pool : LEGENDS)[Math.floor(Math.random() * (pool.length || LEGENDS.length))];
  used.push(t); await env.KV.put("used", JSON.stringify(used.slice(-200)));
  const src = await research(t);
  return { title: t, text: src.text, source: "Wikipedia legend list (Reddit not reachable)" };
}

// ---------- job pipeline, one slice per cron tick ----------
async function tick(env) {
  const list = await env.KV.list({ prefix: "job:" });
  for (const k of list.keys) {
    const job = await env.KV.get(k.name, "json");
    if (!job || job.state === "done" || job.state === "failed") continue;
    if (job.sleepUntil && Date.now() < job.sleepUntil) continue;
    job.sleepUntil = 0;
    try { await step(env, job); } catch (e) {
      job.fails = (job.fails || 0) + 1; job.err = String(e).slice(0, 200);
      if (job.fails >= 8) { job.state = "failed"; await say(env, job.chat, `Stopped: ${job.err}. Progress is saved.`); }
    }
    await env.KV.put(k.name, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 14 });
    return;
  }
}

async function step(env, job) {
  const key = job.id + "p" + (job.part || 1);
  if (job.state === "new") {
    if (job.auto && !job.src) { const st = await pickStory(env, job.topic); job.src = { title: st.title, text: st.text }; job.topic = st.title; job.source = st.source; await say(env, job.chat, `I picked: ${st.title} (from ${st.source}). Writing the script in my own words.`); }
    const src = job.src || (job.src = await research(job.topic));
    const lines = job.preview ? 1 : Math.max(2, Math.round((job.minutes || 1) * 12));
    const s = await brain(env, scriptPrompt(job.topic, { title: src.title, text: (src.text || "").slice(0, 4000) }, lines, job.prev || "", job.part || 1, job.parts || 1));
    const L = (s.lines || []).slice(0, lines).map(l => ({ narration: l.narration, shots: CAMS.map(c => (l.scene || l.narration) + ", " + c) }));
    if (!L.length) throw new Error("empty script");
    job.title = s.title; job.summary = s.summary || ""; job.nlines = L.length; job.images = 0;
    await env.KV.put(`script:${key}`, JSON.stringify(L), { expirationTtl: 604800 });
    job.shots = L.flatMap(l => l.shots); job.state = "images";
    await say(env, job.chat, `Script ready: ${job.title} (part ${job.part || 1} of ${job.parts || 1}). Making ${job.shots.length} images.`);
    return;
  }
  if (job.state === "images") {
    const ref = await env.KV.get("ref:char", "arrayBuffer");
    const t0 = Date.now();
    while (job.images < job.shots.length && Date.now() - t0 < 24000) {
      const i = job.images;
      let bin;
      try { bin = await klein(env, "Scene to draw: " + job.shots[i] + ". The scene and setting fill the image. Draw the hero as the " + STYLE, 768, 432, ref ? [ref] : []); }
      catch (e) {
        if (/3030|flagged/i.test(String(e))) {
          const tries = [["Cartoon illustration, calm mysterious scene: " + job.shots[i].replace(/blood|kill|dead|death|corpse|murder|knife|gore|naked|scream\w*/gi, "shadow") + ". Draw the hero as the " + STYLE, ref ? [ref] : []], ["Cartoon illustration of a mysterious old street at night, moody lighting, a lone figure in a grey trench coat, white round head, dot eyes", []]];
          bin = null;
          for (const [pr, rf] of tries) { try { bin = await klein(env, pr, 768, 432, rf); break; } catch (e2) {} }
          if (!bin) throw e;
        } else
        if (/neuron|limit|quota|4006|capacity/i.test(String(e))) {
          const d = new Date(); d.setUTCHours(24, 5, 0, 0); job.sleepUntil = d.getTime();
          await say(env, job.chat, `Daily free image limit reached at ${job.images} of ${job.shots.length}. Continuing automatically after the reset.`);
          return;
        } else throw e;
      }
      await env.KV.put(`img:${key}:${i}`, bin, { expirationTtl: 60 * 60 * 24 * 7 });
      if (job.preview) await sendPhoto(env, job.chat, bin, `Scene ${i + 1}`);
      job.images++;
    }
    if (job.images >= job.shots.length) job.state = job.preview ? "done" : "assemble";
    return;
  }
  if (job.state === "assemble") {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, { method: "POST",
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "story-video-bot" },
      body: JSON.stringify({ event_type: "assemble", client_payload: { id: key, chat: String(job.chat), base: env.PUBLIC_URL } }) });
    if (!r.ok) throw new Error("github dispatch " + r.status);
    await say(env, job.chat, `Part ${job.part || 1} images done. Building the video, a few minutes.`);
    if ((job.part || 1) < (job.parts || 1)) { job.prev = job.summary; job.part = (job.part || 1) + 1; job.state = "new"; }
    else job.state = "done";
  }
}

async function klein(env, prompt, w, h, refs) {
  const form = new FormData();
  form.append("prompt", prompt); form.append("width", String(w)); form.append("height", String(h));
  (refs || []).forEach((b, i) => form.append("input_image_" + i, new Blob([b], { type: "image/jpeg" })));
  const rq = new Request("http://dummy", { method: "POST", body: form });
  const r = await env.AI.run("@cf/black-forest-labs/flux-2-klein-4b", { multipart: { body: rq.body, contentType: rq.headers.get("content-type") } });
  return Uint8Array.from(atob(r.image), c => c.charCodeAt(0));
}

// ---------- HTTP ----------
export default {
  async scheduled(_e, env, ctx) { ctx.waitUntil(tick(env)); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/dbg") {
      if (url.searchParams.get("k") !== env.ASSET_KEY) return new Response("no", { status: 403 });
      try {
        const refKey = url.searchParams.get("ref");
        const refs = refKey ? [await env.KV.get(refKey, "arrayBuffer")] : [];
        const bin = await klein(env, url.searchParams.get("prompt"), 768, 432, refs);
        if (url.searchParams.get("save")) await env.KV.put(url.searchParams.get("save"), bin, { expirationTtl: 7776000 });
        return new Response(bin, { headers: { "content-type": "image/jpeg" } });
      } catch (e) { return new Response("ERR " + e, { status: 500 }); }
    }
    // Assets for GitHub Actions
    if (url.pathname.startsWith("/job/")) {
      if (url.searchParams.get("k") !== env.ASSET_KEY) return new Response("no", { status: 403 });
      const [, , id, what] = url.pathname.split("/");
      if (what === "script") return new Response(await env.KV.get(`script:${id}`), { headers: { "content-type": "application/json" } });
      const b = await env.KV.get(`img:${id}:${what}`, "arrayBuffer");
      return b ? new Response(b, { headers: { "content-type": "image/jpeg" } }) : new Response("none", { status: 404 });
    }
    if (url.pathname !== "/tg/" + env.WEBHOOK_SECRET || req.method !== "POST") return new Response("ok");
    const u = await req.json(); const m = u.message; if (!m || !m.text) return new Response("ok");
    const chat = m.chat.id;
    let owner = await env.KV.get("owner");
    if (!owner) { await env.KV.put("owner", String(chat)); owner = String(chat); }
    if (String(chat) !== owner) return new Response("ok");
    const t = m.text.trim();
    if (t === "/start") { await say(env, chat, "Send /test Hurrem Sultan for 4 sample images, or /story <topic> for a full video."); return new Response("ok"); }
    const mm = t.match(/^\/(test|story)\s+(.+)/i);
    let topic = mm ? mm[2] : t; const auto = !mm && t.split(/\s+/).length <= 8 || (mm && /^(a |some |any )?(horror|scary|creepy|ghost)/i.test(mm[2]) && mm[2].split(/\s+/).length <= 6); const preview = mm ? mm[1].toLowerCase() === "test" : false;
    let minutes = 1, parts = 1;
    const mp = topic.match(/\b(\d+)\s*parts?\b/i); if (mp) { parts = Math.min(+mp[1], 20); topic = topic.replace(mp[0], ""); }
    const mn = topic.match(/\b(\d+)\s*min(ute)?s?\b/i); if (mn) { minutes = Math.min(+mn[1], 15); topic = topic.replace(mn[0], ""); }
    const id = Date.now().toString(36);
    await env.KV.put(`job:${id}`, JSON.stringify({ id, chat, topic: topic.trim(), preview, auto, minutes, parts, part: 1, state: "new" }), { expirationTtl: 604800 });
    await say(env, chat, `Got it: ${topic.trim()}${preview ? " (test, 4 images)" : `, ${parts} part(s) of ${minutes} min`}. Researching and writing the script.`);
    return new Response("ok");
  },
};
