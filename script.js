'use strict';

/* =========================================================
   «Сборка» — клиент (front end).
   Часть 1. Связь с сервером: все данные и правила живут на сервере (server.js + SQLite).
   Часть 2. Интерфейс: страницы, формы, события.
   ========================================================= */

// Справочники интерфейса: категории, статусы заявок и состояния набора.
const CATEGORIES = ['Учёба', 'Стартап', 'Хакатон', 'Творчество', 'Исследование'];
const APP_STATUS = { pending: 'На рассмотрении', accepted: 'Принята', rejected: 'Отклонена', withdrawn: 'Отозвана' };
const APP_ICON = { pending: '◔', accepted: '✔', rejected: '✖', withdrawn: '↩' };
const STATE_LABEL = { open: 'Набор открыт', closed: 'Набор закрыт', full: 'Мест нет' };
const STATE_ICON = { open: '●', closed: '■', full: '▲' };

/*
 * МАЛЕНЬКИЕ ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ: безопасный вывод текста, даты, списки и склонения.
 */
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = p => p + Math.random().toString(36).slice(2, 9);
const fmtDate = iso => new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
const initials = n => n.split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
const splitList = s => [...new Set(String(s || '').split(',').map(x => x.trim()).filter(Boolean))];
const plural = (n, [a, b, c]) => { const m = n % 100, d = n % 10; if (m > 10 && m < 20) return c; if (d === 1) return a; if (d > 1 && d < 5) return b; return c; };
const seatsText = n => `${n} ${plural(n, ['место', 'места', 'мест'])}`;

/*
 * ФУНКЦИИ ДЛЯ ПОИСКА НУЖНЫХ ЗАПИСЕЙ В ТЕКУЩЕЙ КОПИИ ДАННЫХ.
 */
const getUser = id => db.users.find(u => u.id === id);
const getProject = id => db.projects.find(p => p.id === id);
const roleAccepted = (p, r) => db.members.filter(m => m.projectId === p.id && m.roleId === r.id).length;
const roleFree = (p, r) => r.seats - roleAccepted(p, r);
const projectFree = p => p.roles.reduce((s, r) => s + roleFree(p, r), 0);
const projectState = p => (!p.recruiting ? 'closed' : projectFree(p) <= 0 ? 'full' : 'open');
const pendingCount = p => db.applications.filter(a => a.projectId === p.id && a.status === 'pending').length;

/* =========================================================
   ЧАСТЬ 1. СВЯЗЬ С СЕРВЕРОМ
   Браузер не работает с SQLite напрямую. Все изменения отправляются запросами fetch
   на server.js. Сервер проверяет права и сохраняет изменения в базе данных.
   =========================================================
   ЧАСТЬ 1. Связь с сервером
   Каждый метод возвращает { ok:true, ... } или { ok:false, error, errors }
   ========================================================= */
let db = { users: [], projects: [], members: [], applications: [], favorites: [], notifications: [], unread: 0 };   // копия данных с сервера
let current = null;                                                    // вошедший пользователь

// Универсальный запрос к серверу. body превращается в JSON, ответ читается как JSON.
async function request(method, url, body) {
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin'
    });
    return await res.json();
  } catch (e) {
    return { ok: false, offline: true, error: 'Нет связи с сервером. Запущен ли «node server.js»?' };
  }
}

let lastRefresh = 0;
// Загружает актуальные данные сайта и определяет, какой пользователь вошёл.
async function refresh() {
  const r = await request('GET', '/api/state');
  if (r.ok) {
    lastRefresh = Date.now();
    db = { users: r.users, projects: r.projects, members: r.members, applications: r.applications, favorites: r.favorites, notifications: r.notifications, unread: r.unread };
    current = r.me;
  }
  return r;
}

/* изменение данных на сервере и сразу обновление локальной копии */
// Отправляет изменение на сервер, а после успеха обновляет данные на странице.
async function mutate(method, url, body) {
  const r = await request(method, url, body === undefined ? {} : body);
  if (r.ok) await refresh();
  return r;
}

