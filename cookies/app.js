// Réglages : change le mot de passe et l'équilibrage ici
const PASSWORD = 'cookie';
const PER_MINUTE = 10;
// Adresse de ta base Firebase (voir README), ex : 'https://xxx-default-rtdb.europe-west1.firebasedatabase.app'
const DB_URL = '';
const GRACE = 10000; // absence tolérée (ms)
const CHECK = 60 * 60000; // contrôle « toujours là ? » toutes les heures
const ANSWER = 5 * 60000; // délai pour répondre
const FACTORIES = [
  // nom, prix en pépites, cookies/seconde
  ['Four de mamie', 50, 1], ['Pâtissier', 200, 5], ['Boulangerie', 800, 25],
  ['Usine à cookies', 3000, 120], ['Mine de chocolat', 10000, 500], ['Fusée à cookies', 40000, 2500]
];

const $ = id => document.getElementById(id);
const all = sel => document.querySelectorAll(sel);
const fmt = n => Intl.NumberFormat('fr-FR', { notation: n >= 1e6 ? 'compact' : 'standard' }).format(Math.floor(n));
let user = null, S = null, goal = 25, run = null, wakeLock = null;

const read = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const save = () => { if (user) localStorage.setItem('cf:' + user, JSON.stringify(S)); };
const cps = () => FACTORIES.reduce((t, f, i) => t + f[2] * S.owned[i] * 2 ** S.boost[i], 0);
const boostCost = i => FACTORIES[i][2] * 600 * 5 ** S.boost[i];

function toast(msg) {
  $('toast').textContent = msg;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $('toast').textContent = '', 4000);
}

function bake() {
  const now = Date.now(), made = cps() * Math.max(0, now - S.last) / 1000;
  S.cookies += made; S.total += made; S.last = now;
}

function login(name) {
  user = name;
  S = read('cf:' + name) || { chips: 0, cookies: 0, total: 0, minutes: 0, owned: FACTORIES.map(() => 0), boost: FACTORIES.map(() => 0), last: Date.now(), run: null };
  localStorage.setItem('cf-user', name);
  $('login').hidden = true; $('app').hidden = false;
  $('hello').textContent = 'Salut ' + name;
  // fournée interrompue par la fermeture de l'appli
  if (S.run) { run = S.run; finish(run.seen); }
  bake(); render();
}

function render() {
  if (!S) return;
  $('chips').textContent = fmt(S.chips);
  $('cookies').textContent = fmt(S.cookies);
  $('cps').textContent = fmt(cps());
  $('stats').textContent = `${fmt(S.minutes)} minutes sans scroller, ${fmt(S.total)} cookies cuits en tout.`;
  all('[data-buy]').forEach(b => b.disabled = S.chips < b.dataset.cost);
  all('[data-boost]').forEach(b => b.disabled = S.cookies < b.dataset.cost);
}

