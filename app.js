import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const cfg = window.DPZ_INVENTORY_CONFIG || {};
if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
  document.body.innerHTML = '<div style="padding:30px;font-family:sans-serif"><h2>Configurazione Supabase mancante</h2><p>Controlla il file config.js.</p></div>';
  throw new Error('Configurazione Supabase mancante');
}

const sessionStorageAdapter = {
  getItem: key => window.sessionStorage.getItem(key),
  setItem: (key, value) => window.sessionStorage.setItem(key, value),
  removeItem: key => window.sessionStorage.removeItem(key)
};

const db = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
  auth: {
    persistSession: true,
    storage: sessionStorageAdapter,
    autoRefreshToken: true,
    detectSessionInUrl: true
  },
  realtime: { params: { eventsPerSecond: 10 } }
});

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const todayISO = () => new Date().toISOString().slice(0, 10);
const tomorrowISO = () => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); };
const fmtDate = v => v ? new Date(v + (String(v).length === 10 ? 'T12:00:00' : '')).toLocaleDateString('it-IT', {weekday:'short', day:'2-digit', month:'2-digit'}) : '—';
const fmtDateTime = v => v ? new Date(v).toLocaleString('it-IT', {day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit'}) : '—';
const fmtLastModified = v => v ? new Date(v).toLocaleString('it-IT', {day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit'}) : '—';
const qty = v => Number(v || 0).toLocaleString('it-IT', {maximumFractionDigits:3});
const slugify = value => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || `reparto-${Date.now()}`;

const priorityLabels = {urgent:'Urgente', high:'Alta', normal:'Normale', planned:'Programmata'};
const statusLabels = {open:'Da acquistare', partial:'Parziale', completed:'Completata', cancelled:'Annullata'};
const movementLabels = {consume:'Scarico', restock:'Carico', count:'Inventario', adjust:'Rettifica'};
const movementIcons = {consume:'−', restock:'+', count:'✓', adjust:'↔'};
const catalogTitles = {
  units:'Unità di misura',
  categories:'Categorie',
  locations:'Luoghi di acquisto',
  departments:'Reparti',
  thresholds:'Soglie predefinite'
};

const state = {
  user:null,
  access:null,
  realtimeChannel:null,
  role:null,
  activeArea:null,
  department:null,
  departments:[],
  categories:[],
  locations:[],
  units:[],
  thresholds:[],
  products:[],
  requests:[],
  movements:[],
  layoutSections:[],
  layoutDishes:[],
  layoutLinks:[],
  inventoryDraft:new Map(),
  inventoryDirty:new Set(),
  inventoryAutoSaveTimers:new Map(),
  inventorySaving:new Set(),
  selectedRequestProduct:null,
  selectedPurchaseRequest:null,
  editingProduct:null,
  editingDepartmentProduct:null,
  batchRequestSelection:new Map(),
  editingCatalog:null,
  collapsed:new Set(),
  loading:false
};

function toast(message, timeout = 2600) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), timeout);
}

function setLoading(button, on) {
  if (!button) return;
  button.disabled = on;
  button.classList.toggle('loading', on);
}

function setSyncStatus(status, label = '') {
  const el = $('#syncStatus');
  if (!el) return;
  el.className = `sync-status ${status}`;
  el.textContent = label || ({online:'Online', syncing:'Sincronizzazione…', offline:'Offline'}[status] || status);
}

async function refreshAfterResume() {
  if (!state.user || document.hidden) return;
  setSyncStatus('syncing');
  await loadData();
  if (navigator.onLine) setSyncStatus('online');
}

function showView(id) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === id));
}

function activatePanel(prefix, key) {
  $$(`[data-${prefix}-tab]`).forEach(b => b.classList.toggle('active', b.dataset[`${prefix}Tab`] === key));
  const map = prefix === 'dept'
    ? {inventory:'deptInventoryPanel', request:'deptRequestPanel', requests:'deptRequestsPanel'}
    : {dashboard:'ownerDashboardPanel', shopping:'ownerShoppingPanel', products:'ownerProductsPanel', settings:'ownerSettingsPanel', history:'ownerHistoryPanel'};
  Object.values(map).forEach(id => $('#' + id)?.classList.toggle('active', id === map[key]));
}

function activeItems(items) { return items.filter(item => item.active !== false); }
function getDept(slug) { return state.departments.find(d => d.slug === slug); }
function productLink(product, deptId) { return (product.departments || []).find(x => x.department_id === deptId); }
function remaining(r) {
  if (r.requested_qty === null || r.requested_qty === undefined) return null;
  return Math.max(0, Number(r.requested_qty) - Number(r.purchased_qty || 0));
}
function isOpen(r) {
  return ['open', 'partial'].includes(r.status) && (r.requested_qty == null || remaining(r) > 0);
}
function nextSortOrder(items) { return (items.reduce((m, i) => Math.max(m, Number(i.sort_order || 0)), 0) || 0) + 1; }

function wholeQuantity(value, minimum = 1) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return minimum;
  return Math.max(minimum, Math.round(parsed));
}

function inventoryQuantity(value, minimum = 0) {
  const parsed = Number(String(value).replace(',', '.'));
  if (!Number.isFinite(parsed)) return minimum;
  return Math.max(minimum, Math.round(parsed * 1000) / 1000);
}

function packageContent(p) {
  const amount = Number(p?.package_content_quantity || 0);
  const unitName = p?.content_unit_ref?.name || '';
  if (!(amount > 0) || !unitName) return null;
  return {amount, unitName};
}

function singularUnit(unit) {
  const key = String(unit || '').trim().toLowerCase();
  const map = {
    pezzi:'pezzo', confezioni:'confezione', pacchi:'pacco', buste:'busta',
    scatole:'scatola', cartoni:'cartone', cassette:'cassetta', casse:'cassa',
    bottiglie:'bottiglia', lattine:'lattina', vasetti:'vasetto', barattoli:'barattolo',
    sacchi:'sacco', litri:'litro'
  };
  return map[key] || unit || 'unità';
}

function packageDescription(p, inventoryCount = null) {
  const content = packageContent(p);
  if (!content) return '';
  const base = `${qty(content.amount)} ${content.unitName} per ${singularUnit(p.unit)}`;
  if (inventoryCount === null || inventoryCount === undefined) return base;
  return `${base} · totale ${qty(Number(inventoryCount || 0) * content.amount)} ${content.unitName}`;
}

function packageEquivalent(p, inventoryCount) {
  const content = packageContent(p);
  if (!content) return '';
  return `${qty(Number(inventoryCount || 0) * content.amount)} ${content.unitName}`;
}

async function init() {
  bindStaticEvents();
  const { data: { session } } = await db.auth.getSession();
  if (session?.user) await enterAuthenticatedApp(session.user);
  else showLogin();
  db.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT' || !session?.user) showLogin();
  });
}

function showLogin(message = '') {
  state.user = null;
  state.access = null;
  state.role = null;
  state.activeArea = null;
  state.department = null;
  $('#app').classList.add('hidden');
  $('#loginScreen').classList.remove('hidden');
  $('#loginError').textContent = message;
  $('#loginError').classList.toggle('hidden', !message);
  setTimeout(() => $('#loginEmail')?.focus(), 80);
}

async function submitLogin(e) {
  e.preventDefault();
  const btn = $('#loginBtn');
  setLoading(btn, true);
  $('#loginError').classList.add('hidden');
  const username = $('#loginEmail').value.trim().toLowerCase();
  const email = username === 'staff' ? 'staff@dpz17.it' : username;
  const password = $('#loginPassword').value;
  const { data, error } = await db.auth.signInWithPassword({email, password});
  setLoading(btn, false);
  if (error) {
    $('#loginError').textContent = 'Utente/email o password non corretti.';
    $('#loginError').classList.remove('hidden');
    return;
  }
  await enterAuthenticatedApp(data.user);
}

async function enterAuthenticatedApp(user) {
  const { data:storedAccess, error } = await db.from('inventory_user_access')
    .select('role,department_id,department:inventory_departments(id,slug,name)')
    .eq('user_id', user.id)
    .maybeSingle();
  const normalizedEmail = String(user.email || '').trim().toLowerCase();
  const fallbackAccess = normalizedEmail === 'dnlbarbieri87@gmail.com'
    ? {role:'owner', department_id:null, department:null}
    : normalizedEmail === 'staff@dpz17.it'
      ? {role:'staff', department_id:null, department:null}
      : null;
  const access = storedAccess || fallbackAccess;
  if ((error && !fallbackAccess) || !access) {
    await db.auth.signOut();
    showLogin('Account non abilitato all’inventario. Controlla gli accessi in Supabase.');
    return;
  }
  state.user = user;
  state.access = access;
  state.role = access.role;
  state.activeArea = null;
  state.department = null;
  $('#loginScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#currentUserText').textContent = access.role === 'staff' ? 'staff' : (user.email || '');
  $('#ownerRoleCard').classList.toggle('hidden', access.role !== 'owner');
  $('#changeAreaBtn').classList.add('hidden');
  $('#roleSubtitle').textContent = access.role === 'owner' ? 'Accesso Proprietario — scegli area' : 'Accesso Staff — scegli reparto';
  await loadData();
  subscribeRealtime();
  showView('roleView');
}

async function logout() {
  if (state.realtimeChannel) {
    await db.removeChannel(state.realtimeChannel);
    state.realtimeChannel = null;
  }
  await db.auth.signOut();
  $('#loginPassword').value = '';
  showLogin();
}

