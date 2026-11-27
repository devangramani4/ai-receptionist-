# AI Receptionist

AI phone receptionist: answers calls instantly, books appointments 24/7, and sends every call's details to your WhatsApp.

**Stack:** Node.js + Fastify, Twilio Voice (Media Streams), OpenAI Realtime API, MySQL, WhatsApp Cloud API.

## Features
- Answers immediately when the call connects
- Speaks Hindi, English, Hinglish, Gujarati; handles interruptions
- Checks free slots, offers options, books into MySQL (no double booking)
- After every call sends a WhatsApp: caller, duration, booking, full transcript

## Setup
1. `npm i`
2. Create a MySQL DB and import `schema.sql`
3. `cp .env.example .env` and fill in your values
4. `npm start` behind nginx with SSL (`PUBLIC_HOST` must serve HTTPS/WSS)
5. Twilio number → Voice webhook (“A call comes in”): `https://PUBLIC_HOST/incoming-call`
6. Meta WhatsApp Cloud API: create a Utility template `call_summary` with body `New call: {{1}}` and get it approved

## Forward your phone to the AI number
| Code | Effect |
|---|---|
| `**21*<AI number>#` | AI answers every call instantly |
| `**61*<AI number>**5#` | Your phone rings 5 s, then AI picks up |
| `##002#` | Turn off all forwarding |

Forwarded minutes may be billed by your carrier. OpenAI and Twilio bill per minute.
