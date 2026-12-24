# Deal Brain — Broker ki WhatsApp Yaaddasht

Standalone, zero-friction AI memory, buyer signal reader, aur post-visit voice copilot for real estate brokers (with 1-click optional sync to **LeadPulse**).

## Quickstart (Zero Install Needed on Node 24+)

```powershell
# Run automated test suite
node --test DealBrain/tests/dealbrain.test.ts

# Start Deal Brain UI & API
node DealBrain/src/server.ts
```

Open `http://localhost:3002`:
1. Click **Load 2-Year Demo Chats** (ya apni WhatsApp `.txt`/`.zip` export upload karein).
2. Try the 3 Hinglish queries (type ya 🎤 Voice Mic se):
   - `"Sharma ji ne last time kya bola tha?"`
   - `"Pichhle 3 mahine mein kis ne 60-70 lakh ka 2BHK maanga tha?"`
   - `"Aaj kis ko call karun jo deal close kar sakta hai?"`
3. Try **Post-Visit Voice Copilot** (`Sample Visit Note` → `Analyze Visit Note` → `Confirm & Save`).
