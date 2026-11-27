// AI Receptionist: Twilio call -> OpenAI Realtime voice agent -> MySQL booking -> WhatsApp summary
import 'dotenv/config';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import WebSocket from 'ws';
import mysql from 'mysql2/promise';
import whatsappAgent from './whatsapp.js';

const E = process.env;
const TZ = E.TZ_NAME || 'Asia/Kolkata';
const OPEN = Number(E.OPEN_HOUR || 10), CLOSE = Number(E.CLOSE_HOUR || 19), SLOT = Number(E.SLOT_MIN || 30);
const CLOSED_DAYS = (E.CLOSED_DAYS || 'Sunday').split(',').map(s => s.trim()).filter(Boolean);

const db = mysql.createPool({ host: E.DB_HOST, user: E.DB_USER, password: E.DB_PASS, database: E.DB_NAME, dateStrings: true });

// ---------- time helpers ----------
const nowLocal = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long'
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
};
const weekdayOf = d => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
const hhmm = m => `${String((m / 60) | 0).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

async function freeSlots(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'date must be YYYY-MM-DD' };
  if (CLOSED_DAYS.includes(weekdayOf(date))) return { date, closed: true, slots: [] };
  const [rows] = await db.query("SELECT TIME_FORMAT(start_at,'%H:%i') t FROM appointments WHERE DATE(start_at)=?", [date]);
  const taken = new Set(rows.map(r => r.t)), n = nowLocal(), slots = [];
  for (let m = OPEN * 60; m + SLOT <= CLOSE * 60; m += SLOT) {
    const t = hhmm(m);
    if (taken.has(t) || date < n.date || (date === n.date && t <= n.time)) continue;
    slots.push(t);
  }
  return { date, slots };
}

async function book({ name, date, time, reason = '', phone }, callerPhone) {
  const { slots = [], closed } = await freeSlots(date);
  if (closed) return { ok: false, message: 'Closed that day' };
  if (!slots.includes(time)) return { ok: false, message: 'Slot not available', available: slots.slice(0, 6) };
  try {
    const [r] = await db.query('INSERT INTO appointments (name, phone, start_at, reason) VALUES (?,?,?,?)',
      [name, phone || callerPhone, `${date} ${time}:00`, reason]);
    return { ok: true, id: r.insertId, name, date, time, reason, phone: phone || callerPhone };
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return { ok: false, message: 'Slot just got taken' };
    throw e;
  }
}

// ---------- WhatsApp (Meta Cloud API) ----------
async function sendWhatsApp(text) {
  const body = E.WA_TEMPLATE
    ? { messaging_product: 'whatsapp', to: E.WA_TO, type: 'template',
        template: { name: E.WA_TEMPLATE, language: { code: E.WA_LANG || 'en' },
          components: [{ type: 'body', parameters: [{ type: 'text', text: text.replace(/\s*\n+\s*/g, ' | ').slice(0, 900) }] }] } }
    : { messaging_product: 'whatsapp', to: E.WA_TO, type: 'text', text: { body: text.slice(0, 4000) } };
  const r = await fetch(`https://graph.facebook.com/${E.WA_API_VER || 'v23.0'}/${E.WA_PHONE_ID}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${E.WA_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!r.ok) console.error('WhatsApp error:', await r.text());
}

// ---------- AI config ----------
const tools = [
  { type: 'function', name: 'check_availability', description: 'Get free appointment slots for a date.',
    parameters: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' } }, required: ['date'] } },
  { type: 'function', name: 'book_appointment', description: 'Book a slot after the caller confirms name, date and time.',
    parameters: { type: 'object', properties: {
      name: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }, time: { type: 'string', description: 'HH:MM 24h' },
      reason: { type: 'string' }, phone: { type: 'string', description: 'Only if caller gives a different number' }
    }, required: ['name', 'date', 'time'] } }
];

const prompt = from => {
  const n = nowLocal();
  return `You are the friendly phone receptionist for ${E.BUSINESS_NAME || 'our business'}.
Business info: ${E.BUSINESS_INFO || 'n/a'}
Today is ${n.weekday} ${n.date}, time ${n.time} (${TZ}). Hours ${OPEN}:00-${CLOSE}:00, ${SLOT}-min slots, closed on ${CLOSED_DAYS.join(', ') || 'no days'}.
Caller ID: ${from || 'unknown'}.
Rules:
- Greet briefly and ask how you can help. Speak in the caller's language (Hindi, English, Hinglish, Gujarati, etc.).
- Keep replies short, 1-2 sentences, natural phone tone.
- To book: get name, preferred day/time and reason; call check_availability; offer 2-3 slots; confirm; then call book_appointment.
- Read back the confirmed booking. Never invent slots or prices you weren't given.
- If asked something you don't know, say the owner will call back and note the request.`;
};

// ---------- server ----------
const app = Fastify({ logger: false });
await app.register(formbody);
await app.register(websocket);

