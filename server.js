import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import ffmpegPath from "ffmpeg-static";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 8000);
const API_SECRET = (process.env.YT_DOWNLOADER_SECRET || "").trim();
const FILE_TTL_MS = Number(process.env.FILE_TTL_SECONDS || 3600) * 1000;
const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

const CACHE_DIR = path.join(__dirname, "tmp_cache");
const COOKIES_FILE = path.join(__dirname, "cookies.txt");

fs.mkdirSync(CACHE_DIR, { recursive: true });

const BINARY_NAME =
  process.platform === "win32"
    ? "yt-dlp.exe"
    : process.platform === "darwin"
      ? "yt-dlp_macos"
      : "yt-dlp_linux";

const BINARY_PATH = path.join(__dirname, BINARY_NAME);
const BINARY_DOWNLOAD_URL = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${BINARY_NAME}`;

const inFlightDownloads = new Map(); // videoId -> Promise<string>
const activeProcesses = new Map();   // videoId -> ChildProcess
const progressMap = new Map();       // videoId -> progress object
let binaryReadyPromise = null;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type, X-API-Key",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type"
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...CORS_HEADERS
  });
  res.end(JSON.stringify(data));
}

function stripAnsi(str) {
  return String(str || "").replace(/\x1b\[[0-9;]*m/g, "");
}

function cleanText(val) {
  const s = stripAnsi(val).trim();
  if (!s || s === "NA" || s === "N/A" || s === "Unknown" || s === "None") return "";
  return s;
}

function setProgress(videoId, patch) {
  const prev = progressMap.get(videoId) || {
    stage: "preparing",
    percent: 0,
    speed: "",
    eta: "",
    downloadedBytes: 0,
    totalBytes: 0,
    error: "",
    updatedAt: Date.now()
  };

  const next = {
    ...prev,
    ...patch,
    updatedAt: Date.now()
  };

  if (typeof patch.percent === "number" && patch.stage !== "error") {
    next.percent = Math.max(prev.percent || 0, Math.min(95, Math.round(patch.percent)));
  }

  progressMap.set(videoId, next);
  return next;
}

function killProcessTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
    } else {
      proc.kill("SIGTERM");
    }
  } catch {}
}

async function removePartialFiles(videoId) {
  try {
    const entries = await fsp.readdir(CACHE_DIR);
    for (const file of entries) {
      if (file.startsWith(`${videoId}.`)) {
        await fsp.unlink(path.join(CACHE_DIR, file)).catch(() => {});
      }
    }
  } catch {}
}

async function ensureYtDlpBinary() {
  if (fs.existsSync(BINARY_PATH) && fs.statSync(BINARY_PATH).size > 1_000_000) {
    return BINARY_PATH;
  }
  if (!binaryReadyPromise) {
    binaryReadyPromise = (async () => {
      console.log(`Downloading standalone ${BINARY_NAME} (no Python required)...`);
      const res = await fetch(BINARY_DOWNLOAD_URL, { redirect: "follow" });
      if (!res.ok) {
        throw new Error(`Failed to download ${BINARY_NAME} (HTTP ${res.status}).`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      const tmpPath = `${BINARY_PATH}.download`;
      await fsp.writeFile(tmpPath, buffer);
      await fsp.rename(tmpPath, BINARY_PATH);
      if (process.platform !== "win32") {
        await fsp.chmod(BINARY_PATH, 0o755);
      }
      console.log(`Ready: ${BINARY_PATH}`);
      return BINARY_PATH;
    })().finally(() => {
      binaryReadyPromise = null;
    });
  }
  return binaryReadyPromise;
}

async function cleanupExpiredFiles() {
  const now = Date.now();
  try {
    const entries = await fsp.readdir(CACHE_DIR);
    for (const file of entries) {
      if (!file.endsWith(".mp4")) continue;
      const fullPath = path.join(CACHE_DIR, file);
      const stat = await fsp.stat(fullPath).catch(() => null);
      if (stat && now - stat.mtimeMs > FILE_TTL_MS) {
        await fsp.unlink(fullPath).catch(() => {});
      }
    }
  } catch {}
}

function runYtDlp(videoId, quality, outputPath) {
  return new Promise(async (resolve, reject) => {
    try {
      progressMap.set(videoId, {
        stage: "preparing",
        percent: 1,
        speed: "",
        eta: "",
        downloadedBytes: 0,
        totalBytes: 0,
        error: "",
        updatedAt: Date.now()
      });

      const binPath = await ensureYtDlpBinary();
      const maxHeight = Math.min(1080, Math.max(144, Number(quality) || 720));
      const outTemplate = path.join(CACHE_DIR, `${videoId}.%(ext)s`);

      const args = [
        "--js-runtimes",
        "node",
        "--no-playlist",
        "--no-warnings",
        "--no-color",
        "--progress",
        "--newline",
        "--progress-template",
        "download:SF_PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.fragment_index)s|%(progress.fragment_count)s",
        "--progress-template",
        "postprocess:SF_POST|%(progress.status)s",
        "--retries",
        "3",
        "--fragment-retries",
        "3",
        "-f",
        `bestvideo[height<=${maxHeight}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${maxHeight}][ext=mp4]/best[ext=mp4]/best`,
        "--merge-output-format",
        "mp4",
        "-o",
        outTemplate
      ];

      if (ffmpegPath && fs.existsSync(ffmpegPath)) {
        args.push("--ffmpeg-location", ffmpegPath);
      }

      if (fs.existsSync(COOKIES_FILE)) {
        args.push("--cookies", COOKIES_FILE);
      }

      args.push(`https://www.youtube.com/watch?v=${videoId}`);

      console.log(`[yt-dlp] Starting download for ${videoId} (max ${maxHeight}p)...`);

      const proc = spawn(binPath, args, {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          FORCE_COLOR: "0"
        }
      });

      activeProcesses.set(videoId, proc);

      let stderr = "";
      let lineBuffer = "";
      let streamPass = 0;
      let lastRawPct = 0;
      let lastLoggedPct = -1;

      const handleLine = (rawLine) => {
        const trimmed = stripAnsi(rawLine).trim();
        if (!trimmed) return;

        if (trimmed.startsWith("[download] Destination:")) {
          streamPass += 1;
          lastRawPct = 0;
          setProgress(videoId, { stage: "downloading", percent: Math.max(2, streamPass > 1 ? 80 : 2) });
          return;
        }

        if (
          trimmed.startsWith("SF_POST|") ||
          trimmed.startsWith("[Merger]") ||
          trimmed.startsWith("[VideoRemuxer]") ||
          trimmed.startsWith("[Fixup")
        ) {
          setProgress(videoId, {
            stage: "merging",
            percent: 91,
            speed: "",
            eta: ""
          });
          console.log(`[yt-dlp] Merging streams for ${videoId}...`);
          return;
        }

        if (trimmed.startsWith("SF_PROG|")) {
          const parts = trimmed.split("|");
          const pctStr = cleanText(parts[1]).replace("%", "");
          const speed = cleanText(parts[2]);
          const eta = cleanText(parts[3]);
          const dlBytes = Number(cleanText(parts[4])) || 0;
          const totBytes = Number(cleanText(parts[5])) || Number(cleanText(parts[6])) || 0;
          const fragIdx = Number(cleanText(parts[7])) || 0;
          const fragCount = Number(cleanText(parts[8])) || 0;

          let rawPct = parseFloat(pctStr);
          if (Number.isNaN(rawPct) && dlBytes > 0 && totBytes > 0) {
            rawPct = (dlBytes / totBytes) * 100;
          }
          if (Number.isNaN(rawPct) && fragIdx > 0 && fragCount > 0) {
            rawPct = (fragIdx / fragCount) * 100;
          }

          if (!Number.isNaN(rawPct)) {
            if (streamPass === 0) streamPass = 1;
            if (lastRawPct > 85 && rawPct < 15) {
              streamPass = Math.max(2, streamPass + 1);
            }
            lastRawPct = rawPct;

            const mappedPct =
              streamPass <= 1
                ? Math.max(2, Math.round(rawPct * 0.8))
                : Math.min(90, 80 + Math.round(rawPct * 0.1));

            setProgress(videoId, {
              stage: "downloading",
              percent: mappedPct,
              speed,
              eta,
              downloadedBytes: dlBytes,
              totalBytes: totBytes
            });

            if (mappedPct - lastLoggedPct >= 15) {
              lastLoggedPct = mappedPct;
              console.log(`[yt-dlp] ${videoId}: ${mappedPct}% ${speed ? `(${speed})` : ""}`);
            }
          } else if (dlBytes > 0) {
            setProgress(videoId, {
              stage: "downloading",
              percent: Math.max(5, progressMap.get(videoId)?.percent || 5),
              speed,
              eta,
              downloadedBytes: dlBytes,
              totalBytes: totBytes
            });
          }
          return;
        }

        // Fallback parser for default "[download]  42.3% of ..." output
        const fallbackMatch = trimmed.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (fallbackMatch) {
          const rawPct = parseFloat(fallbackMatch[1]);
          if (!Number.isNaN(rawPct)) {
            if (streamPass === 0) streamPass = 1;
            const mappedPct =
              streamPass <= 1
                ? Math.max(2, Math.round(rawPct * 0.8))
                : Math.min(90, 80 + Math.round(rawPct * 0.1));
            setProgress(videoId, {
              stage: "downloading",
              percent: mappedPct
            });
          }
        }
      };

      const consumeChunk = (chunk) => {
        lineBuffer += chunk.toString();
        const lines = lineBuffer.split(/\r\n|\n|\r/);
        lineBuffer = lines.pop() || "";
        for (const l of lines) handleLine(l);
      };

      proc.stdout.on("data", consumeChunk);
      proc.stderr.on("data", (chunk) => {
        const text = chunk.toString();
        stderr += text;
        consumeChunk(text);
      });

      proc.on("error", (err) => {
        activeProcesses.delete(videoId);
        const msg = `Failed to launch ${BINARY_NAME}: ${err.message}`;
        setProgress(videoId, { stage: "error", error: msg });
        reject(new Error(msg));
      });

      proc.on("close", (code, signal) => {
        activeProcesses.delete(videoId);
        if (lineBuffer.trim()) handleLine(lineBuffer);

        // If user cancelled via /cancel, progressMap was already cleared
        if (!progressMap.has(videoId)) {
          return reject(new Error("Download cancelled."));
        }

        if (code !== 0) {
          const lower = stderr.toLowerCase();
          let errMsg = `YouTube extraction failed: ${(stripAnsi(stderr).trim() || `exit ${code || signal}`).slice(0, 220)}`;
          if (lower.includes("sign in to confirm") || lower.includes("bot")) {
            errMsg = "YouTube requested bot verification. Export cookies.txt into yt-node-service/ and retry.";
          } else if (lower.includes("private video")) {
            errMsg = "This YouTube video is private and cannot be downloaded.";
          } else if (lower.includes("unavailable") || lower.includes("not available")) {
            errMsg = "This YouTube video is unavailable or geo-restricted.";
          }
          console.error(`[yt-dlp] Error for ${videoId}: ${errMsg}`);
          setProgress(videoId, { stage: "error", error: errMsg });
          return reject(new Error(errMsg));
        }

        if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
          const finalSize = fs.statSync(outputPath).size;
          console.log(`[yt-dlp] Ready ${videoId} (${(finalSize / (1024 * 1024)).toFixed(1)} MB)`);
          setProgress(videoId, {
            stage: "ready",
            percent: 93,
            speed: "",
            eta: "",
            downloadedBytes: finalSize,
            totalBytes: finalSize,
            error: ""
          });
          return resolve(outputPath);
        }

        const files = fs
          .readdirSync(CACHE_DIR)
          .filter((f) => f.startsWith(`${videoId}.`) && !f.endsWith(".part") && !f.endsWith(".ytdl"));
        if (files.length > 0) {
          const fallbackPath = path.join(CACHE_DIR, files[0]);
          if (fallbackPath !== outputPath) {
            fs.renameSync(fallbackPath, outputPath);
          }
          const finalSize = fs.statSync(outputPath).size;
          console.log(`[yt-dlp] Ready ${videoId} (${(finalSize / (1024 * 1024)).toFixed(1)} MB)`);
          setProgress(videoId, {
            stage: "ready",
            percent: 93,
            speed: "",
            eta: "",
            downloadedBytes: finalSize,
            totalBytes: finalSize,
            error: ""
          });
          return resolve(outputPath);
        }

        const msg = "Download completed but output video file was not found.";
        setProgress(videoId, { stage: "error", error: msg });
        reject(new Error(msg));
      });
    } catch (err) {
      activeProcesses.delete(videoId);
      setProgress(videoId, { stage: "error", error: err.message });
      reject(err);
    }
  });
}

