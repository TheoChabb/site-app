const BOARD_ID = "esp8266-chambre";
const DEFAULT_STATE = {
  devices: [],
  mappings: { doorLockDeviceId: "", doorSensorDeviceId: "", alarmDeviceId: "" },
  lights: [],
  door: { isOpen: false, locked: true, openedAt: null, lockChangedAt: new Date().toISOString(), history: [] },
  alarm: { enabled: false, mode: "siren", lightId: "", lightMinutes: 10, triggered: false },
  wakeups: [],
  automations: [],
  profile: { name: "", email: "", address: "", city: "", homeLatitude: "", homeLongitude: "", geofenceRadius: 150, letter: "?", letterColor: "#2877c7", backgroundColor: "#e3f0ff", photo: "" },
  lastMotion: {},
  notifications: []
};

let state = clone(DEFAULT_STATE);
let activeUser = null;
let activeUserRole = "user";
let activePage = "accueil";
let navDrag = null;
let cloudSaveTimer = null;
let cloudSaveQueue = Promise.resolve();
let criticalAction = null;
let toastTimer;
let builderConditionCount = 0;
let builderActionCount = 0;
let sirenInterval = null;
let sirenTimeout = null;
let sirenAudioContext = null;
const lightTimers = new Map();
const noMotionTimers = new Map();
let hardwareBoards = {};
let apiAvailable = false;
let pollingHardware = false;
let geolocationWatch = null;
let insideHomeGeofence = null;
let lastPosition = null;
let lastHardwareMotion = false;
let editingLightId = null;
let syncedAlarmConfiguration = "";
let weatherRequestKey = "";
let weatherLastRequestedAt = 0;
let weatherRequestPromise = null;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function stateForUser(data, user) {
  const saved = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const normalized = { ...clone(DEFAULT_STATE), ...saved };
  normalized.devices = Array.isArray(saved.devices) ? saved.devices.filter((item) =>
    item && typeof item.id === "string" && typeof item.boardId === "string" && typeof item.name === "string") : [];
  normalized.lights = Array.isArray(saved.lights) ? saved.lights.filter((item) =>
    item && typeof item.id === "string" && typeof item.name === "string").map((light) => ({
    ...light,
    watts: Number.isFinite(Number(light.watts)) ? Number(light.watts) : 0,
    deviceId: typeof light.deviceId === "string" ? light.deviceId : "",
    history: Array.isArray(light.history) ? light.history : []
  })) : [];
  normalized.mappings = { ...clone(DEFAULT_STATE.mappings), ...(saved.mappings || {}) };
  normalized.door = { ...clone(DEFAULT_STATE.door), ...(saved.door || {}) };
  normalized.door.history = Array.isArray(normalized.door.history) ? normalized.door.history : [];
  normalized.alarm = { ...clone(DEFAULT_STATE.alarm), ...(saved.alarm || {}) };
  normalized.wakeups = Array.isArray(saved.wakeups) ? saved.wakeups : [];
  normalized.automations = Array.isArray(saved.automations) ? saved.automations : [];
  normalized.profile = { ...clone(DEFAULT_STATE.profile), ...(saved.profile || {}) };
  const accountEmail = user.email || "";
  normalized.profile.name = normalized.profile.name || (user.user_metadata && user.user_metadata.full_name) || accountEmail.split("@")[0];
  normalized.profile.email = accountEmail;
  normalized.profile.letter = normalized.profile.letter === "?"
    ? (normalized.profile.name.trim().charAt(0).toUpperCase() || "?")
    : normalized.profile.letter;
  try {
    const localLocation = JSON.parse(localStorage.getItem(`domochabb-location-${user.id}`) || "{}");
    normalized.profile.homeLatitude = localLocation.latitude || "";
    normalized.profile.homeLongitude = localLocation.longitude || "";
  } catch (error) {
    console.error("Impossible de lire la position locale du domicile :", error);
  }
  normalized.lastMotion = saved.lastMotion && typeof saved.lastMotion === "object" ? saved.lastMotion : {};
  normalized.notifications = Array.isArray(saved.notifications) ? saved.notifications.slice(0, 30) : [];
  return normalized;
}

function saveState() {
  if (!activeUser || !window.DomoCloud) return;
  window.clearTimeout(cloudSaveTimer);
  const snapshot = clone(state);
  const userId = activeUser.id;
  try {
    localStorage.setItem(`domochabb-location-${activeUser.id}`, JSON.stringify({
      latitude: state.profile.homeLatitude,
      longitude: state.profile.homeLongitude
    }));
  } catch (error) {
    console.error("Impossible de sauvegarder localement la position du domicile :", error);
    toast("La position du domicile n’a pas pu être sauvegardée sur cet appareil.");
  }
  snapshot.profile.homeLatitude = "";
  snapshot.profile.homeLongitude = "";
  const syncStatus = document.getElementById("data-sync-status");
  syncStatus.lastChild.textContent = " Synchronisation…";
  cloudSaveTimer = window.setTimeout(() => {
    cloudSaveQueue = cloudSaveQueue.then(() => window.DomoCloud.saveData(snapshot, userId)).then(() => {
      if (activeUser && activeUser.id === userId) syncStatus.lastChild.textContent = " Données synchronisées";
    }).catch((error) => {
      console.error("Impossible de synchroniser les données du compte :", error);
      if (activeUser && activeUser.id === userId) {
        syncStatus.lastChild.textContent = " Échec de synchronisation";
        toast(`Enregistrement cloud impossible : ${error.message}`);
      }
    });
  }, 350);
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function todayKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function formatTime(date) {
  return new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" }).format(date);
}

function formatDuration(seconds, includeSeconds = false) {
  if (seconds < 1) return "0 min";
  const roundedMinutes = Math.floor(seconds / 60);
  if (roundedMinutes < 1) return includeSeconds ? `${Math.floor(seconds)} s` : "moins d’1 min";
  const hours = Math.floor(roundedMinutes / 60);
  const minutes = roundedMinutes % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

function formatHours(seconds) {
  if (seconds < 60) return "< 1 min";
  const hours = seconds / 3600;
  if (hours < 1) return `${Math.round(seconds / 60)} min`;
  return `${hours.toFixed(1).replace(".", ",")} h`;
}

function durationDuringDay(interval, dayStart, dayEnd, now = Date.now()) {
  const started = new Date(interval.startedAt).getTime();
  const ended = interval.endedAt ? new Date(interval.endedAt).getTime() : now;
  return Math.max(0, Math.min(ended, dayEnd) - Math.max(started, dayStart)) / 1000;
}

function todayIntervals(history, now = new Date()) {
  const start = startOfDay(now);
  return history.reduce((total, item) => total + durationDuringDay(item, start, start + 86400000), 0);
}

function lightTodayOnCount(light) {
  const date = todayKey();
  return light.history.filter((interval) => todayKey(new Date(interval.startedAt)) === date).length
    + (light.startedAt && todayKey(new Date(light.startedAt)) === date ? 1 : 0);
}

function toast(message) {
  const element = document.getElementById("toast");
  element.textContent = message;
  element.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => element.classList.remove("visible"), 3000);
}

function updateConnectionStatus() {
  const onlineCount = state.devices.filter((device) => deviceCanUseLocalBridge(device.id)).length;
  const connected = onlineCount > 0;
  const label = connected ? `${onlineCount}/${state.devices.length} ESP8266 en ligne`
    : state.devices.length ? (apiAvailable ? "ESP8266 hors ligne" : "Pont ESP indisponible") : "Aucun ESP configuré";
  const doorConfigured = Boolean(state.mappings.doorLockDeviceId || state.mappings.doorSensorDeviceId);
  const doorOnline = deviceCanUseLocalBridge(state.mappings.doorLockDeviceId)
    || deviceCanUseLocalBridge(state.mappings.doorSensorDeviceId);
  const lightConfigured = state.lights.length > 0;
  const lightOnline = state.lights.some((light) => deviceCanUseLocalBridge(light.deviceId));
  const alarmConfigured = Boolean(state.mappings.alarmDeviceId);
  const alarmOnline = deviceCanUseLocalBridge(state.mappings.alarmDeviceId);
  document.getElementById("connection-label").textContent = label;
  document.getElementById("home-esp-label").textContent = label;
  const setStatusClass = (id, online, configured) => {
    const element = document.getElementById(id);
    element.classList.toggle("offline", configured && !online);
    element.classList.toggle("connected", online);
  };
  setStatusClass("connection-status", connected, state.devices.length > 0);
  setStatusClass("home-esp-status", connected, state.devices.length > 0);
  setStatusClass("door-esp-status", doorOnline, doorConfigured);
  setStatusClass("lights-esp-status", lightOnline, lightConfigured);
  const lightsBadge = document.querySelector("#lights-esp-status span");
  if (lightsBadge) lightsBadge.textContent = lightOnline ? "EN LIGNE" : lightConfigured ? "HORS LIGNE" : "NON CONFIGURÉ";
  document.getElementById("door-esp-status").lastChild.textContent = ` ${doorOnline ? "ESP8266 en ligne" : doorConfigured ? "ESP8266 hors ligne" : "Non configuré"}`;
  document.getElementById("alarm-esp-status").textContent = `ESP8266 alarme · ${alarmOnline ? "en ligne" : alarmConfigured ? "hors ligne" : "non configuré"}`;
}

function deviceCanUseLocalBridge(deviceId) {
  const device = state.devices.find((item) => item.id === deviceId);
  const board = device && hardwareBoards[device.boardId];
  return Boolean(device && apiAvailable && board && board.online);
}

function boardForDevice(deviceId) {
  const device = state.devices.find((item) => item.id === deviceId);
  return device ? hardwareBoards[device.boardId] || null : null;
}

async function sendHardwareCommand(key, value, quiet = false, deviceId = "") {
  if (!apiAvailable) {
    toast("Le serveur domotique est indisponible. Cette commande n’a pas été envoyée.");
    return false;
  }
  const device = state.devices.find((item) => item.id === deviceId);
  if (!device) {
    toast("Commande non envoyée : aucun ESP8266 n’est associé à cet équipement.");
    return false;
  }
  const boardId = device.boardId;
  const board = hardwareBoards[boardId];
  if (!board || !board.online) {
    toast("ESP8266 hors ligne : la commande n’a pas été envoyée.");
    return false;
  }
  try {
    const response = await fetch("/api/commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ boardId, key, value })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Erreur HTTP ${response.status}`);
    if (!quiet) {
      toast("Commande envoyée. En attente de confirmation de l’ESP8266.");
      window.setTimeout(() => pollHardware().catch((error) => console.error("Échec de la lecture de l’ESP8266 :", error)), 800);
    }
    return true;
  } catch (error) {
    console.error(`Impossible d’envoyer la commande ${key} :`, error);
    if (!quiet) toast(`Commande non envoyée : ${error.message}`);
    return false;
  }
}

function applyReportedLightState(light, on) {
  if (light.on === on) return false;
  const now = new Date().toISOString();
  if (on) light.startedAt = now;
  else {
    if (light.startedAt) light.history.push({ startedAt: light.startedAt, endedAt: now });
    light.history = light.history.slice(-500);
    light.startedAt = null;
  }
  light.on = on;
  return true;
}

async function pollHardware() {
  if (!activeUser || pollingHardware || location.protocol === "file:") return;
  pollingHardware = true;
  try {
    const response = await fetch("/api/state", { cache: "no-store" });
    if (response.status === 404) {
      const hadOnlineBoard = Object.keys(hardwareBoards).some((boardId) => hardwareBoards[boardId].online);
      apiAvailable = false;
      hardwareBoards = {};
      updateConnectionStatus();
      if (hadOnlineBoard) {
        renderHome();
        renderLights();
        renderDoor();
        renderDevices();
        renderAlarm();
      }
      return;
    }
    if (!response.ok) throw new Error(`Erreur HTTP ${response.status}`);
    const result = await response.json();
    apiAvailable = true;
    hardwareBoards = result.boards && typeof result.boards === "object" ? result.boards : {};
    updateConnectionStatus();

    const alarmDeviceId = state.mappings.alarmDeviceId;
    const alarmBoard = boardForDevice(alarmDeviceId);
    const alarmReady = deviceCanUseLocalBridge(alarmDeviceId);
    const alarmSignature = JSON.stringify([state.alarm.mode, state.alarm.lightId, state.alarm.lightMinutes]);
    if (alarmReady && syncedAlarmConfiguration !== alarmSignature) {
      const settings = await Promise.all([
        sendHardwareCommand("alarm_mode", state.alarm.mode, true, alarmDeviceId),
        ...(state.alarm.lightId ? [sendHardwareCommand("alarm_light", state.alarm.lightId, true, alarmDeviceId)] : []),
        sendHardwareCommand("alarm_light_minutes", state.alarm.lightMinutes, true, alarmDeviceId)
      ]);
      if (settings.every(Boolean)) syncedAlarmConfiguration = alarmSignature;
    }

    let changed = false;
    state.lights.forEach((light) => {
      const board = boardForDevice(light.deviceId);
      if (light.espKey && board && board.online && Object.prototype.hasOwnProperty.call(board.state, light.espKey)) {
        changed = applyReportedLightState(light, board.state[light.espKey]) || changed;
      }
    });
    const lockBoard = boardForDevice(state.mappings.doorLockDeviceId);
    if (lockBoard && lockBoard.online && typeof lockBoard.state.door_locked === "boolean"
      && state.door.locked !== lockBoard.state.door_locked) {
      state.door.locked = lockBoard.state.door_locked;
      state.door.lockChangedAt = lockBoard.lastSeen || new Date().toISOString();
      changed = true;
    }
    if (alarmReady && typeof alarmBoard.state.alarm_armed === "boolean"
      && state.alarm.enabled !== alarmBoard.state.alarm_armed) {
      state.alarm.enabled = alarmBoard.state.alarm_armed;
      if (!state.alarm.enabled) {
        state.alarm.triggered = false;
        stopSiren();
      }
      changed = true;
    }
    const sensorBoard = boardForDevice(state.mappings.doorSensorDeviceId);
    if (sensorBoard && sensorBoard.online && typeof sensorBoard.state.door_open === "boolean"
      && state.door.isOpen !== sensorBoard.state.door_open) {
      updateDoorSensor(sensorBoard.state.door_open);
      changed = true;
    }
    const motionDetected = Boolean(alarmReady && alarmBoard.state.motion_detected);
    if (motionDetected && !lastHardwareMotion) {
      handleMotion("Chambre", true);
      changed = true;
    }
    lastHardwareMotion = motionDetected;
    if (changed) saveState();
    renderHome();
    renderLights();
    renderDoor();
    renderAlarm();
  } catch (error) {
    console.error("Impossible de lire l’état de l’ESP8266 :", error);
    const hadOnlineBoard = Object.keys(hardwareBoards).some((boardId) => hardwareBoards[boardId].online);
    hardwareBoards = Object.keys(hardwareBoards).reduce((boards, boardId) => {
      boards[boardId] = { ...hardwareBoards[boardId], online: false };
      return boards;
    }, {});
    updateConnectionStatus();
    if (hadOnlineBoard) {
      renderHome();
      renderLights();
      renderDoor();
      renderDevices();
      renderAlarm();
    }
    document.getElementById("connection-label").textContent = "Serveur indisponible";
    document.getElementById("home-esp-label").textContent = "Serveur indisponible";
  } finally {
    pollingHardware = false;
  }
}

function recordNotification(title, message, native = false) {
  state.notifications.unshift({ id: crypto.randomUUID(), title, message, at: new Date().toISOString() });
  state.notifications = state.notifications.slice(0, 30);
  saveState();
  renderNotifications();
  if (native) showSystemNotification(title, message);
}

async function showSystemNotification(title, message) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    if ("serviceWorker" in navigator) {
      const registration = await navigator.serviceWorker.ready;
      await registration.showNotification(title, {
        body: message, icon: "./icon.svg", badge: "./icon.svg",
        tag: "domochabb-alerte", renotify: true, vibrate: [250, 150, 250]
      });
    } else {
      new Notification(title, { body: message, icon: "./icon.svg", tag: "domochabb-alerte" });
    }
  } catch (error) {
    console.error("Impossible d’afficher la notification système :", error);
    toast("L’alerte a été enregistrée, mais la notification système a échoué.");
  }
}