// Единая точка доступа к API: обработчики страниц вызывают эти методы, а не fetch напрямую.
const Api = {
  me: () => current,
  /* шаг 1: сервер проверяет данные и шлёт код на почту; шаг 2 (verify): код → аккаунт или вход */
  register: d => request('POST', '/api/register', d),
  login: (email, password, captcha) => request('POST', '/api/login', { email, password, captcha }),
  async verify(purpose, email, code) { const r = await request('POST', '/api/verify', { purpose, email, code }); if (r.ok) await refresh(); return r; },
  resend: (purpose, email) => request('POST', '/api/resend', { purpose, email }),
  async logout() { await request('POST', '/api/logout', {}); await refresh(); },
  saveProfile: d => mutate('PUT', '/api/profile', d),
  saveProject: (id, d) => (id ? mutate('PUT', '/api/projects/' + id, d) : mutate('POST', '/api/projects', d)),
  toggleRecruiting: id => mutate('POST', `/api/projects/${id}/toggle-recruiting`),
  apply: (projectId, roleId, message) => mutate('POST', `/api/projects/${projectId}/apply`, { roleId, message }),
  withdraw: id => mutate('POST', `/api/applications/${id}/withdraw`),
  accept: id => mutate('POST', `/api/applications/${id}/accept`),
  reject: id => mutate('POST', `/api/applications/${id}/reject`),
  uploadAvatar: image => mutate('POST', '/api/avatar', { image }),
  removeAvatar: () => mutate('DELETE', '/api/avatar'),
  changePassword: (current, next) => mutate('POST', '/api/password', { current, next }),
  deleteAccount: password => mutate('POST', '/api/account/delete', { password }),
  deleteProject: id => mutate('DELETE', '/api/projects/' + id),
  leave: id => mutate('POST', `/api/projects/${id}/leave`),
  kick: (id, userId) => mutate('POST', `/api/projects/${id}/kick`, { userId }),
  favorite: id => mutate('POST', `/api/projects/${id}/favorite`),
  readAll: () => mutate('POST', '/api/notifications/read-all'),
  /* Заявки проекта сервер отдаёт только автору, поэтому проверка тут — только для удобства интерфейса. */
  applicationsOf(projectId) {
    const p = getProject(projectId);
    if (!current || !p || p.authorId !== current.id) return null;
    return db.applications.filter(a => a.projectId === projectId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
};

/* =========================================================
   ЧАСТЬ 2. ИНТЕРФЕЙС
   Здесь формируется HTML страниц, обрабатываются формы и действия пользователя.
   =========================================================
   ЧАСТЬ 2. Интерфейс
   ========================================================= */
const PAGE = 9;
const state = { next: null, filters: filtersFromUrl(), appFilter: '', shown: PAGE, key: 'catalog', auth: null, draftEmail: '', captcha: null };

function filtersFromUrl() {
  const sp = new URLSearchParams(location.search);
  const pick = k => sp.get(k) || '';
  return { q: pick('q'), category: pick('category'), skill: pick('skill'), status: pick('status'), sort: ['old', 'seats'].includes(pick('sort')) ? pick('sort') : 'new', fav: '' };
}

const badge = st => `<span class="badge badge-${st}"><span aria-hidden="true">${STATE_ICON[st]}</span> ${STATE_LABEL[st]}</span>`;
const appBadge = s => `<span class="badge badge-${s}"><span aria-hidden="true">${APP_ICON[s]}</span> ${APP_STATUS[s]}</span>`;
const isFav = id => db.favorites.includes(id);
const fmtDateTime = iso => new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const avatar = (u, size = '') => u.avatar
  ? `<img class="avatar ${size}" src="${esc(u.avatar)}" alt="" width="44" height="44" loading="lazy">`
  : `<span class="avatar ${size}" aria-hidden="true">${esc(initials(u.name))}</span>`;
const ICON = {
  bell: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>',
  heart: '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.6-9.4A5.5 5.5 0 0 1 12 6.2a5.5 5.5 0 0 1 9.6 5.4C19.5 16.4 12 21 12 21z"/></svg>'
};
const contactLinks = u => [
  u.telegram ? `<a class="contact" href="https://t.me/${esc(u.telegram)}" target="_blank" rel="noopener noreferrer">Telegram · @${esc(u.telegram)}</a>` : '',
  u.link ? `<a class="contact" href="${esc(u.link)}" target="_blank" rel="noopener noreferrer nofollow">${esc(u.link.replace(/^https?:\/\//i, '').replace(/\/$/, '').slice(0, 40))}</a>` : ''
].join('');
const chips = arr => (arr.length ? `<ul class="chips">${arr.map(s => `<li>${esc(s)}</li>`).join('')}</ul>` : '');
const userLink = u => `<a href="#/user/${u.id}">${esc(u.name)}</a>`;
const go = hash => { if (location.hash === hash) route(); else location.hash = hash; };
const field = (label, control, key, hint = '') =>
  `<label class="field"><span class="lbl">${label}</span>${control}${hint ? `<span class="hint">${hint}</span>` : ''}<span class="err" data-err="${key}" role="alert"></span></label>`;

let toastTimer;
function toast(msg, type = 'ok') {
  const t = $('#toast');
  t.textContent = msg; t.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, 4500);
}
function openDialog(html) { const d = $('#dlg'); d.innerHTML = `<div class="dlg-body">${html}</div>`; if (!d.open) d.showModal(); }
function closeDialog() { const d = $('#dlg'); if (d.open) d.close(); }

function showErrors(form, errors = {}) {
  form.querySelectorAll('[data-err]').forEach(el => { el.textContent = ''; });
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  let first = null;
  for (const [key, msg] of Object.entries(errors)) {
    let box;
    const m = key.match(/^roles\.(\d+)\.(\w+)$/);
    if (m) { const row = form.querySelectorAll('.role-row')[+m[1]]; box = row && row.querySelector(`[data-err="r-${m[2]}"]`); }
    else box = form.querySelector(`[data-err="${key}"]`);
    if (!box) continue;
    box.textContent = msg;
    const input = (box.closest('label') && box.closest('label').querySelector('input,select,textarea')) || null;
    if (input) { input.setAttribute('aria-invalid', 'true'); first = first || input; }
  }
  if (first) first.focus();
}

/* ---------- шапка ---------- */
function renderNav(key) {
  const me = Api.me();
  const link = (href, label, k) => `<a href="${href}"${key === k ? ' aria-current="page"' : ''}>${label}</a>`;
  const unread = db.unread || 0;
  $('#nav-links').innerHTML =
    link('#/', 'Каталог', 'catalog') +
    (me ? link('#/my-projects', 'Мои проекты', 'my-projects') + link('#/my-applications', 'Заявки', 'my-applications') + link('#/favorites', 'Избранное', 'favorites') : '') +
    '<a class="btn primary small nav-create" href="#/project/new">+ Создать проект</a>' +
    (me
      ? `<a class="nav-bell" href="#/notifications"${key === 'notifications' ? ' aria-current="page"' : ''} aria-label="Уведомления${unread ? ': новых ' + unread : ''}">${ICON.bell}${unread ? `<span class="bell-count">${unread > 9 ? '9+' : unread}</span>` : ''}</a>
         <a class="nav-user" href="#/profile" title="Мой профиль">${avatar(me, 'sm')}<span>${esc(me.name)}</span></a>
         <button class="btn ghost small" type="button" data-action="logout">Выйти</button>`
      : link('#/login', 'Войти', 'login'));
}

/* ---------- страницы ---------- */
// Формирует HTML главной страницы-каталога со статистикой, фильтрами и списком проектов.
function viewCatalog() {
  const f = state.filters, me = Api.me();
  const skills = [...new Set(db.projects.flatMap(p => p.roles.flatMap(r => r.skills)))].sort((a, b) => a.localeCompare(b, 'ru'));
  const opt = (v, l, cur) => `<option value="${esc(v)}"${cur === v ? ' selected' : ''}>${esc(l)}</option>`;
  const openSeats = db.projects.reduce((n, p) => n + (p.recruiting ? Math.max(0, projectFree(p)) : 0), 0);
  const stat = (n, w) => `<li><b>${n}</b><span>${w}</span></li>`;
  return `
  <section class="catalog-hero" aria-labelledby="catalog-hero-title">
    <div class="ny-atmosphere" aria-hidden="true">
      <div class="ny-lights">${'<i></i>'.repeat(16)}</div>
      <div class="ny-snow">${'<span></span>'.repeat(18)}</div>
    </div>
    <div class="catalog-hero-copy">
      <p class="ny-kicker">С наступающим 2027</p>
      <p class="eyebrow"><span class="eyebrow-dot"></span> Здесь рождаются команды</p>
      <h1 id="catalog-hero-title" tabindex="-1">Большие идеи<br><em>начинаются</em><br>здесь</h1>
      <p class="catalog-lead">Находи команду для своей идеи<br class="desktop-break"> или присоединяйся к проекту.</p>
      <div class="hero-actions"><a class="btn primary" href="#/project/new">Создать проект <span aria-hidden="true">→</span></a><a class="hero-secondary" href="#/" data-action="scroll-catalog">Твоя следующая команда — здесь</a></div>
      <ul class="stats" aria-label="Сборка в цифрах">
        ${stat(db.projects.length, plural(db.projects.length, ['проект', 'проекта', 'проектов']))}
        ${stat(db.users.length, plural(db.users.length, ['участник', 'участника', 'участников']))}
        ${stat(openSeats, plural(openSeats, ['открытое место', 'открытых места', 'открытых мест']))}
      </ul>
    </div>
    <div class="catalog-hero-art" aria-hidden="true">
      <img src="hero.jpg" alt="" width="872" height="542" decoding="async">
    </div>
  </section>
  <form id="filters" class="filters catalog-filters" role="search" aria-label="Поиск и фильтры" novalidate>
    <label class="field search-field"><span class="search-input-wrap"><span class="search-symbol" aria-hidden="true">⌕</span><input type="search" name="q" value="${esc(f.q)}" placeholder="Поиск по проектам..." aria-label="Поиск по проектам"></span></label>
    <label class="field"><span class="visually-hidden">Категория</span><select name="category">${opt('', 'Категория', f.category)}${CATEGORIES.map(c => opt(c, c, f.category)).join('')}</select></label>
    <label class="field"><span class="visually-hidden">Навык</span><select name="skill">${opt('', 'Навык', f.skill)}${skills.map(s => opt(s, s, f.skill)).join('')}</select></label>
    <label class="field"><span class="visually-hidden">Статус</span><select name="status">${opt('', 'Статус', f.status)}${Object.keys(STATE_LABEL).map(k => opt(k, STATE_LABEL[k], f.status)).join('')}</select></label>
    <label class="field sort-field"><span class="visually-hidden">Сортировка</span><select name="sort">${opt('new', 'Сначала новые', f.sort)}${opt('old', 'Сначала старые', f.sort)}${opt('seats', 'Больше свободных мест', f.sort)}</select></label>
    <button class="filter-reset" type="button" data-action="reset-filters" aria-label="Сбросить фильтры"><span aria-hidden="true">↺</span></button>
  </form>
  <section class="catalog-section" aria-labelledby="catalog-title">
    <div class="catalog-section-head">
      <div><p class="section-kicker"><span></span> Открытые возможности</p><h2 id="catalog-title">Найди свой проект</h2></div>
      ${me ? `<button class="pill${f.fav ? ' on' : ''}" type="button" data-action="toggle-fav-filter" aria-pressed="${!!f.fav}">${ICON.heart} Только избранное</button>` : ''}
    </div>
    <div class="results-heading"><p id="count" class="results-count" aria-live="polite"></p></div>
    <div id="list" class="grid catalog-grid"></div>
    <div id="more" class="more"></div>
  </section>
  <section class="how" aria-labelledby="how-title">
    <h2 id="how-title">Как это работает</h2>
    <ol class="how-steps">
      <li><span class="how-n">1</span><h3>Опубликуйте идею</h3><p>Опишите проект и вакансии: кого и сколько человек вам не хватает.</p></li>
      <li><span class="how-n">2</span><h3>Получайте заявки</h3><p>Участники откликаются на роли, а вы получаете уведомление и решаете, кого принять.</p></li>
      <li><span class="how-n">3</span><h3>Собирайте команду</h3><p>Принятые люди попадают в состав. Свяжитесь по Telegram и начинайте работу.</p></li>
    </ol>
  </section>`;
}

// Отбирает проекты по поиску, категории, навыку, статусу и избранному.
function filteredProjects() {
  const f = state.filters, q = f.q.trim().toLowerCase();
  const list = db.projects.filter(p =>
    (!q || p.title.toLowerCase().includes(q) || p.description.toLowerCase().includes(q)) &&
    (!f.category || p.category === f.category) &&
    (!f.skill || p.roles.some(r => r.skills.some(s => s.toLowerCase() === f.skill.toLowerCase()))) &&
    (!f.status || projectState(p) === f.status) &&
    (!f.fav || isFav(p.id)));
  const byNew = (a, b) => b.createdAt.localeCompare(a.createdAt);
  return list.sort(f.sort === 'old' ? (a, b) => -byNew(a, b) : f.sort === 'seats' ? (a, b) => projectFree(b) - projectFree(a) || byNew(a, b) : byNew);
}

function favButton(p) {
  const on = isFav(p.id);
  return `<button class="fav${on ? ' on' : ''}" type="button" data-action="fav" data-id="${p.id}" aria-pressed="${on}" aria-label="${on ? 'Убрать из избранного' : 'В избранное'}: ${esc(p.title)}">${ICON.heart}</button>`;
}

// Создаёт одну карточку проекта для отображения в каталоге.
function projectCard(p) {
  const author = getUser(p.authorId), free = p.roles.filter(r => roleFree(p, r) > 0);
  const rolePreview = free.slice(0, 2);
  const total = p.roles.reduce((n, r) => n + r.seats, 0), taken = total - Math.max(0, projectFree(p));
  return `<article class="card project-card">
    <div class="project-card-top"><span class="tag">${esc(p.category)}</span>${badge(projectState(p))}</div>
    <h3><a href="#/project/${p.id}">${esc(p.title)}</a></h3>
    <p class="project-description">${esc(p.description)}</p>
    <div class="project-roles-block">
      <div class="project-roles-label">КОГО ИЩУТ</div>
      ${rolePreview.length ? `<ul class="roles-mini">${rolePreview.map(r => `<li><span>${esc(r.title)}</span><b>${seatsText(roleFree(p, r))}</b></li>`).join('')}</ul>` : '<p class="muted small">Свободных вакансий пока нет</p>'}
      ${free.length > 2 ? `<span class="more-roles">+ ещё ${free.length - 2}</span>` : ''}
      <div class="seat-meter"><progress max="${total}" value="${taken}" aria-label="Заполнено мест"></progress><span>${taken} из ${total}</span></div>
    </div>
    <div class="project-card-footer">${avatar(author, 'sm')}<span class="project-author">${userLink(author)}<small>${fmtDate(p.createdAt)}</small></span>${Api.me() ? favButton(p) : ''}<a class="card-arrow" href="#/project/${p.id}" aria-label="Открыть проект ${esc(p.title)}">↗</a></div>
  </article>`;
}

function updateCatalog() {
  const list = filteredProjects(), shown = list.slice(0, state.shown);
  $('#count').textContent = `${list.length} ${plural(list.length, ['проект', 'проекта', 'проектов'])}`;
  if (!db.projects.length) {
    $('#list').innerHTML = `<div class="empty catalog-empty"><div class="empty-mark" aria-hidden="true">✳</div><p class="empty-kicker">НАЧИНАЕМ С ЧИСТОГО ЛИСТА</p><h3>Здесь пока нет проектов</h3><p>Стань первым: опубликуй свою идею, опиши кого ищешь — и собери команду.</p><a class="btn primary" href="#/project/new">Опубликовать первый проект <span aria-hidden="true">↗</span></a></div>`;
    $('#more').innerHTML = ''; return;
  }
  $('#list').innerHTML = shown.length ? shown.map(projectCard).join('') :
    `<div class="empty catalog-empty"><div class="empty-mark" aria-hidden="true">⌕</div><h3>${state.filters.fav ? 'В избранном пока пусто' : 'По этому запросу ничего не нашлось'}</h3><p>${state.filters.fav ? 'Нажмите на сердечко у проекта, чтобы сохранить его здесь.' : 'Попробуй изменить параметры поиска или сбросить фильтры.'}</p><button class="btn ghost" type="button" data-action="reset-filters">Сбросить фильтры</button></div>`;
  $('#more').innerHTML = list.length > shown.length ? `<button class="btn ghost" type="button" data-action="show-more">Показать ещё (${list.length - shown.length})</button>` : '';
}

// Формирует подробную страницу выбранного проекта и доступные пользователю действия.
function viewProject(id) {
  const p = getProject(id); if (!p) return viewNotFound();
  const me = Api.me(), st = projectState(p), author = getUser(p.authorId);
  const members = db.members.filter(m => m.projectId === p.id);
  const isAuthor = !!me && me.id === p.authorId;
  const myMember = me && members.find(m => m.userId === me.id);
  const myPending = me && db.applications.find(a => a.projectId === p.id && a.userId === me.id && a.status === 'pending');
  const myLast = me && db.applications.filter(a => a.projectId === p.id && a.userId === me.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const canApply = !!me && !isAuthor && !myMember && !myPending && p.recruiting;
  const firstFree = p.roles.find(r => roleFree(p, r) > 0);

  let side;
  if (isAuthor) {
    side = `<p>Это ваш проект.</p>
      <a class="btn primary" href="#/project/${p.id}/applications">Заявки${pendingCount(p) ? ` (${pendingCount(p)})` : ''}</a>
      <a class="btn ghost" href="#/project/${p.id}/edit">Редактировать</a>
      <button class="btn ghost" type="button" data-action="toggle-recruiting" data-id="${p.id}">${p.recruiting ? 'Закрыть набор' : 'Открыть набор'}</button>
      <button class="btn ghost danger" type="button" data-action="delete-project" data-id="${p.id}">Удалить проект</button>`;
  } else if (!me) {
    side = `<p>Чтобы подать заявку, войдите в аккаунт.</p><a class="btn primary" href="#/login" data-action="need-login">Войти</a>`;
  } else if (myMember) {
    const role = p.roles.find(r => r.id === myMember.roleId);
    side = `<p class="ok-note">✔ Вы в составе проекта${role ? `: ${esc(role.title)}` : ''}.</p><button class="btn ghost danger" type="button" data-action="leave" data-project="${p.id}">Выйти из проекта</button>`;
  } else if (myPending) {
    side = `<p>Ваша заявка на рассмотрении у автора.</p><button class="btn ghost" type="button" data-action="withdraw" data-id="${myPending.id}">Отозвать заявку</button>`;
  } else if (!p.recruiting) {
    side = `<p>Набор закрыт. Новые заявки сейчас не принимаются.</p>`;
  } else if (!firstFree) {
    side = `<p>Все места заняты. Новые заявки не принимаются.</p>`;
  } else {
    side = `<p>Выберите вакансию и расскажите, чем можете помочь.</p><button class="btn primary" type="button" data-action="apply" data-project="${p.id}" data-role="${firstFree.id}">Подать заявку</button>
      ${myLast ? `<p class="muted small">Прошлая заявка: ${APP_STATUS[myLast.status].toLowerCase()}. Можно подать новую.</p>` : ''}`;
  }

  const rolesHtml = p.roles.map(r => {
    const free = roleFree(p, r), who = members.filter(m => m.roleId === r.id).map(m => getUser(m.userId));
    return `<li class="role">
      <div class="role-head"><h3>${esc(r.title)}</h3><span class="seats ${free > 0 ? '' : 'seats-zero'}">${free > 0 ? `Свободно ${free} из ${r.seats}` : 'Мест нет'}</span></div>
      ${chips(r.skills)}${r.desc ? `<p>${esc(r.desc)}</p>` : ''}
      ${who.length ? `<p class="muted small">В роли: ${who.map(userLink).join(', ')}</p>` : ''}
      ${canApply && free > 0 ? `<button class="btn ghost small" type="button" data-action="apply" data-project="${p.id}" data-role="${r.id}">Откликнуться на «${esc(r.title)}»</button>` : ''}
    </li>`;
  }).join('');

  return `<a class="back" href="#/">← К каталогу</a>
  <div class="detail">
    <div>
      <div class="card-top"><span class="tag">${esc(p.category)}</span>${badge(st)}</div>
      <div class="page-head"><h1 tabindex="-1">${esc(p.title)}</h1>
        <div class="actions">${me ? favButton(p) : ''}<button class="btn ghost small" type="button" data-action="share">Поделиться</button></div></div>
      <p class="muted">Автор: ${userLink(author)} · опубликован ${fmtDate(p.createdAt)}</p>
      <p class="prose">${esc(p.description)}</p>
      <h2>Ожидаемый результат</h2><p class="prose">${esc(p.goal)}</p>
      <h2>Вакансии</h2><ul class="roles">${rolesHtml}</ul>
    </div>
    <aside class="side">
      <section class="panel" aria-label="Действия">${side}</section>
      <section class="panel" aria-label="Состав проекта"><h2>Состав</h2>
        <ul class="people">
          <li>${avatar(author)}<span>${userLink(author)}<small>Автор</small></span></li>
          ${members.map(m => { const u = getUser(m.userId), r = p.roles.find(x => x.id === m.roleId); return `<li>${avatar(u)}<span>${userLink(u)}<small>${esc(r ? r.title : '')}</small></span>${isAuthor ? `<button class="icon-btn" type="button" data-action="kick" data-project="${p.id}" data-user="${u.id}" aria-label="Исключить: ${esc(u.name)}" title="Исключить">✕</button>` : ''}</li>`; }).join('')}
        </ul>
        ${members.length ? '' : '<p class="muted small">Пока в составе только автор.</p>'}
      </section>
      ${!isAuthor && (author.telegram || author.link) ? `<section class="panel" aria-label="Связь с автором"><h2>Связь с автором</h2><div class="contacts">${contactLinks(author)}</div></section>` : ''}
    </aside>
  </div>`;
}

// Клиентская предварительная проверка почты для быстрого сообщения об ошибке.
// Сервер повторяет эту проверку обязательно — браузерной проверке доверять нельзя.
function emailProblem(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email) return '';
  if (/[^a-z0-9.@_+%-]/.test(email)) return 'Почта только английскими буквами, без русских';
  if (!email.includes('@')) return '';
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if (!domain.includes('.')) return '';
  if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) && !email.includes('..')) {
    const allowed = ['gmail.com', 'mail.ru'];
    if (allowed.includes(domain)) return '';
    return 'Разрешены только адреса @gmail.com и @mail.ru';
  }
  return 'Введите корректную почту, например name@gmail.com';
}

