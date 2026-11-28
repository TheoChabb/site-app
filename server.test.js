const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createServer, ensureDataDirectory } = require("./server");

test("ESP API authenticates reports, queues commands, and expires stale boards", async (t) => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "domochabb-test-"));
  const dataDirectory = path.join(temporaryDirectory, "data");
  await ensureDataDirectory(dataDirectory);
  const token = "test-token-with-at-least-thirty-two-characters";
  const server = createServer({ dataDir: dataDirectory, token, onlineWindowMs: 30000 });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options = {}) => fetch(`${origin}${url}`, {
    ...options,
    headers: { Connection: "close", ...options.headers }
  });

  let response = await request("/api/state");
  let payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.boards["esp8266-chambre"].online, false);

  response = await request("/api/esp8266/esp8266-chambre/report", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ lamp_chambre: true, lamp_bureau: false, door_locked: true, door_open: false, alarm_armed: false, motion_detected: false, rssi: -58 })
  });
  assert.equal(response.status, 200);

  response = await request("/api/state");
  payload = await response.json();
  assert.equal(payload.boards["esp8266-chambre"].online, true);
  assert.equal(payload.boards["esp8266-chambre"].state.lamp_chambre, true);
  assert.equal(payload.boards["esp8266-chambre"].rssi, -58);

  response = await request("/api/commands", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId: "esp8266-chambre", key: "door_locked", value: false })
  });
  assert.equal(response.status, 403);

  response = await request("/api/commands", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ boardId: "esp8266-chambre", key: "door_locked", value: false })
  });
  assert.equal(response.status, 200);

  for (const [key, value] of [["alarm_mode", "lights"], ["alarm_light", "bureau"], ["alarm_light_minutes", 15]]) {
    response = await request("/api/commands", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ boardId: "esp8266-chambre", key, value })
    });
    assert.equal(response.status, 200);
  }

  response = await request("/api/esp8266/esp8266-chambre/commands", {
    headers: { Authorization: `Bearer ${token}` }
  });
  payload = await response.json();
  assert.equal(payload.door_locked, false);
  assert.equal(payload.alarm_mode, "lights");
  assert.equal(payload.alarm_light, "bureau");
  assert.equal(payload.alarm_light_minutes, 15);

  response = await request("/api/commands", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: "null"
  });
  assert.equal(response.status, 400);

  response = await request("/api/esp8266/esp8266-chambre/report", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ rssi: -121 })
  });
  assert.equal(response.status, 400);

  const boardPath = path.join(dataDirectory, "esp8266-chambre.txt");
  const boardText = await fs.readFile(boardPath, "utf8");
  const staleDate = new Date(Date.now() - 31000).toISOString();
  await fs.writeFile(boardPath, boardText.replace(/^last_seen=.*$/m, `last_seen=${staleDate}`), "utf8");
  response = await request("/api/state");
  payload = await response.json();
  assert.equal(payload.boards["esp8266-chambre"].online, false);
});