async function requestNotifications() {
  if (!("Notification" in window)) {
    toast("Les notifications ne sont pas disponibles dans ce navigateur.");
    return "denied";
  }
  try {
    const permission = await Notification.requestPermission();
    toast(permission === "granted"
      ? "Notifications activées : tu seras prévenu en cas de détection."
      : "Notifications refusées. Les alertes resteront visibles dans l’application.");
    return permission;
  } catch (error) {
    console.error("Impossible de demander l’autorisation des notifications :", error);
    toast("Impossible d’activer les notifications dans ce navigateur.");
    return "denied";
  }
}

async function requestCriticalAction(description, action) {
  if (criticalAction) {
    toast("Une confirmation de sécurité est déjà en cours.");
    return;
  }
  try {
    await window.DomoCloud.requestCriticalCode();
    criticalAction = action;
    document.getElementById("critical-description").textContent = `${description} — un code a été envoyé à ${activeUser.email}.`;
    document.getElementById("critical-code").value = "";
    document.getElementById("critical-dialog").hidden = false;
    document.getElementById("critical-code").focus();
    if ("Notification" in window && Notification.permission === "granted") {
      showSystemNotification("Confirmation DomoChabb", `Un code de confirmation a été envoyé à ${activeUser.email}.`);
    }
  } catch (error) {
    console.error("Impossible d’envoyer le code de confirmation :", error);
    toast(`Code de confirmation non envoyé : ${error.message}`);
  }
}

document.getElementById("critical-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!criticalAction) return;
  const action = criticalAction;
  const code = document.getElementById("critical-code").value.trim();
  const submitButton = event.currentTarget.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    await window.DomoCloud.verifyCriticalCode(code);
    criticalAction = null;
    document.getElementById("critical-dialog").hidden = true;
    await action();
  } catch (error) {
    console.error("Le code de confirmation n’a pas été accepté :", error);
    toast(`Confirmation refusée : ${error.message}`);
  } finally {
    submitButton.disabled = false;
  }
});

document.getElementById("cancel-critical").addEventListener("click", () => {
  criticalAction = null;
  document.getElementById("critical-dialog").hidden = true;
});

document.getElementById("resend-critical-code").addEventListener("click", async () => {
  try {
    await window.DomoCloud.requestCriticalCode();
    toast("Un nouveau code a été envoyé.");
  } catch (error) {
    console.error("Impossible de renvoyer le code de confirmation :", error);
    toast(`Renvoi impossible : ${error.message}`);
  }
});

function renderNotifications() {
  const count = document.getElementById("notification-count");
  const unread = state.notifications.length;
  count.hidden = unread === 0;
  count.textContent = unread > 9 ? "9+" : String(unread);
  const panel = document.getElementById("notification-list");
  panel.innerHTML = state.notifications.length
    ? state.notifications.map((item) => `<article class="notification-item"><strong>${escapeHTML(item.title)}</strong><span>${escapeHTML(item.message)}</span><time>${formatTime(new Date(item.at))}</time></article>`).join("")
    : '<div class="notification-empty">Pas de notification pour le moment.</div>';
}

function renderHome() {
  const activeLights = state.lights.filter((light) => light.on).length;
  const doorSensor = deviceCanUseLocalBridge(state.mappings.doorSensorDeviceId);
  const doorLock = deviceCanUseLocalBridge(state.mappings.doorLockDeviceId);
  const alarmDevice = deviceCanUseLocalBridge(state.mappings.alarmDeviceId);
  const alarmMapped = Boolean(state.mappings.alarmDeviceId);
  document.getElementById("home-lights-count").textContent = `${activeLights} / ${state.lights.length}`;
  document.getElementById("home-door-status").textContent = doorSensor ? (state.door.isOpen ? "Ouverte" : "Fermée") : "Non configurée";
  document.getElementById("home-lock-status").textContent = doorLock
    ? (state.door.locked ? "Porte verrouillée" : "Porte déverrouillée") : "Serrure non associée";
  document.getElementById("home-alarm-status").textContent = !alarmDevice ? (alarmMapped ? "Hors ligne" : "Non configurée")
    : !state.alarm.enabled ? "Désactivée" : state.alarm.triggered ? "Déclenchée" : "Activée";
  const homeSummary = document.getElementById("home-summary");
  homeSummary.textContent = !state.devices.length ? "Ajoute un ESP8266 pour commencer"
    : state.alarm.triggered ? "Une détection est en cours" : state.door.isOpen ? "La porte est ouverte" : "Tout est calme";

  document.getElementById("home-lights-grid").innerHTML = state.lights.map((light) => `
    <button class="home-light-card${light.on ? " is-on" : ""}" type="button" data-home-light="${escapeHTML(light.id)}" aria-label="${light.on ? "Éteindre" : "Allumer"} ${escapeHTML(light.name)}"${!deviceCanUseLocalBridge(light.deviceId) || !light.espKey ? " disabled" : ""}>
      <span class="home-light-icon" aria-hidden="true">${escapeHTML(light.icon)}</span>
      <span class="home-light-copy"><strong>${escapeHTML(light.room)}</strong><span>${light.on ? "Allumée" : "Éteinte"}</span></span>
    </button>
  `).join("") || '<div class="empty-inline">Aucune lampe configurée. Tu peux en ajouter dans Lampes.</div>';

  document.getElementById("home-door-card-title").textContent = doorSensor
    ? (state.door.isOpen ? "La porte est ouverte" : "La porte est fermée")
    : state.mappings.doorSensorDeviceId ? "Capteur de porte hors ligne" : "Capteur de porte non associé";
  document.getElementById("home-door-card-subtitle").textContent = doorSensor
    ? `Capteur ${state.door.isOpen ? "ouvert" : "fermé"} · serrure ${doorLock ? (state.door.locked ? "verrouillée" : "déverrouillée") : "non associée"}`
    : state.mappings.doorSensorDeviceId ? "Vérifie le pont matériel et l’ESP8266." : "Associe un ESP8266 dans Mon compte.";
  document.getElementById("home-door-toggle").textContent = doorLock ? (state.door.locked ? "Déverrouiller" : "Verrouiller") : "Associer";
  document.getElementById("home-door-toggle").disabled = !doorLock;
  const upcoming = state.wakeups.filter((wakeup) => wakeup.enabled).sort((a, b) => a.time.localeCompare(b.time)).slice(0, 2);
  document.getElementById("home-wakeups").innerHTML = upcoming.length
    ? upcoming.map((wakeup) => `<article class="preview-wakeup"><span class="preview-wakeup-time">${escapeHTML(wakeup.time)}</span><span class="preview-wakeup-copy"><strong>${escapeHTML(wakeup.name || "Réveil")}</strong><span>${escapeHTML(repeatLabel(wakeup.repeat))} · ${escapeHTML(wakeupActionLabel(wakeup.action))}</span></span></article>`).join("")
    : '<div class="empty-inline">Aucun réveil activé. Tu peux en programmer un dans Alarme.</div>';
}

function renderLights() {
  const onCount = state.lights.filter((light) => light.on).length;
  document.getElementById("lights-on-count").textContent = onCount;
  document.getElementById("lights-total-label").textContent = `sur ${state.lights.length} lampe${state.lights.length === 1 ? "" : "s"} configurée${state.lights.length === 1 ? "" : "s"}`;
  document.getElementById("all-lights-button").disabled = state.lights.length === 0;
  document.getElementById("lights-progress").style.width = `${state.lights.length ? onCount / state.lights.length * 100 : 0}%`;
  document.getElementById("light-energy").textContent = `${state.lights.filter((light) => light.on).reduce((sum, light) => sum + light.watts, 0)} W`;
  renderDeviceOptions();
  document.getElementById("light-list").innerHTML = state.lights.map((light) => {
    const duration = todayIntervals(light.history);
    const ongoing = light.startedAt ? durationDuringDay({ startedAt: light.startedAt }, startOfDay(new Date()), startOfDay(new Date()) + 86400000) : 0;
    const seconds = duration + ongoing;
    const onCount = lightTodayOnCount(light);
    return `
      <article class="light-row${light.on ? " is-on" : ""}">
        <span class="light-row-icon" aria-hidden="true">${escapeHTML(light.icon)}</span>
        <span class="light-row-copy"><strong>${escapeHTML(light.name)}</strong><span>${escapeHTML(light.room)} · ${light.on ? "Allumée" : "Éteinte"}</span></span>
        <span class="light-meta"><strong>${light.on ? `${light.watts} W` : "En veille"}</strong><span>${onCount} allumage${onCount === 1 ? "" : "s"} aujourd’hui</span><span>${formatDuration(seconds)} allumée</span></span>
        <button class="light-edit-button" type="button" data-light-edit="${escapeHTML(light.id)}" aria-label="Modifier ${escapeHTML(light.name)}">⋯</button>
        <button class="switch" type="button" role="switch" aria-checked="${light.on}" aria-label="${light.on ? "Éteindre" : "Allumer"} ${escapeHTML(light.name)}" data-light-toggle="${escapeHTML(light.id)}"${!deviceCanUseLocalBridge(light.deviceId) || !light.espKey ? " disabled" : ""}></button>
      </article>
    `;
  }).join("") || '<div class="empty-inline">Aucune lampe configurée dans ce compte.</div>';
  renderLightChart();
  renderPowerChart();
  const longest = state.lights.map((light) => ({ room: light.room, seconds: todayIntervals(light.history) + (light.startedAt ? durationDuringDay({ startedAt: light.startedAt }, startOfDay(new Date()), startOfDay(new Date()) + 86400000) : 0) })).sort((a, b) => b.seconds - a.seconds)[0];
  document.getElementById("light-insight").textContent = longest && longest.seconds > 0
    ? `La lumière la plus utilisée aujourd’hui est celle du ${longest.room.toLowerCase()} : ${formatDuration(longest.seconds)}.`
    : "Aucune lumière n’a encore été utilisée aujourd’hui.";
}