async function loadData() {
  try {
    state.loading = true;
    const [deps, cats, locs, units, thresholds, products, requests, movements, layoutSections, layoutDishes, layoutLinks] = await Promise.all([
      db.from('inventory_departments').select('*').order('sort_order').order('name'),
      db.from('inventory_categories').select('*').order('sort_order').order('name'),
      db.from('inventory_purchase_locations').select('*').order('sort_order').order('name'),
      db.from('inventory_units').select('*').order('sort_order').order('name'),
      db.from('inventory_threshold_presets').select('*').order('sort_order').order('value'),
      db.from('inventory_products').select(`*,category:inventory_categories(id,name),location:inventory_purchase_locations(id,name),unit_ref:inventory_units!inventory_products_unit_id_fkey(id,name),content_unit_ref:inventory_units!inventory_products_package_content_unit_id_fkey(id,name),departments:inventory_product_departments(*,department:inventory_departments(id,slug,name,active))`).order('name'),
      db.from('inventory_requests').select(`*,product:inventory_products(id,name,unit,purchase_location_id,package_content_quantity,package_content_unit_id,location:inventory_purchase_locations(id,name),content_unit_ref:inventory_units!inventory_products_package_content_unit_id_fkey(id,name)),department:inventory_departments(id,slug,name)`).order('created_at', {ascending:false}),
      db.from('inventory_stock_movements').select(`*,product:inventory_products(id,name,unit,package_content_quantity,package_content_unit_id,content_unit_ref:inventory_units!inventory_products_package_content_unit_id_fkey(id,name)),department:inventory_departments(id,slug,name)`).order('created_at', {ascending:false}).limit(150),
      db.from('inventory_layout_sections').select('*').order('sort_order').order('name'),
      db.from('inventory_layout_dishes').select('*').order('sort_order').order('name'),
      db.from('inventory_layout_dish_products').select('*').order('sort_order')
    ]);
    const err = [deps, cats, locs, units, thresholds, products, requests, movements, layoutSections, layoutDishes, layoutLinks].find(x => x.error)?.error;
    if (err) throw err;
    state.departments = deps.data || [];
    state.categories = cats.data || [];
    state.locations = locs.data || [];
    state.units = units.data || [];
    state.thresholds = thresholds.data || [];
    state.products = products.data || [];
    state.requests = requests.data || [];
    state.movements = movements.data || [];
    state.layoutSections = layoutSections.data || [];
    state.layoutDishes = layoutDishes.data || [];
    state.layoutLinks = layoutLinks.data || [];
    syncInventoryDraft(false);
    populateFilters();
    renderRoleCards();
    if (state.role) renderCurrent();
  } catch (e) {
    console.error(e);
    toast('Errore collegamento Supabase: ' + e.message, 5000);
  } finally {
    state.loading = false;
  }
}

function subscribeRealtime() {
  if (state.realtimeChannel) db.removeChannel(state.realtimeChannel);
  const tables = [
    'inventory_product_departments', 'inventory_requests', 'inventory_products',
    'inventory_departments', 'inventory_categories', 'inventory_purchase_locations',
    'inventory_units', 'inventory_threshold_presets', 'inventory_daily_counts',
    'inventory_stock_movements', 'inventory_purchase_events',
    'inventory_layout_sections', 'inventory_layout_dishes', 'inventory_layout_dish_products'
  ];
  setSyncStatus(navigator.onLine ? 'syncing' : 'offline');
  let channel = db.channel(`dpz-inventory-v7-live-${state.user?.id || 'user'}`);
  tables.forEach(table => {
    channel = channel.on('postgres_changes', {event:'*', schema:'public', table}, debouncedReload);
  });
  state.realtimeChannel = channel.subscribe(status => {
    if (status === 'SUBSCRIBED') setSyncStatus('online');
    else if (['CHANNEL_ERROR','TIMED_OUT','CLOSED'].includes(status)) setSyncStatus('offline');
  });
}

let reloadTimer;
function debouncedReload() {
  setSyncStatus('syncing');
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    await loadData();
    if (navigator.onLine) setSyncStatus('online');
  }, 120);
}

function bindStaticEvents() {
  $$('.modal .close').forEach(btn => btn.onclick = e => {
    e.preventDefault();
    e.stopPropagation();
    btn.closest('dialog')?.close();
  });
  $('#loginForm').addEventListener('submit', submitLogin);
  $('#logoutBtn').onclick = logout;
  $('#changeAreaBtn').onclick = showAreaChooser;
  $('#togglePasswordBtn').onclick = () => {
    const el = $('#loginPassword');
    const visible = el.type === 'text';
    el.type = visible ? 'password' : 'text';
    $('#togglePasswordBtn').textContent = visible ? 'Mostra' : 'Nascondi';
  };
  $('#syncBtn').onclick = async () => {
    setLoading($('#syncBtn'), true);
    await loadData();
    setLoading($('#syncBtn'), false);
    toast('Dati aggiornati');
  };
  $$('[data-dept-tab]').forEach(b => b.onclick = () => {
    activatePanel('dept', b.dataset.deptTab);
    renderCurrent();
  });
  $$('[data-owner-tab]').forEach(b => b.onclick = () => {
    activatePanel('owner', b.dataset.ownerTab);
    renderCurrent();
  });
  ['deptSearch', 'deptCategoryFilter', 'deptStatusFilter', 'requestSearch', 'ownerProductSearch', 'ownerDeptFilter', 'shoppingLocationFilter', 'shoppingPriorityFilter', 'historyTypeFilter']
    .forEach(id => $('#' + id)?.addEventListener('input', renderCurrent));
  $('#ownerRoleCard').onclick = () => chooseArea('owner');
  $('#saveDailyBtn').onclick = saveDailySnapshot;
  $('#deptNewProductBtn').onclick = openDepartmentProductModal;
  $('#organizeInventoryBtn').onclick = openLayoutOrganizer;
  $('#addLayoutSectionBtn').onclick = addLayoutSection;
  $('#deptProductForm').addEventListener('submit', submitDepartmentProduct);
  $('#sendBatchRequestBtn').onclick = submitBatchRequests;
  $('#newProductBtn').onclick = () => openProductModal();
  $('#productHasPackageContent').onchange = togglePackageContentFields;
  $('#productUnit').onchange = updatePackageQuantityLabel;
  $('#purchaseForm').addEventListener('submit', submitPurchase);
  $('#productForm').addEventListener('submit', submitProduct);
  $('#catalogForm').addEventListener('submit', submitCatalogItem);
  $$('[data-step-target]').forEach(b => b.onclick = () => stepInput(b.dataset.stepTarget, Number(b.dataset.step)));
  window.addEventListener('online', () => { setSyncStatus('syncing'); subscribeRealtime(); refreshAfterResume(); });
  window.addEventListener('offline', () => setSyncStatus('offline'));
  window.addEventListener('focus', refreshAfterResume);
  document.addEventListener('visibilitychange', refreshAfterResume);
}

function stepInput(id, delta) {
  const el = $('#' + id);
  const step = Number(el.step || 1);
  el.value = Math.max(Number(el.min || 0), Number(el.value || 0) + delta * step);
}

function renderCurrent() {
  if (state.activeArea === 'owner') renderOwner();
  else if (state.department) renderDepartment();
}

function renderRoleCards() {
  const container = $('#departmentRoleCards');
  if (!container) return;
  const icons = {cucina:'🍳', pizzeria:'🍕', bancone:'🥤'};
  container.innerHTML = activeItems(state.departments).map(d => `
    <button class="role-card" data-dynamic-role="${esc(d.slug)}">
      <span>${icons[d.slug] || '📦'}</span>
      <b>${esc(d.name)}</b>
      <small>Inventario ${esc(d.name.toLowerCase())}</small>
    </button>`).join('');
  $$('[data-dynamic-role]').forEach(b => b.onclick = () => chooseArea(b.dataset.dynamicRole));
}

function chooseArea(area) {
  if (area === 'owner') {
    if (state.role !== 'owner') return toast('Area riservata al proprietario');
    state.activeArea = 'owner';
    state.department = null;
    $('#roleSubtitle').textContent = 'Dashboard Proprietario';
    showView('ownerView');
    activatePanel('owner', 'dashboard');
  } else {
    const dept = getDept(area);
    if (!dept || dept.active === false) return toast('Reparto non disponibile');
    state.activeArea = area;
    state.department = dept;
    syncInventoryDraft(true);
    $('#roleSubtitle').textContent = `Inventario ${dept.name}`;
    showView('departmentView');
    activatePanel('dept', 'inventory');
  }
  $('#changeAreaBtn').classList.remove('hidden');
  renderCurrent();
}

function showAreaChooser() {
  if (state.inventoryDirty.size && !confirm('Ci sono quantità ancora in salvataggio. Attendi un istante oppure premi Salva tutto ora. Vuoi uscire comunque?')) return;
  state.activeArea = null;
  state.department = null;
  state.inventoryDraft.clear();
  state.inventoryDirty.clear();
  $('#roleSubtitle').textContent = state.role === 'owner' ? 'Accesso Proprietario — scegli area' : 'Accesso Staff — scegli reparto';
  $('#changeAreaBtn').classList.add('hidden');
  showView('roleView');
}

