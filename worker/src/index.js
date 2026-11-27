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
  tries.push(async () => {
    const r = await fetch("https://text.pollinations.ai/openai", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai", response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] }) });
    const j = await r.json(); if (!j.choices) throw new Error('poll ' + JSON.stringify(j).slice(0, 150)); return j.choices[0].message.content; });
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
const STYLE_GUIDE = `VOICE: a human horror storyteller speaking to ONE listener in second person ("you"), like a campfire podcast. Rules:
- Line 1 is a hook that drops the listener into the moment or a wrong detail. The last line of the part is a cliffhanger.
- Concrete sensory detail (smell, texture, sound, temperature, a specific object), not summaries of feelings.
- Vary sentence length a lot: some lines 5 to 8 words, some 14 to 18. Fragments are fine. Build suspense, then break it with a short line.
- Use contractions. Plain spoken words. Dread comes from what you notice and what is not said.
- BANNED: adverbs tacked on the end ("quietly", "slowly", "suddenly"), "you see a figure", "you feel a chill", "shiver down your spine", "little did you know", "heart pounding", "the air was thick", "eerie", "ominous", "an unsettling silence".
GOOD EXAMPLE (tone only): "The door was open. You always lock it. Inside, the kitchen smelled of wet pennies, and the tap was running, thin as a thread, into a sink full of hair."`;
function draftPrompt(topic, src, lines, prev, part, parts) {
  return `You write the narration for one minute of a horror story video. Topic: "${topic}". This is part ${part} of ${parts}.
${prev ? "Story so far: " + prev + "\nContinue from there, do not repeat." : ""}
Facts to build on (retell in your own words, invent only atmosphere):\n${src.title}\n${src.text}\n
${STYLE_GUIDE}
Write exactly ${lines} lines, about 150 to 170 words in total (about 13 per line on average, varied). Each line is spoken on its own beat.
Return ONLY JSON: {"title": str, "summary": str (3 sentences of the story so far including this part), "lines": [str]}`;
}
function polishPrompt(draft, lines) {
  return `Here is a draft narration for a horror video, one line per beat:\n${JSON.stringify(draft.lines)}\n
Rewrite it so it sounds like a real storyteller, not a machine. ${STYLE_GUIDE}
Remove any banned phrase, fix choppy same-length rhythm, make the details more specific, keep the same story and the same number of lines (${lines}), keep the total near 160 words, keep the cliffhanger last.
Then for each line add "scene": ONE concrete picture of exactly what that line says, 25 to 35 words, English: the place, what the hero (a man in a grey trench coat) is doing, key objects or other people, light and mood. It must stand alone (name the place and objects every time). No text in the image, no real person names.
Return ONLY JSON: {"lines": [{"narration": str, "scene": str}]}`;
}
async function genScript(env, topic, src, lines, prev, part, parts) {
  const d = await brain(env, draftPrompt(topic, src, lines, prev, part, parts));
  const dl = (d.lines || []).map(x => typeof x === "string" ? x : x.narration).filter(Boolean);
  if (!dl.length) throw new Error("empty draft");
  d.lines = dl;
  let p;
  try { p = await brain(env, polishPrompt(d, dl.length)); } catch (e) { p = null; }
  let out = p && Array.isArray(p.lines) && p.lines.length >= Math.min(dl.length, lines) - 1 && p.lines.every(l => l && l.narration && l.scene) ? p.lines : null;
  if (!out) out = dl.map(n => ({ narration: n, scene: n }));
  return { title: d.title, summary: d.summary, lines: out };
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
    const s = await genScript(env, job.topic, { title: src.title, text: (src.text || "").slice(0, 4000) }, lines, job.prev || "", job.part || 1, job.parts || 1);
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


// ---------- LinkedIn (personal profile, review before every post) ----------
const LI_REDIRECT = (env) => `${env.PUBLIC_URL}/li/callback`;
const rid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
async function liToken(env) { const t = await env.KV.get("li:token", "json"); return t && t.exp > Date.now() ? t : null; }
function liButtons(id) { return { inline_keyboard: [[{ text: "Approve", callback_data: "lia:" + id }, { text: "Edit", callback_data: "lie:" + id }, { text: "Skip", callback_data: "lis:" + id }]] }; }
async function liShowDraft(env, chat, id, d) {
  await tg(env, "sendMessage", { chat_id: chat, text: "LinkedIn draft (nothing is posted until you tap Approve):\n\n" + d.post, reply_markup: liButtons(id) });
}
async function liDraft(env, chat, topic) {
  const src = await research(topic);
  const r = await brain(env, `Write ONE LinkedIn post for a personal profile (Nia Ibrahim, founder voice). Topic: "${topic}".
Facts (use only what is supported, do not invent numbers, quotes or claims):\n${src.title}\n${(src.text || "").slice(0, 3500)}\n
Style: first line is a hook under 12 words, short paragraphs separated by blank lines, plain human words, one concrete insight or lesson, 120 to 200 words, ends with a question to the reader, 0 to 3 hashtags at the end. No emoji spam, no corporate buzzwords, no "I'm thrilled to announce".
Return ONLY JSON: {"post": str}`);
  if (!r.post) throw new Error("no post");
  const id = rid();
  const d = { post: String(r.post).slice(0, 2900), topic };
  await env.KV.put("lid:" + id, JSON.stringify(d), { expirationTtl: 604800 });
  await liShowDraft(env, chat, id, d);
}
async function liPublish(env, text) {
  const t = await liToken(env); if (!t) throw new Error("LinkedIn not connected or token expired. Send /linkedin");
  const r = await fetch("https://api.linkedin.com/v2/ugcPosts", { method: "POST",
    headers: { authorization: "Bearer " + t.access, "content-type": "application/json", "X-Restli-Protocol-Version": "2.0.0" },
    body: JSON.stringify({ author: "urn:li:person:" + t.sub, lifecycleState: "PUBLISHED",
      specificContent: { "com.linkedin.ugc.ShareContent": { shareCommentary: { text }, shareMediaCategory: "NONE" } },
      visibility: { "com.linkedin.ugc.MemberNetworkVisibility": "PUBLIC" } }) });
  if (!r.ok) throw new Error("LinkedIn " + r.status + " " + (await r.text()).slice(0, 200));
  return r.headers.get("x-restli-id") || "";
}
async function liCallback(env, url) {
  const state = url.searchParams.get("state"), code = url.searchParams.get("code");
  const st = state && await env.KV.get("li:state:" + state);
  if (!st || !code) return new Response("Invalid or expired link. Send /linkedin again in Telegram.", { status: 400 });
  await env.KV.delete("li:state:" + state);
  const cid = await env.KV.get("li:cid");
  const tr = await fetch("https://www.linkedin.com/oauth/v2/accessToken", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: LI_REDIRECT(env), client_id: cid, client_secret: env.LI_CLIENT_SECRET }) });
  const tj = await tr.json();
  if (!tj.access_token) { await say(env, st, "LinkedIn connect failed: " + JSON.stringify(tj).slice(0, 200)); return new Response("Failed. Check Telegram.", { status: 400 }); }
  const ui = await (await fetch("https://api.linkedin.com/v2/userinfo", { headers: { authorization: "Bearer " + tj.access_token } })).json();
  await env.KV.put("li:token", JSON.stringify({ access: tj.access_token, exp: Date.now() + (tj.expires_in || 5184000) * 1000 - 3600000, sub: ui.sub, name: ui.name }));
  await say(env, st, `LinkedIn connected as ${ui.name || "your profile"}. Send /post <topic> to get a draft. Nothing is posted until you tap Approve.`);
  return new Response("Connected. You can close this page and go back to Telegram.", { headers: { "content-type": "text/plain" } });
}
async function liExpiryWarn(env) {
  const t = await env.KV.get("li:token", "json"); const owner = await env.KV.get("owner");
  if (!t || !owner) return;
  const left = t.exp - Date.now();
  if (left < 7 * 864e5 && !(await env.KV.get("li:warned"))) { await env.KV.put("li:warned", "1", { expirationTtl: 864000 }); await say(env, owner, "Your LinkedIn connection expires within 7 days. Send /linkedin and tap Allow to renew."); }
}
async function liUpdate(env, u) {
  const cq = u.callback_query;
  if (cq) {
    const chat = cq.message.chat.id; if (String(chat) !== (await env.KV.get("owner"))) return;
    const [act, id] = cq.data.split(":"); const d = await env.KV.get("lid:" + id, "json");
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    if (!d) { await say(env, chat, "That draft is gone."); return; }
    const done = (txt) => tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).then(() => say(env, chat, txt));
    if (act === "lis") { await env.KV.delete("lid:" + id); await done("Skipped."); }
    else if (act === "lie") { await env.KV.put("li:editing", id, { expirationTtl: 3600 }); await say(env, chat, "Send the new text for this post as your next message."); }
    else if (act === "lia") {
      if (d.posted) { await say(env, chat, "Already posted."); return; }
      try { d.posted = true; await env.KV.put("lid:" + id, JSON.stringify(d), { expirationTtl: 604800 }); const pid = await liPublish(env, d.post); await done("Posted to your LinkedIn profile. " + pid); }
      catch (e) { d.posted = false; await env.KV.put("lid:" + id, JSON.stringify(d), { expirationTtl: 604800 }); await say(env, chat, "Not posted: " + String(e).slice(0, 250)); }
    }
  }
}

