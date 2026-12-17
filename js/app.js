import { BudgetDatabase } from './db.js';
import {
  eurosToCents, centsToEuros, formatEuroIT, readFileAsCP1252,
  parseCategDat, parseBasedataDat, parseBudFile,
  exportCategDat, exportBasedataDat, exportYearBudFile
} from './budParser.js';
import { DriveSyncManager } from './driveSync.js';
import { NotionSyncManager } from './notionSync.js';
import { APP_MODULES } from './modules/registry.js';
import { FamilyPlansDatabase, PLANS_DRIVE_FILENAME } from './modules/plansDb.js';
import { FamilyPlansModule } from './modules/familyPlansModule.js';

const db = new BudgetDatabase();
const plansDb = new FamilyPlansDatabase();
const drive = new DriveSyncManager();
const notion = new NotionSyncManager();
let plansModule = null;

let currentModule = 'budget';
let currentView = 'day';
let currentDate = new Date().toISOString().slice(0, 10);
let txMode = 'out'; // 'out' | 'in' | 'xfer'
let selectedTxId = null;
let selectedVisIds = new Set();
let lastComputeRows = [];
let computeSortKey = 'expenseCents';
let computeSortAsc = false;
let chartMonthly = null;
let chartCategories = null;

const $ = (id) => document.getElementById(id);

function showToast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), ms);
}

function addDays(dateISO, delta) {
  const [y, m, d] = dateISO.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function getItalianWeekday(dateISO) {
  const [y, m, d] = dateISO.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const name = dt.toLocaleDateString('it-IT', { weekday: 'long' });
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function renderModuleSwitcher() {
  const sw = $('moduleSwitcher');
  if (!sw) return;
  sw.innerHTML = APP_MODULES.map(m => `
    <button type="button" class="module-pill ${m.id === currentModule ? 'active' : ''}" data-module="${m.id}" title="${m.subtitle}">
      <span>${m.icon}</span><span>${m.name}</span>
    </button>
  `).join('');
  sw.querySelectorAll('.module-pill').forEach(btn => {
    btn.addEventListener('click', () => switchModule(btn.dataset.module));
  });
}

function renderNavTabsForModule(mod) {
  const nav = $('navTabs');
  if (!nav || !mod) return;
  nav.innerHTML = mod.views.map(v => `
    <button class="nav-tab ${v.id === currentView ? 'active' : ''}" data-view="${v.id}">
      ${v.label}${v.kbd ? ` <kbd>${v.kbd}</kbd>` : ''}
    </button>
  `).join('');
  nav.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
}

function switchModule(moduleId, targetView = null) {
  const mod = APP_MODULES.find(m => m.id === moduleId) || APP_MODULES[0];
  currentModule = mod.id;
  if ($('activeModuleBadge')) $('activeModuleBadge').textContent = mod.name;
  if ($('btnShowShortcuts')) $('btnShowShortcuts').style.display = mod.id === 'budget' ? '' : 'none';
  renderModuleSwitcher();
  const nextView = targetView && mod.views.some(v => v.id === targetView) ? targetView : mod.defaultView;
  renderNavTabsForModule(mod);
  switchView(nextView);
  if (window.location.hash !== `#${mod.id}`) {
    history.replaceState(null, '', `#${mod.id}`);
  }
}

function switchView(viewName) {
  currentView = viewName;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${viewName}`));
  document.querySelectorAll('.nav-tab').forEach(b => b.classList.toggle('active', b.dataset.view === viewName));
  if (viewName === 'compute') runCompute();
  if (viewName === 'base') renderBaseAccounts();
  if (viewName === 'plans' && plansModule) plansModule.render();
}

function setTxMode(mode) {
  txMode = mode;
  $('pillOut').className = 'radio-pill' + (mode === 'out' ? ' active-out' : '');
  $('pillIn').className = 'radio-pill' + (mode === 'in' ? ' active-in' : '');
  $('pillXfer').className = 'radio-pill' + (mode === 'xfer' ? ' active-xfer' : '');
  $('rowOutAcc').style.display = (mode === 'out' || mode === 'xfer') ? 'grid' : 'none';
  $('rowInAcc').style.display = (mode === 'in' || mode === 'xfer') ? 'grid' : 'none';
}

function populateSelects({ resetDefaults = false } = {}) {
  const accs = db.getAccounts();
  const cats = db.getCategories();

  const contantiAcc = accs.find(a => /contant/i.test(a.name)) || accs[0] || null;
  const defaultAccVal = contantiAcc ? String(contantiAcc.id) : '0';

  const fillAcc = (sel, { includeAll = false, allLabel = 'Tutte le risorse', allAtEnd = false, defaultToContanti = false } = {}) => {
    const prev = (resetDefaults && defaultToContanti) ? '' : sel.value;
    sel.innerHTML = '';
    const appendAll = () => {
      const opt = document.createElement('option');
      opt.value = '0';
      opt.textContent = allLabel;
      sel.appendChild(opt);
    };
    if (includeAll && !allAtEnd) appendAll();
    for (const a of accs) {
      const opt = document.createElement('option');
      opt.value = String(a.id);
      opt.textContent = `${a.id} - ${a.name}`;
      sel.appendChild(opt);
    }
    if (includeAll && allAtEnd) appendAll();

    if (prev && [...sel.options].some(o => o.value === prev)) {
      sel.value = prev;
    } else if (defaultToContanti && contantiAcc) {
      sel.value = defaultAccVal;
    }
  };

  fillAcc($('txFromAcc'), { defaultToContanti: true });
  fillAcc($('txToAcc'), { defaultToContanti: true });
  fillAcc($('dayMetricAcc'), { includeAll: true, allLabel: 'Globale (Tutte le risorse)', allAtEnd: true, defaultToContanti: true });
  fillAcc($('cmpAcc'), { includeAll: true, allLabel: 'Tutte le risorse' });

  const dl = $('categoryDatalist');
  dl.innerHTML = cats.map(c => `<option value="${c.replace(/"/g, '&quot;')}"></option>`).join('');

  const cmpCat = $('cmpCat');
  const prevCat = cmpCat.value;
  cmpCat.innerHTML = '<option value="">Tutte le categorie</option>' +
    cats.map(c => `<option value="${c.replace(/"/g, '&quot;')}">${c}</option>`).join('');
  if (prevCat) cmpCat.value = prevCat;
}

