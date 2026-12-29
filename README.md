<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

Live app: https://nexrad-weather-pro.onrender.com

AI Studio version: https://nexrad-weather-pro.ai.studio

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Run the app:
   `npm run dev`
3. For city and ZIP search and AI analysis, enter a Gemini API key in the app

## Deploy on Render

| Setting | Value |
|---------|--------|
| **Build Command** | `npm install && npm run build` |
| **Start Command** | `npm start` |

Also set this environment variable on Render (or use the included `render.yaml`):

```
NODE_OPTIONS=--max-old-space-size=320
```

For the background map, set `VITE_CARTO_KEY` to a free key from [CARTO](https://carto.com/basemaps/apikey). The key is read when the app is built, so redeploy after changing it.

The example storm that visitors can open without a key is saved in `public/example/example.json`. To rebuild it with all 10 scans and an analysis written by Gemini, start the app with `npm run dev`, then in a second terminal set `GEMINI_API_KEY` and run `npm run example`. The key is used once and isn't saved. To link straight to the example, add `?example` to the app's address.

**Important:** Do not use `npx tsx server.ts` as the start command — it skips the heap limit and production defaults from `npm start`.

Low-memory mode (smaller images) turns on by itself on Render and on Google Cloud Run, which hosts the AI Studio version. Local runs use full quality.

You can force low-memory mode locally for testing with `RADAR_LOW_MEMORY=true npm run dev`.
