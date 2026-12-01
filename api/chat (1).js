// /api/chat: the only place that talks to Kimi.
// The API key comes from the server's environment settings (KIMI_API_KEY)
// and is never sent to the browser or stored in this project's files.
import { SHARED_RULES, PERSONAS, NAMES, groupRules } from './_personas.js';

export const config = { runtime: 'edge' };

const BASE = (process.env.KIMI_BASE_URL || 'https://api.moonshot.cn/v1').replace(/\/$/, '');
const MODEL = process.env.KIMI_MODEL || 'kimi-k3.1-pro-highspeed';
const MAX_TURNS = 16;      // messages of history kept per request
const MAX_CHARS = 800;     // longest visitor message accepted
const MAX_REASONING = 4000;
const MAX_GUESTS = 3;      // guests a host can invite
const MAX_LINES = 30;      // lines of a room conversation kept per request

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export default async function handler(req) {
  if (req.method !== 'POST') return json(405, { error: 'Use POST.' });
  const key = process.env.KIMI_API_KEY;
  if (!key) return json(500, { error: 'The chat is not set up yet: KIMI_API_KEY is missing on the server.' });

  let body;
  try { body = await req.json(); } catch { return json(400, { error: 'Bad request.' }); }
  const persona = PERSONAS[body && body.room];
  if (!persona) return json(404, { error: 'No one lives in this room yet.' });

  let system = SHARED_RULES + '\n\n' + persona;
  let history;

  if (Array.isArray(body.transcript)) {
    // Room conversation, one or more figures. The page sends the whole
    // transcript with a speaker on each line; we rebuild it from the point of
    // view of the figure who is about to speak.
    const speaker = body.room;
    const host = PERSONAS[body.host] ? body.host : speaker;
    const guests = (Array.isArray(body.guests) ? body.guests : [])
      .filter(g => PERSONAS[g] && g !== host).slice(0, MAX_GUESTS);
    const present = [host, ...guests];
    if (!present.includes(speaker)) return json(400, { error: 'That figure is not in this room.' });
    const group = present.length > 1;
    if (group) system += groupRules(speaker, host, present.filter(id => id !== speaker));

    const lines = body.transcript
      .filter(t => t && typeof t.content === 'string' && t.content.trim() &&
        (t.speaker === 'visitor' || present.includes(t.speaker)))
      .slice(-MAX_LINES);
    history = [];
    for (const t of lines) {
      if (t.speaker === speaker) {
        const m = { role: 'assistant', content: t.content.slice(0, 4000) };
        if (typeof t.reasoning_content === 'string' && t.reasoning_content) m.reasoning_content = t.reasoning_content.slice(0, MAX_REASONING);
        history.push(m);
      } else {
        const text = t.speaker === 'visitor' ? t.content.slice(0, MAX_CHARS) : t.content.slice(0, 4000);
        const label = group ? (t.speaker === 'visitor' ? 'Visitor: ' : (NAMES[t.speaker] || t.speaker) + ': ') : '';
        const last = history[history.length - 1];
        // Merge consecutive non-speaker lines into one user turn.
        if (last && last.role === 'user') last.content += '\n\n' + label + text;
        else history.push({ role: 'user', content: label + text });
      }
    }
    if (body.mode === 'discuss') {
      const cue = '(The visitor sits back and listens. Respond to what the others have just said, in your own voice.)';
      const last = history[history.length - 1];
      if (last && last.role === 'user') last.content += '\n\n' + cue; else history.push({ role: 'user', content: cue });
    }
  } else {
    // Older one-to-one format: plain user/assistant turns.
    history = (Array.isArray(body.messages) ? body.messages : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-MAX_TURNS)
      .map(m => {
        const out = { role: m.role, content: m.content.slice(0, m.role === 'user' ? MAX_CHARS : 4000) };
        if (m.role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content)
          out.reasoning_content = m.reasoning_content.slice(0, MAX_REASONING);
        return out;
      });
  }
  if (!history.length || history[history.length - 1].role !== 'user') return json(400, { error: 'Say something first.' });

  const payload = {
    model: MODEL,
    messages: [{ role: 'system', content: system }, ...history],
    stream: true,
    max_tokens: 1200,
  };
  if (/^kimi-k3/.test(MODEL)) payload.reasoning_effort = process.env.KIMI_REASONING_EFFORT || 'low';

  // Call Kimi, retrying once if the connection itself fails (a brief outage or
  // network blip). The reason is written to the server log, never to the page.
  let upstream, lastErr;
  for (let attempt = 1; attempt <= 2 && !upstream; attempt++) {
    try {
      // Vercel cuts a function off if it hasn't started replying within ~25s,
      // so give each attempt 11s to get Kimi's first response.
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 11000);
      try {
        upstream = await fetch(BASE + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: JSON.stringify(payload),
          signal: ctl.signal,
        });
      } finally { clearTimeout(timer); }
    } catch (err) {
      lastErr = err;
      console.error('Kimi connection failed (attempt ' + attempt + '):', BASE, err && err.name === 'AbortError' ? 'no response within 11s' : (err && (err.cause || err.message || err)));
      if (attempt === 1) await new Promise(r => setTimeout(r, 500));
    }
  }
  if (!upstream) return json(504, { error: 'Kimi is taking too long to answer right now. Please try again in a moment.' });
  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => '');
    console.error('Kimi error', upstream.status, detail.slice(0, 500));
    const msg = upstream.status === 401 ? 'The Kimi API key was rejected.'
      : upstream.status === 429 ? 'Too many visitors right now (or the Kimi balance has run out). Please try again shortly.'
      : 'Kimi could not answer this time. Please try again.';
    return json(502, { error: msg });
  }

  // Turn Kimi's event stream into simple lines for the page:
  //   {"r":"..."}  hidden thinking (kept by the page and sent back next turn)
  //   {"c":"..."}  visible reply text
  const enc = new TextEncoder(), dec = new TextDecoder();
  const reader = upstream.body.getReader();
  const stream = new ReadableStream({
    async start(controller) {
      let buf = '';
      const send = obj => controller.enqueue(enc.encode(JSON.stringify(obj) + '\n'));
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            let chunk; try { chunk = JSON.parse(data); } catch { continue; }
            const d = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
            if (!d) continue;
            if (d.reasoning_content) send({ r: d.reasoning_content });
            if (d.content) send({ c: d.content });
          }
        }
      } catch {
        send({ e: 'The connection dropped. Please try again.' });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } });
}