const SHAPE_LABEL = { snow: 'Снежинка', tree: 'Ёлка', gift: 'Подарок', star: 'Звезда', bell: 'Колокольчик', moon: 'Луна' };
const SHAPE_MANY = { snow: 'снежинки', tree: 'ёлки', gift: 'подарки', star: 'звёзды', bell: 'колокольчики', moon: 'луны' };
const SHAPE_SVG = {
  snow: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M12 2.5v19M5 7l14 10M19 7L5 17"/><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M12 2.5l1.8 3M12 2.5L10.2 5.5M12 21.5l1.8-3M12 21.5L10.2 18.5M5 7l3.2.4M5 7l.8 3.1M19 7l-3.2.4M19 7l-.8 3.1M5 17l3.2-.4M5 17l.8-3.1M19 17l-3.2-.4M19 17l-.8-3.1"/></svg>',
  tree: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M12 2.2 16.2 9h-2.4l3.3 5.2H6.9L10.2 9H7.8zm-1.3 12.2h2.6V21h-2.6z"/></svg>',
  gift: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M4 10h16v10H4zM4 14h16M12 10v10"/><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" d="M12 10c-1.6-3.4-5.2-3.2-5.2-.6S10.2 10 12 10s5.2-.6 5.2-.6-3.6-2.8-5.2.6z"/></svg>',
  star: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="m12 2.4 2.5 5.8 6.3.6-4.8 4.1 1.5 6.2L12 16.2 6.5 19.1 8 12.9 3.2 8.8l6.3-.6z"/></svg>',
  bell: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M6.5 15.5c1.6-.8 2.2-4.2 5.5-8 3.3 3.8 3.9 7.2 5.5 8"/><path fill="none" stroke="currentColor" stroke-width="1.6" d="M8 15.5h8v1.6a4 4 0 0 1-8 0z"/></svg>',
  moon: '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path fill="currentColor" d="M15.5 3.2a8.2 8.2 0 1 0 5.3 14.2A8.5 8.5 0 0 1 15.5 3.2z"/></svg>'
};

