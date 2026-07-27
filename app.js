import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const cfg = window.DPZ_INVENTORY_CONFIG || {};
if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
  document.body.innerHTML = '<div style="padding:30px;font-family:sans-serif"><h2>Configurazione Supabase mancante</h2><p>Controlla il file config.js.</p></div>';
  throw new Error('Configurazione Supabase mancante');
}
const db = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
  realtime: { params: { eventsPerSecond: 10 } }
});

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
const todayISO = () => new Date().toISOString().slice(0,10);
const tomorrowISO = () => { const d=new Date(); d.setDate(d.getDate()+1); return d.toISOString().slice(0,10); };
const fmtDate = v => v ? new Date(v + (String(v).length===10?'T12:00:00':'')).toLocaleDateString('it-IT',{weekday:'short',day:'2-digit',month:'2-digit'}) : '—';
const fmtDateTime = v => v ? new Date(v).toLocaleString('it-IT',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : '—';
const qty = v => Number(v||0).toLocaleString('it-IT',{maximumFractionDigits:2});
const priorityLabels = {urgent:'Urgente',high:'Alta',normal:'Normale',planned:'Programmata'};
const statusLabels = {open:'Da acquistare',partial:'Parziale',completed:'Completata',cancelled:'Annullata'};
const movementLabels = {consume:'Scarico',restock:'Carico',count:'Inventario',adjust:'Rettifica'};
const movementIcons = {consume:'−',restock:'+',count:'✓',adjust:'↔'};

const state = {
  role:null, department:null,
  departments:[], categories:[], locations:[], products:[], requests:[], movements:[],
  selectedStock:null, selectedRequestProduct:null, selectedPurchaseRequest:null, editingProduct:null,
  collapsed:new Set(), loading:false
};

function toast(message, timeout=2600){ const t=$('#toast'); t.textContent=message; t.classList.remove('hidden'); clearTimeout(t._timer); t._timer=setTimeout(()=>t.classList.add('hidden'),timeout); }
function setLoading(button, on){ if(!button)return; button.disabled=on; button.classList.toggle('loading',on); }
function showView(id){ $$('.view').forEach(v=>v.classList.toggle('active',v.id===id)); }
function activatePanel(prefix, key){ $$(`[data-${prefix}-tab]`).forEach(b=>b.classList.toggle('active',b.dataset[`${prefix}Tab`]===key)); const map = prefix==='dept' ? {inventory:'deptInventoryPanel',requests:'deptRequestsPanel'} : {dashboard:'ownerDashboardPanel',shopping:'ownerShoppingPanel',products:'ownerProductsPanel',history:'ownerHistoryPanel'}; Object.values(map).forEach(id=>$('#'+id).classList.toggle('active',id===map[key])); }
function getDept(slug){ return state.departments.find(d=>d.slug===slug); }
function productLink(product, deptId){ return (product.departments||[]).find(x=>x.department_id===deptId); }
function remaining(r){ return Math.max(0, Number(r.requested_qty)-Number(r.purchased_qty||0)); }
function isOpen(r){ return ['open','partial'].includes(r.status) && remaining(r)>0; }

async function init(){
  bindStaticEvents();
  await loadData();
  subscribeRealtime();
}

async function loadData(){
  try{
    state.loading=true;
    const [deps,cats,locs,products,requests,movements] = await Promise.all([
      db.from('inventory_departments').select('*').order('sort_order'),
      db.from('inventory_categories').select('*').order('sort_order'),
      db.from('inventory_purchase_locations').select('*').order('sort_order'),
      db.from('inventory_products').select(`*,category:inventory_categories(id,name),location:inventory_purchase_locations(id,name),departments:inventory_product_departments(*,department:inventory_departments(id,slug,name))`).order('name'),
      db.from('inventory_requests').select(`*,product:inventory_products(id,name,unit,purchase_location_id,location:inventory_purchase_locations(id,name)),department:inventory_departments(id,slug,name)`).order('created_at',{ascending:false}),
      db.from('inventory_stock_movements').select(`*,product:inventory_products(id,name,unit),department:inventory_departments(id,slug,name)`).order('created_at',{ascending:false}).limit(150)
    ]);
    const err=[deps,cats,locs,products,requests,movements].find(x=>x.error)?.error;
    if(err) throw err;
    state.departments=deps.data||[]; state.categories=cats.data||[]; state.locations=locs.data||[];
    state.products=products.data||[]; state.requests=requests.data||[]; state.movements=movements.data||[];
    populateFilters();
    if(state.role) renderCurrent();
  }catch(e){ console.error(e); toast('Errore collegamento Supabase: '+e.message,5000); }
  finally{ state.loading=false; }
}

function subscribeRealtime(){
  db.channel('dpz-inventory-live')
    .on('postgres_changes',{event:'*',schema:'public',table:'inventory_product_departments'},debouncedReload)
    .on('postgres_changes',{event:'*',schema:'public',table:'inventory_requests'},debouncedReload)
    .on('postgres_changes',{event:'*',schema:'public',table:'inventory_products'},debouncedReload)
    .subscribe();
}
let reloadTimer; function debouncedReload(){ clearTimeout(reloadTimer); reloadTimer=setTimeout(loadData,350); }

function bindStaticEvents(){
  $$('.role-card').forEach(b=>b.addEventListener('click',()=>selectRole(b.dataset.role)));
  $('#changeRoleBtn').onclick=()=>{state.role=null;state.department=null;$('#changeRoleBtn').classList.add('hidden');$('#roleSubtitle').textContent='Seleziona il reparto';showView('roleView')};
  $('#syncBtn').onclick=async()=>{setLoading($('#syncBtn'),true);await loadData();setLoading($('#syncBtn'),false);toast('Dati aggiornati')};
  $$('[data-dept-tab]').forEach(b=>b.onclick=()=>{activatePanel('dept',b.dataset.deptTab);renderCurrent()});
  $$('[data-owner-tab]').forEach(b=>b.onclick=()=>{activatePanel('owner',b.dataset.ownerTab);renderCurrent()});
  ['deptSearch','deptCategoryFilter','deptStatusFilter','ownerProductSearch','ownerDeptFilter','shoppingLocationFilter','shoppingPriorityFilter','historyTypeFilter'].forEach(id=>$('#'+id)?.addEventListener('input',renderCurrent));
  $('#saveDailyBtn').onclick=saveDailySnapshot;
  $('#newProductBtn').onclick=()=>openProductModal();
  $('#stockForm').addEventListener('submit',submitStock);
  $('#requestForm').addEventListener('submit',submitRequest);
  $('#purchaseForm').addEventListener('submit',submitPurchase);
  $('#productForm').addEventListener('submit',submitProduct);
  $$('[data-step-target]').forEach(b=>b.onclick=()=>stepInput(b.dataset.stepTarget,Number(b.dataset.step)));
}
function stepInput(id,delta){ const el=$('#'+id); const step=Number(el.step||1); el.value=Math.max(Number(el.min||0),Number(el.value||0)+delta*step); }

function selectRole(role){
  state.role=role;
  state.department=role==='owner'?null:getDept(role);
  $('#changeRoleBtn').classList.remove('hidden');
  $('#roleSubtitle').textContent=role==='owner'?'Accesso Proprietario':`Inventario ${state.department?.name||role}`;
  showView(role==='owner'?'ownerView':'departmentView');
  activatePanel(role==='owner'?'owner':'dept',role==='owner'?'dashboard':'inventory');
  renderCurrent();
}
function renderCurrent(){ if(state.role==='owner') renderOwner(); else if(state.department) renderDepartment(); }

function populateFilters(){
  const catOptions='<option value="">Tutte le categorie</option>'+state.categories.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('#deptCategoryFilter').innerHTML=catOptions;
  $('#productCategory').innerHTML=state.categories.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('#productLocation').innerHTML=state.locations.map(l=>`<option value="${l.id}">${esc(l.name)}</option>`).join('');
  $('#shoppingLocationFilter').innerHTML='<option value="">Tutti i luoghi</option>'+state.locations.map(l=>`<option value="${l.id}">${esc(l.name)}</option>`).join('');
}

function deptProducts(){
  const deptId=state.department.id;
  return state.products.filter(p=>p.active && productLink(p,deptId));
}
function renderDepartment(){
  const products=deptProducts();
  const openReq=state.requests.filter(r=>r.department_id===state.department.id&&isOpen(r));
  $('#deptProductCount').textContent=products.length;
  $('#deptLowCount').textContent=products.filter(p=>{const l=productLink(p,state.department.id);return Number(l.stock)<=Number(l.min_threshold)}).length;
  $('#deptOpenRequests').textContent=openReq.length;
  renderInventory(products); renderDeptRequests(); renderLastDaily();
}
function filteredDeptProducts(products){
  const search=$('#deptSearch').value.trim().toLowerCase(), cat=$('#deptCategoryFilter').value, status=$('#deptStatusFilter').value;
  return products.filter(p=>{
    const link=productLink(p,state.department.id), low=Number(link.stock)<=Number(link.min_threshold);
    return (!search||p.name.toLowerCase().includes(search))&&(!cat||p.category_id===cat)&&(!status||(status==='low'?low:!low));
  });
}
function renderInventory(products){
  const filtered=filteredDeptProducts(products), groups=new Map();
  filtered.forEach(p=>{const n=p.category?.name||'Senza categoria';if(!groups.has(n))groups.set(n,[]);groups.get(n).push(p)});
  const html=[...groups.entries()].map(([category,items])=>{
    const collapsed=state.collapsed.has(category);
    return `<section class="category-block"><button class="category-title" data-collapse="${esc(category)}"><span>${collapsed?'▸':'▾'} ${esc(category)}</span><small>${items.length} prodotti</small></button><div class="category-content ${collapsed?'hidden':''}">${items.map(stockCard).join('')}</div></section>`;
  }).join('');
  $('#inventoryGroups').innerHTML=html||'<div class="empty">Nessun prodotto trovato.</div>';
  $$('[data-collapse]').forEach(b=>b.onclick=()=>{const k=b.dataset.collapse;state.collapsed.has(k)?state.collapsed.delete(k):state.collapsed.add(k);renderInventory(products)});
  $$('[data-adjust]').forEach(b=>b.onclick=()=>quickAdjust(b.dataset.adjust,Number(b.dataset.delta)));
  $$('[data-consume]').forEach(b=>b.onclick=()=>openStockModal(b.dataset.consume));
  $$('[data-request]').forEach(b=>b.onclick=()=>openRequestModal(b.dataset.request));
}
function stockCard(p){
  const l=productLink(p,state.department.id), low=Number(l.stock)<=Number(l.min_threshold);
  return `<article class="stock-card ${low?'low':''}"><div class="stock-head"><div><div class="stock-name">${esc(p.name)}</div><div class="stock-meta">${esc(p.location?.name||'Luogo non impostato')} · soglia ${qty(l.min_threshold)} ${esc(p.unit)}</div></div><span class="status-pill ${low?'low':''}">${low?'SOTTO SOGLIA':'OK'}</span></div><div class="stock-value-row"><div class="stock-value">${qty(l.stock)} <small>${esc(p.unit)}</small></div><div class="quick-stepper"><button data-adjust="${p.id}" data-delta="-1">−</button><button data-adjust="${p.id}" data-delta="1">+</button></div></div><div class="card-actions"><button class="consume-btn" data-consume="${p.id}">Scarica dal magazzino</button><button class="request-btn" data-request="${p.id}">Richiedi acquisto</button></div></article>`;
}
async function quickAdjust(productId,delta){
  const {error}=await db.rpc('inventory_change_stock',{p_product_id:productId,p_department_id:state.department.id,p_delta:delta,p_movement_type:'adjust',p_note:'Rettifica rapida'});
  if(error) return toast(error.message,4500); await loadData();
}
function openStockModal(productId){
  const p=state.products.find(x=>x.id===productId), l=productLink(p,state.department.id); state.selectedStock={p,l};
  $('#stockModalTitle').textContent='Scarica dal magazzino'; $('#stockModalSubtitle').textContent=`${p.name} · disponibili ${qty(l.stock)} ${p.unit}`; $('#stockQty').value=1;$('#stockNote').value='';$('#stockModal').showModal();
}
async function submitStock(e){e.preventDefault();const amount=Number($('#stockQty').value);if(!amount||amount<=0)return;const {p,l}=state.selectedStock;const {error}=await db.rpc('inventory_change_stock',{p_product_id:p.id,p_department_id:state.department.id,p_delta:-amount,p_movement_type:'consume',p_note:$('#stockNote').value.trim()});if(error)return toast(error.message,4500);$('#stockModal').close();await loadData();const updated=productLink(state.products.find(x=>x.id===p.id),state.department.id);toast('Scarico registrato');if(Number(updated.stock)<=Number(updated.min_threshold)&&confirm(`${p.name} è sotto la soglia minima. Vuoi creare una richiesta di acquisto?`))openRequestModal(p.id,Math.max(1,Number(updated.min_threshold)-Number(updated.stock)));}
function openRequestModal(productId,suggested=1){const p=state.products.find(x=>x.id===productId);state.selectedRequestProduct=p;$('#requestProductName').textContent=`${p.name} · ${state.department.name}`;$('#requestQty').value=suggested;$('#requestDueDate').value=tomorrowISO();$('#requestPriority').value='normal';$('#requestNote').value='';$('#requestModal').showModal();}
async function submitRequest(e){e.preventDefault();const p=state.selectedRequestProduct;const payload={product_id:p.id,department_id:state.department.id,requested_qty:Number($('#requestQty').value),due_date:$('#requestDueDate').value,priority:$('#requestPriority').value,notes:$('#requestNote').value.trim()||null};const {error}=await db.from('inventory_requests').insert(payload);if(error)return toast(error.message,4500);$('#requestModal').close();await loadData();toast('Richiesta inviata');}
function renderDeptRequests(){const rows=state.requests.filter(r=>r.department_id===state.department.id);$('#deptRequestsList').innerHTML=rows.map(requestCard).join('')||'<div class="empty">Nessuna richiesta inviata.</div>';}
function requestCard(r){return `<article class="request-card"><div class="request-top"><div><div class="request-title">${esc(r.product?.name)}</div><small class="muted">Creata ${fmtDateTime(r.created_at)}</small></div><span class="priority ${r.priority}">${priorityLabels[r.priority]}</span></div><div class="request-details"><span>Richiesti<b>${qty(r.requested_qty)} ${esc(r.product?.unit)}</b></span><span>Acquistati<b>${qty(r.purchased_qty)} ${esc(r.product?.unit)}</b></span><span>Servono entro<b>${fmtDate(r.due_date)}</b></span><span>Stato<b class="status-${r.status}">${statusLabels[r.status]}</b></span></div>${r.notes?`<p class="muted">${esc(r.notes)}</p>`:''}</article>`;}
async function renderLastDaily(){const {data}=await db.from('inventory_daily_counts').select('counted_on,created_at').eq('department_id',state.department.id).order('counted_on',{ascending:false}).limit(1);$('#lastDailyText').textContent=data?.length?`Ultimo salvataggio: ${fmtDate(data[0].counted_on)}`:'Inventario giornaliero non ancora salvato';}
async function saveDailySnapshot(){const btn=$('#saveDailyBtn');setLoading(btn,true);const {error}=await db.rpc('inventory_save_daily_snapshot',{p_department_id:state.department.id,p_counted_on:todayISO()});setLoading(btn,false);if(error)return toast(error.message,4500);toast('Inventario di oggi salvato');renderLastDaily();}

function renderOwner(){renderOwnerDashboard();renderShopping();renderOwnerProducts();renderHistory();}
function renderOwnerDashboard(){
  let low=0; const deptRows=state.departments.map(d=>{const links=state.products.flatMap(p=>(p.departments||[]).filter(l=>l.department_id===d.id).map(l=>({p,l})));const l=links.filter(x=>Number(x.l.stock)<=Number(x.l.min_threshold)).length;low+=l;const req=state.requests.filter(r=>r.department_id===d.id&&isOpen(r)).length;return {d,low:l,req}});
  const open=state.requests.filter(isOpen), urgent=open.filter(r=>r.priority==='urgent'||r.due_date<=todayISO()); const doneToday=state.requests.filter(r=>r.status==='completed'&&String(r.updated_at).slice(0,10)===todayISO()).length;
  $('#ownerLowCount').textContent=low;$('#ownerUrgentCount').textContent=urgent.length;$('#ownerOpenCount').textContent=open.length;$('#ownerDoneToday').textContent=doneToday;
  $('#urgentRequests').innerHTML=[...open].sort((a,b)=>(a.due_date||'9999').localeCompare(b.due_date||'9999')).slice(0,8).map(r=>`<div class="dept-summary-row"><span><b>${esc(r.product?.name)}</b><small class="muted"> ${esc(r.department?.name)}</small></span><span class="priority ${r.priority}">${priorityLabels[r.priority]}</span><b>${fmtDate(r.due_date)}</b></div>`).join('')||'<div class="empty">Nessuna richiesta aperta.</div>';
  $('#departmentSummary').innerHTML=deptRows.map(x=>`<div class="dept-summary-row"><b>${esc(x.d.name)}</b><span>${x.low} sotto soglia</span><span>${x.req} richieste</span></div>`).join('');
}
function renderShopping(){
  const locFilter=$('#shoppingLocationFilter').value, prFilter=$('#shoppingPriorityFilter').value;
  const open=state.requests.filter(r=>isOpen(r)&&(!locFilter||r.product?.purchase_location_id===locFilter)&&(!prFilter||r.priority===prFilter));
  const locations=new Map();
  open.forEach(r=>{const loc=r.product?.location?.name||'Luogo non impostato';if(!locations.has(loc))locations.set(loc,new Map());const prods=locations.get(loc);const key=r.product_id;if(!prods.has(key))prods.set(key,{product:r.product,rows:[]});prods.get(key).rows.push(r)});
  $('#shoppingGroups').innerHTML=[...locations.entries()].map(([loc,products])=>`<section class="shopping-location"><div class="shopping-location-head"><h3>${esc(loc)}</h3><b>${[...products.values()].reduce((n,g)=>n+g.rows.length,0)} richieste</b></div><div class="shopping-location-content">${[...products.values()].map(shoppingProduct).join('')}</div></section>`).join('')||'<div class="empty">Nessun prodotto da acquistare con questi filtri.</div>';
  $$('[data-purchase]').forEach(b=>b.onclick=()=>openPurchaseModal(b.dataset.purchase));
}
function shoppingProduct(g){const total=g.rows.reduce((s,r)=>s+remaining(r),0);return `<article class="shopping-item"><div class="shopping-product-head"><div><b>${esc(g.product.name)}</b><div class="muted">${g.rows.length>1?'Richieste accorpate, dettagli separate':'Una richiesta'}</div></div><div class="shopping-total">${qty(total)} ${esc(g.product.unit)}</div></div><div class="detail-lines">${g.rows.map(r=>`<div class="shopping-line"><span><b>${esc(r.department?.name)}</b> · ${qty(remaining(r))} ${esc(r.product?.unit)}</span><span>${fmtDate(r.due_date)}</span><span class="priority ${r.priority}">${priorityLabels[r.priority]}</span><button class="buy-btn" data-purchase="${r.id}">Acquistato</button></div>`).join('')}</div></article>`;}
function openPurchaseModal(id){const r=state.requests.find(x=>x.id===id);state.selectedPurchaseRequest=r;$('#purchaseRequestText').textContent=`${r.product.name} · ${r.department.name} · mancano ${qty(remaining(r))} ${r.product.unit}`;$('#purchaseQty').max=remaining(r);$('#purchaseQty').value=remaining(r);$('#purchaseNote').value='';$('#purchaseModal').showModal();}
async function submitPurchase(e){e.preventDefault();const r=state.selectedPurchaseRequest,amount=Math.min(Number($('#purchaseQty').value),remaining(r));if(!amount||amount<=0)return;const {error}=await db.rpc('inventory_register_purchase',{p_request_id:r.id,p_quantity:amount,p_note:$('#purchaseNote').value.trim()});if(error)return toast(error.message,4500);$('#purchaseModal').close();await loadData();toast(amount>=remaining(r)?'Richiesta completata':'Acquisto parziale registrato');}

function renderOwnerProducts(){const search=$('#ownerProductSearch').value.trim().toLowerCase(),dept=$('#ownerDeptFilter').value;const rows=state.products.filter(p=>(!search||p.name.toLowerCase().includes(search))&&(!dept||(p.departments||[]).some(l=>l.department?.slug===dept)));$('#ownerProductList').innerHTML=rows.map(p=>`<article class="admin-product"><div class="admin-main"><b>${esc(p.name)} ${p.active?'':'(disattivato)'}</b><small>${esc(p.category?.name||'Senza categoria')} · ${esc(p.location?.name||'Luogo non impostato')} · ${esc(p.unit)}</small><div class="dept-chips">${(p.departments||[]).map(l=>`<span class="dept-chip">${esc(l.department?.name)}: ${qty(l.stock)} / min ${qty(l.min_threshold)}</span>`).join('')}</div></div><div class="admin-actions"><button class="edit-btn" data-edit-product="${p.id}">Modifica</button><button class="disable-btn" data-toggle-product="${p.id}">${p.active?'Disattiva':'Riattiva'}</button></div></article>`).join('')||'<div class="empty">Nessun prodotto.</div>';$$('[data-edit-product]').forEach(b=>b.onclick=()=>openProductModal(b.dataset.editProduct));$$('[data-toggle-product]').forEach(b=>b.onclick=()=>toggleProduct(b.dataset.toggleProduct));}
function openProductModal(id=null){const p=id?state.products.find(x=>x.id===id):null;state.editingProduct=p;$('#productModalTitle').textContent=p?'Modifica prodotto':'Nuovo prodotto';$('#productName').value=p?.name||'';$('#productUnit').value=p?.unit||'pezzi';$('#productCategory').value=p?.category_id||state.categories[0]?.id||'';$('#productLocation').value=p?.purchase_location_id||state.locations[0]?.id||'';$('#productActive').checked=p?.active??true;$('#productDepartmentSettings').innerHTML=state.departments.map(d=>{const l=p?(p.departments||[]).find(x=>x.department_id===d.id):null;return `<div class="dept-setting"><input type="checkbox" id="dept_${d.id}" data-prod-dept="${d.id}" ${l?'checked':''}><label for="dept_${d.id}">${esc(d.name)}</label><label>Quantità<input type="number" step="0.01" data-prod-stock="${d.id}" value="${l?.stock||0}"></label><label>Soglia minima<input type="number" step="0.01" data-prod-min="${d.id}" value="${l?.min_threshold||0}"></label></div>`}).join('');$('#productModal').showModal();}
async function submitProduct(e){e.preventDefault();const payload={name:$('#productName').value.trim(),unit:$('#productUnit').value.trim(),category_id:$('#productCategory').value,purchase_location_id:$('#productLocation').value,active:$('#productActive').checked};let productId=state.editingProduct?.id;if(productId){const {error}=await db.from('inventory_products').update(payload).eq('id',productId);if(error)return toast(error.message,4500)}else{const {data,error}=await db.from('inventory_products').insert(payload).select('id').single();if(error)return toast(error.message,4500);productId=data.id}const selected=[];state.departments.forEach(d=>{if($(`[data-prod-dept="${d.id}"]`).checked)selected.push({product_id:productId,department_id:d.id,stock:Number($(`[data-prod-stock="${d.id}"]`).value||0),min_threshold:Number($(`[data-prod-min="${d.id}"]`).value||0)})});const {error:upErr}=selected.length?await db.from('inventory_product_departments').upsert(selected,{onConflict:'product_id,department_id'}):{error:null};if(upErr)return toast(upErr.message,4500);const keep=selected.map(x=>x.department_id);let q=db.from('inventory_product_departments').delete().eq('product_id',productId);if(keep.length)q=q.not('department_id','in',`(${keep.join(',')})`);const {error:delErr}=await q;if(delErr)return toast(delErr.message,4500);$('#productModal').close();await loadData();toast('Prodotto salvato');}
async function toggleProduct(id){const p=state.products.find(x=>x.id===id);const {error}=await db.from('inventory_products').update({active:!p.active}).eq('id',id);if(error)return toast(error.message,4500);await loadData();}

function renderHistory(){const type=$('#historyTypeFilter').value;const rows=state.movements.filter(m=>!type||m.movement_type===type);$('#historyList').innerHTML=rows.map(m=>{const positive=Number(m.quantity_delta)>=0;return `<article class="history-item"><div class="history-icon">${movementIcons[m.movement_type]||'•'}</div><div class="history-main"><b>${esc(m.product?.name)} · ${esc(m.department?.name)}</b><small>${movementLabels[m.movement_type]||m.movement_type} · ${fmtDateTime(m.created_at)}${m.note?' · '+esc(m.note):''}</small></div><div class="history-qty ${positive?'positive':'negative'}">${positive?'+':''}${qty(m.quantity_delta)} ${esc(m.product?.unit)}</div></article>`}).join('')||'<div class="empty">Nessun movimento.</div>';}

init();