function populateFilters() {
  const activeCats = activeItems(state.categories);
  const activeLocs = activeItems(state.locations);
  const activeDeps = activeItems(state.departments);
  const activeUnits = activeItems(state.units);
  const catOptions = '<option value="">Tutte le categorie</option>' + activeCats.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('#deptCategoryFilter').innerHTML = catOptions;
  $('#productCategory').innerHTML = state.categories.map(c => `<option value="${c.id}" ${c.active === false ? 'disabled' : ''}>${esc(c.name)}${c.active === false ? ' (disattivata)' : ''}</option>`).join('');
  $('#productLocation').innerHTML = state.locations.map(l => `<option value="${l.id}" ${l.active === false ? 'disabled' : ''}>${esc(l.name)}${l.active === false ? ' (disattivato)' : ''}</option>`).join('');
  const unitOptions = state.units.map(u => `<option value="${u.id}" ${u.active === false ? 'disabled' : ''}>${esc(u.name)}${u.active === false ? ' (disattivata)' : ''}</option>`).join('');
  $('#productUnit').innerHTML = unitOptions;
  $('#productPackageUnit').innerHTML = unitOptions;
  $('#deptProductUnit').innerHTML = unitOptions;
  $('#deptProductPackageUnit').innerHTML = unitOptions;
  $('#deptProductCategory').innerHTML = state.categories.map(c => `<option value="${c.id}" ${c.active === false ? 'disabled' : ''}>${esc(c.name)}${c.active === false ? ' (disattivata)' : ''}</option>`).join('');
  $('#deptProductLocation').innerHTML = state.locations.map(l => `<option value="${l.id}" ${l.active === false ? 'disabled' : ''}>${esc(l.name)}${l.active === false ? ' (disattivato)' : ''}</option>`).join('');
  $('#shoppingLocationFilter').innerHTML = '<option value="">Tutti i luoghi</option>' + activeLocs.map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join('');
  $('#ownerDeptFilter').innerHTML = '<option value="">Tutti i reparti</option>' + activeDeps.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
}

function deptProducts() {
  const deptId = state.department.id;
  return state.products.filter(p => p.active && productLink(p, deptId));
}

function renderDepartment() {
  const products = deptProducts();
  const openReq = state.requests.filter(r => r.department_id === state.department.id && isOpen(r));
  $('#deptProductCount').textContent = products.length;
  $('#deptLowCount').textContent = products.filter(p => {
    const l = productLink(p, state.department.id);
    return Number(l.stock) <= Number(l.min_threshold);
  }).length;
  $('#deptOpenRequests').textContent = openReq.length;
  renderInventory(products);
  renderRequestBuilder();
  renderDeptRequests();
  renderLastDaily();
}

function filteredDeptProducts(products) {
  const search = $('#deptSearch').value.trim().toLowerCase();
  const cat = $('#deptCategoryFilter').value;
  const status = $('#deptStatusFilter').value;
  return products.filter(p => {
    const link = productLink(p, state.department.id);
    const low = Number(link.stock) <= Number(link.min_threshold);
    return (!search || p.name.toLowerCase().includes(search)) && (!cat || p.category_id === cat) && (!status || (status === 'low' ? low : !low));
  });
}

function syncInventoryDraft(force = false) {
  if (!state.department) return;
  const valid = new Set();
  deptProducts().forEach(p => {
    const link = productLink(p, state.department.id);
    valid.add(p.id);
    if (force || !state.inventoryDirty.has(p.id) || !state.inventoryDraft.has(p.id)) {
      state.inventoryDraft.set(p.id, inventoryQuantity(link?.stock || 0, 0));
    }
  });
  [...state.inventoryDraft.keys()].forEach(id => { if (!valid.has(id)) state.inventoryDraft.delete(id); });
  [...state.inventoryDirty].forEach(id => { if (!valid.has(id)) state.inventoryDirty.delete(id); });
}

function draftQuantity(productId) {
  if (state.inventoryDraft.has(productId)) return state.inventoryDraft.get(productId);
  const p = state.products.find(x => x.id === productId);
  return inventoryQuantity(productLink(p, state.department.id)?.stock || 0, 0);
}

function setDraftQuantity(productId, value, autoSave = true) {
  const p = state.products.find(x => x.id === productId);
  const link = productLink(p, state.department.id);
  const amount = inventoryQuantity(value, 0);
  state.inventoryDraft.set(productId, amount);
  if (amount === inventoryQuantity(link?.stock || 0, 0)) state.inventoryDirty.delete(productId);
  else state.inventoryDirty.add(productId);
  renderInventory(deptProducts());
  if (autoSave && state.inventoryDirty.has(productId)) scheduleInventoryAutoSave(productId);
}

function adjustDraftQuantity(productId, delta) {
  setDraftQuantity(productId, draftQuantity(productId) + delta);
}

function sectionForDept() {
  if (!state.department) return [];
  return state.layoutSections
    .filter(s => s.department_id === state.department.id && s.active !== false)
    .sort((a,b) => Number(a.sort_order||0)-Number(b.sort_order||0) || a.name.localeCompare(b.name));
}

function dishesForSection(sectionId) {
  return state.layoutDishes
    .filter(d => d.section_id === sectionId && d.active !== false)
    .sort((a,b) => Number(a.sort_order||0)-Number(b.sort_order||0) || a.name.localeCompare(b.name));
}

function linkedProductIds(dishId) {
  return state.layoutLinks
    .filter(l => l.dish_id === dishId)
    .sort((a,b) => Number(a.sort_order||0)-Number(b.sort_order||0))
    .map(l => l.product_id);
}

function productIsLinkedInCurrentDept(productId) {
  const dishIds = new Set(state.layoutDishes.filter(d => d.department_id === state.department?.id).map(d => d.id));
  return state.layoutLinks.some(l => l.product_id === productId && dishIds.has(l.dish_id));
}

function updateLocalSavedStock(productId, quantity) {
  const p = state.products.find(x => x.id === productId);
  const link = p ? productLink(p, state.department?.id) : null;
  if (link) {
    const changed = inventoryQuantity(link.stock, 0) !== inventoryQuantity(quantity, 0);
    link.stock = quantity;
    if (changed) link.updated_at = new Date().toISOString();
  }
  state.inventoryDraft.set(productId, quantity);
  state.inventoryDirty.delete(productId);
}

function scheduleInventoryAutoSave(productId, delay = 700) {
  if (!state.department || !productId) return;
  const oldTimer = state.inventoryAutoSaveTimers.get(productId);
  if (oldTimer) clearTimeout(oldTimer);
  const deptId = state.department.id;
  const timer = setTimeout(() => saveInventoryProductNow(productId, deptId), delay);
  state.inventoryAutoSaveTimers.set(productId, timer);
}

async function saveInventoryProductNow(productId, departmentId) {
  state.inventoryAutoSaveTimers.delete(productId);
  if (!state.department || state.department.id !== departmentId) return;
  if (state.inventorySaving.has(productId)) {
    scheduleInventoryAutoSave(productId, 350);
    return;
  }

  const quantity = inventoryQuantity(state.inventoryDraft.get(productId), 0);
  state.inventorySaving.add(productId);
  setSyncStatus('syncing');

  const { error } = await db.rpc('inventory_save_daily_inventory', {
    p_department_id: departmentId,
    p_counts: [{product_id: productId, quantity}],
    p_counted_on: todayISO()
  });

  state.inventorySaving.delete(productId);

  if (error) {
    setSyncStatus(navigator.onLine ? 'online' : 'offline');
    state.inventoryDirty.add(productId);
    toast('Salvataggio automatico non riuscito: ' + error.message, 5000);
    renderInventory(deptProducts());
    return;
  }

  updateLocalSavedStock(productId, quantity);
  setSyncStatus(navigator.onLine ? 'online' : 'offline');
  renderInventory(deptProducts());
}

function renderInventory(products) {
  const allowed = new Map(filteredDeptProducts(products).map(p => [p.id,p]));
  const sections = sectionForDept();

  if (!sections.length) {
    const fallback = [...allowed.values()];
    $('#inventoryGroups').innerHTML = fallback.length
      ? `<section class="menu-section-block"><div class="menu-section-title"><span>Da sistemare</span><small>${fallback.length}</small></div><div class="category-content">${fallback.map(stockCard).join('')}</div></section>`
      : '<div class="empty">Nessun prodotto trovato.</div>';
  } else {
    let html = '';
    sections.forEach(section => {
      const dishes = dishesForSection(section.id);
      let sectionHtml = '';
      dishes.forEach(dish => {
        const dishProducts = linkedProductIds(dish.id).map(id => allowed.get(id)).filter(Boolean);
        if (!dishProducts.length) return;
        const collapseKey = `dish:${dish.id}`;
        const collapsed = state.collapsed.has(collapseKey);
        sectionHtml += `<div class="dish-block">
          <button class="dish-title" data-collapse="${esc(collapseKey)}">
            <span>${collapsed ? '▸' : '▾'} ${esc(dish.name)}</span>
            <small>${dishProducts.length}</small>
          </button>
          <div class="dish-products ${collapsed ? 'hidden' : ''}">${dishProducts.map(stockCard).join('')}</div>
        </div>`;
      });
      if (sectionHtml) {
        html += `<section class="menu-section-block">
          <div class="menu-section-title"><span>${esc(section.name)}</span></div>
          ${sectionHtml}
        </section>`;
      }
    });

    const unlinked = [...allowed.values()].filter(p => !productIsLinkedInCurrentDept(p.id));
    if (unlinked.length) {
      const collapseKey = 'dish:unsorted';
      const collapsed = state.collapsed.has(collapseKey);
      html += `<section class="menu-section-block unsorted-block">
        <div class="menu-section-title"><span>Da sistemare</span><small>${unlinked.length}</small></div>
        <div class="dish-products ${collapsed ? 'hidden' : ''}">${unlinked.map(stockCard).join('')}</div>
      </section>`;
    }
    $('#inventoryGroups').innerHTML = html || '<div class="empty">Nessun prodotto trovato.</div>';
  }

  $$('[data-collapse]').forEach(b => b.onclick = () => {
    const k = b.dataset.collapse;
    state.collapsed.has(k) ? state.collapsed.delete(k) : state.collapsed.add(k);
    renderInventory(products);
  });
  $$('[data-count-step]').forEach(b => b.onclick = () => adjustDraftQuantity(b.dataset.countStep, Number(b.dataset.delta)));
  $$('[data-count-input]').forEach(input => {
    input.oninput = () => setDraftQuantity(input.dataset.countInput, input.value);
    input.onchange = () => {
      setDraftQuantity(input.dataset.countInput, input.value, false);
      scheduleInventoryAutoSave(input.dataset.countInput, 120);
    };
  });
  $$('[data-edit-dept-product]').forEach(b => b.onclick = () => openDepartmentProductModal(b.dataset.editDeptProduct));
}