function startVideoJob(videoId, quality) {
  const outputPath = path.join(CACHE_DIR, `${videoId}.mp4`);
  if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
    const size = fs.statSync(outputPath).size;
    const ready = {
      stage: "ready",
      percent: 93,
      speed: "",
      eta: "",
      downloadedBytes: size,
      totalBytes: size,
      error: "",
      updatedAt: Date.now()
    };
    progressMap.set(videoId, ready);
    return Promise.resolve(outputPath);
  }

  if (inFlightDownloads.has(videoId)) {
    return inFlightDownloads.get(videoId);
  }

  const job = runYtDlp(videoId, quality, outputPath).finally(() => {
    inFlightDownloads.delete(videoId);
  });

  // Prevent unhandled rejection when triggered asynchronously via /start
  job.catch(() => {});
  inFlightDownloads.set(videoId, job);
  return job;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (reqUrl.pathname === "/health") {
    return sendJson(res, 200, {
      status: "ok",
      runtime: "node",
      ytDlpReady: fs.existsSync(BINARY_PATH),
      ffmpegReady: Boolean(ffmpegPath && fs.existsSync(ffmpegPath)),
      cookiesLoaded: fs.existsSync(COOKIES_FILE)
    });
  }

  if (API_SECRET && req.headers["x-api-key"] !== API_SECRET) {
    return sendJson(res, 401, { error: "Unauthorized download service key." });
  }

  const videoId = (reqUrl.searchParams.get("videoId") || "").trim();
  const quality = (reqUrl.searchParams.get("quality") || "720").trim();

  // 1. Non-blocking Start endpoint
  if (reqUrl.pathname === "/start" && req.method === "GET") {
    if (!VIDEO_ID_RE.test(videoId)) {
      return sendJson(res, 400, { error: "Invalid YouTube videoId." });
    }
    await cleanupExpiredFiles();
    startVideoJob(videoId, quality);
    const state = progressMap.get(videoId) || {
      stage: "preparing",
      percent: 1,
      speed: "",
      eta: "",
      downloadedBytes: 0,
      totalBytes: 0,
      error: ""
    };
    return sendJson(res, 200, state);
  }

  // 2. Live Progress endpoint
  if (reqUrl.pathname === "/progress" && req.method === "GET") {
    if (!VIDEO_ID_RE.test(videoId)) {
      return sendJson(res, 400, { error: "Invalid YouTube videoId." });
    }

    const current = progressMap.get(videoId);
    if (current) {
      return sendJson(res, 200, current);
    }

    const cachedPath = path.join(CACHE_DIR, `${videoId}.mp4`);
    if (fs.existsSync(cachedPath) && fs.statSync(cachedPath).size > 0) {
      const size = fs.statSync(cachedPath).size;
      return sendJson(res, 200, {
        stage: "ready",
        percent: 93,
        speed: "",
        eta: "",
        downloadedBytes: size,
        totalBytes: size,
        error: ""
      });
    }

    return sendJson(res, 200, {
      stage: "idle",
      percent: 0,
      speed: "",
      eta: "",
      downloadedBytes: 0,
      totalBytes: 0,
      error: ""
    });
  }

  // 3. Cancel active yt-dlp job cleanly
  if (reqUrl.pathname === "/cancel" && req.method === "GET") {
    if (!VIDEO_ID_RE.test(videoId)) {
      return sendJson(res, 400, { error: "Invalid YouTube videoId." });
    }
    progressMap.delete(videoId);
    const proc = activeProcesses.get(videoId);
    if (proc) {
      killProcessTree(proc);
      activeProcesses.delete(videoId);
    }
    inFlightDownloads.delete(videoId);
    await removePartialFiles(videoId);
    console.log(`[yt-dlp] Cancelled job for ${videoId}`);
    return sendJson(res, 200, { cancelled: true });
  }

  // 4. Stream completed MP4 with HTTP Range support
  if (reqUrl.pathname !== "/download" || (req.method !== "GET" && req.method !== "HEAD")) {
    return sendJson(res, 404, { error: "Not found" });
  }

  if (!VIDEO_ID_RE.test(videoId)) {
    return sendJson(res, 400, { error: "Invalid YouTube videoId." });
  }

  try {
    await cleanupExpiredFiles();
    const filePath = await startVideoJob(videoId, quality);
    const stat = await fsp.stat(filePath);
    const fileSize = stat.size;

    const rangeHeader = req.headers.range;
    let start = 0;
    let end = fileSize - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (match) {
        start = Number(match[1]);
        if (match[2]) {
          end = Math.min(Number(match[2]), fileSize - 1);
        }
        if (start >= fileSize) {
          res.writeHead(416, {
            ...CORS_HEADERS,
            "Content-Range": `bytes */${fileSize}`
          });
          res.end();
          return;
        }
        statusCode = 206;
      }
    }

    const contentLength = end - start + 1;
    const headers = {
      ...CORS_HEADERS,
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Content-Length": String(contentLength),
      "Cache-Control": "no-store"
    };

    if (statusCode === 206) {
      headers["Content-Range"] = `bytes ${start}-${end}/${fileSize}`;
    }

    res.writeHead(statusCode, headers);

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    const readStream = fs.createReadStream(filePath, { start, end });
    req.on("close", () => readStream.destroy());
    readStream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    readStream.pipe(res);
  } catch (err) {
    console.error("YouTube Node download error:", err);
    return sendJson(res, 502, {
      error: err?.message || "Failed to download YouTube video."
    });
  }
});

ensureYtDlpBinary().catch((err) => {
  console.warn("yt-dlp pre-download warning (will retry on first request):", err.message);
});

const HOST = process.env.HOST || "0.0.0.0";
server.listen(PORT, HOST, () => {
  console.log(`StudyFlow Node YouTube downloader listening on http://${HOST}:${PORT}`);
});