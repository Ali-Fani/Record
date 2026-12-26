import { jsxLocPlugin } from "@builder.io/vite-plugin-jsx-loc";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig, type Plugin, type ViteDevServer } from "vite";
import { publicPlatformScript } from "./server/_core/publicConfig.ts";

// =============================================================================
// Manus Debug Collector - Vite Plugin
// Writes browser logs directly to files, trimmed when exceeding size limit
// =============================================================================

const PROJECT_ROOT = import.meta.dirname;
const LOG_DIR = path.join(PROJECT_ROOT, ".manus-logs");
const MAX_LOG_SIZE_BYTES = 1 * 1024 * 1024; // 1MB per log file
const TRIM_TARGET_BYTES = Math.floor(MAX_LOG_SIZE_BYTES * 0.6); // Trim to 60% to avoid constant re-trimming

type LogSource = "browserConsole" | "networkRequests" | "sessionReplay";

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function trimLogFile(logPath: string, maxSize: number) {
  try {
    if (!fs.existsSync(logPath) || fs.statSync(logPath).size <= maxSize) {
      return;
    }

    const lines = fs.readFileSync(logPath, "utf-8").split("\n");
    const keptLines: string[] = [];
    let keptBytes = 0;

    // Keep newest lines (from end) that fit within 60% of maxSize
    const targetSize = TRIM_TARGET_BYTES;
    for (let i = lines.length - 1; i >= 0; i--) {
      const lineBytes = Buffer.byteLength(`${lines[i]}\n`, "utf-8");
      if (keptBytes + lineBytes > targetSize) break;
      keptLines.unshift(lines[i]);
      keptBytes += lineBytes;
    }

    fs.writeFileSync(logPath, keptLines.join("\n"), "utf-8");
  } catch {
    /* ignore trim errors */
  }
}

function writeToLogFile(source: LogSource, entries: unknown[]) {
  if (entries.length === 0) return;

  ensureLogDir();
  const logPath = path.join(LOG_DIR, `${source}.log`);

  // Format entries with timestamps
  const lines = entries.map((entry) => {
    const ts = new Date().toISOString();
    return `[${ts}] ${JSON.stringify(entry)}`;
  });

  // Append to log file
  fs.appendFileSync(logPath, `${lines.join("\n")}\n`, "utf-8");

  // Trim if exceeds max size
  trimLogFile(logPath, MAX_LOG_SIZE_BYTES);
}

/**
 * Vite plugin to collect browser debug logs
 * - POST /__manus__/logs: Browser sends logs, written directly to files
 * - Files: browserConsole.log, networkRequests.log, sessionReplay.log
 * - Auto-trimmed when exceeding 1MB (keeps newest entries)
 */
function vitePluginManusDebugCollector(): Plugin {
  return {
    name: "manus-debug-collector",

    transformIndexHtml(html) {
      if (process.env.NODE_ENV === "production") {
        return html;
      }
      return {
        html,
        tags: [
          {
            tag: "script",
            attrs: {
              src: "/__manus__/debug-collector.js",
            },
            injectTo: "head",
          },
        ],
      };
    },

    configureServer(server: ViteDevServer) {
      // POST /__manus__/logs: Browser sends logs (written directly to files)
      server.middlewares.use("/__manus__/logs", (req, res, next) => {
        if (req.method !== "POST") {
          return next();
        }

        const handlePayload = (payload: any) => {
          // Write logs directly to files
          if (payload.consoleLogs?.length > 0) {
            writeToLogFile("browserConsole", payload.consoleLogs);
          }
          if (payload.networkRequests?.length > 0) {
            writeToLogFile("networkRequests", payload.networkRequests);
          }
          if (payload.sessionEvents?.length > 0) {
            writeToLogFile("sessionReplay", payload.sessionEvents);
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
        };

        const reqBody = (req as { body?: unknown }).body;
        if (reqBody && typeof reqBody === "object") {
          try {
            handlePayload(reqBody);
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: String(e) }));
          }
          return;
        }

        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString();
        });

        req.on("end", () => {
          try {
            const payload = JSON.parse(body);
            handlePayload(payload);
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: String(e) }));
          }
        });
      });
    },
  };
}

// Static development and static publishing use the same public-value whitelist
// as Express. Runtime-only secrets never enter the browser bundle. Express keeps
// serving this path dynamically when the application server is selected.
function vitePluginPublicPlatformConfig(): Plugin {
  return {
    name: "manus-public-platform-config",
    configureServer(server) {
      server.middlewares.use("/api/platform/config.js", (_req, res) => {
        res.setHeader("Content-Type", "application/javascript");
        res.setHeader("Cache-Control", "no-store");
        res.end(publicPlatformScript());
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "api/platform/config.js", source: publicPlatformScript() });
    },
  };
}