function stockCard(p) {
  const l = productLink(p, state.department.id);
  const current = draftQuantity(p.id);
  const low = Number(current) <= Number(l.min_threshold);
  const dirty = state.inventoryDirty.has(p.id);
  return `<div class="inventory-row ${low ? 'low' : ''} ${dirty ? 'dirty' : ''}">
    <div class="inventory-row-main">
      <b class="inventory-product-name">${esc(p.name)}</b>
      <span class="inventory-unit">${esc(p.unit)}</span>
    </div>
    <div class="inventory-row-controls">
      <button class="qty-mini" data-count-step="${p.id}" data-delta="-0.5" aria-label="Diminuisci">−</button>
      <input data-count-input="${p.id}" type="number" min="0" step="0.5" inputmode="decimal" value="${current}" aria-label="Quantità ${esc(p.name)}">
      <button class="qty-mini" data-count-step="${p.id}" data-delta="0.5" aria-label="Aumenta">+</button>
      <button class="edit-mini" data-edit-dept-product="${p.id}" type="button">Modifica</button>
    </div>
    <div class="inventory-row-meta">
      Ultimo: <b>${qty(l.stock)} ${esc(p.unit)}</b> · ${fmtLastModified(l.updated_at)}
      ${low ? '<span class="compact-low">Sotto soglia</span>' : ''}
      ${dirty ? '<span class="compact-saving">Salvataggio…</span>' : ''}
    </div>
  </div>`;
}


function renderRequestBuilder() {
  if (!state.department) return;
  const search = ($('#requestSearch')?.value || '').trim().toLowerCase();
  const products = deptProducts()
    .filter(p => !search || p.name.toLowerCase().includes(search))
    .sort((a,b) => a.name.localeCompare(b.name));

  $('#requestProductList').innerHTML = products.map(p => {
    const selected = state.batchRequestSelection.has(p.id);
    const savedQty = state.batchRequestSelection.get(p.id)?.qty ?? '';
    const l = productLink(p,state.department.id);
    return `<div class="request-select-row ${selected ? 'selected' : ''}">
      <label class="request-select-main">
        <input type="checkbox" data-request-select="${p.id}" ${selected ? 'checked' : ''}>
        <span><b>${esc(p.name)}</b><small>Disponibili: ${qty(l?.stock)} ${esc(p.unit)}</small></span>
      </label>
      <div class="request-select-qty ${selected ? '' : 'disabled'}">
        <input type="number" min="0.5" step="0.5" inputmode="decimal" data-request-batch-qty="${p.id}" value="${esc(savedQty)}" placeholder="Qtà">
        <span>${esc(p.unit)}</span>
      </div>
    </div>`;
  }).join('') || '<div class="empty">Nessun prodotto trovato.</div>';

  $$('[data-request-select]').forEach(ch => ch.onchange = () => {
    const id=ch.dataset.requestSelect;
    if(ch.checked) state.batchRequestSelection.set(id,{qty:''});
    else state.batchRequestSelection.delete(id);
    renderRequestBuilder();
  });
  $$('[data-request-batch-qty]').forEach(input => input.oninput = () => {
    const id=input.dataset.requestBatchQty;
    if(!state.batchRequestSelection.has(id)) return;
    state.batchRequestSelection.set(id,{qty:input.value});
  });

  const selectedCount=state.batchRequestSelection.size;
  $('#sendBatchRequestBtn').textContent = selectedCount
    ? `Invia ${selectedCount} richiest${selectedCount===1?'a':'e'}`
    : 'Invia richieste selezionate';
}

async function submitBatchRequests() {
  if (!state.department) return;
  if (!state.batchRequestSelection.size) return toast('Seleziona almeno un prodotto');

  const dueDate = $('#batchRequestDueDate').value || null;
  const commonNote = $('#batchRequestNote').value.trim() || null;
  const rows=[];

  for (const [productId, info] of state.batchRequestSelection.entries()) {
    const raw=String(info?.qty ?? '').trim();
    const amount=raw ? inventoryQuantity(raw,0) : null;
    if (raw && !(amount>0)) return toast('Controlla le quantità inserite');
    rows.push({
      product_id:productId,
      department_id:state.department.id,
      requested_qty:amount,
      due_date:dueDate,
      priority:'normal',
      status:'open',
      notes:commonNote
    });
  }

  const btn=$('#sendBatchRequestBtn');
  setLoading(btn,true);
  setSyncStatus('syncing');
  const {error}=await db.from('inventory_requests').insert(rows);
  setLoading(btn,false);
  if(error){
    setSyncStatus(navigator.onLine?'online':'offline');
    return toast(error.message,5000);
  }

  state.batchRequestSelection.clear();
  $('#batchRequestDueDate').value='';
  $('#batchRequestNote').value='';
  await loadData();
  setSyncStatus(navigator.onLine?'online':'offline');
  activatePanel('dept','requests');
  renderCurrent();
  toast(rows.length===1?'Richiesta inviata':`${rows.length} richieste inviate`);
}


function renderDeptRequests() {
  const rows = state.requests.filter(r => r.department_id === state.department.id);
  $('#deptRequestsList').innerHTML = rows.map(requestCard).join('') || '<div class="empty">Nessuna richiesta inviata.</div>';
  $$('[data-delete-request]').forEach(b => b.onclick = () => deleteRequest(b.dataset.deleteRequest));
}

function requestCard(r) {
  const hasQty = r.requested_qty !== null && r.requested_qty !== undefined;
  const requestedEquivalent = hasQty ? packageEquivalent(r.product, r.requested_qty) : '';
  const purchasedEquivalent = packageEquivalent(r.product, r.purchased_qty);
  const canDelete = Number(r.purchased_qty || 0) === 0 && r.status !== 'completed';
  return `<article class="request-card ${r.status === 'cancelled' ? 'cancelled' : ''}">
    <div class="request-top">
      <div><div class="request-title">${esc(r.product?.name)}</div><small class="muted">Creata ${fmtDateTime(r.created_at)}</small></div>
      <span class="priority ${r.priority}">${priorityLabels[r.priority]}</span>
    </div>
    <div class="request-details">
      <span>Richiesti<b>${hasQty ? `${qty(r.requested_qty)} ${esc(r.product?.unit)}` : 'Quantità non specificata'}</b>${requestedEquivalent ? `<small>${esc(requestedEquivalent)}</small>` : ''}</span>
      <span>Acquistati<b>${qty(r.purchased_qty)} ${esc(r.product?.unit)}</b>${purchasedEquivalent ? `<small>${esc(purchasedEquivalent)}</small>` : ''}</span>
      <span>Servono entro<b>${r.due_date ? fmtDate(r.due_date) : 'Non specificato'}</b></span>
      <span>Stato<b class="status-${r.status}">${statusLabels[r.status]}</b></span>
    </div>
    ${r.notes ? `<p class="muted">${esc(r.notes)}</p>` : ''}
    ${canDelete ? `<div class="request-actions"><button class="delete-request-btn" data-delete-request="${r.id}">Elimina definitivamente</button></div>` : ''}
  </article>`;
}

async function deleteRequest(id) {
  const r = state.requests.find(x => x.id === id);
  if (!r) return;
  if (Number(r.purchased_qty || 0) > 0) return toast('Non puoi eliminare una richiesta con acquisti registrati', 4500);
  if (!confirm(`Eliminare definitivamente la richiesta di ${r.product?.name || 'questo prodotto'}? Questa operazione non si può annullare.`)) return;
  setSyncStatus('syncing');
  const { error } = await db.rpc('inventory_delete_request', {p_request_id:id});
  if (error) return toast(error.message, 4500);
  await loadData();
  setSyncStatus('online');
  toast('Richiesta eliminata definitivamente');
}

async function renderLastDaily() {
  const { data } = await db.from('inventory_daily_counts').select('counted_on,created_at').eq('department_id', state.department.id).order('counted_on', {ascending:false}).limit(1);
  $('#lastDailyText').textContent = data?.length ? `Ultimo salvataggio: ${fmtDate(data[0].counted_on)}` : 'Inventario giornaliero non ancora salvato';
}