function renderDeviceOptions() {
  const options = (selectedId = "") => `<option value="">Aucun ESP associé</option>${state.devices.map((device) =>
    `<option value="${escapeHTML(device.id)}"${selectedId === device.id ? " selected" : ""}>${escapeHTML(device.name)}</option>`
  ).join("")}`;
  const lightSelect = document.getElementById("light-esp-input");
  if (lightSelect) {
    const selected = lightSelect.value;
    lightSelect.innerHTML = options(selected);
    if (state.devices.some((device) => device.id === selected)) lightSelect.value = selected;
  }
  [
    ["door-lock-device", state.mappings.doorLockDeviceId],
    ["door-sensor-device", state.mappings.doorSensorDeviceId],
    ["alarm-device", state.mappings.alarmDeviceId]
  ].forEach(([id, selectedId]) => {
    const select = document.getElementById(id);
    if (select) select.innerHTML = options(selectedId);
  });
}

function renderDevices() {
  renderDeviceOptions();
  document.getElementById("device-list").innerHTML = state.devices.length
    ? state.devices.map((device) => {
      const board = hardwareBoards[device.boardId];
      const online = Boolean(board && board.online);
      const status = board ? (online ? "En ligne" : "Hors ligne") : "Statut indisponible";
      return `<article class="device-row"><span class="device-status-dot${online ? " online" : ""}"></span><span class="device-copy"><strong>${escapeHTML(device.name)}</strong><small>${escapeHTML(device.boardId)} · ${status}</small></span><button class="delete-button" type="button" data-device-delete="${escapeHTML(device.id)}" aria-label="Supprimer ${escapeHTML(device.name)}">×</button></article>`;
    }).join("")
    : '<div class="empty-inline">Aucun ESP8266 ajouté à ce compte.</div>';
}

function renderPowerChart() {
  const now = Date.now();
  const points = Array.from({ length: 12 }, (_, index) => {
    const end = now - (11 - index) * 3600000;
    const start = end - 3600000;
    let wattHours = 0;
    state.lights.forEach((light) => {
      const intervals = [...light.history];
      if (light.startedAt) intervals.push({ startedAt: light.startedAt, endedAt: null });
      intervals.forEach((interval) => {
        const from = new Date(interval.startedAt).getTime();
        const until = interval.endedAt ? new Date(interval.endedAt).getTime() : now;
        const overlap = Math.max(0, Math.min(end, until) - Math.max(start, from));
        wattHours += overlap / 3600000 * Number(light.watts || 0);
      });
    });
    return { time: new Date(end), wattHours };
  });
  const peak = Math.max(...points.map((point) => point.wattHours), 1);
  const width = 300;
  const height = 88;
  const coords = points.map((point, index) => ({
    x: index * width / (points.length - 1),
    y: height - point.wattHours / peak * (height - 8)
  }));
  const path = coords.map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const hasData = points.some((point) => point.wattHours > 0);
  const graph = `<svg class="power-chart" viewBox="0 0 ${width} ${height + 8}" role="img" aria-label="Consommation électrique estimée sur les douze dernières heures, en wattheures"><path class="power-grid-line" d="M0 22H${width}M0 50H${width}M0 78H${width}"/><path class="power-area" d="${path} L${width},${height} L0,${height} Z"/><path class="power-line" d="${path}"/>${coords.map((point, index) => `<circle cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="2.5"><title>${escapeHTML(formatTime(points[index].time))} · ${points[index].wattHours.toFixed(1)} Wh</title></circle>`).join("")}</svg>`;
  document.getElementById("power-chart").innerHTML = hasData
    ? `${graph}<div class="chart-legend"><span>Il y a 11 h</span><strong>Dernière heure · ${points[11].wattHours.toFixed(1)} Wh</strong></div>`
    : '<div class="chart-empty">La consommation estimée apparaîtra après les premières utilisations. Elle est calculée selon la puissance configurée de chaque lampe.</div>';
}

function renderLightChart() {
  const now = new Date();
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + index);
    const start = startOfDay(date);
    const seconds = state.lights.reduce((sum, light) =>
      sum + light.history.reduce((duration, interval) => duration + durationDuringDay(interval, start, start + 86400000), 0)
      + (light.startedAt ? durationDuringDay({ startedAt: light.startedAt }, start, start + 86400000) : 0), 0);
    return { date, seconds };
  });
  const peak = Math.max(...days.map((day) => day.seconds), 60);
  const label = (date) => new Intl.DateTimeFormat("fr-FR", { weekday: "short" }).format(date).replace(".", "");
  const hasData = days.some((day) => day.seconds > 0);
  document.getElementById("light-chart").innerHTML = hasData
    ? `<div class="stat-chart" role="img" aria-label="Durée quotidienne d’utilisation des lampes sur les sept derniers jours">${days.map((day, index) => `<div class="chart-bar-column${index === 6 ? " today" : ""}" title="${escapeHTML(new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long" }).format(day.date))} : ${escapeHTML(formatHours(day.seconds))}"><span class="chart-bar-fill" style="height:${Math.max(day.seconds ? 8 : 3, day.seconds / peak * 82)}px"></span><span>${escapeHTML(label(day.date))}</span></div>`).join("")}</div><div class="chart-legend"><span>Il y a 6 jours</span><strong>Aujourd’hui · ${escapeHTML(formatHours(days[6].seconds))}</strong></div>`
    : '<div class="chart-empty">Les graphiques se rempliront au fur et à mesure de l’utilisation de tes lampes.</div>';
}

function renderDoor() {
  const door = state.door;
  const sensorConfigured = deviceCanUseLocalBridge(state.mappings.doorSensorDeviceId);
  const lockConfigured = deviceCanUseLocalBridge(state.mappings.doorLockDeviceId);
  const currentDuration = door.openedAt ? Math.max(0, (Date.now() - new Date(door.openedAt).getTime()) / 1000) : 0;
  const todayCount = door.history.filter((item) => todayKey(new Date(item.startedAt)) === todayKey()).length + (door.openedAt && todayKey(new Date(door.openedAt)) === todayKey() ? 1 : 0);
  const todayDuration = todayIntervals(door.history) + (door.openedAt ? durationDuringDay({ startedAt: door.openedAt }, startOfDay(new Date()), startOfDay(new Date()) + 86400000) : 0);

  document.getElementById("door-control-card").classList.toggle("door-open", door.isOpen);
  document.getElementById("door-illustration").classList.toggle("is-open", door.isOpen);
  const sensorBadge = document.getElementById("door-sensor-badge");
  sensorBadge.classList.toggle("is-open", door.isOpen);
  sensorBadge.innerHTML = `<i></i> ${sensorConfigured ? `Capteur ${door.isOpen ? "ouvert" : "fermé"}` : state.mappings.doorSensorDeviceId ? "ESP8266 hors ligne" : "Capteur non associé"}`;
  document.getElementById("door-status-title").textContent = sensorConfigured
    ? (door.isOpen ? "La porte est ouverte" : "La porte est fermée")
    : state.mappings.doorSensorDeviceId ? "Capteur de porte hors ligne" : "Capteur de porte non configuré";
  document.getElementById("door-status-detail").textContent = !sensorConfigured
    ? state.mappings.doorSensorDeviceId ? "Le capteur ne répond pas au serveur domotique." : "Associe un ESP8266 au capteur de porte dans Mon compte."
    : door.isOpen
    ? `Ouverte depuis ${formatDuration(currentDuration)} · capteur actif.`
    : "Le capteur confirme que la porte est bien fermée.";
  document.getElementById("lock-toggle").textContent = lockConfigured
    ? (door.locked ? "Déverrouiller la serrure" : "Verrouiller la serrure")
    : state.mappings.doorLockDeviceId ? "ESP8266 indisponible" : "Associer une serrure";
  document.getElementById("lock-toggle").disabled = !lockConfigured;
  document.getElementById("door-open-count").textContent = todayCount;
  document.getElementById("door-open-duration").textContent = formatDuration(todayDuration);
  document.getElementById("door-lock-metric").textContent = lockConfigured
    ? (door.locked ? "Verrouillée" : "Déverrouillée")
    : state.mappings.doorLockDeviceId ? "Hors ligne" : "Non configurée";
  document.getElementById("door-lock-since").textContent = `Mise à jour à ${formatTime(new Date(door.lockChangedAt))}`;
  document.getElementById("door-sensor-metric").textContent = sensorConfigured
    ? (door.isOpen ? "Ouverte" : "Fermée")
    : state.mappings.doorSensorDeviceId ? "Hors ligne" : "Non configuré";
  document.getElementById("home-door-toggle").textContent = lockConfigured
    ? (door.locked ? "Déverrouiller" : "Verrouiller")
    : state.mappings.doorLockDeviceId ? "ESP indisponible" : "Associer";
  document.getElementById("home-door-toggle").disabled = !lockConfigured;
  renderDoorChart();
  renderDoorHistory();
}

function renderDoorChart() {
  const now = new Date();
  const openings = state.door.history.slice(-7).map((item) => ({
    date: new Date(item.startedAt),
    seconds: durationDuringDay({ ...item, endedAt: item.endedAt || new Date().toISOString() }, startOfDay(new Date(item.startedAt)), startOfDay(new Date(item.startedAt)) + 86400000)
  }));
  const ongoing = state.door.openedAt ? [{
    date: new Date(state.door.openedAt),
    seconds: Math.max(0, (Date.now() - new Date(state.door.openedAt).getTime()) / 1000)
  }] : [];
  const entries = [...openings, ...ongoing].slice(-7);
  const peak = Math.max(...entries.map((item) => item.seconds), 60);
  document.getElementById("door-chart").innerHTML = entries.length
    ? `<div class="stat-chart" role="img" aria-label="Durée des dernières ouvertures de porte">${entries.map((item, index) => `<div class="chart-bar-column${index === entries.length - 1 ? " today" : ""}" title="${escapeHTML(new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(item.date))} : ${escapeHTML(formatDuration(item.seconds))}"><span class="chart-bar-fill" style="height:${Math.max(item.seconds ? 8 : 3, item.seconds / peak * 82)}px"></span><span>${escapeHTML(formatTime(item.date))}</span></div>`).join("")}</div><div class="chart-legend"><span>7 dernières ouvertures</span><strong>${entries.length} ouverture${entries.length > 1 ? "s" : ""} enregistrée${entries.length > 1 ? "s" : ""}</strong></div>`
    : '<div class="chart-empty">Ouvre et referme la porte pour commencer à enregistrer les durées.</div>';
}