// ---------- HTTP ----------
export default {
  async scheduled(_e, env, ctx) { ctx.waitUntil(tick(env)); ctx.waitUntil(liExpiryWarn(env)); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/dbgscript") {
      if (url.searchParams.get("k") !== env.ASSET_KEY) return new Response("no", { status: 403 });
      try { const t = url.searchParams.get("t"); const src = await research(t); const r = await genScript(env, t, { title: src.title, text: src.text.slice(0, 4000) }, 12, "", 1, 1); return new Response(JSON.stringify(r, null, 1), { headers: { "content-type": "application/json" } }); } catch (e) { return new Response("ERR " + e, { status: 500 }); }
    }
    if (url.pathname === "/li/callback") return liCallback(env, url);
    // Assets for GitHub Actions
    if (url.pathname.startsWith("/job/")) {
      if (url.searchParams.get("k") !== env.ASSET_KEY) return new Response("no", { status: 403 });
      const [, , id, what] = url.pathname.split("/");
      if (what === "script") return new Response(await env.KV.get(`script:${id}`), { headers: { "content-type": "application/json" } });
      const b = await env.KV.get(`img:${id}:${what}`, "arrayBuffer");
      return b ? new Response(b, { headers: { "content-type": "image/jpeg" } }) : new Response("none", { status: 404 });
    }
    if (url.pathname !== "/tg/" + env.WEBHOOK_SECRET || req.method !== "POST") return new Response("ok");
    const u = await req.json();
    if (u.callback_query) { ctx.waitUntil(liUpdate(env, u)); return new Response("ok"); }
    const m = u.message; if (!m || !m.text) return new Response("ok");
    const chat = m.chat.id;
    let owner = await env.KV.get("owner");
    if (!owner) { await env.KV.put("owner", String(chat)); owner = String(chat); }
    if (String(chat) !== owner) return new Response("ok");
    const t = m.text.trim();
    const ed = await env.KV.get("li:editing");
    if (ed && !t.startsWith("/")) { const d = await env.KV.get("lid:" + ed, "json"); await env.KV.delete("li:editing"); if (d) { d.post = t.slice(0, 2900); await env.KV.put("lid:" + ed, JSON.stringify(d), { expirationTtl: 604800 }); await liShowDraft(env, chat, ed, d); return new Response("ok"); } }
    const lc = t.match(/^\/linkedin(?:\s+(\S+))?$/i);
    if (lc) {
      if (lc[1] && /^\d{6,}[a-z0-9]*$/i.test(lc[1])) { await env.KV.put("li:cid", lc[1]); }
      const cid = await env.KV.get("li:cid");
      if (!cid) { await say(env, chat, "Send /linkedin <your Client ID> first."); return new Response("ok"); }
      const state = rid(); await env.KV.put("li:state:" + state, String(chat), { expirationTtl: 900 });
      const au = "https://www.linkedin.com/oauth/v2/authorization?" + new URLSearchParams({ response_type: "code", client_id: cid, redirect_uri: LI_REDIRECT(env), state, scope: "openid profile w_member_social" });
      await say(env, chat, "Tap to connect your LinkedIn (you will see what it can do, then Allow):\n" + au); return new Response("ok");
    }
    const pm = t.match(/^\/post\s+(.+)/is);
    if (pm) { if (!(await liToken(env))) { await say(env, chat, "LinkedIn is not connected yet. Send /linkedin"); return new Response("ok"); } await say(env, chat, "Writing a draft..."); ctx.waitUntil(liDraft(env, chat, pm[1].trim()).catch(e => say(env, chat, "Draft failed: " + String(e).slice(0, 200)))); return new Response("ok"); }
    if (t === "/start") { await say(env, chat, "Send /test Hurrem Sultan for 4 sample images, /story <topic> for a video (or just say what you want), /linkedin to connect LinkedIn, /post <topic> for a LinkedIn draft."); return new Response("ok"); }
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