async function saveDailySnapshot() {
  const btn = $('#saveDailyBtn');
  state.inventoryAutoSaveTimers.forEach(timer => clearTimeout(timer));
  state.inventoryAutoSaveTimers.clear();
  $$('[data-count-input]').forEach(input => {
    const amount = inventoryQuantity(input.value, 0);
    state.inventoryDraft.set(input.dataset.countInput, amount);
  });
  const counts = deptProducts().map(p => ({product_id:p.id, quantity:draftQuantity(p.id)}));
  if (!counts.length) return toast('Non ci sono prodotti da salvare');
  setLoading(btn, true);
  setSyncStatus('syncing');
  const { error } = await db.rpc('inventory_save_daily_inventory', {
    p_department_id:state.department.id,
    p_counts:counts,
    p_counted_on:todayISO()
  });
  setLoading(btn, false);
  if (error) { setSyncStatus(navigator.onLine ? 'online' : 'offline'); return toast(error.message, 4500); }
  state.inventoryDirty.clear();
  await loadData();
  syncInventoryDraft(true);
  setSyncStatus('online');
  toast('Inventario di oggi salvato e sincronizzato');
  renderLastDaily();
}

function renderOwner() {
  renderOwnerDashboard();
  renderShopping();
  renderOwnerProducts();
  renderSettings();
  renderHistory();
}

function renderOwnerDashboard() {
  let low = 0;
  const deptRows = activeItems(state.departments).map(d => {
    const links = state.products.flatMap(p => (p.departments || []).filter(l => l.department_id === d.id).map(l => ({p, l})));
    const l = links.filter(x => Number(x.l.stock) <= Number(x.l.min_threshold)).length;
    low += l;
    const req = state.requests.filter(r => r.department_id === d.id && isOpen(r)).length;
    return {d, low:l, req};
  });
  const open = state.requests.filter(isOpen);
  const urgent = open.filter(r => r.priority === 'urgent' || (r.due_date && r.due_date <= todayISO()));
  const doneToday = state.requests.filter(r => r.status === 'completed' && String(r.updated_at).slice(0, 10) === todayISO()).length;
  $('#ownerLowCount').textContent = low;
  $('#ownerUrgentCount').textContent = urgent.length;
  $('#ownerOpenCount').textContent = open.length;
  $('#ownerDoneToday').textContent = doneToday;
  $('#urgentRequests').innerHTML = [...open].sort((a, b) => (a.due_date || '9999-12-31').localeCompare(b.due_date || '9999-12-31')).slice(0, 8).map(r => `<div class="dept-summary-row"><span><b>${esc(r.product?.name)}</b><small class="muted"> ${esc(r.department?.name)}</small></span><span class="priority ${r.priority}">${priorityLabels[r.priority]}</span><b>${fmtDate(r.due_date)}</b></div>`).join('') || '<div class="empty">Nessuna richiesta aperta.</div>';
  $('#departmentSummary').innerHTML = deptRows.map(x => `<div class="dept-summary-row"><b>${esc(x.d.name)}</b><span>${x.low} sotto soglia</span><span>${x.req} richieste</span></div>`).join('');
}

function renderShopping() {
  const locFilter = $('#shoppingLocationFilter').value;
  const prFilter = $('#shoppingPriorityFilter').value;
  const open = state.requests.filter(r => isOpen(r) && (!locFilter || r.product?.purchase_location_id === locFilter) && (!prFilter || r.priority === prFilter));
  const locations = new Map();
  open.forEach(r => {
    const loc = r.product?.location?.name || 'Luogo non impostato';
    if (!locations.has(loc)) locations.set(loc, new Map());
    const prods = locations.get(loc);
    const key = r.product_id;
    if (!prods.has(key)) prods.set(key, {product:r.product, rows:[]});
    prods.get(key).rows.push(r);
  });
  $('#shoppingGroups').innerHTML = [...locations.entries()].map(([loc, products]) => `<section class="shopping-location"><div class="shopping-location-head"><h3>${esc(loc)}</h3><b>${[...products.values()].reduce((n, g) => n + g.rows.length, 0)} richieste</b></div><div class="shopping-location-content">${[...products.values()].map(shoppingProduct).join('')}</div></section>`).join('') || '<div class="empty">Nessun prodotto da acquistare con questi filtri.</div>';
  $$('[data-purchase]').forEach(b => b.onclick = () => openPurchaseModal(b.dataset.purchase));
  $$('[data-owner-delete-request]').forEach(b => b.onclick = () => deleteRequest(b.dataset.ownerDeleteRequest));
}

function shoppingProduct(g) {
  const specifiedRows = g.rows.filter(r => r.requested_qty != null);
  const unspecifiedRows = g.rows.filter(r => r.requested_qty == null);
  const total = specifiedRows.reduce((s, r) => s + Number(remaining(r) || 0), 0);
  const totalEquivalent = total > 0 ? packageEquivalent(g.product, total) : '';
  const summary = unspecifiedRows.length
    ? `${specifiedRows.length ? qty(total)+' '+g.product.unit+' + ' : ''}${unspecifiedRows.length} senza quantità`
    : `${qty(total)} ${g.product.unit}`;

  return `<article class="shopping-item">
    <div class="shopping-product-head">
      <div><b>${esc(g.product.name)}</b><div class="muted">${g.rows.length > 1 ? 'Richieste accorpate, dettagli separati' : 'Una richiesta'}</div></div>
      <div class="shopping-total">${esc(summary)}${totalEquivalent ? `<small>${esc(totalEquivalent)}</small>` : ''}</div>
    </div>
    <div class="detail-lines">${g.rows.map(r => {
      const rem=remaining(r);
      const eq=rem==null?'':packageEquivalent(r.product,rem);
      return `<div class="shopping-line">
        <span><b>${esc(r.department?.name)}</b> · ${rem==null?'quantità da definire':`${qty(rem)} ${esc(r.product?.unit)}`}${eq?`<small>${esc(eq)}</small>`:''}</span>
        <span>${r.due_date?fmtDate(r.due_date):'Nessuna data'}</span>
        <span class="priority ${r.priority}">${priorityLabels[r.priority]}</span>
        <div class="shopping-buttons"><button class="buy-btn" data-purchase="${r.id}">Acquistato</button>${Number(r.purchased_qty || 0)===0?`<button class="delete-request-btn compact" data-owner-delete-request="${r.id}">Elimina</button>`:''}</div>
      </div>`;
    }).join('')}</div>
  </article>`;
}


function openPurchaseModal(id) {
  const r = state.requests.find(x => x.id === id);
  state.selectedPurchaseRequest = r;
  const rem = remaining(r);
  $('#purchaseRequestText').textContent = rem == null
    ? `${r.product.name} · ${r.department.name} · quantità richiesta non specificata`
    : `${r.product.name} · ${r.department.name} · mancano ${qty(rem)} ${r.product.unit}${packageEquivalent(r.product, rem) ? ' · equivalenti a ' + packageEquivalent(r.product, rem) : ''}`;
  if (rem == null) {
    $('#purchaseQty').removeAttribute('max');
    $('#purchaseQty').value = 1;
  } else {
    $('#purchaseQty').max = rem;
    $('#purchaseQty').value = rem;
  }
  $('#purchaseNote').value = '';
  $('#purchaseModal').showModal();
}

async function submitPurchase(e) {
  e.preventDefault();
  const r = state.selectedPurchaseRequest;
  const before = remaining(r);
  const entered = inventoryQuantity($('#purchaseQty').value, 0);
  const amount = before == null ? entered : Math.min(entered, before);
  if (!amount || amount <= 0) return;
  const { error } = await db.rpc('inventory_register_purchase', {p_request_id:r.id, p_quantity:amount, p_note:$('#purchaseNote').value.trim()});
  if (error) return toast(error.message, 4500);
  $('#purchaseModal').close();
  await loadData();
  toast(before == null || amount >= before ? 'Richiesta completata' : 'Acquisto parziale registrato');
}

function renderOwnerProducts() {
  const search = $('#ownerProductSearch').value.trim().toLowerCase();
  const deptId = $('#ownerDeptFilter').value;
  const rows = state.products.filter(p => (!search || p.name.toLowerCase().includes(search)) && (!deptId || (p.departments || []).some(l => l.department_id === deptId)));
  $('#ownerProductList').innerHTML = rows.map(p => `<article class="admin-product"><div class="admin-main"><b>${esc(p.name)} ${p.active ? '' : '(disattivato)'}</b><small>${esc(p.category?.name || 'Senza categoria')} · ${esc(p.location?.name || 'Luogo non impostato')} · ${esc(p.unit)}${packageDescription(p) ? ' · ' + esc(packageDescription(p)) : ''}</small><div class="dept-chips">${(p.departments || []).map(l => `<span class="dept-chip">${esc(l.department?.name)}: ${qty(l.stock)} / min ${qty(l.min_threshold)}</span>`).join('')}</div></div><div class="admin-actions"><button class="edit-btn" data-edit-product="${p.id}">Modifica</button><button class="disable-btn" data-toggle-product="${p.id}">${p.active ? 'Disattiva' : 'Riattiva'}</button></div></article>`).join('') || '<div class="empty">Nessun prodotto.</div>';
  $$('[data-edit-product]').forEach(b => b.onclick = () => openProductModal(b.dataset.editProduct));
  $$('[data-toggle-product]').forEach(b => b.onclick = () => toggleProduct(b.dataset.toggleProduct));
}

function thresholdOptions(currentValue, currentPresetId = null) {
  const selectable = state.thresholds.filter(t => t.active !== false || t.id === currentPresetId);
  const matched = currentPresetId
    ? selectable.find(t => t.id === currentPresetId)
    : selectable.find(t => Number(t.value) === Number(currentValue));
  const options = selectable.map(t => `<option value="${t.id}" ${matched?.id === t.id ? 'selected' : ''} ${t.active === false ? 'disabled' : ''}>${esc(t.name)} — ${qty(t.value)}${t.active === false ? ' (disattivata)' : ''}</option>`).join('');
  return `<option value="">Scegli soglia…</option>${options}<option value="custom" ${!matched && currentValue !== null && currentValue !== undefined ? 'selected' : ''}>Personalizzata…</option>`;
}