function renderDoorHistory() {
  const history = state.door.history.slice().reverse().slice(0, 6);
  if (state.door.openedAt) history.unshift({ startedAt: state.door.openedAt, endedAt: null });
  document.getElementById("door-history").innerHTML = history.length
    ? history.map((item) => `<article class="history-row"><span class="history-icon">▣</span><span class="history-copy"><strong>${item.endedAt ? "Porte ouverte puis refermée" : "Porte ouverte — en cours"}</strong><span>${item.endedAt ? `Restée ouverte ${escapeHTML(formatDuration((new Date(item.endedAt) - new Date(item.startedAt)) / 1000))}` : `Ouverte depuis ${escapeHTML(formatDuration((Date.now() - new Date(item.startedAt)) / 1000))}`}</span></span><time class="history-time">${formatTime(new Date(item.startedAt))}</time></article>`).join("")
    : '<div class="empty-inline">Aucune ouverture enregistrée aujourd’hui.</div>';
}

async function updateDoorLock(locked, verified = false) {
  if (state.door.locked === locked) return true;
  if (!deviceCanUseLocalBridge(state.mappings.doorLockDeviceId)) {
    toast("Commande non envoyée : associe une serrure et vérifie que l’ESP8266 est en ligne.");
    return false;
  }
  if (locked && state.door.isOpen) {
    toast("Ferme d’abord la porte avant de verrouiller la serrure.");
    return false;
  }
  if (!locked && !verified) {
    await requestCriticalAction("Déverrouiller la porte", () => updateDoorLock(false, true));
    return false;
  }
  return applyDoorLock(locked);
}

async function applyDoorLock(locked) {
  return sendHardwareCommand("door_locked", locked, false, state.mappings.doorLockDeviceId);
}

function updateDoorSensor(open) {
  const door = state.door;
  if (door.isOpen === open) return;
  const now = new Date().toISOString();
  if (open) {
    door.isOpen = true;
    door.openedAt = now;
    handleDoorOpened();
    toast("Le capteur indique que la porte est ouverte.");
  } else {
    door.isOpen = false;
    if (door.openedAt) {
      const interval = { startedAt: door.openedAt, endedAt: now };
      door.history.push(interval);
      door.history = door.history.slice(-250);
    }
    door.openedAt = null;
    toast("Le capteur indique que la porte est fermée.");
  }
  saveState();
  renderDoor();
  renderHome();
}

function renderAlarm() {
  const card = document.getElementById("alarm-card");
  const alarmConfigured = deviceCanUseLocalBridge(state.mappings.alarmDeviceId);
  const hasOnlineLight = state.lights.some((light) =>
    Boolean(light.deviceId && light.espKey && deviceCanUseLocalBridge(light.deviceId)));
  card.classList.toggle("is-armed", alarmConfigured && state.alarm.enabled && !state.alarm.triggered);
  card.classList.toggle("is-triggered", alarmConfigured && state.alarm.triggered);
  const badge = document.getElementById("alarm-live-badge");
  badge.classList.toggle("armed", alarmConfigured && state.alarm.enabled && !state.alarm.triggered);
  badge.classList.toggle("triggered", alarmConfigured && state.alarm.triggered);
  badge.textContent = !alarmConfigured ? "NON CONNECTÉE" : state.alarm.triggered ? "INTRUSION" : state.alarm.enabled ? "ACTIVÉE" : "DÉSACTIVÉE";
  document.getElementById("alarm-state-title").textContent = !alarmConfigured
    ? "L’alarme n’est pas connectée"
    : state.alarm.triggered
    ? "Détection de mouvement !"
    : state.alarm.enabled ? "L’alarme est activée" : "L’alarme est désactivée";
  document.getElementById("alarm-state-copy").textContent = !alarmConfigured
    ? state.mappings.alarmDeviceId ? "L’ESP8266 est hors ligne ou le pont matériel n’est pas disponible." : "Associe un ESP8266 pour configurer l’alarme."
    : state.alarm.triggered
    ? "Une détection a été enregistrée. Consulte tes notifications."
    : state.alarm.enabled ? `Mode : ${alarmModeLabel(state.alarm.mode)}.` : "Les détections ne déclencheront pas d’alerte.";
  document.getElementById("alarm-toggle").classList.toggle("is-on", state.alarm.enabled);
  document.getElementById("alarm-toggle-label").textContent = state.alarm.triggered
    ? "Arrêter et désactiver" : state.alarm.enabled ? "Désactiver l’alarme" : "Activer l’alarme";
  document.getElementById("alarm-toggle").disabled = !alarmConfigured;
  document.getElementById("nav-alarm-dot").hidden = !alarmConfigured || !state.alarm.triggered;
  document.querySelectorAll(".mode-option").forEach((option) => {
    option.classList.toggle("selected", option.dataset.mode === state.alarm.mode);
    option.disabled = !alarmConfigured || state.alarm.triggered
      || (option.dataset.mode === "lights" && !hasOnlineLight);
  });
  document.getElementById("alarm-light-settings").hidden = state.alarm.mode !== "lights";
  document.getElementById("alarm-light-select").innerHTML = state.lights.map((light) =>
    `<option value="${escapeHTML(light.id)}"${state.alarm.lightId === light.id ? " selected" : ""}>${escapeHTML(light.name)}</option>`
  ).join("") || '<option value="">Aucune lampe configurée</option>';
  document.getElementById("alarm-light-minutes").value = state.alarm.lightMinutes;
  document.getElementById("alarm-esp-status").textContent = alarmConfigured
    ? `ESP8266 alarme · ${state.devices.find((device) => device.id === state.mappings.alarmDeviceId).name}`
    : `ESP8266 alarme · ${state.mappings.alarmDeviceId ? "hors ligne" : "non configuré"}`;
  renderWakeups();
}

function alarmModeLabel(mode) {
  return ({ siren: "sonnerie et notification", lights: "éclairage automatique", silent: "silencieux" })[mode] || "silencieux";
}

async function setAlarmEnabled(enabled, verified = false) {
  if (state.alarm.enabled === enabled) return true;
  if (!deviceCanUseLocalBridge(state.mappings.alarmDeviceId)) {
    toast("Commande non envoyée : l’ESP8266 de l’alarme n’est pas en ligne.");
    return false;
  }
  if (!enabled && !verified) {
    await requestCriticalAction("Désactiver l’alarme", () => setAlarmEnabled(false, true));
    return false;
  }
  const sent = await sendHardwareCommand("alarm_armed", enabled, false, state.mappings.alarmDeviceId);
  if (sent && enabled && "Notification" in window && Notification.permission === "default") {
    await requestNotifications();
  }
  return sent;
}

function startSiren() {
  if (sirenInterval || !window.AudioContext) return;
  try {
    const context = new AudioContext();
    const playTone = () => {
      if (context.state === "suspended") {
        context.resume().catch((error) => console.error("La sirène ne peut pas reprendre :", error));
      }
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sawtooth";
      oscillator.frequency.value = Date.now() % 2 < 1 ? 740 : 980;
      gain.gain.value = 0.09;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.32);
    };
    playTone();
    sirenInterval = window.setInterval(playTone, 620);
    sirenAudioContext = context;
    sirenTimeout = window.setTimeout(() => {
      stopSiren();
      toast("Sirène arrêtée après 2 minutes. L’alarme reste activée.");
    }, 120000);
  } catch (error) {
    console.error("Impossible de démarrer la sirène sonore :", error);
    toast("La notification fonctionne, mais le son de la sirène n’est pas disponible.");
  }
}

function stopSiren() {
  if (sirenInterval) window.clearInterval(sirenInterval);
  if (sirenTimeout) window.clearTimeout(sirenTimeout);
  sirenInterval = null;
  sirenTimeout = null;
  const context = sirenAudioContext;
  sirenAudioContext = null;
  if (context && context.state !== "closed") {
    context.close().catch((error) => console.error("Impossible d’arrêter le son de l’alarme :", error));
  }
}

function triggerIntrusion(room = "la maison") {
  if (!state.alarm.enabled) {
    toast(`Mouvement détecté dans ${room.toLowerCase()} — l’alarme est désactivée.`);
    return;
  }
  if (state.alarm.mode === "siren") {
    state.alarm.triggered = true;
    startSiren();
    const message = `Mouvement détecté dans ${room.toLowerCase()} !`;
    recordNotification("🚨 Alarme intrusion", message, true);
    if ("Notification" in window && Notification.permission === "default") {
      requestNotifications().then((permission) => {
        if (permission === "granted") showSystemNotification("🚨 Alarme intrusion", message);
      }).catch((error) => console.error("Erreur de notification :", error));
    }
    toast("Intrusion détectée ! Notification ajoutée.");
  } else if (state.alarm.mode === "lights") {
    const selectedLight = state.lights.find((light) => light.id === state.alarm.lightId) || state.lights[0];
    if (!selectedLight) {
      recordNotification("Mouvement détecté", "Aucune lampe n’est configurée pour réagir.");
      toast("Mouvement détecté, mais aucune lampe n’est configurée.");
    } else {
      switchLight(selectedLight.id, true, false).then((sent) => {
        recordNotification("Mouvement détecté", sent
          ? `Une commande d’allumage a été envoyée à ${selectedLight.name}.`
          : `Impossible d’allumer ${selectedLight.name}.`);
        if (sent) scheduleLightOff(selectedLight.id, state.alarm.lightMinutes);
      }).catch((error) => console.error("Impossible d’allumer la lampe après détection :", error));
      toast(`Mouvement détecté : demande d’allumage pour ${selectedLight.name}.`);
    }
  } else {
    recordNotification("Détection silencieuse", `Mouvement détecté dans ${room.toLowerCase()}.`);
    toast("Mouvement enregistré en mode silencieux.");
  }
  saveState();
  renderAlarm();
  renderHome();
}

async function clearAlarm(verified = false) {
  if (!state.alarm.triggered) return;
  if (!deviceCanUseLocalBridge(state.mappings.alarmDeviceId)) {
    toast("Impossible d’arrêter l’alarme : l’ESP8266 n’est pas en ligne.");
    return;
  }
  if (!verified) {
    requestCriticalAction("Arrêter la sonnerie et désactiver l’alarme", () => clearAlarm(true));
    return;
  }
  if (!await sendHardwareCommand("alarm_armed", false, false, state.mappings.alarmDeviceId)) return;
  stopSiren();
  toast("Demande d’arrêt envoyée. L’alarme sera désactivée après confirmation de l’ESP8266.");
}

function scheduleLightOff(lightId, minutes, onlyIfNoMotion = false, room = "") {
  if (!lightId || !Number.isFinite(minutes) || minutes < 1) return;
  if (lightTimers.has(lightId)) window.clearTimeout(lightTimers.get(lightId));
  const motionAtSchedule = room ? state.lastMotion[room] : null;
  const timer = window.setTimeout(() => {
    lightTimers.delete(lightId);
    if (onlyIfNoMotion && room && state.lastMotion[room] !== motionAtSchedule) return;
    switchLight(lightId, false, false).then((sent) => {
      if (sent) toast("La lumière programmée s’est éteinte.");
    }).catch((error) => console.error("Impossible d’éteindre la lumière programmée :", error));
  }, Math.min(minutes, 120) * 60000);
  lightTimers.set(lightId, timer);
}

async function switchLight(id, on, notify = true) {
  const light = state.lights.find((item) => item.id === id);
  if (!light) return false;
  if (light.on === on) return true;
  if (!light.deviceId || !light.espKey) {
    toast(`Associe un ESP8266 et un canal à « ${light.name} » avant de la piloter.`);
    return false;
  }
  if (!deviceCanUseLocalBridge(light.deviceId)) {
    toast(`Commande non envoyée : l’ESP8266 de « ${light.name} » n’est pas en ligne.`);
    return false;
  }
  if (light.espKey) {
    return sendHardwareCommand(light.espKey, on, !notify, light.deviceId);
  }
  return false;
}

function wakeupActionLabel(action) {
  return ({ none: "Aucune action", lights: "Allumer une lampe", unlock: "Déverrouiller la porte", arm: "Activer l’alarme" })[action] || "Aucune action";
}

function repeatLabel(repeat) {
  return ({ everyday: "Tous les jours", weekdays: "En semaine", weekend: "Le week-end", once: "Une seule fois" })[repeat] || "Tous les jours";
}

