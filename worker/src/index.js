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
    const j = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: [{ role: "user", content: prompt }], max_tokens: 3000 });
    return j.response; });
  for (const t of tries) {
    try { const txt = await t(); const m = String(txt).match(/\{[\s\S]*\}/); return JSON.parse(m[0]); }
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

function scriptPrompt(topic, src, n) {
  return `You write short narrated history videos. Topic: "${topic}".
Facts from Wikipedia (${src.title}):\n${src.text}\n
Write a ${n}-scene video. Be factually faithful to the facts above; do not invent events.
Return ONLY JSON: {"title": str, "scenes": [{"narration": str (2-3 sentences, spoken), "image_prompt": str (detailed painterly cinematic scene description in English, no text in image, no modern objects, consistent art style: "oil painting, dramatic lighting, Ottoman-era palette" adapt to topic)}]}`;
}

// ---------- job pipeline, one slice per cron tick ----------
async function tick(env) {
  const list = await env.KV.list({ prefix: "job:" });
  for (const k of list.keys) {
    const job = await env.KV.get(k.name, "json");
    if (!job || job.state === "done" || job.state === "failed") continue;
    try { await step(env, job); } catch (e) {
      job.fails = (job.fails || 0) + 1; job.err = String(e).slice(0, 200);
      if (job.fails >= 5) { job.state = "failed"; await say(env, job.chat, `Stopped: ${job.err}. Progress is saved.`); }
    }
    await env.KV.put(k.name, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 7 });
    return; // one job per tick
  }
}

async function step(env, job) {
  if (job.state === "new") {
    const src = await research(job.topic);
    const s = await brain(env, scriptPrompt(job.topic, src, job.scenes));
    job.title = s.title; job.script = s.scenes.slice(0, job.scenes); job.images = 0; job.state = "images";
    await say(env, job.chat, `Script ready: ${job.title}. Making ${job.script.length} images now.`);
    return;
  }
  if (job.state === "images") {
    const i = job.images, sc = job.script[i];
    const r = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", { prompt: sc.image_prompt, steps: 6 });
    const bin = Uint8Array.from(atob(r.image), c => c.charCodeAt(0));
    await env.KV.put(`img:${job.id}:${i}`, bin, { expirationTtl: 60 * 60 * 24 * 3 });
    if (job.preview) await sendPhoto(env, job.chat, bin, `Scene ${i + 1}: ${sc.narration}`);
    job.images++;
    if (job.images >= job.script.length) {
      if (job.preview) { job.state = "done"; await say(env, job.chat, "These are the test scenes. Tell me if you like the look before I make a full video."); }
      else { job.state = "assemble"; }
    }
    return;
  }
  if (job.state === "assemble") {
    const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, { method: "POST",
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "story-video-bot" },
      body: JSON.stringify({ event_type: "assemble", client_payload: { id: job.id, chat: job.chat, base: env.PUBLIC_URL } }) });
    if (!r.ok) throw new Error("github dispatch " + r.status);
    job.state = "done";
    await say(env, job.chat, "Images done. Building the video now, it takes a few minutes.");
  }
}

// ---------- HTTP ----------
export default {
  async scheduled(_e, env, ctx) { ctx.waitUntil(tick(env)); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    // Assets for GitHub Actions
    if (url.pathname.startsWith("/job/")) {
      if (url.searchParams.get("k") !== env.ASSET_KEY) return new Response("no", { status: 403 });
      const [, , id, what] = url.pathname.split("/");
      if (what === "script") return new Response(JSON.stringify((await env.KV.get(`job:${id}`, "json")).script), { headers: { "content-type": "application/json" } });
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
    const topic = mm ? mm[2] : t;
    const preview = mm ? mm[1].toLowerCase() === "test" : false;
    const id = Date.now().toString(36);
    await env.KV.put(`job:${id}`, JSON.stringify({ id, chat, topic, preview, scenes: preview ? 4 : 12, state: "new" }), { expirationTtl: 604800 });
    await say(env, chat, `Got it: ${topic}. Researching and writing the script.`);
    return new Response("ok");
  },
};