function departmentSelectorRow(d, link) {
  const threshold = link ? Number(link.min_threshold) : null;
  const presetId = link?.threshold_preset_id || null;
  const hasPreset = Boolean(presetId || state.thresholds.some(t => Number(t.value) === threshold));
  return `<div class="dept-choice" data-dept-row="${d.id}">
    <label class="dept-choice-main"><input type="checkbox" data-prod-dept="${d.id}" ${link ? 'checked' : ''}><span>${esc(d.name)}</span></label>
    <label class="threshold-label">Soglia minima
      <select data-prod-threshold="${d.id}" ${link ? '' : 'disabled'}>${thresholdOptions(threshold, presetId)}</select>
    </label>
    <label class="custom-threshold ${link && !hasPreset ? '' : 'hidden'}" data-custom-wrap="${d.id}">Valore personalizzato
      <input type="number" min="0" step="0.01" data-prod-custom-threshold="${d.id}" value="${threshold ?? 0}">
    </label>
  </div>`;
}

function updateDepartmentSummary() {
  const selected = state.departments.filter(d => $(`[data-prod-dept="${d.id}"]`)?.checked).map(d => d.name);
  $('#departmentDropdownSummary').textContent = selected.length ? selected.join(', ') : 'Seleziona uno o più reparti';
}

function bindDepartmentSelectors() {
  $$('[data-prod-dept]').forEach(check => {
    check.onchange = () => {
      const id = check.dataset.prodDept;
      const select = $(`[data-prod-threshold="${id}"]`);
      select.disabled = !check.checked;
      if (check.checked && !select.value) select.value = activeItems(state.thresholds)[0]?.id || 'custom';
      handleThresholdSelect(id);
      updateDepartmentSummary();
    };
  });
  $$('[data-prod-threshold]').forEach(select => {
    select.onchange = () => handleThresholdSelect(select.dataset.prodThreshold);
  });
  updateDepartmentSummary();
}

function handleThresholdSelect(id) {
  const select = $(`[data-prod-threshold="${id}"]`);
  const wrap = $(`[data-custom-wrap="${id}"]`);
  wrap.classList.toggle('hidden', select.value !== 'custom');
}

function updatePackageQuantityLabel() {
  const selectedUnit = state.units.find(u => u.id === $('#productUnit').value)?.name || 'unità';
  $('#packageQuantityLabel').firstChild.textContent = `Contenuto per ${selectedUnit}`;
}

function togglePackageContentFields() {
  const enabled = $('#productHasPackageContent').checked;
  $('#packageContentFields').classList.toggle('hidden', !enabled);
  $('#productPackageQuantity').required = enabled;
  $('#productPackageUnit').required = enabled;
  updatePackageQuantityLabel();
}

function openLayoutOrganizer() {
  if (!state.department) return toast('Entra prima in un reparto');
  renderLayoutOrganizer();
  $('#layoutOrganizerModal').showModal();
}

function currentDeptSectionsAll() {
  return state.layoutSections.filter(s => s.department_id === state.department?.id).sort((a,b)=>Number(a.sort_order||0)-Number(b.sort_order||0));
}
function currentDeptDishesAll() {
  return state.layoutDishes.filter(d => d.department_id === state.department?.id).sort((a,b)=>Number(a.sort_order||0)-Number(b.sort_order||0));
}

function renderLayoutOrganizer() {
  const sections = currentDeptSectionsAll();
  const products = deptProducts().slice().sort((a,b)=>a.name.localeCompare(b.name));
  $('#layoutOrganizerTitle').textContent = `Ordina ${state.department.name}`;

  $('#layoutSectionsList').innerHTML = sections.map((s,si) => {
    const dishes = currentDeptDishesAll().filter(d=>d.section_id===s.id);
    return `<section class="layout-section-editor">
      <div class="layout-row section-row">
        <b>${esc(s.name)}</b>
        <span class="layout-actions">
          <button type="button" data-section-move="${s.id}" data-dir="-1" ${si===0?'disabled':''}>↑</button>
          <button type="button" data-section-move="${s.id}" data-dir="1" ${si===sections.length-1?'disabled':''}>↓</button>
          <button type="button" data-add-dish="${s.id}">+ Piatto</button>
        </span>
      </div>
      <div class="layout-dishes">${dishes.map((d,di)=>{
        const links=state.layoutLinks.filter(l=>l.dish_id===d.id).sort((a,b)=>Number(a.sort_order||0)-Number(b.sort_order||0));
        return `<div class="layout-dish-editor">
          <div class="layout-row dish-row">
            <span><strong>${esc(d.name)}</strong><small>${links.length} prodotti</small></span>
            <span class="layout-actions">
              <button type="button" data-dish-move="${d.id}" data-dir="-1" ${di===0?'disabled':''}>↑</button>
              <button type="button" data-dish-move="${d.id}" data-dir="1" ${di===dishes.length-1?'disabled':''}>↓</button>
              <button type="button" data-delete-dish="${d.id}" class="danger-text">×</button>
            </span>
          </div>
          <div class="layout-product-links">
            ${links.map((l,li)=>{
              const p=state.products.find(x=>x.id===l.product_id);
              return p?`<div class="layout-product-row">
                <span>${esc(p.name)}</span>
                <span class="layout-actions">
                  <button type="button" data-link-move="${l.id}" data-dir="-1" ${li===0?'disabled':''}>↑</button>
                  <button type="button" data-link-move="${l.id}" data-dir="1" ${li===links.length-1?'disabled':''}>↓</button>
                  <button type="button" data-remove-link="${l.id}" class="danger-text">×</button>
                </span>
              </div>`:'';
            }).join('')}
            <div class="layout-add-product">
              <select data-product-select="${d.id}">
                <option value="">Aggiungi prodotto…</option>
                ${products.map(p=>`<option value="${p.id}">${esc(p.name)}</option>`).join('')}
              </select>
              <button type="button" data-add-product-link="${d.id}">Aggiungi</button>
            </div>
          </div>
        </div>`;
      }).join('')}</div>
    </section>`;
  }).join('') || '<div class="empty">Nessuna sezione. Creane una qui sotto.</div>';

  $$('[data-section-move]').forEach(b=>b.onclick=()=>moveLayoutItem('section',b.dataset.sectionMove,Number(b.dataset.dir)));
  $$('[data-dish-move]').forEach(b=>b.onclick=()=>moveLayoutItem('dish',b.dataset.dishMove,Number(b.dataset.dir)));
  $$('[data-link-move]').forEach(b=>b.onclick=()=>moveLayoutItem('link',b.dataset.linkMove,Number(b.dataset.dir)));
  $$('[data-add-dish]').forEach(b=>b.onclick=()=>addLayoutDish(b.dataset.addDish));
  $$('[data-delete-dish]').forEach(b=>b.onclick=()=>deleteLayoutDish(b.dataset.deleteDish));
  $$('[data-remove-link]').forEach(b=>b.onclick=()=>removeLayoutLink(b.dataset.removeLink));
  $$('[data-add-product-link]').forEach(b=>b.onclick=()=>addProductToDish(b.dataset.addProductLink));
}

async function addLayoutSection() {
  const name = prompt('Nome della nuova sezione');
  if (!name?.trim()) return;
  const sections=currentDeptSectionsAll();
  const sort=(sections.at(-1)?.sort_order || 0)+10;
  const {error}=await db.from('inventory_layout_sections').insert({department_id:state.department.id,name:name.trim(),sort_order:sort,active:true});
  if(error) return toast(error.message,4500);
  await loadData(); renderLayoutOrganizer();
}

async function addLayoutDish(sectionId) {
  const name = prompt('Nome del piatto / gruppo');
  if (!name?.trim()) return;
  const dishes=currentDeptDishesAll().filter(d=>d.section_id===sectionId);
  const sort=(dishes.at(-1)?.sort_order || 0)+10;
  const {error}=await db.from('inventory_layout_dishes').insert({department_id:state.department.id,section_id:sectionId,name:name.trim(),sort_order:sort,active:true});
  if(error) return toast(error.message,4500);
  await loadData(); renderLayoutOrganizer();
}

async function deleteLayoutDish(id) {
  const dish=state.layoutDishes.find(d=>d.id===id);
  if(!dish || !confirm(`Eliminare il gruppo "${dish.name}"? I prodotti non verranno eliminati dal magazzino.`)) return;
  const {error}=await db.from('inventory_layout_dishes').delete().eq('id',id);
  if(error) return toast(error.message,4500);
  await loadData(); renderLayoutOrganizer();
}

async function addProductToDish(dishId) {
  const select=$(`[data-product-select="${dishId}"]`);
  const productId=select?.value;
  if(!productId) return;
  const links=state.layoutLinks.filter(l=>l.dish_id===dishId);
  if(links.some(l=>l.product_id===productId)) return toast('Prodotto già presente in questo piatto');
  const sort=(links.sort((a,b)=>Number(a.sort_order||0)-Number(b.sort_order||0)).at(-1)?.sort_order || 0)+10;
  const {error}=await db.from('inventory_layout_dish_products').insert({dish_id:dishId,product_id:productId,sort_order:sort});
  if(error) return toast(error.message,4500);
  await loadData(); renderLayoutOrganizer();
}

async function removeLayoutLink(id) {
  const {error}=await db.from('inventory_layout_dish_products').delete().eq('id',id);
  if(error) return toast(error.message,4500);
  await loadData(); renderLayoutOrganizer();
}