function renderWakeups() {
  const list = document.getElementById("wakeup-list");
  list.innerHTML = state.wakeups.length ? state.wakeups.map((wakeup) => `
    <article class="wakeup-row">
      <span class="wakeup-clock">${escapeHTML(wakeup.time)}</span>
      <span class="wakeup-copy"><strong>${escapeHTML(wakeup.name || "Réveil")}</strong><span>${escapeHTML(repeatLabel(wakeup.repeat))} · ${escapeHTML(wakeupActionLabel(wakeup.action))}</span></span>
      <span class="wakeup-actions"><button class="switch" type="button" role="switch" aria-checked="${wakeup.enabled}" aria-label="${wakeup.enabled ? "Désactiver" : "Activer"} ${escapeHTML(wakeup.name || "Réveil")}" data-wakeup-toggle="${escapeHTML(wakeup.id)}"></button><button type="button" class="delete-button" data-wakeup-delete="${escapeHTML(wakeup.id)}" aria-label="Supprimer ${escapeHTML(wakeup.name || "le réveil")}">×</button></span>
    </article>
  `).join("") : '<div class="empty-inline">Aucun réveil programmé. Appuie sur « Ajouter » pour créer le premier.</div>';
}

function shouldRunRepeat(repeat, date) {
  const day = date.getDay();
  if (repeat === "weekdays") return day >= 1 && day <= 5;
  if (repeat === "weekend") return day === 0 || day === 6;
  return true;
}

async function performWakeupAction(action, name) {
  if (action === "lights") {
    const results = await Promise.all(state.lights.map((light) => switchLight(light.id, true, false)));
    if (results.some((result) => !result)) return false;
  } else if (action === "unlock") {
    if (!await updateDoorLock(false)) return false;
  } else if (action === "arm") {
    if (!await setAlarmEnabled(true)) return false;
  }
  recordNotification(`⏰ ${name}`, "Ton réveil programmé vient de se déclencher.", true);
  toast(`Réveil « ${name} » déclenché.`);
  return true;
}

function renderTriggerFields() {
  const trigger = document.getElementById("automation-trigger").value;
  const fields = document.getElementById("trigger-fields");
  if (trigger === "time") {
    fields.innerHTML = `<label for="automation-time">À quelle heure ?</label><input id="automation-time" name="automation-time" type="time" value="07:00" required><label for="automation-repeat">Répéter</label><select id="automation-repeat"><option value="everyday">Tous les jours</option><option value="weekdays">En semaine</option><option value="weekend">Le week-end</option></select>`;
  } else if (trigger === "motion" || trigger === "no_motion") {
    fields.innerHTML = `<label for="automation-room">Dans quelle pièce ?</label><select id="automation-room"><option>Chambre</option><option>Salon</option><option>Cuisine</option><option>Entrée</option></select>${trigger === "no_motion" ? '<label for="automation-idle-minutes">Sans mouvement depuis</label><input id="automation-idle-minutes" type="number" min="1" max="120" value="10" required><span class="field-unit">minutes</span>' : ""}`;
  } else if (trigger === "door") {
    fields.innerHTML = '<div class="trigger-hint">Cette action se déclenche dès que le capteur détecte l’ouverture de la porte.</div>';
  } else if (trigger === "location_enter" || trigger === "location_exit") {
    fields.innerHTML = '<div class="trigger-hint">Nécessite l’autorisation de position et les coordonnées du domicile dans Mon compte. La détection fonctionne lorsque l’application est ouverte.</div>';
  }
}

function conditionFields(type, index) {
  if (type === "time_window") return `<input aria-label="Début de la plage horaire" type="time" data-field="start" value="22:00"><input aria-label="Fin de la plage horaire" type="time" data-field="end" value="06:00">`;
  if (type === "alarm_armed") return `<select aria-label="État de l’alarme" data-field="value"><option value="true">Alarme activée</option><option value="false">Alarme désactivée</option></select>`;
  if (type === "motion_room") return `<select aria-label="Pièce avec mouvement" data-field="room"><option>Chambre</option><option>Salon</option><option>Cuisine</option><option>Entrée</option></select>`;
  return `<div class="condition-fields-inner"><select aria-label="Pièce sans mouvement" data-field="room"><option>Chambre</option><option>Salon</option><option>Cuisine</option><option>Entrée</option></select><input aria-label="Durée sans mouvement en minutes" data-field="minutes" type="number" min="1" max="120" value="10"></div>`;
}

function actionFields(type) {
  if (type === "light_on" || type === "light_off" || type === "light_timeout") {
    const timed = type === "light_timeout";
    return `<select aria-label="Lampe concernée" data-field="lightId">${state.lights.map((light) => `<option value="${escapeHTML(light.id)}">${escapeHTML(light.name)}</option>`).join("")}</select>${timed ? '<input aria-label="Durée en minutes" data-field="minutes" type="number" min="1" max="120" value="10" placeholder="Minutes">' : ""}`;
  }
  if (type === "alarm_mode") return '<select aria-label="Mode de l’alarme" data-field="mode"><option value="siren">Activer · sonnerie</option><option value="lights">Activer · allumer lampe</option><option value="silent">Activer · silencieux</option><option value="off">Désactiver</option></select>';
  if (type === "lock") return '<select aria-label="Action de serrure" data-field="locked"><option value="true">Verrouiller la porte</option><option value="false">Déverrouiller la porte</option></select>';
  return '<span class="field-unit">Envoie une notification à l’exécution.</span>';
}

function addConditionRow(initial = "time_window") {
  const index = builderConditionCount++;
  const row = document.createElement("div");
  row.className = "builder-row";
  row.dataset.conditionRow = String(index);
  row.innerHTML = `<label for="condition-type-${index}">Condition ${index + 1}</label><span class="condition-fields">${conditionFields(initial, index)}</span><button class="delete-button" type="button" data-remove-row aria-label="Supprimer cette condition">×</button>`;
  document.getElementById("conditions-list").append(row);
  const typeSelect = document.createElement("select");
  typeSelect.id = `condition-type-${index}`;
  typeSelect.setAttribute("aria-label", `Type de condition ${index + 1}`);
  typeSelect.innerHTML = '<option value="time_window">Dans une plage horaire</option><option value="alarm_armed">État de l’alarme</option><option value="motion_room">Mouvement récent dans une pièce</option><option value="no_motion">Aucun mouvement depuis</option>';
  typeSelect.value = initial;
  row.insertBefore(typeSelect, row.querySelector(".condition-fields"));
  typeSelect.addEventListener("change", () => { row.querySelector(".condition-fields").innerHTML = conditionFields(typeSelect.value, index); });
}

function addActionRow(initial = "light_on") {
  const index = builderActionCount++;
  const row = document.createElement("div");
  row.className = "builder-row";
  row.dataset.actionRow = String(index);
  const label = document.createElement("label");
  label.htmlFor = `action-type-${index}`;
  label.textContent = `Action ${index + 1}`;
  const selector = document.createElement("select");
  selector.id = `action-type-${index}`;
  selector.setAttribute("aria-label", `Type d’action ${index + 1}`);
  selector.innerHTML = '<option value="light_on">Allumer une lampe</option><option value="light_off">Éteindre une lampe</option><option value="light_timeout">Allumer puis éteindre après…</option><option value="alarm_mode">Changer le mode de l’alarme</option><option value="lock">Verrouiller / déverrouiller</option><option value="notify">Envoyer une notification</option>';
  selector.value = initial;
  const fields = document.createElement("span");
  fields.className = "action-fields";
  fields.innerHTML = actionFields(initial);
  selector.addEventListener("change", () => { fields.innerHTML = actionFields(selector.value); });
  const remove = document.createElement("button");
  remove.className = "delete-button";
  remove.type = "button";
  remove.setAttribute("data-remove-row", "");
  remove.setAttribute("aria-label", "Supprimer cette action");
  remove.textContent = "×";
  row.append(label, selector, fields, remove);
  document.getElementById("actions-list").append(row);
}

function collectConditions() {
  return Array.from(document.querySelectorAll("[data-condition-row]")).map((row) => {
    const type = row.querySelector("select[id^='condition-type-']").value;
    const getValue = (name) => row.querySelector(`[data-field="${name}"]`)?.value;
    if (type === "time_window") return { type, start: getValue("start"), end: getValue("end") };
    if (type === "alarm_armed") return { type, value: getValue("value") === "true" };
    if (type === "motion_room") return { type, room: getValue("room") };
    return { type, room: getValue("room"), minutes: Number(getValue("minutes")) };
  });
}

function collectActions() {
  return Array.from(document.querySelectorAll("[data-action-row]")).map((row) => {
    const type = row.querySelector("select[id^='action-type-']").value;
    const getValue = (name) => row.querySelector(`[data-field="${name}"]`)?.value;
    if (type === "light_on" || type === "light_off") return { type, lightId: getValue("lightId") };
    if (type === "light_timeout") return { type, lightId: getValue("lightId"), minutes: Number(getValue("minutes")) };
    if (type === "alarm_mode") return { type, mode: getValue("mode") };
    if (type === "lock") return { type, locked: getValue("locked") === "true" };
    return { type };
  });
}

function describeTrigger(item) {
  if (item.trigger === "time") return `À ${item.time} · ${repeatLabel(item.repeat)}`;
  if (item.trigger === "motion") return `Mouvement · ${item.room || "toutes les pièces"}`;
  if (item.trigger === "door") return "La porte s’ouvre";
  if (item.trigger === "location_enter") return "Quand j’arrive au domicile";
  if (item.trigger === "location_exit") return "Quand je pars du domicile";
  return `Sans mouvement · ${item.room || "Chambre"} · ${item.minutes || 10} min`;
}

function describeAction(action) {
  const light = state.lights.find((item) => item.id === action.lightId);
  if (action.type === "light_on") return `Allumer ${light ? light.name : "une lampe"}`;
  if (action.type === "light_off") return `Éteindre ${light ? light.name : "une lampe"}`;
  if (action.type === "light_timeout") return `${light ? light.name : "Lampe"} · ${action.minutes || 10} min puis extinction sans mouvement`;
  if (action.type === "alarm_mode") return action.mode === "off" ? "Désactiver l’alarme" : `Alarme · ${alarmModeLabel(action.mode)}`;
  if (action.type === "lock") return action.locked ? "Verrouiller la porte" : "Déverrouiller la porte";
  return "Envoyer une notification";
}

function renderAutomations() {
  document.getElementById("automation-count").textContent = state.automations.length;
  const list = document.getElementById("automation-list");
  list.innerHTML = state.automations.length ? state.automations.map((item) => `
    <article class="automation-card">
      <div class="automation-card-top">
        <span class="automation-icon">${item.trigger === "time" ? "◷" : item.trigger === "door" ? "▣" : "⌁"}</span>
        <span class="automation-copy"><strong>${escapeHTML(item.name)}</strong><span>${escapeHTML(describeTrigger(item))} · ${item.actions.length} action${item.actions.length > 1 ? "s" : ""}</span></span>
        <button class="automation-toggle" type="button" role="switch" aria-checked="${item.enabled}" aria-label="${item.enabled ? "Désactiver" : "Activer"} ${escapeHTML(item.name)}" data-auto-toggle="${escapeHTML(item.id)}"></button>
      </div>
      <div class="automation-details">${item.actions.map((action) => `<span class="automation-chip">${escapeHTML(describeAction(action))}</span>`).join("")}${item.conditions.map((condition) => `<span class="automation-chip">Condition · ${escapeHTML(conditionLabel(condition))}</span>`).join("")}</div>
      <div class="automation-controls"><button class="automation-control" type="button" data-auto-test="${escapeHTML(item.id)}">▷ Tester</button><button class="automation-control delete" type="button" data-auto-delete="${escapeHTML(item.id)}">Supprimer</button></div>
    </article>
  `).join("") : '<div class="automation-empty"><span>✦</span><strong>Ta maison est prête à s’automatiser</strong><p>Crée ton premier scénario avec des déclencheurs, conditions et plusieurs actions.</p></div>';
}

function conditionLabel(condition) {
  if (condition.type === "time_window") return `Entre ${condition.start} et ${condition.end}`;
  if (condition.type === "alarm_armed") return condition.value ? "Alarme activée" : "Alarme désactivée";
  if (condition.type === "motion_room") return `Mouvement récent · ${condition.room}`;
  return `Sans mouvement · ${condition.room} · ${condition.minutes} min`;
}

function timeWithinRange(start, end, now = new Date()) {
  const current = now.getHours() * 60 + now.getMinutes();
  const toMinutes = (time) => {
    if (!time || !time.includes(":")) return -1;
    const [hours, minutes] = time.split(":").map(Number);
    return hours * 60 + minutes;
  };
  const from = toMinutes(start);
  const until = toMinutes(end);
  if (from < 0 || until < 0) return false;
  return from <= until ? current >= from && current <= until : current >= from || current <= until;
}