// Envoie mon score à la base commune
async function publish() {
  if (!DB_URL || !S) return;
  const key = encodeURIComponent(user.toLowerCase().replace(/[.#$\[\]\/]/g, '_'));
  const me = { name: user, total: Math.floor(S.total), minutes: S.minutes, cps: cps(), focus: !!run, seen: Date.now() };
  try { await fetch(`${DB_URL}/players/${key}.json`, { method: 'PUT', body: JSON.stringify(me) }); } catch {}
}

async function showPlayers() {
  const info = $('socialInfo');
  if (!DB_URL) return info.textContent = 'Classement pas encore activé : ajoute DB_URL dans app.js (voir README).';
  try {
    await publish();
    const res = await fetch(`${DB_URL}/players.json`);
    if (!res.ok) throw new Error();
    const list = Object.values(await res.json() || {}).sort((a, b) => b.total - a.total);
    $('players').replaceChildren(...list.map((p, i) => {
      const li = document.createElement('li'), who = document.createElement('div'), info = document.createElement('small'), score = document.createElement('b');
      who.textContent = `${i + 1}. ${p.name}` + (p.focus && Date.now() - p.seen < 60000 ? ' (en fournée)' : '');
      info.textContent = `${fmt(p.minutes)} min sans scroller, ${fmt(p.cps)} cookies/s`;
      who.append(info);
      score.textContent = fmt(p.total);
      li.append(who, score);
      if (p.name === user) li.className = 'me';
      return li;
    }));
    info.textContent = 'Classement par cookies cuits en tout.';
  } catch { info.textContent = 'Impossible de charger le classement. Vérifie ta connexion et la base.'; }
}

function renderShop() {
  $('shop').innerHTML = FACTORIES.map(([name, price, rate], i) => {
    const cost = Math.round(price * 1.15 ** S.owned[i]);
    return `<li><div>${name} × ${S.owned[i]}<small>${fmt(rate * 2 ** S.boost[i])} cookies/s chacun</small></div>
      <div><button data-buy="${i}" data-cost="${cost}">${fmt(cost)} pépites</button>
      <button class="ghost" data-boost="${i}" data-cost="${boostCost(i)}">×2 : ${fmt(boostCost(i))} cookies</button></div></li>`;
  }).join('');
  render();
}

$('shop').onclick = e => {
  const b = e.target.closest('button');
  if (!b || b.disabled) return;
  bake();
  const cost = +b.dataset.cost;
  if ('buy' in b.dataset) { S.chips -= cost; S.owned[b.dataset.buy]++; }
  else { S.cookies -= cost; S.boost[b.dataset.boost]++; }
  save(); renderShop();
};

async function keepAwake() {
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch { toast('Désactive la mise en veille de l’écran pendant la fournée.'); }
}

let audio = null, lastBeep = 0;
function beep() {
  navigator.vibrate?.([300, 150, 300]);
  if (!audio) return;
  const o = audio.createOscillator();
  o.frequency.value = 880; o.connect(audio.destination);
  o.start(); o.stop(audio.currentTime + 0.4);
}

function start() {
  try { audio ||= new AudioContext(); audio.resume(); } catch {}
  const now = Date.now();
  run = S.run = { start: now, seen: now, ok: now, goal };
  $('check').hidden = true;
  save();
  $('session').hidden = false;
  keepAwake(); tick(); publish();
}

// Seul le temps jusqu'à "end" est compté
function finish(end) {
  if (!run) return;
  // sans réponse au contrôle, on ne compte que jusqu'à la dernière confirmation
  const asleep = end - (run.ok ?? run.start) >= CHECK + ANSWER;
  if (asleep) end = run.ok ?? run.start;
  const max = run.goal || Infinity;
  const min = Math.min(max, Math.floor((end - run.start) / 60000));
  const won = min * PER_MINUTE;
  const bonus = run.goal && min >= run.goal ? Math.round(won * 0.2) : 0;
  S.chips += won + bonus; S.minutes += min;
  run = S.run = null;
  save();
  $('session').hidden = true;
  wakeLock?.release().catch(() => {}); wakeLock = null;
  toast(`${asleep ? 'Pas de réponse au contrôle. ' : ''}Fournée terminée : ${min} min, +${won + bonus} pépites`);
  render(); publish();
}

function tick() {
  if (!run || document.hidden) return;
  const now = Date.now();
  if (now - run.seen > GRACE) return finish(run.seen);
  run.seen = now; save();
  const sec = Math.floor((now - run.start) / 1000);
  const shown = run.goal ? Math.max(0, run.goal * 60 - sec) : sec;
  $('timer').textContent = String(Math.floor(shown / 60)).padStart(2, '0') + ':' + String(shown % 60).padStart(2, '0');
  $('earned').textContent = Math.floor(sec / 60) * PER_MINUTE;
  if (run.goal && shown === 0) { navigator.vibrate?.(400); return finish(now); }
  const late = now - (run.ok ?? run.start);
  if (late >= CHECK + ANSWER) return finish(now);
  $('check').hidden = late < CHECK;
  if (late >= CHECK && now - lastBeep > 30000) { lastBeep = now; beep(); }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (run) { run.seen = Date.now(); save(); } return; }
  tick();
  if (run) keepAwake();
});

$('enter').onclick = () => {
  const name = $('name').value.trim();
  if (!name) return $('error').textContent = 'Choisis un pseudo.';
  if ($('pass').value !== PASSWORD) return $('error').textContent = 'Mauvais mot de passe. Demande-le à la bande.';
  login(name); renderShop();
};
$('pass').onkeydown = e => { if (e.key === 'Enter') $('enter').click(); };
$('start').onclick = start;
$('check').onclick = () => {
  tick(); // vérifie que le délai n'est pas dépassé
  if (!run) return;
  run.ok = Date.now(); $('check').hidden = true; save();
};
$('stop').onclick = () => finish(Date.now());
$('durations').onclick = e => {
  const b = e.target.closest('button');
  if (!b) return;
  goal = +b.dataset.min;
  all('#durations button').forEach(x => x.classList.toggle('on', x === b));
  $('goalText').textContent = b.textContent;
};
all('[data-tab]').forEach(t => t.onclick = () => {
  all('[data-tab]').forEach(x => x.classList.toggle('on', x === t));
  all('[data-page]').forEach(p => p.hidden = p.dataset.page !== t.dataset.tab);
  if (t.dataset.tab === 'social') showPlayers();
});
$('share').onclick = async () => {
  const text = `${user} sur Cookie Focus : ${fmt(S.minutes)} min sans scroller et ${fmt(S.total)} cookies. Qui fait mieux ?`;
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); toast('Score copié'); }
  } catch {}
};
$('logout').onclick = () => { bake(); save(); localStorage.removeItem('cf-user'); location.reload(); };

setInterval(() => { if (!S) return; tick(); bake(); save(); render(); }, 1000);
// Mise à jour du score et du classement toutes les 20 s
setInterval(() => {
  if (document.hidden) return;
  if (!document.querySelector('[data-page=social]').hidden) showPlayers(); else publish();
}, 20000);
const last = localStorage.getItem('cf-user');
if (last) { login(last); renderShop(); }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