async function moveLayoutItem(type,id,dir) {
  let items, table;
  if(type==='section'){
    items=currentDeptSectionsAll(); table='inventory_layout_sections';
  } else if(type==='dish'){
    const item=state.layoutDishes.find(x=>x.id===id); if(!item)return;
    items=currentDeptDishesAll().filter(x=>x.section_id===item.section_id); table='inventory_layout_dishes';
  } else {
    const item=state.layoutLinks.find(x=>x.id===id); if(!item)return;
    items=state.layoutLinks.filter(x=>x.dish_id===item.dish_id).sort((a,b)=>Number(a.sort_order||0)-Number(b.sort_order||0)); table='inventory_layout_dish_products';
  }
  const i=items.findIndex(x=>x.id===id), j=i+dir;
  if(i<0 || j<0 || j>=items.length)return;
  const a=items[i], b=items[j];
  const as=Number(a.sort_order||0), bs=Number(b.sort_order||0);
  const r1=await db.from(table).update({sort_order:bs}).eq('id',a.id); if(r1.error)return toast(r1.error.message,4500);
  const r2=await db.from(table).update({sort_order:as}).eq('id',b.id); if(r2.error)return toast(r2.error.message,4500);
  await loadData(); renderLayoutOrganizer();
}

function renderDeptProductDishChoices(productId = null) {
  const sections=sectionForDept();
  const linkedDishIds=new Set();
  if(productId){
    state.layoutLinks.filter(l=>l.product_id===productId).forEach(l=>{
      const d=state.layoutDishes.find(x=>x.id===l.dish_id);
      if(d?.department_id===state.department.id) linkedDishIds.add(l.dish_id);
    });
  }
  $('#deptProductDishChoices').innerHTML = sections.map(s=>{
    const dishes=dishesForSection(s.id);
    if(!dishes.length) return '';
    return `<div class="dish-choice-section"><b>${esc(s.name)}</b>${dishes.map(d=>`
      <label class="dish-choice"><input type="checkbox" data-dept-product-dish="${d.id}" ${linkedDishIds.has(d.id)?'checked':''}><span>${esc(d.name)}</span></label>
    `).join('')}</div>`;
  }).join('') || '<div class="muted">Nessun piatto configurato. Puoi aggiungerli da “Ordina”.</div>';
}

function openDepartmentProductModal(productId = null) {
  if (!state.department) return toast('Entra prima in un reparto');
  if (!['owner','staff','cucina','pizzeria','bancone'].includes(state.role)) return toast('Accesso non autorizzato');

  const p=productId ? state.products.find(x=>x.id===productId) : null;
  const link=p ? productLink(p,state.department.id) : null;
  state.editingDepartmentProduct=p || null;

  $('#deptProductModalTitle').textContent=p ? `Modifica ${p.name}` : 'Aggiungi prodotto';
  $('#deptProductName').value=p?.name || '';
  $('#deptProductStock').value=p ? inventoryQuantity(link?.stock||0,0) : 0;

  const preferredUnit = p?.unit_id
    ? state.units.find(u=>u.id===p.unit_id)
    : activeItems(state.units).find(u => u.name === 'confezioni') || activeItems(state.units)[0];
  const preferredCategory = p?.category_id
    ? state.categories.find(c=>c.id===p.category_id)
    : activeItems(state.categories).find(c => c.name === 'Altro') || activeItems(state.categories)[0];
  const preferredLocation = p?.purchase_location_id
    ? state.locations.find(l=>l.id===p.purchase_location_id)
    : activeItems(state.locations).find(l => l.name === 'Altro') || activeItems(state.locations)[0];
  const contentUnit = p?.package_content_unit_id
    ? state.units.find(u=>u.id===p.package_content_unit_id)
    : activeItems(state.units).find(u => u.name === 'pezzi') || activeItems(state.units)[0];

  $('#deptProductUnit').value = preferredUnit?.id || '';
  $('#deptProductCategory').value = preferredCategory?.id || '';
  $('#deptProductLocation').value = preferredLocation?.id || '';
  $('#deptProductPackageQuantity').value = p?.package_content_quantity ? Number(p.package_content_quantity) : '';
  $('#deptProductPackageUnit').value = contentUnit?.id || '';
  $('#deptProductAutoText').textContent = p
    ? `Stai modificando il prodotto nel reparto ${state.department.name}.`
    : `Verrà aggiunto automaticamente a ${state.department.name}.`;
  $('#deptProductSubmitLabel').textContent=p?'Salva modifiche':'Aggiungi prodotto';

  renderDeptProductDishChoices(p?.id || null);
  $('#deptProductModal').showModal();
  setTimeout(() => $('#deptProductName').focus(), 50);
}

async function syncDepartmentProductDishes(productId) {
  const selectedDishIds=$$('[data-dept-product-dish]:checked').map(x=>x.dataset.deptProductDish);
  const currentLinks=state.layoutLinks.filter(l=>{
    if(l.product_id!==productId) return false;
    const dish=state.layoutDishes.find(d=>d.id===l.dish_id);
    return dish?.department_id===state.department.id;
  });
  const currentIds=new Set(currentLinks.map(l=>l.dish_id));
  const selectedIds=new Set(selectedDishIds);

  for(const link of currentLinks){
    if(!selectedIds.has(link.dish_id)){
      const {error}=await db.from('inventory_layout_dish_products').delete().eq('id',link.id);
      if(error) throw error;
    }
  }
  for(const dishId of selectedDishIds){
    if(currentIds.has(dishId)) continue;
    const links=state.layoutLinks.filter(l=>l.dish_id===dishId);
    const sort=(links.reduce((m,l)=>Math.max(m,Number(l.sort_order||0)),0)||0)+10;
    const {error}=await db.from('inventory_layout_dish_products').insert({dish_id:dishId,product_id:productId,sort_order:sort});
    if(error) throw error;
  }
}

async function submitDepartmentProduct(e) {
  e.preventDefault();
  if (!state.department) return toast('Reparto non selezionato');

  const name = $('#deptProductName').value.trim();
  const stock = inventoryQuantity($('#deptProductStock').value, 0);
  const unitId = $('#deptProductUnit').value || null;
  const categoryId = $('#deptProductCategory').value || null;
  const locationId = $('#deptProductLocation').value || null;
  const rawPackage = $('#deptProductPackageQuantity').value.trim();
  const packageQuantity = rawPackage ? Number(rawPackage.replace(',', '.')) : null;
  const packageUnitId = rawPackage ? ($('#deptProductPackageUnit').value || null) : null;

  if (!name) return toast('Scrivi il nome del prodotto');
  if (!unitId || !categoryId || !locationId) return toast('Completa unità, categoria e luogo di acquisto');
  if (rawPackage && (!(packageQuantity > 0) || !packageUnitId)) return toast('Contenuto confezione non valido');

  const submitBtn = $('#deptProductForm button[type="submit"]');
  setLoading(submitBtn, true);
  setSyncStatus('syncing');

  let productId=state.editingDepartmentProduct?.id || null;
  let result;

  if(productId){
    result=await db.rpc('inventory_update_department_product',{
      p_department_id:state.department.id,
      p_product_id:productId,
      p_name:name,
      p_unit_id:unitId,
      p_category_id:categoryId,
      p_purchase_location_id:locationId,
      p_stock:stock,
      p_package_content_quantity:packageQuantity,
      p_package_content_unit_id:packageUnitId
    });
  } else {
    result=await db.rpc('inventory_add_product_to_department', {
      p_department_id: state.department.id,
      p_name: name,
      p_unit_id: unitId,
      p_category_id: categoryId,
      p_purchase_location_id: locationId,
      p_stock: stock,
      p_package_content_quantity: packageQuantity,
      p_package_content_unit_id: packageUnitId
    });
    productId=result.data;
  }

  if(result.error){
    setLoading(submitBtn,false);
    setSyncStatus(navigator.onLine ? 'online' : 'offline');
    return toast(result.error.message,5000);
  }

  try {
    await syncDepartmentProductDishes(productId);
  } catch(err) {
    setLoading(submitBtn,false);
    return toast('Prodotto salvato, ma errore nell’associazione ai piatti: '+err.message,5000);
  }

  setLoading(submitBtn, false);
  $('#deptProductModal').close();
  state.editingDepartmentProduct=null;
  await loadData();
  syncInventoryDraft(true);
  setSyncStatus(navigator.onLine ? 'online' : 'offline');
  toast(`${name} salvato`);
}


function openProductModal(id = null) {
  const p = id ? state.products.find(x => x.id === id) : null;
  state.editingProduct = p;
  $('#productModalTitle').textContent = p ? 'Modifica prodotto' : 'Nuovo prodotto';
  $('#productName').value = p?.name || '';
  const unitId = p?.unit_id || state.units.find(u => u.name === p?.unit)?.id || activeItems(state.units)[0]?.id || '';
  $('#productUnit').value = unitId;
  $('#productCategory').value = p?.category_id || activeItems(state.categories)[0]?.id || '';
  $('#productLocation').value = p?.purchase_location_id || activeItems(state.locations)[0]?.id || '';
  const hasPackageContent = Number(p?.package_content_quantity || 0) > 0 && Boolean(p?.package_content_unit_id);
  $('#productHasPackageContent').checked = hasPackageContent;
  $('#productPackageQuantity').value = hasPackageContent ? Number(p.package_content_quantity) : '';
  $('#productPackageUnit').value = p?.package_content_unit_id || activeItems(state.units).find(u => u.name === 'pezzi')?.id || activeItems(state.units)[0]?.id || '';
  $('#productActive').checked = p?.active ?? true;
  togglePackageContentFields();
  $('#productDepartmentSettings').innerHTML = activeItems(state.departments).map(d => departmentSelectorRow(d, p ? productLink(p, d.id) : null)).join('');
  bindDepartmentSelectors();
  $('#productModal').showModal();
}

