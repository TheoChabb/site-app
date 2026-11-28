const DUREE = 20; // secondes
const $ = id => document.getElementById(id);
const btn = $('go'), timeEl = $('time'), bar = $('bar'), msg = $('msg');
const CIRC = 2 * Math.PI * 54;
let reg = null, timer = null, wakeLock = null;

// Service worker (PWA + notifications fiables sur mobile)
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(r => { reg = r; }).catch(console.error);
}

async function notifier() {
  const options = {
    body: 'Les 20 secondes sont écoulées !',
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    vibrate: [200, 100, 200, 100, 400],
    tag: 'minuteur', requireInteraction: false
  };
  try {
    const r = reg || await navigator.serviceWorker.ready;
    await r.showNotification('⏱️ Terminé !', options);
  } catch (e) {
    if (Notification.permission === 'granted') new Notification('⏱️ Terminé !', options);
  }
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

function afficher(restant) {
  timeEl.textContent = Math.ceil(restant);
  bar.style.strokeDashoffset = CIRC * (1 - restant / DUREE);
}

async function lancer() {
  // Permission demandée au clic (obligatoire sur mobile)
  if ('Notification' in window && Notification.permission === 'default') {
    await Notification.requestPermission();
  }
  if ('wakeLock' in navigator) {
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  }
  btn.disabled = true;
  msg.textContent = 'Compte à rebours en cours…';
  const fin = Date.now() + DUREE * 1000; // basé sur l'heure : fiable même si l'onglet est ralenti
  afficher(DUREE);
  timer = setInterval(() => {
    const restant = Math.max(0, (fin - Date.now()) / 1000);
    afficher(restant);
    if (restant <= 0) terminer();
  }, 200);
}

async function terminer() {
  clearInterval(timer);
  if (wakeLock) { try { await wakeLock.release(); } catch {} wakeLock = null; }
  btn.disabled = false;
  btn.textContent = 'Relancer';
  if ('Notification' in window && Notification.permission === 'granted') {
    await notifier();
    msg.textContent = 'Terminé ! Notification envoyée.';
  } else {
    msg.textContent = 'Terminé ! (Notifications non autorisées : active-les dans les réglages du navigateur.)';
  }
}

btn.addEventListener('click', lancer);
