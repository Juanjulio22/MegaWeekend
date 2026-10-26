(function () {
  const initialData = { teams: [], matches: [] };

  // Textos de la ventana de acceso. El organizador solo puede ingresar; los árbitros pueden ingresar o crear cuenta.
  const AUTH_COPY = {
    referee: {
      eyebrow: 'ACCESO EXCLUSIVO · ÁRBITROS', title: 'Mesa de árbitros', canRegister: true,
      login: 'Ingresa con tu cuenta de árbitro para registrar los puntos de cada partido.',
      register: 'Crea tu cuenta con el código de invitación que te entregó la organización del torneo.',
      identifierLabel: 'Correo electrónico', identifierType: 'email', identifierAutocomplete: 'email'
    },
    admin: {
      eyebrow: 'ACCESO EXCLUSIVO · ORGANIZACIÓN', title: 'Organizador', canRegister: false,
      login: 'Ingresa con las credenciales del organizador para gestionar torneos y programación.',
      identifierLabel: 'Usuario', identifierType: 'text', identifierAutocomplete: 'username'
    }
  };

  let data = JSON.parse(JSON.stringify(initialData));
  let activeView = 'public';
  let activeFilter = 'all';
  let activeCategory = 'all';
  let selectedMatchId = '';
  let apiMode = false;
  let authRole = null;
  let authName = '';
  let authMode = 'login';
  let authBusy = false;
  let requestedView = null;
  let toastTimer;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  async function errorMessage(response, fallback) {
    try { return (await response.json()).error || fallback; } catch (_) { return fallback; }
  }

  async function refreshData() {
    try { data = await fetch('/api/data', { cache: 'no-store' }).then(response => response.json()); } catch (_) { /* Keep the current view if the server is unreachable. */ }
    renderAll();
  }

  // La sesión venció o no tiene permiso: se vuelve a la vista pública y se pide ingresar de nuevo.
  function sessionExpired(role) {
    authRole = null;
    authName = '';
    refreshData();
    setView('public');
    openAuth(role, { notice: 'Tu sesión terminó. Ingresa de nuevo para continuar.' });
  }

  async function saveData(message) {
    if (!apiMode || authRole !== 'admin') { showToast('Inicia sesión como organizador para guardar cambios.'); refreshData(); return; }
    try {
      const response = await fetch('/api/data', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(data) });
      if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo guardar la programación.'));
      data = await response.json();
      renderAll();
      if (message) showToast(message);
    } catch (error) {
      await refreshData();
      showToast(error.message || 'No hay conexión con el servidor.');
    }
  }

  function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function teamName(id) { return data.teams.find(team => team.id === id)?.name || 'Equipo'; }
  function categoryLabel(category) { return category === 'femenino' ? 'Femenino' : 'Masculino'; }
  function initials(name) {
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return 'MW';
    return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toLocaleUpperCase('es');
  }
  function setWins(match) {
    const completedSets = match.status === 'final' ? (match.sets || []) : (match.sets || []).slice(0, -1);
    return completedSets.reduce((wins, set) => [wins[0] + (set[0] > set[1] ? 1 : 0), wins[1] + (set[1] > set[0] ? 1 : 0)], [0, 0]);
  }
  function matchOrder(a, b) {
    const order = { live: 0, scheduled: 1, final: 2 };
    return (order[a.status] ?? 3) - (order[b.status] ?? 3) || a.time.localeCompare(b.time);
  }
  function statusText(status) { return status === 'live' ? 'EN VIVO' : status === 'final' ? 'FINALIZADO' : 'PRÓXIMO'; }
  function renderSetChips(match) {
    const sets = match.sets || [];
    if (!sets.length) return '';
    return `<div class="set-score-row">${sets.map((set, index) => `<span class="set-chip ${match.status === 'live' && index === sets.length - 1 ? 'current' : ''}">${index + 1}º ${set[0]}–${set[1]}</span>`).join('')}</div>`;
  }

  function renderMatchCard(match) {
    const a = teamName(match.teamA), b = teamName(match.teamB);
    const wins = setWins(match);
    const finalWinner = match.status === 'final' ? (wins[0] > wins[1] ? 0 : 1) : -1;
    const current = (match.sets || []).at(-1);
    const liveScore = match.status === 'live' && current;
    const setLabels = match.status === 'live' ? `<span class="match-status live">${statusText(match.status)}</span><span>SET ${match.sets.length}</span>` : `<span class="match-status ${match.status === 'final' ? 'final' : ''}">${statusText(match.status)}</span>`;
    return `<article class="match-card ${escapeHTML(match.status)}">
      <div class="match-meta"><div class="match-meta-left"><span class="category-tag ${match.category === 'femenino' ? 'female' : 'male'}">${categoryLabel(match.category)}</span>${setLabels}</div><span>${escapeHTML(match.time)}</span></div>
      ${liveScore ? `<div class="card-current-score"><span>${current[0]}</span><span>${current[1]}</span><small>SET ${match.sets.length}</small></div>` : match.status === 'scheduled' ? `<div class="card-upcoming">VS</div>` : ''}
      <div class="match-teams">
        <div class="team-line"><span class="team-crest">${escapeHTML(initials(a))}</span><span class="team-name ${finalWinner === 0 ? 'winner' : ''}">${escapeHTML(a)}</span></div><span class="team-set-count ${finalWinner === 0 ? 'winner' : ''}">${wins[0]}</span>
        <div class="team-line"><span class="team-crest alt">${escapeHTML(initials(b))}</span><span class="team-name ${finalWinner === 1 ? 'winner' : ''}">${escapeHTML(b)}</span></div><span class="team-set-count ${finalWinner === 1 ? 'winner' : ''}">${wins[1]}</span>
        ${renderSetChips(match)}
      </div>
      ${!match.sets.length ? '<div class="card-score-spacer"></div>' : ''}
      <div class="match-bottom"><span class="court-name">⌖ &nbsp;${escapeHTML(match.court)}</span><span>${match.status === 'final' ? 'RESULTADO' : match.status === 'live' ? 'PUNTO A PUNTO' : 'PROGRAMADO'}</span></div>
    </article>`;
  }

  function renderPublic() {
    const matches = [...data.matches].sort(matchOrder);
    const filtered = matches.filter(match => (activeFilter === 'all' || match.status === activeFilter)
      && (activeCategory === 'all' || match.category === activeCategory));
    $('#match-grid').innerHTML = filtered.map(renderMatchCard).join('');
    $('#match-count').textContent = String(filtered.length).padStart(2, '0');
    $('#empty-state').hidden = filtered.length > 0;
    const courts = new Map();
    for (const match of data.matches.filter(item => activeCategory === 'all' || item.category === activeCategory)) {
      if (!match.court.trim()) continue;
      const item = courts.get(match.court) || { live: 0, total: 0 };
      item.total++;
      if (match.status === 'live') item.live++;
      courts.set(match.court, item);
    }
    $('#court-list').innerHTML = [...courts].sort((a, b) => a[0].localeCompare(b[0], 'es')).map(([court, item]) => `<div class="court-row"><div><strong>${escapeHTML(court)}</strong><span>${item.live ? `${item.live} partido${item.live > 1 ? 's' : ''} en vivo` : `${item.total} partido${item.total > 1 ? 's' : ''} programado${item.total > 1 ? 's' : ''}`}</span></div><span class="court-count">${item.live || item.total}</span></div>`).join('') || '<p class="sidebar-intro">Aún no hay canchas registradas.</p>';
  }

  function renderReferee() {
    const matches = [...data.matches].sort(matchOrder);
    if (!matches.some(match => match.id === selectedMatchId)) selectedMatchId = matches.find(match => match.status === 'live')?.id || matches[0]?.id || '';
    const select = $('#ref-match-select');
    select.innerHTML = matches.map(match => `<option value="${escapeHTML(match.id)}" ${match.id === selectedMatchId ? 'selected' : ''}>${categoryLabel(match.category)} · ${escapeHTML(teamName(match.teamA))} vs ${escapeHTML(teamName(match.teamB))} · ${escapeHTML(match.court)}</option>`).join('');
    const match = matches.find(item => item.id === selectedMatchId);
    if (!match) {
      $('#ref-scoreboard').innerHTML = '<div class="empty-state"><h3>Sin partidos todavía</h3><p>La organización puede agregar encuentros desde su panel.</p></div>';
      return;
    }
    const a = teamName(match.teamA), b = teamName(match.teamB);
    const current = match.sets.at(-1) || [0, 0];
    const wins = setWins(match);
    const canScore = match.status === 'live' && authRole === 'referee';
    const canCorrect = ['live', 'final'].includes(match.status) && authRole === 'referee';
    const canUndo = canCorrect && match.undoAvailable;
    const winner = match.status === 'final' ? (wins[0] > wins[1] ? 0 : 1) : -1;
    $('#ref-scoreboard').innerHTML = `<div class="ref-score-wrap">
      <div class="ref-match-info"><span class="ref-live-label">${statusText(match.status)}</span><span>${escapeHTML(match.court)} &nbsp;·&nbsp; ${escapeHTML(match.time)}</span></div>
      <div class="ref-score-row">
        <div class="ref-side"><div class="ref-team-initial">${escapeHTML(initials(a))}</div><div class="ref-team-name">${escapeHTML(a)}</div><div class="ref-points">${current[0]}</div></div>
        <div class="ref-versus">VS</div>
        <div class="ref-side"><div class="ref-team-initial">${escapeHTML(initials(b))}</div><div class="ref-team-name">${escapeHTML(b)}</div><div class="ref-points">${current[1]}</div></div>
      </div>
      <div class="ref-sets-line"><span>SETS</span><b>${wins[0]}</b><span>—</span><b>${wins[1]}</b><span>·</span><span>${match.status === 'final' ? `GANADOR: ${escapeHTML(teamName(winner === 0 ? match.teamA : match.teamB))}` : `SET ${match.sets.length || 1}`}</span></div>
    </div>
      <div class="score-actions">
        <button class="score-action score-add" data-score="0" data-score-action="add" ${canScore ? '' : 'disabled'}><strong>Sumar a ${escapeHTML(a)}</strong><span>+</span></button>
        <button class="score-action score-subtract" data-score="0" data-score-action="subtract" ${canCorrect && current[0] > 0 ? '' : 'disabled'}><strong>Quitar a ${escapeHTML(a)}</strong><span>−</span></button>
        <button class="score-action score-add" data-score="1" data-score-action="add" ${canScore ? '' : 'disabled'}><strong>Sumar a ${escapeHTML(b)}</strong><span>+</span></button>
        <button class="score-action score-subtract" data-score="1" data-score-action="subtract" ${canCorrect && current[1] > 0 ? '' : 'disabled'}><strong>Quitar a ${escapeHTML(b)}</strong><span>−</span></button>
      </div>
      <button class="score-undo" data-score-action="undo" ${canUndo ? '' : 'disabled'}>↶ Deshacer el último cambio</button>
    ${!canScore ? `<p class="form-hint">${authRole !== 'referee' ? 'Solo una sesión de árbitro puede registrar puntos.' : match.status === 'final' ? 'Este partido ya finalizó. El organizador puede cambiar su estado desde el panel.' : 'Este partido aún no empieza. El organizador puede cambiar su estado desde el panel.'}</p>` : ''}`;
  }

  function renderAdmin() {
    $('#admin-match-count').textContent = String(data.matches.length);
    $('#admin-team-count').textContent = String(data.teams.length);
    updateMatchTeamOptions();
    $('#admin-match-list').innerHTML = [...data.matches].sort((a, b) => a.time.localeCompare(b.time)).map(match => `<div class="admin-match-row" data-admin-match="${escapeHTML(match.id)}">
      <div class="admin-match-teams"><strong>${escapeHTML(teamName(match.teamA))} <span class="vs">vs</span> ${escapeHTML(teamName(match.teamB))}</strong><span><b class="category-tag ${match.category === 'femenino' ? 'female' : 'male'}">${categoryLabel(match.category)}</b> · ${statusText(match.status)}${match.sets.length ? ` · ${setWins(match).join('–')} sets` : ''}</span></div>
      <label class="compact-field">CANCHA<input data-field="court" maxlength="45" value="${escapeHTML(match.court)}" /></label>
      <label class="compact-field">HORA<input data-field="time" type="time" value="${escapeHTML(match.time)}" /></label>
      <label class="compact-field">ESTADO<select data-field="status"><option value="scheduled" ${match.status === 'scheduled' ? 'selected' : ''}>Próximo</option><option value="live" ${match.status === 'live' ? 'selected' : ''}>En vivo</option><option value="final" ${match.status === 'final' ? 'selected' : ''}>Final</option></select></label>
      <button class="icon-button" data-delete-match="${escapeHTML(match.id)}" title="Eliminar partido" aria-label="Eliminar partido">×</button>
    </div>`).join('') || '<p class="sidebar-intro">Agrega el primer partido de la jornada.</p>';
    const teamRow = team => `<div class="admin-team-row"><span class="team-color-dot">${escapeHTML(initials(team.name))}</span><input class="team-edit-input" data-team-input="${escapeHTML(team.id)}" value="${escapeHTML(team.name)}" maxlength="40" aria-label="Nombre de ${escapeHTML(team.name)}" /><select class="team-category-input" data-team-category="${escapeHTML(team.id)}" aria-label="Categoría de ${escapeHTML(team.name)}"><option value="masculino" ${team.category === 'masculino' ? 'selected' : ''}>Masculino</option><option value="femenino" ${team.category === 'femenino' ? 'selected' : ''}>Femenino</option></select><button class="save-team-button" data-save-team="${escapeHTML(team.id)}">Guardar</button></div>`;
    $('#admin-team-list').innerHTML = ['masculino', 'femenino'].map(category => {
      const teams = data.teams.filter(team => team.category === category);
      return `<section class="team-category-group"><h3>${categoryLabel(category)} <span>${teams.length} equipo${teams.length === 1 ? '' : 's'}</span></h3>${teams.map(teamRow).join('') || '<p class="sidebar-intro">Aún no hay equipos en esta rama.</p>'}</section>`;
    }).join('');
  }

  function updateMatchTeamOptions() {
    const form = $('#add-match-form');
    if (!form) return;
    const category = form.elements.category.value || 'masculino';
    const options = data.teams.filter(team => team.category === category);
    ['teamA', 'teamB'].forEach(name => {
      const select = form.elements[name];
      const previous = select.value;
      select.innerHTML = options.map(team => `<option value="${escapeHTML(team.id)}">${escapeHTML(team.name)}</option>`).join('');
      select.disabled = options.length === 0;
      if (options.some(team => team.id === previous)) select.value = previous;
    });
  }

  function renderAll() { renderPublic(); renderReferee(); renderAdmin(); updateSession(); }
  function showToast(message) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
  }
  // Los marcadores son públicos. Árbitros y organizador exigen una sesión del rol correspondiente.
  function setView(view) {
    if ((view === 'referee' || view === 'admin') && authRole !== view) { openAuth(view); return; }
    activeView = view;
    $$('.app-view').forEach(section => { section.hidden = section.id !== `view-${view}`; });
    $$('.nav-link').forEach(button => button.classList.toggle('active', button.dataset.view === view));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function setAuthMode(mode) {
    const role = $('#auth-role-input').value;
    const copy = AUTH_COPY[role];
    authMode = copy.canRegister ? mode : 'login';
    $('#auth-form').dataset.mode = authMode;
    $$('[data-auth-mode]').forEach(button => {
      const selected = button.dataset.authMode === authMode;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-selected', String(selected));
    });
    $$('[data-auth-only]').forEach(field => {
      const show = field.dataset.authOnly === authMode;
      field.hidden = !show;
      $$('input', field).forEach(input => { input.disabled = !show; input.required = show; });
    });
    $('#auth-description').textContent = copy[authMode];
    $('#auth-password').autocomplete = authMode === 'register' ? 'new-password' : 'current-password';
    $('#auth-submit-label').textContent = authMode === 'register' ? 'Crear cuenta' : 'Ingresar';
    $('#auth-error').hidden = true;
  }
  function openAuth(role, options = {}) {
    const copy = AUTH_COPY[role];
    if (!copy) return;
    requestedView = role;
    const form = $('#auth-form');
    form.reset();
    form.dataset.role = role;
    $('#auth-role-input').value = role;
    $('#auth-eyebrow').textContent = copy.eyebrow;
    $('#auth-title').textContent = copy.title;
    $('#auth-tabs').hidden = !copy.canRegister;
    $('#auth-identifier-label').textContent = copy.identifierLabel;
    $('#auth-identifier').type = copy.identifierType;
    $('#auth-identifier').autocomplete = copy.identifierAutocomplete;
    setAuthMode('login');
    const notice = $('#auth-notice');
    notice.textContent = apiMode ? (options.notice || '') : 'Este panel necesita el servidor de MegaWeekend. Ejecuta «node server.js» y abre http://localhost:3000.';
    notice.hidden = !notice.textContent;
    $('#auth-form .auth-submit').disabled = !apiMode;
    $('#auth-modal').hidden = false;
    $('#auth-identifier').focus();
  }
  function closeAuth() { $('#auth-modal').hidden = true; }
  function updateSession() {
    const button = $('#logout-button');
    button.hidden = !authRole;
    button.textContent = authRole === 'admin' ? 'Salir · Organizador' : 'Salir · Árbitro';
    $('#session-label').textContent = authRole === 'admin' ? 'SESIÓN · ORGANIZADOR' : authRole === 'referee' ? `SESIÓN · ${authName || 'ÁRBITRO'}`.toLocaleUpperCase('es') : 'MARCADORES PÚBLICOS · SIN CUENTA';
    $('#referee-badge').textContent = authRole === 'referee' && authName ? `ÁRBITRO · ${authName}`.toLocaleUpperCase('es') : 'PANEL DE ÁRBITROS';
    $$('[data-private]').forEach(link => link.classList.toggle('unlocked', link.dataset.private === authRole));
  }
  async function updateScore(side, action = 'add') {
    if (!apiMode || authRole !== 'referee') return;
    try {
      const response = await fetch('/api/score', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ matchId: selectedMatchId, side, action }) });
      if (response.status === 401 || response.status === 403) { sessionExpired('referee'); return; }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo actualizar el marcador.'));
      data = await response.json();
      renderAll();
      showToast(action === 'undo' ? 'Se deshizo el último cambio.' : action === 'subtract' ? 'Punto quitado.' : 'Punto agregado.');
    } catch (error) {
      showToast(error.message || 'No hay conexión con el servidor.');
    }
  }
  async function submitAuth(form) {
    if (!apiMode || authBusy) return;
    const values = new FormData(form);
    const register = authMode === 'register';
    const payload = { role: values.get('role'), identifier: String(values.get('identifier') || '').trim(), password: String(values.get('password') || '') };
    if (register) { payload.name = String(values.get('name') || '').trim(); payload.inviteCode = String(values.get('inviteCode') || '').trim(); }
    const submit = $('.auth-submit', form);
    authBusy = true;
    submit.disabled = true;
    $('#auth-error').hidden = true;
    try {
      const response = await fetch(register ? '/api/register' : '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(payload) });
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo completar el acceso. Inténtalo de nuevo.'));
      const result = await response.json();
      authRole = result.role;
      authName = result.name || '';
      form.reset();
      closeAuth();
      renderAll();
      setView(requestedView || 'public');
      showToast(register ? 'Cuenta de árbitro creada. ¡Bienvenido!' : authRole === 'admin' ? 'Sesión de organizador iniciada.' : 'Sesión de árbitro iniciada.');
    } catch (error) {
      $('#auth-error').textContent = error instanceof TypeError ? 'No hay conexión con el servidor.' : error.message;
      $('#auth-error').hidden = false;
    } finally {
      authBusy = false;
      submit.disabled = !apiMode;
    }
  }

  document.addEventListener('click', event => {
    if (event.target.closest('#auth-close') || event.target.id === 'auth-modal') { closeAuth(); return; }
    const authModeButton = event.target.closest('[data-auth-mode]');
    if (authModeButton) { setAuthMode(authModeButton.dataset.authMode); return; }
    if (event.target.closest('#logout-button')) {
      fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).finally(() => {
        authRole = null;
        authName = '';
        closeAuth();
        setView('public');
        renderAll();
        showToast('Sesión cerrada.');
      });
      return;
    }
    const viewButton = event.target.closest('[data-view]');
    if (viewButton) { event.preventDefault(); setView(viewButton.dataset.view); return; }
    const filterButton = event.target.closest('[data-filter]');
    if (filterButton) {
      activeFilter = filterButton.dataset.filter;
      $$('.filter-pill').forEach(button => button.classList.toggle('selected', button === filterButton));
      renderPublic();
      return;
    }
    const categoryFilter = event.target.closest('[data-category-filter]');
    if (categoryFilter) {
      activeCategory = categoryFilter.dataset.categoryFilter;
      $$('[data-category-filter]').forEach(button => button.classList.toggle('selected', button === categoryFilter));
      renderPublic();
      return;
    }
    const scoreButton = event.target.closest('[data-score-action]');
    if (scoreButton) {
      const side = scoreButton.dataset.score === undefined ? null : Number(scoreButton.dataset.score);
      updateScore(side, scoreButton.dataset.scoreAction);
      return;
    }
    const adminTab = event.target.closest('[data-admin-tab]');
    if (adminTab) {
      $$('.admin-tab').forEach(button => button.classList.toggle('selected', button === adminTab));
      $('#admin-schedule').hidden = adminTab.dataset.adminTab !== 'schedule';
      $('#admin-teams').hidden = adminTab.dataset.adminTab !== 'teams';
      return;
    }
    const saveTeam = event.target.closest('[data-save-team]');
    if (saveTeam) {
      const team = data.teams.find(item => item.id === saveTeam.dataset.saveTeam);
      const input = $(`[data-team-input="${CSS.escape(saveTeam.dataset.saveTeam)}"]`);
      const category = $(`[data-team-category="${CSS.escape(saveTeam.dataset.saveTeam)}"]`);
      if (team && input && input.value.trim() && category) {
        team.name = input.value.trim();
        team.category = category.value;
        saveData('Equipo actualizado.');
      }
      return;
    }
    const deleteMatch = event.target.closest('[data-delete-match]');
    if (deleteMatch) {
      data.matches = data.matches.filter(match => match.id !== deleteMatch.dataset.deleteMatch);
      saveData('Partido eliminado de la jornada.');
    }
  });

  document.addEventListener('change', event => {
    if (event.target.id === 'ref-match-select') { selectedMatchId = event.target.value; renderReferee(); return; }
    if (event.target.name === 'category' && event.target.closest('#add-match-form')) { updateMatchTeamOptions(); return; }
    const field = event.target.closest('[data-admin-match][data-field], [data-admin-match] [data-field]');
    if (!field) return;
    const row = field.closest('[data-admin-match]');
    const match = data.matches.find(item => item.id === row.dataset.adminMatch);
    if (!match) return;
    match[field.dataset.field] = field.value;
    saveData('Programación actualizada.');
  });

  document.addEventListener('submit', event => {
    if (event.target.id === 'auth-form') { event.preventDefault(); submitAuth(event.target); return; }
    if (event.target.id === 'add-match-form') {
      event.preventDefault();
      const form = new FormData(event.target);
      if (form.get('teamA') === form.get('teamB')) { showToast('Elige dos equipos diferentes.'); return; }
      data.matches.push({ id: `m-${Date.now()}`, teamA: form.get('teamA'), teamB: form.get('teamB'), category: form.get('category'), court: String(form.get('court')).trim(), time: form.get('time'), status: 'scheduled', sets: [] });
      event.target.reset();
      event.target.elements.time.value = '14:00';
      saveData('Partido agregado a la jornada.');
    }
    if (event.target.id === 'add-team-form') {
      event.preventDefault();
      const form = new FormData(event.target);
      const input = event.target.elements.name;
      const name = input.value.trim();
      if (!name) return;
      data.teams.push({ id: `team-${Date.now()}`, name, category: form.get('category') });
      event.target.reset();
      saveData('Equipo agregado al torneo.');
    }
  });

  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('#auth-modal').hidden) closeAuth(); });

  async function start() {
    try {
      const response = await fetch('/api/data', { cache: 'no-store' });
      if (!response.ok) throw new Error('API no disponible');
      data = await response.json();
      apiMode = true;
      const session = await fetch('/api/me', { credentials: 'same-origin' });
      if (session.ok) { const me = await session.json(); authRole = me.role; authName = me.name || ''; }
      if ('EventSource' in window) {
        const events = new EventSource('/api/events');
        events.onmessage = event => {
          try {
            const update = JSON.parse(event.data);
            if (update.data?.teams && update.data?.matches) { data = update.data; renderAll(); }
          } catch (_) { /* Ignore an incomplete event and wait for the next update. */ }
        };
      }
    } catch (_) {
      apiMode = false;
    }
    $('#footer-year').textContent = String(new Date().getFullYear());
    renderAll();
  }
  start();
})();
