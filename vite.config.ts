import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // The JARVIS_* half of .env.local, for `npm run dev` as well as `npm start`
  // (which has already loaded it into process.env; the shell still wins).
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env }

  /**
   * The bridge, as seen from this dev server. It stays on loopback; anything
   * that reaches it from another device comes through the proxy below.
   */
  const bridge = `http://127.0.0.1:${Number(env.JARVIS_BRIDGE_PORT) || 8787}`

  /**
   * Extra names this server answers to — the Mac's tailnet name, so the phone
   * can open https://<mac>.<tailnet>.ts.net through `tailscale serve`. The
   * same list the bridge reads, so the two cannot drift apart. Vite refuses
   * every other Host, which is its own guard against DNS rebinding.
   */
  const allowedHosts = (env.JARVIS_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)

  /**
   * One origin for everything. A phone cannot dial ws://localhost:8787 —
   * localhost is the phone — so when the page is not on localhost it talks to
   * the bridge through this server instead (src/config.ts picks that up).
   *
   * Host and Origin are passed through untouched (changeOrigin and
   * rewriteWsOrigin both off), so the bridge's own checks judge the real
   * browser: the tailnet origin passes only because .env.local names it in
   * JARVIS_ALLOWED_ORIGINS / JARVIS_ALLOWED_HOSTS, and any other origin is
   * refused exactly as it would be on a direct connection.
   *
   * Anchored patterns, not prefixes: a bare '/media' would also swallow
   * /mediapipe/*, the hand-tracking runtime this server hosts itself.
   */
  const toBridge = { target: bridge, changeOrigin: false, xfwd: false }
  const proxy = {
    '^/ws(\\?.*)?$': { ...toBridge, ws: true },
    '^/(health|stt|tts)(\\?.*)?$': toBridge,
    '^/(file|img|media|page)\\?': toBridge,
  }

  return {
    plugins: [react()],
    server: {
      // Honour PORT so a second instance can run alongside the first. The bridge
      // only accepts sockets from localhost:5173-5199, so stay inside that range
      // or set JARVIS_ALLOWED_ORIGINS to match.
      port: Number(process.env.PORT) || 5173,
      allowedHosts,
      proxy,
      // No hot reload. It applies a change the instant a file is saved — which,
      // now that JARVIS edits his own interface, means mid-answer and half way
      // through a multi-file change. The bridge watches src/ instead and the page
      // reloads itself when idle (bridge/selfupdate.mjs, the self-update effect
      // in App.tsx). Saved files are still served fresh on that reload.
      hmr: false,
    },
    optimizeDeps: {
      // kokoro-js pulls in `phonemizer`, which carries espeak-ng as inline WASM.
      // Vite's dependency pre-bundler rewrites that initialisation and the
      // language table ends up empty — the symptom is
      // `Invalid language identifier: "en". Should be one of: .` at generate()
      // time, long after the model has loaded successfully. Serving these
      // untouched fixes it.
      exclude: ['kokoro-js', 'phonemizer', '@huggingface/transformers'],
    },
  }
})