// Показывает пользователю понятную причину, если пароль не соответствует требованиям.
function passwordProblem(password) {
  if (!password) return '';
  if (/[^\x00-\x7F]/.test(password)) return 'Пароль только английскими буквами, без русских';
  if (password.length < 6) return 'Минимум 6 символов';
  if (!/[A-Z]/.test(password)) return 'Добавьте заглавную английскую букву';
  if (!/[^A-Za-z0-9\s]/.test(password)) return 'Добавьте символ, например ! или ?';
  return '';
}

// Создаёт HTML-блок капчи; правильные ответы остаются на сервере.
function captchaBlock() {
  const solved = !!(state.captcha && state.captcha.pass);
  return `<div class="captcha${solved ? ' is-ok' : ''}" id="captcha-widget">
    <label class="captcha-row">
      <input type="checkbox" id="human-check"${solved ? ' checked' : ''}>
      <span class="captcha-tick" aria-hidden="true"></span>
      <span class="captcha-label">Я не робот</span>
    </label>
    <div class="captcha-challenge" id="captcha-challenge" hidden>
      <div class="captcha-head"><p id="captcha-ask">Отметьте все подходящие</p><button class="link-btn" type="button" data-action="captcha-refresh">обновить</button></div>
      <div class="captcha-grid" id="captcha-grid"></div>
      <div class="captcha-foot"><span id="captcha-timer"></span><button class="btn ghost small" type="button" data-action="captcha-done">Готово</button></div>
    </div>
    <p class="err" data-err="captcha" role="alert"></p>
  </div>`;
}

function drawCaptcha() {
  const grid = $('#captcha-grid');
  const ask = $('#captcha-ask');
  if (!grid || !state.captcha || !state.captcha.cells) return;
  if (ask) ask.textContent = `Отметьте все ${SHAPE_MANY[state.captcha.ask] || 'нужные картинки'}`;
  grid.innerHTML = state.captcha.cells.map((shape, i) =>
    `<button type="button" class="captcha-cell" data-action="captcha-cell" data-pick="${i}" aria-pressed="false" aria-label="${SHAPE_LABEL[shape] || 'Фигура'}">${SHAPE_SVG[shape] || ''}</button>`).join('');
}

let captchaClock;
function startCaptchaClock() {
  clearInterval(captchaClock);
  const tick = () => {
    const c = state.captcha;
    const label = $('#captcha-timer');
    if (!c || c.pass || !label) { clearInterval(captchaClock); return; }
    const left = Math.ceil((c.exp - Date.now()) / 1000);
    label.textContent = left > 0 ? `новое через ${left} с` : 'обновление…';
    if (left <= 0) { clearInterval(captchaClock); loadCaptcha(true); }
  };
  tick();
  captchaClock = setInterval(tick, 250);
}

// Получает новое задание капчи от сервера и обновляет визуальные карточки.
async function loadCaptcha(force) {
  if (!force && state.captcha && state.captcha.pass) return;
  const keepOpen = !!(force && $('#human-check') && $('#human-check').checked && !(state.captcha && state.captcha.pass));
  const r = await request('GET', '/api/captcha');
  if (!r.ok) return;
  state.captcha = { id: r.id, cells: r.cells, ask: r.ask, exp: Date.now() + (Number(r.refreshIn) || 20) * 1000, pass: '' };
  const widget = $('#captcha-widget');
  if (widget) widget.classList.remove('is-ok');
  const box = $('#human-check');
  if (box) box.checked = keepOpen;
  const ch = $('#captcha-challenge');
  if (ch) ch.hidden = !keepOpen;
  drawCaptcha();
  startCaptchaClock();
}

// Рисует форму входа или регистрации. mode определяет, какую форму показывать.
function viewAuth(mode) {
  const a = state.auth;
  if (a && a.purpose === mode) return viewCodeStep(a);
  const isLogin = mode === 'login';
  return `<section class="panel auth-card">
    <h1 tabindex="-1">${isLogin ? 'Вход' : 'Регистрация'}</h1>
    <p class="muted">${isLogin ? 'Войдите, чтобы подавать заявки и создавать проекты.' : 'Один шаг: почта, пароль и код из письма.'}</p>
    <form data-form="${mode}" novalidate>
      ${isLogin ? '' : field('Имя', '<input type="text" name="name" autocomplete="name" maxlength="60" required>', 'name')}
      ${field('Почта', `<input type="email" name="email" autocomplete="email" placeholder="name@rambler.ru" value="${esc(state.draftEmail)}" required>`, 'email', 'Только английские буквы')}
      ${field('Пароль', `<input type="password" name="password" autocomplete="${isLogin ? 'current-password' : 'new-password'}" required>`, 'password', isLogin ? '' : 'Английские буквы, заглавная и символ')}
      ${captchaBlock()}
      <p class="err" data-err="_form" role="alert"></p>
      <button class="btn primary wide" type="submit">${isLogin ? 'Войти' : 'Получить код'}</button>
    </form>
    <p class="auth-switch">${isLogin ? 'Нет аккаунта? <a href="#/register">Зарегистрироваться</a>' : 'Уже есть аккаунт? <a href="#/login">Войти</a>'}</p>
  </section>`;
}

// Второй экран авторизации: пользователь вводит код, полученный по электронной почте.
function viewCodeStep(a) {
  const note = a.devCode
    ? `<p class="dev-code">Почтовый ящик ещё не подключён, поэтому письмо никуда не ушло. Код для этой проверки: <strong>${esc(a.devCode)}</strong></p>`
    : `<p class="muted">Мы отправили 6-значный код на <b>${esc(a.email)}</b>. Он действует 10 минут. Если письма нет, загляните в папку «Спам».</p>`;
  return `<section class="panel auth-card">
    <h1 tabindex="-1">Введите код</h1>
    ${note}
    <form data-form="code" novalidate>
      ${field('Код из письма', '<input class="code-input" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]*" maxlength="6" placeholder="••••••">', 'code')}
      <p class="err" data-err="_form" role="alert"></p>
      <button class="btn primary wide" type="submit">Подтвердить</button>
    </form>
    <p class="auth-switch"><button class="link-btn" type="button" id="resend-btn" data-action="resend">Отправить код ещё раз</button> · <button class="link-btn" type="button" data-action="auth-back">Изменить почту</button></p>
  </section>`;
}

let resendTimer;
function startResendTimer() {
  clearInterval(resendTimer);
  const tick = () => {
    const b = $('#resend-btn');
    if (!b || !state.auth) return clearInterval(resendTimer);
    const left = 60 - Math.floor((Date.now() - state.auth.sentAt) / 1000);
    b.disabled = left > 0;
    b.textContent = left > 0 ? `Отправить код ещё раз (${left})` : 'Отправить код ещё раз';
    if (left <= 0) clearInterval(resendTimer);
  };
  tick(); resendTimer = setInterval(tick, 1000);
}

function profileScore(u) {
  const checks = [[!!u.avatar, 'фото'], [u.bio.length >= 20, 'рассказ о себе'], [u.skills.length > 0, 'навыки'], [u.interests.length > 0, 'интересы'], [!!(u.telegram || u.link), 'контакты'], [!!u.university, 'учёбу или работу']];
  return { pct: Math.round(checks.filter(c => c[0]).length / checks.length * 100), missing: checks.filter(c => !c[0]).map(c => c[1]) };
}

