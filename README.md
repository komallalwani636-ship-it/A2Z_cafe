# A2Z Food Corner – Billing Counter

Billing, order history, day summary and Bluetooth thermal printing for A2Z Food Corner.

- `public/index.html` – the billing app
- `api/index.js` – Vercel serverless function (all `/api/*` routes)
- `lib/app.js` – API logic + storage (Postgres, or a local JSON file when no database is set)
- `server.js` – run everything on your own computer

## Deploy on Vercel (free)

1. vercel.com → **Add New… → Project** → import the `A2Z_cafe` GitHub repo.
   Framework preset: **Other**. Leave build settings empty. **Deploy**.
2. Project → **Storage** tab → **Create Database** → **Neon** (Serverless Postgres, free plan) → connect it to this project.
   This adds `DATABASE_URL` automatically.
3. Project → **Settings → Environment Variables**, add:
   - `APP_PIN` – your shop PIN, e.g. `482916`
   - `SESSION_SECRET` – any long random text
4. **Deployments** → latest → **⋯ → Redeploy** (so the new variables are used).
5. Open `https://<project>.vercel.app/healthz` – it should show `"storage":"postgres"`.

## Run on your laptop

```
npm install
set APP_PIN=1234      (PowerShell: $env:APP_PIN="1234")
node server.js
```
Open http://localhost:3000. Without a database URL it saves to `data/db.json`.

## Printing

Top bar → 🖨 Printer:
- **Bluetooth (direct)** – BLE thermal printers, Chrome on Android / Windows / Mac. Tap Connect, pick the printer.
- **RawBT (Android)** – printers that pair only in phone Bluetooth settings. Install "RawBT" from Play Store and pair the printer in it once.
- **Normal print** – USB or installed printers.

iPhone browsers don't support Web Bluetooth.

## Changing the PIN

Change `APP_PIN` in Vercel → Settings → Environment Variables, then redeploy.

## Auto-send bills on WhatsApp (Meta Cloud API)

Add these Environment Variables in Vercel → **Settings → Environment Variables**, then redeploy:
- `WHATSAPP_TOKEN` – Permanent System User access token from Meta Business Manager
- `WHATSAPP_PHONE_ID` – Phone Number ID for `9422922091` from Meta WhatsApp Manager
- `WHATSAPP_BUSINESS_PHONE` – `9422922091`
- `WHATSAPP_TEMPLATE` – Name of your approved Utility template (e.g. `a2z_bill_receipt`)
- `WHATSAPP_LANG` – Template language code (default `en`)

Recommended approved **Utility** template body (5 parameters):
```
Thank you for visiting A2Z Café, {{1}}!
Bill: {{2}}
Items: {{3}}
Total Paid: {{4}}
Order: {{5}}
We hope you enjoyed your meal. Visit again!
```

