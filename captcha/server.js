const http = require("http");
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 9977);
const THRESHOLD = process.env.DUCK_THRESHOLD || "0.2";
const THREADS = process.env.ORT_THREADS || "4";
const MAX_BODY = 20 * 1024 * 1024;
const MAX_CONCURRENCY = Number(process.env.MAX_CONCURRENCY || 2);
const TTA = process.env.DUCK_TTA === "1";
const TOPK_COUNT = Number(process.env.TOPK_COUNT || 9);
const TOPK_K = Number(process.env.TOPK_K || 3);

const PY = process.env.PYTHON || "python";
const SCRIPT = path.join(__dirname, "duck_check.py");

const EXT_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
};

let active = 0;
const waiting = [];

async function withSlot(fn) {
  if (active >= MAX_CONCURRENCY) {
    await new Promise((resolve) => waiting.push(resolve));
  }
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  }
}

function runCheckMany(files) {
  const args = [SCRIPT, "--json", "--threads", THREADS, "--threshold", THRESHOLD];
  if (TTA) args.push("--tta");
  args.push(...files);
  return new Promise((resolve, reject) => {
    execFile(
      PY,
      args,
      { timeout: 30000 + files.length * 5000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const lines = String(stdout).trim().split("\n").filter(Boolean);
        if (!lines.length) {
          return reject(new Error(err ? stderr || err.message : "no output"));
        }
        try {
          resolve(lines.map((line) => JSON.parse(line)));
        } catch (e) {
          reject(new Error("bad python output: " + lines.join(" | ")));
        }
      }
    );
  });
}