function conditionsPass(conditions) {
  return conditions.every((condition) => {
    if (condition.type === "time_window") return timeWithinRange(condition.start, condition.end);
    if (condition.type === "alarm_armed") return state.alarm.enabled === condition.value;
    const lastMotion = state.lastMotion[condition.room] ? new Date(state.lastMotion[condition.room]).getTime() : 0;
    if (condition.type === "motion_room") return Date.now() - lastMotion <= 5 * 60000;
    return Date.now() - lastMotion >= Number(condition.minutes || 10) * 60000;
  });
}

async function runAutomation(item, force = false, room = "") {
  if (!force && (!item.enabled || !conditionsPass(item.conditions || []))) return;
  for (const action of item.actions) {
    if (action.type === "light_on" && !await switchLight(action.lightId, true, false)) return false;
    else if (action.type === "light_off" && !await switchLight(action.lightId, false, false)) return false;
    else if (action.type === "light_timeout") {
      if (!await switchLight(action.lightId, true, false)) return false;
      scheduleLightOff(action.lightId, Number(action.minutes) || 10, true, item.room || room);
    } else if (action.type === "alarm_mode") {
      if (action.mode === "off") {
        await setAlarmEnabled(false);
        return false;
      }
      if (!deviceCanUseLocalBridge(state.mappings.alarmDeviceId)) {
        toast("Action ignorée : l’ESP8266 de l’alarme n’est pas en ligne.");
        return false;
      }
      const selectedMode = action.mode;
      if (!await sendHardwareCommand("alarm_mode", selectedMode, false, state.mappings.alarmDeviceId)) return false;
      state.alarm.mode = selectedMode;
      state.alarm.triggered = false;
      syncedAlarmConfiguration = "";
      renderAlarm();
      renderHome();
    } else if (action.type === "lock") {
      if (!await updateDoorLock(action.locked)) return false;
    }
    else if (action.type === "notify") recordNotification(item.name, "Ton automatisation vient de se déclencher.");
  }
  saveState();
  renderHome();
  renderLights();
  if (force) toast(`Automatisation « ${item.name} » exécutée.`);
}

function scheduleNoMotion(room) {
  const automations = state.automations.filter((item) => item.enabled && item.trigger === "no_motion" && item.room === room);
  if (!automations.length) return;
  const expectedMotionAt = state.lastMotion[room];
  automations.forEach((item) => {
    const timerId = `${room}:${item.id}`;
    if (noMotionTimers.has(timerId)) window.clearTimeout(noMotionTimers.get(timerId));
    const timer = window.setTimeout(() => {
      noMotionTimers.delete(timerId);
      if (state.lastMotion[room] !== expectedMotionAt) return;
      runAutomation(item).catch((error) => console.error("Échec d’une automatisation :", error));
    }, (Number(item.minutes) || 10) * 60000);
    noMotionTimers.set(timerId, timer);
  });
}

function handleMotion(room = "Salon", physical = false) {
  state.lastMotion[room] = new Date().toISOString();
  state.alarm.triggered = false;
  if (physical && state.alarm.enabled && state.alarm.mode === "siren") {
    sendHardwareCommand("buzzer", true, false, state.mappings.alarmDeviceId).catch((error) => console.error("Impossible de déclencher le buzzer :", error));
  }
  saveState();
  triggerIntrusion(room);
  state.automations.filter((item) => item.enabled && item.trigger === "motion" && item.room === room)
    .forEach((item) => { runAutomation(item, false, room).catch((error) => console.error("Échec d’une automatisation :", error)); });
  scheduleNoMotion(room);
  renderDoor();
  renderHome();
}

function handleDoorOpened() {
  state.automations.filter((item) => item.enabled && item.trigger === "door")
    .forEach((item) => { runAutomation(item).catch((error) => console.error("Échec d’une automatisation :", error)); });
}

function checkSchedules() {
  const now = new Date();
  const time = formatTime(now);
  const key = `${todayKey(now)}-${time}`;
  state.wakeups.filter((wakeup) => wakeup.enabled && wakeup.time === time && shouldRunRepeat(wakeup.repeat, now))
    .forEach((wakeup) => {
      if (wakeup.lastRun === key) return;
      wakeup.lastRun = key;
      performWakeupAction(wakeup.action, wakeup.name || "Réveil").catch((error) => {
        console.error("Échec du réveil programmé :", error);
        toast("L’action du réveil n’a pas pu être exécutée.");
      });
      if (wakeup.repeat === "once") wakeup.enabled = false;
      saveState();
      renderWakeups();
    });
  state.automations.filter((item) => item.enabled && item.trigger === "time" && item.time === time && shouldRunRepeat(item.repeat, now))
    .forEach((item) => {
      if (item.lastRun === key) return;
      item.lastRun = key;
      runAutomation(item).catch((error) => console.error("Échec d’une automatisation programmée :", error));
    });
}

function renderProfile() {
  document.getElementById("profile-name-display").textContent = state.profile.name;
  document.getElementById("profile-email-display").textContent = state.profile.email;
  document.getElementById("profile-role").textContent = activeUserRole === "admin" ? "Administrateur" : "Compte utilisateur";
  document.getElementById("welcome-title").innerHTML = `Bonjour ${escapeHTML(state.profile.name.split(" ")[0])} <span class="wave">☀</span>`;
  document.getElementById("profile-letter").value = state.profile.letter || "T";
  document.getElementById("profile-name-input").value = state.profile.name || "";
  document.getElementById("profile-email-input").value = state.profile.email || "";
  document.getElementById("profile-address-input").value = state.profile.address || "";
  document.getElementById("profile-city-input").value = state.profile.city || "";
  document.getElementById("profile-home-lat").value = state.profile.homeLatitude || "";
  document.getElementById("profile-home-lon").value = state.profile.homeLongitude || "";
  document.getElementById("profile-geofence-radius").value = state.profile.geofenceRadius || 150;
  document.querySelector(".profile-info > span").textContent =
    [state.profile.address, state.profile.city].filter(Boolean).join(", ") || "Adresse non renseignée";
  document.getElementById("custom-letter-color").value = state.profile.letterColor;
  document.getElementById("custom-background-color").value = state.profile.backgroundColor;
  document.querySelectorAll("#letter-colors button").forEach((button) => button.classList.toggle("selected", button.dataset.color === state.profile.letterColor));
  document.querySelectorAll("#background-colors button").forEach((button) => button.classList.toggle("selected", button.dataset.color === state.profile.backgroundColor));
  updateProfileAvatar();
}

function updateProfileAvatar() {
  const avatar = document.getElementById("profile-avatar");
  avatar.style.backgroundColor = state.profile.backgroundColor;
  avatar.style.color = state.profile.letterColor;
  if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(state.profile.photo || "")) {
    const image = document.createElement("img");
    image.src = state.profile.photo;
    image.alt = `Photo de profil de ${state.profile.name}`;
    avatar.replaceChildren(image);
  } else {
    avatar.textContent = state.profile.letter || "T";
  }
}

function renderAll() {
  renderHome();
  renderLights();
  renderDoor();
  renderDevices();
  renderAlarm();
  renderAutomations();
  renderProfile();
  renderNotifications();
  updateConnectionStatus();
}

function goToPage(page) {
  const validPages = ["accueil", "lampes", "porte", "alarme", "automatisations", "compte"];
  if (!validPages.includes(page)) return;
  const changed = activePage !== page;
  activePage = page;
  document.querySelectorAll(".view").forEach((view) => {
    const active = view.id === `view-${page}`;
    view.classList.toggle("active", active);
    view.hidden = !active;
  });
  document.querySelectorAll(".nav-item").forEach((button) => button.classList.toggle("active", button.dataset.page === page));
  document.querySelectorAll(".brand[data-page]").forEach((brand) => brand.classList.toggle("active", page === "accueil"));
  positionNavIndicator(page);
  if (changed) window.scrollTo({ top: 0, behavior: "smooth" });
  if (page === "porte") renderDoor();
  if (page === "lampes") renderLights();
}

function positionNavIndicator(page = activePage) {
  const navigation = document.getElementById("app-navigation");
  const indicator = document.getElementById("nav-indicator");
  const button = navigation.querySelector(`.nav-item[data-page="${page}"]`);
  if (navigation.hidden || !button || navDrag) return;
  const navRect = navigation.getBoundingClientRect();
  const buttonRect = button.getBoundingClientRect();
  const x = buttonRect.left - navRect.left - navigation.clientLeft;
  const y = buttonRect.top - navRect.top - navigation.clientTop;
  indicator.style.width = `${buttonRect.width}px`;
  indicator.style.height = `${buttonRect.height}px`;
  indicator.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}

function finishNavDrag(event) {
  if (!navDrag || navDrag.pointerId !== event.pointerId) return;
  const navigation = document.getElementById("app-navigation");
  const indicator = document.getElementById("nav-indicator");
  const centerX = event.clientX || (navigation.getBoundingClientRect().left + navDrag.x + indicator.offsetWidth / 2);
  const buttons = Array.from(navigation.querySelectorAll(".nav-item"));
  const closest = buttons.reduce((nearest, button) => {
    const rect = button.getBoundingClientRect();
    return Math.abs(rect.left + rect.width / 2 - centerX) < Math.abs(
      nearest.getBoundingClientRect().left + nearest.getBoundingClientRect().width / 2 - centerX
    ) ? button : nearest;
  }, buttons[0]);
  const page = closest && closest.dataset.page;
  navDrag = null;
  indicator.classList.remove("is-dragging");
  if (page) goToPage(page);
}

document.getElementById("nav-indicator").addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const navigation = document.getElementById("app-navigation");
  const indicator = event.currentTarget;
  const navRect = navigation.getBoundingClientRect();
  const indicatorRect = indicator.getBoundingClientRect();
  navDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    x: indicatorRect.left - navRect.left - navigation.clientLeft,
    y: indicatorRect.top - navRect.top - navigation.clientTop
  };
  indicator.classList.add("is-dragging");
  indicator.setPointerCapture(event.pointerId);
});

document.getElementById("nav-indicator").addEventListener("pointermove", (event) => {
  if (!navDrag || navDrag.pointerId !== event.pointerId) return;
  const navigation = document.getElementById("app-navigation");
  const indicator = event.currentTarget;
  const buttons = Array.from(navigation.querySelectorAll(".nav-item"));
  const navRect = navigation.getBoundingClientRect();
  const minX = buttons[0].getBoundingClientRect().left - navRect.left - navigation.clientLeft;
  const lastButton = buttons[buttons.length - 1].getBoundingClientRect();
  const maxX = lastButton.left - navRect.left - navigation.clientLeft;
  const x = Math.min(maxX, Math.max(minX, navDrag.x + event.clientX - navDrag.startX));
  indicator.style.transform = `translate3d(${x}px, ${navDrag.y}px, 0)`;
});

document.getElementById("nav-indicator").addEventListener("pointerup", finishNavDrag);
document.getElementById("nav-indicator").addEventListener("pointercancel", finishNavDrag);

function openAutomationEditor() {
  const form = document.getElementById("automation-form");
  form.hidden = false;
  document.getElementById("automation-name").value = "";
  document.getElementById("automation-trigger").value = "time";
  document.getElementById("conditions-list").innerHTML = "";
  document.getElementById("actions-list").innerHTML = "";
  builderConditionCount = 0;
  builderActionCount = 0;
  renderTriggerFields();
  addActionRow();
  form.scrollIntoView({ behavior: "smooth", block: "start" });
  document.getElementById("automation-name").focus();
}

function setSwatchSelection(container, color) {
  container.querySelectorAll("button[data-color]").forEach((button) => button.classList.toggle("selected", button.dataset.color === color));
}