function vitePluginDeepFilterAssets(): Plugin {
  const require = createRequire(import.meta.url);
  const pkgDir = path.dirname(require.resolve("denoise-voice-clarity/package.json"));
  const ortDistDir = path.dirname(require.resolve("onnxruntime-web/wasm"));
  const files = [
    {
      route: "/deepfilternet/voiceClarity.worklet.js",
      outFile: "deepfilternet/voiceClarity.worklet.js",
      sourcePath: path.join(pkgDir, "dist", "voiceClarity.worklet.js"),
      contentType: "application/javascript; charset=utf-8",
    },
    {
      route: "/deepfilternet/denoise_voice_core.js",
      outFile: "deepfilternet/denoise_voice_core.js",
      sourcePath: path.join(pkgDir, "dist", "wasm", "denoise_voice_core.js"),
      contentType: "application/javascript; charset=utf-8",
    },
    {
      route: "/deepfilternet/denoise_voice_core_bg.wasm",
      outFile: "deepfilternet/denoise_voice_core_bg.wasm",
      sourcePath: path.join(pkgDir, "dist", "wasm", "denoise_voice_core_bg.wasm"),
      contentType: "application/wasm",
    },
    {
      route: "/ort/ort-wasm-simd-threaded.mjs",
      outFile: "ort/ort-wasm-simd-threaded.mjs",
      sourcePath: path.join(ortDistDir, "ort-wasm-simd-threaded.mjs"),
      contentType: "application/javascript; charset=utf-8",
    },
    {
      route: "/ort/ort-wasm-simd-threaded.wasm",
      outFile: "ort/ort-wasm-simd-threaded.wasm",
      sourcePath: path.join(ortDistDir, "ort-wasm-simd-threaded.wasm"),
      contentType: "application/wasm",
    },
  ];

  return {
    name: "voicenote-deepfilternet-assets",
    configureServer(server) {
      for (const asset of files) {
        server.middlewares.use(asset.route, (req, res, next) => {
          if (req.method !== "GET" && req.method !== "HEAD") return next();
          if (!fs.existsSync(asset.sourcePath)) {
            res.statusCode = 404;
            res.end("Not found");
            return;
          }
          res.setHeader("Content-Type", asset.contentType);
          res.setHeader("Cache-Control", "public, max-age=3600");
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          fs.createReadStream(asset.sourcePath).pipe(res);
        });
      }
    },
    generateBundle() {
      for (const asset of files) {
        this.emitFile({
          type: "asset",
          fileName: asset.outFile,
          source: fs.readFileSync(asset.sourcePath),
        });
      }
    },
  };
}

function getAppBuildVersion(isBuild: boolean): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf-8")) as {
      version?: string;
    };
    const baseVer = pkg.version || "1.0.0";
    if (!isBuild) {
      return `${baseVer}-dev`;
    }
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 12);
    return `${baseVer}-${stamp}`;
  } catch {
    return "1.0.0";
  }
}

function vitePluginPwaVersion(): Plugin {
  const placeholder = "__VOICENOTE_BUILD_VERSION__";
  let buildVersion = getAppBuildVersion(false);
  return {
    name: "voicenote-pwa-version",
    config(_userConfig, env) {
      buildVersion = getAppBuildVersion(env.command === "build");
      return {
        define: {
          __APP_VERSION__: JSON.stringify(buildVersion),
        },
      };
    },
    configureServer(server) {
      server.middlewares.use("/sw.js", (req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const swPath = path.join(PROJECT_ROOT, "client", "public", "sw.js");
        if (!fs.existsSync(swPath)) return next();
        const content = fs.readFileSync(swPath, "utf-8").replaceAll(placeholder, buildVersion);
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(content);
      });
    },
    closeBundle() {
      const builtSwPath = path.join(PROJECT_ROOT, "dist", "public", "sw.js");
      if (!fs.existsSync(builtSwPath)) return;
      const content = fs.readFileSync(builtSwPath, "utf-8");
      if (content.includes(placeholder)) {
        fs.writeFileSync(builtSwPath, content.replaceAll(placeholder, buildVersion), "utf-8");
      }
    },
  };
}

const plugins = [
  vitePluginPwaVersion(),
  vitePluginPublicPlatformConfig(),
  vitePluginDeepFilterAssets(),
  react(),
  tailwindcss(),
  jsxLocPlugin(),
  vitePluginManusDebugCollector(),
];

export default defineConfig({
  base: process.env.VITE_BASE_PATH || "/",
  plugins,
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
    },
  },
  envDir: path.resolve(import.meta.dirname),
  root: path.resolve(import.meta.dirname, "client"),
  publicDir: path.resolve(import.meta.dirname, "client", "public"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    host: true,
    allowedHosts: [
      ".manuspre.computer",
      ".manus.computer",
      ".manus-asia.computer",
      ".manuscomputer.ai",
      ".manusvm.computer",
      "localhost",
      "127.0.0.1",
    ],
    fs: {
      strict: true,
      // Setting deny replaces Vite's defaults, so they are repeated here first. Then dotfiles, and the
      // browser debug logs: they can hold request data of the people testing the Preview.
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.*", "**/.manus-logs/**"],
    },
  },
});