// Показывает профиль текущего пользователя и форму редактирования.
function viewProfile() {
  const me = Api.me(), sc = profileScore(me);
  return `<div class="page-head"><h1 tabindex="-1">Мой профиль</h1><a class="btn ghost small" href="#/user/${me.id}">Как видят меня другие</a></div>
  <p class="muted">Почта для входа: <b>${esc(me.email)}</b> (другим не показывается)</p>
  <div class="profile-grid">
    <aside class="panel avatar-panel">
      ${avatar(me, 'xl')}
      <div class="actions center">
        <label class="btn ghost small file-btn">${me.avatar ? 'Заменить фото' : 'Загрузить фото'}<input id="avatar-file" class="visually-hidden" type="file" accept="image/png,image/jpeg,image/webp"></label>
        ${me.avatar ? '<button class="btn ghost small" type="button" data-action="remove-avatar">Убрать</button>' : ''}
      </div>
      <p class="hint">Фото обрежется до квадрата. JPG, PNG или WebP до 10 МБ.</p>
      <div class="completeness"><span class="lbl">Профиль заполнен на ${sc.pct}%</span><progress max="100" value="${sc.pct}" aria-label="Заполненность профиля"></progress>
        ${sc.missing.length ? `<p class="hint">Добавьте: ${sc.missing.join(', ')}. Так вас охотнее принимают в команды.</p>` : '<p class="hint ok-note">Отлично, профиль заполнен!</p>'}</div>
    </aside>
    <section class="panel">
      <form data-form="profile" novalidate>
        ${field('Имя для отображения', `<input type="text" name="name" value="${esc(me.name)}" maxlength="60" required>`, 'name')}
        ${field('О себе', `<textarea name="bio" rows="3" maxlength="300">${esc(me.bio)}</textarea>`, 'bio', 'Коротко: чем занимаетесь и что хотите попробовать')}
        ${field('Учёба или работа', `<input type="text" name="university" value="${esc(me.university)}" maxlength="80">`, 'university', 'Например: НИУ ВШЭ, 2 курс, дизайн')}
        ${field('Навыки', `<input type="text" name="skills" value="${esc(me.skills.join(', '))}">`, 'skills', 'Через запятую: HTML, Figma, Python')}
        ${field('Интересы', `<input type="text" name="interests" value="${esc(me.interests.join(', '))}">`, 'interests', 'Через запятую')}
        <div class="two-col tight">
          ${field('Telegram', `<input type="text" name="telegram" value="${esc(me.telegram)}" maxlength="33" placeholder="@username">`, 'telegram', 'Виден всем на вашей странице')}
          ${field('Ссылка (GitHub, портфолио)', `<input type="url" name="link" value="${esc(me.link)}" maxlength="200" placeholder="https://">`, 'link')}
        </div>
        <button class="btn primary" type="submit">Сохранить профиль</button>
      </form>
    </section>
  </div>
  <section class="panel narrow"><h2>Безопасность</h2>
    <form data-form="password" novalidate>
      ${field('Текущий пароль', '<input type="password" name="current" autocomplete="current-password">', 'current')}
      ${field('Новый пароль', '<input type="password" name="next" autocomplete="new-password">', 'next', 'Английские буквы, заглавная и символ. На других устройствах вы выйдете из аккаунта.')}
      <p class="err" data-err="_form" role="alert"></p>
      <button class="btn ghost" type="submit">Сменить пароль</button>
    </form>
  </section>
  <section class="panel narrow danger-zone"><h2>Удаление аккаунта</h2>
    <p class="muted">Профиль, ваши проекты, заявки и участие будут удалены без возможности восстановления.</p>
    <button class="btn ghost danger" type="button" data-action="delete-account">Удалить аккаунт…</button>
  </section>`;
}

// Показывает публичный профиль другого участника.
function viewUser(id) {
  const u = getUser(id); if (!u) return viewNotFound();
  const mine = !!Api.me() && Api.me().id === u.id;
  const authored = db.projects.filter(p => p.authorId === u.id);
  const joined = db.members.filter(m => m.userId === u.id).map(m => ({ p: getProject(m.projectId), r: getProject(m.projectId).roles.find(r => r.id === m.roleId) }));
  return `<a class="back" href="#/">← К каталогу</a>
  <section class="panel narrow user-page">
    <div class="user-head">${avatar(u, 'xl')}
      <div><h1 tabindex="-1">${esc(u.name)}</h1>${u.university ? `<p class="muted">${esc(u.university)}</p>` : ''}
      ${contactLinks(u) ? `<div class="contacts">${contactLinks(u)}</div>` : ''}</div>
      ${mine ? '<a class="btn ghost small" href="#/profile">Редактировать</a>' : ''}</div>
    <p class="prose">${u.bio ? esc(u.bio) : '<span class="muted">Пользователь пока ничего не рассказал о себе.</span>'}</p>
    ${u.skills.length ? `<h2>Навыки</h2>${chips(u.skills)}` : ''}
    ${u.interests.length ? `<h2>Интересы</h2>${chips(u.interests)}` : ''}
    <h2>Проекты автора</h2>
    ${authored.length ? `<ul class="plain">${authored.map(p => `<li><a href="#/project/${p.id}">${esc(p.title)}</a> ${badge(projectState(p))}</li>`).join('')}</ul>` : '<p class="muted">Своих проектов пока нет.</p>'}
    <h2>Участвует в проектах</h2>
    ${joined.length ? `<ul class="plain">${joined.map(x => `<li><a href="#/project/${x.p.id}">${esc(x.p.title)}</a> <span class="muted">— ${esc(x.r ? x.r.title : '')}</span></li>`).join('')}</ul>` : '<p class="muted">Пока не состоит в чужих проектах.</p>'}
  </section>`;
}

// Формирует список уведомлений пользователя.
function viewNotifications() {
  const list = db.notifications;
  return `<h1 tabindex="-1">Уведомления</h1>
  ${list.length ? `<ul class="notifs">${list.map(n => `<li class="notif${n.isRead ? '' : ' unread'}">${n.link ? `<a href="${esc(n.link)}">${esc(n.text)}</a>` : `<span>${esc(n.text)}</span>`}<time datetime="${esc(n.createdAt)}">${fmtDateTime(n.createdAt)}</time></li>`).join('')}</ul>`
    : '<div class="empty"><h2>Пока тихо</h2><p>Здесь появятся отклики на ваши проекты и решения по вашим заявкам.</p></div>'}`;
}

// Показывает проекты, которые пользователь добавил в избранное.
function viewFavorites() {
  const list = db.projects.filter(p => isFav(p.id));
  return `<h1 tabindex="-1">Избранное</h1>
  ${list.length ? `<div class="grid">${list.map(projectCard).join('')}</div>` : '<div class="empty"><h2>Пока ничего нет</h2><p>Нажмите на сердечко у проекта, чтобы вернуться к нему позже.</p><a class="btn primary" href="#/">В каталог</a></div>'}`;
}

// Показывает проекты, созданные текущим пользователем.
function viewMyProjects() {
  const me = Api.me();
  const mine = db.projects.filter(p => p.authorId === me.id);
  const joined = db.members.filter(m => m.userId === me.id).map(m => getProject(m.projectId));
  return `<div class="page-head"><h1 tabindex="-1">Мои проекты</h1><a class="btn primary" href="#/project/new">+ Новый проект</a></div>
  ${mine.length ? `<div class="stack">${mine.map(p => {
    const members = db.members.filter(m => m.projectId === p.id).length;
    return `<article class="card row">
      <div>
        <div class="card-top">${badge(projectState(p))}<span class="tag">${esc(p.category)}</span></div>
        <h3><a href="#/project/${p.id}">${esc(p.title)}</a></h3>
        <p class="muted small">Заявок на рассмотрении: <b>${pendingCount(p)}</b> · Участников: <b>${members}</b> · Свободных мест: <b>${projectFree(p)}</b></p>
      </div>
      <div class="actions">
        <a class="btn primary small" href="#/project/${p.id}/applications">Заявки</a>
        <a class="btn ghost small" href="#/project/${p.id}/edit">Редактировать</a>
        <button class="btn ghost small" type="button" data-action="toggle-recruiting" data-id="${p.id}">${p.recruiting ? 'Закрыть набор' : 'Открыть набор'}</button>
        <button class="btn ghost small danger" type="button" data-action="delete-project" data-id="${p.id}">Удалить</button>
      </div></article>`;
  }).join('')}</div>` : `<div class="empty"><h2>У вас пока нет проектов</h2><p>Опишите идею и вакансии — и вас смогут найти участники.</p><a class="btn primary" href="#/project/new">Создать проект</a></div>`}
  <h2>Проекты, где я участник</h2>
  ${joined.length ? `<ul class="plain">${joined.map(p => `<li><a href="#/project/${p.id}">${esc(p.title)}</a></li>`).join('')}</ul>` : '<p class="muted">Вы пока не состоите в чужих проектах.</p>'}`;
}

