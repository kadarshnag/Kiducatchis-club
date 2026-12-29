# Kiducatchis WhatsApp Poll Bot

Lightweight Node.js + Baileys service that automates your daily training poll, live vote/unvote syncing to Supabase, and nightly friendly points-only leaderboard.

## What it does
- **10:00 AM IST (daily):** Posts a multi-select poll in your WhatsApp group:
  - **Mon–Sat:**
    - `Throw sets (3 pts)` → `throwset`
    - `Personal training / gym / run / game at LA (2 pts)` → `personal`
  - **Sundays only:** Adds `Sunday practice (8 pts)` → `sunday_practice`
  - *(Point values automatically follow your tournament's `tournament_point_programs` settings, defaulting to 8 / 3 / 2.)*
- **Live vote & unvote sync:** Selecting adds/upserts the point row; unselecting deletes that row from `training_point_logs` (only rows tagged `source = 'whatsapp_poll'`). Your website leaderboard updates live via Supabase Realtime.
- **Every Sunday 8:00 PM IST:** Posts a styled, friendly, points-only leaderboard (bold/italic/monospace, no water-bottle or game-time warnings). Anyone in the group can also pull it anytime with `!leaderboard` (or `!board`).

## Setup (5 minutes)

1. **Run the SQL migration once** in Supabase SQL Editor:
   - [upgrade-whatsapp-automation.sql](../supabase/upgrade-whatsapp-automation.sql)

2. **Install dependencies:**
   ```bash
   cd whatsapp-bot
   npm install
   ```

3. **Create `.env`:**
   ```bash
   cp .env.example .env
   ```
   Fill in `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and your `ADMIN_PHONES` (with country code, e.g. `919876543210`).

4. **Start and link your dedicated club WhatsApp number:**
   ```bash
   npm start
   ```
   Scan the QR code in the terminal using **WhatsApp → Linked Devices → Link a Device** on your club phone number.

5. **Find your group JID:**
   From your admin WhatsApp number, send `!groups` to the bot. Copy the group's `...@g.us` ID into `WHATSAPP_GROUP_JID` in `.env` and restart.

6. **Link players once using their ID (no SQL needed):**
   Send `!players` to see every roster player's 8-character ID, then run:
   ```text
   !link 919876543210 a1b2c3d4
   ```
   *(Full profile UUIDs from the site URL `/profile/<uuid>` also work!)*
   If a player already voted before being linked, their pending vote is automatically replayed!

## Admin Commands
- `!groups` — list groups and their JIDs
- `!players` — list active tournament roster players with their 8-char ID and link status
- `!link <phone> <id>` — link a player's WhatsApp number by 8-char ID or full UUID (also accepts name)
- `!unlink <all | phone | id>` — unlink one player, one phone, or all linked players
- `!recalc` — recalculate all WhatsApp vote/unvote logs for the active tournament (same RPC as the website button)
- `!poll` — post today's poll immediately
- `!leaderboard` (or `!board`) — post the styled leaderboard anytime (works for everyone in the club group and admins)
- `!status` — show active tournament, point rules, schedules, and linked player count

## Hosting 24/7 (Note: NOT Vercel)
Vercel is **serverless** (no persistent WebSocket, no persistent disk for `auth_info/`, and no always-on cron loop), so keep your React site on Vercel and run **only `whatsapp-bot/`** on an always-on host:
- **Free 24/7:** **Oracle Cloud Always Free VM** (Ubuntu Micro) — install Node 20+, copy `whatsapp-bot/`, run under `pm2` or Docker.
- **Easiest Docker deploy:** **Railway**, **Fly.io**, or **Koyeb** using the included [Dockerfile](Dockerfile) — mount a persistent volume at `/data/auth_info` (already set as `ENV AUTH_DIR=/data/auth_info` in the Dockerfile) and copy your `.env` values into the host's environment variables.
- Avoid sleeping free tiers, otherwise live votes and scheduled posts will be missed.

## Notes
- Always use a **dedicated club phone number** (unofficial linked-device bots run outside Meta's official Cloud API).
- Never commit `.env` or `auth_info/`. Both are excluded in `.gitignore`.