const esc = s => String(s).replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`);

app.get('/', async () => ({ ok: true }));

// WhatsApp support agent (webhook: /whatsapp)
await app.register(whatsappAgent, { db, freeSlots, book, nowLocal, tools, sendWhatsApp, E });

// Twilio voice webhook -> answers immediately and streams audio to /media-stream
app.all('/incoming-call', async (req, reply) => {
  const from = req.body?.From || req.query?.From || '';
  reply.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response><Connect><Stream url="wss://${E.PUBLIC_HOST}/media-stream"><Parameter name="from" value="${esc(from)}"/></Stream></Connect></Response>`);
});

app.register(async f => {
  f.get('/media-stream', { websocket: true }, (tw) => {
    let sid = null, from = '', aiReady = false, started = false, done = false, booking = null;
    const t0 = Date.now(), transcript = [];

    const ai = new WebSocket(`wss://api.openai.com/v1/realtime?model=${E.OPENAI_MODEL || 'gpt-realtime'}`,
      { headers: { Authorization: `Bearer ${E.OPENAI_API_KEY}` } });
    const toAI = o => ai.readyState === WebSocket.OPEN && ai.send(JSON.stringify(o));
    const toTw = o => tw.readyState === WebSocket.OPEN && tw.send(JSON.stringify(o));

    const init = () => {
      if (!aiReady || !started) return;
      toAI({ type: 'session.update', session: {
        type: 'realtime', model: E.OPENAI_MODEL || 'gpt-realtime', output_modalities: ['audio'],
        instructions: prompt(from), tools, tool_choice: 'auto',
        audio: {
          input: { format: { type: 'audio/pcmu' }, turn_detection: { type: 'server_vad' }, transcription: { model: 'gpt-4o-mini-transcribe' } },
          output: { format: { type: 'audio/pcmu' }, voice: E.VOICE || 'marin' }
        }
      } });
      toAI({ type: 'response.create' }); // AI speaks first
    };

    const finish = async () => {
      if (done) return; done = true;
      try { ai.close(); } catch {}
      const secs = Math.round((Date.now() - t0) / 1000);
      const text = [
        `📞 Call from ${from || 'unknown'} (${Math.floor(secs / 60)}m ${secs % 60}s)`,
        booking ? `✅ Booked: ${booking.name}, ${booking.date} ${booking.time}${booking.reason ? ' - ' + booking.reason : ''} (${booking.phone})` : '❌ No booking',
        `📝 ${transcript.join('\n') || '(no speech)'}`
      ].join('\n');
      try {
        await db.query('INSERT INTO calls (caller, duration_sec, transcript, appointment_id) VALUES (?,?,?,?)',
          [from, secs, transcript.join('\n'), booking?.id || null]);
      } catch (e) { console.error('DB call log:', e.message); }
      await sendWhatsApp(text).catch(e => console.error('WhatsApp:', e.message));
    };

    ai.on('open', () => { aiReady = true; init(); });

    ai.on('message', async raw => {
      const m = JSON.parse(raw);
      switch (m.type) {
        case 'response.output_audio.delta':
        case 'response.audio.delta':
          if (sid) toTw({ event: 'media', streamSid: sid, media: { payload: m.delta } });
          break;
        case 'input_audio_buffer.speech_started': // caller interrupts -> stop talking
          if (sid) toTw({ event: 'clear', streamSid: sid });
          toAI({ type: 'response.cancel' });
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (m.transcript?.trim()) transcript.push(`Caller: ${m.transcript.trim()}`);
          break;
        case 'response.output_audio_transcript.done':
        case 'response.audio_transcript.done':
          if (m.transcript?.trim()) transcript.push(`AI: ${m.transcript.trim()}`);
          break;
        case 'response.function_call_arguments.done': {
          let out;
          try {
            const args = JSON.parse(m.arguments || '{}');
            out = m.name === 'check_availability' ? await freeSlots(args.date)
                : m.name === 'book_appointment' ? await book(args, from)
                : { error: 'unknown tool' };
            if (m.name === 'book_appointment' && out.ok) booking = out;
          } catch (e) { out = { error: e.message }; }
          toAI({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: m.call_id, output: JSON.stringify(out) } });
          toAI({ type: 'response.create' });
          break;
        }
        case 'error':
          if (m.error?.code !== 'response_cancel_not_active') console.error('OpenAI:', m.error);
      }
    });
    ai.on('error', e => console.error('OpenAI WS:', e.message));

    tw.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.event === 'start') { sid = m.start.streamSid; from = m.start.customParameters?.from || ''; started = true; init(); }
      else if (m.event === 'media') toAI({ type: 'input_audio_buffer.append', audio: m.media.payload });
      else if (m.event === 'stop') finish();
    });
    tw.on('close', finish);
  });
});

await app.listen({ port: Number(E.PORT || 5050), host: '0.0.0.0' });
console.log(`AI receptionist on :${E.PORT || 5050}`);
