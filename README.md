# AI Receptionist + WhatsApp Support Agent

One Node server, two AI agents, both 24/7:
- **Phone receptionist:** answers calls instantly, books appointments, and WhatsApps you every call's details.
- **WhatsApp support agent:** replies to customers within seconds in Hindi / Hinglish / English, answers questions, and books appointments.

**Stack:** Node.js + Fastify, Twilio Voice (Media Streams), OpenAI Realtime + Chat API, MySQL, WhatsApp Cloud API.

## Files
| File | What |
|---|---|
| `server.js` | Voice agent, booking logic, owner WhatsApp alerts |
| `whatsapp.js` | WhatsApp support agent (`/whatsapp` webhook) |
| `schema.sql` | `appointments`, `calls`, `wa_messages` tables |

## Setup
1. `npm i`
2. Create a MySQL DB and import `schema.sql`
3. `cp .env.example .env` and fill in your values
4. Run it behind nginx with SSL (`PUBLIC_HOST` must serve HTTPS/WSS)
5. **Twilio:** number → Voice webhook ("A call comes in") → `https://PUBLIC_HOST/incoming-call`
6. **WhatsApp (Meta app → WhatsApp → Configuration):**
   - Callback URL: `https://PUBLIC_HOST/whatsapp`
   - Verify token: your `WA_VERIFY_TOKEN`
   - Subscribe to the **messages** field
   - Create a Utility template `call_summary` with body `New call: {{1}}` (used for call alerts to you)

## Keep it online forever (pm2)
```bash
npm i -g pm2
pm2 start server.js --name ai-receptionist
pm2 save && pm2 startup     # auto-restart on crash and on server reboot
pm2 logs ai-receptionist
```

## Forward your phone to the AI number
| Code | Effect |
|---|---|
| `**21*<AI number>#` | AI answers every call instantly |
| `**61*<AI number>**5#` | Your phone rings 5 s, then AI picks up |
| `##002#` | Turn off all forwarding |

Forwarded minutes may be billed by your carrier. OpenAI, Twilio and WhatsApp bill per use.
