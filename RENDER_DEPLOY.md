# Deploying on Render
Easiest: New > Web Service > "Existing image" > ghcr.io/flaresolverr/flaresolverr:latest
Or deploy this repo (it has a Dockerfile). Env vars: LOG_LEVEL=debug (optional). Port 8191 is auto-detected (Render sets PORT).
Test:
curl -X POST https://YOUR-SERVICE.onrender.com/v1 -H "Content-Type: application/json" \
  -d '{"cmd":"request.get","url":"https://www.gsmarena.com/","maxTimeout":60000}'
Note: free tier (512 MB) may be too small for Chromium and sleeps when idle.
