# DealBrain — Vercel + Supabase Deploy Guide (5 Minutes)

## Step 1: Supabase Table Banao (1 Baar)
1. Apne Supabase Dashboard mein jao → **SQL Editor → New Query**.
2. [supabase/schema.sql](supabase/schema.sql) ka poora SQL paste karke **Run** dabao.
3. **Project Settings → API** se ye 2 values copy karo:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY` *(secret — sirf Vercel env mein daalo)*

## Step 2: GitHub Repo Push Karo
```powershell
git init
git add .
git commit -m "DealBrain ready for Vercel + Supabase"
git branch -M main
git remote add origin https://github.com/<USERNAME>/<REPO>.git
git push -u origin main
```
*(Note: `.gitignore` already `.env` aur `.dealbrain-data/` ko safe rakhta hai.)*

## Step 3: Vercel par Deploy Karo
1. https://vercel.com/new par GitHub repo select karo.
2. **Environment Variables** mein ye add karo:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `SUPABASE_STORE_KEY` = `primary` *(optional)*
   - `DEAL_BRAIN_PIN` = apna 4-digit PIN *(recommended for live HTTPS)*
   - `DEAL_BRAIN_SESSION_SECRET` = koi random secret string
   - `CRON_SECRET` = koi random secret string *(Vercel Cron automatically bhejega)*
   - `GEMINI_API_KEY` *(optional — AI synthesis & audio transcription ke liye)*
   - `WHATSAPP_VERIFY_TOKEN` = `dealbrain-verify-token`
   - `WHATSAPP_API_URL` = `https://crmapi1.whatapi.in/api/meta`
   - `WHATSAPP_API_VERSION` = `v19.0`
   - `WHATSAPP_WABA_ID` = `2271318717024110`
   - `WHATSAPP_PHONE_NUMBER_ID` = `1362248490304008`
   - `WHATSAPP_ACCESS_TOKEN` = *(apna `whatapi.in` token)*
3. **Deploy** dabao → live HTTPS URL milega (`https://your-dealbrain.vercel.app`)!

## Step 4: Live Check & WhatsApp Webhook Connect
1. Open `https://your-dealbrain.vercel.app/api/health` → check **`"storage": "supabase"`** aur **`"supabaseOk": true`**.
2. **`whatapi.in` → Webhook Settings**:
   - **Callback URL:** `https://your-dealbrain.vercel.app/api/webhook/whatsapp`
   - **Verify Token:** `dealbrain-verify-token`
   - Subscribe: **`messages`** ✅
3. Apne phone par `https://your-dealbrain.vercel.app` khol kar **Install / Add to Home Screen** karo → WhatsApp **Share → DealBrain** ready!

## Daily Morning & Night Crons
`vercel.json` har roz:
- **`03:00 UTC` (`08:30 AM IST`)** → `/api/cron/morning-brief`
- **`15:30 UTC` (`09:00 PM IST`)** → `/api/cron/night-report`

## Approved `whatapi.in` / Meta Templates (24-Hour Rule se Azaadi)
Free-form WhatsApp messages sirf 24h customer window mein deliver hote hain. **OTP, Forgot PIN, aur Daily Morning/Night reports** ko 24/7 deliver karne ke liye `whatapi.in` → **Templates → Create Template** mein ye 3 templates submit karo (approval ke baad Vercel Env Vars mein names daal do — agar blank rahein to automatic free-form text fallback chalta hai):

1. **OTP Template** (`WHATSAPP_OTP_TEMPLATE_NAME=dealbrain_otp_auth`, Language: `en`, Category: `AUTHENTICATION`, Copy-Code Button: `true`)
   ```text
   *{{1}}* is your verification code. For your security, do not share this code.
   ```
   *(Meta `AUTHENTICATION` template mein Copy-Code URL button hota hai — `WHATSAPP_OTP_TEMPLATE_HAS_BUTTON=true` set karein. Approved ID: `6b2cf1643172006ea643752f`.)*

2. **Morning Plan Template** (`WHATSAPP_MORNING_TEMPLATE_NAME=dealbrain_morning_plan`, Language: `en`, Category: `MARKETING` — Meta reclassified from `UTILITY` upon approval)
   ```text
   DealBrain Morning Plan ({{1}}): Top HOT buyers — {{2}}. Summary: {{3}}. Open: {{4}} in DealBrain.
   ```
   *(Approved ID: `6b2cf0cb97ac2fe035b23cd7`.)*

3. **Night Summary Template** (`WHATSAPP_NIGHT_TEMPLATE_NAME=dealbrain_night_summary`, Language: `en`, Category: `UTILITY`)
   ```text
   DealBrain Night Summary ({{1}}): {{2}}. Top call for tomorrow morning: {{3}}. Open: {{4}} in DealBrain.
   ```
   *(Approved ID: `6b2cf11a3bc4aa7f1fdc8483`.)*

Vercel Environment Variables mein set karo:
- `WHATSAPP_TEMPLATE_LANG=en`
- `WHATSAPP_OTP_TEMPLATE_NAME=dealbrain_otp_auth`
- `WHATSAPP_OTP_TEMPLATE_HAS_BUTTON=true`
- `WHATSAPP_MORNING_TEMPLATE_NAME=dealbrain_morning_plan`
- `WHATSAPP_NIGHT_TEMPLATE_NAME=dealbrain_night_summary`
