(function () {
  const initialData = { setupComplete: false, teams: [], matches: [], groups: [], groupConfigs: [], tournamentName: '', tournamentSettings: { branches: [], ageCategories: [], days: [], setsCount: 3, pointsPerSet: [25, 25, 15, 25, 25] } };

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
      login: 'Ingresa con las credenciales del organizador para crear y gestionar el torneo.',
      identifierLabel: 'Usuario', identifierType: 'text', identifierAutocomplete: 'username'
    }
  };

  let data = JSON.parse(JSON.stringify(initialData));
  let activeView = 'public';
  let activeFilter = 'all';
  let activeCategory = 'all';
  let activeBranch = 'all';
  let adminGroupAssignments = [];
  let adminGroupConfigurations = [];
  let adminReferees = [];
  let testMode = false;
  let configBusy = false;
  let tournamentSetupBusy = false;
  let tournamentDays = [];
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
  const AGE_CATEGORIES = ['mini', 'infantil', 'menores', 'juvenil', 'mayores'];
  const BRANCHES = ['femenino', 'masculino', 'mixto'];
  const CATEGORIES = AGE_CATEGORIES.flatMap(age => BRANCHES.map(branch => [
    `${age}_${branch}`, `${age[0].toLocaleUpperCase('es')}${age.slice(1)} · ${branch[0].toLocaleUpperCase('es')}${branch.slice(1)}`
  ]));
  function categoryLabel(category) {
    return CATEGORIES.find(([value]) => value === category)?.[1]
      || (category === 'femenino' ? 'Sin división · Femenino' : category === 'mixto' ? 'Sin división · Mixto' : 'Sin división · Masculino');
  }
  function categoryBranch(category) {
    if (category === 'femenino' || String(category).endsWith('_femenino')) return 'femenino';
    if (category === 'mixto' || String(category).endsWith('_mixto')) return 'mixto';
    return 'masculino';
  }
  function categoryDivision(category) {
    const division = String(category || '').split('_')[0];
    return AGE_CATEGORIES.includes(division) ? division : '';
  }
  function categoryOptions(selected, includeLegacy = false) {
    const options = availableCategories(includeLegacy).map(value => `<option value="${value}" ${value === selected ? 'selected' : ''}>${categoryLabel(value)}</option>`);
    return options.join('');
  }
  function availableAgeCategories() {
    const configured = data.tournamentSettings?.ageCategories || [];
    if (configured.length) return configured.filter(age => AGE_CATEGORIES.includes(age));
    const ages = [...new Set(data.teams.map(team => categoryDivision(team.category)).filter(Boolean))];
    return ages.length ? ages : data.teams.some(team => ['masculino', 'femenino', 'mixto'].includes(team.category)) ? ['legacy'] : [];
  }
  function availableBranches() {
    const configured = data.tournamentSettings?.branches || [];
    if (configured.length) return configured.filter(branch => BRANCHES.includes(branch));
    return [...new Set(data.teams.map(team => categoryBranch(team.category)).filter(branch => BRANCHES.includes(branch)))];
  }
  function availableCategories(includeLegacy = true) {
    const ages = availableAgeCategories().filter(age => age !== 'legacy'), branches = availableBranches();
    const values = ages.flatMap(age => branches.map(branch => categoryFromParts(age, branch)));
    if (includeLegacy) values.push(...new Set(data.teams.map(team => team.category).filter(category => ['masculino', 'femenino', 'mixto'].includes(category))));
    return [...new Set(values)];
  }
  function categoryFromParts(age, branch) { return `${age}_${branch}`; }
  function selectedGroupCategory() {
    const form = $('#group-config-form');
    if (!form) return availableCategories()[0] || '';
    const age = form.elements.ageCategory.value || availableAgeCategories()[0] || '';
    const branch = form.elements.branch.value || availableBranches()[0] || '';
    return age === 'legacy' ? branch : categoryFromParts(age, branch);
  }
  function roundLabel(round) {
    return ({ group: 'Fase de grupos', round_of_16: 'Octavos', quarterfinal: 'Cuartos', semifinal: 'Semifinal', third_place: 'Tercer puesto', final: 'Final' })[round] || 'Fase de grupos';
  }
  function shortDate(date) { return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.split('-').reverse().join('/') : 'Fecha pendiente'; }
  function teamBadge(teamId, alt = false) {
    const team = data.teams.find(item => item.id === teamId);
    const className = `team-crest${alt ? ' alt' : ''}`;
    return team?.imageData
      ? `<span class="${className}"><img src="${escapeHTML(team.imageData)}" alt="" /></span>`
      : `<span class="${className}">${escapeHTML(initials(team?.name || 'Equipo'))}</span>`;
  }
  function refereeBadge(teamId) {
    const team = data.teams.find(item => item.id === teamId);
    return team?.imageData
      ? `<div class="ref-team-initial"><img src="${escapeHTML(team.imageData)}" alt="" /></div>`
      : `<div class="ref-team-initial">${escapeHTML(initials(team?.name || 'Equipo'))}</div>`;
  }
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
    return (order[a.status] ?? 3) - (order[b.status] ?? 3) || (a.date || '').localeCompare(b.date || '') || a.time.localeCompare(b.time);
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
    const finalWinner = match.status === 'final' && wins[0] !== wins[1] ? (wins[0] > wins[1] ? 0 : 1) : -1;
    const current = (match.sets || []).at(-1);
    const liveScore = match.status === 'live' && current;
    const setLabels = match.status === 'live' ? `<span class="match-status live">${statusText(match.status)}</span><span>SET ${match.sets.length}</span>` : `<span class="match-status ${match.status === 'final' ? 'final' : ''}">${statusText(match.status)}</span>`;
    return `<article class="match-card ${escapeHTML(match.status)}">
      <div class="match-meta"><div class="match-meta-left"><span class="category-tag ${categoryBranch(match.category) === 'femenino' ? 'female' : 'male'}">${categoryLabel(match.category)}</span><span class="round-tag">${roundLabel(match.round)}</span>${setLabels}</div><span>${escapeHTML(shortDate(match.date))} · ${escapeHTML(match.time)}</span></div>
      ${liveScore ? `<div class="card-current-score"><span>${current[0]}</span><span>${current[1]}</span><small>SET ${match.sets.length}</small></div>` : match.status === 'scheduled' ? `<div class="card-upcoming">VS</div>` : ''}
      <div class="match-teams">
        <div class="team-line">${teamBadge(match.teamA)}<span class="team-name ${finalWinner === 0 ? 'winner' : ''}">${escapeHTML(a)}</span></div><span class="team-set-count ${finalWinner === 0 ? 'winner' : ''}">${wins[0]}</span>
        <div class="team-line">${teamBadge(match.teamB, true)}<span class="team-name ${finalWinner === 1 ? 'winner' : ''}">${escapeHTML(b)}</span></div><span class="team-set-count ${finalWinner === 1 ? 'winner' : ''}">${wins[1]}</span>
        ${renderSetChips(match)}
      </div>
      ${!match.sets.length ? '<div class="card-score-spacer"></div>' : ''}
      <div class="match-bottom"><span class="court-name">⌖ &nbsp;${escapeHTML(match.court)}</span><span>${match.status === 'final' ? 'RESULTADO' : match.status === 'live' ? 'PUNTO A PUNTO' : 'PROGRAMADO'}</span></div>
    </article>`;
  }

  function renderPublic() {
    const hasTournament = Boolean(data.setupComplete);
    $('#public-tournament-content').hidden = !hasTournament;
    $('#public-empty-state').hidden = hasTournament;
    $('.hero-actions').hidden = !hasTournament;
    if (!hasTournament) {
      $('#match-grid').innerHTML = '';
      $('#public-group-list').innerHTML = '';
      $('#match-count').textContent = '00';
      return;
    }
    const ages = new Set(availableAgeCategories());
    const branches = new Set(availableBranches());
    $$('[data-category-filter]').forEach(button => { if (button.dataset.categoryFilter !== 'all') button.hidden = !ages.has(button.dataset.categoryFilter); });
    $$('[data-branch-filter]').forEach(button => { if (button.dataset.branchFilter !== 'all') button.hidden = !branches.has(button.dataset.branchFilter); });
    const allBranchButton = $('[data-branch-filter="all"]');
    if (allBranchButton) allBranchButton.textContent = branches.size > 1 ? 'Todas las ramas' : branches.size === 1 ? 'Rama' : 'Ramas';
    const matches = [...data.matches].sort(matchOrder);
    const filtered = matches.filter(match => (activeFilter === 'all' || match.status === activeFilter)
      && (activeCategory === 'all' || categoryDivision(match.category) === activeCategory)
      && (activeBranch === 'all' || categoryBranch(match.category) === activeBranch));
    $('#match-grid').innerHTML = filtered.map(renderMatchCard).join('');
    $('#match-count').textContent = String(filtered.length).padStart(2, '0');
    $('#empty-state').hidden = filtered.length > 0;
    const courts = new Map();
    for (const match of data.matches.filter(item => (activeCategory === 'all' || categoryDivision(item.category) === activeCategory)
      && (activeBranch === 'all' || categoryBranch(item.category) === activeBranch))) {
      if (!match.court.trim()) continue;
      const item = courts.get(match.court) || { live: 0, total: 0 };
      item.total++;
      if (match.status === 'live') item.live++;
      courts.set(match.court, item);
    }
    $('#court-list').innerHTML = [...courts].sort((a, b) => a[0].localeCompare(b[0], 'es')).map(([court, item]) => `<div class="court-row"><div><strong>${escapeHTML(court)}</strong><span>${item.live ? `${item.live} partido${item.live > 1 ? 's' : ''} en vivo` : `${item.total} partido${item.total > 1 ? 's' : ''} programado${item.total > 1 ? 's' : ''}`}</span></div><span class="court-count">${item.live || item.total}</span></div>`).join('') || '<p class="sidebar-intro">Aún no hay canchas registradas.</p>';
    const groups = (data.groups || []).filter(group => (activeCategory === 'all' || categoryDivision(group.category) === activeCategory)
      && (activeBranch === 'all' || categoryBranch(group.category) === activeBranch));
    $('#public-groups').hidden = groups.length === 0;
    const publishedCategories = [...new Set(groups.map(group => group.category))];
    $('#public-group-list').innerHTML = publishedCategories.map(category => {
      const config = (data.groupConfigs || []).find(item => item.category === category) || {};
      const categoryGroups = groups.filter(group => group.category === category);
      return `<section class="published-session">
        <header class="published-session-heading"><p class="eyebrow">${escapeHTML(config.tournamentName || data.tournamentName || 'TorneoEnVivo')}</p>
          <h3>${escapeHTML(config.sessionName || 'Grupos del torneo')}</h3><p>${escapeHTML(config.sessionDate ? shortDate(config.sessionDate) : 'Fecha por confirmar')} · ${escapeHTML(categoryLabel(category))}</p></header>
        <div class="public-group-grid">${categoryGroups.map(group => `<article class="public-group-card"><h4 class="public-group-title">${escapeHTML(group.name)}</h4><table class="group-display-table"><thead><tr><th>No.</th><th>Equipo</th></tr></thead><tbody>${group.teams.map((team, index) => `<tr><td>${index + 1}</td><td><span class="group-table-team">${team.imageData ? `<img class="group-team-image" src="${escapeHTML(team.imageData)}" alt="" />` : ''}<span>${escapeHTML(team.name)}</span></span></td></tr>`).join('')}</tbody></table></article>`).join('')}</div>
      </section>`;
    }).join('');
  }

  function renderReferee() {
    if (!data.setupComplete) {
      $('#ref-match-select').innerHTML = '';
      $('#ref-scoreboard').innerHTML = '<div class="empty-state"><h3>Aún no hay un torneo</h3><p>La mesa de árbitros estará disponible cuando el organizador lo cree.</p></div>';
      return;
    }
    const matches = [...data.matches].sort(matchOrder);
    if (!matches.some(match => match.id === selectedMatchId)) selectedMatchId = matches.find(match => match.status === 'live')?.id || matches[0]?.id || '';
    const select = $('#ref-match-select');
    select.innerHTML = matches.map(match => `<option value="${escapeHTML(match.id)}" ${match.id === selectedMatchId ? 'selected' : ''}>${categoryLabel(match.category)} · ${roundLabel(match.round)} · ${escapeHTML(teamName(match.teamA))} vs ${escapeHTML(teamName(match.teamB))} · ${escapeHTML(match.court)}</option>`).join('');
    const match = matches.find(item => item.id === selectedMatchId);
    if (!match) {
      $('#ref-scoreboard').innerHTML = '<div class="empty-state"><h3>Sin partidos todavía</h3><p>La organización puede agregar encuentros desde su panel.</p></div>';
      return;
    }
    const a = teamName(match.teamA), b = teamName(match.teamB);
    const current = match.sets.at(-1) || [0, 0];
    const wins = setWins(match);
    const canScore = match.status === 'live' && authRole === 'referee';
    const canCorrect = match.status === 'live' && authRole === 'referee';
    const canUndo = canCorrect && match.undoAvailable;
    const winner = match.status === 'final' && wins[0] !== wins[1] ? (wins[0] > wins[1] ? 0 : 1) : -1;
    $('#ref-scoreboard').innerHTML = `<div class="ref-score-wrap">
      <div class="ref-match-info"><span class="ref-live-label">${statusText(match.status)}</span><span>${escapeHTML(match.court)} &nbsp;·&nbsp; ${escapeHTML(shortDate(match.date))} ${escapeHTML(match.time)}</span></div>
      <div class="ref-score-row">
        <div class="ref-side">${refereeBadge(match.teamA)}<div class="ref-team-name">${escapeHTML(a)}</div><div class="ref-points">${current[0]}</div></div>
        <div class="ref-versus">VS</div>
        <div class="ref-side">${refereeBadge(match.teamB)}<div class="ref-team-name">${escapeHTML(b)}</div><div class="ref-points">${current[1]}</div></div>
      </div>
      <div class="ref-sets-line"><span>SETS</span><b>${wins[0]}</b><span>—</span><b>${wins[1]}</b><span>·</span><span>${match.status === 'final' && winner >= 0 ? `GANADOR: ${escapeHTML(teamName(winner === 0 ? match.teamA : match.teamB))}` : `SET ${match.sets.length || 1} · ${Number((match.pointsPerSet || [25, 25, 15])[Math.max(0, (match.sets.length || 1) - 1)])} PUNTOS`}</span></div>
    </div>
      <div class="score-actions">
        <button class="score-action score-add" data-score="0" data-score-action="add" ${canScore ? '' : 'disabled'}><strong>Sumar a ${escapeHTML(a)}</strong><span>+</span></button>
        <button class="score-action score-subtract" data-score="0" data-score-action="subtract" ${canCorrect && current[0] > 0 ? '' : 'disabled'}><strong>Quitar a ${escapeHTML(a)}</strong><span>−</span></button>
        <button class="score-action score-add" data-score="1" data-score-action="add" ${canScore ? '' : 'disabled'}><strong>Sumar a ${escapeHTML(b)}</strong><span>+</span></button>
        <button class="score-action score-subtract" data-score="1" data-score-action="subtract" ${canCorrect && current[1] > 0 ? '' : 'disabled'}><strong>Quitar a ${escapeHTML(b)}</strong><span>−</span></button>
      </div>
      <button class="score-undo" data-score-action="undo" ${canUndo ? '' : 'disabled'}>↶ Deshacer el último cambio</button>
    ${match.status === 'final' ? '<p class="form-hint score-locked-note">Partido finalizado: el marcador quedó cerrado. Ya no se pueden sumar, quitar ni deshacer puntos.</p>' : !canScore ? `<p class="form-hint">${authRole !== 'referee' ? 'En pruebas, elige “Probar árbitro”. En producción, inicia sesión como árbitro.' : 'El partido aún no comienza. El marcador se habilitará cuando esté en vivo.'}</p>` : '<p class="form-hint">El árbitro puede sumar o corregir puntos mientras el partido esté en vivo.</p>'}`;
  }

  function renderAdmin() {
    const hasTournament = Boolean(data.setupComplete);
    $('#tournament-setup-panel').hidden = hasTournament;
    $('#admin-workspace').hidden = !hasTournament;
    if (!hasTournament) {
      if ($('#setup-set-targets') && !$('#setup-set-targets').childElementCount) syncPointFields($('#tournament-setup-form'), '#setup-set-targets', 'setup');
      renderTournamentDays();
      return;
    }
    $('#admin-match-count').textContent = String(data.matches.length);
    $('#admin-team-count').textContent = String(data.teams.length);
    for (const selector of ['#add-match-form select[name="category"]', '#add-team-form select[name="category"]']) {
      const select = $(selector);
      if (select) {
        const previous = select.value;
        select.innerHTML = availableCategories().map(value => `<option value="${value}">${categoryLabel(value)}</option>`).join('');
        if (availableCategories().includes(previous)) select.value = previous;
      }
    }
    const matchDateSelect = $('#add-match-form select[name="date"]');
    if (matchDateSelect) matchDateSelect.innerHTML = tournamentDateOptions(matchDateSelect.value);
    const groupForm = $('#group-config-form');
    if (groupForm) {
      const previousAge = groupForm.elements.ageCategory.value;
      const previousBranch = groupForm.elements.branch.value;
      groupForm.elements.ageCategory.innerHTML = availableAgeCategories().map(age => `<option value="${age}">${age === 'legacy' ? 'Sin división' : age[0].toLocaleUpperCase('es') + age.slice(1)}</option>`).join('');
      groupForm.elements.branch.innerHTML = availableBranches().map(branch => `<option value="${branch}">${branch[0].toLocaleUpperCase('es')}${branch.slice(1)}</option>`).join('');
      if (availableAgeCategories().includes(previousAge)) groupForm.elements.ageCategory.value = previousAge;
      if (availableBranches().includes(previousBranch)) groupForm.elements.branch.value = previousBranch;
      groupForm.elements.sessionDate.innerHTML = tournamentDateOptions(groupForm.elements.sessionDate.value);
    }
    updateMatchTeamOptions();
    if ($('#match-set-targets') && !$('#match-set-targets').childElementCount) syncPointFields($('#add-match-form'), '#match-set-targets', '');
    $('#admin-match-list').innerHTML = [...data.matches].sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.time.localeCompare(b.time)).map(match => `<div class="admin-match-row" data-admin-match="${escapeHTML(match.id)}">
      <div class="admin-match-heading"><div class="admin-match-teams"><strong>${escapeHTML(teamName(match.teamA))} <span class="vs">vs</span> ${escapeHTML(teamName(match.teamB))}</strong><span><b class="category-tag ${categoryBranch(match.category) === 'femenino' ? 'female' : 'male'}">${categoryLabel(match.category)}</b> · ${roundLabel(match.round)} · ${statusText(match.status)}${match.sets.length ? ` · ${setWins(match).join('–')} sets` : ''}</span></div><button class="icon-button" data-delete-match="${escapeHTML(match.id)}" title="Eliminar partido" aria-label="Eliminar partido">×</button></div>
      <div class="admin-match-fields">
        <label class="compact-field">CANCHA<input data-field="court" maxlength="45" value="${escapeHTML(match.court)}" /></label>
        <label class="compact-field">FECHA<select data-field="date">${tournamentDateOptions(match.date)}</select></label>
        <label class="compact-field">HORA<input data-field="time" type="time" value="${escapeHTML(match.time)}" /></label>
        <label class="compact-field">ETAPA<select data-field="round">${[['group','Fase de grupos'],['round_of_16','Octavos'],['quarterfinal','Cuartos'],['semifinal','Semifinal'],['third_place','Tercer puesto'],['final','Final']].map(([value,label]) => `<option value="${value}" ${match.round === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="compact-field">ESTADO<select data-field="status"><option value="auto" ${match.statusOverride ? '' : 'selected'}>Automático</option><option value="scheduled" ${match.statusOverride && match.status === 'scheduled' ? 'selected' : ''}>Próximo</option><option value="live" ${match.statusOverride && match.status === 'live' ? 'selected' : ''}>En vivo</option><option value="final" ${match.statusOverride && match.status === 'final' ? 'selected' : ''}>Finalizado</option></select></label>
      </div>
      <details class="match-config"><summary>Duración y formato de juego</summary><div class="match-config-fields"><label class="compact-field">DURACIÓN (MIN)<input data-field="durationMinutes" type="number" min="15" max="600" value="${Number(match.durationMinutes || 120)}" /></label><label class="compact-field">CANTIDAD DE SETS<select data-field="setsCount">${[1,3,5].map(count => `<option value="${count}" ${Number(match.setsCount || 3) === count ? 'selected' : ''}>${count === 1 ? '1 set' : `Al mejor de ${count}`}</option>`).join('')}</select></label>${Array.from({ length: Number(match.setsCount || 3) }, (_, index) => `<label class="compact-field">PUNTOS SET ${index + 1}<input data-field="pointsSet${index + 1}" type="number" min="1" max="97" value="${Number(match.pointsPerSet?.[index] ?? [25,25,15,25,25][index])}" /></label>`).join('')}</div></details>
    </div>`).join('') || '<p class="sidebar-intro">Agrega el primer partido de la jornada.</p>';
    const teamRow = team => `<div class="admin-team-row"><span class="team-color-dot">${team.imageData ? `<img src="${escapeHTML(team.imageData)}" alt="" />` : escapeHTML(initials(team.name))}</span><input class="team-edit-input" data-team-input="${escapeHTML(team.id)}" value="${escapeHTML(team.name)}" maxlength="40" aria-label="Nombre de ${escapeHTML(team.name)}" /><select class="team-category-input" data-team-category="${escapeHTML(team.id)}" aria-label="Categoría de ${escapeHTML(team.name)}">${categoryOptions(team.category, true)}</select><label class="team-image-picker" title="Cambiar imagen">📷<input type="file" accept="image/png,image/jpeg,image/webp" data-team-image="${escapeHTML(team.id)}" aria-label="Cambiar imagen de ${escapeHTML(team.name)}" /></label>${team.imageData ? `<button class="icon-button" data-remove-team-image="${escapeHTML(team.id)}" title="Quitar imagen" aria-label="Quitar imagen">⌫</button>` : ''}<button class="save-team-button" data-save-team="${escapeHTML(team.id)}">Guardar</button><button class="icon-button" data-delete-team="${escapeHTML(team.id)}" title="Eliminar equipo" aria-label="Eliminar equipo">×</button></div>`;
    const legacyCategories = ['masculino', 'femenino', 'mixto'].filter(category => data.teams.some(team => team.category === category));
    const categories = [...availableCategories(), ...legacyCategories.filter(category => !availableCategories().includes(category))];
    $('#admin-team-list').innerHTML = categories.map(category => {
      const teams = data.teams.filter(team => team.category === category);
      return `<section class="team-category-group"><h3>${categoryLabel(category)} <span>${teams.length} equipo${teams.length === 1 ? '' : 's'}</span></h3>${teams.map(teamRow).join('') || '<p class="sidebar-intro">Aún no hay equipos en esta categoría.</p>'}</section>`;
    }).join('');
    renderAdminGroups();
    renderAdminReferees();
  }

  function groupConfigFor(category) {
    const saved = adminGroupConfigurations.find(config => config.category === category);
    const categoryTeams = data.teams.filter(team => team.category === category);
    if (saved) return { ...saved, teamIds: (saved.teamIds || []).map(String), pointsPerSet: saved.pointsPerSet || [25, 25, 15, 25, 25] };
    const oldGroups = new Set(adminGroupAssignments.filter(item => item.category === category && item.groupName).map(item => item.groupName));
    return { category, tournamentName: data.tournamentName || 'TorneoEnVivo', sessionName: '', sessionDate: data.tournamentSettings?.days?.[0] || '',
      teamIds: categoryTeams.map(team => team.id), groupCount: Math.max(1, oldGroups.size || (categoryTeams.length > 1 ? 2 : 1)),
      setsCount: data.tournamentSettings?.setsCount || 3, pointsPerSet: data.tournamentSettings?.pointsPerSet || [25, 25, 15, 25, 25] };
  }

  function pointFieldsMarkup(count, points, prefix) {
    const defaults = [25, 25, 15, 25, 25];
    return `<span>Puntos para ganar cada set</span>${Array.from({ length: Number(count) }, (_, index) => `<label>Set ${index + 1}<input name="${prefix ? `${prefix}PointsSet` : 'pointsSet'}${index + 1}" type="number" min="1" max="97" value="${Number(points?.[index] ?? defaults[index])}" required /></label>`).join('')}`;
  }

  function syncPointFields(form, targetId, prefix) {
    if (!form || !$(targetId)) return;
    const count = Number(form.elements.setsCount?.value || 3);
    const points = Array.from({ length: 5 }, (_, index) => Number(form.elements[`${prefix ? `${prefix}PointsSet` : 'pointsSet'}${index + 1}`]?.value || [25, 25, 15, 25, 25][index]));
    $(targetId).innerHTML = pointFieldsMarkup(count, points, prefix);
  }

  function populateGroupConfigForm(category, config = groupConfigFor(category)) {
    const form = $('#group-config-form');
    if (!form) return;
    const [age = 'infantil', branch = 'femenino'] = category.includes('_') ? category.split('_') : ['legacy', category];
    if ((AGE_CATEGORIES.includes(age) || age === 'legacy') && availableAgeCategories().includes(age)) form.elements.ageCategory.value = age;
    if (availableBranches().includes(branch)) form.elements.branch.value = branch;
    form.elements.sessionName.value = config.sessionName || '';
    form.elements.sessionDate.value = (data.tournamentSettings?.days || []).includes(config.sessionDate) ? config.sessionDate : (data.tournamentSettings?.days?.[0] || '');
    form.elements.groupCount.value = Number(config.groupCount || 1);
    renderGroupTeamSelection(config.teamIds || []);
    renderAdminGroups();
  }

  function tournamentDateOptions(selected = '') {
    const days = data.tournamentSettings?.days || [];
    return days.map(day => `<option value="${escapeHTML(day)}" ${day === selected ? 'selected' : ''}>${escapeHTML(shortDate(day))}</option>`).join('');
  }

  function renderTournamentDays() {
    const list = $('#tournament-day-list');
    if (!list) return;
    list.innerHTML = tournamentDays.map(day => `<span class="tournament-day-chip">${escapeHTML(shortDate(day))}<button type="button" data-remove-tournament-day="${escapeHTML(day)}" aria-label="Quitar ${escapeHTML(shortDate(day))}">×</button></span>`).join('') || '<span class="form-hint">Agrega uno o varios días para programar los partidos.</span>';
  }

  function selectedParticipantIds() {
    return $$('[data-group-participant]:checked').map(input => input.value);
  }

  function renderGroupTeamSelection(selectedIds = selectedParticipantIds()) {
    const container = $('#group-team-selection');
    if (!container) return;
    const category = selectedGroupCategory();
    const selected = new Set((selectedIds || []).map(String));
    const teams = data.teams.filter(team => team.category === category);
    container.innerHTML = teams.length ? teams.map(team => `<label class="participant-option"><input type="checkbox" data-group-participant value="${escapeHTML(team.id)}" ${selected.has(String(team.id)) ? 'checked' : ''} /><span>${escapeHTML(team.name)}</span></label>`).join('') : '<p class="sidebar-intro">No hay equipos de esta categoría. Regístralos primero en la sección “Equipos”.</p>';
    const validSelectedCount = teams.filter(team => selected.has(String(team.id))).length;
    $('#group-team-count').value = String(validSelectedCount);
    const groupCountInput = $('#group-config-form')?.elements.groupCount;
    if (validSelectedCount && Number(groupCountInput.value) > validSelectedCount) groupCountInput.value = String(validSelectedCount);
  }

  function renderAdminGroups() {
    const container = $('#admin-groups-list');
    if (!container) return;
    const category = selectedGroupCategory();
    const selected = new Set(selectedParticipantIds());
    const savedAssignments = new Map(adminGroupAssignments.filter(item => item.category === category).map(item => [String(item.teamId), item]));
    const participants = data.teams.filter(team => team.category === category && selected.has(String(team.id))).map(team => {
      const assignment = savedAssignments.get(String(team.id));
      return { teamId: String(team.id), teamName: team.name, groupName: assignment?.groupName || '' };
    });
    const groupCount = Number($('#group-config-form')?.elements.groupCount.value || groupConfigFor(category).groupCount || 1);
    const groupNames = Array.from({ length: Math.max(1, Math.min(16, groupCount)) }, (_, index) => `Grupo ${String.fromCharCode(65 + index)}`);
    const groups = new Map(groupNames.map(name => [name, []]));
    const unassigned = [];
    for (const item of participants) {
      const current = item.groupName || '';
      if (groups.has(current)) groups.get(current).push(item);
      else unassigned.push(item);
    }
    const optionList = groupNames.map(name => `<option value="${escapeHTML(name)}">${escapeHTML(name)}</option>`).join('');
    const teamRows = items => items.map((item, index) => `<tr><td>${index + 1}</td><td><span class="group-table-team"><span class="group-team-initial">${escapeHTML(initials(item.teamName))}</span>${escapeHTML(item.teamName)}</span></td><td><select data-group-team="${escapeHTML(item.teamId)}" aria-label="Grupo de ${escapeHTML(item.teamName)}"><option value="">Seleccionar</option>${optionList}</select></td></tr>`).join('');
    const tables = [...groups].map(([name, items]) => `<section class="admin-group-table-card"><h3>${escapeHTML(name)}</h3><table class="group-display-table admin-group-table"><thead><tr><th>No.</th><th>Equipo</th><th>Grupo</th></tr></thead><tbody>${teamRows(items) || '<tr><td colspan="3" class="empty-table-cell">Aún no hay equipos en este grupo.</td></tr>'}</tbody></table></section>`).join('');
    const unassignedTable = unassigned.length ? `<section class="admin-group-table-card unassigned-table"><h3>Por asignar</h3><table class="group-display-table admin-group-table"><thead><tr><th>No.</th><th>Equipo</th><th>Grupo</th></tr></thead><tbody>${teamRows(unassigned)}</tbody></table></section>` : '';
    container.innerHTML = participants.length ? `<div class="admin-group-tables">${tables}${unassignedTable}</div>` : '<p class="sidebar-intro">Elige los equipos participantes. Si la lista está vacía, agrégalos en la pestaña “Equipos”.</p>';
    for (const item of participants) {
      const select = $(`[data-group-team="${CSS.escape(item.teamId)}"]`);
      if (select) select.value = item.groupName || '';
    }
    const published = (data.groups || []).length > 0;
    $('#groups-publication-state').textContent = published ? 'YA PUBLICADO · BORRADOR EDITABLE' : 'SIN PUBLICAR';
    $('#delete-group-publication').disabled = !published;
  }

  function renderAdminReferees() {
    const container = $('#admin-referee-list');
    if (!container) return;
    container.innerHTML = adminReferees.length ? `<div class="referee-admin-table"><div class="referee-admin-head"><span>ID</span><span>ÁRBITRO</span><span>CORREO</span><span>ESTADO</span><span>ACCIÓN</span></div>${adminReferees.map(referee => `<div class="referee-admin-row"><strong>${escapeHTML(referee.id)}</strong><span>${escapeHTML(referee.name)}</span><span>${escapeHTML(referee.email)}</span><span>${referee.isActive ? 'Activo' : 'Desactivado'}${referee.scoreEvents ? ` · ${referee.scoreEvents} eventos de marcador` : ''}</span>${referee.isActive ? `<button class="button button-danger" data-deactivate-referee="${escapeHTML(referee.id)}">Desactivar</button>` : '<span class="quiet-tag">SIN ACCESO</span>'}</div>`).join('')}</div>` : '<p class="sidebar-intro">Aún no hay perfiles de árbitros registrados.</p>';
  }

  async function loadAdminGroups(category = selectedGroupCategory()) {
    try {
      const response = await fetch('/api/admin/groups/draft', { credentials: 'same-origin', cache: 'no-store' });
      if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo cargar el borrador de grupos.'));
      const result = await response.json();
      adminGroupAssignments = result.assignments || [];
      adminGroupConfigurations = result.configurations || [];
      if (!adminGroupConfigurations.length && result.tournamentName) data.tournamentName = result.tournamentName;
      populateGroupConfigForm(category, groupConfigFor(category));
      applyConfiguredMatchFormat($('#add-match-form')?.elements.category.value || '');
    } catch (error) { showToast(error.message || 'No se pudieron cargar los grupos.'); }
  }

  function groupConfigurationFromForm() {
    const form = $('#group-config-form');
    const category = selectedGroupCategory();
    const settings = data.tournamentSettings || {};
    return {
      category, tournamentName: data.tournamentName || 'TorneoEnVivo',
      sessionName: form.elements.sessionName.value.trim(), sessionDate: form.elements.sessionDate.value,
      teamIds: selectedParticipantIds(), groupCount: Number(form.elements.groupCount.value),
      setsCount: Number(settings.setsCount || 3), pointsPerSet: settings.pointsPerSet || [25, 25, 15, 25, 25]
    };
  }

  async function saveGroupConfiguration(showMessage = true) {
    if (configBusy) throw new Error('Espera a que termine el guardado anterior.');
    const configuration = groupConfigurationFromForm();
    if (!configuration.teamIds.length) throw new Error('Selecciona al menos un equipo participante.');
    if (configuration.groupCount > configuration.teamIds.length) throw new Error('No puede haber más grupos que equipos participantes.');
    configBusy = true;
    try {
      const response = await fetch('/api/admin/groups/config', {
        method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(configuration)
      });
      if (response.status === 401 || response.status === 403) { sessionExpired('admin'); throw new Error('La sesión del organizador terminó.'); }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo guardar la jornada.'));
      const result = await response.json();
      const index = adminGroupConfigurations.findIndex(item => item.category === configuration.category);
      if (index < 0) adminGroupConfigurations.push(configuration); else adminGroupConfigurations[index] = configuration;
      if ($('#add-match-form')?.elements.category.value === configuration.category) applyConfiguredMatchFormat(configuration.category);
      if (showMessage) showToast('Datos de la jornada guardados como borrador.');
      return result.configuration || configuration;
    } finally { configBusy = false; }
  }

  function groupAssignmentsFromForm(category = selectedGroupCategory()) {
    return selectedParticipantIds().map(teamId => ({
      teamId,
      groupName: $(`[data-group-team="${CSS.escape(teamId)}"]`)?.value.trim() || ''
    }));
  }

  async function saveGroupDraft(showMessage = true) {
    await saveGroupConfiguration(false);
    const category = selectedGroupCategory();
    const response = await fetch('/api/admin/groups/draft', {
      method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category, assignments: groupAssignmentsFromForm(category) })
    });
    if (response.status === 401 || response.status === 403) { sessionExpired('admin'); throw new Error('La sesión de organizador terminó.'); }
    if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo guardar el borrador.'));
    adminGroupAssignments = (await response.json()).assignments || [];
    renderAdminGroups();
    if (showMessage) showToast('Jornada y distribución guardadas como borrador.');
  }

  async function loadAdminReferees() {
    try {
      const response = await fetch('/api/admin/referees', { credentials: 'same-origin', cache: 'no-store' });
      if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo cargar la lista de árbitros.'));
      adminReferees = (await response.json()).referees || [];
      renderAdminReferees();
    } catch (error) { showToast(error.message || 'No se pudo cargar la lista de árbitros.'); }
  }

  function updateMatchTeamOptions() {
    const form = $('#add-match-form');
    if (!form) return;
    const category = form.elements.category.value || availableCategories()[0] || '';
    const options = data.teams.filter(team => team.category === category);
    ['teamA', 'teamB'].forEach(name => {
      const select = form.elements[name];
      const previous = select.value;
      select.innerHTML = options.map(team => `<option value="${escapeHTML(team.id)}">${escapeHTML(team.name)}</option>`).join('');
      select.disabled = options.length === 0;
      if (options.some(team => team.id === previous)) select.value = previous;
    });
  }

  function applyConfiguredMatchFormat(category) {
    const form = $('#add-match-form');
    if (!form) return;
    const settings = data.tournamentSettings || {};
    form.elements.setsCount.value = String(settings.setsCount || 3);
    $('#match-set-targets').innerHTML = pointFieldsMarkup(form.elements.setsCount.value, settings.pointsPerSet || [25, 25, 15, 25, 25], '');
  }

  async function imageFileToDataUrl(file) {
    if (!file) return '';
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('Selecciona una imagen PNG, JPG o WebP.');
    if (file.size > 8 * 1024 * 1024) throw new Error('La imagen original debe pesar menos de 8 MB.');
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 480 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    let blob;
    for (const quality of [0.82, 0.68, 0.52, 0.38]) {
      blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
      if (blob && blob.size <= 90 * 1024) break;
    }
    if (!blob || blob.size > 90 * 1024) throw new Error('No se pudo comprimir la imagen a menos de 90 KB. Prueba con otra imagen.');
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('No se pudo leer la imagen.'));
      reader.readAsDataURL(blob);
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
  async function activateTestRole(role) {
    if (!apiMode || !testMode) return;
    try {
      const response = await fetch('/api/test-login', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role })
      });
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo abrir el panel de prueba.'));
      const user = await response.json();
      authRole = user.role;
      authName = user.name || '';
      renderAll();
      setView(role);
      if (role === 'admin' && data.setupComplete) await loadAdminGroups();
      showToast(role === 'admin' ? 'Panel del organizador listo para probar.' : 'Panel del árbitro listo para probar.');
    } catch (error) { showToast(error.message || 'No se pudo iniciar el modo de pruebas.'); }
  }

  // En modo de pruebas local los botones asignan una sesión temporal sin formulario de acceso.
  function setView(view) {
    if (view === 'referee' && !data.setupComplete) { showToast('La mesa de árbitros estará disponible cuando el organizador cree un torneo.'); view = 'public'; }
    if ((view === 'referee' || view === 'admin') && authRole !== view) {
      if (testMode) { activateTestRole(view); return; }
      openAuth(view);
      return;
    }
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
    notice.textContent = apiMode ? (options.notice || '') : 'Este panel necesita el servidor de TorneoEnVivo. Ejecuta «node server.js» y abre http://localhost:3000.';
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
    $('#session-label').textContent = testMode ? `PRUEBAS LOCALES · ${authRole === 'admin' ? 'ORGANIZADOR' : authRole === 'referee' ? 'ÁRBITRO' : 'ELIGE UN PANEL'}` : authRole === 'admin' ? 'SESIÓN · ORGANIZADOR' : authRole === 'referee' ? `SESIÓN · ${authName || 'ÁRBITRO'}`.toLocaleUpperCase('es') : 'MARCADORES PÚBLICOS · SIN CUENTA';
    $('#referee-badge').textContent = authRole === 'referee' && authName ? `ÁRBITRO · ${authName}`.toLocaleUpperCase('es') : 'PANEL DE ÁRBITROS';
    $$('[data-private]').forEach(link => {
      link.classList.toggle('unlocked', link.dataset.private === authRole);
      const unavailable = link.dataset.view === 'referee' && !data.setupComplete;
      link.classList.toggle('is-disabled', unavailable);
      link.setAttribute('aria-disabled', String(unavailable));
    });
    $('.live-indicator').hidden = !data.setupComplete;
    const testRefereeButton = $('[data-test-role="referee"]');
    if (testRefereeButton) testRefereeButton.hidden = !data.setupComplete;
  }

  async function submitTournamentSetup(form) {
    if (tournamentSetupBusy) return;
    const values = new FormData(form);
    const name = String(values.get('name') || '').trim();
    const branches = $$('input[name="branches"]:checked', form).map(input => input.value);
    const ageCategories = $$('input[name="ageCategories"]:checked', form).map(input => input.value);
    const setsCount = Number(form.elements.setsCount.value);
    const pointsPerSet = Array.from({ length: setsCount }, (_, index) => Number(form.elements[`setupPointsSet${index + 1}`]?.value));
    const error = $('#tournament-setup-error');
    error.hidden = true;
    if (!branches.length || !ageCategories.length || !tournamentDays.length) {
      error.textContent = 'Selecciona al menos una rama, una categoría y un día.';
      error.hidden = false;
      return;
    }
    tournamentSetupBusy = true;
    const submit = $('button[type="submit"]', form);
    submit.disabled = true;
    try {
      const response = await fetch('/api/admin/tournament', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, branches, ageCategories, days: tournamentDays, setsCount, pointsPerSet })
      });
      if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo crear el torneo.'));
      data = (await response.json()).data;
      adminGroupAssignments = [];
      adminGroupConfigurations = [];
      tournamentDays = [];
      form.reset();
      form.elements.setsCount.value = '3';
      syncPointFields(form, '#setup-set-targets', 'setup');
      renderAll();
      await loadAdminGroups();
      setView('admin');
      showToast('Torneo creado. Ya puedes agregar equipos y programar partidos.');
    } catch (requestError) {
      error.textContent = requestError.message || 'No se pudo crear el torneo.';
      error.hidden = false;
    } finally {
      tournamentSetupBusy = false;
      submit.disabled = false;
    }
  }

  async function deleteTournament() {
    if (!window.confirm(`¿Eliminar “${data.tournamentName}” y empezar de cero?\n\nSe borrarán equipos, partidos, marcadores, grupos y perfiles de árbitros. Esta acción no se puede deshacer.`)) return;
    const button = $('#delete-tournament');
    button.disabled = true;
    try {
      const response = await fetch('/api/admin/tournament', { method: 'DELETE', credentials: 'same-origin' });
      if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
      if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo eliminar el torneo.'));
      data = (await response.json()).data;
      adminGroupAssignments = [];
      adminGroupConfigurations = [];
      adminReferees = [];
      tournamentDays = [];
      renderAll();
      setView('admin');
      showToast('Torneo eliminado. El organizador puede crear otro desde cero.');
    } catch (error) { showToast(error.message || 'No se pudo eliminar el torneo.'); }
    finally { button.disabled = false; }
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
      if (authRole === 'admin' && data.setupComplete) await loadAdminGroups();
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
    if (event.target.closest('#add-tournament-day')) {
      const input = $('#tournament-day-input');
      if (!input.value) { showToast('Selecciona una fecha primero.'); return; }
      if (!tournamentDays.includes(input.value)) tournamentDays.push(input.value);
      tournamentDays.sort();
      input.value = '';
      renderTournamentDays();
      return;
    }
    const removeTournamentDay = event.target.closest('[data-remove-tournament-day]');
    if (removeTournamentDay) { tournamentDays = tournamentDays.filter(day => day !== removeTournamentDay.dataset.removeTournamentDay); renderTournamentDays(); return; }
    if (event.target.closest('#delete-tournament')) { deleteTournament(); return; }
    const testRoleButton = event.target.closest('[data-test-role]');
    if (testRoleButton && testMode) { activateTestRole(testRoleButton.dataset.testRole); return; }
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
    const branchFilter = event.target.closest('[data-branch-filter]');
    if (branchFilter) {
      activeBranch = branchFilter.dataset.branchFilter;
      $$('[data-branch-filter]').forEach(button => button.classList.toggle('selected', button === branchFilter));
      renderPublic();
      return;
    }
    const scoreButton = event.target.closest('[data-score-action]');
    if (scoreButton) {
      const side = scoreButton.dataset.score === undefined ? null : Number(scoreButton.dataset.score);
      updateScore(side, scoreButton.dataset.scoreAction);
      return;
    }
    if (event.target.closest('#save-group-config')) {
      saveGroupConfiguration().catch(error => showToast(error.message || 'No se pudo guardar la jornada.'));
      return;
    }
    if (event.target.closest('#generate-groups')) {
      (async () => {
        try {
          await saveGroupConfiguration(false);
          const config = groupConfigurationFromForm();
          const response = await fetch('/api/admin/groups/generate', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category: config.category, groupCount: config.groupCount, teamIds: config.teamIds })
          });
          if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
          if (!response.ok) throw new Error(await errorMessage(response, 'No se pudieron crear los grupos.'));
          adminGroupAssignments = (await response.json()).assignments || [];
          renderAdminGroups();
          showToast('Grupos creados. Revisa la distribución antes de publicarlos.');
        } catch (error) { showToast(error.message || 'No se pudieron crear los grupos.'); }
      })();
      return;
    }
    const adminTab = event.target.closest('[data-admin-tab]');
    if (adminTab) {
      $$('.admin-tab').forEach(button => button.classList.toggle('selected', button === adminTab));
      ['schedule', 'teams', 'groups', 'referees'].forEach(name => { $(`#admin-${name}`).hidden = adminTab.dataset.adminTab !== name; });
      if (adminTab.dataset.adminTab === 'groups') loadAdminGroups();
      if (adminTab.dataset.adminTab === 'referees') loadAdminReferees();
      return;
    }
    if (event.target.closest('#save-groups-draft')) {
      saveGroupDraft().catch(error => showToast(error.message));
      return;
    }
    if (event.target.closest('#publish-groups')) {
      (async () => {
        try {
          await saveGroupDraft(false);
          const response = await fetch('/api/admin/groups/publish', { method: 'POST', credentials: 'same-origin' });
          if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
          if (!response.ok) throw new Error(await errorMessage(response, 'No se pudieron publicar los grupos.'));
          const result = await response.json();
          data = result.data;
          adminGroupAssignments = result.assignments || [];
          renderAll();
          showToast('Grupos publicados para el público.');
        } catch (error) { showToast(error.message || 'No se pudieron publicar los grupos.'); }
      })();
      return;
    }
    if (event.target.closest('#delete-group-publication')) {
      if (!window.confirm('¿Eliminar la publicación actual de grupos? El borrador se conservará.')) return;
      fetch('/api/admin/groups/publication', { method: 'DELETE', credentials: 'same-origin' }).then(async response => {
        if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
        if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo eliminar la publicación.'));
        const result = await response.json();
        data = result.data;
        adminGroupAssignments = result.assignments || [];
        renderAll();
        showToast('Publicación eliminada. El borrador sigue guardado.');
      }).catch(error => showToast(error.message));
      return;
    }
    if (event.target.closest('#refresh-referees')) { loadAdminReferees(); return; }
    const deactivateReferee = event.target.closest('[data-deactivate-referee]');
    if (deactivateReferee) {
      const referee = adminReferees.find(item => item.id === deactivateReferee.dataset.deactivateReferee);
      if (!referee || !window.confirm(`¿Desactivar la cuenta de ${referee.name} (ID ${referee.id})? Su historial de puntos se conservará.`)) return;
      fetch(`/api/admin/referees/${encodeURIComponent(referee.id)}`, { method: 'DELETE', credentials: 'same-origin' }).then(async response => {
        if (response.status === 401 || response.status === 403) { sessionExpired('admin'); return; }
        if (!response.ok) throw new Error(await errorMessage(response, 'No se pudo desactivar el perfil.'));
        await loadAdminReferees();
        showToast(`Árbitro ID ${referee.id} desactivado.`);
      }).catch(error => showToast(error.message));
      return;
    }
    const removeImage = event.target.closest('[data-remove-team-image]');
    if (removeImage) {
      const team = data.teams.find(item => item.id === removeImage.dataset.removeTeamImage);
      if (team && window.confirm(`¿Quitar la imagen de ${team.name}?`)) { team.imageData = ''; saveData('Imagen quitada.'); }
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
      return;
    }
    const deleteTeam = event.target.closest('[data-delete-team]');
    if (deleteTeam) {
      const team = data.teams.find(item => item.id === deleteTeam.dataset.deleteTeam);
      if (!team || !window.confirm(`¿Eliminar a ${team.name}? También se eliminarán sus partidos y marcadores.`)) return;
      data.teams = data.teams.filter(item => item.id !== team.id);
      data.matches = data.matches.filter(match => match.teamA !== team.id && match.teamB !== team.id);
      saveData('Equipo y sus partidos eliminados.');
    }
  });

  document.addEventListener('change', async event => {
    if (event.target.id === 'ref-match-select') { selectedMatchId = event.target.value; renderReferee(); return; }
    if (event.target.name === 'category' && event.target.closest('#add-match-form')) {
      updateMatchTeamOptions();
      applyConfiguredMatchFormat(event.target.value);
      return;
    }
    const changedGroup = event.target.closest('[data-group-team]');
    if (changedGroup) {
      const assignment = adminGroupAssignments.find(item => String(item.teamId) === changedGroup.dataset.groupTeam);
      if (assignment) assignment.groupName = changedGroup.value;
      else {
        const team = data.teams.find(item => String(item.id) === changedGroup.dataset.groupTeam);
        if (team) adminGroupAssignments.push({ teamId: team.id, teamName: team.name, category: team.category, groupName: changedGroup.value });
      }
      renderAdminGroups();
      return;
    }
    if (event.target.name === 'ageCategory' || event.target.name === 'branch') {
      if (event.target.closest('#group-config-form')) { populateGroupConfigForm(selectedGroupCategory(), groupConfigFor(selectedGroupCategory())); return; }
    }
    if (event.target.matches('[data-group-participant]')) {
      $('#group-team-count').value = String(selectedParticipantIds().length);
      renderAdminGroups();
      return;
    }
    if (event.target.matches('#group-config-form [name="groupCount"]')) { renderAdminGroups(); return; }
    if (event.target.matches('#tournament-setup-form [name="setsCount"]')) { syncPointFields($('#tournament-setup-form'), '#setup-set-targets', 'setup'); return; }
    if (event.target.matches('#add-match-form [name="setsCount"]')) { syncPointFields($('#add-match-form'), '#match-set-targets', ''); return; }
    if (event.target.matches('[data-admin-match] [data-field="setsCount"]')) {
      const row = event.target.closest('[data-admin-match]');
      const match = data.matches.find(item => item.id === row.dataset.adminMatch);
      if (match && match.sets.length) { event.target.value = String(match.setsCount || 3); showToast('No puedes cambiar el formato después de iniciar el marcador.'); return; }
      if (match) { match.setsCount = Number(event.target.value); saveData('Formato del partido actualizado.'); }
      return;
    }
    if (event.target.matches('[data-team-image]')) {
      const team = data.teams.find(item => item.id === event.target.dataset.teamImage);
      const file = event.target.files?.[0];
      if (!team || !file) return;
      try {
        team.imageData = await imageFileToDataUrl(file);
        await saveData('Imagen del equipo actualizada.');
      } catch (error) { showToast(error.message || 'No se pudo procesar la imagen.'); }
      return;
    }
    const field = event.target.closest('[data-admin-match][data-field], [data-admin-match] [data-field]');
    if (!field) return;
    const row = field.closest('[data-admin-match]');
    const match = data.matches.find(item => item.id === row.dataset.adminMatch);
    if (!match) return;
    if (field.dataset.field === 'status') {
      if (field.value === 'auto') match.statusOverride = false;
      else { match.status = field.value; match.statusOverride = true; }
    } else if (/^pointsSet[1-5]$/.test(field.dataset.field)) {
      const index = Number(field.dataset.field.slice(-1)) - 1;
      match.pointsPerSet = match.pointsPerSet || [25, 25, 15, 25, 25];
      match.pointsPerSet[index] = Number(field.value);
    } else if (field.dataset.field === 'durationMinutes') match.durationMinutes = Number(field.value);
    else match[field.dataset.field] = field.value;
    saveData('Programación actualizada.');
  });

  document.addEventListener('submit', async event => {
    if (event.target.id === 'auth-form') { event.preventDefault(); submitAuth(event.target); return; }
    if (event.target.id === 'tournament-setup-form') { event.preventDefault(); submitTournamentSetup(event.target); return; }
    if (event.target.id === 'add-match-form') {
      event.preventDefault();
      const form = new FormData(event.target);
      if (form.get('teamA') === form.get('teamB')) { showToast('Elige dos equipos diferentes.'); return; }
      const setsCount = Number(form.get('setsCount') || 3);
      const pointsPerSet = Array.from({ length: setsCount }, (_, index) => Number(form.get(`pointsSet${index + 1}`)));
      data.matches.push({ id: `m-${Date.now()}`, teamA: form.get('teamA'), teamB: form.get('teamB'), category: form.get('category'), court: String(form.get('court')).trim(), date: form.get('date'), time: form.get('time'), round: form.get('round'), durationMinutes: Number(form.get('durationMinutes')), setsCount, pointsPerSet, status: 'scheduled', statusOverride: false, sets: [] });
      event.target.reset();
      event.target.elements.time.value = '14:00';
      event.target.elements.date.value = data.tournamentSettings?.days?.[0] || '';
      updateMatchTeamOptions();
      applyConfiguredMatchFormat(event.target.elements.category.value);
      saveData('Partido agregado a la jornada.');
      return;
    }
    if (event.target.id === 'add-team-form') {
      event.preventDefault();
      const form = new FormData(event.target);
      const input = event.target.elements.name;
      const name = input.value.trim();
      if (!name) return;
      let imageData = '';
      try {
        const file = form.get('image');
        if (file?.size) imageData = await imageFileToDataUrl(file);
      } catch (error) { showToast(error.message || 'No se pudo procesar la imagen.'); return; }
      data.teams.push({ id: `team-${Date.now()}`, name, category: form.get('category'), imageData });
      event.target.reset();
      saveData('Equipo agregado al torneo.');
    }
  });

  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('#auth-modal').hidden) closeAuth(); });

  async function start() {
    try {
      const configResponse = await fetch('/api/config', { cache: 'no-store' });
      if (configResponse.ok) testMode = Boolean((await configResponse.json()).testMode);
      $('#test-access').hidden = !testMode;
      $$('.nav-lock').forEach(lock => { lock.hidden = testMode; });
      const response = await fetch('/api/data', { cache: 'no-store' });
      if (!response.ok) throw new Error('API no disponible');
      data = await response.json();
      apiMode = true;
      const session = await fetch('/api/me', { credentials: 'same-origin' });
      if (session.ok) { const me = await session.json(); authRole = me.role; authName = me.name || ''; }
      if (authRole === 'admin' && data.setupComplete) await loadAdminGroups();
      if ('EventSource' in window) {
        const events = new EventSource('/api/events');
        events.onmessage = event => {
          try {
            const update = JSON.parse(event.data);
            if (update.data?.teams && update.data?.matches) {
              data = update.data;
              if (!data.setupComplete && authRole === 'referee') { authRole = null; authName = ''; }
              renderAll();
              if (!data.setupComplete && activeView === 'referee') setView('public');
            }
          } catch (_) { /* Ignore an incomplete event and wait for the next update. */ }
        };
      }
    } catch (_) {
      apiMode = false;
      $('#test-access').hidden = true;
    }
    renderAll();
  }
  start();
})();

