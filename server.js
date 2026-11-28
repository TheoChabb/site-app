const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

const ROOT_DIR = __dirname;
const DEFAULT_DATA_DIR = path.join(ROOT_DIR, "data");
const DEFAULT_PORT = 8000;
const ONLINE_WINDOW_MS = 30000;
const DEFAULT_BOARD = {
  board_id: "esp8266-chambre",
  last_seen: "",
  rssi: "",
  lamp_chambre_cmd: "0",
  lamp_chambre_state: "0",
  lamp_bureau_cmd: "0",
  lamp_bureau_state: "0",
  door_locked_cmd: "1",
  door_locked_state: "1",
  door_open_state: "0",
  alarm_armed_cmd: "0",
  alarm_armed_state: "0",
  alarm_mode_cmd: "siren",
  alarm_light_id_cmd: "chambre",
  alarm_light_minutes_cmd: "10",
  motion_detected_state: "0",
  buzzer_command_id: "0",
  buzzer_ack_id: "0"
};
const COMMAND_FIELDS = {
  lamp_chambre: { field: "lamp_chambre_cmd", kind: "boolean" },
  lamp_bureau: { field: "lamp_bureau_cmd", kind: "boolean" },
  door_locked: { field: "door_locked_cmd", kind: "boolean" },
  alarm_armed: { field: "alarm_armed_cmd", kind: "boolean" },
  alarm_mode: { field: "alarm_mode_cmd", kind: "alarm_mode" },
  alarm_light: { field: "alarm_light_id_cmd", kind: "light_id" },
  alarm_light_minutes: { field: "alarm_light_minutes_cmd", kind: "minutes" },
  buzzer: { field: "buzzer_command_id", kind: "pulse" }
};
const REPORT_FIELDS = {
  lamp_chambre: { field: "lamp_chambre_state", kind: "boolean" },
  lamp_bureau: { field: "lamp_bureau_state", kind: "boolean" },
  door_locked: { field: "door_locked_state", kind: "boolean" },
  door_open: { field: "door_open_state", kind: "boolean" },
  alarm_armed: { field: "alarm_armed_state", kind: "boolean" },
  motion_detected: { field: "motion_detected_state", kind: "boolean" },
  buzzer_ack_id: { field: "buzzer_ack_id", kind: "integer" },
  rssi: { field: "rssi", kind: "rssi" }
};
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8"
};

function parseTextFile(contents) {
  const values = {};
  for (const line of contents.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[a-z0-9_]+$/.test(key)) continue;
    values[key] = line.slice(separator + 1).trim();
  }
  return values;
}