// Показывает заявки, которые текущий пользователь отправил другим авторам.
function viewMyApplications() {
  const me = Api.me();
  const mine = db.applications.filter(a => a.userId === me.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return `<h1 tabindex="-1">Мои заявки</h1>
  ${mine.length ? `<div class="stack">${mine.map(a => {
    const p = getProject(a.projectId), r = p.roles.find(x => x.id === a.roleId);
    return `<article class="card row">
      <div>
        <div class="card-top">${appBadge(a.status)}</div>
        <h3><a href="#/project/${p.id}">${esc(p.title)}</a></h3>
        <p class="muted small">Вакансия: ${esc(r ? r.title : '—')} · Отправлена ${fmtDate(a.createdAt)}</p>
        <p class="clamp">${esc(a.message)}</p>
      </div>
      <div class="actions">${a.status === 'pending' ? `<button class="btn ghost small" type="button" data-action="withdraw" data-id="${a.id}">Отозвать</button>` : ''}</div>
    </article>`;
  }).join('')}</div>` : `<div class="empty"><h2>Заявок пока нет</h2><p>Найдите проект в каталоге и откликнитесь на подходящую вакансию.</p><a class="btn primary" href="#/">Перейти в каталог</a></div>`}`;
}

function appsListHtml(projectId) {
  const p = getProject(projectId), all = Api.applicationsOf(projectId) || [];
  const list = all.filter(a => !state.appFilter || a.status === state.appFilter);
  if (!list.length) return `<div class="empty"><h2>Заявок нет</h2><p>${all.length ? 'С таким статусом заявок нет. Выберите другой фильтр.' : 'Пока никто не откликнулся на этот проект.'}</p></div>`;
  return `<div class="stack">${list.map(a => {
    const u = getUser(a.userId), r = p.roles.find(x => x.id === a.roleId);
    const canAccept = p.recruiting && r && roleFree(p, r) > 0;
    return `<article class="card">
      <div class="card-top">${appBadge(a.status)}<span class="muted small">${fmtDate(a.createdAt)}</span></div>
      <div class="profile-head">${avatar(u)}<div><h3>${userLink(u)}</h3><p class="muted small">Вакансия: ${esc(r ? r.title : '—')}</p></div></div>
      ${chips(u.skills)}
      <blockquote>${esc(a.message)}</blockquote>
      ${a.status === 'pending' ? `<div class="actions">
        <button class="btn primary small" type="button" data-action="accept" data-id="${a.id}"${canAccept ? '' : ' disabled'}>Принять</button>
        <button class="btn ghost small" type="button" data-action="reject" data-id="${a.id}">Отклонить</button>
        ${canAccept ? '' : `<span class="muted small">${p.recruiting ? 'В этой вакансии нет свободных мест.' : 'Набор закрыт — откройте его, чтобы принять заявку.'}</span>`}
      </div>` : ''}
    </article>`;
  }).join('')}</div>`;
}

function viewApplications(id) {
  const p = getProject(id); if (!p) return viewNotFound();
  if (!Api.applicationsOf(id)) return viewForbidden();
  return `<a class="back" href="#/my-projects">← Мои проекты</a>
  <div class="page-head"><div><h1 tabindex="-1">Заявки: ${esc(p.title)}</h1>
    <p class="muted">${badge(projectState(p))} Свободных мест: <b>${projectFree(p)}</b></p></div>
    <label class="field"><span class="lbl">Статус заявки</span>
      <select id="app-filter" data-project="${p.id}"><option value="">Все</option>${Object.keys(APP_STATUS).map(k => `<option value="${k}"${state.appFilter === k ? ' selected' : ''}>${APP_STATUS[k]}</option>`).join('')}</select></label>
  </div>
  <div id="apps-list">${appsListHtml(id)}</div>`;
}

const roleRow = (r = {}) => `<fieldset class="role-row" data-role-id="${esc(r.id || '')}">
  <legend class="role-legend">Вакансия</legend>
  ${field('Название роли', `<input type="text" data-f="title" value="${esc(r.title || '')}" maxlength="50">`, 'r-title')}
  ${field('Нужные навыки', `<input type="text" data-f="skills" value="${esc((r.skills || []).join(', '))}">`, 'r-skills', 'Через запятую: HTML, CSS')}
  ${field('Задачи', `<textarea data-f="desc" rows="2" maxlength="300">${esc(r.desc || '')}</textarea>`, 'r-desc')}
  ${field('Количество мест', `<input type="text" inputmode="numeric" data-f="seats" value="${esc(r.seats ?? 1)}">`, 'r-seats')}
  <button class="btn ghost small" type="button" data-action="remove-role">Удалить вакансию</button>
</fieldset>`;

// Формирует форму создания или редактирования проекта и его вакансий.
function viewProjectForm(id) {
  const p = id ? getProject(id) : null;
  if (id && !p) return viewNotFound();
  if (p && p.authorId !== Api.me().id) return viewForbidden();
  const v = p || { title: '', description: '', goal: '', category: '', roles: [{}] };
  return `<a class="back" href="${p ? '#/project/' + p.id : '#/my-projects'}">← Назад</a>
  <h1 tabindex="-1">${p ? 'Редактирование проекта' : 'Новый проект'}</h1>
  <section class="panel narrow">
    <form data-form="project" data-id="${p ? p.id : ''}" novalidate>
      ${field('Название', `<input type="text" name="title" value="${esc(v.title)}" maxlength="80">`, 'title')}
      ${field('Категория', `<select name="category"><option value="">Выберите…</option>${CATEGORIES.map(c => `<option${v.category === c ? ' selected' : ''}>${c}</option>`).join('')}</select>`, 'category')}
      ${field('Описание', `<textarea name="description" rows="4" maxlength="1000">${esc(v.description)}</textarea>`, 'description')}
      ${field('Цель или ожидаемый результат', `<textarea name="goal" rows="2" maxlength="300">${esc(v.goal)}</textarea>`, 'goal')}
      <h2>Вакансии</h2>
      <p class="hint">Нужна хотя бы одна вакансия. Число мест нельзя уменьшить ниже числа принятых участников.</p>
      <div id="roles-box">${v.roles.map(roleRow).join('')}</div>
      <p class="err" data-err="roles" role="alert"></p>
      <button class="btn ghost" type="button" data-action="add-role">+ Добавить вакансию</button>
      <p class="err" data-err="_form" role="alert"></p>
      <div class="actions end"><a class="btn ghost" href="${p ? '#/project/' + p.id : '#/my-projects'}">Отмена</a><button class="btn primary" type="submit">${p ? 'Сохранить' : 'Опубликовать проект'}</button></div>
    </form>
  </section>`;
}

const viewNotFound = () => `<div class="empty"><h1 tabindex="-1">Страница не найдена</h1><p>Такой записи нет или она была удалена.</p><a class="btn primary" href="#/">В каталог</a></div>`;
const viewForbidden = () => `<div class="empty"><h1 tabindex="-1">Нет доступа</h1><p>Эта страница доступна только автору проекта.</p><a class="btn primary" href="#/">В каталог</a></div>`;

/* ---------- маршрутизация ---------- */
const TITLES = { login: 'Вход', register: 'Регистрация', profile: 'Мой профиль', 'my-projects': 'Мои проекты', 'my-applications': 'Мои заявки', favorites: 'Избранное', notifications: 'Уведомления', new: 'Новый проект', edit: 'Редактирование', apps: 'Заявки' };

// Определяет адрес после # в URL и выбирает, какую страницу нужно показать.
function route() {
  const parts = (location.hash.replace(/^#/, '') || '/').split('?')[0].split('/').filter(Boolean);
  const me = Api.me();
  const [a, b, c] = parts;
  let key = 'catalog', html;
  const protectedRoute = ['profile', 'my-projects', 'my-applications', 'favorites', 'notifications'].includes(a) || (a === 'project' && (b === 'new' || c === 'edit' || c === 'applications'));
  if (protectedRoute && !me) { state.next = location.hash; go('#/login'); return; }

  if (!a) html = viewCatalog();
  else if (a === 'login' || a === 'register') { key = a; if (me) { go('#/'); return; } if (state.auth && state.auth.purpose !== a) state.auth = null; html = viewAuth(a); }
  else if (a === 'profile') { key = 'profile'; html = viewProfile(); }
  else if (a === 'user' && b) { key = 'user'; html = viewUser(b); }
  else if (a === 'my-projects') { key = 'my-projects'; html = viewMyProjects(); }
  else if (a === 'my-applications') { key = 'my-applications'; html = viewMyApplications(); }
  else if (a === 'favorites') { key = 'favorites'; html = viewFavorites(); }
  else if (a === 'notifications') { key = 'notifications'; html = viewNotifications(); }
  else if (a === 'project' && b === 'new') { key = 'new'; html = viewProjectForm(null); }
  else if (a === 'project' && b && c === 'edit') { key = 'edit'; html = viewProjectForm(b); }
  else if (a === 'project' && b && c === 'applications') { key = 'apps'; html = viewApplications(b); }
  else if (a === 'project' && b && !c) { key = 'project'; html = viewProject(b); }
  else html = viewNotFound();

  state.key = key;
  const pr = key === 'project' && getProject(b), us = key === 'user' && getUser(b);
  document.title = (pr ? pr.title : us ? us.name : TITLES[key] || '') + (key === 'catalog' ? 'Сборка — идеи начинаются вместе' : ' — Сборка');
  renderNav(key);
  $('#app').innerHTML = html;
  if (key === 'catalog') updateCatalog();
  $('#nav-links').classList.remove('open');
  $('#menu-btn').setAttribute('aria-expanded', 'false');
  window.scrollTo(0, 0);
  const h = $('#app h1'); if (h) h.focus({ preventScroll: true });
  if (state.auth && (key === 'login' || key === 'register')) { startResendTimer(); const ci = $('.code-input'); if (ci) ci.focus(); }
  else if (key === 'login' || key === 'register') loadCaptcha(false);
  if (key !== 'login' && key !== 'register') state.auth = null;
  if (key === 'notifications' && db.unread) Api.readAll().then(() => renderNav('notifications'));   // отметить прочитанным, но подсветку на странице оставить
}

/* ---------- формы ---------- */
// Обработчики отправки форм. Здесь собираются значения полей и вызываются методы Api.
const forms = {
  async login(f) {
    const emailMsg = emailProblem(f.elements.email.value);
    if (emailMsg) return showErrors(f, { email: emailMsg });
    if (!state.captcha || !state.captcha.pass) return showErrors(f, { captcha: 'Подтвердите, что вы не робот' });
    const r = await Api.login(f.elements.email.value, f.elements.password.value, state.captcha.pass);
    if (!r.ok) {
      if (r.errors && r.errors.captcha) { state.captcha = null; loadCaptcha(true); }
      return showErrors(f, r.errors || { _form: r.error });
    }
    state.captcha = null;
    state.auth = { purpose: 'login', email: r.email, sentAt: Date.now(), devCode: r.devCode || '' }; state.draftEmail = '';
    route();
  },
  async register(f) {
    const emailMsg = emailProblem(f.elements.email.value);
    const pwMsg = passwordProblem(f.elements.password.value);
    if (emailMsg || pwMsg) return showErrors(f, { email: emailMsg, password: pwMsg });
    if (!state.captcha || !state.captcha.pass) return showErrors(f, { captcha: 'Подтвердите, что вы не робот' });
    const r = await Api.register({ name: f.elements.name.value, email: f.elements.email.value, password: f.elements.password.value, captcha: state.captcha.pass });
    if (!r.ok) {
      if (r.errors && r.errors.captcha) { state.captcha = null; loadCaptcha(true); }
      return showErrors(f, r.errors || { _form: r.error });
    }
    state.captcha = null;
    state.auth = { purpose: 'register', email: r.email, sentAt: Date.now(), devCode: r.devCode || '' }; state.draftEmail = '';
    route();
  },
  async code(f) {
    const a = state.auth; if (!a) return route();
    const r = await Api.verify(a.purpose, a.email, f.elements.code.value);
    if (!r.ok) return showErrors(f, r.errors || { _form: r.error });
    state.auth = null;
    if (a.purpose === 'register') { toast('Почта подтверждена, аккаунт создан. Заполните профиль — так вас легче найти.'); state.next = null; go('#/profile'); }
    else { toast(`Здравствуйте, ${Api.me().name}!`); const next = state.next || '#/'; state.next = null; go(next); }
  },
  async profile(f) {
    const r = await Api.saveProfile({ name: f.elements.name.value, bio: f.elements.bio.value, university: f.elements.university.value, telegram: f.elements.telegram.value, link: f.elements.link.value, skills: f.elements.skills.value, interests: f.elements.interests.value });
    if (!r.ok) return showErrors(f, r.errors || { name: r.error });
    toast('Профиль сохранён'); go('#/user/' + r.id);
  },
  async password(f) {
    const pwMsg = passwordProblem(f.elements.next.value);
    if (pwMsg) return showErrors(f, { next: pwMsg });
    const r = await Api.changePassword(f.elements.current.value, f.elements.next.value);
    if (!r.ok) return showErrors(f, r.errors || { _form: r.error });
    f.reset(); showErrors(f); toast('Пароль изменён. На других устройствах вы вышли из аккаунта.');
  },
  async 'delete-account'(f) {
    const r = await Api.deleteAccount(f.elements.password.value);
    if (!r.ok) return showErrors(f, r.errors || { _form: r.error });
    closeDialog(); toast('Аккаунт удалён'); go('#/');
  },
  async project(f) {
    const get = n => f.querySelector(`[name="${n}"]`).value;
    const roles = [...f.querySelectorAll('.role-row')].map(row => ({
      id: row.dataset.roleId || '',
      title: row.querySelector('[data-f="title"]').value,
      skills: row.querySelector('[data-f="skills"]').value,
      desc: row.querySelector('[data-f="desc"]').value,
      seats: row.querySelector('[data-f="seats"]').value
    }));
    const r = await Api.saveProject(f.dataset.id || null, { title: get('title'), category: get('category'), description: get('description'), goal: get('goal'), roles });
    if (!r.ok) return showErrors(f, r.errors || { _form: r.error });
    toast(f.dataset.id ? 'Изменения сохранены' : 'Проект опубликован');
    go('#/project/' + r.id);
  },
  async apply(f) {
    const r = await Api.apply(f.dataset.project, f.elements.role.value, f.elements.message.value);
    if (!r.ok) return showErrors(f, r.errors || { _form: r.error });
    closeDialog(); toast('Заявка отправлена. Статус можно смотреть в разделе «Мои заявки».'); route();
  }
};

function openApply(projectId, roleId) {
  const p = getProject(projectId);
  const free = p.roles.filter(r => roleFree(p, r) > 0);
  openDialog(`<h2 id="dlg-title">Заявка в проект «${esc(p.title)}»</h2>
    <form data-form="apply" data-project="${p.id}" novalidate>
      ${field('Вакансия', `<select name="role">${free.map(r => `<option value="${r.id}"${r.id === roleId ? ' selected' : ''}>${esc(r.title)} (свободно ${roleFree(p, r)})</option>`).join('')}</select>`, 'role')}
      ${field('Сопроводительное сообщение', '<textarea name="message" rows="4" maxlength="500" placeholder="Чем можете помочь проекту?"></textarea>', 'message', 'Сообщение увидят только автор проекта и вы')}
      <p class="err" data-err="_form" role="alert"></p>
      <div class="actions end"><button class="btn ghost" type="button" data-action="close-dialog">Отмена</button><button class="btn primary" type="submit">Отправить заявку</button></div>
    </form>`);
  const ta = $('#dlg textarea'); if (ta) ta.focus();
}

function confirmDialog(title, text, action, id) {
  openDialog(`<h2 id="dlg-title">${esc(title)}</h2><p>${esc(text)}</p>
    <div class="actions end"><button class="btn ghost" type="button" data-action="close-dialog">Отмена</button><button class="btn primary" type="button" data-action="${action}" data-id="${esc(id || '')}">Подтвердить</button></div>`);
}

/* ---------- события ---------- */
// Показывает пользователю сообщение об успехе или ошибке ответа сервера.
function result(r, okMsg) {
  if (r.ok) { if (okMsg) toast(okMsg); route(); }
  else toast(r.error || 'Не удалось выполнить действие', 'error');
}

// Обработчики кнопок и других действий: избранное, выход, повторный код и т.д.
const actions = {
  skip() { $('#app').focus(); },
  async logout() { await Api.logout(); toast('Вы вышли из аккаунта'); go('#/'); },
  'need-login'() { state.next = location.hash; },
  'scroll-catalog'() { const t = $('#catalog-title'); if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
  'reset-filters'() { state.filters = { q: '', category: '', skill: '', status: '', sort: 'new', fav: '' }; state.shown = PAGE; route(); },
  'toggle-fav-filter'() { state.filters.fav = state.filters.fav ? '' : '1'; state.shown = PAGE; route(); },
  'show-more'() { state.shown += PAGE; updateCatalog(); },
  async resend() {
    const a = state.auth; if (!a) return;
    const r = await Api.resend(a.purpose, a.email);
    if (!r.ok) return toast(r.error || 'Не удалось отправить код', 'error');
    a.sentAt = Date.now();
    if (r.devCode) a.devCode = r.devCode;
    startResendTimer();
    route();
    toast(r.devCode ? 'Новый код на экране — почта ещё не подключена' : 'Новый код отправлен на почту');
  },
  'auth-back'() { if (state.auth) state.draftEmail = state.auth.email; state.auth = null; route(); },
  'captcha-refresh'() { loadCaptcha(true); },
  'captcha-cell'(el) {
    const on = el.classList.toggle('on');
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
  },
  async 'captcha-done'() {
    const c = state.captcha;
    if (!c || c.pass) return;
    const picks = [...document.querySelectorAll('.captcha-cell.on')].map((b) => Number(b.dataset.pick));
    const err = document.querySelector('#captcha-widget [data-err="captcha"]');
    if (picks.length < 2) { if (err) err.textContent = 'Отметьте все подходящие картинки, их больше одной.'; return; }
    const r = await request('POST', '/api/captcha', { id: c.id, picks });
    if (!r.ok) {
      const msg = (r.errors && r.errors.captcha) || r.error || 'Неверно';
      await loadCaptcha(true);
      const box = $('#human-check'); if (box) box.checked = true;
      const ch = $('#captcha-challenge'); if (ch) ch.hidden = false;
      const next = document.querySelector('#captcha-widget [data-err="captcha"]');
      if (next) next.textContent = msg;
      return;
    }
    c.pass = r.pass;
    clearInterval(captchaClock);
    const widget = $('#captcha-widget');
    if (widget) widget.classList.add('is-ok');
    const ch = $('#captcha-challenge'); if (ch) ch.hidden = true;
    if (err) err.textContent = '';
  },
  async fav(el) {
    if (!Api.me()) { state.next = location.hash; toast('Войдите, чтобы добавлять проекты в избранное', 'error'); return; }
    const r = await Api.favorite(el.dataset.id);
    if (!r.ok) return toast(r.error || 'Не удалось сохранить', 'error');
    if ($('#list')) updateCatalog(); else { const y = window.scrollY; route(); window.scrollTo(0, y); }
    renderNav(state.key);
  },
  async share() {
    try { await navigator.clipboard.writeText(location.href); toast('Ссылка на проект скопирована'); }
    catch { toast('Скопируйте адрес из строки браузера', 'error'); }
  },
  'delete-project'(el) { confirmDialog('Удалить проект?', 'Проект, его вакансии и все заявки будут удалены без возможности восстановления. Участники получат уведомление.', 'confirm-delete-project', el.dataset.id); },
  async 'confirm-delete-project'(el) {
    closeDialog(); const r = await Api.deleteProject(el.dataset.id);
    if (r.ok) { toast('Проект удалён'); go('#/my-projects'); } else toast(r.error || 'Не удалось удалить', 'error');
  },
  leave(el) { confirmDialog('Выйти из проекта?', 'Ваше место освободится, автор получит уведомление.', 'confirm-leave', el.dataset.project); },
  async 'confirm-leave'(el) { closeDialog(); result(await Api.leave(el.dataset.id), 'Вы вышли из проекта'); },
  kick(el) { confirmDialog('Исключить участника?', 'Место освободится, участник получит уведомление.', 'confirm-kick', el.dataset.project + ':' + el.dataset.user); },
  async 'confirm-kick'(el) { closeDialog(); const [pid, uid] = el.dataset.id.split(':'); result(await Api.kick(pid, uid), 'Участник исключён'); },
  async 'remove-avatar'() { result(await Api.removeAvatar(), 'Фото удалено'); },
  'delete-account'() {
    openDialog(`<h2 id="dlg-title">Удалить аккаунт?</h2><p>Это действие необратимо. Введите пароль, чтобы подтвердить.</p>
      <form data-form="delete-account" novalidate>
        ${field('Пароль', '<input type="password" name="password" autocomplete="current-password">', 'password')}
        <p class="err" data-err="_form" role="alert"></p>
        <div class="actions end"><button class="btn ghost" type="button" data-action="close-dialog">Отмена</button><button class="btn primary" type="submit">Удалить навсегда</button></div>
      </form>`);
    const i = $('#dlg input'); if (i) i.focus();
  },
  'close-dialog'() { closeDialog(); },
  apply(el) { openApply(el.dataset.project, el.dataset.role); },
  withdraw(el) { confirmDialog('Отозвать заявку?', 'Заявка получит статус «Отозвана». После этого вы сможете подать новую, если набор открыт.', 'confirm-withdraw', el.dataset.id); },
  async 'confirm-withdraw'(el) { closeDialog(); result(await Api.withdraw(el.dataset.id), 'Заявка отозвана'); },
  async accept(el) { result(await Api.accept(el.dataset.id), 'Заявка принята: участник добавлен в состав'); },
  async reject(el) { result(await Api.reject(el.dataset.id), 'Заявка отклонена'); },
  async 'toggle-recruiting'(el) {
    const p = getProject(el.dataset.id), closing = p && p.recruiting;
    result(await Api.toggleRecruiting(el.dataset.id), closing ? 'Набор закрыт. Участники и заявки сохранены.' : 'Набор открыт');
  },
  'add-role'() { $('#roles-box').insertAdjacentHTML('beforeend', roleRow({})); const rows = document.querySelectorAll('.role-row'); renumber(); rows[rows.length - 1].querySelector('input').focus(); },
  'remove-role'(el) { el.closest('.role-row').remove(); renumber(); },
};

/* аватарка: обрезаем до квадрата 256×256 прямо в браузере и отправляем небольшой JPEG */
// Подготавливает выбранное изображение аватара и отправляет его на сервер.
async function uploadAvatarFile(file) {
  if (!file) return;
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return toast('Выберите изображение JPG, PNG или WebP', 'error');
  if (file.size > 10 * 1024 * 1024) return toast('Файл слишком большой (до 10 МБ)', 'error');
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { return toast('Не удалось прочитать изображение', 'error'); }
  const side = Math.min(bmp.width, bmp.height), c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 256, 256);
  g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
  result(await Api.uploadAvatar(c.toDataURL('image/jpeg', 0.86)), 'Фото обновлено');
}

function renumber() { document.querySelectorAll('.role-row .role-legend').forEach((l, i) => { l.textContent = `Вакансия ${i + 1}`; }); }

// Точка запуска фронтенда: загружаем данные, рисуем страницу и подключаем события.
async function bootstrap() {
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action]'); if (!el) return;
    const fn = actions[el.dataset.action]; if (!fn) return;
    if (el.dataset.action === 'skip' || el.dataset.action === 'scroll-catalog') e.preventDefault();
    if (el.disabled) return;
    fn(el);
  });

  document.addEventListener('submit', async e => {
    const f = e.target.closest('form[data-form]'); if (!f) return;
    e.preventDefault();
    const btn = f.querySelector('[type="submit"]');
    if (btn && btn.disabled) return;          // защита от двойной отправки
    if (btn) btn.disabled = true;
    try { await forms[f.dataset.form](f); } finally { if (btn) btn.disabled = false; }
  });

  document.addEventListener('input', e => {
    if (e.target.name === 'email' && e.target.closest('form[data-form="login"], form[data-form="register"]')) {
      const box = e.target.closest('label') && e.target.closest('label').querySelector('[data-err="email"]');
      if (box) box.textContent = emailProblem(e.target.value);
      return;
    }
    if (e.target.name === 'password' && e.target.closest('form[data-form="register"]')) {
      const box = e.target.closest('label') && e.target.closest('label').querySelector('[data-err="password"]');
      if (box) box.textContent = passwordProblem(e.target.value);
      return;
    }
    if (e.target.name === 'next' && e.target.closest('form[data-form="password"]')) {
      const box = e.target.closest('label') && e.target.closest('label').querySelector('[data-err="next"]');
      if (box) box.textContent = passwordProblem(e.target.value);
      return;
    }
    if (!e.target.closest('#filters')) return;
    state.filters[e.target.name] = e.target.value; state.shown = PAGE; updateCatalog();
  });
  document.addEventListener('change', e => {
    if (e.target.id === 'human-check') {
      const ch = $('#captcha-challenge');
      if (!ch) return;
      if (e.target.checked) ch.hidden = !!(state.captcha && state.captcha.pass);
      else {
        ch.hidden = true;
        if (state.captcha) state.captcha.pass = '';
        const widget = $('#captcha-widget');
        if (widget) widget.classList.remove('is-ok');
      }
      return;
    }
    if (e.target.id === 'avatar-file') { uploadAvatarFile(e.target.files[0]).finally(() => { e.target.value = ''; }); return; }
    if (e.target.id === 'app-filter') { state.appFilter = e.target.value; $('#apps-list').innerHTML = appsListHtml(e.target.dataset.project); }
  });

  $('#dlg').addEventListener('click', e => { if (e.target === $('#dlg')) closeDialog(); });
  $('#menu-btn').addEventListener('click', () => {
    const nav = $('#nav-links'), open = nav.classList.toggle('open');
    $('#menu-btn').setAttribute('aria-expanded', String(open));
  });
  window.addEventListener('hashchange', async () => {
    state.appFilter = '';
    if (Date.now() - lastRefresh > 5000) await refresh();   // данные других людей могли измениться
    route();
  });
  // раз в минуту тихо обновляем счётчик уведомлений (и выходим из аккаунта, если сессия истекла)
  setInterval(async () => {
    if (document.visibilityState !== 'visible' || !Api.me()) return;
    const r = await refresh(); if (r.ok) renderNav(state.key);
  }, 60000);

  $('#app').innerHTML = '<p class="muted loading">Загрузка…</p>';
  const r = await refresh();
  if (!r.ok) {
    $('#app').innerHTML = `<div class="empty"><h1 tabindex="-1">Сервер недоступен</h1>
      <p>Сайт хранит данные в базе на сервере. Откройте папку проекта в терминале и выполните <code>node server.js</code>,
      затем зайдите на <b>http://localhost:3000</b> (не открывайте index.html двойным щелчком).</p>
      <button class="btn primary" type="button" onclick="location.reload()">Повторить</button></div>`;
    return;
  }
  route();
}

if (typeof document !== 'undefined' && document.getElementById('app')) bootstrap();