function distanceMeters(first, second) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDifference = radians(second.latitude - first.latitude);
  const longitudeDifference = radians(second.longitude - first.longitude);
  const value = Math.sin(latitudeDifference / 2) ** 2
    + Math.cos(radians(first.latitude)) * Math.cos(radians(second.latitude)) * Math.sin(longitudeDifference / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function weatherDescription(code) {
  if (code === 0) return ["☀", "Ciel dégagé"];
  if ([1, 2].includes(code)) return ["⛅", "Éclaircies"];
  if (code === 3) return ["☁", "Couvert"];
  if ([45, 48].includes(code)) return ["≋", "Brouillard"];
  if ([51, 53, 55, 56, 57].includes(code)) return ["☂", "Bruine"];
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return ["☂", "Pluie"];
  if ([71, 73, 75, 77, 85, 86].includes(code)) return ["❄", "Neige"];
  if ([95, 96, 99].includes(code)) return ["⚡", "Orage"];
  return ["☁", "Météo actuelle"];
}

function refreshWeather(position) {
  const latitude = Number(position.latitude.toFixed(2));
  const longitude = Number(position.longitude.toFixed(2));
  const key = `${latitude},${longitude}`;
  if (weatherRequestPromise) return weatherRequestPromise;
  if (key === weatherRequestKey && Date.now() - weatherLastRequestedAt < 30 * 60000) return null;

  weatherRequestKey = key;
  weatherLastRequestedAt = Date.now();
  const query = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    current: "temperature_2m,weather_code,is_day",
    timezone: "auto"
  });
  weatherRequestPromise = fetch(`https://api.open-meteo.com/v1/forecast?${query}`, { cache: "no-store" })
    .then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.reason || `Erreur HTTP ${response.status}`);
      if (!data.current || !Number.isFinite(data.current.temperature_2m) || !Number.isInteger(data.current.weather_code)) {
        throw new Error("La réponse météo ne contient pas les conditions actuelles.");
      }
      const [symbol, description] = weatherDescription(data.current.weather_code);
      document.getElementById("weather-symbol").textContent = symbol;
      document.getElementById("weather-temperature").textContent = `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 }).format(data.current.temperature_2m)}°`;
      document.getElementById("weather-place").textContent = "Autour de toi";
      document.getElementById("location-button").setAttribute("aria-label", `Météo autour de toi : ${description}, ${data.current.temperature_2m} degrés`);
    })
    .catch((error) => {
      console.error("Impossible de récupérer la météo Open-Meteo :", error);
      weatherLastRequestedAt = Date.now();
      document.getElementById("weather-place").textContent = "Météo indisponible";
      document.getElementById("location-status").textContent = "Position précise locale · météo approximative via Open-Meteo indisponible pour le moment.";
    })
    .finally(() => { weatherRequestPromise = null; });
  return weatherRequestPromise;
}

function checkGeofence() {
  const latitude = Number(state.profile.homeLatitude);
  const longitude = Number(state.profile.homeLongitude);
  if (!lastPosition || !Number.isFinite(latitude) || !Number.isFinite(longitude) || !state.profile.homeLatitude || !state.profile.homeLongitude) return;
  const inside = distanceMeters(lastPosition, { latitude, longitude }) <= Number(state.profile.geofenceRadius || 150);
  document.getElementById("location-status").textContent = `Position précise locale · ±${Math.round(lastPosition.accuracy)} m · ${inside ? "au domicile" : "hors du domicile"}. Météo arrondie via Open-Meteo.`;
  if (insideHomeGeofence === null) {
    insideHomeGeofence = inside;
    return;
  }
  if (inside === insideHomeGeofence) return;
  insideHomeGeofence = inside;
  const trigger = inside ? "location_enter" : "location_exit";
  state.automations.filter((item) => item.enabled && item.trigger === trigger)
    .forEach((item) => runAutomation(item).catch((error) => console.error("Échec d’une automatisation de géolocalisation :", error)));
}

function startLocationTracking() {
  if (!("geolocation" in navigator)) {
    toast("La géolocalisation n’est pas disponible dans ce navigateur.");
    return;
  }
  if (geolocationWatch !== null) {
    if (lastPosition) {
      weatherLastRequestedAt = 0;
      refreshWeather(lastPosition);
    }
    toast("La position est déjà active tant que l’application reste ouverte.");
    return;
  }
  geolocationWatch = navigator.geolocation.watchPosition((position) => {
    lastPosition = {
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      accuracy: position.coords.accuracy
    };
    refreshWeather(lastPosition);
    checkGeofence();
  }, (error) => {
    geolocationWatch = null;
    console.error("La géolocalisation a échoué :", error);
    const messages = {
      1: "Autorisation de position refusée. Tu peux la modifier dans les réglages du navigateur.",
      2: "La position du téléphone est indisponible.",
      3: "La demande de position a expiré."
    };
    document.getElementById("location-status").textContent = messages[error.code] || "Impossible d’obtenir la position.";
    toast(messages[error.code] || "Impossible d’obtenir la position.");
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 });
  toast("Position activée. Elle reste sur cet appareil et s’arrête quand l’application est fermée.");
}

function captureHomeLocation() {
  if (!lastPosition) {
    startLocationTracking();
    toast("Autorise la position, puis réessaie pour définir ton domicile.");
    return;
  }
  state.profile.homeLatitude = lastPosition.latitude.toFixed(6);
  state.profile.homeLongitude = lastPosition.longitude.toFixed(6);
  document.getElementById("profile-home-lat").value = state.profile.homeLatitude;
  document.getElementById("profile-home-lon").value = state.profile.homeLongitude;
  saveState();
  checkGeofence();
  toast("Position actuelle enregistrée comme domicile sur cet appareil.");
}

function openLightEditor(light = null) {
  editingLightId = light ? light.id : null;
  document.getElementById("light-form-title").textContent = light ? "Modifier la lampe" : "Ajouter une lampe";
  document.getElementById("light-name-input").value = light ? light.name : "";
  document.getElementById("light-room-input").value = light ? light.room : "";
  document.getElementById("light-watts-input").value = light ? light.watts : 8;
  renderDeviceOptions();
  document.getElementById("light-esp-input").value = light ? light.deviceId || "" : "";
  document.getElementById("light-channel-input").value = light ? light.espKey || "" : "";
  document.getElementById("delete-light-button").hidden = !light;
  document.getElementById("light-form").hidden = false;
  document.getElementById("light-name-input").focus();
}

document.addEventListener("click", (event) => {
  const pageButton = event.target.closest("[data-page]");
  if (pageButton) goToPage(pageButton.dataset.page);

  const homeLight = event.target.closest("[data-home-light]");
  if (homeLight) {
    const light = state.lights.find((item) => item.id === homeLight.dataset.homeLight);
    if (light) switchLight(light.id, !light.on);
  }

  const lightToggle = event.target.closest("[data-light-toggle]");
  if (lightToggle) {
    const light = state.lights.find((item) => item.id === lightToggle.dataset.lightToggle);
    if (light) switchLight(light.id, !light.on);
  }

  const lightEdit = event.target.closest("[data-light-edit]");
  if (lightEdit) {
    const light = state.lights.find((item) => item.id === lightEdit.dataset.lightEdit);
    if (light) openLightEditor(light);
  }

  const deviceDelete = event.target.closest("[data-device-delete]");
  if (deviceDelete) {
    const device = state.devices.find((item) => item.id === deviceDelete.dataset.deviceDelete);
    if (!device) return;
    if (state.mappings.alarmDeviceId === device.id && (state.alarm.enabled || state.alarm.triggered)) {
      toast("Désactive d’abord l’alarme avec le code de confirmation avant de retirer cet ESP8266.");
      return;
    }
    state.devices = state.devices.filter((item) => item.id !== device.id);
    state.lights.forEach((light) => {
      if (light.deviceId === device.id) light.deviceId = "";
    });
    Object.keys(state.mappings).forEach((key) => {
      if (state.mappings[key] === device.id) state.mappings[key] = "";
    });
    saveState();
    renderAll();
    toast(`ESP8266 « ${device.name} » supprimé. Les composants associés ont été dissociés.`);
  }

  const wakeToggle = event.target.closest("[data-wakeup-toggle]");
  if (wakeToggle) {
    const wakeup = state.wakeups.find((item) => item.id === wakeToggle.dataset.wakeupToggle);
    if (wakeup) { wakeup.enabled = !wakeup.enabled; saveState(); renderWakeups(); renderHome(); }
  }

  const wakeDelete = event.target.closest("[data-wakeup-delete]");
  if (wakeDelete) {
    state.wakeups = state.wakeups.filter((item) => item.id !== wakeDelete.dataset.wakeupDelete);
    saveState(); renderWakeups(); renderHome(); toast("Réveil supprimé.");
  }

  const autoToggle = event.target.closest("[data-auto-toggle]");
  if (autoToggle) {
    const item = state.automations.find((automation) => automation.id === autoToggle.dataset.autoToggle);
    if (item) { item.enabled = !item.enabled; saveState(); renderAutomations(); toast(`Automatisation ${item.enabled ? "activée" : "désactivée"}.`); }
  }

  const autoDelete = event.target.closest("[data-auto-delete]");
  if (autoDelete) {
    state.automations = state.automations.filter((automation) => automation.id !== autoDelete.dataset.autoDelete);
    saveState(); renderAutomations(); toast("Automatisation supprimée.");
  }

  const autoTest = event.target.closest("[data-auto-test]");
  if (autoTest) {
    const item = state.automations.find((automation) => automation.id === autoTest.dataset.autoTest);
    if (item) runAutomation(item, true).catch((error) => { console.error("Échec du test :", error); toast("Cette automatisation n’a pas pu être exécutée."); });
  }

  const removeRow = event.target.closest("[data-remove-row]");
  if (removeRow) removeRow.closest(".builder-row").remove();

  const letterSwatch = event.target.closest("#letter-colors button[data-color]");
  if (letterSwatch) {
    state.profile.letterColor = letterSwatch.dataset.color;
    setSwatchSelection(document.getElementById("letter-colors"), state.profile.letterColor);
    updateProfileAvatar();
  }
  const backgroundSwatch = event.target.closest("#background-colors button[data-color]");
  if (backgroundSwatch) {
    state.profile.backgroundColor = backgroundSwatch.dataset.color;
    setSwatchSelection(document.getElementById("background-colors"), state.profile.backgroundColor);
    updateProfileAvatar();
  }
});

document.getElementById("all-lights-button").addEventListener("click", async () => {
  if (!state.lights.length) return;
  const turnOn = state.lights.some((light) => !light.on);
  const results = await Promise.all(state.lights.map((light) => switchLight(light.id, turnOn, false)));
  if (results.some((result) => !result)) {
    toast("Certaines lampes n’ont pas reçu la commande. Vérifie leur connexion.");
    return;
  }
  toast("Commandes envoyées. Les états affichés suivront les confirmations.");
});
document.getElementById("add-light-button").addEventListener("click", () => openLightEditor());
document.getElementById("cancel-light-form").addEventListener("click", () => { document.getElementById("light-form").hidden = true; });
document.getElementById("cancel-light-edit").addEventListener("click", () => { document.getElementById("light-form").hidden = true; });
document.getElementById("light-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = document.getElementById("light-name-input").value.trim();
  const room = document.getElementById("light-room-input").value.trim();
  const watts = Number(document.getElementById("light-watts-input").value);
  const deviceId = document.getElementById("light-esp-input").value;
  const espKey = document.getElementById("light-channel-input").value;
  if (!name || !room || !Number.isFinite(watts) || watts < 0 || watts > 5000) {
    toast("Vérifie le nom, la pièce et la consommation de la lampe.");
    return;
  }
  const existing = state.lights.find((light) => light.id === editingLightId);
  if (existing) Object.assign(existing, { name, room, watts, deviceId, espKey });
  else state.lights.push({
    id: crypto.randomUUID(), name, room, watts, deviceId, espKey,
    icon: room.toLowerCase().includes("chambre") ? "☾" : "☼",
    on: false, startedAt: null, history: []
  });
  saveState();
  renderAll();
  document.getElementById("light-form").hidden = true;
  toast(existing ? "Lampe modifiée." : "Lampe ajoutée.");
});
document.getElementById("delete-light-button").addEventListener("click", () => {
  const light = state.lights.find((item) => item.id === editingLightId);
  if (!light) return;
  const isUsed = state.alarm.lightId === light.id || state.automations.some((automation) =>
    automation.actions.some((action) => action.lightId === light.id));
  if (isUsed) {
    toast("Cette lampe est utilisée par une automatisation ou l’alarme. Modifie-les avant de la supprimer.");
    return;
  }
  state.lights = state.lights.filter((item) => item.id !== light.id);
  saveState();
  renderAll();
  document.getElementById("light-form").hidden = true;
  toast("Lampe supprimée.");
});