function serializeTextFile(values) {
  return `${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
}

function asBoolean(value) {
  return value === "1" || value === "true";
}

function parseBoolean(value) {
  if (value === true || value === 1 || value === "1" || value === "true") return "1";
  if (value === false || value === 0 || value === "0" || value === "false") return "0";
  return null;
}

function boardFilename(boardId) {
  if (!/^esp8266-[a-z0-9-]{1,48}$/.test(boardId)) return null;
  return `${boardId}.txt`;
}

function readBearerToken(request) {
  const authorization = request.headers.authorization || "";
  const match = /^Bearer ([\w-]{32,128})$/.exec(authorization);
  return match ? match[1] : "";
}

function secureEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

async function readJsonBody(request, maximumBytes = 8192) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumBytes) {
      const error = new Error("Request body is too large.");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Expected a valid JSON request body.");
    error.statusCode = 400;
    throw error;
  }
}

function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

function sendError(response, statusCode, message) {
  sendJson(response, statusCode, { error: message });
}

async function ensureDataDirectory(dataDir) {
  await fs.mkdir(dataDir, { recursive: true });
  const boardPath = path.join(dataDir, `${DEFAULT_BOARD.board_id}.txt`);
  try {
    await fs.access(boardPath);
  } catch {
    await fs.writeFile(boardPath, serializeTextFile(DEFAULT_BOARD), { encoding: "utf8", flag: "wx" }).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  return boardPath;
}

async function getEspToken(dataDir) {
  if (process.env.DOMO_ESP_TOKEN) {
    if (!/^[\w-]{32,128}$/.test(process.env.DOMO_ESP_TOKEN)) {
      throw new Error("DOMO_ESP_TOKEN must be 32 to 128 URL-safe characters.");
    }
    return process.env.DOMO_ESP_TOKEN;
  }
  const tokenPath = path.join(dataDir, ".esp8266-token");
  try {
    return (await fs.readFile(tokenPath, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const token = crypto.randomBytes(32).toString("base64url");
    await fs.writeFile(tokenPath, `${token}\n`, { encoding: "utf8", flag: "wx" }).catch(async (writeError) => {
      if (writeError.code !== "EEXIST") throw writeError;
    });
    return (await fs.readFile(tokenPath, "utf8")).trim();
  }
}

function createServer(options = {}) {
  const rootDir = path.resolve(options.rootDir || ROOT_DIR);
  const dataDir = path.resolve(options.dataDir || DEFAULT_DATA_DIR);
  const token = options.token || process.env.DOMO_ESP_TOKEN || "";
  const onlineWindowMs = options.onlineWindowMs || ONLINE_WINDOW_MS;
  const pendingWrites = new Map();

  async function loadBoard(boardId) {
    const filename = boardFilename(boardId);
    if (!filename) return null;
    try {
      const contents = await fs.readFile(path.join(dataDir, filename), "utf8");
      return { ...DEFAULT_BOARD, ...parseTextFile(contents), board_id: boardId };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function writeBoard(boardId, mutate) {
    const filename = boardFilename(boardId);
    if (!filename) {
      const error = new Error("Unknown ESP8266 board.");
      error.statusCode = 404;
      throw error;
    }
    const previousWrite = pendingWrites.get(boardId) || Promise.resolve();
    const nextWrite = previousWrite.then(async () => {
      const filePath = path.join(dataDir, filename);
      let existing;
      try {
        existing = parseTextFile(await fs.readFile(filePath, "utf8"));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const missing = new Error("ESP8266 data file not found.");
        missing.statusCode = 404;
        throw missing;
      }
      const updated = { ...DEFAULT_BOARD, ...existing, board_id: boardId };
      mutate(updated);
      const temporaryPath = `${filePath}.tmp`;
      await fs.writeFile(temporaryPath, serializeTextFile(updated), "utf8");
      await fs.rename(temporaryPath, filePath);
      return updated;
    });
    const queuedWrite = nextWrite.catch(() => {});
    pendingWrites.set(boardId, queuedWrite);
    try {
      return await nextWrite;
    } finally {
      if (pendingWrites.get(boardId) === queuedWrite) pendingWrites.delete(boardId);
    }
  }

  function authorizeEsp(request, response) {
    if (token && secureEqual(readBearerToken(request), token)) return true;
    sendError(response, 401, "Unauthorized ESP8266 request.");
    return false;
  }

  function sameOrigin(request) {
    const origin = request.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host.toLowerCase() === String(request.headers.host || "").toLowerCase();
    } catch {
      return false;
    }
  }

  async function listBoards() {
    let files;
    try {
      files = await fs.readdir(dataDir);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return files.filter((name) => /^esp8266-[a-z0-9-]{1,48}\.txt$/.test(name))
      .map((name) => name.slice(0, -4));
  }

  async function serializeBoard(boardId) {
    const values = await loadBoard(boardId);
    if (!values) return null;
    const lastSeen = values.last_seen || null;
    const lastSeenMs = lastSeen ? Date.parse(lastSeen) : NaN;
    const ageMs = Number.isFinite(lastSeenMs) ? Math.max(0, Date.now() - lastSeenMs) : null;
    return {
      id: boardId,
      lastSeen,
      ageMs,
      online: ageMs !== null && ageMs <= onlineWindowMs,
      rssi: values.rssi === "" ? null : Number(values.rssi),
      state: {
        lamp_chambre: asBoolean(values.lamp_chambre_state),
        lamp_bureau: asBoolean(values.lamp_bureau_state),
        door_locked: asBoolean(values.door_locked_state),
        door_open: asBoolean(values.door_open_state),
        alarm_armed: asBoolean(values.alarm_armed_state),
        motion_detected: asBoolean(values.motion_detected_state)
      },
      commands: {
        lamp_chambre: asBoolean(values.lamp_chambre_cmd),
        lamp_bureau: asBoolean(values.lamp_bureau_cmd),
        door_locked: asBoolean(values.door_locked_cmd),
        alarm_armed: asBoolean(values.alarm_armed_cmd),
        alarm_mode: values.alarm_mode_cmd,
        alarm_light: values.alarm_light_id_cmd,
        alarm_light_minutes: Number(values.alarm_light_minutes_cmd) || 10,
        buzzer_command_id: Number(values.buzzer_command_id) || 0,
        buzzer_ack_id: Number(values.buzzer_ack_id) || 0
      }
    };
  }

  return http.createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    let url;
    try {
      url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    } catch {
      sendError(response, 400, "Invalid request URL.");
      return;
    }

    try {
      if (url.pathname === "/api/state" && request.method === "GET") {
        const ids = await listBoards();
        const boards = {};
        for (const id of ids) {
          boards[id] = await serializeBoard(id);
        }
        sendJson(response, 200, { updatedAt: new Date().toISOString(), onlineWindowMs, boards });
        return;
      }

      if (url.pathname === "/api/commands" && request.method === "POST") {
        if (!request.headers.origin || !sameOrigin(request)) {
          sendError(response, 403, "Cross-origin device commands are not allowed.");
          return;
        }
        const body = await readJsonBody(request);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendError(response, 400, "Expected a device command object.");
          return;
        }
        const boardId = typeof body.boardId === "string" ? body.boardId : "";
        const command = COMMAND_FIELDS[body.key];
        if (!command) {
          sendError(response, 400, "Unsupported device command.");
          return;
        }
        if (command.kind === "boolean" && typeof body.value !== "boolean") {
          sendError(response, 400, "Device state commands must use a boolean value.");
          return;
        }
        if (command.kind === "alarm_mode" && !["siren", "lights", "silent", "off"].includes(body.value)) {
          sendError(response, 400, "Unsupported alarm mode.");
          return;
        }
        if (command.kind === "light_id" && (typeof body.value !== "string" || !/^[a-z0-9_-]{1,48}$/.test(body.value))) {
          sendError(response, 400, "Invalid alarm light identifier.");
          return;
        }
        if (command.kind === "minutes" && (!Number.isInteger(body.value) || body.value < 1 || body.value > 120)) {
          sendError(response, 400, "Alarm light duration must be from 1 to 120 minutes.");
          return;
        }
        const values = await writeBoard(boardId, (board) => {
          if (command.kind === "pulse") {
            board[command.field] = String((Number(board[command.field]) || 0) + 1);
          } else if (command.kind === "boolean") {
            board[command.field] = body.value ? "1" : "0";
          } else {
            board[command.field] = String(body.value);
          }
        });
        sendJson(response, 200, {
          boardId,
          key: body.key,
          commandId: command.kind === "pulse" ? Number(values[command.field]) : null,
          value: command.kind === "boolean" ? asBoolean(values[command.field]) : values[command.field]
        });
        return;
      }

      const espRoute = /^\/api\/esp8266\/(esp8266-[a-z0-9-]{1,48})\/(commands|report)$/.exec(url.pathname);
      if (espRoute && (request.method === "GET" || request.method === "POST")) {
        if (!authorizeEsp(request, response)) return;
        const [, boardId, action] = espRoute;
        const board = await loadBoard(boardId);
        if (!board) {
          sendError(response, 404, "ESP8266 data file not found.");
          return;
        }
        if (action === "commands" && request.method === "GET") {
          const serialized = await serializeBoard(boardId);
          sendJson(response, 200, serialized.commands);
          return;
        }
        if (action === "report" && request.method === "POST") {
          const body = await readJsonBody(request, 4096);
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            sendError(response, 400, "Expected an ESP8266 status object.");
            return;
          }
          const reportEntries = Object.entries(body);
          if (!reportEntries.length) {
            sendError(response, 400, "The ESP8266 status report is empty.");
            return;
          }
          const normalized = {};
          for (const [key, value] of reportEntries) {
            const field = REPORT_FIELDS[key];
            if (!field) {
              sendError(response, 400, `Unsupported ESP8266 status field: ${key}.`);
              return;
            }
            if (field.kind === "boolean") {
              const parsed = parseBoolean(value);
              if (parsed === null) {
                sendError(response, 400, `${key} must be a boolean.`);
                return;
              }
              normalized[field.field] = parsed;
            } else if (field.kind === "integer") {
              if (!Number.isSafeInteger(value) || value < 0) {
                sendError(response, 400, `${key} must be a non-negative integer.`);
                return;
              }
              normalized[field.field] = String(value);
            } else {
              if (!Number.isInteger(value) || value < -120 || value > 0) {
                sendError(response, 400, `${key} must be an RSSI value between -120 and 0.`);
                return;
              }
              normalized[field.field] = String(value);
            }
          }
          normalized.last_seen = new Date().toISOString();
          const updated = await writeBoard(boardId, (current) => Object.assign(current, normalized));
          sendJson(response, 200, { ok: true, lastSeen: updated.last_seen });
          return;
        }
      }

      if (url.pathname.startsWith("/data/") || url.pathname === "/data") {
        sendError(response, 404, "Not found.");
        return;
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        sendError(response, 405, "Method not allowed.");
        return;
      }
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        sendError(response, 400, "Invalid request path.");
        return;
      }
      const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
      const filePath = path.resolve(rootDir, relativePath);
      if (!filePath.startsWith(`${rootDir}${path.sep}`) || relativePath.startsWith(".")) {
        sendError(response, 404, "Not found.");
        return;
      }
      const extension = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[extension] || "application/octet-stream";
      const contents = await fs.readFile(filePath);
      response.writeHead(200, {
        "Cache-Control": extension === ".html" ? "no-cache" : "public, max-age=300",
        "Content-Length": contents.length,
        "Content-Type": contentType
      });
      response.end(request.method === "HEAD" ? undefined : contents);
    } catch (error) {
      const status = Number.isInteger(error.statusCode) ? error.statusCode : error.code === "ENOENT" ? 404 : 500;
      if (status >= 500) console.error("Request failed:", error);
      if (!response.headersSent) sendError(response, status, status === 404 ? "Not found." : error.message);
      else response.destroy();
    }
  });
}

async function startServer() {
  const dataDir = process.env.DOMO_DATA_DIR ? path.resolve(process.env.DOMO_DATA_DIR) : DEFAULT_DATA_DIR;
  await ensureDataDirectory(dataDir);
  const token = await getEspToken(dataDir);
  const host = process.env.DOMO_HOST || "0.0.0.0";
  const port = Number(process.env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
  const server = createServer({ dataDir, token });
  server.listen(port, host, () => {
    console.log(`DomoChabb disponible sur http://localhost:${port}`);
    if (host === "0.0.0.0" || host === "::") {
      for (const addresses of Object.values(os.networkInterfaces())) {
        for (const address of addresses || []) {
          if (address.family === "IPv4" && !address.internal) console.log(`Accès au réseau local : http://${address.address}:${port}`);
        }
      }
    }
    console.log(`Jeton ESP (Bearer) à copier dans le microprogramme : ${token}`);
    console.log("Ne redirige pas ce port vers Internet.");
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error("Impossible de démarrer DomoChabb :", error);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_BOARD,
  ONLINE_WINDOW_MS,
  createServer,
  ensureDataDirectory,
  getEspToken,
  parseTextFile,
  serializeTextFile
};