function runCheck(file) {
  return runCheckMany([file]).then((results) => results[0]);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

const BASE64_RE = /^[A-Za-z0-9+/_\-\s]+={0,2}$/;

function writeTemp(buf, ext, index) {
  const file = path.join(
    os.tmpdir(),
    `duck-topk-${index}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`
  );
  fs.writeFileSync(file, buf);
  return { index, file, cleanup: file };
}

function parseImageEntry(entry, fallbackIndex) {
  let index = fallbackIndex;
  let raw = entry;
  if (entry && typeof entry === "object" && !Buffer.isBuffer(entry)) {
    if (Number.isInteger(entry.index)) index = entry.index;
    else if (Number.isInteger(entry.id)) index = entry.id;
    raw = entry.image ?? entry.dataUrl ?? entry.base64 ?? entry.data;
    if (raw == null) {
      throw Object.assign(new Error("图片项缺少 image/base64/path 字段"), { status: 400 });
    }
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw Object.assign(
      new Error("图片必须是 data URL、base64 或本地路径字符串"),
      { status: 400 }
    );
  }

  const dataUrl = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(raw);
  if (dataUrl) {
    const mime = String(dataUrl[1] || "image/jpeg").toLowerCase();
    if (!mime.startsWith("image/")) {
      throw Object.assign(new Error("只支持 image/* 的 data URL"), { status: 415 });
    }
    const buf = Buffer.from(dataUrl[3], "base64");
    if (!buf.length) {
      throw Object.assign(new Error("data URL 内容为空"), { status: 400 });
    }
    return writeTemp(buf, EXT_BY_MIME[mime] || ".jpg", index);
  }

  const compact = raw.replace(/\s+/g, "");
  if (compact.length >= 16 && BASE64_RE.test(compact)) {
    const buf = Buffer.from(
      compact.replace(/-/g, "+").replace(/_/g, "/"),
      "base64"
    );
    if (buf.length) return writeTemp(buf, ".jpg", index);
  }

  throw Object.assign(
    new Error("图片必须是 data URL 或 base64，不接受本地路径"),
    { status: 400 }
  );
}

async function handleTopK(req, res) {
  if (req.method !== "POST") return send(res, 405, { error: "只支持 POST" });
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim();
  if (ctype !== "application/json") {
    return send(res, 415, {
      error: '请用 application/json: {"images":[...],"k":3}',
    });
  }

  const body = await readBody(req);
  let data;
  try {
    data = JSON.parse(body.toString("utf8") || "{}");
  } catch (e) {
    return send(res, 400, { error: "JSON 解析失败" });
  }

  const list = Array.isArray(data) ? data : data.images || data.tiles || data.files;
  if (!Array.isArray(list) || !list.length) {
    return send(res, 400, { error: "缺少 images 数组" });
  }
  const expected = Number(data.count == null ? TOPK_COUNT : data.count) || 0;
  if (expected > 0 && list.length !== expected) {
    return send(res, 400, {
      error: `需要 ${expected} 张图片，收到 ${list.length} 张`,
    });
  }
  const k = Math.min(
    Math.max(1, Number(data.k == null ? TOPK_K : data.k) || TOPK_K),
    list.length
  );

  const prepared = [];
  try {
    for (let i = 0; i < list.length; i++) {
      prepared.push(parseImageEntry(list[i], i));
    }
    const found = await withSlot(() =>
      runCheckMany(prepared.map((p) => p.file))
    );
    const byPath = new Map(found.map((r) => [path.resolve(r.path), r]));
    const results = prepared.map((p) => {
      const r = byPath.get(path.resolve(p.file));
      return {
        index: p.index,
        confidence: r ? Number(r.confidence) || 0 : 0,
      };
    });
    results.sort((a, b) => b.confidence - a.confidence);

    const indices = [];
    const seen = new Set();
    for (const r of results) {
      if (indices.length >= k) break;
      if (seen.has(r.index)) continue;
      seen.add(r.index);
      indices.push(r.index);
    }
    if (indices.length < k) {
      return send(res, 400, {
        error: `唯一索引不足 ${k} 个（只有 ${indices.length} 个）`,
      });
    }
    for (const r of results) {
      const picked = seen.has(r.index);
      r.duck = picked;
      r.isDuck = picked;
    }
    send(res, 200, { indices, k, count: list.length, results });
  } catch (e) {
    send(res, e.status || 500, { error: e.message });
  } finally {
    for (const p of prepared) if (p.cleanup) fs.unlink(p.cleanup, () => {});
  }
}

async function handleCheck(req, res, url, simple) {
  const ctype = String(req.headers["content-type"] || "").split(";")[0].trim();

  if (req.method !== "POST") {
    return send(res, 405, { error: "只支持 POST image/* 原始二进制" });
  }
  if (!ctype.startsWith("image/")) {
    return send(res, 415, {
      error: "请用 image/* 原始二进制上传（不接收本地路径）",
    });
  }

  const body = await readBody(req);
  if (!body.length) return send(res, 400, { error: "空请求体" });
  const ext = EXT_BY_MIME[ctype] || ".jpg";
  const file = path.join(
    os.tmpdir(),
    `duck-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`
  );
  fs.writeFileSync(file, body);
  const cleanup = file;

  try {
    const abs = path.resolve(file);
    const r = await withSlot(() => runCheck(abs));
    if (simple) {
      return send(res, 200, { isDuck: r.duck });
    }
    send(res, 200, {
      duck: r.duck,
      answer: r.duck ? "是" : "不是",
      confidence: r.confidence,
      threshold: Number(THRESHOLD),
      top: r.top,
    });
  } catch (e) {
    send(res, 500, { error: e.message });
  } finally {
    if (cleanup) fs.unlink(cleanup, () => {});
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);

    if (url.pathname === "/health") {
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/") {
      if (req.method !== "POST") {
        return send(res, 200, {
          error: "POST 图片到 / ，返回 {\"isDuck\":true|false}",
        });
      }
      return await handleCheck(req, res, true);
    }
    if (url.pathname === "/topk" || url.pathname === "/accurate") {
      return await handleTopK(req, res);
    }
    if (url.pathname === "/check") {
      return await handleCheck(req, res, false);
    }
    send(res, 404, {
      error:
        "用法: POST /check (image/* 二进制) | POST /topk {\"images\":[...9张...],\"k\":3}",
    });
  } catch (e) {
    send(res, e.status || 500, { error: e.message });
  }
});

server.requestTimeout = 60000;
server.listen(PORT, HOST, () => {
  console.log(`duck api listening on http://${HOST}:${PORT}`);
});