function updateStatusBadge() {
  const s = db.getStats();
  const dot = s.txCount > 0 ? 'ok' : 'warn';
  const label = s.txCount > 0
    ? `${s.txCount.toLocaleString('it-IT')} mov. (${s.minDate?.slice(0,4)}–${s.maxDate?.slice(0,4)})`
    : 'DB vuoto — importa .BUD';
  $('dbStatusBadge').innerHTML = `<span class="status-dot ${dot}"></span>${label}`;
}

function renderDayView() {
  $('dayPicker').value = currentDate;
  $('txOutDate').value = currentDate;
  $('txInDate').value = currentDate;
  $('weekdayLabel').textContent = getItalianWeekday(currentDate);

  const note = db.getDayNote(currentDate);
  $('dayNoteIndicator').textContent = note ? '📝 Presenti note per questo giorno' : '';

  const accs = db.getAccounts();
  const accMap = new Map(accs.map(a => [a.id, a]));
  const metricAccId = parseInt($('dayMetricAcc').value || '0', 10);
  const metrics = db.computePeriodMetrics(currentDate, metricAccId);

  const metricKey = $('dayMetricType').value;
  const metricValCents = metrics[metricKey] ?? 0;
  const resEl = $('dayMetricResult');
  resEl.value = centsToEuros(metricValCents);
  resEl.classList.toggle('pos', metricValCents > 0);
  resEl.classList.toggle('neg', metricValCents < 0);

  // Lista movimenti filtrata per visibilità risorse
  const allDayTxs = db.getDayTransactions(currentDate);
  const visibleTxs = allDayTxs.filter(t => {
    const aid = t.amount_cents < 0 ? t.from_account_id : t.to_account_id;
    const acc = accMap.get(aid);
    return !acc || acc.visible === 1;
  });

  const tbody = $('dayTxBody');
  tbody.innerHTML = '';
  if (visibleTxs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:20px;">Nessun movimento visibile in questa data.</td></tr>';
  } else {
    for (const t of visibleTxs) {
      const aid = t.amount_cents < 0 ? t.from_account_id : t.to_account_id;
      const accName = accMap.get(aid)?.name || `#${aid}`;
      const tr = document.createElement('tr');
      tr.dataset.txId = String(t.id);
      if (selectedTxId === t.id) tr.classList.add('selected');
      const isXfer = t.from_account_id > 0 && t.to_account_id > 0;
      const linkBadge = t.receipt_url ? ` <a href="${t.receipt_url}" target="_blank" title="Apri documento Drive">📎</a>` : '';
      tr.innerHTML = `
        <td>${accName}${isXfer ? ' <span title="Giroconto">🔁</span>' : ''}</td>
        <td class="num ${t.amount_cents >= 0 ? 'pos' : 'neg'}">${t.amount_cents >= 0 ? '+' : ''}${formatEuroIT(t.amount_cents)}</td>
        <td>${escapeHtml(t.description)}${linkBadge}</td>
        <td>${escapeHtml(t.category)}</td>
      `;
      tr.addEventListener('click', () => {
        selectedTxId = t.id;
        tbody.querySelectorAll('tr').forEach(r => r.classList.remove('selected'));
        tr.classList.add('selected');
      });
      tr.addEventListener('dblclick', () => copyTxToForm(t));
      tbody.appendChild(tr);
    }
  }
  $('dayTxCount').textContent = `${visibleTxs.length} / ${allDayTxs.length} movimenti`;

  // Visibilità risorse
  const visList = $('visList');
  visList.innerHTML = '';
  for (const a of accs) {
    const div = document.createElement('div');
    div.className = 'vis-item' + (a.visible ? '' : ' hidden-acc');
    const checked = selectedVisIds.has(a.id) ? 'checked' : '';
    div.innerHTML = `<input type="checkbox" ${checked} /><span>${a.id}. ${escapeHtml(a.name)}</span>`;
    div.addEventListener('click', (e) => {
      if (e.target.tagName !== 'INPUT') {
        const cb = div.querySelector('input');
        cb.checked = !cb.checked;
      }
      const cb = div.querySelector('input');
      if (cb.checked) selectedVisIds.add(a.id);
      else selectedVisIds.delete(a.id);
    });
    visList.appendChild(div);
  }
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function getSelectedTxObject() {
  if (!selectedTxId) return null;
  return db.getDayTransactions(currentDate).find(t => t.id === selectedTxId) || null;
}

function copyTxToForm(t) {
  if (!t) return;
  if (t.from_account_id > 0 && t.to_account_id > 0) {
    setTxMode('xfer');
    $('txFromAcc').value = String(t.from_account_id);
    $('txToAcc').value = String(t.to_account_id);
  } else if (t.amount_cents < 0) {
    setTxMode('out');
    $('txFromAcc').value = String(t.from_account_id);
  } else {
    setTxMode('in');
    $('txToAcc').value = String(t.to_account_id);
  }
  $('txAmount').value = centsToEuros(Math.abs(t.amount_cents));
  $('txDesc').value = t.description;
  $('txCategory').value = t.category;
  $('txReceiptUrl').value = t.receipt_url || '';
  $('txAmount').focus();
  $('txAmount').select();
}

function clearTxForm() {
  $('txAmount').value = '';
  $('txDesc').value = '';
  $('txCategory').value = '';
  $('txReceiptUrl').value = '';
  $('txOutDate').value = currentDate;
  $('txInDate').value = currentDate;
  $('txAmount').focus();
}

async function handleWriteTx() {
  try {
    const cents = eurosToCents($('txAmount').value);
    const fromAccountId = (txMode === 'out' || txMode === 'xfer') ? parseInt($('txFromAcc').value, 10) : 0;
    const toAccountId = (txMode === 'in' || txMode === 'xfer') ? parseInt($('txToAcc').value, 10) : 0;
    await db.addTransaction({
      amountCents: cents,
      description: $('txDesc').value,
      category: $('txCategory').value,
      fromAccountId,
      toAccountId,
      outDate: $('txOutDate').value || currentDate,
      inDate: $('txInDate').value || currentDate,
      receiptUrl: $('txReceiptUrl').value.trim()
    });
    populateSelects();
    updateStatusBadge();
    renderDayView();
    clearTxForm();
    showToast('✅ Movimento salvato nel database SQLite.');
  } catch (e) {
    showToast('⚠️ ' + e.message, 4500);
  }
}

async function handleDeleteSelectedTx(skipConfirm = false) {
  const tx = getSelectedTxObject();
  if (!tx) { showToast('Seleziona prima un movimento dalla lista.'); return; }
  if (!skipConfirm && !confirm(`Cancellare "${tx.description}" (${formatEuroIT(tx.amount_cents)})?`)) return;
  await db.deleteTransaction(tx.id);
  selectedTxId = null;
  updateStatusBadge();
  renderDayView();
  showToast('🗑️ Movimento eliminato.');
}

async function applyVisibilityAction(action) {
  const accs = db.getAccounts();
  let visibleIds = [];
  if (action === 'F5') { // selezionate non visibili
    visibleIds = accs.filter(a => a.visible && !selectedVisIds.has(a.id)).map(a => a.id);
  } else if (action === 'F6') { // solo selezionate non visibili
    visibleIds = accs.filter(a => !selectedVisIds.has(a.id)).map(a => a.id);
  } else if (action === 'F7') { // selezionate visibili
    visibleIds = accs.filter(a => a.visible || selectedVisIds.has(a.id)).map(a => a.id);
  } else if (action === 'F8') { // solo selezionate visibili
    visibleIds = accs.filter(a => selectedVisIds.has(a.id)).map(a => a.id);
  } else { // F9 tutte visibili
    visibleIds = accs.map(a => a.id);
  }
  await db.setAccountsVisibility(visibleIds);
  renderDayView();
}

// --- CALCOLI & GRAFICI ---
function runCompute() {
  const fromDate = $('cmpFrom').value || '2026-01-01';
  const toDate = $('cmpTo').value || '2026-12-31';
  const accountId = parseInt($('cmpAcc').value || '0', 10);
  const category = $('cmpCat').value || '';
  const search = $('cmpSearch').value || '';

  const res = db.runComputeQuery({ fromDate, toDate, accountId, category, search });
  lastComputeRows = res.rows;

  $('cmpTotInc').textContent = formatEuroIT(res.totalIncomeCents);
  $('cmpTotExp').textContent = formatEuroIT(res.totalExpenseCents);
  $('cmpTotGain').textContent = formatEuroIT(res.totalGainCents);
  $('cmpTotGain').className = 'kpi-val ' + (res.totalGainCents >= 0 ? 'pos' : 'neg');
  $('cmpTotCount').textContent = res.matchedTransactions.length.toLocaleString('it-IT');

  renderComputeTable();
  renderCharts(res);
}

function renderComputeTable() {
  const hideZero = $('cmpHideZeroGain').checked;
  let rows = hideZero ? lastComputeRows.filter(r => r.gainCents !== 0) : [...lastComputeRows];
  rows.sort((a, b) => {
    const va = a[computeSortKey], vb = b[computeSortKey];
    const cmp = typeof va === 'string' ? va.localeCompare(vb, 'it') : (va - vb);
    return computeSortAsc ? cmp : -cmp;
  });

  const tbody = $('cmpBody');
  tbody.innerHTML = rows.map(r => `
    <tr>
      <td>${escapeHtml(r.accountName)}</td>
      <td>${escapeHtml(r.category)}</td>
      <td class="num ${r.gainCents >= 0 ? 'pos' : 'neg'}">${formatEuroIT(r.gainCents)}</td>
      <td class="num pos">${formatEuroIT(r.incomeCents)}</td>
      <td class="num neg">${formatEuroIT(r.expenseCents)}</td>
      <td class="num" style="color:var(--muted)">${r.count}</td>
    </tr>
  `).join('') || '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:20px;">Nessun dato nel periodo selezionato.</td></tr>';
}

function renderCharts(res) {
  if (!window.Chart) return;
  const ctxM = $('chartMonthly').getContext('2d');
  if (chartMonthly) chartMonthly.destroy();
  chartMonthly = new Chart(ctxM, {
    type: 'bar',
    data: {
      labels: res.monthly.map(m => m.ym),
      datasets: [
        { label: 'Entrate (€)', data: res.monthly.map(m => +(m.incomeCents / 100).toFixed(2)), backgroundColor: 'rgba(16,185,129,0.75)' },
        { label: 'Uscite (€)', data: res.monthly.map(m => +(m.expenseCents / 100).toFixed(2)), backgroundColor: 'rgba(239,68,68,0.75)' }
      ]
    },
    options: {
      responsive: true,
      plugins: { legend: { labels: { color: '#cbd5e1' } } },
      scales: {
        x: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(51,65,85,0.35)' } },
        y: { ticks: { color: '#94a3b8' }, grid: { color: 'rgba(51,65,85,0.35)' } }
      }
    }
  });

  const topExp = [...res.rows].filter(r => r.expenseCents > 0).sort((a, b) => b.expenseCents - a.expenseCents).slice(0, 8);
  const ctxC = $('chartCategories').getContext('2d');
  if (chartCategories) chartCategories.destroy();
  chartCategories = new Chart(ctxC, {
    type: 'doughnut',
    data: {
      labels: topExp.map(r => r.category),
      datasets: [{
        data: topExp.map(r => +(r.expenseCents / 100).toFixed(2)),
        backgroundColor: ['#3b82f6', '#ef4444', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16']
      }]
    },
    options: {
      responsive: true,
      plugins: { legend: { position: 'right', labels: { color: '#cbd5e1', boxWidth: 12 } } }
    }
  });
}

// --- DATI DI BASE ---
function renderBaseAccounts() {
  const accs = db.getAccounts();
  const tbody = $('baseAccBody');
  tbody.innerHTML = '';
  for (const a of accs) {
    const m = db.computePeriodMetrics('2026-12-31', a.id);
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${a.id}</td>
      <td><b>${escapeHtml(a.name)}</b></td>
      <td>${a.closed_date ? 'Chiuso (' + a.closed_date + ')' : 'Attivo'}</td>
      <td class="num ${m.saldoFinAnno >= 0 ? 'pos' : 'neg'}">${formatEuroIT(m.saldoFinAnno)}</td>
    `;
    tr.addEventListener('click', () => {
      $('baseFormTitle').textContent = `✏️ Modifica Risorsa #${a.id}`;
      $('baseAccId').value = String(a.id);
      $('baseAccName').value = a.name;
      $('baseAccOpen').value = a.opened_date || '';
      $('baseAccClose').value = a.closed_date || '';
      $('baseAccNotes').value = a.notes || '';
      const yr = parseInt($('baseSnapYear').value || '2026', 10);
      $('baseSnapAmount').value = centsToEuros(db.getAccountOpeningBalanceForYear(a.id, yr));
    });
    tbody.appendChild(tr);
  }
}

