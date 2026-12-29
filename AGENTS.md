# Notes for AI agents and contributors

- **Visitors bring their own Gemini key. Keep it that way.** The key box is
  `components/ApiKeySettings.tsx`. The key stays in the visitor's browser and is sent to our
  server in the `x-gemini-key` header. The server uses it for that one request.
- Never fall back to a `GEMINI_API_KEY` from the server. This is a public demo, so every
  visitor's search would be charged to the owner.
- Never store or log a visitor's key.
- The saved example must stay honest: a real past scan, marked as not current, with
  `analysisBy` naming whoever wrote the analysis. Only `npm run example` may set it to Gemini.
- Gemini calls belong on the server (`server.ts`), not in the browser.
- Memory is limited to 512 MB on Render. Read scans with `readLowestSweep`, not all at once.
- Level II speeds are in metres per second. The color tables and labels are in knots.
- Don't draw text on server images: the servers may have no fonts, so it turns into boxes.
- Use npm and keep `package-lock.json` up to date. Don't add other lock files.
- `main` deploys to Render. Work on a branch and open a pull request.