document.getElementById("device-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = document.getElementById("device-name").value.trim();
  const boardId = document.getElementById("device-id").value.trim();
  if (!name || !/^[A-Za-z0-9._-]{1,80}$/.test(boardId)) {
    toast("Utilise un identifiant ESP de 1 à 80 caractères (lettres, chiffres, point, tiret ou souligné).");
    return;
  }
  if (state.devices.some((device) => device.boardId.toLowerCase() === boardId.toLowerCase())) {
    toast("Cet identifiant ESP8266 est déjà utilisé dans ton compte.");
    return;
  }
  state.devices.push({ id: crypto.randomUUID(), name, boardId });
  event.currentTarget.reset();
  saveState();
  renderAll();
  toast(`ESP8266 « ${name} » ajouté à ton compte.`);
});

document.getElementById("equipment-mapping-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const previousAlarmDeviceId = state.mappings.alarmDeviceId;
  const nextAlarmDeviceId = document.getElementById("alarm-device").value;
  if (previousAlarmDeviceId !== nextAlarmDeviceId && (state.alarm.enabled || state.alarm.triggered)) {
    toast("Désactive d’abord l’alarme avec le code de confirmation avant de changer son ESP8266.");
    return;
  }
  state.mappings.doorLockDeviceId = document.getElementById("door-lock-device").value;
  state.mappings.doorSensorDeviceId = document.getElementById("door-sensor-device").value;
  state.mappings.alarmDeviceId = nextAlarmDeviceId;
  if (previousAlarmDeviceId !== state.mappings.alarmDeviceId) {
    state.alarm.enabled = false;
    state.alarm.triggered = false;
    stopSiren();
  }
  saveState();
  renderAll();
  toast("Associations des équipements enregistrées.");
});
document.getElementById("lock-toggle").addEventListener("click", () => updateDoorLock(!state.door.locked));
document.getElementById("home-door-toggle").addEventListener("click", () => updateDoorLock(!state.door.locked));
document.getElementById("alarm-toggle").addEventListener("click", () => {
  if (state.alarm.triggered) {
    clearAlarm().catch((error) => console.error("Impossible d’arrêter l’alarme :", error));
    return;
  }
  setAlarmEnabled(!state.alarm.enabled).catch((error) => console.error("Impossible de changer l’état de l’alarme :", error));
});
document.getElementById("alarm-modes").addEventListener("click", (event) => {
  const option = event.target.closest("[data-mode]");
  if (!option) return;
  const mode = option.dataset.mode;
  const applyMode = async () => {
    if (!await sendHardwareCommand("alarm_mode", mode, false, state.mappings.alarmDeviceId)) return;
    if (state.alarm.mode === "siren" && state.alarm.triggered) stopSiren();
    state.alarm.triggered = false;
    state.alarm.mode = mode;
    syncedAlarmConfiguration = "";
    saveState();
    renderAlarm();
    toast(`Mode d’alarme : ${alarmModeLabel(state.alarm.mode)}.`);
  };
  applyMode().catch((error) => console.error("Impossible de changer le mode de l’alarme :", error));
});
document.getElementById("alarm-light-select").addEventListener("change", (event) => {
  state.alarm.lightId = event.target.value;
  syncedAlarmConfiguration = "";
  saveState();
});
document.getElementById("alarm-light-minutes").addEventListener("change", (event) => {
  state.alarm.lightMinutes = Math.min(120, Math.max(1, Number(event.target.value) || 10));
  event.target.value = state.alarm.lightMinutes;
  syncedAlarmConfiguration = "";
  saveState();
});
document.getElementById("test-motion").addEventListener("click", () => {
  handleMotion(document.getElementById("test-motion-room").value);
});

document.getElementById("add-wakeup").addEventListener("click", () => {
  const form = document.getElementById("wakeup-form");
  form.hidden = false;
  document.getElementById("wake-name").value = "";
  document.getElementById("wake-enabled").checked = true;
  document.getElementById("wake-time").focus();
});
document.getElementById("cancel-wakeup").addEventListener("click", () => { document.getElementById("wakeup-form").hidden = true; });
document.getElementById("wakeup-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const time = document.getElementById("wake-time").value;
  if (!time) { toast("Choisis une heure pour ton réveil."); return; }
  state.wakeups.push({
    id: crypto.randomUUID(), time, name: document.getElementById("wake-name").value.trim() || "Mon réveil",
    enabled: document.getElementById("wake-enabled").checked,
    repeat: document.getElementById("wake-repeat").value, action: document.getElementById("wake-action").value
  });
  saveState(); renderWakeups(); renderHome();
  document.getElementById("wakeup-form").hidden = true;
  toast("Réveil enregistré.");
});

document.getElementById("create-automation").addEventListener("click", openAutomationEditor);
document.getElementById("close-automation").addEventListener("click", () => { document.getElementById("automation-form").hidden = true; });
document.getElementById("cancel-automation").addEventListener("click", () => { document.getElementById("automation-form").hidden = true; });
document.getElementById("automation-trigger").addEventListener("change", renderTriggerFields);
document.getElementById("add-condition").addEventListener("click", () => addConditionRow());
document.getElementById("add-action").addEventListener("click", () => addActionRow());
document.getElementById("automation-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = document.getElementById("automation-name").value.trim();
  const trigger = document.getElementById("automation-trigger").value;
  const actions = collectActions();
  if (!name || actions.length === 0) { toast("Ajoute un nom et au moins une action."); return; }
  if (actions.some((action) => action.type === "light_timeout" && (!Number.isFinite(action.minutes) || action.minutes < 1 || action.minutes > 120))) {
    toast("La durée d’éclairage doit être comprise entre 1 et 120 minutes.");
    return;
  }
  const item = {
    id: crypto.randomUUID(), name, enabled: true, trigger,
    room: document.getElementById("automation-room")?.value || "Salon",
    time: document.getElementById("automation-time")?.value || "07:00",
    repeat: document.getElementById("automation-repeat")?.value || "everyday",
    minutes: Number(document.getElementById("automation-idle-minutes")?.value) || 10,
    conditions: collectConditions(), actions
  };
  state.automations.push(item);
  saveState(); renderAutomations();
  document.getElementById("automation-form").hidden = true;
  toast("Automatisation enregistrée.");
});

document.getElementById("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  state.profile.letter = document.getElementById("profile-letter").value.trim().slice(0, 2) || "T";
  state.profile.name = document.getElementById("profile-name-input").value.trim();
  state.profile.email = document.getElementById("profile-email-input").value.trim();
  state.profile.address = document.getElementById("profile-address-input").value.trim();
  state.profile.city = document.getElementById("profile-city-input").value.trim();
  state.profile.homeLatitude = document.getElementById("profile-home-lat").value;
  state.profile.homeLongitude = document.getElementById("profile-home-lon").value;
  state.profile.geofenceRadius = Math.min(1000, Math.max(25, Number(document.getElementById("profile-geofence-radius").value) || 150));
  state.profile.letterColor = document.getElementById("custom-letter-color").value;
  state.profile.backgroundColor = document.getElementById("custom-background-color").value;
  saveState(); renderProfile();
  checkGeofence();
  toast("Ton profil a été mis à jour.");
});
document.getElementById("email-change-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = document.getElementById("new-account-email").value.trim();
  try {
    await window.DomoCloud.updateEmail(email);
    event.currentTarget.reset();
    toast("Un e-mail de confirmation a été envoyé à la nouvelle adresse.");
  } catch (error) {
    console.error("Impossible de modifier l’adresse du compte :", error);
    toast(`Modification de l’adresse impossible : ${error.message}`);
  }
});
document.getElementById("password-change-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = document.getElementById("account-new-password").value;
  try {
    await window.DomoCloud.updatePassword(password);
    event.currentTarget.reset();
    toast("Mot de passe modifié.");
  } catch (error) {
    console.error("Impossible de modifier le mot de passe :", error);
    toast(`Modification du mot de passe impossible : ${error.message}`);
  }
});
document.getElementById("location-button").addEventListener("click", startLocationTracking);
document.getElementById("capture-home-location").addEventListener("click", captureHomeLocation);
document.getElementById("custom-letter-color").addEventListener("input", (event) => {
  state.profile.letterColor = event.target.value;
  setSwatchSelection(document.getElementById("letter-colors"), "");
  updateProfileAvatar();
});
document.getElementById("custom-background-color").addEventListener("input", (event) => {
  state.profile.backgroundColor = event.target.value;
  setSwatchSelection(document.getElementById("background-colors"), "");
  updateProfileAvatar();
});
document.getElementById("profile-letter").addEventListener("input", (event) => {
  state.profile.letter = event.target.value.trim().slice(0, 2) || "T";
  updateProfileAvatar();
});
document.getElementById("profile-photo").addEventListener("change", (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  if (!file.type.startsWith("image/")) { toast("Choisis un fichier image valide."); return; }
  if (file.size > 5 * 1024 * 1024) { toast("La photo doit faire moins de 5 Mo."); return; }
  const reader = new FileReader();
  reader.onerror = () => { console.error("Impossible de lire la photo sélectionnée."); toast("Impossible de charger cette photo."); };
  reader.onload = () => {
    const image = new Image();
    image.onerror = () => { toast("Cette image ne peut pas être affichée."); };
    image.onload = () => {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 500 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      state.profile.photo = canvas.toDataURL("image/jpeg", .82);
      saveState(); renderProfile(); toast("Photo de profil mise à jour.");
    };
    image.src = reader.result;
  };
  reader.readAsDataURL(file);
});

window.addEventListener("domochabb:cloud-ready", (event) => {
  activeUser = event.detail.user;
  activeUserRole = event.detail.role === "admin" ? "admin" : "user";
  hardwareBoards = {};
  apiAvailable = false;
  syncedAlarmConfiguration = "";
  lastHardwareMotion = false;
  state = stateForUser(event.detail.data, activeUser);
  document.getElementById("auth-shell").hidden = true;
  document.getElementById("app-shell").hidden = false;
  document.getElementById("app-navigation").hidden = false;
  activePage = "accueil";
  goToPage("accueil");
  document.getElementById("data-sync-status").lastChild.textContent = " Chargement des données";
  renderAll();
  updateConnectionStatus();
  if (!event.detail.data) saveState();
  pollHardware().catch((error) => console.error("Échec de la synchronisation ESP8266 :", error));
});

window.addEventListener("domochabb:cloud-signed-out", () => {
  const previousUserId = activeUser && activeUser.id;
  window.clearTimeout(cloudSaveTimer);
  activeUser = null;
  activeUserRole = "user";
  activePage = "accueil";
  state = clone(DEFAULT_STATE);
  stopSiren();
  criticalAction = null;
  document.getElementById("critical-dialog").hidden = true;
  document.getElementById("app-shell").hidden = true;
  document.getElementById("app-navigation").hidden = true;
  document.getElementById("auth-shell").hidden = false;
  if (previousUserId) localStorage.removeItem(`domochabb-location-${previousUserId}`);
});

document.getElementById("notification-button").addEventListener("click", () => {
  const panel = document.getElementById("notification-panel");
  panel.hidden = !panel.hidden;
  renderNotifications();
});
document.getElementById("close-notifications").addEventListener("click", () => { document.getElementById("notification-panel").hidden = true; });
document.addEventListener("click", (event) => {
  if (!event.target.closest("#notification-panel") && !event.target.closest("#notification-button")) {
    document.getElementById("notification-panel").hidden = true;
  }
});

document.getElementById("current-date").textContent = new Intl.DateTimeFormat("fr-FR", {
  weekday: "long", day: "numeric", month: "long"
}).format(new Date());

renderAll();
renderTriggerFields();
window.addEventListener("scroll", () => {
  document.querySelector(".topbar").classList.toggle("compact", window.scrollY > 24);
}, { passive: true });
window.addEventListener("resize", () => positionNavIndicator());
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) pollHardware().catch((error) => console.error("Échec de la synchronisation ESP8266 :", error));
});
pollHardware().catch((error) => console.error("Échec de la synchronisation ESP8266 :", error));
window.setInterval(() => pollHardware().catch((error) => console.error("Échec de la synchronisation ESP8266 :", error)), 2000);
window.setInterval(checkSchedules, 15000);
window.setInterval(() => {
  if (!document.getElementById("view-porte").hidden) renderDoor();
  if (!document.getElementById("view-lampes").hidden) renderLights();
}, 30000);

if ("serviceWorker" in navigator && ["https:", "http:", "file:"].includes(location.protocol) && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((error) => {
      console.error("Impossible d’enregistrer le service worker :", error);
      toast("Le mode hors ligne n’a pas pu être activé.");
    });
  });
}