// --- IMPORT / EXPORT & DRIVE ---
async function handleImportBudFolder(files) {
  const log = $('importLog');
  log.textContent = `Analisi di ${files.length} file in corso...\n`;
  let basedataFile = null;
  let categFile = null;
  const budFiles = [];

  for (const f of files) {
    // Ignora la sottocartella budback
    const rel = (f.webkitRelativePath || f.name).toLowerCase();
    if (rel.includes('/budback') || rel.includes('\\budback')) continue;
    const base = f.name.toLowerCase();
    if (base === 'basedata.dat') basedataFile = f;
    else if (base === 'categ.dat') categFile = f;
    else if (/^\d{4}\.bud$/.test(base)) budFiles.push(f);
  }

  if (!basedataFile) {
    log.textContent += '❌ File basedata.dat non trovato nella cartella selezionata.';
    return;
  }

  const accounts = parseBasedataDat(await readFileAsCP1252(basedataFile));
  const categories = categFile ? parseCategDat(await readFileAsCP1252(categFile)) : [];
  budFiles.sort((a, b) => a.name.localeCompare(b.name));

  const allTxs = [];
  const allNotes = [];
  let totalErrors = 0;

  for (const bf of budFiles) {
    const parsed = parseBudFile(await readFileAsCP1252(bf));
    allTxs.push(...parsed.transactions);
    allNotes.push(...parsed.dailyNotes);
    totalErrors += parsed.errors.length;
  }

  log.textContent += `Trovati: ${accounts.length} conti, ${categories.length} categorie, ${budFiles.length} file .bud.\n`;
  log.textContent += `Movimenti: ${allTxs.length.toLocaleString('it-IT')} | Giorni con note: ${allNotes.length} | Errori: ${totalErrors}\n`;
  log.textContent += 'Scrittura nel database SQLite...';

  await db.importLegacyBundle({ accounts, categories, transactions: allTxs, dailyNotes: allNotes });
  populateSelects({ resetDefaults: true });
  updateStatusBadge();
  const s = db.getStats();
  if (s.maxDate) currentDate = s.maxDate > '2026-12-31' ? '2026-12-07' : s.maxDate;
  renderDayView();
  log.textContent += '\n✅ Importazione completata con successo! Database SQLite salvato localmente.';
  showToast(`✅ Importati ${allTxs.length.toLocaleString('it-IT')} movimenti (0 errori)!`);
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- SCORCIATOIE DA TASTIERA (COMPATIBILI CON BUDGET_2023) ---
function setupKeyboardShortcuts() {
  window.addEventListener('keydown', (e) => {
    const modCtrl = e.ctrlKey && !e.metaKey;
    const modAlt = e.altKey && !e.metaKey;
    const key = e.key.toLowerCase();

    // Modali
    if (key === 'escape') {
      if ($('modalNotes').classList.contains('open')) { $('modalNotes').classList.remove('open'); return; }
      if ($('modalShortcuts').classList.contains('open')) { $('modalShortcuts').classList.remove('open'); return; }
    }

    if (currentView === 'day') {
      if (modCtrl && key === 'k') { e.preventDefault(); switchView('compute'); return; }
      if ((modCtrl || modAlt) && key === 'e') { e.preventDefault(); setTxMode('in'); $('txAmount').focus(); return; }
      if ((modCtrl || modAlt) && key === 'r') { e.preventDefault(); setTxMode('out'); $('txAmount').focus(); return; }
      if (modCtrl && key === 'd') { e.preventDefault(); $('txAmount').focus(); return; }
      if ((modCtrl || modAlt) && key === 'q') { e.preventDefault(); $('txToAcc').focus(); return; }
      if (modAlt && key === 'w') { e.preventDefault(); $('txFromAcc').focus(); return; }
      if (modCtrl && key === 's') { e.preventDefault(); handleWriteTx(); return; }
      if (modCtrl && key === 'a' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
        e.preventDefault(); clearTxForm(); return;
      }
      if (modCtrl && key === 'f') { e.preventDefault(); $('dayTxTable').focus(); return; }
      if (modCtrl && key === 'g') { e.preventDefault(); $('dayPicker').focus(); return; }
      if (modAlt && key === 'n') { e.preventDefault(); openNotesModal(); return; }
      if (modAlt && key === 't') { e.preventDefault(); $('visList').scrollIntoView({ behavior: 'smooth' }); return; }
      if (modCtrl && e.key === 'ArrowUp') { e.preventDefault(); currentDate = addDays(currentDate, -1); renderDayView(); return; }
      if (modCtrl && e.key === 'ArrowDown') { e.preventDefault(); currentDate = addDays(currentDate, 1); renderDayView(); return; }
      if (modCtrl && e.key === 'Delete') { e.preventDefault(); handleDeleteSelectedTx(); return; }
      if (modCtrl && modAlt && e.key === 'Enter') {
        e.preventDefault();
        const tx = getSelectedTxObject();
        if (tx) { copyTxToForm(tx); handleDeleteSelectedTx(true); }
        return;
      }
      if (modCtrl && !modAlt && e.key === 'Enter') {
        e.preventDefault();
        copyTxToForm(getSelectedTxObject());
        return;
      }
      // F1-F4 conversione Lire <-> Euro
      if (e.key === 'F1') { e.preventDefault(); const v = parseFloat($('txAmount').value.replace(',', '.')); if (!isNaN(v)) $('txAmount').value = (v / 1936.27).toFixed(2); return; }
      if (e.key === 'F2') { e.preventDefault(); const v = parseFloat($('txAmount').value.replace(',', '.')); if (!isNaN(v)) $('txAmount').value = (v * 1936.27).toFixed(0); return; }
      if (e.key === 'F3') { e.preventDefault(); const v = parseFloat($('dayMetricResult').value.replace(',', '.')); if (!isNaN(v)) $('dayMetricResult').value = (v / 1936.27).toFixed(2); return; }
      if (e.key === 'F4') { e.preventDefault(); const v = parseFloat($('dayMetricResult').value.replace(',', '.')); if (!isNaN(v)) $('dayMetricResult').value = (v * 1936.27).toFixed(0); return; }
      if (['F5', 'F6', 'F7', 'F8', 'F9'].includes(e.key)) { e.preventDefault(); applyVisibilityAction(e.key); return; }
    } else if (currentView === 'compute') {
      if (modAlt && key === 'w') { e.preventDefault(); runCompute(); return; }
      if (modCtrl && key === 'd') { e.preventDefault(); $('cmpFrom').focus(); return; }
      if (modCtrl && key === 'a' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); $('cmpTo').focus(); return; }
      const fSort = { F1: 'accountName', F2: 'category', F3: 'gainCents', F4: 'incomeCents', F5: 'expenseCents' };
      if (fSort[e.key]) {
        e.preventDefault();
        if (computeSortKey === fSort[e.key]) computeSortAsc = !computeSortAsc;
        else { computeSortKey = fSort[e.key]; computeSortAsc = false; }
        renderComputeTable();
      }
    }
  });
}