function getSelectedThreshold(deptId) {
  const select = $(`[data-prod-threshold="${deptId}"]`);
  if (!select || !select.value) return {value:0, presetId:null};
  if (select.value === 'custom') {
    return {value:Math.max(0, Number($(`[data-prod-custom-threshold="${deptId}"]`).value || 0)), presetId:null};
  }
  const preset = state.thresholds.find(t => t.id === select.value);
  return {value:Math.max(0, Number(preset?.value || 0)), presetId:preset?.id || null};
}

async function submitProduct(e) {
  e.preventDefault();
  const selectedUnit = state.units.find(u => u.id === $('#productUnit').value);
  if (!selectedUnit) return toast('Seleziona un’unità di misura');
  const selectedDepartments = activeItems(state.departments).filter(d => $(`[data-prod-dept="${d.id}"]`)?.checked);
  if (!selectedDepartments.length) return toast('Seleziona almeno un reparto');
  const hasPackageContent = $('#productHasPackageContent').checked;
  const packageQuantity = hasPackageContent ? Number($('#productPackageQuantity').value) : null;
  const packageUnitId = hasPackageContent ? ($('#productPackageUnit').value || null) : null;
  if (hasPackageContent && (!(packageQuantity > 0) || !packageUnitId)) return toast('Inserisci contenuto e unità della confezione');
  const payload = {
    name:$('#productName').value.trim(),
    unit_id:selectedUnit.id,
    unit:selectedUnit.name,
    category_id:$('#productCategory').value || null,
    purchase_location_id:$('#productLocation').value || null,
    package_content_quantity:packageQuantity,
    package_content_unit_id:packageUnitId,
    active:$('#productActive').checked
  };
  let productId = state.editingProduct?.id;
  if (productId) {
    const { error } = await db.from('inventory_products').update(payload).eq('id', productId);
    if (error) return toast(error.message, 4500);
  } else {
    const { data, error } = await db.from('inventory_products').insert(payload).select('id').single();
    if (error) return toast(error.message, 4500);
    productId = data.id;
  }

  const selected = selectedDepartments.map(d => {
    const oldLink = state.editingProduct ? productLink(state.editingProduct, d.id) : null;
    const threshold = getSelectedThreshold(d.id);
    return {
      product_id:productId,
      department_id:d.id,
      stock:oldLink ? Number(oldLink.stock) : 0,
      min_threshold:threshold.value,
      threshold_preset_id:threshold.presetId
    };
  });

  const { error:upErr } = await db.from('inventory_product_departments').upsert(selected, {onConflict:'product_id,department_id'});
  if (upErr) return toast(upErr.message, 4500);
  const keep = selected.map(x => x.department_id);
  let q = db.from('inventory_product_departments').delete().eq('product_id', productId);
  if (keep.length) q = q.not('department_id', 'in', `(${keep.join(',')})`);
  const { error:delErr } = await q;
  if (delErr) return toast(delErr.message, 4500);
  $('#productModal').close();
  await loadData();
  toast('Prodotto salvato e sincronizzato');
}

async function toggleProduct(id) {
  const p = state.products.find(x => x.id === id);
  const { error } = await db.from('inventory_products').update({active:!p.active}).eq('id', id);
  if (error) return toast(error.message, 4500);
  await loadData();
}

function renderSettings() {
  const configs = [
    {type:'units', items:state.units, subtitle:'pezzi, kg, confezioni, bottiglie…'},
    {type:'categories', items:state.categories, subtitle:'dispensa, verdure, bevande…'},
    {type:'locations', items:state.locations, subtitle:'supermercato, fruttivendolo, grossista…'},
    {type:'departments', items:state.departments, subtitle:'cucina, pizzeria, bancone…'},
    {type:'thresholds', items:state.thresholds, subtitle:'soglie rapide da scegliere nei prodotti'}
  ];
  $('#settingsGrid').innerHTML = configs.map(c => settingsCard(c)).join('');
  $$('[data-add-catalog]').forEach(b => b.onclick = () => openCatalogModal(b.dataset.addCatalog));
  $$('[data-edit-catalog]').forEach(b => b.onclick = () => openCatalogModal(b.dataset.editCatalog, b.dataset.catalogId));
  $$('[data-toggle-catalog]').forEach(b => b.onclick = () => toggleCatalogItem(b.dataset.toggleCatalog, b.dataset.catalogId));
}

function settingsCard(config) {
  const rows = config.items.map(item => {
    const detail = config.type === 'thresholds' ? `${qty(item.value)}` : (config.type === 'departments' ? item.slug : '');
    return `<div class="setting-row ${item.active === false ? 'inactive' : ''}"><div><b>${esc(item.name)}</b>${detail ? `<small>${esc(detail)}</small>` : ''}</div><div class="setting-actions"><button class="edit-btn" data-edit-catalog="${config.type}" data-catalog-id="${item.id}">Modifica</button><button class="disable-btn" data-toggle-catalog="${config.type}" data-catalog-id="${item.id}">${item.active === false ? 'Riattiva' : 'Disattiva'}</button></div></div>`;
  }).join('') || '<div class="empty compact-empty">Nessun elemento.</div>';
  return `<article class="settings-card"><div class="settings-card-head"><div><h3>${catalogTitles[config.type]}</h3><p>${esc(config.subtitle)}</p></div><button class="primary small-btn" data-add-catalog="${config.type}">+ Aggiungi</button></div><div class="settings-list">${rows}</div></article>`;
}

function catalogSource(type) {
  return {units:state.units, categories:state.categories, locations:state.locations, departments:state.departments, thresholds:state.thresholds}[type] || [];
}

function catalogTable(type) {
  return {units:'inventory_units', categories:'inventory_categories', locations:'inventory_purchase_locations', departments:'inventory_departments', thresholds:'inventory_threshold_presets'}[type];
}

function openCatalogModal(type, id = null) {
  const item = id ? catalogSource(type).find(x => x.id === id) : null;
  state.editingCatalog = {type, item};
  $('#catalogModalTitle').textContent = `${item ? 'Modifica' : 'Aggiungi'} ${catalogTitles[type].toLowerCase()}`;
  $('#catalogName').value = item?.name || '';
  $('#catalogActive').checked = item?.active ?? true;
  $('#catalogValueWrap').classList.toggle('hidden', type !== 'thresholds');
  $('#catalogValue').required = type === 'thresholds';
  $('#catalogValue').value = item?.value ?? '';
  $('#catalogSlugWrap').classList.toggle('hidden', type !== 'departments');
  $('#catalogSlug').value = item?.slug || '';
  $('#catalogModal').showModal();
}

async function submitCatalogItem(e) {
  e.preventDefault();
  const {type, item} = state.editingCatalog;
  const table = catalogTable(type);
  const source = catalogSource(type);
  const name = $('#catalogName').value.trim();
  if (!name) return toast('Inserisci un nome');
  const payload = {
    name,
    active:$('#catalogActive').checked,
    sort_order:item?.sort_order ?? nextSortOrder(source)
  };
  if (type === 'thresholds') payload.value = Math.max(0, Number($('#catalogValue').value || 0));
  if (type === 'departments') payload.slug = slugify($('#catalogSlug').value || name);
  let error;
  if (item) ({error} = await db.from(table).update(payload).eq('id', item.id));
  else ({error} = await db.from(table).insert(payload));
  if (error) return toast(error.message, 4500);

  if (type === 'units' && item && item.name !== name) {
    const { error:productError } = await db.from('inventory_products').update({unit:name}).eq('unit_id', item.id);
    if (productError) return toast(productError.message, 4500);
  }
  $('#catalogModal').close();
  await loadData();
  toast(`${catalogTitles[type]} aggiornate su Supabase`);
}

async function toggleCatalogItem(type, id) {
  const item = catalogSource(type).find(x => x.id === id);
  if (!item) return;
  const { error } = await db.from(catalogTable(type)).update({active:item.active === false}).eq('id', id);
  if (error) return toast(error.message, 4500);
  await loadData();
  toast(item.active === false ? 'Elemento riattivato' : 'Elemento disattivato');
}

function renderHistory() {
  const type = $('#historyTypeFilter').value;
  const rows = state.movements.filter(m => !type || m.movement_type === type);
  $('#historyList').innerHTML = rows.map(m => {
    const positive = Number(m.quantity_delta) >= 0;
    return `<article class="history-item"><div class="history-icon">${movementIcons[m.movement_type] || '•'}</div><div class="history-main"><b>${esc(m.product?.name)} · ${esc(m.department?.name)}</b><small>${movementLabels[m.movement_type] || m.movement_type} · ${fmtDateTime(m.created_at)}${m.note ? ' · ' + esc(m.note) : ''}</small></div><div class="history-qty ${positive ? 'positive' : 'negative'}">${positive ? '+' : ''}${qty(m.quantity_delta)} ${esc(m.product?.unit)}${packageEquivalent(m.product, Math.abs(Number(m.quantity_delta))) ? `<small>${esc(packageEquivalent(m.product, Math.abs(Number(m.quantity_delta))))}</small>` : ''}</div></article>`;
  }).join('') || '<div class="empty">Nessun movimento.</div>';
}

init();
