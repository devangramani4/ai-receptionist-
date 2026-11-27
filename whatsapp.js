// WhatsApp support agent: Meta webhook -> OpenAI (with booking tools) -> instant reply
import crypto from 'node:crypto';

export default async function whatsappAgent(f, { db, freeSlots, book, nowLocal, tools, sendWhatsApp, E }) {
  const GRAPH = `https://graph.facebook.com/${E.WA_API_VER || 'v23.0'}/${E.WA_PHONE_ID}/messages`;
  const MODEL = E.OPENAI_CHAT_MODEL || 'gpt-4.1-mini';
  const chatTools = tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));

  const wa = body => fetch(GRAPH, {
    method: 'POST', headers: { Authorization: `Bearer ${E.WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body })
  }).then(async r => { if (!r.ok) console.error('WA send:', await r.text()); });
  const reply = (to, text) => wa({ to, type: 'text', text: { body: text.slice(0, 4000) } });

  const sys = (phone, name) => {
    const n = nowLocal();
    return `You are the 24/7 WhatsApp support agent for ${E.BUSINESS_NAME || 'our business'}.
Business info: ${E.BUSINESS_INFO || 'n/a'}
Today is ${n.weekday} ${n.date}, ${n.time} (${E.TZ_NAME || 'Asia/Kolkata'}). Customer: ${name || 'unknown'} (${phone}).
Rules:
- Reply in the customer's language and script: Hindi (देवनागरी), Hinglish (Roman Hindi) or English. Match how they write.
- Short, warm WhatsApp-style replies (1-4 lines). Use *bold* sparingly, max 1 emoji.
- You can check slots and book appointments with the tools. Confirm name, date, time before booking.
- Never invent prices, policies or slots. If you don't know, say the team will get back soon.`;
  };

  async function agent(phone, name) {
    const [hist] = await db.query('SELECT role, content FROM wa_messages WHERE phone=? ORDER BY id DESC LIMIT 20', [phone]);
    const messages = [{ role: 'system', content: sys(phone, name) }, ...hist.reverse()];
    let booking = null;
    for (let i = 0; i < 5; i++) {
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST', headers: { Authorization: `Bearer ${E.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: MODEL, messages, tools: chatTools })
      }).then(r => r.json());
      if (r.error) throw new Error(r.error.message);
      const msg = r.choices[0].message;
      messages.push(msg);
      if (!msg.tool_calls?.length) return { text: msg.content || '🙏', booking };
      for (const tc of msg.tool_calls) {
        let out;
        try {
          const a = JSON.parse(tc.function.arguments || '{}');
          out = tc.function.name === 'check_availability' ? await freeSlots(a.date)
              : tc.function.name === 'book_appointment' ? await book(a, phone)
              : { error: 'unknown tool' };
          if (tc.function.name === 'book_appointment' && out.ok) booking = out;
        } catch (e) { out = { error: e.message }; }
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(out) });
      }
    }
    return { text: 'Thoda issue aa gaya, hamari team jaldi reply karegi 🙏', booking };
  }

  async function handle(m, name) {
    const phone = m.from;
    const text = m.type === 'text' ? m.text.body
      : m.type === 'interactive' ? (m.interactive.button_reply?.title || m.interactive.list_reply?.title)
      : m.type === 'button' ? m.button.text : null;

    // dedup (Meta retries webhooks)
    const [ins] = await db.query('INSERT IGNORE INTO wa_messages (wa_id, phone, role, content) VALUES (?,?,?,?)',
      [m.id, phone, 'user', text || `[${m.type}]`]);
    if (!ins.affectedRows) return;

    wa({ status: 'read', message_id: m.id, typing_indicator: { type: 'text' } }); // blue ticks + "typing..."

    if (!text) return reply(phone, 'Abhi main sirf text messages samajh sakta hoon 🙏 Please type your message.');

    let out;
    try { out = await agent(phone, name); }
    catch (e) { console.error('WA agent:', e.message); out = { text: 'Sorry, thoda technical issue hai. Hamari team jaldi reply karegi 🙏' }; }

    await reply(phone, out.text);
    await db.query('INSERT INTO wa_messages (phone, role, content) VALUES (?,?,?)', [phone, 'assistant', out.text]);
    if (out.booking) {
      const b = out.booking;
      sendWhatsApp(`💬 WhatsApp booking: ${b.name}, ${b.date} ${b.time}${b.reason ? ' - ' + b.reason : ''} (${b.phone})`)
        .catch(e => console.error('Owner notify:', e.message));
    }
  }

  // raw body needed for signature check
  f.removeContentTypeParser('application/json');
  f.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body;
    try { done(null, JSON.parse(body.toString() || '{}')); } catch (e) { done(e); }
  });

  // Meta webhook verification
  f.get('/whatsapp', async (req, res) => {
    const q = req.query;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === E.WA_VERIFY_TOKEN) return res.send(q['hub.challenge']);
    res.code(403).send();
  });

  // Incoming messages
  f.post('/whatsapp', async (req, res) => {
    if (E.WA_APP_SECRET) {
      const sig = String(req.headers['x-hub-signature-256'] || '');
      const exp = 'sha256=' + crypto.createHmac('sha256', E.WA_APP_SECRET).update(req.rawBody || '').digest('hex');
      if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return res.code(401).send();
    }
    res.send('ok'); // ack fast, process in background
    for (const en of req.body?.entry || [])
      for (const ch of en.changes || [])
        for (const m of ch.value?.messages || [])
          handle(m, ch.value.contacts?.[0]?.profile?.name).catch(e => console.error('WA handle:', e.message));
  });
}