function openNotesModal() {
  $('modalNotesTitle').textContent = `📝 Note del Giorno — ${currentDate}`;
  $('modalNotesText').value = db.getDayNote(currentDate);
  $('modalNotes').classList.add('open');
  $('modalNotesText').focus();
}

// --- BOOTSTRAP ---
async function main() {
  // Orologio live
  setInterval(() => {
    $('liveClock').textContent = new Date().toLocaleTimeString('it-IT');
  }, 1000);

  // Navigazione modulare iniziale (supporta bookmark #plans o #budget)
  const initialHash = (window.location.hash || '').replace('#', '');
  const startMod = APP_MODULES.some(m => m.id === initialHash) ? initialHash : 'budget';
  switchModule(startMod);

  // Modali
  $('btnShowShortcuts').addEventListener('click', () => $('modalShortcuts').classList.add('open'));
  $('btnCloseShortcuts').addEventListener('click', () => $('modalShortcuts').classList.remove('open'));
  $('btnDayNotes').addEventListener('click', openNotesModal);
  $('btnCloseNotes').addEventListener('click', () => $('modalNotes').classList.remove('open'));
  $('btnSaveNotes').addEventListener('click', async () => {
    await db.saveDayNote(currentDate, $('modalNotesText').value);
    $('modalNotes').classList.remove('open');
    renderDayView();
    showToast('📝 Note salvate.');
  });

  // Form movimento
  ['pillOut', 'pillIn', 'pillXfer'].forEach(id => {
    $(id).addEventListener('click', () => setTxMode($(id).dataset.mode));
  });
  setTxMode('out');
  $('btnWriteTx').addEventListener('click', handleWriteTx);
  $('btnClearTx').addEventListener('click', clearTxForm);

  // Navigazione giorno
  $('btnPrevDay').addEventListener('click', () => { currentDate = addDays(currentDate, -1); renderDayView(); });
  $('btnNextDay').addEventListener('click', () => { currentDate = addDays(currentDate, 1); renderDayView(); });
  $('btnGoToday').addEventListener('click', () => { currentDate = new Date().toISOString().slice(0, 10); renderDayView(); });
  $('dayPicker').addEventListener('change', (e) => { if (e.target.value) { currentDate = e.target.value; renderDayView(); } });
  $('dayMetricAcc').addEventListener('change', renderDayView);
  $('dayMetricType').addEventListener('change', renderDayView);

  $('btnCopyTx').addEventListener('click', () => copyTxToForm(getSelectedTxObject()));
  $('btnReplaceTx').addEventListener('click', () => {
    const tx = getSelectedTxObject();
    if (tx) { copyTxToForm(tx); handleDeleteSelectedTx(true); }
  });
  $('btnDeleteTx').addEventListener('click', () => handleDeleteSelectedTx(false));
  $('btnPushTxNotion').addEventListener('click', async () => {
    const tx = getSelectedTxObject();
    if (!tx) { showToast('Seleziona prima un movimento dalla lista.'); return; }
    try {
      const aid = tx.amount_cents < 0 ? tx.from_account_id : tx.to_account_id;
      const accName = db.getAccounts().find(a => a.id === aid)?.name || `#${aid}`;
      await notion.pushTransactionToPaymentsDb(tx, accName, { googleAccessToken: drive.accessToken });
      showToast('📤 Movimento inviato su Notion (Pagamenti, Scadenze & Documenti)!');
    } catch (e) { showToast('⚠️ ' + e.message, 5000); }
  });

  // Visibilità F5-F9
  $('btnVisF5').addEventListener('click', () => applyVisibilityAction('F5'));
  $('btnVisF6').addEventListener('click', () => applyVisibilityAction('F6'));
  $('btnVisF7').addEventListener('click', () => applyVisibilityAction('F7'));
  $('btnVisF8').addEventListener('click', () => applyVisibilityAction('F8'));
  $('btnVisF9').addEventListener('click', () => applyVisibilityAction('F9'));

  // Calcoli
  $('cmpFrom').value = '2026-01-01';
  $('cmpTo').value = '2026-12-31';
  $('btnRunCompute').addEventListener('click', runCompute);
  $('btnClearCompute').addEventListener('click', () => {
    $('cmpAcc').value = '0'; $('cmpCat').value = ''; $('cmpSearch').value = ''; runCompute();
  });
  $('btnPreset2026').addEventListener('click', () => { $('cmpFrom').value = '2026-01-01'; $('cmpTo').value = '2026-12-31'; runCompute(); });
  $('btnPreset2025').addEventListener('click', () => { $('cmpFrom').value = '2025-01-01'; $('cmpTo').value = '2025-12-31'; runCompute(); });
  $('btnPresetAll').addEventListener('click', () => { $('cmpFrom').value = '2001-01-01'; $('cmpTo').value = '2026-12-31'; runCompute(); });
  $('cmpHideZeroGain').addEventListener('change', renderComputeTable);
  document.querySelectorAll('#view-compute th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const k = th.dataset.sort;
      if (computeSortKey === k) computeSortAsc = !computeSortAsc;
      else { computeSortKey = k; computeSortAsc = false; }
      renderComputeTable();
    });
  });

  // Dati di Base
  $('btnNewAcc').addEventListener('click', () => {
    $('baseFormTitle').textContent = '➕ Nuova Risorsa';
    $('baseAccId').value = ''; $('baseAccName').value = ''; $('baseAccOpen').value = ''; $('baseAccClose').value = ''; $('baseAccNotes').value = '';
  });
  $('btnSaveAcc').addEventListener('click', async () => {
    const id = $('baseAccId').value ? parseInt($('baseAccId').value, 10) : null;
    const name = $('baseAccName').value.trim();
    if (!name) { showToast('Inserisci il nome della risorsa.'); return; }
    await db.upsertAccount({ id, name, openedDate: $('baseAccOpen').value, closedDate: $('baseAccClose').value, notes: $('baseAccNotes').value });
    populateSelects(); renderBaseAccounts(); renderDayView();
    showToast('✅ Risorsa salvata.');
  });
  $('btnDelAcc').addEventListener('click', async () => {
    const id = parseInt($('baseAccId').value || '0', 10);
    if (!id) return;
    try {
      await db.deleteAccount(id);
      populateSelects(); renderBaseAccounts(); renderDayView();
      showToast('🗑️ Risorsa eliminata.');
    } catch (e) { showToast('⚠️ ' + e.message, 4500); }
  });
  $('btnSaveSnap').addEventListener('click', async () => {
    const id = parseInt($('baseAccId').value || '0', 10);
    const yr = parseInt($('baseSnapYear').value || '2026', 10);
    if (!id) { showToast('Seleziona prima una risorsa dalla tabella.'); return; }
    await db.setYearlyOpeningBalance(id, yr, eurosToCents($('baseSnapAmount').value));
    renderBaseAccounts(); renderDayView();
    showToast(`✅ Saldo inizio ${yr} aggiornato.`);
  });

  // Import/Export
  $('inputImportBudFolder').addEventListener('change', (e) => {
    if (e.target.files?.length) handleImportBudFolder(e.target.files);
  });
  $('inputImportSqlite').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const buf = new Uint8Array(await f.arrayBuffer());
    await db.loadFromBytes(buf);
    populateSelects({ resetDefaults: true }); updateStatusBadge(); renderDayView();
    showToast('✅ Database SQLite caricato!');
  });
  $('btnExportSqlite').addEventListener('click', () => {
    const bytes = db.exportBytes();
    downloadBlob(new Blob([bytes], { type: 'application/x-sqlite3' }), 'family_budget.sqlite');
    showToast('⬇️ File family_budget.sqlite scaricato.');
  });
  $('btnExportPlansSqlite')?.addEventListener('click', () => {
    const bytes = plansDb.exportBytes();
    downloadBlob(new Blob([bytes], { type: 'application/x-sqlite3' }), PLANS_DRIVE_FILENAME);
    showToast(`⬇️ File ${PLANS_DRIVE_FILENAME} scaricato.`);
  });
  $('inputImportPlansSqlite')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const buf = new Uint8Array(await f.arrayBuffer());
    await plansDb.loadFromBytes(buf);
    if (plansModule) plansModule.render();
    showToast(`✅ ${PLANS_DRIVE_FILENAME} caricato!`);
  });
  $('btnExportLegacy2026').addEventListener('click', () => {
    const accs = db.getAccounts().map(a => ({ id: a.id, name: a.name, openedDate: a.opened_date, closedDate: a.closed_date, notes: a.notes }));
    const snaps = db.getAllYearlySnapshotsMap();
    const txs = db.getAllTransactionsForExport().map(t => ({
      date: t.date, seq: t.seq, amountCents: t.amount_cents, description: t.description,
      category: t.category, fromAccountId: t.from_account_id, toAccountId: t.to_account_id,
      linkedDate: t.linked_date, linkedSeq: t.linked_seq
    }));
    const notes = db.getAllNotesMap();
    const yr = parseInt(currentDate.slice(0, 4), 10);
    downloadBlob(new Blob([exportYearBudFile(yr, txs, notes)], { type: 'text/plain;charset=windows-1252' }), `${yr}.bud`);
    downloadBlob(new Blob([exportBasedataDat(accs, snaps)], { type: 'text/plain;charset=windows-1252' }), 'basedata.dat');
    downloadBlob(new Blob([exportCategDat(db.getCategories())], { type: 'text/plain;charset=windows-1252' }), 'Categ.dat');
    showToast(`📤 Esportati ${yr}.bud, basedata.dat e Categ.dat!`);
  });

  // Google Drive Sync UI
  $('drvClientId').value = drive.clientId;
  $('drvFolderId').value = drive.folderId;
  $('drvFileName').value = drive.dbFileName;

  $('btnSaveDriveCfg').addEventListener('click', () => {
    drive.saveConfig({
      clientId: $('drvClientId').value,
      folderId: $('drvFolderId').value,
      dbFileName: $('drvFileName').value
    });
    showToast('✅ Configurazione Google Drive salvata.');
  });
  $('btnDriveLogin').addEventListener('click', async () => {
    drive.saveConfig({ clientId: $('drvClientId').value, folderId: $('drvFolderId').value, dbFileName: $('drvFileName').value });
    try {
      const info = await drive.signIn();
      $('driveAuthStatus').textContent = `✅ Connesso come ${info.email || 'utente Google'}`;
      $('btnDriveLogout').style.display = 'inline-flex';
      $('btnDrivePull').disabled = false;
      $('btnDrivePush').disabled = false;
      if ($('btnSyncPlansPull')) $('btnSyncPlansPull').disabled = false;
      if ($('btnSyncPlansPush')) $('btnSyncPlansPush').disabled = false;
      if (plansModule) plansModule.onDriveAuthChanged();
      showToast('🔐 Autenticato! Caricamento dati da Drive...');
      // Scarica automaticamente sia il Bilancio sia i Conti Famiglia da Drive al login
      try {
        const res = await drive.downloadDb();
        if (res) {
          await db.loadFromBytes(res.bytes);
          populateSelects({ resetDefaults: true }); updateStatusBadge(); renderDayView();
          showToast(`⬇️ Database caricato da Drive (aggiornato: ${new Date(res.meta.modifiedTime).toLocaleString('it-IT')})`);
        } else {
          showToast('🔐 Autenticato su Google Drive (nessun DB salvato ancora nella cartella).');
        }
        if (plansModule) await plansModule.pullFromDrive({ silent: true });
      } catch (pullErr) {
        showToast('🔐 Autenticato, ma errore nel caricamento DB: ' + pullErr.message, 5000);
      }
    } catch (e) { showToast('⚠️ ' + e.message, 5000); }
  });
  $('btnDriveLogout').addEventListener('click', () => {
    drive.signOut();
    $('driveAuthStatus').textContent = 'Disconnesso da Google Drive.';
    $('btnDriveLogout').style.display = 'none';
    $('btnDrivePull').disabled = true;
    $('btnDrivePush').disabled = true;
    if ($('btnSyncPlansPull')) $('btnSyncPlansPull').disabled = true;
    if ($('btnSyncPlansPush')) $('btnSyncPlansPush').disabled = true;
    if (plansModule) plansModule.onDriveAuthChanged();
  });
  $('btnSyncPlansPull')?.addEventListener('click', () => plansModule?.pullFromDrive());
  $('btnSyncPlansPush')?.addEventListener('click', () => plansModule?.pushToDrive());
  $('btnDrivePull').addEventListener('click', async () => {
    try {
      const res = await drive.downloadDb();
      if (!res) { showToast('Nessun family_budget.sqlite ancora presente nella cartella Drive.'); return; }
      await db.loadFromBytes(res.bytes);
      populateSelects({ resetDefaults: true }); updateStatusBadge(); renderDayView();
      showToast(`⬇️ Database caricato da Drive (aggiornato: ${new Date(res.meta.modifiedTime).toLocaleString('it-IT')})`);
    } catch (e) { showToast('⚠️ ' + e.message, 5000); }
  });
  $('btnDrivePush').addEventListener('click', async () => {
    try {
      const bytes = db.exportBytes();
      const res = await drive.uploadDb(bytes);
      let saved = false;
      let baseMsg = '⬆️ Database salvato su Google Drive in sicurezza!';
      if (res.conflict) {
        const force = confirm(
          `⚠️ CONFLITTO RILEVATO!\nQualcuno ha modificato ${drive.dbFileName} su Google Drive (${res.remoteModifiedTime}) dopo il tuo ultimo download.\n\nClicca ANNULLA per ricaricare prima da Drive, oppure OK per sovrascrivere forzatamente.`
        );
        if (force) {
          await drive.uploadDb(bytes, { force: true });
          saved = true;
          baseMsg = '⬆️ Database salvato su Drive (sovrascrittura confermata).';
        }
      } else {
        saved = true;
      }

      if (saved) {
        if (notion.autoSyncOnDrivePush && notion.isConfigured({ googleAccessToken: drive.accessToken })) {
          try {
            const yr = parseInt(currentDate.slice(0, 4), 10) || new Date().getFullYear();
            await notion.syncSummarySnapshot(db, yr, { googleAccessToken: drive.accessToken });
            showToast(`${baseMsg} + 🔄 Bilancio Notion aggiornato!`, 4200);
          } catch (ne) {
            showToast(`${baseMsg} (Notion non aggiornato: ${ne.message})`, 5500);
          }
        } else {
          showToast(baseMsg);
        }
      }
    } catch (e) { showToast('⚠️ ' + e.message, 5000); }
  });

  // Notion Sync UI
  $('notionProxyBase').value = notion.proxyBase;
  $('notionToken').value = notion.token;
  $('notionSummaryId').value = notion.summaryPageId;
  $('notionPaymentsDb').value = notion.paymentsDbId;
  $('notionAutoSync').checked = notion.autoSyncOnDrivePush;
  const readNotionCfg = () => ({
    proxyBase: $('notionProxyBase').value,
    token: $('notionToken').value,
    summaryPageId: $('notionSummaryId').value,
    paymentsDbId: $('notionPaymentsDb').value,
    autoSyncOnDrivePush: $('notionAutoSync').checked
  });
  $('btnSaveNotionCfg').addEventListener('click', () => {
    notion.saveConfig(readNotionCfg());
    showToast('✅ Configurazione Notion salvata.');
  });
  $('notionAutoSync').addEventListener('change', () => {
    notion.saveConfig({ autoSyncOnDrivePush: $('notionAutoSync').checked });
  });
  $('btnNotionSyncSummary').addEventListener('click', async () => {
    notion.saveConfig(readNotionCfg());
    try {
      const yr = parseInt(currentDate.slice(0, 4), 10);
      await notion.syncSummarySnapshot(db, yr, { googleAccessToken: drive.accessToken });
      showToast(`🔄 Bilancio ${yr} aggiornato su Notion!`);
    } catch (e) { showToast('⚠️ ' + e.message, 5500); }
  });

  // Init SQLite (Bilancio + Conti Famiglia su DB separati)
  try {
    await db.init();
    await plansDb.init(db.SQL);
    await plansDb.autoGenerateDueCharges();

    plansModule = new FamilyPlansModule({
      plansDb,
      budgetDb: db,
      drive,
      showToast,
      onBudgetChanged: () => {
        populateSelects();
        updateStatusBadge();
        renderDayView();
      }
    });
    plansModule.mount($('view-plans'));

    populateSelects();
    updateStatusBadge();
    renderDayView();
    setupKeyboardShortcuts();
  } catch (e) {
    $('dbStatusBadge').textContent = 'Errore inizializzazione DB';
    showToast('❌ ' + e.message, 6000);
  }
}

main();
