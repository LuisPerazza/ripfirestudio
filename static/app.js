(() => {
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
let CONFIG, artworks=[], selected=null, dragging=null, adminKey=null, adminUser=null, adminRole=null, shirtMockups=[];
let shirtResize=null; // {piece,pointerId} - arraste do quadradinho de esticar (mesmo modelo da chapa de DTF)
let currentModel='regular', currentSide='FRONT';
let sidesElements={FRONT:[],BACK:[],SLEEVE_R:[],SLEEVE_L:[]};
let elements=sidesElements.FRONT; // sempre aponta pro array do lado ativo (frente, verso ou uma das mangas)
// Mangas: a área de impressão tem tamanho real fixo (o que aparece na tela
// é o tamanho que sai no DTF). Proporção 420x480, igual ao canvas, pra não
// distorcer a arte.
const SLEEVE_SIDES={SLEEVE_R:'Manga direita',SLEEVE_L:'Manga esquerda'};
const SLEEVE_PRINT_W_CM=10, SLEEVE_PRINT_H_CM=SLEEVE_PRINT_W_CM*480/420;
const isSleeve=side=>Object.prototype.hasOwnProperty.call(SLEEVE_SIDES,side);
// Área máxima de impressão (frente/verso) por tamanho de camiseta, em cm.
// Os valores reais ficam em size_print_limits no config.json; estes são só
// reserva caso o servidor ainda não mande o campo.
const DEFAULT_SIZE_LIMITS={P:{w:26,h:34},M:{w:28,h:36},G:{w:30,h:38},GG:{w:32,h:40},G1:{w:34,h:42},G2:{w:36,h:44},G3:{w:38,h:46},G4:{w:40,h:48}};
let currentSize=null; // tamanho clicado na grade (P, M, G...) pra mostrar o limite
const canvas=$("#designCanvas"), ctx=canvas.getContext("2d");
const money=v=>Number(v||0).toLocaleString("pt-BR",{style:"currency",currency:"BRL"});
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[c]));
const TAB_TITLES={home:'Início',editor:'Personalizar',digital:'Artes digitais',cart:'Carrinho',profile:'Minha conta',admin:'Admin'};
// Troca de tela (o site é uma página só: cada "aba" é uma <section class="tab">).
function tab(id){
  // O Admin não tem endereço próprio: só abre para quem entrou com um login da equipe.
  if(id==='admin'&&!adminKey){ openAdminLogin(); return; }
  document.title=`${TAB_TITLES[id]||'Ripfire'} · Ripfire Studio`;
  if(id!=='admin'){
    countPage(id);
    track('page_view',{page_title:id,page_location:`${location.origin}/${id}`});
  }
  $$('.tab').forEach(x=>x.classList.toggle('active',x.id===id));
  $$('.nav-btn').forEach(x=>x.classList.toggle('active',x.dataset.tab===id));
  document.body.classList.toggle('is-home',id==='home');
  document.body.classList.toggle('is-editor',id==='editor');
  document.body.classList.toggle('is-digital',id==='digital');
  document.body.classList.toggle('is-cart',id==='cart');
  $('#navAccount').classList.toggle('current',id==='profile'||(id==='admin'&&!currentCustomer));
  if(id==='editor') positionPrintArea();
  if(id==='admin') enterAdmin();
  if(id==='profile'){ stat('#profileNotice','',true); loadProfile(); }
  if(id==='cart'){ stat('#cartNotice','',true); loadCart(); }
}

/* ============ Conta do cliente (login/cadastro) ============ */
let currentCustomer=null; // {id,email,full_name,phone,cep,address_number,document,premium_until,token}
function loadCustomerFromStorage(){
  try{ const raw=localStorage.getItem('ripfire_customer'); if(raw) currentCustomer=JSON.parse(raw); }catch{ currentCustomer=null; }
  // Login salvo antes da sessão existir (sem token): o servidor não reconhece, então pede pra entrar de novo.
  if(currentCustomer && !currentCustomer.token){ currentCustomer=null; saveCustomerToStorage(); }
}
function customerHeaders(){return {'X-Customer-Token': currentCustomer?.token||''}}
// Admin logado sem conta de cliente pode criar pedido (de teste).
const adminBuyer=()=>!currentCustomer&&!!adminKey&&adminRole==='admin';
const buyerHeaders=()=>({...customerHeaders(),...(adminBuyer()?{'X-Admin-Token':adminKey}:{})});
// Atualiza os dados da conta (o premium muda quando o pagamento é aprovado).
async function refreshCustomer(){
  if(!currentCustomer) return;
  try{
    const r=await fetch('/api/me',{headers:customerHeaders()});
    if(r.status===401){ currentCustomer=null; saveCustomerToStorage(); }
    else if(r.ok){ currentCustomer={...currentCustomer,...await r.json().catch(()=>({}))}; saveCustomerToStorage(); }
  }catch{}
  renderAccountBoxes();
}
function saveCustomerToStorage(){
  try{ if(currentCustomer) localStorage.setItem('ripfire_customer', JSON.stringify(currentCustomer)); else localStorage.removeItem('ripfire_customer'); }catch{}
}
// Nome do pedido de teste do Admin: o usuário com espaços (LuisPerazza -> Luis Perazza).
// O "teste" já vai marcado no pedido (TESTE no Admin e no txt da produção).
function adminDisplayName(){
  return String(adminUser||'Admin').replace(/([a-zà-ÿ])([A-Z])/g,'$1 $2').replace(/[_.]+/g,' ').trim()||'Admin';
}
function customerPayload(){
  const c=currentCustomer||(adminBuyer()?{full_name:adminDisplayName()}:{});
  return {name:c.full_name||'', email:c.email||'', whatsapp:c.phone||'', cep:c.cep||'', address_number:c.address_number||'', document:c.document||''};
}
// Botão do menu: "Entrar", ou a inicial + primeiro nome do cliente logado,
// ou o usuário da equipe (aí ele leva ao painel do Admin).
function renderNavAccount(){
  const cust=!!currentCustomer, staff=!cust&&!!adminKey, logged=cust||staff;
  const name=cust?((currentCustomer.full_name||'').trim().split(/\s+/)[0]||'Minha conta'):staff?(adminUser||'Equipe'):'Entrar';
  $('#navAvatar').hidden=!logged;
  setAvatar($('#navAvatar'),cust?currentCustomer.avatar_url:'',cust?customerInitial():staff?String(adminUser||'?').charAt(0).toUpperCase():'');
  $('#navAccountLabel').textContent=cust?(customerFirstName()||'Minha conta'):name;
  $('#navAccount').classList.toggle('logged',logged);
  $('#navAccount').classList.toggle('staff',staff);
  $('#navAccount').title=staff?'Painel da equipe':cust?'Minha conta':'';
}
function renderAccountBoxes(){
  const logged=!!currentCustomer;
  [['accountInfoShirt','openAuthShirt','logoutBtnShirt'],['accountInfoGang','openAuthGang','logoutBtnGang']].forEach(([infoId,openId,logoutId])=>{
    $('#'+infoId).textContent = logged ? `Logado como ${currentCustomer.full_name} (${currentCustomer.email})` : 'Você ainda não entrou com uma conta.';
    $('#'+openId).hidden = logged;
    $('#'+logoutId).hidden = !logged;
  });
  renderNavAccount();
  $('.nav-btn[data-tab="admin"]').hidden=!(adminKey&&logged);
  if(CONFIG) updatePrice(); // premium muda o preço do metro do DTF
  renderLibrary(); // selos e botões mudam com a conta
  syncLibAccess(); // conta interna entrou/saiu: as pastas da empresa aparecem/somem
  renderCartLabel();
  refreshCartCount();
}
const customerInitial=()=>(currentCustomer?.nickname||currentCustomer?.full_name||currentCustomer?.email||'?').trim().charAt(0).toUpperCase();
// Como o cliente quer ser chamado; sem apelido, o primeiro nome.
const customerFirstName=()=>(currentCustomer?.nickname||'').trim()||((currentCustomer?.full_name||'').trim().split(/\s+/)[0]||'');
// Bolinha do perfil: a foto, ou a inicial quando não tem foto.
function setAvatar(el,url,initial){
  if(!el) return;
  el.classList.toggle('has-photo',!!url);
  el.innerHTML=url?`<img src="${esc(url)}" alt="">`:esc(initial||'');
}
/* ============ Contagem anônima de páginas ============ */
// Só "dia, página, +1" no servidor: sem cookie, sem IP gravado, sem
// identificador. Não depende de consentimento e conta todo mundo (o GA só
// conta quem aceita). keepalive: não se perde se a pessoa sair da página.
function countPage(page){
  try{ fetch('/api/metrics/hit',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({page})}).catch(()=>{}); }catch{}
}
// Uma visita por aba aberta (o sessionStorage some quando fecha a aba; nada vai pro servidor além do +1).
try{ if(!sessionStorage.getItem('rf_visit')){ sessionStorage.setItem('rf_visit','1'); countPage('visit'); } }catch{}

/* ============ Cookies e consentimento ============ */
// Necessário (sempre ligado, não pede aceite): o login salvo no localStorage.
// Opcionais, cada um só carrega com permissão:
//   google    → script do "Entrar com Google" (cookies do Google)
//   analytics → Google Analytics 4 (GA4_MEASUREMENT_ID no .env)
//   marketing → Pixel da Meta, Facebook/Instagram (META_PIXEL_ID no .env)
//   Google Tag Manager (GTM_CONTAINER_ID) carrega com qualquer um dos dois e
//   recebe o Consent Mode v2 com o que foi permitido.
// Mudou o que o site usa? Suba CONSENT_VERSION para todo mundo ver o aviso de novo.
const CONSENT_KEY='ripfire_consent', CONSENT_VERSION=2;
const CONSENT_KINDS=['google','analytics','marketing'];
function getConsent(){
  try{ const c=JSON.parse(localStorage.getItem(CONSENT_KEY)||'null'); return c&&c.v===CONSENT_VERSION?c:null; }catch{ return null; }
}
const loaded={google:false,analytics:false,marketing:false}; // o que já rodou nesta página
let gtmGranted=null; // permissões com que o GTM foi carregado ({analytics,marketing})
function loadScript(src){const s=document.createElement('script');s.src=src;s.async=true;document.head.appendChild(s)}
// choice: {google,analytics,marketing}; true/false liga ou desliga todos.
function saveConsent(choice){
  const c=Object.fromEntries(CONSENT_KINDS.map(k=>[k,typeof choice==='object'?!!choice[k]:!!choice]));
  try{ localStorage.setItem(CONSENT_KEY,JSON.stringify({v:CONSENT_VERSION,...c,at:new Date().toISOString()})); }catch{}
  $('#cookieBanner').hidden=true;
  // Script de terceiro que já rodou só sai recarregando. O GA é desligado antes,
  // senão ele grava o cookie de novo enquanto a página fecha.
  const gtmLost=gtmGranted&&((gtmGranted.analytics&&!c.analytics)||(gtmGranted.marketing&&!c.marketing));
  if(gtmLost||CONSENT_KINDS.some(k=>loaded[k]&&!c[k])){
    if(CONFIG?.ga4_id) window['ga-disable-'+CONFIG.ga4_id]=true;
    clearTrackingCookies({analytics:!c.analytics,marketing:!c.marketing});
    return location.reload();
  }
  applyConsent();
}
// Apaga os cookies de métricas (_ga, _ga_<ID>...) e/ou de anúncios (_fbp, _fbc) do nosso domínio.
function clearTrackingCookies(kinds){
  const host=location.hostname, domains=['', host, '.'+host.split('.').slice(-2).join('.')];
  const re=new RegExp('^('+[kinds.analytics&&'_ga|_gid|_gat',kinds.marketing&&'_fbp|_fbc'].filter(Boolean).join('|')+')');
  if(re.source==='^()') return;
  document.cookie.split(';').map(x=>x.split('=')[0].trim()).filter(n=>re.test(n))
    .forEach(n=>domains.forEach(d=>{document.cookie=`${n}=; Max-Age=0; path=/${d?'; domain='+d:''}`}));
}
function applyConsent(){
  const c=getConsent()||{};
  // Sobrou cookie de algo que não está permitido (retirada, ou aceite antigo)? Some aqui.
  clearTrackingCookies({analytics:!c.analytics,marketing:!c.marketing});
  if(c.google&&!loaded.google){ loaded.google=true; loadScript('https://accounts.google.com/gsi/client'); }
  if(c.analytics&&CONFIG?.ga4_id&&!loaded.analytics){
    loaded.analytics=true;
    window.dataLayer=window.dataLayer||[];
    window.gtag=function(){dataLayer.push(arguments)};
    gtag('js',new Date());
    gtag('config',CONFIG.ga4_id); // já registra a primeira visualização de página
    loadScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(CONFIG.ga4_id)}`);
  }
  if((c.analytics||c.marketing)&&CONFIG?.gtm_id){
    const g=v=>v?'granted':'denied', state={analytics_storage:g(c.analytics),ad_storage:g(c.marketing),ad_user_data:g(c.marketing),ad_personalization:g(c.marketing)};
    window.dataLayer=window.dataLayer||[];
    window.gtag=window.gtag||function(){dataLayer.push(arguments)};
    if(!gtmGranted){
      // Consent Mode v2: tudo negado por padrão e liberado só o que a pessoa aceitou,
      // antes do GTM carregar. As tags do Google dentro dele respeitam isso sozinhas.
      gtag('consent','default',{analytics_storage:'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});
      gtag('consent','update',state);
      dataLayer.push({'gtm.start':Date.now(),event:'gtm.js'});
      loadScript(`https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(CONFIG.gtm_id)}`);
    }else gtag('consent','update',state); // liberou mais coisa depois: só avisa o GTM
    gtmGranted={analytics:!!c.analytics,marketing:!!c.marketing};
  }
  if(c.marketing&&CONFIG?.meta_pixel_id&&!loaded.marketing){
    loaded.marketing=true;
    // Mesmo carregador do código oficial da Meta, só que legível: guarda as chamadas até o script chegar.
    const fbq=window.fbq=function(){fbq.callMethod?fbq.callMethod.apply(fbq,arguments):fbq.queue.push(arguments)};
    window._fbq=fbq; fbq.push=fbq; fbq.loaded=true; fbq.version='2.0'; fbq.queue=[];
    loadScript('https://connect.facebook.net/en_US/fbevents.js');
    fbq('init',CONFIG.meta_pixel_id); fbq('track','PageView');
  }
}
// Evento nos dois (nomes do GA4; a Meta usa os equivalentes). Sem consentimento, não faz nada.
const META_EVENTS={page_view:'PageView',sign_up:'CompleteRegistration',begin_checkout:'InitiateCheckout',purchase:'Purchase'};
function track(name,params={}){
  try{
    // No GTM, no formato de e-commerce do GA4 (os gatilhos usam o nome do evento).
    if(gtmGranted){
      const {transaction_id,value,currency,items,...rest}=params;
      if(value!=null){ dataLayer.push({ecommerce:null}); dataLayer.push({event:name,ecommerce:{transaction_id,value,currency:currency||'BRL',items},...rest}); }
      else dataLayer.push({event:name,...rest});
    }
    if(loaded.analytics) gtag('event',name,params);
    if(loaded.marketing&&META_EVENTS[name]) fbq('track',META_EVENTS[name],params.value!=null?{value:params.value,currency:params.currency||'BRL'}:{},
      params.transaction_id?{eventID:params.transaction_id}:undefined); // mesmo id do evento do servidor
  }catch{}
}
// Vai junto com o pedido: o servidor manda a compra pro GA/Meta quando o
// pagamento for aprovado, mesmo que a pessoa feche a aba. Só com consentimento,
// e só identificadores anônimos dos próprios cookies do GA e da Meta.
function trackingContext(){
  const c=getConsent()||{}, ctx={analytics:!!(c.analytics&&(loaded.analytics||gtmGranted?.analytics)),marketing:!!(c.marketing&&(loaded.marketing||gtmGranted?.marketing))};
  const cookie=n=>(document.cookie.match(new RegExp('(?:^|; )'+n+'=([^;]*)'))||[])[1]||'';
  if(ctx.analytics){
    ctx.ga_client_id=cookie('_ga').split('.').slice(2).join('.'); // GA1.1.123.456 -> 123.456
    const s=CONFIG.ga4_id?cookie('_ga_'+CONFIG.ga4_id.replace(/^G-/,'')):''; // GS1.1.<sessão>... ou GS2.1.s<sessão>$...
    ctx.ga_session_id=(s.match(/^GS2\.\d\.s(\d+)/)||s.match(/^GS1\.\d\.(\d+)/)||[])[1]||'';
  }
  if(ctx.marketing){ ctx.fbp=cookie('_fbp'); ctx.fbc=cookie('_fbc'); }
  return ctx;
}
// Compra aprovada conta uma vez só por pedido, mesmo voltando várias vezes à página.
function trackPurchase(orderId,orderNumber,value){
  let done=[]; try{ done=JSON.parse(localStorage.getItem('ripfire_tracked')||'[]'); }catch{}
  if(done.includes(orderId)) return;
  track('purchase',{transaction_id:orderNumber,value:Number(value)||0,currency:'BRL'});
  try{ localStorage.setItem('ripfire_tracked',JSON.stringify([...done,orderId].slice(-50))); }catch{}
}
function openCookiePrefs(){
  const c=getConsent()||{};
  CONSENT_KINDS.forEach(k=>{const box=$('#cookie_'+k); if(box) box.checked=!!c[k];});
  $('#cookieDetails').hidden=false; $('#cookieSave').hidden=false; $('#cookieCustomize').hidden=true;
  $('#cookieBanner').hidden=false;
}
// Roda depois do /api/config: o aviso só lista o que está configurado no servidor.
function initConsent(){
  const on={google:!!CONFIG.google_client_id,analytics:!!(CONFIG.ga4_id||CONFIG.gtm_id),marketing:!!(CONFIG.meta_pixel_id||CONFIG.gtm_id)};
  CONSENT_KINDS.forEach(k=>{$('#cookieRow_'+k).hidden=!on[k]});
  $('#cookieTrackNote').textContent=on.analytics||on.marketing
    ?'Login com Google, métricas e anúncios só se você permitir.'
    :'Login com Google só se você permitir; sem publicidade.';
  $('#cookieAccept').onclick=()=>saveConsent(true);
  $('#cookieReject').onclick=()=>saveConsent(false);
  $('#cookieCustomize').onclick=openCookiePrefs;
  $('#cookieSave').onclick=()=>saveConsent(Object.fromEntries(CONSENT_KINDS.map(k=>[k,!!$('#cookie_'+k)?.checked])));
  $('#cookiePrefsLink').onclick=ev=>{ev.preventDefault();openCookiePrefs()};
  if(!getConsent()) $('#cookieBanner').hidden=false;
  applyConsent();
}

let googleButtonRendered=false, googleInitAttempts=0;
function ensureGoogleButton(){
  const clientId=CONFIG&&CONFIG.google_client_id;
  // Sem Google configurado (ou o script dele não carregou), o bloco some: o
  // cliente via um botão "indisponível" desabilitado.
  if(!clientId){ $('#authGoogle').hidden=true; return; }
  // Sem permissão: um botão nosso no lugar; clicar nele é o aceite e carrega o Google.
  const allowed=!!getConsent()?.google;
  $('#googleConsent').hidden=allowed;
  if(!allowed) return;
  if(googleButtonRendered) return;
  if(!window.google||!google.accounts||!google.accounts.id){
    if(googleInitAttempts++<20) setTimeout(ensureGoogleButton,250);
    else $('#authGoogle').hidden=true; // script do Google não carregou
    return;
  }
  google.accounts.id.initialize({client_id:clientId, callback:handleGoogleCredential});
  google.accounts.id.renderButton($('#googleBtnContainer'),{theme:'outline',size:'large',shape:'pill',width:Math.min(380,$('#googleBtnContainer').clientWidth||380),text:'continue_with'});
  googleButtonRendered=true;
}
async function handleGoogleCredential(response){
  try{
    const r=await fetch('/api/auth/google',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({credential:response.credential})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Erro ao entrar com Google.');
    currentCustomer=d; saveCustomerToStorage(); renderAccountBoxes();
    stat('#authStatus','Login com Google realizado!',true);
    setTimeout(()=>$('#authModal').close(),500);
  }catch(e){ stat('#authStatus',e.message,false); }
}
// Caixa de entrar/criar conta (logado, o botão do menu leva pra "Minha conta").
function openAuthModal(){
  switchAuthTab('login');
  $('#authModal').showModal();
  ensureGoogleButton(); // depois do showModal: o botão do Google mede a largura da caixa
  $('#loginEmail').focus(); // senão o foco cai no × de fechar
}
function switchAuthTab(tabName){
  $$('.auth-tab').forEach(b=>b.classList.toggle('active', b.dataset.authtab===tabName));
  $('#authLoginForm').hidden = tabName!=='login';
  $('#authRegisterForm').hidden = tabName!=='register';
  $('#authForgotForm').hidden = true;
  $('#loginCodeWrap').hidden = true; $('#loginCode').value = '';
  $('#authGuest').classList.remove('forgot-mode');
  $('#authTitle').textContent = tabName==='login' ? 'Bem-vindo de volta' : 'Crie sua conta';
  $('#authSubtitle').textContent = tabName==='login' ? 'Entre para baixar artes e finalizar seus pedidos.' : 'Leva menos de um minuto e já libera as artes grátis.';
  $('#authStatus').textContent=''; $('#authStatus').className='';
}
function formatPhoneBR(raw){
  let digits=raw.replace(/\D/g,'');
  if(digits.startsWith('55')) digits=digits.slice(2);
  digits=digits.slice(0,11);
  const ddd=digits.slice(0,2), rest=digits.slice(2);
  let out='+55';
  if(ddd) out+=' '+ddd;
  if(rest) out+=' '+(rest.length>4 ? rest.slice(0,rest.length-4)+'-'+rest.slice(-4) : rest);
  return out;
}
function formatCpfCnpj(raw){
  let digits=raw.replace(/\D/g,'');
  if(digits.length<=11){
    digits=digits.slice(0,11);
    const p1=digits.slice(0,3),p2=digits.slice(3,6),p3=digits.slice(6,9),p4=digits.slice(9,11);
    let out=p1;
    if(p2) out+='.'+p2;
    if(p3) out+='.'+p3;
    if(p4) out+='-'+p4;
    return out;
  }
  digits=digits.slice(0,14);
  const p1=digits.slice(0,2),p2=digits.slice(2,5),p3=digits.slice(5,8),p4=digits.slice(8,12),p5=digits.slice(12,14);
  let out=p1;
  if(p2) out+='.'+p2;
  if(p3) out+='.'+p3;
  if(p4) out+='/'+p4;
  if(p5) out+='-'+p5;
  return out;
}
function bindMaskedInput(el,formatter){
  el.addEventListener('focus',()=>{ if(!el.value) el.value=formatter(''); });
  el.addEventListener('input',()=>{ el.value=formatter(el.value); });
  // Não manda só o "+55" do foco quando a pessoa não digitou nada.
  el.addEventListener('blur',()=>{ if(el.value===formatter('')) el.value=''; });
}
function bindThemeToggle(){
  const btn=$('#themeToggle'); if(!btn||!window.rfTheme) return;
  const sync=()=>{ const dark=rfTheme.get()==='dark';
    btn.setAttribute('aria-label',dark?'Mudar para o tema claro':'Mudar para o tema escuro');
    btn.title=dark?'Tema claro':'Tema escuro'; btn.setAttribute('aria-pressed',String(dark)); };
  btn.onclick=()=>{ rfTheme.toggle(); sync(); if(typeof render==='function') render(); if(typeof renderGangCanvas==='function') renderGangCanvas(); if(ADM&&ADM.dash&&ADM.pane==='dash') renderDashboard(); };
  sync();
}
function showForgot(){
  $('#authLoginForm').hidden=true; $('#authForgotForm').hidden=false;
  $('#authGuest').classList.add('forgot-mode');
  $('#authTitle').textContent='Esqueceu a senha?';
  $('#authSubtitle').textContent='Sem problema: a gente manda um link para o seu e-mail.';
  $('#forgotEmail').value=$('#loginEmail').value; $('#authStatus').textContent=''; $('#forgotEmail').focus();
}
async function submitForgot(){
  const email=$('#forgotEmail').value.trim();
  if(!email) return stat('#authStatus','Digite o seu e-mail.',false);
  const btn=$('#forgotSubmitBtn'); btn.disabled=true;
  const staff=!email.includes('@');
  try{
    const r=await fetch(staff?'/api/admin/forgot':'/api/auth/forgot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(staff?{user:email}:{email})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Não foi possível enviar agora.');
    stat('#authStatus',d.message,true);
    if(d.by_whatsapp){
      const wa=document.querySelector('.site-footer a[href*="wa.me"]');
      if(wa) $('#authStatus').insertAdjacentHTML('beforeend',` <a href="${wa.href}" target="_blank" rel="noopener">Abrir WhatsApp da loja</a>`);
    }
  }catch(e){ stat('#authStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
/* Link do e-mail: /?redefinir=TOKEN (cliente) ou /?redefinir-admin=TOKEN (equipe). */
let resetCtx=null;
function openResetFromUrl(){
  const q=new URLSearchParams(location.search), t=q.get('redefinir'), ta=q.get('redefinir-admin');
  if(!t&&!ta) return;
  history.replaceState(null,'',location.pathname+location.hash); // o token não fica no histórico
  resetCtx={token:t||ta, admin:!!ta};
  $('#resetTitle').textContent=resetCtx.admin?'Senha nova do Admin':'Criar senha nova';
  $('#resetHint').textContent=resetCtx.admin?'Use pelo menos 12 caracteres. Depois entre com a senha nova e o código do app autenticador.':'Use pelo menos 8 caracteres.';
  $('#resetPass1').value=''; $('#resetPass2').value=''; $('#resetStatus').textContent='';
  $('#resetModal').showModal(); $('#resetPass1').focus();
}
async function submitReset(){
  const p1=$('#resetPass1').value, p2=$('#resetPass2').value;
  if(!p1) return stat('#resetStatus','Digite a senha nova.',false);
  if(p1!==p2) return stat('#resetStatus','As duas senhas não são iguais.',false);
  const btn=$('#resetSubmitBtn'); btn.disabled=true;
  try{
    const r=await fetch(resetCtx.admin?'/api/admin/reset':'/api/auth/reset',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:resetCtx.token,password:p1})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Não foi possível salvar.');
    if(resetCtx.admin){
      stat('#resetStatus','Senha alterada! Entre no Admin com a senha nova.',true);
      setTimeout(()=>{ $('#resetModal').close(); openAdminLogin(); $('#loginEmail').value=d.user||''; $('#loginPassword').focus(); },1200);
    }else{
      currentCustomer=d; saveCustomerToStorage(); renderAccountBoxes();
      stat('#resetStatus','Senha alterada! Você já está logado.',true);
      setTimeout(()=>$('#resetModal').close(),1200);
    }
  }catch(e){ stat('#resetStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
async function submitLogin(){
  const email=$('#loginEmail').value.trim(), password=$('#loginPassword').value;
  if(!email||!password) return stat('#authStatus','Preencha e-mail (ou usuário) e senha.',false);
  try{
    // Sem "@": pode ser conta de cliente com nome de usuário (ex.: ProducaoRF);
    // se não for, o servidor responde 404 e vale o login da equipe.
    const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})});
    const d=await r.json().catch(()=>({}));
    if(!email.includes('@')&&r.status===404){ await submitStaffLogin(email,password); return; }
    if(!r.ok) throw new Error(d.detail||'Erro ao entrar.');
    currentCustomer=d; saveCustomerToStorage(); renderAccountBoxes();
    stat('#authStatus','Login realizado!',true);
    setTimeout(()=>$('#authModal').close(),500);
  }catch(e){ stat('#authStatus',e.message,false); }
}
// Clique duplo em "Criar conta" mandava dois cadastros: o 2º dava erro na tela
// mesmo com a conta criada. Enquanto um envio está em andamento, ignora o outro.
let registerBusy=false;
async function submitRegister(){
  if(registerBusy) return;
  const payload={
    full_name:$('#regName').value.trim(),
    email:$('#regEmail').value.trim(),
    password:$('#regPassword').value,
    phone:$('#regPhone').value.trim(),
    cep:$('#regCep').value.trim(),
    address_number:$('#regNumber').value.trim(),
    document:$('#regDocument').value.trim()
  };
  if(!payload.full_name||!payload.email||!payload.password) return stat('#authStatus','Preencha nome, e-mail e senha.',false);
  const bad=profileFieldProblem(payload);
  if(bad) return stat('#authStatus',bad,false);
  registerBusy=true;
  stat('#authStatus','Criando sua conta...',true);
  try{
    const r=await fetch('/api/auth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Erro ao cadastrar.');
    currentCustomer=d; saveCustomerToStorage(); renderAccountBoxes();
    track('sign_up',{method:'email'});
    stat('#authStatus','Conta criada!',true);
    setTimeout(()=>$('#authModal').close(),500);
  }catch(e){ stat('#authStatus',e.message,false); }
  finally{ registerBusy=false; }
}
function logoutCustomer(){
  if(currentCustomer?.token) fetch('/api/auth/logout',{method:'POST',headers:customerHeaders()}).catch(()=>{});
  currentCustomer=null; profileData=null; saveCustomerToStorage(); renderAccountBoxes();
  if($('#profile').classList.contains('active')) tab('home');
}

async function fetchConfigWithRetry(tries=20){for(let i=0;;i++){try{const r=await fetch('/api/config',{cache:'no-store'});if(!r.ok)throw new Error('HTTP '+r.status);return await r.json().catch(()=>({}))}catch(e){if(i>=tries-1)throw e;await new Promise(res=>setTimeout(res,500))}}}
/* Preenchimento automático: campo sem dado pessoal (medidas, quantidades,
   buscas, campos do Admin) não recebe sugestão do navegador. Antes o Chrome
   chutava e enchia esses campos com e-mail, nome ou CEP. Os campos de dados
   pessoais já dizem no HTML o que são (name, email, tel, postal-code...). */
function guardAutofill(root=document){
  const skip=/^(checkbox|radio|file|range|color|hidden|button|submit|reset|image)$/i;
  root.querySelectorAll?.('input:not([autocomplete]),textarea:not([autocomplete])').forEach(el=>{
    if(!skip.test(el.type||'')) el.setAttribute('autocomplete','off');
  });
}
async function init(){
  guardAutofill();
  new MutationObserver(ms=>ms.forEach(m=>m.addedNodes.forEach(n=>{ if(n.nodeType===1){ if(n.matches?.('input,textarea')) guardAutofill(n.parentNode); else guardAutofill(n); } })))
    .observe(document.body,{childList:true,subtree:true});
  CONFIG=await fetchConfigWithRetry();
  initConsent();          // depende do CONFIG: o aviso lista só o que está configurado
  countPage('home');
  gangHeightCm=sheetMinHeightCm();
  loadCustomerFromStorage();
  fillConfig();
  bind();
  renderAccountBoxes();
  refreshCustomer();
  loadLibrary();
  await loadArtworks();
  await loadShirtMockups();
  toggleSale(); updateShirtVisual(); updatePrice(); render();
  renderGangList(); renderMockupsList();
  window.addEventListener('resize',positionPrintArea);
  window.addEventListener('hashchange',openAdminFromHash);
  restoreAdminSession();
  openAdminFromHash();
  // Link do e-mail de lembrete (/#carrinho): abre o carrinho (ou o login antes).
  if(location.hash==='#carrinho'){
    history.replaceState(null,'',location.pathname+location.search);
    if(currentCustomer) tab('cart'); else openAuthModal();
  }
  openResetFromUrl();
  handlePaymentReturn();  // volta do Mercado Pago (?mp=retorno)
}
function fillConfig(){
  currentModel=CONFIG.shirt_models[0]?.id||'regular';
  $('#shirtModelTabs').innerHTML=CONFIG.shirt_models.map(x=>`<button type="button" class="model-tab${x.id===currentModel?' active':''}" data-model="${x.id}">${x.name}</button>`).join('');
  $$('#shirtModelTabs [data-model]').forEach(b=>b.onclick=()=>{
    currentModel=b.dataset.model;
    $$('#shirtModelTabs [data-model]').forEach(x=>x.classList.toggle('active',x===b));
    renderFabrics();renderSizeGrid();updateShirtVisual();updatePrice();render();
  });
  $('#shirtFabric').onchange=updatePrice;
  renderFabrics();
  $('#shirtColor').innerHTML=CONFIG.shirt_colors.map(x=>`<option>${x}</option>`).join('');
  $('#mockupModel').innerHTML=CONFIG.shirt_models.map(x=>`<option value="${x.id}">${x.name}</option>`).join('');
  $('#mockupColor').innerHTML=CONFIG.shirt_colors.map(x=>`<option>${x}</option>`).join('');
  renderSizeGrid();
  $('#aiStatus').textContent=CONFIG.ai_enabled?`IA ativa: ${CONFIG.ai_model}`:'IA desativada até configurar .env';
  $('#gangAiStatus').textContent=CONFIG.ai_enabled?`IA ativa: ${CONFIG.ai_model}`:'IA desativada até configurar .env';
  $$('.ai-tool').forEach(el=>el.hidden=!(AI_UI_ENABLED&&CONFIG.ai_enabled));
}
// "Criar com IA" fora do site por enquanto. Pra voltar: true (e OPENAI_API_KEY no servidor).
const AI_UI_ENABLED=false;
function bind(){
  $$('.nav-btn').forEach(b=>b.onclick=()=>tab(b.dataset.tab));$('#homeLogo').onclick=()=>{tab('home');window.scrollTo({top:0,behavior:'smooth'})};$('#startCustomize').onclick=()=>tab('editor');
  $('#openAuthShirt').onclick=openAuthModal;$('#openAuthGang').onclick=openAuthModal;
  $('#navAccount').onclick=()=>currentCustomer?tab('profile'):adminKey?tab('admin'):openAuthModal();
  $('#cartCheckout').onclick=checkoutCart;
  $$('#cart [data-go-editor]').forEach(b=>b.onclick=()=>tab('editor'));
  $('#logoutBtnShirt').onclick=logoutCustomer;$('#logoutBtnGang').onclick=logoutCustomer;
  $$('#profile [data-pview]').forEach(b=>b.onclick=()=>{profileView=b.dataset.pview;renderProfile()});
  $('#pfSave').onclick=saveProfile;$('#pfPasswordSave').onclick=savePassword;
  $('#profileAvatar').onclick=$('#pfPhotoPick').onclick=()=>$('#pfPhotoInput').click();
  $('#pfPhotoInput').onchange=e=>uploadProfilePhoto(e.target.files[0]);
  $('#pfPhotoRemove').onclick=removeProfilePhoto;
  $('#profileEditBtn').onclick=()=>{profileView='data';renderProfile();$('#profileDataPanel').scrollIntoView({behavior:'smooth',block:'start'});setTimeout(()=>$('#pfName').focus({preventScroll:true}),400)};
  $('#pfCep').addEventListener('input',()=>{ if($('#pfCep').value.replace(/\D/g,'').length===8) lookupCep(); });
  $('#pfState').addEventListener('input',e=>{e.target.value=e.target.value.replace(/[^a-z]/gi,'').toUpperCase().slice(0,2)});
  $('#pfInstagram').addEventListener('input',e=>{e.target.value=e.target.value.replace(/^@+/,'').replace(/\s/g,'')});
  $('#pfPasswordToggle').onclick=()=>{$('#pfPasswordForm').hidden=!$('#pfPasswordForm').hidden};
  $('#pfLogout').onclick=logoutCustomer;
  $('#pfExport').onclick=exportMyData;
  $('#pfDeleteToggle').onclick=()=>{$('#pfDeleteForm').hidden=!$('#pfDeleteForm').hidden};
  $('#pfDeleteSave').onclick=deleteMyAccount;
  $('#refreshLgpd').onclick=loadLgpdRequests;
  bindAdmin();
  $('#backupNow').onclick=backupNow;
  bindMaskedInput($('#pfPhone'),formatPhoneBR);bindMaskedInput($('#pfDocument'),formatCpfCnpj);
  $('#pfCep').addEventListener('input',e=>{e.target.value=formatCep(e.target.value)});
  $('#regCep').addEventListener('input',e=>{e.target.value=formatCep(e.target.value)});
  $$('.auth-tab').forEach(b=>b.onclick=()=>switchAuthTab(b.dataset.authtab));
  $('#loginSubmitBtn').onclick=submitLogin;$('#registerSubmitBtn').onclick=submitRegister;
  bindMaskedInput($('#regPhone'),formatPhoneBR);bindMaskedInput($('#regDocument'),formatCpfCnpj);
  $('#googleConsentBtn').onclick=()=>{saveConsent({...(getConsent()||{}),google:true});googleInitAttempts=0;ensureGoogleButton()};
  // Enter dentro de um <form method="dialog"> "clica" no primeiro botão do
  // form, que é o × de fechar: o modal sumia em vez de entrar/cadastrar.
  const onEnter=(sels,fn)=>sels.forEach(s=>$(s).addEventListener('keydown',ev=>{if(ev.key==='Enter'){ev.preventDefault();fn()}}));
  onEnter(['#loginEmail','#loginPassword','#loginCode'],submitLogin);
  bindThemeToggle();
  $('#forgotLink').onclick=showForgot; $('#forgotBack').onclick=()=>switchAuthTab('login');
  $('#forgotSubmitBtn').onclick=submitForgot; onEnter(['#forgotEmail'],submitForgot);
  $('#resetSubmitBtn').onclick=submitReset; onEnter(['#resetPass1','#resetPass2'],submitReset);
  onEnter(['#regName','#regEmail','#regPassword','#regPhone','#regCep','#regNumber','#regDocument'],submitRegister);
  $('#saleType').onchange=()=>{toggleSale();updatePrice()};$('#shirtColor').onchange=updateShirtVisual;$('#sizeGrid').oninput=updatePrice;
  $$('#sideTabs [data-side]').forEach(b=>b.onclick=()=>selectSide(b.dataset.side));
  // Camisa aceita os mesmos arquivos da chapa de DTF: PDF e TIFF viram imagem aqui mesmo.
  const addShirtFile=async f=>{
    if(!f) return;
    const kind=gangFileKind(f);
    if(!kind) return alert('Use PNG, JPG, WEBP, PDF ou TIFF.');
    try{
      if(kind==='png'){ await addImage(URL.createObjectURL(f),'UPLOAD',null,{dpi:await artDpi(f)}); return; }
      const p=kind==='pdf'?await pdfPreview(f):await tiffPreview(f);
      await addImage(p.url,'UPLOAD',null,p.widthCm?{widthCm:p.widthCm}:{dpi:Number(CONFIG.dpi)||300});
    }catch(err){ console.error(err); alert(err.message||'Não foi possível abrir esse arquivo.'); }
  };
  $('#uploadArt').onchange=e=>{addShirtFile(e.target.files[0]);e.target.value=''};
  const shirtDropEl=$('#shirtDrop');
  ['dragenter','dragover'].forEach(evt=>shirtDropEl.addEventListener(evt,ev=>{ev.preventDefault();shirtDropEl.classList.add('drag')}));
  ['dragleave','dragend'].forEach(evt=>shirtDropEl.addEventListener(evt,()=>shirtDropEl.classList.remove('drag')));
  shirtDropEl.addEventListener('drop',ev=>{ev.preventDefault();shirtDropEl.classList.remove('drag');addShirtFile(ev.dataTransfer.files[0])});
  $$('[data-open-arts]').forEach(b=>b.onclick=openArtPicker);
  $$('[data-ap-close]').forEach(b=>b.onclick=()=>$('#artPickerModal').close());
  $('#generateAI').onclick=generateAI;$('#deleteSelected').onclick=()=>{if(!selected)return;elements=elements.filter(e=>e!==selected);sidesElements[currentSide]=elements;selected=null;render()};
  $('#centerSelected').onclick=()=>{if(selected){const r=limitRect();selected.x=r.x+r.w/2;selected.y=r.y+r.h/2;clampDragToCanvas(selected);render()}};$('#bringFront').onclick=()=>{if(selected){elements=elements.filter(e=>e!==selected);elements.push(selected);sidesElements[currentSide]=elements;render()}};
  $('#shirtHandleRotate').onclick=()=>{if(!selected)return;selected.rotation=((selected.rotation||0)+90)%360;clampResizeToCanvas(selected);clampDragToCanvas(selected);render()};
  $('#shirtHandleResize').onpointerdown=ev=>{if(!selected)return;ev.preventDefault();ev.stopPropagation();shirtResize={piece:selected,pointerId:ev.pointerId};canvas.setPointerCapture(ev.pointerId)};
  $('#maxSelected').onclick=maxSelectedArt;
  bindPrintAreaDrag();
  canvas.onkeydown=shirtKeydown;
  // Alça de esticar pelo teclado: cada seta mexe só um eixo, como arrastar a alça.
  $('#shirtHandleResize').onkeydown=ev=>{
    const f={ArrowRight:[1,0],ArrowLeft:[-1,0],ArrowUp:[0,1],ArrowDown:[0,-1]}[ev.key];
    if(!f||!selected) return;
    ev.preventDefault();
    const step=ev.shiftKey?0.2:0.05;
    selected.scaleX*=1+f[0]*step; selected.scaleY*=1+f[1]*step;
    clampResizeToCanvas(selected); clampDragToCanvas(selected); render(); announce(describeSelected());
  };
  canvas.onpointerdown=pointerDown;canvas.onpointermove=pointerMove;window.onpointerup=()=>{dragging=null;if(shirtResize){canvas.hasPointerCapture(shirtResize.pointerId)&&canvas.releasePointerCapture(shirtResize.pointerId);shirtResize=null}};
  $('#checkoutBtn').onclick=createOrder;$('#refreshOrders').onclick=enterAdmin;
  $('#gangDropClear').onclick=ev=>{ev.preventDefault();ev.stopPropagation();clearGangPending();stat('#gangAddStatus','',true);};
  $('#gangUpload').onchange=onGangUpload;$('#gangAddBtn').onclick=addGangImage;$('#gangAuto').onclick=()=>autoArrangeGang(true);$('#gangReorganize').onclick=()=>autoArrangeGang(true,false);
  $('#gangGenerateAI').onclick=generateGangAI;
  const gangDropEl=$('#gangDrop');
  ['dragenter','dragover'].forEach(evt=>gangDropEl.addEventListener(evt,ev=>{ev.preventDefault();gangDropEl.classList.add('drag')}));
  ['dragleave','dragend'].forEach(evt=>gangDropEl.addEventListener(evt,()=>gangDropEl.classList.remove('drag')));
  gangDropEl.addEventListener('drop',ev=>{
    ev.preventDefault();
    gangDropEl.classList.remove('drag');
    const f=ev.dataTransfer.files[0];
    if(f) handleGangFile(f);
  });
  $('#gangWidthCm').oninput=updateGangHeightPreview;
  $('#gangRotatePiece').onclick=rotateGangSelection;
  $('#gangFlipHBtn').onclick=()=>{if(!gangSelectedSet.size)return;gangSelectedSet.forEach(p=>p.flipX=!p.flipX);renderGangCanvas();};
  $('#gangFlipVBtn').onclick=()=>{if(!gangSelectedSet.size)return;gangSelectedSet.forEach(p=>p.flipY=!p.flipY);renderGangCanvas();};
  $('#checkoutBtnGang').onclick=createGangOrder;
  $('#mockupForm').onsubmit=uploadMockup;
  $('#libCategoryForm').onsubmit=createLibraryCategory;$('#libUploadForm').onsubmit=uploadLibraryArts;
  $('#mockupPhoto').onchange=previewMockupPhoto;
  bindMockupBoxDrag();
  ['mockupX','mockupY','mockupW','mockupH'].forEach(id=>$('#'+id).oninput=updateMockupPreviewBox);
}
// Chapas montadas no editor: DTF Têxtil (rolo de 58,5 cm) e DTF UV (rolo de 29 cm).
const SHEET_TYPES=['DTF_ONLY','DTF_UV'];
function isSheetType(t){return SHEET_TYPES.includes(t)}
var lastSheet='DTF_ONLY'; // a chapa da tela segue o último tipo de chapa escolhido
function sheetType(){const v=$('#saleType')?.value; return isSheetType(v)?v:lastSheet}
function toggleSale(){
  const t=$('#saleType').value, isGang=isSheetType(t);
  $('#editorLayout').classList.toggle('gang-mode', isGang);
  $$('.shirt-only').forEach(el=>el.style.display = isGang ? 'none' : 'block');
  $$('.gang-only').forEach(el=>el.style.display = isGang ? 'block' : 'none');
  if(isGang){ if(t!==lastSheet){ swapGangSheet(lastSheet,t); lastSheet=t; } renderGangCanvas(); }
  else positionPrintArea();
}
// Cada modalidade tem a sua chapa: o que foi montado no DTF Têxtil fica lá, e o
// DTF UV abre com a chapa dele (vazia na primeira vez).
const gangStore={};
function swapGangSheet(from,to){
  gangStore[from]={items:gangItems,pieces:gangPieces,height:gangHeightCm};
  const next=gangStore[to]||{items:[],pieces:[],height:sheetMinHeightCm(to)};
  gangItems=next.items; gangPieces=next.pieces; gangHeightCm=next.height;
  gangAnchor=null; setGangSelection([]);
  clearGangPending(); stat('#gangAddStatus','',true); stat('#checkoutStatusGang','',true);
  renderGangList(); updatePrice();
}
// Malha (só modelos com mais de uma, ex.: Regular Cotton / Algodão), cada uma com seu preço.
function renderFabrics(){
  const m=chosenModel(), fabs=(m&&m.fabrics)||[];
  $('#fabricWrap').hidden=!fabs.length;
  const keep=$('#shirtFabric').value;
  $('#shirtFabric').innerHTML=fabs.map(f=>`<option value="${f.id}">${esc(f.name)} · ${money(f.price)}</option>`).join('');
  if(fabs.some(f=>f.id===keep)) $('#shirtFabric').value=keep;
}
function shirtUnitPrice(){
  const m=chosenModel(); if(!m) return 0;
  if(m.fabrics&&m.fabrics.length){ const f=m.fabrics.find(x=>x.id===$('#shirtFabric').value)||m.fabrics[0]; return Number(f.price)||0; }
  return Number(m.price)||0;
}
function chosenModel(){return CONFIG.shirt_models.find(x=>x.id===currentModel)||CONFIG.shirt_models[0]}
// Cada modelo pode ter a própria lista de tamanhos no config.json (o infantil
// usa 2 a 16); sem lista, vale a geral (P, M, G...).
function modelSizes(){return chosenModel()?.sizes||CONFIG.sizes}
function renderSizeGrid(){
  const sizes=modelSizes(), grid=$('#sizeGrid');
  if(grid.dataset.sizes===sizes.join(',')) return; // mesmos tamanhos: mantém as quantidades digitadas
  grid.dataset.sizes=sizes.join(',');
  if(!sizes.includes(currentSize)) currentSize=null;
  grid.innerHTML=sizes.map(s=>`<div class="size-cell${s===currentSize?' active':''}" data-pick="${esc(s)}"><button type="button" class="size-pick" title="Ver área máxima do tamanho ${esc(s)}">${esc(s)}</button><input data-size="${esc(s)}" type="number" min="0" value="0" aria-label="Quantidade no tamanho ${esc(s)}"></div>`).join('');
  $$('#sizeGrid [data-pick]').forEach(cell=>{
    cell.querySelector('.size-pick').onclick=()=>selectSize(cell.dataset.pick);
    cell.querySelector('input').addEventListener('focus',()=>selectSize(cell.dataset.pick));
  });
}
// min="0" no input não impede digitar -3 ou 1,5: sem isso o total ficava negativo.
const sizeQty=i=>Math.max(0,Math.floor(Number(i.value)||0));
function shirtQty(){return $$('#sizeGrid input').reduce((a,i)=>a+sizeQty(i),0)}
function updatePrice(){
  if(!CONFIG)return;
  const dtf=isSheetType($('#saleType').value), off=dtf?premiumDtfOff():0, vip=dtf?vipPricePerM():0;
  $('#priceNote').hidden=!off&&!vip; $('#priceNote').textContent=vip?`★ VIP: ${money(vip)} por metro`:off?`★ Premium: ${off}% de desconto no metro`:'';
  if(dtf){$('#priceTotal').textContent=money(calcGangTotal());return}
  $('#priceTotal').textContent=money(calcTotal());
}
function calcTotal(){const q=shirtQty(),t=$('#saleType').value,p=CONFIG.pricing,m=chosenModel();if(t==='DTF_ONLY')return q*p.dtf_only_unit;if(t==='DTF_PLUS_SHIRT')return q*(p.dtf_only_unit+m.base_price);return q*shirtUnitPrice()}

/* ---------- Mockup 3D da camiseta (SVG, gerado por parâmetros) ---------- */
const SHIRT_COLOR_HEX={'Preto':'#161616','Branco':'#f7f6f2','Off White':'#e9e2d0','Marrom':'#4a3324'};
const CX=215; // centro horizontal do viewBox (largura 430)
// Cada modelo tem sua silhueta própria: Regular (mais justa e comprida),
// Oversized (ombro caído, mais larga, mangas longas), Baby Look (corte
// feminino, mais justo no corpo). Isso só entra em cena se não houver
// foto cadastrada pra aquela combinação modelo+cor+lado — com as fotos
// reais que você mandou, na prática isso vira só um "reserva".
const SHIRT_PARAMS={
  regular:{collarHalfW:24,neckY:14,neckDip:22,shoulderHalfW:78,shoulderY:28,sleeveTopHalfW:112,sleeveTopY:48,sleeveTipOuterHalfW:126,sleeveTipY:88,sleeveTipInnerHalfW:100,sleeveTipInnerY:108,underarmHalfW:88,underarmY:118,hemTopHalfW:90,hemTopY:140,hemBottomHalfW:84,hemY:505,radius:10},
  oversized:{collarHalfW:26,neckY:16,neckDip:20,shoulderHalfW:92,shoulderY:34,sleeveTopHalfW:140,sleeveTopY:60,sleeveTipOuterHalfW:158,sleeveTipY:110,sleeveTipInnerHalfW:128,sleeveTipInnerY:132,underarmHalfW:108,underarmY:148,hemTopHalfW:112,hemTopY:170,hemBottomHalfW:110,hemY:505,radius:14},
  babylook:{collarHalfW:22,neckY:14,neckDip:18,shoulderHalfW:70,shoulderY:26,sleeveTopHalfW:98,sleeveTopY:44,sleeveTipOuterHalfW:108,sleeveTipY:76,sleeveTipInnerHalfW:86,sleeveTipInnerY:92,underarmHalfW:74,underarmY:100,hemTopHalfW:70,hemTopY:280,hemBottomHalfW:62,hemY:470,radius:10}
};
function shirtPoints(p){
  const right=[
    {x:p.collarHalfW,y:p.neckY},
    {x:p.shoulderHalfW,y:p.shoulderY},
    {x:p.sleeveTopHalfW,y:p.sleeveTopY},
    {x:p.sleeveTipOuterHalfW,y:p.sleeveTipY},
    {x:p.sleeveTipInnerHalfW,y:p.sleeveTipInnerY},
    {x:p.underarmHalfW,y:p.underarmY},
    {x:p.hemTopHalfW,y:p.hemTopY},
    {x:p.hemBottomHalfW,y:p.hemY}
  ];
  const left=[...right].reverse().map(pt=>({x:-pt.x,y:pt.y}));
  return [...right,...left,{x:-p.collarHalfW,y:p.neckY},{x:0,y:p.neckY+p.neckDip}];
}
function roundedPolygonPath(points,radius){
  const n=points.length, d=[];
  const sub=(a,b)=>({x:a.x-b.x,y:a.y-b.y});
  const len=v=>Math.hypot(v.x,v.y);
  const norm=v=>{const l=len(v)||1;return{x:v.x/l,y:v.y/l}};
  for(let i=0;i<n;i++){
    const cur={x:CX+points[i].x,y:points[i].y};
    const prev={x:CX+points[(i-1+n)%n].x,y:points[(i-1+n)%n].y};
    const next={x:CX+points[(i+1)%n].x,y:points[(i+1)%n].y};
    const rIn=Math.min(radius,len(sub(cur,prev))/2), rOut=Math.min(radius,len(sub(next,cur))/2);
    const nIn=norm(sub(prev,cur)), nOut=norm(sub(next,cur));
    const p1={x:cur.x+nIn.x*rIn,y:cur.y+nIn.y*rIn};
    const p2={x:cur.x+nOut.x*rOut,y:cur.y+nOut.y*rOut};
    d.push(i===0?`M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`:`L ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`);
    d.push(`Q ${cur.x.toFixed(1)} ${cur.y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`);
  }
  d.push('Z');
  return d.join(' ');
}
function updateShirtSvg(){
  $('#shirtSvg').innerHTML=shirtSvgMarkup(currentModel||'regular',$('#shirtColor').value||'Preto');
}
function shirtSvgMarkup(modelId,colorName){
  const base=SHIRT_COLOR_HEX[colorName]||'#161616';
  const light=shadeColor(base,32), dark=shadeColor(base,-26), deep=shadeColor(base,-42), seam=shadeColor(base,-48);
  const p=SHIRT_PARAMS[modelId]||SHIRT_PARAMS.regular;
  const path=roundedPolygonPath(shirtPoints(p),p.radius);
  const gid='shirtGrad_'+modelId;
  return `
    <defs>
      <linearGradient id="${gid}_body" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="${deep}"/>
        <stop offset="14%" stop-color="${light}"/>
        <stop offset="46%" stop-color="${base}"/>
        <stop offset="54%" stop-color="${base}"/>
        <stop offset="86%" stop-color="${light}"/>
        <stop offset="100%" stop-color="${deep}"/>
      </linearGradient>
      <radialGradient id="${gid}_chest" cx="50%" cy="22%" r="55%">
        <stop offset="0%" stop-color="${light}" stop-opacity=".5"/>
        <stop offset="100%" stop-color="${light}" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="${gid}_shadow" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${dark}" stop-opacity="0"/>
        <stop offset="100%" stop-color="${dark}" stop-opacity=".35"/>
      </linearGradient>
      <filter id="${gid}_fabric" x="-10%" y="-10%" width="120%" height="120%">
        <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" result="noise"/>
        <feColorMatrix in="noise" type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .05 0"/>
      </filter>
    </defs>
    <path d="${path}" fill="url(#${gid}_body)" stroke="${seam}" stroke-width="1.6"/>
    <path d="${path}" fill="url(#${gid}_chest)"/>
    <path d="${path}" fill="url(#${gid}_shadow)"/>
    <path d="${path}" filter="url(#${gid}_fabric)" opacity=".5"/>
    <path d="M ${(CX-p.collarHalfW*0.82).toFixed(1)} ${(p.neckY+p.neckDip*0.35).toFixed(1)} Q ${CX} ${(p.neckY+p.neckDip+6).toFixed(1)} ${(CX+p.collarHalfW*0.82).toFixed(1)} ${(p.neckY+p.neckDip*0.35).toFixed(1)}"
          fill="none" stroke="${seam}" stroke-width="2.4" opacity=".7"/>
  `;
}
function shadeColor(hex,amt){
  const n=parseInt(hex.slice(1),16);
  let r=(n>>16)+amt, g=(n>>8&255)+amt, b=(n&255)+amt;
  r=Math.max(0,Math.min(255,r));g=Math.max(0,Math.min(255,g));b=Math.max(0,Math.min(255,b));
  return '#'+(1<<24|r<<16|g<<8|b).toString(16).slice(1);
}

/* ---------- Foto real de mockup (quando cadastrada no Admin) ---------- */
async function loadShirtMockups(){
  try{ const r=await fetch('/api/shirt-mockups'); shirtMockups=r.ok?await r.json():[]; }
  catch{ shirtMockups=[]; }
}
function findMockup(modelId,color,side){
  return shirtMockups.find(m=>m.model_id===modelId && m.color===color && m.side===side) || null;
}
function selectSide(side){
  currentSide=side;
  elements=sidesElements[currentSide];
  selected=null;
  $$('#sideTabs [data-side]').forEach(x=>x.classList.toggle('active',x.dataset.side===side));
  const info=$('#sleeveInfo');
  if(!info){
    // Página antiga em cache sem o aviso das mangas: não trava as abas.
  }else if(isSleeve(side)){
    info.hidden=false;
    info.innerHTML=`<b>${SLEEVE_SIDES[side]}</b> · adicione aqui o DTF dessa manga. Área máxima ${SLEEVE_PRINT_W_CM.toFixed(0)} × ${SLEEVE_PRINT_H_CM.toFixed(1).replace('.',',')} cm, e a arte sai no tamanho real mostrado na tela.`;
  }else{
    info.hidden=true;
  }
  updateShirtVisual();render();
}
function sizeLimit(size){
  const all=(CONFIG&&CONFIG.size_print_limits)||DEFAULT_SIZE_LIMITS;
  return all[size]||DEFAULT_SIZE_LIMITS[size]||null;
}
// Retângulo (em unidades do canvas 420x480) onde a arte pode ficar. Nas
// mangas e sem tamanho escolhido, é o canvas inteiro.
// A arte pode ocupar toda a área vermelha. O limite de cada tamanho é
// conferido pelo aviso de cima e na hora de criar o pedido.
function limitRect(){
  return {x:0,y:0,w:420,h:480};
}
// Medida em cm do conjunto de artes de um lado (frente ou verso).
function sideArtSizeCm(side){
  const list=sidesElements[side]||[];
  if(!list.length) return null;
  const bs=list.map(bounds);
  const w=Math.max(...bs.map(b=>b.maxX))-Math.min(...bs.map(b=>b.minX));
  const h=Math.max(...bs.map(b=>b.maxY))-Math.min(...bs.map(b=>b.minY));
  return {w:w*cmPerUnitX(side),h:h*cmPerUnitY(side)};
}
function artFitsSize(side,size){
  const art=sideArtSizeCm(side), lim=sizeLimit(size);
  if(!art||!lim) return true;
  return art.w<=lim.w+0.05 && art.h<=lim.h+0.05;
}
// Botão "Tamanho máximo": a arte selecionada cresce (ou diminui) até o limite da
// camisa, sem deformar. Vale o menor tamanho pedido (é o mais apertado, e o que
// o pedido confere); sem quantidade, o tamanho clicado. Na manga, a área toda.
function maxSelectedArt(){
  if(!selected) return alert('Clique na arte primeiro.');
  const e=selected, b=bounds(e), bw=b.maxX-b.minX, bh=b.maxY-b.minY;
  if(!bw||!bh) return;
  let limW=420, limH=480, used=null;
  if(!isSleeve(currentSide)){
    const ordered=Object.entries(sizeMap()).filter(([,q])=>q>0).map(([s])=>s).filter(sizeLimit);
    used=ordered.length?ordered.reduce((a,c)=>sizeLimit(c).w<sizeLimit(a).w?c:a):currentSize;
    if(!used||!sizeLimit(used)) return alert('Clique num tamanho (P, M, G...) ou coloque a quantidade, para eu saber o limite da camisa.');
    const lim=sizeLimit(used);
    limW=Math.min(420,lim.w/cmPerUnitX()); limH=Math.min(480,lim.h/cmPerUnitY());
  }
  const ratio=Math.min(limW/bw,limH/bh)*0.999;
  if(e.type==='image'){ e.scaleX*=ratio; e.scaleY*=ratio; } else e.scale*=ratio;
  clampDragToCanvas(e);
  if(used&&used!==currentSize) selectSize(used); else render();
  const s=bounds(e);
  announce(`Arte no tamanho máximo${used?` do ${used}`:''}: ${fmtCm((s.maxX-s.minX)*cmPerUnitX())} por ${fmtCm((s.maxY-s.minY)*cmPerUnitY())} centímetros.`);
}
function selectSize(size){
  currentSize=size;
  $$('#sizeGrid [data-pick]').forEach(c=>c.classList.toggle('active',c.dataset.pick===size));
  render();
}
const fmtCm=v=>Number(v).toFixed(1).replace('.0','').replace('.',',');
function updateLimitLabels(lim){
  const lw=$('#limitLabelW'), lh=$('#limitLabelH');
  if(!lw||!lh) return;
  const show=!!lim && !isSleeve(currentSide);
  lw.hidden=lh.hidden=!show;
  if(!show) return;
  lw.textContent=`${currentSize} · largura máx. ${fmtCm(lim.w)} cm`;
  lh.textContent=`altura máx. ${fmtCm(lim.h)} cm`;
}
function updateSizeInfo(){
  const box=$('#sizeInfo');
  const lim=currentSize?sizeLimit(currentSize):null;
  updateLimitLabels(lim);
  if(!box) return;
  if(!lim || isSleeve(currentSide)){ box.hidden=true; return; }
  const fits=artFitsSize(currentSide,currentSize);
  const art=sideArtSizeCm(currentSide);
  box.hidden=false;
  box.classList.toggle('over',!fits);
  box.innerHTML=`<b>Tamanho ${esc(currentSize)}</b> · área máxima de impressão ${fmtCm(lim.w)} × ${fmtCm(lim.h)} cm`
    +(art?` · sua arte: ${fmtCm(art.w)} × ${fmtCm(art.h)} cm`:'')
    +(fits?'':' · <b>a arte passa do limite deste tamanho, diminua ela.</b>');
}
function updateSideTabs(){
  $$('#sideTabs [data-side]').forEach(b=>b.classList.toggle('has-art',(sidesElements[b.dataset.side]||[]).length>0));
}
function updateSleeveSvg(){
  const colorName=$('#shirtColor').value||'Preto';
  const base=SHIRT_COLOR_HEX[colorName]||'#161616';
  const light=shadeColor(base,32), deep=shadeColor(base,-42), seam=shadeColor(base,-48);
  const label=SLEEVE_SIDES[currentSide]||'';
  // Manga aberta vista de lado: copa arredondada em cima (onde costura no
  // ombro), laterais afinando até a barra. A esquerda é o espelho da direita.
  const flip=currentSide==='SLEEVE_L'?'transform="translate(430,0) scale(-1,1)"':'';
  const gid='sleeveGrad';
  $('#shirtSvg').innerHTML=`
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="${deep}"/>
        <stop offset="18%" stop-color="${light}"/>
        <stop offset="50%" stop-color="${base}"/>
        <stop offset="82%" stop-color="${light}"/>
        <stop offset="100%" stop-color="${deep}"/>
      </linearGradient>
    </defs>
    <g ${flip}>
      <path d="M 70 150 C 95 70, 230 20, 360 150 L 330 470 L 100 470 Z" fill="url(#${gid})" stroke="${seam}" stroke-width="1.6"/>
      <path d="M 78 158 C 103 82, 230 34, 352 158" fill="none" stroke="${seam}" stroke-width="1.4" stroke-dasharray="5 4" opacity=".7"/>
      <path d="M 102 440 L 328 440" fill="none" stroke="${seam}" stroke-width="1.4" stroke-dasharray="5 4" opacity=".7"/>
    </g>
    <text x="215" y="505" text-anchor="middle" font-family="Arial" font-size="15" font-weight="800" fill="#555">${label.toUpperCase()}</text>
  `;
}
function updateShirtVisual(){
  const modelId=currentModel||'regular';
  const colorName=$('#shirtColor').value||'Preto';
  const photo=$('#shirtPhoto'), svg=$('#shirtSvg');
  if(isSleeve(currentSide)){
    photo.style.display='none';
    svg.style.display='block';
    updateSleeveSvg();
    positionPrintAreaOnSvg();
    return;
  }
  const mock=findMockup(modelId,colorName,currentSide);
  if(mock){
    svg.style.display='none';
    photo.style.display='block';
    if(photo.dataset.url!==mock.preview_url){
      photo.dataset.url=mock.preview_url;
      photo.src=mock.preview_url;
    }
    photo.dataset.printX=mock.print_x; photo.dataset.printY=mock.print_y;
    photo.dataset.printW=mock.print_w; photo.dataset.printH=mock.print_h;
    photo.dataset.mockupId=mock.id;
    if(photo.complete) positionPrintAreaOnPhoto();
    else photo.onload=positionPrintAreaOnPhoto;
  }else{
    photo.style.display='none';
    svg.style.display='block';
    updateShirtSvg();
    positionPrintAreaOnSvg();
  }
}
// Área de impressão no desenho da camisa (frente/verso), em fração do viewBox 430x520.
function svgPrintRect(modelId){
  const p=SHIRT_PARAMS[modelId]||SHIRT_PARAMS.regular;
  const bottomMargin=modelId==='babylook'?35:50;
  const halfW=p.underarmHalfW*0.85, topY=p.underarmY+25, botY=p.hemY-bottomMargin;
  return {px:(CX-halfW)/430, py:topY/520, pw:(halfW*2)/430, ph:(botY-topY)/520};
}
function positionPrintAreaOnSvg(){
  const svg=$('#shirtSvg');
  if(svg.style.display==='none')return;
  let px,py,pw,ph;
  if(isSleeve(currentSide)){
    // Retângulo de 180x206 no centro da manga (mesma proporção do canvas).
    px=125/430; py=175/520; pw=180/430; ph=206/520;
  }else{
    ({px,py,pw,ph}=svgPrintRect(currentModel));
  }
  const stage=svg.closest('.shirt-stage');
  const sRect=svg.getBoundingClientRect(), stRect=stage.getBoundingClientRect();
  if(!stRect.width) return; // editor escondido: calcula quando ele aparecer
  const left=sRect.left-stRect.left, top=sRect.top-stRect.top;
  const area=$('#printArea');
  area.style.position='absolute';
  area.style.transform='none';
  area.style.left=(left+sRect.width*px)+'px';
  area.style.top=(top+sRect.height*py)+'px';
  area.style.width=(sRect.width*pw)+'px';
  area.style.height=(sRect.height*ph)+'px';
  positionShirtHandles();
}
function positionPrintAreaOnPhoto(){
  const photo=$('#shirtPhoto');
  if(photo.style.display==='none' || !photo.dataset.printX) return;
  const stage=photo.closest('.shirt-stage');
  const pRect=photo.getBoundingClientRect(), sRect=stage.getBoundingClientRect();
  if(!sRect.width) return; // editor escondido: calcula quando ele aparecer
  const left=pRect.left-sRect.left, top=pRect.top-sRect.top;
  const px=Number(photo.dataset.printX)/100, py=Number(photo.dataset.printY)/100;
  const pw=Number(photo.dataset.printW)/100, ph=Number(photo.dataset.printH)/100;
  const area=$('#printArea');
  area.style.position='absolute';
  area.style.transform='none';
  area.style.left=(left+pRect.width*px)+'px';
  area.style.top=(top+pRect.height*py)+'px';
  area.style.width=(pRect.width*pw)+'px';
  area.style.height=(pRect.height*ph)+'px';
  positionShirtHandles();
}
// Só um dos dois está visível; o outro retorna na hora.
function positionPrintArea(){positionPrintAreaOnPhoto();positionPrintAreaOnSvg()}
let printAreaDrag=null, printAreaSaveTimer=null;
function bindPrintAreaDrag(){
  const move=$('#printAreaMove'), resize=$('#printAreaResize'), area=$('#printArea');
  // Pelo teclado (admin): setas movem ou redimensionam a área e salvam meio segundo depois.
  const keyAdjust=mode=>ev=>{
    const d={ArrowRight:[1,0],ArrowLeft:[-1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[ev.key];
    if(!d) return;
    ev.preventDefault();
    const s=ev.shiftKey?10:2;
    area.style.position='absolute'; area.style.transform='none';
    if(mode==='move'){ area.style.left=(parseFloat(area.style.left)||0)+d[0]*s+'px'; area.style.top=(parseFloat(area.style.top)||0)+d[1]*s+'px'; }
    else{ area.style.width=Math.max(20,(parseFloat(area.style.width)||0)+d[0]*s)+'px'; area.style.height=Math.max(20,(parseFloat(area.style.height)||0)+d[1]*s)+'px'; }
    positionShirtHandles();
    clearTimeout(printAreaSaveTimer); printAreaSaveTimer=setTimeout(savePrintAreaFromPixels,500);
    announce(`Área de impressão: ${Math.round(parseFloat(area.style.width))} por ${Math.round(parseFloat(area.style.height))} pixels na tela.`);
  };
  move.onkeydown=keyAdjust('move'); resize.onkeydown=keyAdjust('resize');
  move.onpointerdown=ev=>{
    ev.preventDefault();ev.stopPropagation();
    printAreaDrag={mode:'move',startX:ev.clientX,startY:ev.clientY,
      x:parseFloat(area.style.left)||0,y:parseFloat(area.style.top)||0,
      w:parseFloat(area.style.width)||0,h:parseFloat(area.style.height)||0};
    move.setPointerCapture(ev.pointerId);
  };
  resize.onpointerdown=ev=>{
    ev.preventDefault();ev.stopPropagation();
    printAreaDrag={mode:'resize',startX:ev.clientX,startY:ev.clientY,
      x:parseFloat(area.style.left)||0,y:parseFloat(area.style.top)||0,
      w:parseFloat(area.style.width)||0,h:parseFloat(area.style.height)||0};
    resize.setPointerCapture(ev.pointerId);
  };
  window.addEventListener('pointermove',ev=>{
    if(!printAreaDrag)return;
    const dx=ev.clientX-printAreaDrag.startX, dy=ev.clientY-printAreaDrag.startY;
    area.style.position='absolute'; area.style.transform='none';
    if(printAreaDrag.mode==='move'){
      area.style.left=(printAreaDrag.x+dx)+'px';
      area.style.top=(printAreaDrag.y+dy)+'px';
    }else{
      area.style.width=Math.max(20,printAreaDrag.w+dx)+'px';
      area.style.height=Math.max(20,printAreaDrag.h+dy)+'px';
    }
    positionShirtHandles();
  });
  window.addEventListener('pointerup',()=>{
    if(printAreaDrag) savePrintAreaFromPixels();
    printAreaDrag=null;
  });
}
async function savePrintAreaFromPixels(){
  const photo=$('#shirtPhoto'), area=$('#printArea');
  if(photo.style.display==='none' || !photo.dataset.mockupId) return;
  const stage=photo.closest('.shirt-stage');
  const pRect=photo.getBoundingClientRect(), sRect=stage.getBoundingClientRect();
  if(!pRect.width||!pRect.height) return; // foto sem tamanho ainda: a conta daria NaN
  const left=pRect.left-sRect.left, top=pRect.top-sRect.top;
  const areaLeft=parseFloat(area.style.left), areaTop=parseFloat(area.style.top);
  const areaW=parseFloat(area.style.width), areaH=parseFloat(area.style.height);
  // Arrastar a área pra fora da foto dava valor fora de 0–100: o servidor
  // recusava e o admin era deslogado. Agora a área fica presa na foto.
  const pct=v=>Math.min(100,Math.max(0,v));
  const px=pct((areaLeft-left)/pRect.width*100), py=pct((areaTop-top)/pRect.height*100);
  const pw=pct(areaW/pRect.width*100), ph=pct(areaH/pRect.height*100);
  photo.dataset.printX=px; photo.dataset.printY=py;
  photo.dataset.printW=pw; photo.dataset.printH=ph;
  positionPrintAreaOnPhoto();
  const id=photo.dataset.mockupId;
  const mockRecord=shirtMockups.find(m=>m.id===id);
  if(mockRecord){mockRecord.print_x=px;mockRecord.print_y=py;mockRecord.print_w=pw;mockRecord.print_h=ph;}
  const body=JSON.stringify({print_x:px,print_y:py,print_w:pw,print_h:ph});
  try{
    const r=await fetch(`/api/admin/shirt-mockups/${id}/area`,{method:'PATCH',headers:{'Content-Type':'application/json',...adminHeaders()},body});
    if(r.status===401){clearAdmin();alert('A área de impressão não foi salva. Entre no Admin de novo.');}
    else if(!r.ok){const d=await r.json().catch(()=>({}));alert('A área de impressão não foi salva: '+(d.detail||'erro no servidor.'));}
  }catch(e){ alert('A área de impressão não foi salva: sem conexão com o servidor.'); }
}

function previewMockupPhoto(e){
  const f=e.target.files[0]; if(!f)return;
  $('#mockupPreviewImg').src=URL.createObjectURL(f);
  $('#mockupPreviewWrap').style.display='block';
  updateMockupPreviewBox();
}
function updateMockupPreviewBox(){
  const box=$('#mockupPreviewBox');
  box.style.left=$('#mockupX').value+'%';
  box.style.top=$('#mockupY').value+'%';
  box.style.width=$('#mockupW').value+'%';
  box.style.height=$('#mockupH').value+'%';
}
let mockupDrag=null;
function bindMockupBoxDrag(){
  const box=$('#mockupPreviewBox'), handle=$('#mockupBoxResize');
  box.onpointerdown=ev=>{
    if(ev.target===handle)return;
    ev.preventDefault();
    mockupDrag={mode:'move',startX:ev.clientX,startY:ev.clientY,
      x:Number($('#mockupX').value),y:Number($('#mockupY').value),
      w:Number($('#mockupW').value),h:Number($('#mockupH').value)};
    box.setPointerCapture(ev.pointerId);
  };
  handle.onpointerdown=ev=>{
    ev.preventDefault();ev.stopPropagation();
    mockupDrag={mode:'resize',startX:ev.clientX,startY:ev.clientY,
      x:Number($('#mockupX').value),y:Number($('#mockupY').value),
      w:Number($('#mockupW').value),h:Number($('#mockupH').value)};
    handle.setPointerCapture(ev.pointerId);
  };
  window.addEventListener('pointermove',ev=>{
    if(!mockupDrag)return;
    const rect=$('#mockupPreviewWrap').getBoundingClientRect();
    const dxPct=(ev.clientX-mockupDrag.startX)/rect.width*100;
    const dyPct=(ev.clientY-mockupDrag.startY)/rect.height*100;
    if(mockupDrag.mode==='move'){
      const nx=Math.min(Math.max(0,mockupDrag.x+dxPct),100-mockupDrag.w);
      const ny=Math.min(Math.max(0,mockupDrag.y+dyPct),100-mockupDrag.h);
      $('#mockupX').value=nx.toFixed(1); $('#mockupY').value=ny.toFixed(1);
    }else{
      const nw=Math.min(Math.max(2,mockupDrag.w+dxPct),100-mockupDrag.x);
      const nh=Math.min(Math.max(2,mockupDrag.h+dyPct),100-mockupDrag.y);
      $('#mockupW').value=nw.toFixed(1); $('#mockupH').value=nh.toFixed(1);
    }
    updateMockupPreviewBox();
  });
  window.addEventListener('pointerup',()=>{mockupDrag=null});
}
async function uploadMockup(ev){
  ev.preventDefault();
  if(!adminKey) return stat('#adminMockupStatus','Entre no Admin com a chave primeiro.',false);
  const form=ev.currentTarget; // depois do primeiro await, ev.currentTarget vira null
  const fd=new FormData(form);
  let r,d;
  try{ r=await fetch('/api/admin/shirt-mockups',{method:'POST',headers:adminHeaders(),body:fd}); d=await r.json().catch(()=>({})); }
  catch{ return stat('#adminMockupStatus','Sem conexão com o servidor.',false); }
  if(r.status===401){clearAdmin();return stat('#adminMockupStatus','Chave de admin inválida.',false)}
  if(!r.ok) return stat('#adminMockupStatus',uploadError(r,d),false);
  stat('#adminMockupStatus','Mockup salvo.',true);
  form.reset();
  $('#mockupPreviewWrap').style.display='none';
  await loadShirtMockups();
  renderMockupsList();
  updateShirtVisual();
}
async function loadArtworks(){
  // Falhou? Fica sem o catálogo, mas o resto do site abre (antes derrubava o init).
  try{ const r=await fetch('/api/artworks'); artworks=r.ok?await r.json().catch(()=>({})):[]; }catch{ artworks=[]; }
  renderCatalogs();
}
function renderCatalogs(){
  const custom=artworks.filter(a=>a.can_customize);
  // Destaques do catálogo do Admin (até 6). Sem nenhum, a caixa mostra só o "Explorar artes".
  const miniHtml=custom.slice(0,6).map(a=>`<button type="button" data-use="${a.id}" title="${esc(a.name)}"><img src="${a.preview_url}" alt="${esc(a.name)}"></button>`).join('');
  $('#catalogMini').innerHTML=miniHtml; $('#catalogMini').hidden=!miniHtml;
  $('#gangCatalogMini').innerHTML=miniHtml; $('#gangCatalogMini').hidden=!miniHtml;
  $$('#catalogMini [data-use]').forEach(b=>b.onclick=()=>useCatalog(b.dataset.use));
  $$('#gangCatalogMini [data-use]').forEach(b=>b.onclick=()=>useGangCatalog(b.dataset.use));}
async function useCatalog(id){const a=artworks.find(x=>x.id===id);if(a)await addImage(a.preview_url,'CATALOGO',a.id)}
// Põe uma imagem no lado ativo da camisa, centralizada e já selecionada.
// Resolução gravada no PNG (bloco pHYs, em pixels por metro). Sem ela, vale a
// do site (300 dpi): é assim que a arte sai no tamanho original em cm.
async function pngDpi(blob){
  try{
    const b=new Uint8Array(await blob.slice(0,65536).arrayBuffer());
    if(b.length<33||[137,80,78,71,13,10,26,10].some((v,i)=>b[i]!==v)) return 0;
    for(let p=8;p+12<=b.length;){
      const len=((b[p]<<24)|(b[p+1]<<16)|(b[p+2]<<8)|b[p+3])>>>0, type=String.fromCharCode(...b.subarray(p+4,p+8));
      if(type==='pHYs'&&p+17<=b.length){
        const ppm=((b[p+8]<<24)|(b[p+9]<<16)|(b[p+10]<<8)|b[p+11])>>>0;
        return b[p+16]===1&&ppm?Math.round(ppm*0.0254):0;
      }
      if(type==='IDAT') break;
      p+=12+len;
    }
  }catch{}
  return 0;
}
async function artDpi(blob){
  const dpi=await pngDpi(blob);
  return dpi>=72?dpi:(Number(CONFIG.dpi)||300);
}
// size: {widthCm} ou {dpi} do arquivo: a arte entra no tamanho original (se
// couber na área); sem isso, começa pequena como antes.
function addImage(url,origin,artworkId=null,size=null){
  return new Promise((res,rej)=>{
    const img=new Image();
    img.crossOrigin='anonymous';
    img.onload=()=>{
      const wcm=size?(size.widthCm||(size.dpi?img.width/size.dpi*2.54:0)):0;
      // Escala inicial: tamanho real do arquivo; sem ele, na manga a arte ocupa quase tudo e na frente/verso começa pequena.
      const base=wcm>0?(wcm/cmPerUnitX())/img.width
        :isSleeve(currentSide)?Math.min(300/img.width,340/img.height):Math.min(120/img.width,230/img.height,1);
      const lr=limitRect();
      selected={id:crypto.randomUUID(),type:'image',img,url,origin,artworkId,
        x:lr.x+lr.w/2,y:lr.y+lr.h/2,scaleX:base,scaleY:base,rotation:0,w:img.width,h:img.height};
      clampResizeToCanvas(selected);
      clampDragToCanvas(selected);
      elements.push(selected);
      render();
      res(selected);
    };
    img.onerror=()=>rej(new Error('Não foi possível carregar essa imagem.'));
    img.src=url;
  });
}
function draw(e,c=ctx){c.save();c.translate(e.x,e.y);c.rotate(e.rotation*Math.PI/180);if(e.type==='image'){c.scale(e.scaleX,e.scaleY);c.drawImage(e.img,-e.w/2,-e.h/2,e.w,e.h)}else{c.scale(e.scale,e.scale);c.fillStyle=e.color;c.font=`900 ${e.fontSize}px Arial`;c.textAlign='center';c.textBaseline='middle';c.fillText(e.text,0,0)}c.restore()}
function size(e){if(e.type==='image')return{w:e.w*e.scaleX,h:e.h*e.scaleY};ctx.font=`900 ${e.fontSize}px Arial`;return{w:ctx.measureText(e.text).width*e.scale,h:e.fontSize*1.2*e.scale}}
function toLocal(e,x,y){const dx=x-e.x,dy=y-e.y,a=-e.rotation*Math.PI/180;return{x:dx*Math.cos(a)-dy*Math.sin(a),y:dx*Math.sin(a)+dy*Math.cos(a)}}
function cmPerUnitX(side=currentSide){return isSleeve(side)?SLEEVE_PRINT_W_CM/420:(CONFIG.max_print_width_cm||60)/420}
// Mesma escala na vertical e na horizontal: a arte não deforma e a etiqueta
// em cm bate com o tamanho do arquivo de produção.
function cmPerUnitY(side=currentSide){return cmPerUnitX(side)}
function render(){
  ctx.clearRect(0,0,420,480);
  elements.forEach(e=>draw(e));
  if(selected){
    const s=size(selected);
    ctx.save();ctx.translate(selected.x,selected.y);ctx.rotate(selected.rotation*Math.PI/180);ctx.strokeStyle='#ff4b18';ctx.setLineDash([6,4]);ctx.lineWidth=2;ctx.strokeRect(-s.w/2,-s.h/2,s.w,s.h);ctx.restore();
    const b=bounds(selected);
    drawDimBadge(ctx,(s.w*cmPerUnitX()).toFixed(1)+'cm',(b.minX+b.maxX)/2,b.minY-9,false);
    drawDimBadge(ctx,(s.h*cmPerUnitY()).toFixed(1)+'cm',b.minX-9,(b.minY+b.maxY)/2,true);
  }
  positionShirtHandles();
  updateSideTabs();
  updateSizeInfo();
}
function hit(e,x,y){const l=toLocal(e,x,y),s=size(e);return Math.abs(l.x)<=s.w/2&&Math.abs(l.y)<=s.h/2}
function pos(ev){const r=canvas.getBoundingClientRect();return{x:(ev.clientX-r.left)*420/r.width,y:(ev.clientY-r.top)*480/r.height}}
function pointerDown(ev){const p=pos(ev),h=[...elements].reverse().find(e=>hit(e,p.x,p.y));selected=h||null;if(h){dragging={e:h,dx:p.x-h.x,dy:p.y-h.y};canvas.setPointerCapture(ev.pointerId)}render()}
function clampDragToCanvas(e){
  const r=limitRect(), b=bounds(e);
  if(b.minX<r.x) e.x+=(r.x-b.minX);
  else if(b.maxX>r.x+r.w) e.x-=(b.maxX-(r.x+r.w));
  if(b.minY<r.y) e.y+=(r.y-b.minY);
  else if(b.maxY>r.y+r.h) e.y-=(b.maxY-(r.y+r.h));
}
function clampResizeToCanvas(e){
  const b=bounds(e);
  const leftExtent=e.x-b.minX, rightExtent=b.maxX-e.x, topExtent=e.y-b.minY, bottomExtent=b.maxY-e.y;
  const r=limitRect();
  let ratio=1;
  if(leftExtent>0) ratio=Math.min(ratio, (e.x-r.x)/leftExtent);
  if(rightExtent>0) ratio=Math.min(ratio, (r.x+r.w-e.x)/rightExtent);
  if(topExtent>0) ratio=Math.min(ratio, (e.y-r.y)/topExtent);
  if(bottomExtent>0) ratio=Math.min(ratio, (r.y+r.h-e.y)/bottomExtent);
  ratio=Math.max(ratio,0.02);
  if(ratio<1){ e.scaleX*=ratio; e.scaleY*=ratio; }
}
function pointerMove(ev){
  const p=pos(ev);
  if(shirtResize){
    const e=shirtResize.piece,l=toLocal(e,p.x,p.y);
    e.scaleX=Math.max(6,Math.abs(l.x))*2/e.w;
    e.scaleY=Math.max(6,Math.abs(l.y))*2/e.h;
    clampResizeToCanvas(e);
    render();
    return;
  }
  if(!dragging)return;
  dragging.e.x=p.x-dragging.dx;dragging.e.y=p.y-dragging.dy;
  clampDragToCanvas(dragging.e);
  render();
}
/* ---------- Teclado e leitor de tela (editor da camiseta) ---------- */
// O mouse arrasta e estica; pelo teclado dá pra fazer tudo com o canvas em foco.
// Cada ação é anunciada na região #a11yLive (leitor de tela).
function announce(msg){const live=$('#a11yLive'); if(!live) return; live.textContent=''; setTimeout(()=>{live.textContent=msg},30);}
function describeSelected(){
  if(!selected) return elements.length?`${elements.length} ${elements.length===1?'arte':'artes'} neste lado. Aperte N para escolher.`:'Nenhuma arte neste lado ainda.';
  const s=size(selected), i=elements.indexOf(selected)+1;
  return `Arte ${i} de ${elements.length}: ${fmtCm(s.w*cmPerUnitX())} por ${fmtCm(s.h*cmPerUnitY())} cm${selected.rotation?`, girada ${selected.rotation} graus`:''}.`;
}
function shirtKeydown(ev){
  const k=ev.key, step=ev.shiftKey?10:2;
  if(k==='n'||k==='N'){
    if(!elements.length){ announce(describeSelected()); return; }
    const i=elements.indexOf(selected), n=elements.length;
    selected=elements[ev.shiftKey?(i-1+n)%n:(i+1)%n]; render(); announce(describeSelected()); ev.preventDefault(); return;
  }
  if(!selected){ if(k.startsWith('Arrow')||k==='+'||k==='-'){ announce(describeSelected()); ev.preventDefault(); } return; }
  const moves={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]};
  if(moves[k]){ selected.x+=moves[k][0]; selected.y+=moves[k][1]; clampDragToCanvas(selected); }
  else if(k==='+'||k==='='||k==='-'||k==='_'){
    const f=(k==='-'||k==='_')?(ev.shiftKey?0.8:0.95):(ev.shiftKey?1.2:1.05);
    selected.scaleX*=f; selected.scaleY*=f; clampResizeToCanvas(selected); clampDragToCanvas(selected);
  }
  else if(k==='r'||k==='R') $('#shirtHandleRotate').onclick();
  else if(k==='c'||k==='C') $('#centerSelected').onclick();
  else if(k==='Delete'||k==='Backspace'){ $('#deleteSelected').onclick(); announce('Arte removida. '+describeSelected()); ev.preventDefault(); return; }
  else if(k==='Escape'){ selected=null; render(); announce('Nenhuma arte selecionada.'); return; }
  else return;
  ev.preventDefault(); render(); announce(describeSelected());
}
function positionShirtHandles(){
  const wrap=$('#shirtHandles');
  if(!selected){ wrap.hidden=true; return; }
  wrap.hidden=false;
  const area=$('#printArea');
  const sx=area.offsetWidth/420, sy=area.offsetHeight/480;
  const s=size(selected), hw=s.w/2, hh=s.h/2, a=selected.rotation*Math.PI/180;
  const toScreen=(lx,ly)=>({x:(selected.x+lx*Math.cos(a)-ly*Math.sin(a))*sx, y:(selected.y+lx*Math.sin(a)+ly*Math.cos(a))*sy});
  const bl=toScreen(-hw,hh), br=toScreen(hw,hh);
  $('#shirtHandleRotate').style.left=bl.x+'px'; $('#shirtHandleRotate').style.top=bl.y+'px';
  $('#shirtHandleResize').style.left=br.x+'px'; $('#shirtHandleResize').style.top=br.y+'px';
}
// Geração por IA (camisa e DTF). Só com conta: cada geração custa na OpenAI.
async function requestAI(prompt){
  const r=await fetch('/api/ai/generate',{method:'POST',headers:{...customerHeaders(),'Content-Type':'application/json'},body:JSON.stringify({prompt})});
  const d=await r.json().catch(()=>({}));
  if(r.status===401){ logoutCustomer(); openAuthModal(); }
  if(!r.ok) throw new Error(d.detail||'Erro');
  return d;
}
async function generateAI(){
  const prompt=$('#aiPrompt').value.trim();if(!prompt)return;
  if(!currentCustomer){$('#aiStatus').textContent='Entre na sua conta para gerar com IA.';return openAuthModal()}
  const btn=$('#generateAI');btn.disabled=true; // cada clique é uma geração paga
  $('#aiStatus').textContent='Gerando...';
  try{const d=await requestAI(prompt);await addImage(d.url,'IA');$('#aiStatus').textContent=`Gerada com ${d.model}`}
  catch(e){$('#aiStatus').textContent=e.message}
  finally{btn.disabled=false}
}
function bounds(e){const s=size(e),a=e.rotation*Math.PI/180,hw=s.w/2,hh=s.h/2,pts=[[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([x,y])=>({x:e.x+x*Math.cos(a)-y*Math.sin(a),y:e.y+x*Math.sin(a)+y*Math.cos(a)}));return{minX:Math.min(...pts.map(p=>p.x)),maxX:Math.max(...pts.map(p=>p.x)),minY:Math.min(...pts.map(p=>p.y)),maxY:Math.max(...pts.map(p=>p.y))}}
async function exportProductionFor(list,side='FRONT'){
  if(!list.length) return null;
  const bs=list.map(bounds);
  // Recorte justo na arte, sem margem: o arquivo sai com a medida da etiqueta.
  let minX=Math.max(0,Math.min(...bs.map(b=>b.minX))),maxX=Math.min(420,Math.max(...bs.map(b=>b.maxX))),
      minY=Math.max(0,Math.min(...bs.map(b=>b.minY))),maxY=Math.min(480,Math.max(...bs.map(b=>b.maxY)));
  const pw=maxX-minX,ph=maxY-minY,
      // Tamanho real do que está na tela, o mesmo que aparece nas etiquetas em cm.
      wcm=pw*cmPerUnitX(side),
      hcm=wcm*(ph/pw),dpi=CONFIG.dpi,ow=Math.round(wcm/2.54*dpi),oh=Math.round(hcm/2.54*dpi);
  const out=document.createElement('canvas');
  out.width=ow;out.height=oh;
  const ox=out.getContext('2d'),sx=ow/pw,sy=oh/ph;
  list.forEach(e=>{
    ox.save();ox.translate((e.x-minX)*sx,(e.y-minY)*sy);ox.rotate(e.rotation*Math.PI/180);
    if(e.type==='image'){ox.scale(e.scaleX*sx,e.scaleY*sy);ox.drawImage(e.img,-e.w/2,-e.h/2,e.w,e.h)}
    else{ox.scale(e.scale*sx,e.scale*sy);ox.fillStyle=e.color;ox.font=`900 ${e.fontSize}px Arial`;ox.textAlign='center';ox.textBaseline='middle';ox.fillText(e.text,0,0)}
    ox.restore();
  });
  const blob=await new Promise(r=>out.toBlob(r,'image/png'));
  if(!blob) throw new Error('A arte ficou grande demais pra gerar o arquivo neste navegador. Diminua a arte e tente de novo.');
  return {blob,widthCm:Number(wcm.toFixed(2)),heightCm:Number(hcm.toFixed(2)),widthPx:ow,heightPx:oh,dpi};
}
function loadImg(src){return new Promise((res,rej)=>{const img=new Image();img.onload=()=>res(img);img.onerror=()=>rej(new Error('Não foi possível carregar a foto da camisa.'));img.src=src})}
// Foto de referência pra quem vai estampar: a camisa (foto cadastrada no
// Admin ou, sem ela, o desenho) com a arte do lado no lugar exato em que o
// cliente deixou, marcada com a medida do arquivo de produção.
async function exportPlacementFor(side,art){
  const list=sidesElements[side];
  if(!list.length||!art) return null;
  const modelId=currentModel||'regular', color=$('#shirtColor').value||'Preto';
  const mock=findMockup(modelId,color,side);
  let base,rect;
  if(mock){
    base=await loadImg(mock.preview_url);
    rect={px:mock.print_x/100,py:mock.print_y/100,pw:mock.print_w/100,ph:mock.print_h/100};
  }else{
    const svg=`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 430 520" width="1290" height="1560">${shirtSvgMarkup(modelId,color)}</svg>`;
    base=await loadImg('data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg));
    rect=svgPrintRect(modelId);
  }
  const k=Math.min(1,1600/Math.max(base.naturalWidth,base.naturalHeight));
  const W=Math.round(base.naturalWidth*k), H=Math.round(base.naturalHeight*k);
  const out=document.createElement('canvas');out.width=W;out.height=H;
  const ox=out.getContext('2d');
  ox.fillStyle='#fff';ox.fillRect(0,0,W,H); // foto PNG sem fundo não vira preto no JPG
  ox.drawImage(base,0,0,W,H);
  // Mesmo encaixe da tela: o canvas 420x480 do editor esticado na área de impressão.
  const rx=rect.px*W, ry=rect.py*H, sx=rect.pw*W/420, sy=rect.ph*H/480;
  ox.save();ox.translate(rx,ry);ox.scale(sx,sy);list.forEach(e=>draw(e,ox));ox.restore();
  const bs=list.map(bounds);
  const x0=rx+Math.min(...bs.map(b=>b.minX))*sx, y0=ry+Math.min(...bs.map(b=>b.minY))*sy;
  const x1=rx+Math.max(...bs.map(b=>b.maxX))*sx, y1=ry+Math.max(...bs.map(b=>b.maxY))*sy;
  const u=Math.max(2,W/400);
  ox.strokeStyle='#ff4b18';ox.lineWidth=u;ox.setLineDash([4*u,3*u]);ox.strokeRect(x0,y0,x1-x0,y1-y0);ox.setLineDash([]);
  const label=`${side==='FRONT'?'FRENTE':'COSTAS'} · arte ${fmtCm(art.widthCm)} × ${fmtCm(art.heightCm)} cm`;
  ox.font=`800 ${Math.round(W/28)}px Arial`;ox.textBaseline='middle';
  const pad=Math.round(W/60), th=Math.round(W/28*1.8);
  ox.fillStyle='rgba(0,0,0,.75)';ox.fillRect(pad,pad,ox.measureText(label).width+pad*2,th);
  ox.fillStyle='#fff';ox.fillText(label,pad*2,pad+th/2);
  return await new Promise(r=>out.toBlob(r,'image/jpeg',0.9));
}
function sizeMap(){const m={};$$('#sizeGrid input').forEach(i=>m[i.dataset.size]=sizeQty(i));return m}
// Envio acima do limite: o nginx responde 413 em HTML, sem o "detail" do servidor.
const orderError=(r,d)=>d.detail||(r.status===413?'Os arquivos ficaram grandes demais para enviar. Diminua a arte ou divida o pedido.':'Erro ao criar o pedido.');
/* ---------- Envio do pedido ---------- */
// O canvas não grava DPI no PNG, e sem isso o RIP abre a arte a 72 dpi.
// Insere o bloco pHYs logo depois do IHDR (o servidor fazia isso no envio
// pelo formulário; no envio direto pro Storage o arquivo não passa por ele).
const CRC_TABLE=Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;return c>>>0});
const crc32=bytes=>{let c=0xFFFFFFFF;for(const b of bytes)c=CRC_TABLE[(c^b)&255]^(c>>>8);return (c^0xFFFFFFFF)>>>0};
async function pngWithDpi(blob,dpi){
  const head=new Uint8Array(await blob.slice(0,65536).arrayBuffer());
  if(head.length<33||[137,80,78,71,13,10,26,10].some((b,i)=>head[i]!==b)) return blob;
  for(let p=8;p+8<=head.length;){
    const len=((head[p]<<24)|(head[p+1]<<16)|(head[p+2]<<8)|head[p+3])>>>0;
    const type=String.fromCharCode(...head.subarray(p+4,p+8));
    if(type==='pHYs') return blob;
    if(type==='IDAT') break;
    p+=12+len;
  }
  const ppm=Math.round(dpi/0.0254), chunk=new Uint8Array(21), dv=new DataView(chunk.buffer);
  dv.setUint32(0,9); chunk.set([112,72,89,115],4); dv.setUint32(8,ppm); dv.setUint32(12,ppm); chunk[16]=1;
  dv.setUint32(17,crc32(chunk.subarray(4,17)));
  return new Blob([blob.slice(0,33),chunk,blob.slice(33)],{type:'image/png'});
}
// Cria o pedido. files: [[campo, blob, nome do arquivo], ...]. Com o Supabase
// (CONFIG.direct_upload) as artes vão direto do navegador pro Storage, sem
// passar pelo servidor do site, e o pedido leva só o token do envio.
// PUT direto pro Storage com progresso (o fetch não informa o quanto já subiu).
function putWithProgress(url,blob,onProgress){
  return new Promise(res=>{
    const x=new XMLHttpRequest();
    x.open('PUT',url);
    x.setRequestHeader('Content-Type',blob.type||'application/octet-stream');
    x.setRequestHeader('x-upsert','true');
    x.upload.onprogress=e=>onProgress(e.loaded);
    x.onload=()=>res({status:x.status,ok:x.status>=200&&x.status<300});
    x.onerror=x.onabort=x.ontimeout=()=>res(null);
    x.send(blob);
  });
}
// report(mensagem, fração 0..1 do envio) mostra o andamento no card do carrinho.
async function sendOrder(data,files,report){
  const fd=new FormData();
  fd.append('order_json',JSON.stringify(data));
  fd.append('cart','1'); // vira item do carrinho; o pedido nasce no Finalizar e pagar
  if(CONFIG.direct_upload&&files.length){
    const dpi=Number(CONFIG.dpi)||300;
    const ready=await Promise.all(files.map(async([field,blob,name])=>[field,/\.png$/i.test(name)&&!field.startsWith('source_')?await pngWithDpi(blob,dpi):blob,name]));
    const ext=name=>((/\.[a-z0-9]+$/i.exec(name||'')||['.png'])[0]).toLowerCase();
    const r=await fetch('/api/orders/uploads',{method:'POST',headers:{...buyerHeaders(),'Content-Type':'application/json'},
      body:JSON.stringify({files:ready.map(([field,blob,name])=>({field,size:blob.size,ext:ext(name)}))})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok) return {r,d};
    const total=ready.reduce((a,[,b])=>a+b.size,0)||1, mb=b=>(b/1048576).toFixed(1).replace('.',',');
    const done=new Array(ready.length).fill(0);
    const show=()=>{const sent=done.reduce((a,b)=>a+b,0); report(`Enviando artes... ${mb(sent)} de ${mb(total)} MB`,sent/total);};
    show();
    // Até 3 arquivos ao mesmo tempo: a chapa grande sobe junto com as artes separadas.
    let next=0;
    const worker=async()=>{
      while(next<ready.length){
        const i=next++, [field,blob]=ready[i];
        const up=await putWithProgress(d.urls[field],blob,n=>{done[i]=n;show();});
        if(up&&up.status===413) throw new Error('O arquivo da arte ficou grande demais para enviar. Diminua a chapa (ou divida em dois pedidos) e tente de novo.');
        if(!up||!up.ok) throw new Error('Não foi possível enviar a arte. Confira sua internet e tente de novo.');
        done[i]=blob.size; show();
      }
    };
    await Promise.all([worker(),worker(),worker()]);
    report('Adicionando ao carrinho...',1);
    fd.append('upload_token',d.token);
  }else{
    report('Enviando artes...',null);
    files.forEach(([field,blob,name])=>fd.append(field,blob,name));
  }
  const r=await fetch('/api/orders',{method:'POST',headers:buyerHeaders(),body:fd});
  return {r,d:await r.json().catch(()=>({}))};
}
/* ---------- Pagamento (Mercado Pago) ---------- */
// Leva pra página de pagamento. O pedido já está salvo: quem desistir paga depois em Minha conta.
async function openCheckout(orderId){
  const r=await fetch(`/api/me/orders/${orderId}/checkout`,{method:'POST',headers:customerHeaders()}), d=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(d.detail||'Não foi possível abrir o pagamento.');
  // Dá tempo do GA/Pixel enviarem o evento antes de sair pro Mercado Pago.
  if(loaded.analytics||loaded.marketing) await new Promise(res=>setTimeout(res,400));
  location.href=d.url;
}
async function afterOrderCreated(d,statusSel){
  // Conta interna (produção da Ripfire): o servidor já aprovou sem cobrança.
  if(d.internal){
    const msg=`Pedido interno ${d.order_number} aprovado sem cobrança e enviado para a produção.`;
    stat(statusSel,msg,true);
    profileView='orders'; tab('profile'); stat('#profileNotice',msg,true);
    return;
  }
  // Admin logado: pode aprovar como teste, sem cobrança (vai pra produção marcado TESTE).
  // Sem conta de cliente não há como pagar: o pedido do Admin é sempre de teste.
  if(adminBuyer()||(staffArts()&&confirm(`Pedido ${d.order_number} criado (${money(d.total)}).\n\nVocê está logado como Admin. Aprovar como PEDIDO DE TESTE, sem cobrança?\n\nOK = aprovar como teste · Cancelar = seguir para o pagamento normal`))){
    try{ await admFetch(`/api/admin/orders/${d.id}/test-pay`,{method:'POST'});
      const msg=`Pedido de teste ${d.order_number} aprovado sem cobrança, marcado como TESTE.`;
      stat(statusSel,msg,true);
      // Leva pros pedidos: Minha conta (conta de cliente aberta) ou a lista do Admin.
      // Só com o login de Admin, o loadProfile abria o login de cliente.
      if(currentCustomer){ profileView='orders'; tab('profile'); stat('#profileNotice',msg,true); }
      else{ ADM.pane='orders'; tab('admin'); }
    }catch(e){ stat(statusSel,`Pedido ${d.order_number} criado, mas não deu para aprovar como teste: ${e.message}`,false); }
    return;
  }
  if(!CONFIG.online_payment) return stat(statusSel,`Pedido ${d.order_number} criado (${money(d.total)}). O pagamento pelo site ainda está sendo ativado: chame a loja no WhatsApp para pagar.`,true);
  stat(statusSel,`Pedido ${d.order_number} criado (${money(d.total)}). Abrindo o pagamento...`,true);
  track('begin_checkout',{value:d.total,currency:'BRL'});
  try{ await openCheckout(d.id); }
  catch(e){ stat(statusSel,`Pedido ${d.order_number} criado, mas o pagamento não abriu: ${e.message} Pague depois em Minha conta.`,false); }
}
/* ---------- Carrinho ---------- */
// Camisetas e chapas de DTF ficam guardadas na conta (com as artes já enviadas)
// até o cliente fechar: aí viram um pedido só, com um pagamento.
let cartData=null;
function setCartCount(n){
  const b=$('#navCartCount'); b.textContent=n; b.hidden=!n;
}
async function refreshCartCount(){
  if(!currentCustomer&&!adminBuyer()){ cartData=null; return setCartCount(0); }
  try{ const r=await fetch('/api/cart',{headers:buyerHeaders()}); if(!r.ok) return setCartCount(0);
    cartData=await r.json(); setCartCount(cartData.items.length); }catch{}
}
/* Envio em andamento: o editor prepara a arte e já abre o carrinho; o envio
   (a parte demorada) aparece lá, num card com a barra de progresso. */
let cartUploads=[], cartUpSeq=0;
function cartUploadHtml(j){
  const pct=j.frac==null?null:Math.round(j.frac*100);
  return `<article class="p-order cart-item cart-uploading${j.error?' failed':''}" data-cart-up="${j.id}">
    <div class="o-thumb">${j.thumb?`<img src="${j.thumb}" alt="">`:orderIcon({sale_type:j.type})}</div>
    <div><div class="o-title">${esc(j.label)}</div><div class="o-meta">${esc(j.meta)}</div>
      ${j.error?`<p class="cart-up-msg error">${esc(j.error)}</p>`
        :`<div class="cart-up-bar"><span style="width:${pct==null?100:pct}%" class="${pct==null?'busy':''}"></span></div>
          <p class="cart-up-msg">${esc(j.msg)}${pct==null?'':` · ${pct}%`}</p>`}</div>
    <div class="o-right"><div class="o-total">${money(j.total)}</div>
      ${j.error?`<button type="button" class="plink danger" data-cart-up-close="${j.id}">Fechar</button>`:''}</div>
  </article>`;
}
function paintCartUpload(j){
  const el=$(`[data-cart-up="${j.id}"]`);
  if(!el) return;
  if(!j.error&&el.querySelector('.cart-up-bar')){
    const pct=j.frac==null?null:Math.round(j.frac*100), bar=el.querySelector('.cart-up-bar span');
    bar.style.width=(pct==null?100:pct)+'%'; bar.classList.toggle('busy',pct==null);
    el.querySelector('.cart-up-msg').textContent=j.msg+(pct==null?'':` · ${pct}%`);
  }else{ el.outerHTML=cartUploadHtml(j); bindCartUploads(); }
}
function bindCartUploads(){
  $$('[data-cart-up-close]').forEach(b=>b.onclick=()=>{cartUploads=cartUploads.filter(j=>String(j.id)!==b.dataset.cartUpClose);renderCart();});
}
// run(report) prepara/envia e devolve a resposta do /api/orders.
function startCartUpload(info,run){
  const job={id:++cartUpSeq,...info,msg:'Preparando o envio...',frac:null,error:''};
  cartUploads.push(job);
  tab('cart');
  const report=(msg,frac)=>{job.msg=msg;job.frac=frac;paintCartUpload(job);};
  run(report).then(async({r,d})=>{
    if(r.status===401){ if(adminBuyer()){ clearAdmin(); openAdminLogin('Sua sessão do Admin terminou. Entre de novo.'); } else { logoutCustomer(); openAuthModal(); } }
    if(!r.ok) throw new Error(orderError(r,d));
    cartUploads=cartUploads.filter(j=>j!==job);
    setCartCount(d.count||0);
    if($('#cart').classList.contains('active')){ await loadCart(); stat("#cartNotice",`Pronto: ${info.label} está no carrinho.`,true); }
    else refreshCartCount();
  }).catch(e=>{ job.error=e.message||'Não foi possível enviar.'; paintCartUpload(job); });
}
// Fechar a página no meio do envio perde o item.
window.addEventListener('beforeunload',e=>{ if(cartUploads.some(j=>!j.error)){ e.preventDefault(); e.returnValue=''; } });
async function loadCart(){
  if(!currentCustomer&&!adminBuyer()){
    $('#cartItems').innerHTML=`<div class="p-empty"><b>Entre na sua conta para ver o carrinho</b>
      <span>Os itens ficam guardados na sua conta até você finalizar.</span>
      <button type="button" class="btn-grad" data-cart-login>Entrar / Cadastrar</button></div>`;
    $('#cartFooter').hidden=true;
    $('#cartItems [data-cart-login]').onclick=openAuthModal;
    return setCartCount(0);
  }
  if(!cartData) $('#cartItems').innerHTML='<p class="muted-note">Carregando seu carrinho...</p>';
  try{
    const r=await fetch('/api/cart',{headers:buyerHeaders()}), d=await r.json().catch(()=>({}));
    if(r.status===401){ if(adminBuyer()){ clearAdmin(); openAdminLogin('Sua sessão do Admin terminou. Entre de novo.'); } else { logoutCustomer(); openAuthModal(); } return; }
    if(!r.ok) throw new Error(d.detail||'Não foi possível abrir o carrinho.');
    cartData=d;
  }catch(e){ return stat('#cartNotice',e.message,false); }
  renderCart();
}
function renderCart(){
  const d=cartData||{items:[],total:0};
  setCartCount(d.items.length);
  $('#cartFooter').hidden=!d.items.length;
  const sending=cartUploads.some(j=>!j.error);
  $('#cartCheckout').disabled=sending;
  renderCartLabel();
  $('#cartCheckout').textContent=sending?'Aguarde o envio das artes...':'Finalizar e pagar';
  $('#cartTotal').textContent=money(d.total);
  $('#cartSubtotalLabel').textContent=`${d.items.length} ${d.items.length===1?'item':'itens'}`;
  $('#cartSubtotal').textContent=money(d.total);
  $('#cartKeepNote').textContent=d.items.length?`Os itens ficam guardados por ${d.keep_days||15} dias. O pagamento é um só, pelo Mercado Pago, e todos os itens entram juntos na produção.`:'';
  $('#cartItems').innerHTML=cartUploads.map(cartUploadHtml).join('')+d.items.map(o=>{
    const lines=[];
    if(isSheetType(o.sale_type)) o.sources.forEach(s=>lines.push(`${esc(s.name||'Sem título')} · ${fmtCm(s.width_cm)} × ${fmtCm(s.height_cm)} cm · ${esc(s.qty)} ${Number(s.qty)===1?'peça':'peças'}`));
    else Object.entries(o.art_sizes||{}).forEach(([s,a])=>lines.push(`${SIDE_NAMES[s]}: ${fmtCm(a.w)} × ${fmtCm(a.h)} cm`));
    o.premium_arts.forEach(n=>lines.push(`Arte premium "${esc(n)}"`));
    return `<article class="p-order cart-item">
      <div class="o-thumb" data-cart-thumb="${o.id}">${orderIcon(o)}</div>
      <div><div class="o-title">${esc(ORDER_TYPES[o.sale_type]||o.sale_type)}</div><div class="o-meta">${esc(orderSummary(o).replace(/^[^·]*· /,''))}</div>
        ${lines.length?`<ul class="cart-lines">${lines.map(l=>`<li>${l}</li>`).join('')}</ul>`:''}</div>
      <div class="o-right"><div class="o-total">${money(o.total)}</div>
        <button type="button" class="plink danger" data-cart-remove="${o.id}">Remover</button></div>
    </article>`;
  }).join('')||(cartUploads.length?'':`<div class="p-empty"><b>Seu carrinho está vazio</b>
      <span>Monte uma camiseta ou uma chapa de DTF e toque em "Adicionar ao carrinho".</span>
      <button type="button" class="btn-grad" data-go-editor>Personalizar agora</button></div>`);
  bindCartUploads();
  $$('#cartItems [data-go-editor]').forEach(b=>b.onclick=()=>tab('editor'));
  $$('#cartItems [data-cart-remove]').forEach(b=>b.onclick=async()=>{
    if(!confirm('Tirar este item do carrinho? A arte dele é apagada.')) return;
    b.disabled=true;
    try{ const r=await fetch(`/api/cart/${b.dataset.cartRemove}`,{method:'DELETE',headers:buyerHeaders()}), x=await r.json().catch(()=>({}));
      if(!r.ok) throw new Error(x.detail||'Não foi possível remover.');
      await loadCart(); stat('#cartNotice','Item removido.',true); }
    catch(e){ stat('#cartNotice',e.message,false); b.disabled=false; }
  });
  // Foto da camiseta com a arte (a da frente; sem frente, a das costas).
  d.items.forEach(async o=>{
    const side=o.placements.includes('FRONT')?'FRONT':o.placements[0];
    if(!side) return;
    try{ const blob=await fetchDigitalBlob(`/api/cart/${o.id}/placement/${side}`);
      const el=$(`[data-cart-thumb="${o.id}"]`); if(el) el.innerHTML=`<img src="${URL.createObjectURL(blob)}" alt="">`; }catch{}
  });
}
// Etiqueta do pedido (só Admin): RIPFIRE, IMPURE... vai no nome dos arquivos da produção.
const cleanLabel=v=>String(v||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').replace(/[^A-Za-z0-9 -]/g,'').trim().toUpperCase().replace(/\s+/g,' ').slice(0,20).trim();
function savedLabels(){ try{ return JSON.parse(localStorage.getItem('rf_order_labels')||'[]'); }catch{ return []; } }
function rememberLabel(l){ if(!l) return; try{ localStorage.setItem('rf_order_labels',JSON.stringify([l,...savedLabels().filter(x=>x!==l)].slice(0,12))); }catch{} }
// Etiqueta: Admin logado ou conta interna (ex.: Produção, Jeison).
function canLabel(){return staffArts()||!!currentCustomer?.internal}
function renderCartLabel(){
  const box=$('#cartLabelBox'); if(!box) return;
  box.hidden=!canLabel();
  $('#cartLabelList').innerHTML=savedLabels().map(l=>`<option value="${esc(l)}">`).join('');
}
async function checkoutCart(){
  const btn=$('#cartCheckout'); btn.disabled=true; // evita pedido duplicado no clique duplo
  try{
    stat('#cartNotice','Fechando o pedido...',true);
    const label=canLabel()?cleanLabel($('#cartLabel').value):'';
    const r=await fetch('/api/cart/checkout',{method:'POST',
        headers:{...buyerHeaders(),...(label?{'X-Admin-Token':adminKey}:{}),'Content-Type':'application/json'},
        body:JSON.stringify(label?{label}:{})}), d=await r.json().catch(()=>({}));
    if(r.ok&&label){ rememberLabel(label); $('#cartLabel').value=''; }
    if(r.status===401){ logoutCustomer(); return openAuthModal(); }
    if(!r.ok) throw new Error(d.detail||'Não foi possível fechar o pedido.');
    cartData={items:[],total:0}; renderCart();
    if(adminKey) loadOrders();
    await afterOrderCreated(d,'#cartNotice');
  }catch(e){ stat('#cartNotice',e.message,false); }
  finally{ btn.disabled=false; }
}
// Confere no Mercado Pago: na volta do pagamento e no "Já paguei, verificar"
// (no PC o Mercado Pago não consegue avisar o site sozinho).
async function verifyPayment(orderId,btn,returnStatus){
  if(btn) btn.disabled=true;
  try{
    const r=await fetch(`/api/me/orders/${orderId}/sync-payment`,{method:'POST',headers:customerHeaders()}), d=await r.json().catch(()=>({}));
    if(r.status===401){ logoutCustomer(); return openAuthModal(); }
    if(!r.ok) throw new Error(d.detail||'Não foi possível verificar o pagamento agora.');
    if(d.payment_status==='PAID'){ trackPurchase(orderId,d.order_number,d.total); stat('#profileNotice','Pagamento aprovado! Seu pedido já foi liberado.',true); await loadProfile(); }
    else if(returnStatus==='rejected'||returnStatus==='null') stat('#profileNotice','O pagamento não foi concluído. Você pode tentar de novo em "Pagar agora".',false);
    else stat('#profileNotice','Ainda não recebemos a confirmação do pagamento. Pix costuma levar alguns segundos e boleto até 2 dias úteis; assim que for aprovado, o pedido muda aqui.',true);
  }catch(e){ stat('#profileNotice',e.message,false); }
  finally{ if(btn) btn.disabled=false; }
}
// Volta do Mercado Pago: ?mp=retorno&status=...&external_reference=<id do pedido>.
function handlePaymentReturn(){
  const q=new URLSearchParams(location.search), ref=q.get('external_reference');
  if(q.get('mp')!=='retorno') return;
  history.replaceState(null,'',location.pathname+location.hash); // um F5 não confere de novo
  if(!ref||!currentCustomer) return;
  tab('profile');
  verifyPayment(ref,null,q.get('status'));
}
async function createOrder(){
  if(!currentCustomer&&!adminBuyer()){ openAuthModal(); return stat('#checkoutStatus','Entre ou crie uma conta para adicionar ao carrinho.',false); }
  if(!Object.values(sidesElements).some(list=>list.length))
    // Com as abas de manga desligadas (index.html), a mensagem não fala delas.
    return stat('#checkoutStatus',$('#sideTabs [data-side="SLEEVE_R"]')?'Adicione uma arte na frente, nas costas ou em uma das mangas.':'Adicione uma arte na frente ou nas costas.',false);
  if(shirtQty()<1)
    return stat('#checkoutStatus','Informe a quantidade em pelo menos um tamanho (P, M, G...).',false);
  const sizesOrdered=Object.entries(sizeMap()).filter(([,q])=>q>0).map(([s])=>s);
  for(const side of ['FRONT','BACK']){
    const tooBig=sizesOrdered.filter(s=>!artFitsSize(side,s));
    if(tooBig.length){
      const art=sideArtSizeCm(side);
      const list=tooBig.map(s=>{const l=sizeLimit(s);return `${s} (máx. ${fmtCm(l.w)} × ${fmtCm(l.h)} cm)`}).join(', ');
      return stat('#checkoutStatus',`A arte ${side==='FRONT'?'da frente':'das costas'} mede ${fmtCm(art.w)} × ${fmtCm(art.h)} cm e não cabe ${tooBig.length>1?'nos tamanhos':'no tamanho'} ${list}. Diminua a arte.`,false);
    }
  }
  const btn=$('#checkoutBtn');btn.disabled=true; // evita pedido duplicado no clique duplo
  try{
    stat('#checkoutStatus','Preparando a arte...',true);
    const front=await exportProductionFor(sidesElements.FRONT,'FRONT');
    const back=await exportProductionFor(sidesElements.BACK,'BACK');
    const sleeveR=await exportProductionFor(sidesElements.SLEEVE_R,'SLEEVE_R');
    const sleeveL=await exportProductionFor(sidesElements.SLEEVE_L,'SLEEVE_L');
    const placeFront=await exportPlacementFor('FRONT',front);
    const placeBack=await exportPlacementFor('BACK',back);
    const type=$('#saleType').value;
    const main=front||back||sleeveR||sleeveL;
    const sourcesOf=list=>list.map(e=>({type:e.type,origin:e.origin||'TEXT',artwork_id:e.artworkId||null,premium_id:e.premiumId||null,text:e.type==='text'?e.text:null}));
    const sleeveInfo=art=>art?{width_cm:art.widthCm,height_cm:art.heightCm,dpi:art.dpi,width_px:art.widthPx,height_px:art.heightPx}:null;
    const data={
      sale_type:type,
      customer:customerPayload(),
      product:type==='DTF_ONLY'?null:{shirt_model:chosenModel().name,shirt_model_id:chosenModel().id,fabric_id:chosenModel().fabrics?$('#shirtFabric').value:undefined,color:$('#shirtColor').value,sizes:sizeMap()},
      dtf_quantity:shirtQty(),
      design:{width_cm:main.widthCm,height_cm:main.heightCm,dpi:main.dpi,width_px:main.widthPx,height_px:main.heightPx},
      has_front:!!front, has_back:!!back,
      has_sleeve_right:!!sleeveR, has_sleeve_left:!!sleeveL,
      sleeve_right:sleeveInfo(sleeveR), sleeve_left:sleeveInfo(sleeveL),
      sources_front:sourcesOf(sidesElements.FRONT),
      sources_back:sourcesOf(sidesElements.BACK),
      sources_sleeve_right:sourcesOf(sidesElements.SLEEVE_R),
      sources_sleeve_left:sourcesOf(sidesElements.SLEEVE_L),
      total:Math.round(calcTotal()*100)/100,
      tracking:trackingContext()
    };
    const files=[
      front&&['design',front.blob,'arte_producao_frente.png'],
      back&&['design_back',back.blob,'arte_producao_costas.png'],
      sleeveR&&['design_sleeve_right',sleeveR.blob,'arte_producao_manga_direita.png'],
      sleeveL&&['design_sleeve_left',sleeveL.blob,'arte_producao_manga_esquerda.png'],
      placeFront&&['placement_front',placeFront,'posicao_frente.jpg'],
      placeBack&&['placement_back',placeBack,'posicao_costas.jpg'],
    ].filter(Boolean);
    stat('#checkoutStatus','',true);
    startCartUpload({label:ORDER_TYPES[type]||'Camiseta',type,total:data.total,
      meta:type==='DTF_ONLY'?'Arte em DTF':`${chosenModel().name} · ${$('#shirtColor').value} · ${shirtQty()} ${shirtQty()===1?'peça':'peças'}`},
      report=>sendOrder(data,files,report));
  }catch(e){ stat('#checkoutStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
// O Admin entra com usuário, senha e (se ligado) o código do 2FA e recebe um
// token de sessão de 12 h. Só o token vai nas chamadas; a senha não fica guardada.
function adminHeaders(extra){return {...(extra||{}), 'X-Admin-Token': adminKey||''}}
function saveAdminSession(){
  try{ adminKey?sessionStorage.setItem('rf_admin',JSON.stringify({token:adminKey,user:adminUser,role:adminRole})):sessionStorage.removeItem('rf_admin'); }catch{}
}
function restoreAdminSession(){
  try{ const a=JSON.parse(sessionStorage.getItem('rf_admin')||'null'); if(a&&a.token){adminKey=a.token;adminUser=a.user;adminRole=a.role;} }catch{}
}
function clearAdmin(){adminKey=null;adminUser=null;adminRole=null;saveAdminSession();syncAdminUi()}
async function logoutAdmin(){
  if(adminKey) await fetch('/api/admin/logout',{method:'POST',headers:adminHeaders()}).catch(()=>{});
  clearAdmin(); tab('home');
}
// O Admin entra pelo mesmo "Entrar" dos clientes, com o usuário da equipe no
// lugar do e-mail. O botão Admin só aparece no menu depois disso (e some ao
// sair). Mover/redimensionar a área de impressão grava no mockup, então essas
// alças também só aparecem pro admin logado.
function syncAdminUi(){
  const logged=!!adminKey;
  // Logado só como equipe, o botão com o nome já leva ao painel: o "Admin" some
  // pra não repetir. Com conta de cliente aberta também, ele volta.
  $('.nav-btn[data-tab="admin"]').hidden=!(logged&&currentCustomer);
  renderNavAccount();
  syncLibAccess();
  if(!logged&&$('#admin').classList.contains('active')) tab('home');
  $('#printAreaMove').hidden=!logged;
  $('#printAreaResize').hidden=!logged;
  renderLibrary(); // "Excluir arte" só aparece pro admin
  refreshCartCount();
}
function openAdminFromHash(){
  // Endereço antigo /#admin: não abre mais nada, só limpa o endereço.
  if(location.hash==='#admin') history.replaceState(null,'',location.pathname+location.search);
  syncAdminUi();
}
function openAdminLogin(msg){
  if(currentCustomer){ // conta de cliente aberta: o Entrar mostra a conta, não o login
    alert('Saia da conta de cliente para entrar com o login da equipe.'); return;
  }
  openAuthModal();
  if(msg) stat('#authStatus',msg,false);
}
// Login sem "@" é da equipe: usuário, senha e, se ligado, o código do 2FA.
async function submitStaffLogin(user,password){
  // Só manda o código quando o campo está à vista: o preenchimento automático do
  // navegador às vezes põe algo no campo escondido e o login acusava "código inválido".
  const wrap=$('#loginCodeWrap'), code=wrap.hidden?'':$('#loginCode').value.trim();
  const r=await fetch('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user,password,code})});
  const d=await r.json().catch(()=>({}));
  if(!r.ok){
    if(/código/i.test(d.detail||'')){ wrap.hidden=false; $('#loginCode').value=''; $('#loginCode').focus(); }
    throw new Error(d.detail||'Usuário ou senha inválidos.'); // traz quantas tentativas sobram
  }
  if(d.need_code){
    $('#loginCodeWrap').hidden=false; $('#loginCode').focus();
    return stat('#authStatus','Digite o código de 6 dígitos do app autenticador.',true);
  }
  adminKey=d.token; adminUser=d.user; adminRole=d.role; saveAdminSession();
  $('#loginCode').value=''; $('#loginCodeWrap').hidden=true; $('#loginPassword').value='';
  syncAdminUi();
  stat('#authStatus','Login realizado!',true);
  setTimeout(()=>{ $('#authModal').close(); tab('admin'); },400);
}
// Resposta de erro sem JSON (ex.: o nginx barra arquivo grande com um 413 em HTML).
const uploadError=(r,d)=>d.detail||(r.status===413?'Arquivo grande demais para enviar.':`Erro ${r.status}.`);
/* ============ Biblioteca de artes digitais (hospedada no site) ============ */
// Dois lados fixos (Grátis e Premium, ids 'free' e 'premium') -> pastas -> artes.
// A pasta tem o acesso do lado; quem tem premium baixa e usa as premium.
// libView.catId é o lado aberto e libView.subId a pasta aberta.
let library={categories:[]}, libView={catId:'free',subId:null}, libArts={}, libArtIndex={};
let libQuery='', libSort='name', libArtSort='recent', premiumNotice=null;
// Busca por nome de arte dentro da pasta (zera ao abrir outra pasta).
let artQuery='', artQueryCat=null;
function artSearchFor(catId){ if(artQueryCat!==catId){ artQueryCat=catId; artQuery=''; } return artQuery; }
const artMatches=(a,q)=>!q||normTxt(a.name).includes(normTxt(q.trim()));
const LIB_SIDES=['free','premium'];
const ACCESS_LABEL={free:'Grátis',premium:'Premium'};
const hasPremium=()=>!!currentCustomer && (currentCustomer.premium_until||0)*1000>Date.now();
// Admin logado vê e usa todas as artes como se fosse premium (pra testar o que sobe).
const staffArts=()=>!!adminKey&&adminRole==='admin';
const artsUnlocked=()=>hasPremium()||staffArts();
// Pastas só da empresa: o servidor só lista para Admin e conta interna, então as
// buscas da biblioteca vão com o login. Mudou quem pode ver → busca de novo.
function libHeaders(){return {...customerHeaders(),...(adminKey&&adminRole==='admin'?adminHeaders():{})}}
function libAccessKey(){return `${currentCustomer?.internal?1:0}${adminKey&&adminRole==='admin'?1:0}`}
var libAccess=null;
function syncLibAccess(){ if(libAccess!==null&&libAccess!==libAccessKey()) loadLibrary(); }
// Miniatura: arte da empresa vem com link assinado (a <img> não manda o login).
const thumbSrc=a=>a.thumb||`/api/library/arts/${a.id||a.art_id}/thumb`;
// O Chrome às vezes enche a busca de pastas com CPF, e-mail ou telefone salvos
// (e aí "nenhuma pasta encontrada"). Nome de pasta nunca é assim: limpa o campo.
function folderQuery(input){
  const v=input.value;
  if(/@/.test(v)||/^[\d.\-\/()\s+]{8,}$/.test(v.trim())){ input.value=''; return ''; }
  return v;
}
const privBadge=c=>c?.private?'<span class="lib-badge private">Só empresa</span>':'';
const normTxt=v=>String(v||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase();
const libCat=id=>library.categories.find(c=>c.id===id);
const libSubs=id=>library.categories.filter(c=>c.parent_id===id);
const libTotal=side=>libSubs(side).reduce((a,x)=>a+(x.art_count||0),0);
const plural=(n,one,many)=>`${n} ${n===1?one:many}`;
function libBadge(access){
  if(access==='premium'&&artsUnlocked()) return '<span class="lib-badge total">Acesso total</span>';
  return `<span class="lib-badge ${access}">${ACCESS_LABEL[access]}</span>`;
}
async function loadLibrary(){
  libAccess=libAccessKey();
  try{ const r=await fetch('/api/library',{headers:libHeaders()}); if(r.ok) library=await r.json().catch(()=>({})); }catch{}
  libArts={}; // as artes de cada categoria são buscadas de novo ao abrir
  renderLibrary(); renderLibraryAdmin();
}
const scrollLibTop=()=>$('#digital').scrollIntoView({block:'start'});
function renderLibrary(){
  if(!CONFIG) return;
  renderLibraryPremium();
  const box=$('#libraryView'), sub=libCat(libView.subId);
  if(!sub) libView.subId=null; // pasta apagada
  else libView.catId=sub.parent_id; // a pasta pode ter mudado de lado
  const side=libCat(libView.catId);
  if(!sub){
    box.innerHTML=`<div class="lib-head"><h1 class="lib-title">Biblioteca de artes</h1>
        <p>Escolha um lado, abra uma pasta e baixe em segundos, ou use direto na sua camisa e no DTF.</p></div>
      <div class="lib-sides">${LIB_SIDES.map(libSideHtml).join('')}</div>
      <div class="lib-tools">
        <input id="libSearch" type="search" name="busca-pasta" autocomplete="off" aria-label="Pesquisar pasta" placeholder="Pesquise uma pasta (exemplo: anime)" value="${esc(libQuery)}">
        <label class="lib-field"><span>Classificar pastas</span><select id="libSort">
          <option value="name">Por nome (A–Z)</option><option value="name_desc">Por nome (Z–A)</option>
          <option value="count">Mais artes</option><option value="recent">Mais recentes</option></select></label>
        <button type="button" class="lib-apply" id="libApply">Aplicar</button>
      </div>
      <div id="libGrid" class="lib-grid"></div>`;
    const apply=()=>{libQuery=folderQuery($('#libSearch'));libSort=$('#libSort').value;renderLibGrid()};
    $('#libSort').value=libSort;
    $('#libSearch').oninput=apply; $('#libSort').onchange=apply; $('#libApply').onclick=apply;
    // Trocar de lado mantém a busca: quem pesquisou "anime" no grátis já vê o anime do premium.
    $$('#libraryView [data-lib-side]').forEach(b=>b.onclick=()=>{libView={catId:b.dataset.libSide,subId:null};renderLibrary()});
    renderLibGrid();
    return;
  }
  box.innerHTML=`<button type="button" class="lib-back" data-lib-go>← Voltar a ${esc(side.name)}</button>
    <h1 class="lib-title">${esc(sub.name)}</h1>
    <p class="lib-crumb">Biblioteca → ${esc(side.name)} → ${esc(sub.name)}</p>
    ${libBadge(sub.access)} ${privBadge(sub)}
    <div class="lib-sortbar"><label class="lib-field"><span>Pesquisar arte</span><input id="libArtSearch" type="search" name="busca-arte" autocomplete="off" placeholder="Nome da arte (exemplo: graça)" value="${esc(artSearchFor(sub.id))}"></label>
      <label class="lib-field"><span>Ordenar artes</span><select id="libArtSort">
      <option value="recent">Mais recente</option><option value="old">Mais antigo</option><option value="name">Nome (A–Z)</option></select></label>
      <button type="button" class="lib-apply" id="libArtApply">Aplicar</button></div>
    <div id="libArts" class="lib-arts"></div>`;
  $('#libraryView [data-lib-go]').onclick=()=>{libView.subId=null;renderLibrary();scrollLibTop()};
  const sel=$('#libArtSort'), apply=()=>{libArtSort=sel.value;renderLibArts(sub)};
  sel.value=libArtSort; sel.onchange=apply; $('#libArtApply').onclick=apply;
  $('#libArtSearch').oninput=e=>{artQuery=folderQuery(e.target);renderLibArts(sub)};
  renderLibArts(sub);
}
function libSideHtml(id){
  const side=libCat(id), n=libSubs(id).length;
  return `<button type="button" class="lib-side ${id}${libView.catId===id?' on':''}" data-lib-side="${id}">
    <span class="lib-side-icon">${id==='premium'?'★':'↓'}</span>
    <span><b>${esc(side?.name||ACCESS_LABEL[id])}</b><small>${plural(n,'pasta','pastas')} · ${plural(libTotal(id),'arte','artes')}</small></span>
    ${libBadge(id)}</button>`;
}
function renderLibGrid(){
  const q=normTxt(libQuery.trim()), cards=libSubs(libView.catId).filter(c=>normTxt(c.name).includes(q));
  const sorters={name:(a,b)=>a.name.localeCompare(b.name,'pt-BR',{numeric:true}),name_desc:(a,b)=>b.name.localeCompare(a.name,'pt-BR',{numeric:true}),count:(a,b)=>(b.art_count||0)-(a.art_count||0),recent:(a,b)=>b.created_at-a.created_at};
  cards.sort(sorters[libSort]||sorters.name);
  $('#libGrid').innerHTML=cards.map(c=>`<button type="button" class="lib-card" data-lib-open="${c.id}">${c.private?privBadge(c):libBadge(c.access)}
      <b>${esc(c.name)}</b><small>${plural(c.art_count||0,'arte','artes')}</small></button>`).join('')
    ||`<p class="lib-empty">${q?'Nenhuma pasta encontrada para essa busca neste lado.':'Nenhuma pasta neste lado ainda.'}</p>`;
  $$('#libGrid [data-lib-open]').forEach(b=>b.onclick=()=>{libView.subId=b.dataset.libOpen;renderLibrary();scrollLibTop()});
}
async function renderLibArts(cat){
  if(!libArts[cat.id]){
    $('#libArts').innerHTML='<p class="lib-empty">Carregando artes...</p>';
    try{ const r=await fetch(`/api/library/categories/${cat.id}/arts`,{headers:libHeaders()}); libArts[cat.id]=r.ok?await r.json().catch(()=>({})):[]; }catch{ libArts[cat.id]=[]; }
    if(libView.subId!==cat.id||!$('#libArts')) return; // a pessoa já saiu desta pasta
  }
  const locked=cat.access==='premium'&&!artsUnlocked();
  const sorters={recent:(a,b)=>b.created_at-a.created_at,old:(a,b)=>a.created_at-b.created_at,name:(a,b)=>a.name.localeCompare(b.name,'pt-BR')};
  const all=[...libArts[cat.id]], q=artSearchFor(cat.id);
  all.forEach(a=>{libArtIndex[a.id]={name:a.name,access:cat.access}});
  const arts=all.filter(a=>artMatches(a,q)).sort(sorters[libArtSort]||sorters.recent);
  $('#libArts').innerHTML=arts.map(a=>`<article class="lib-art${locked?' locked':''}">
      <div class="lib-art-img"><img src="${thumbSrc(a)}" alt="${esc(a.name)}" loading="lazy" draggable="false">${locked?'<span class="lock-badge">🔒 Premium</span>':''}</div>
      <div class="lib-art-body"><b title="${esc(a.name)}">${esc(a.name)}</b>
        ${locked?'<button type="button" class="lib-dl" data-lib-subscribe>Assinar para baixar</button>'
          :`<button type="button" class="lib-dl" data-lib-dl="${a.id}">Baixar</button>
            <div class="lib-use"><button type="button" data-lib-use="${a.id}:FINISHED_SHIRT" title="Usar na camisa">Na camisa</button><button type="button" data-lib-use="${a.id}:DTF_ONLY" title="Usar no DTF">No DTF</button></div>`}
        ${adminKey?`<button type="button" class="lib-del" data-lib-del="${a.id}">Excluir arte</button>`:''}
      </div></article>`).join('')||`<p class="lib-empty">${q&&all.length?'Nenhuma arte com esse nome nesta pasta.':'Nenhuma arte nesta pasta ainda.'}</p>`;
  $$('#libArts [data-lib-dl]').forEach(b=>b.onclick=()=>downloadLibraryArt(b.dataset.libDl,b));
  $$('#libArts [data-lib-use]').forEach(b=>b.onclick=()=>useLibraryArt(b.dataset.libUse,b));
  $$('#libArts [data-lib-subscribe]').forEach(b=>b.onclick=subscribePremium);
  $$('#libArts [data-lib-del]').forEach(b=>b.onclick=()=>deleteLibraryArt(b.dataset.libDel));
  // Sem "salvar imagem como" nas bloqueadas (é só a prévia, mas não precisa facilitar).
  $$('#libArts .locked img').forEach(img=>img.oncontextmenu=ev=>ev.preventDefault());
  if(staffArts()) fixMissingThumbs(arts); // Admin navegando: completa as prévias que faltam
}
function renderLibraryPremium(){
  const box=$('#libraryPremium'), n=premiumNotice;
  box.innerHTML=!hasPremium()&&staffArts()
    ? `<div><b>★ Acesso de Admin</b><br>Todas as artes liberadas para teste, sem precisar de conta de cliente.</div>`
    : hasPremium()
    ? `<div><b>★ Premium ativo até ${fmtDate(currentCustomer.premium_until)}</b><br>Baixe e use todas as artes premium e tenha ${CONFIG.premium_dtf_discount||10}% de desconto no metro do DTF.</div>`
    : `<div><b>★ Premium</b> · Por <b>${money(CONFIG.premium_price)}</b> por mês você libera todas as artes premium e ganha ${CONFIG.premium_dtf_discount||10}% de desconto no metro do DTF.
        ${n?`<div class="${n.ok?'success':'error'}">${esc(n.msg)}</div>`:''}</div>
       <button type="button" class="btn-grad" id="subscribePremium">Assinar premium</button>`;
  const b=$('#subscribePremium'); if(b) b.onclick=subscribePremium;
}
// Pedido do plano premium (biblioteca e "Minha conta"). Devolve a mensagem pra mostrar.
async function requestPremium(){
  try{
    const r=await fetch('/api/premium/subscribe',{method:'POST',headers:{...customerHeaders(),'Content-Type':'application/json'},body:JSON.stringify({tracking:trackingContext()})}), d=await r.json().catch(()=>({}));
    if(r.status===401){ logoutCustomer(); openAuthModal(); }
    if(!r.ok) throw new Error(d.detail||'Erro');
    if(adminKey) loadOrders();
    if(d.internal){ await refreshCustomer(); return {ok:true,msg:`Premium liberado sem cobrança (conta interna, pedido ${d.order_number}).`}; }
    if(staffArts()&&confirm(`Premium criado (${money(d.total)}).\n\nVocê está logado como Admin. Aprovar como TESTE, sem cobrança?\n\nOK = aprovar como teste · Cancelar = pagamento normal`)){
      try{ await admFetch(`/api/admin/orders/${d.id}/test-pay`,{method:'POST'}); await refreshCustomer();
        return {ok:true,msg:`Premium de teste liberado (pedido ${d.order_number}, sem cobrança).`}; }
      catch(e){ return {ok:false,msg:`Pedido ${d.order_number} criado, mas não deu para aprovar como teste: ${e.message}`}; }
    }
    if(CONFIG.online_payment){
      track('begin_checkout',{value:d.total,currency:'BRL',items:[{item_name:'Premium'}]});
      try{ await openCheckout(d.id); return {ok:true,msg:`Pedido ${d.order_number} criado. Abrindo o pagamento...`}; }
      catch(e){ return {ok:false,msg:`Pedido ${d.order_number} criado, mas o pagamento não abriu: ${e.message} Pague depois em Minha conta.`}; }
    }
    return {ok:true,msg:`Pedido ${d.order_number} criado (${money(d.total)}). O pagamento pelo site ainda está sendo ativado: chame a loja no WhatsApp para pagar; o premium é liberado assim que o pagamento for confirmado.`};
  }catch(e){ return {ok:false,msg:e.message}; }
}
async function subscribePremium(){
  if(!currentCustomer) return openAuthModal();
  const b=$('#subscribePremium'); if(b) b.disabled=true; // evita pedido duplicado no clique duplo
  premiumNotice=await requestPremium();
  renderLibraryPremium();
  $('#libraryPremium').scrollIntoView({block:'nearest'}); // quem clicou no cartão de uma arte vê a mensagem lá em cima
}
// Arquivo com o token da conta (sem conta o servidor recusa).
async function fetchDigitalBlob(url){
  const r=await fetch(url,{headers:{...customerHeaders(),...(staffArts()?adminHeaders():{})}});
  if(r.status===401){ if(staffArts()&&!currentCustomer) throw new Error('Sua sessão do Admin expirou. Entre de novo.'); logoutCustomer(); openAuthModal(); throw new Error('Entre na sua conta de novo.'); }
  if(!r.ok){ const d=await r.json().catch(()=>({})); if(r.status===403) refreshCustomer(); throw new Error(d.detail||'Não foi possível abrir a arte.'); }
  return r.blob();
}
async function downloadLibraryArt(id,btn,name){
  if(!currentCustomer&&!staffArts()) return openAuthModal();
  btn.disabled=true;
  try{
    const blob=await fetchDigitalBlob(`/api/library/arts/${id}/file?download=1`);
    const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);
    a.download=`${name||libArtIndex[id]?.name||'arte'}.${(blob.type.split('/')[1]||'png').replace('jpeg','jpg')}`;
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),10000);
  }catch(e){ alert(e.message); }
  finally{ btn.disabled=false; }
}
// Leva a arte original pro editor. premiumId fica nas fontes do pedido ("Minha conta" mostra a arte premium usada).
async function useLibraryArt(ref,btn){
  if(!currentCustomer&&!staffArts()) return openAuthModal();
  let [id,saleType]=ref.split(':'); const info=libArtIndex[id]||{name:'Arte',access:'free'};
  if(saleType==='DTF_ONLY') saleType=lastSheet; // "No DTF" vai pra chapa que a pessoa está montando (Têxtil ou UV)
  btn.disabled=true;
  try{
    const blob=await fetchDigitalBlob(`/api/library/arts/${id}/file`), dpi=await artDpi(blob);
    const url=URL.createObjectURL(blob);
    const premiumId=info.access==='premium'?id:null;
    tab('editor');
    $('#saleType').value=saleType; toggleSale(); updatePrice();
    if(isSheetType(saleType)) handleGangImageURL(url,info.name,premiumId,{dpi});
    else (await addImage(url,premiumId?'PREMIUM':'BIBLIOTECA',null,{dpi})).premiumId=premiumId;
  }catch(e){ alert(e.message); }
  finally{ btn.disabled=false; }
}

/* ---------- Janela "Artes Ripfire" (no editor) ---------- */
// A mesma biblioteca da aba Artes digitais, em tamanho de janela: Grátis/Premium
// → pastas → artes. Clicou na arte, ela vai pra camisa (ou pra chapa do DTF).
let apView={side:'free',subId:null}, apQuery='';
async function openArtPicker(){
  const dlg=$('#artPickerModal');
  // Reabre no mesmo lado e na mesma pasta da última arte escolhida.
  $('#apStatus').textContent='';
  const dtf=isSheetType($('#saleType').value);
  $('#apSubtitle').textContent=dtf?'Escolha uma arte e ela entra na sua chapa de DTF.':'Escolha uma arte e ela vai direto pra sua camisa.';
  renderArtPicker();
  if(!dlg.open) dlg.showModal();
  if(!library.categories.length){ await loadLibrary(); renderArtPicker(); }
}
function renderArtPicker(){
  $('#apSides').innerHTML=LIB_SIDES.map(id=>`<button type="button" role="tab" class="ap-side ${id}${apView.side===id?' on':''}" aria-selected="${apView.side===id}" data-ap-side="${id}">
      <span class="ap-side-icon" aria-hidden="true">${id==='premium'?'★':'↓'}</span><span><b>${esc(libCat(id)?.name||ACCESS_LABEL[id])}</b>
      <small>${plural(libTotal(id),'arte','artes')}</small></span>${id==='premium'?libBadge('premium'):''}</button>`).join('');
  $$('#apSides [data-ap-side]').forEach(b=>b.onclick=()=>{apView={side:b.dataset.apSide,subId:null};renderArtPicker()});
  const prem=$('#apPremium'), locked=apView.side==='premium'&&!artsUnlocked();
  prem.hidden=!locked;
  if(locked){
    prem.innerHTML=`<span><b>★ Premium</b> · Por <b>${money(CONFIG.premium_price)}</b> por mês você libera todas as artes premium e ganha ${CONFIG.premium_dtf_discount||10}% de desconto no metro do DTF.</span>
      <button type="button" class="btn-grad" data-ap-sub>Assinar</button>`;
    prem.querySelector('[data-ap-sub]').onclick=()=>{$('#artPickerModal').close();tab('digital');subscribePremium()};
  }
  const sub=libCat(apView.subId);
  if(!sub){
    $('#apBody').innerHTML=`<input id="apSearch" class="ap-search" type="search" placeholder="Buscar pasta (ex.: anime)" value="${esc(apQuery)}" aria-label="Buscar pasta">
      <div id="apFolders" class="ap-folders"></div>`;
    $('#apSearch').oninput=e=>{apQuery=folderQuery(e.target);renderApFolders()};
    renderApFolders();
    return;
  }
  $('#apBody').innerHTML=`<button type="button" class="ap-back" data-ap-back>← ${esc(libCat(apView.side)?.name||'Voltar')}</button>
    <h3 class="ap-folder-title">${esc(sub.name)}</h3>
    <input id="apArtSearch" class="ap-search" type="search" name="busca-arte" autocomplete="off" placeholder="Buscar arte pelo nome" value="${esc(artSearchFor(sub.id))}" aria-label="Buscar arte nesta pasta">
    <div id="apArts" class="ap-arts"><p class="ap-empty">Carregando artes...</p></div>`;
  $('#apBody [data-ap-back]').onclick=()=>{apView.subId=null;renderArtPicker()};
  $('#apArtSearch').oninput=e=>{artQuery=folderQuery(e.target);renderApArts(sub)};
  renderApArts(sub);
}
function renderApFolders(){
  const q=normTxt(apQuery.trim());
  const cards=libSubs(apView.side).filter(c=>normTxt(c.name).includes(q))
    .sort((a,b)=>a.name.localeCompare(b.name,'pt-BR',{numeric:true}));
  $('#apFolders').innerHTML=cards.map(c=>`<button type="button" class="ap-folder" data-ap-open="${c.id}">
      <span class="ap-folder-icon" aria-hidden="true">${c.private?'🔒':'▣'}</span><b>${esc(c.name)}</b><small>${plural(c.art_count||0,'arte','artes')}</small></button>`).join('')
    ||`<p class="ap-empty">${q?'Nenhuma pasta encontrada.':library.categories.length?'Nenhuma pasta neste lado ainda.':'Carregando...'}</p>`;
  $$('#apFolders [data-ap-open]').forEach(b=>b.onclick=()=>{apView.subId=b.dataset.apOpen;renderArtPicker()});
}
async function renderApArts(cat){
  if(!libArts[cat.id]){
    try{ const r=await fetch(`/api/library/categories/${cat.id}/arts`,{headers:libHeaders()}); libArts[cat.id]=r.ok?await r.json().catch(()=>[]):[]; }catch{ libArts[cat.id]=[]; }
  }
  if(apView.subId!==cat.id||!$('#apArts')) return; // saiu da pasta enquanto carregava
  const locked=cat.access==='premium'&&!artsUnlocked();
  const all=[...libArts[cat.id]], q=artSearchFor(cat.id);
  all.forEach(a=>{libArtIndex[a.id]={name:a.name,access:cat.access}});
  const arts=all.filter(a=>artMatches(a,q)).sort((a,b)=>b.created_at-a.created_at);
  $('#apArts').innerHTML=arts.map(a=>`<button type="button" class="ap-art${locked?' locked':''}" data-ap-use="${a.id}" title="${esc(a.name)}">
      <span class="ap-art-img"><img src="${thumbSrc(a)}" alt="" loading="lazy" draggable="false">${locked?'<span class="lock-badge">🔒</span>':''}</span>
      <span class="ap-art-name">${esc(a.name)}</span><span class="ap-art-cta">${locked?'Premium':'Usar arte'}</span></button>`).join('')
    ||`<p class="ap-empty">${q&&all.length?'Nenhuma arte com esse nome nesta pasta.':'Nenhuma arte nesta pasta ainda.'}</p>`;
  $$('#apArts [data-ap-use]').forEach(b=>b.onclick=()=>locked?($('#apStatus').textContent='Essa arte é premium. Assine para usar.'):pickArt(b.dataset.apUse,b));
}
async function pickArt(id,btn){
  if(!currentCustomer&&!staffArts()){ $('#artPickerModal').close(); return openAuthModal(); }
  const info=libArtIndex[id]||{name:'Arte',access:'free'}, premiumId=info.access==='premium'?id:null;
  $$('#apArts [data-ap-use]').forEach(b=>b.disabled=true);
  $('#apStatus').textContent=`Carregando "${info.name}"...`;
  try{
    const blob=await fetchDigitalBlob(`/api/library/arts/${id}/file`), dpi=await artDpi(blob);
    const url=URL.createObjectURL(blob);
    if(isSheetType($('#saleType').value)) handleGangImageURL(url,info.name,premiumId,{dpi});
    else (await addImage(url,premiumId?'PREMIUM':'BIBLIOTECA',null,{dpi})).premiumId=premiumId;
    $('#artPickerModal').close();
  }catch(e){ $('#apStatus').textContent=e.message; }
  finally{ $$('#apArts [data-ap-use]').forEach(b=>b.disabled=false); }
}

/* ---------- Admin da biblioteca ---------- */
async function libAdminFetch(url,opts={}){
  const r=await fetch(url,{...opts,headers:adminHeaders(opts.headers)}), d=await r.json().catch(()=>({}));
  if(r.status===401){ clearAdmin(); throw new Error('Entre no Admin de novo.'); }
  if(!r.ok) throw new Error(d.detail||'Erro');
  return d;
}
async function deleteLibraryArt(id){
  if(!confirm(`Excluir a arte "${libArtIndex[id]?.name||''}"? O arquivo é apagado e não dá para desfazer.`)) return;
  try{ await libAdminFetch(`/api/admin/library/arts/${id}`,{method:'DELETE'}); await loadLibrary(); }
  catch(e){ alert(e.message); }
}

/* ============ Minha conta (perfil do cliente) ============ */
let profileData=null, profileView='overview', profilePremiumNotice=null;
const ORDER_TYPES={FINISHED_SHIRT:'Camisa Personalizada',DTF_PLUS_SHIRT:'DTF + camisa',DTF_ONLY:'DTF Têxtil',DTF_UV:'DTF UV',PREMIUM_SUB:'Premium',DIGITAL_ART:'Arte digital'};
const SIDE_NAMES={FRONT:'Frente',BACK:'Costas',SLEEVE_R:'Manga direita',SLEEVE_L:'Manga esquerda'};
const MONTHS=['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
const fmtDate=ts=>new Date(ts*1000).toLocaleDateString('pt-BR');
const fmtDateTime=ts=>new Date(ts*1000).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'});
// Feito e pago, com hora (pedido pago antes do registro da hora: só "pago").
const orderWhen=o=>`<span class="o-when">Feito ${fmtDateTime(o.created_at)}</span>`+
  (o.payment_status==='PAID'||o.payment_status==='REFUNDED'?`<span class="o-when paid">${o.paid_at?`Pago ${fmtDateTime(o.paid_at)}`:'Pago (sem hora registrada)'}</span>`:'');
const formatCep=v=>{const d=String(v||'').replace(/\D/g,'').slice(0,8);return d.length>5?d.slice(0,5)+'-'+d.slice(5):d};
const joinPt=list=>list.length>1?list.slice(0,-1).join(', ')+' e '+list[list.length-1]:(list[0]||'');
const premiumDaysLeft=()=>hasPremium()?Math.ceil((currentCustomer.premium_until*1000-Date.now())/86400000):0;
async function loadProfile(){
  if(!currentCustomer){ tab('home'); return openAuthModal(); }
  // A aba aparece na hora com os dados da conta; pedidos e downloads entram quando chegam.
  renderProfile(); fillProfileForm();
  try{
    const r=await fetch('/api/me/profile',{headers:customerHeaders()});
    if(r.status===401){ logoutCustomer(); return openAuthModal(); }
    // 404 = servidor ainda na versão antiga, sem as rotas da conta.
    if(r.status===404) throw new Error('Não foi possível carregar seus pedidos agora. Se você é o dono do site, reinicie o servidor (start.bat).');
    const d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Erro ao carregar a conta.');
    profileData=d;
    currentCustomer={...currentCustomer,...d.customer}; saveCustomerToStorage(); renderAccountBoxes();
    renderProfile(); fillProfileForm();
  }catch(e){ $('#profileOrders').innerHTML=`<p class="error">${esc(e.message)}</p>`; }
}
function renderProfile(){
  if(!currentCustomer) return;
  const c=currentCustomer, d=profileData||{orders:[],downloads:[]}, created=new Date((c.created_at||Date.now()/1000)*1000);
  setAvatar($('#profileAvatar'),c.avatar_url,customerInitial());
  $('#profileName').textContent=c.nickname?`Olá, ${c.nickname}!`:(c.full_name||'Minha conta');
  $('#profileEmail').textContent=`${c.email} · cliente desde ${MONTHS[created.getMonth()]}/${created.getFullYear()}`;
  const where=[c.city,c.state].filter(Boolean).join(' - ');
  $('#profileExtra').innerHTML=[c.instagram?`<a href="https://instagram.com/${encodeURIComponent(c.instagram)}" target="_blank" rel="noopener">@${esc(c.instagram)}</a>`:'',where?`📍 ${esc(where)}`:'']
    .filter(Boolean).join(' · ');
  $('#profileExtra').hidden=!c.instagram&&!where;
  $('#profilePremiumChip').hidden=!hasPremium();
  $('#profileStats').innerHTML=[[profileData?d.orders.length:'–','pedidos'],[profileData?d.downloads.length:'–','artes baixadas'],[premiumDaysLeft(),'dias de premium']]
    .map(([n,l])=>`<div class="pstat"><b>${n}</b><span>${l}</span></div>`).join('');
  // Visão geral mostra tudo resumido; as outras sub-abas mostram uma parte inteira.
  const v=profileView, all=v!=='overview';
  $$('#profileTabs [data-pview]').forEach(b=>b.classList.toggle('active',b.dataset.pview===v));
  Object.entries({profileOrdersPanel:'orders',profileDownloadsPanel:'downloads',profilePremium:'premium',profileDataPanel:'data'})
    .forEach(([id,view])=>{$('#'+id).hidden=all&&v!==view});
  $('#profileLayout').classList.toggle('single',all);
  renderProfileOrders(all?d.orders:d.orders.slice(0,3));
  $('#profileOrdersMore').hidden=all||d.orders.length<=3;
  renderProfileDownloads(all?d.downloads:d.downloads.slice(0,8));
  $('#profileDownloadsMore').hidden=all||d.downloads.length<=8;
  renderProfilePremium();
}
function orderIcon(o){
  if(o.sale_type==='PREMIUM_SUB') return '<span class="o-star">★</span>';
  if(isSheetType(o.sale_type)) return '<svg viewBox="0 0 100 100"><rect x="18" y="8" width="64" height="84" rx="4" fill="#fff" stroke="#d6d6d6"/><rect x="24" y="14" width="22" height="18" rx="2" fill="#9b59b6"/><rect x="50" y="14" width="26" height="18" rx="2" fill="#c39bd3"/><rect x="24" y="36" width="34" height="22" rx="2" fill="#7d3f9a"/><rect x="62" y="36" width="14" height="22" rx="2" fill="#b9b9b9"/></svg>';
  const fill=SHIRT_COLOR_HEX[o.product?.color]||'#1b1b1b';
  return `<svg viewBox="0 0 100 100"><path d="M30 10 L40 6 Q50 14 60 6 L70 10 L90 24 L82 38 L74 33 L74 94 L26 94 L26 33 L18 38 L10 24 Z" fill="${fill}" stroke="#bdbdbd" stroke-width="1"/><rect x="38" y="34" width="24" height="26" rx="2" fill="#9b59b6"/></svg>`;
}
function orderSizes(o){return Object.entries(o.product?.sizes||{}).filter(([,q])=>q>0)}
function orderSummary(o){
  const date=fmtDate(o.created_at);
  if(o.sale_type==='PREMIUM_SUB') return `${date} · ${o.premium_days||30} dias de acesso a todas as artes premium`;
  if(isSheetType(o.sale_type)){
    const n=o.sources.length, qty=o.sources.reduce((a,s)=>a+(Number(s.qty)||0),0);
    return `${date}${o.sheet?` · chapa ${fmtCm(o.sheet.w)} × ${fmtCm(o.sheet.h)} cm`:''} · ${n} ${n===1?'arte':'artes'}, ${qty} ${qty===1?'peça':'peças'}`;
  }
  const p=o.product||{}, sizes=orderSizes(o), qty=sizes.reduce((a,[,q])=>a+q,0);
  const sides=Object.keys(o.art_sizes||{}).map(s=>SIDE_NAMES[s].toLowerCase());
  return `${date} · ${p.shirt_model||''} ${p.color||''} · ${qty} ${qty===1?'peça':'peças'} (${sizes.map(([s,q])=>`${s} ×${q}`).join(', ')})${sides.length?' · '+joinPt(sides):''}`;
}
// Etapas que o cliente vê: pago = em produção; "Pronto" é marcado no Admin.
// Etapas do Admin: Em análise / Em fila / Em impressão = "Em produção"; Finalizado = Pronto; Enviado.
const CUSTOMER_STAGE={EM_ANALISE:'em análise',EM_FILA:'na fila',EM_IMPRESSAO:'imprimindo'};
function orderSteps(o){
  const cur=o.stage==='ENVIADO'?5:(o.status==='PRONTO'||o.stage==='FINALIZADO')?4:o.payment_status==='PAID'?3:1;
  const sub=CUSTOMER_STAGE[o.stage];
  return `<div class="p-steps">${['Pedido feito','Pagamento aprovado',`Em produção${cur===3&&sub?` · ${sub}`:''}`,'Pronto','Enviado'].map((label,i)=>{
    const n=i+1, cls=n<cur||cur===5?'done':n===cur?'now':'';
    return `${i?`<span class="p-bar${n<=cur?' done':''}"></span>`:''}<span class="p-step ${cls}"><i>${cls==='done'?'✓':cls==='now'?'●':''}</i>${label}</span>`;
  }).join('')}</div>`;
}
function renderProfileOrders(list){
  $('#profileOrders').innerHTML=list.map(o=>{
    // Não pago em 24 h: o servidor cancela (Política de Reembolso) e o link de pagamento vence.
    const premium=o.sale_type==='PREMIUM_SUB', canceled=o.status==='CANCELADO', pending=o.payment_status!=='PAID'&&!canceled;
    const cancelTxt={cliente:'Cancelado por você',loja:'Cancelado pela loja',prazo:'Cancelado · não pago em 24 h'}[o.canceled_by]||'Cancelado';
    const chip=canceled?`<span class="pchip wait">${cancelTxt}${o.refunded?' · valor devolvido':''}</span>`:pending?'<span class="pchip wait">Aguardando pagamento</span>':premium?'<span class="pchip ok">✓ Liberado</span>':'';
    return `<article class="p-order">
      <div class="o-thumb">${orderIcon(o)}</div>
      <div><div class="o-title">Pedido ${esc(o.order_number)} · ${esc(ORDER_TYPES[o.sale_type]||o.sale_type)}</div><div class="o-meta">${esc(orderSummary(o))}${o.cart?` · item ${o.cart.item} de ${o.cart.of} da compra ${esc(o.cart.number)}`:''}</div></div>
      <div class="o-right"><div class="o-total">${money(o.total)}</div>${chip}
        ${pending&&CONFIG.online_payment?`<button type="button" class="btn-grad small" data-pay-order="${o.id}">${o.cart?`Pagar a compra (${o.cart.of} itens)`:'Pagar agora'}</button>
          <button type="button" class="plink" data-check-pay="${o.id}">Já paguei, verificar</button>`:''}
        ${premium?'':`<button type="button" class="plink" data-detail="${o.id}">Ver detalhes ▼</button>`}
        ${canceled?`<button type="button" class="plink danger" data-forget-order="${o.id}" data-num="${esc(o.order_number)}">Apagar do histórico</button>`:''}
        ${pending?`<button type="button" class="plink danger" data-cancel-order="${o.id}" data-num="${esc(o.order_number)}" data-cart-of="${o.cart?o.cart.of:''}">${o.cart?'Cancelar a compra':'Cancelar pedido'}</button>`:''}
        ${!pending&&!canceled&&!premium?`<a class="plink" href="https://wa.me/5547999303453?text=${encodeURIComponent(`Olá! Preciso de ajuda com o pedido #${o.order_number}.`)}" target="_blank" rel="noopener" title="Pedido pago: cancelamento e troca são com a loja">Precisa cancelar? Fale com a loja</a>`:''}</div>
      ${premium||canceled?'':orderSteps(o)}
      <div class="o-detail" id="detail_${o.id}" hidden></div>
    </article>`;
  }).join('')||(profileData?`<div class="p-empty"><span class="p-empty-shirt" aria-hidden="true"><img class="pe-light" src="/static/img/pedido-vazio-claro.png" alt="" width="60" height="60"><img class="pe-dark" src="/static/img/pedido-vazio-escuro.png" alt="" width="60" height="60"></span><b>Seu primeiro pedido aparece aqui</b>
      <span>Assim que você fizer um pedido de camisa ou DTF, ele aparece com as etapas e as fotos de posição.</span>
      <button type="button" class="btn-grad" data-go-editor>Personalizar agora</button></div>`
    :'<p class="muted-note">Carregando seus pedidos...</p>');
  $$('#profileOrders [data-detail]').forEach(b=>b.onclick=()=>toggleOrderDetail(b));
  $$('#profileOrders [data-pay-order]').forEach(b=>b.onclick=async()=>{b.disabled=true;try{await openCheckout(b.dataset.payOrder)}catch(e){stat('#profileNotice',e.message,false);b.disabled=false}});
  $$('#profileOrders [data-check-pay]').forEach(b=>b.onclick=()=>verifyPayment(b.dataset.checkPay,b));
  const nCanceled=((profileData&&profileData.orders)||list).filter(o=>o.status==='CANCELADO').length;
  $('#clearCanceledOrders').hidden=!nCanceled;
  $('#clearCanceledOrders').textContent=`Apagar cancelados (${nCanceled})`;
  $('#clearCanceledOrders').onclick=()=>forgetCustomerOrders('/api/me/orders/clear-canceled','POST',`Apagar do seu histórico os ${nCanceled} pedido(s) cancelado(s)?`);
  $$('#profileOrders [data-forget-order]').forEach(b=>b.onclick=()=>forgetCustomerOrders(`/api/me/orders/${b.dataset.forgetOrder}`,'DELETE',`Apagar o pedido cancelado ${b.dataset.num} do seu histórico?`));
  $$('#profileOrders [data-cancel-order]').forEach(b=>b.onclick=async()=>{
    if(!confirm(b.dataset.cartOf?`Cancelar a compra inteira (${b.dataset.cartOf} itens)? O pagamento é um só, então todos os itens ainda não pagos saem juntos. Nada é cobrado.`:`Cancelar o pedido ${b.dataset.num}? Ele ainda não foi pago, então nada é cobrado.`)) return;
    b.disabled=true;
    try{ const r=await fetch(`/api/me/orders/${b.dataset.cancelOrder}/cancel`,{method:'POST',headers:customerHeaders()}), d=await r.json().catch(()=>({}));
      if(r.status===401){ logoutCustomer(); return openAuthModal(); }
      if(!r.ok) throw new Error(d.detail||'Não foi possível cancelar.');
      stat('#profileNotice',`Pedido ${b.dataset.num} cancelado.`,true); await loadProfile(); }
    catch(e){ stat('#profileNotice',e.message,false); b.disabled=false; }
  });
  $$('#profileOrders [data-go-editor]').forEach(b=>b.onclick=()=>tab('editor'));
}
async function forgetCustomerOrders(url,method,question){
  if(!confirm(question)) return;
  try{ const r=await fetch(url,{method,headers:customerHeaders()}), d=await r.json().catch(()=>({}));
    if(r.status===401){ logoutCustomer(); return openAuthModal(); }
    if(!r.ok) throw new Error(d.detail||'Não foi possível apagar.');
    stat('#profileNotice','Histórico atualizado.',true); await loadProfile(); }
  catch(e){ stat('#profileNotice',e.message,false); }
}
async function toggleOrderDetail(btn){
  const o=profileData.orders.find(x=>x.id===btn.dataset.detail), box=$('#detail_'+o.id);
  box.hidden=!box.hidden;
  btn.textContent=box.hidden?'Ver detalhes ▼':'Ocultar detalhes ▲';
  if(box.hidden||box.dataset.ready) return;
  box.dataset.ready='1';
  const items=[];
  if(isSheetType(o.sale_type)) o.sources.forEach(s=>items.push(`${esc(s.name||'Sem título')} · ${fmtCm(s.width_cm)} × ${fmtCm(s.height_cm)} cm · ${esc(s.qty)} ${Number(s.qty)===1?'peça':'peças'}`));
  else{
    Object.entries(o.art_sizes).forEach(([s,a])=>{if(!o.placements.includes(s))items.push(`${SIDE_NAMES[s]}: ${fmtCm(a.w)} × ${fmtCm(a.h)} cm`)});
    const sizes=orderSizes(o);
    if(sizes.length) items.push('Tamanhos: '+sizes.map(([s,q])=>`${esc(s)} ×${q}`).join(', '));
  }
  o.premium_arts.forEach(n=>items.push(`Arte premium "${esc(n)}"`));
  box.innerHTML=o.placements.map(s=>`<figure class="o-pos" data-pos="${s}"><div class="o-pos-img">Carregando...</div>
      <figcaption>${SIDE_NAMES[s]}${o.art_sizes[s]?` · ${fmtCm(o.art_sizes[s].w)} × ${fmtCm(o.art_sizes[s].h)} cm`:''}</figcaption></figure>`).join('')
    +(items.length?`<ul>${items.map(i=>`<li>${i}</li>`).join('')}</ul>`:'');
  // Fotos de posição geradas no pedido (só o dono do pedido consegue abrir).
  for(const s of o.placements){
    const holder=box.querySelector(`[data-pos="${s}"] .o-pos-img`);
    try{ holder.innerHTML=`<img src="${URL.createObjectURL(await fetchDigitalBlob(`/api/me/orders/${o.id}/placement/${s}`))}" alt="Posição: ${SIDE_NAMES[s]}">`; }
    catch{ holder.textContent='Foto indisponível'; }
  }
}
function renderProfileDownloads(list){
  $('#profileDownloads').innerHTML=list.map(dl=>{
    const ok=!!dl.available;
    return `<div class="p-dl"><div class="p-dl-img">${ok?`<img src="${thumbSrc(dl)}" alt="" loading="lazy">`:''}</div>
      <div class="p-dl-body"><b>${esc(dl.art_name)}</b><small>${ok?esc(dl.category||''):'Não está mais no site'}</small>
      <button type="button" data-redl="${dl.art_id}"${ok?'':' disabled'}>Baixar de novo</button></div></div>`;
  }).join('')||(profileData?`<div class="p-empty"><span class="p-empty-shirt flat" aria-hidden="true"><img class="pe-light" src="/static/img/downloads-vazio-claro.png" alt="" width="60" height="60"><img class="pe-dark" src="/static/img/downloads-vazio-escuro.png" alt="" width="60" height="60"></span><b>Suas artes baixadas ficam aqui</b>
      <span>Baixe artes grátis na aba Artes digitais e pegue de novo quando quiser.</span>
      <button type="button" class="btn-grad" data-go-digital>Ver artes grátis</button></div>`
    :'<p class="muted-note">Carregando seus downloads...</p>');
  $$('#profileDownloads [data-redl]').forEach(b=>b.onclick=()=>downloadLibraryArt(b.dataset.redl,b,list.find(x=>x.art_id===b.dataset.redl)?.art_name));
  $$('#profileDownloads [data-go-digital]').forEach(b=>b.onclick=()=>tab('digital'));
}
function renderProfilePremium(){
  const box=$('#profilePremium'), price=money(CONFIG.premium_price), days=Number(CONFIG.premium_days)||30;
  const n=profilePremiumNotice, notice=n?`<p class="${n.ok?'success':'error'}">${esc(n.msg)}</p>`:'';
  if(hasPremium()){
    const left=premiumDaysLeft(), total=Math.max(days,left);
    box.innerHTML=`<span class="pchip premium">★ PREMIUM ATIVO</span>
      <h2>Até ${fmtDate(currentCustomer.premium_until)}</h2><p>Todas as artes premium liberadas e ${CONFIG.premium_dtf_discount||10}% de desconto no metro do DTF.</p>
      <div class="p-meter"><span style="width:${Math.round(left/total*100)}%"></span></div>
      <div class="p-meter-legend"><span>${left} ${left===1?'dia restante':'dias restantes'}</span><span>de ${total}</span></div>
      <button type="button" id="profileRenew" class="btn-grad full">Renovar +${days} dias · ${price}</button>
      <p class="small">Renovando antes de vencer, os dias novos somam aos que faltam.</p>${notice}`;
  }else{
    box.innerHTML=`<span class="pchip premium">★ PREMIUM</span>
      <h2>Libere todas as artes</h2><p>Por ${price} por mês você libera todas as artes premium e ganha ${CONFIG.premium_dtf_discount||10}% de desconto no metro do DTF.</p>
      <button type="button" id="profileRenew" class="btn-grad full">Assinar premium · ${price}</button>
      <button type="button" class="btn-line full on-dark" data-go-digital>Ver artes premium</button>${notice}`;
  }
  $('#profileRenew').onclick=async()=>{
    $('#profileRenew').disabled=true; // evita pedido duplicado no clique duplo
    profilePremiumNotice=await requestPremium();
    renderProfilePremium();
    if(profilePremiumNotice.ok) loadProfile(); // o pedido novo aparece na lista
  };
  $$('#profilePremium [data-go-digital]').forEach(b=>b.onclick=()=>tab('digital'));
}
function fillProfileForm(){
  const c=currentCustomer;
  $('#pfName').value=c.full_name||''; $('#pfEmail').value=c.email||'';
  $('#pfPhone').value=c.phone?formatPhoneBR(c.phone):''; $('#pfCep').value=formatCep(c.cep);
  $('#pfNumber').value=c.address_number||''; $('#pfDocument').value=c.document?formatCpfCnpj(c.document):'';
  $('#pfNick').value=c.nickname||''; $('#pfInstagram').value=c.instagram||'';
  $('#pfStreet').value=c.street||''; $('#pfComplement').value=c.complement||''; $('#pfDistrict').value=c.district||'';
  $('#pfCity').value=c.city||''; $('#pfState').value=c.state||'';
  $('#pfCartEmails').checked=c.cart_emails!==false;
  setAvatar($('#pfPhotoPreview'),c.avatar_url,customerInitial());
  $('#pfPhotoRemove').hidden=!c.avatar_url;
  $('#pfPhotoPick').textContent=c.avatar_url?'Trocar foto':'Colocar foto';
  $('#pfCurrentWrap').hidden=!c.has_password;
  $('#pfDeletePassWrap').hidden=!c.has_password; // conta só do Google: confirma digitando EXCLUIR
  $('#pfPasswordToggle').textContent=c.has_password?'Trocar senha':'Criar senha';
}
async function saveProfile(){
  const v=id=>$(id).value.trim();
  const payload={full_name:v('#pfName'),phone:v('#pfPhone'),cep:v('#pfCep'),address_number:v('#pfNumber'),document:v('#pfDocument'),
    nickname:v('#pfNick'),instagram:v('#pfInstagram').replace(/^@+/,''),street:v('#pfStreet'),complement:v('#pfComplement'),
    district:v('#pfDistrict'),city:v('#pfCity'),state:v('#pfState').toUpperCase(),cart_emails:$('#pfCartEmails').checked};
  const bad=profileFieldProblem(payload);
  if(bad) return stat('#pfStatus',bad,false);
  const btn=$('#pfSave'); btn.disabled=true;
  try{
    const r=await fetch('/api/me',{method:'PATCH',headers:{...customerHeaders(),'Content-Type':'application/json'},body:JSON.stringify(payload)}), d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Erro ao salvar.');
    currentCustomer={...currentCustomer,...d}; saveCustomerToStorage(); renderAccountBoxes(); renderProfile(); fillProfileForm();
    stat('#pfStatus','Dados salvos!',true);
  }catch(e){ stat('#pfStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
/* Confere antes de mandar: o preenchimento automático do navegador às vezes
   coloca e-mail no nome, telefone no CPF etc. O servidor confere de novo. */
function profileFieldProblem(p){
  const digits=s=>String(s||'').replace(/\D/g,'');
  if(!p.full_name) return 'Informe o nome completo.';
  if(/@/.test(p.full_name)||!/\p{L}/u.test(p.full_name)) return 'Nome inválido: confira o campo Nome completo.';
  if(p.nickname&&(/@/.test(p.nickname)||/^\d+$/.test(p.nickname))) return 'Confira o campo "Como prefere ser chamado".';
  const ph=digits(p.phone); if(ph&&(ph.length<10||ph.length>13)) return 'WhatsApp inválido: use DDD + número.';
  if(p.cep&&digits(p.cep).length!==8) return 'CEP inválido, use 00000-000.';
  if(p.address_number&&!/^[0-9A-Za-z\- /]{1,20}$/.test(p.address_number)) return 'Número do endereço inválido (ex.: 123, 45A ou S/N).';
  if(p.instagram&&!/^[A-Za-z0-9._]{1,30}$/.test(p.instagram.replace(/^.*instagram\.com\//i,'').replace(/\/$/,''))) return 'Instagram inválido: só o @ (letras, números, ponto e _).';
  if(p.state&&!/^[A-Z]{2}$/.test(p.state)) return 'UF inválida (ex.: SC).';
  const doc=digits(p.document); if(doc&&!validCpfCnpj(doc)) return 'CPF/CNPJ inválido: confira os números.';
  return '';
}
function validCpfCnpj(d){
  if(new Set(d).size<2) return false;
  if(d.length===11){
    for(const n of [9,10]){ let s=0; for(let i=0;i<n;i++) s+=+d[i]*(n+1-i); if((s*10%11)%10!==+d[n]) return false; }
    return true;
  }
  if(d.length===14){
    for(const [n,w] of [[12,[5,4,3,2,9,8,7,6,5,4,3,2]],[13,[6,5,4,3,2,9,8,7,6,5,4,3,2]]]){
      let s=0; for(let i=0;i<n;i++) s+=+d[i]*w[i]; const r=s%11<2?0:11-s%11; if(r!==+d[n]) return false;
    }
    return true;
  }
  return false;
}
// CEP completo: busca rua, bairro, cidade e UF (o cliente só confere).
let cepAsked='';
async function lookupCep(){
  const cep=$('#pfCep').value.replace(/\D/g,'');
  if(cep.length!==8||cep===cepAsked) return;
  cepAsked=cep; stat('#pfCepStatus','Buscando endereço...',true);
  try{
    const r=await fetch(`/api/cep/${cep}`,{headers:customerHeaders()}), d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'CEP não encontrado.');
    for(const [k,id] of [['street','#pfStreet'],['district','#pfDistrict'],['city','#pfCity'],['state','#pfState']]) if(d[k]) $(id).value=d[k];
    stat('#pfCepStatus','Endereço encontrado. Confira e coloque o número.',true);
    $('#pfNumber').focus();
  }catch(e){ stat('#pfCepStatus',e.message,false); }
}
// Foto: corta quadrada e reduz no navegador (envio leve), o servidor confere.
async function uploadProfilePhoto(file){
  if(!file) return;
  if(!/^image\/(png|jpeg|webp)$/.test(file.type)) return stat('#pfPhotoStatus','Use uma foto JPG, PNG ou WEBP.',false);
  stat('#pfPhotoStatus','Enviando foto...',true);
  try{
    const bmp=await createImageBitmap(file), side=Math.min(bmp.width,bmp.height), out=Math.min(512,side);
    const cv=document.createElement('canvas'); cv.width=cv.height=out;
    const cx=cv.getContext('2d'); cx.imageSmoothingQuality='high';
    cx.drawImage(bmp,(bmp.width-side)/2,(bmp.height-side)/2,side,side,0,0,out,out); bmp.close&&bmp.close();
    const blob=await new Promise(r=>cv.toBlob(r,'image/jpeg',0.9));
    const fd=new FormData(); fd.append('photo',blob,'foto.jpg');
    const r=await fetch('/api/me/avatar',{method:'POST',headers:customerHeaders(),body:fd}), d=await r.json().catch(()=>({}));
    if(r.status===401){ logoutCustomer(); return openAuthModal(); }
    if(!r.ok) throw new Error(d.detail||'Não foi possível enviar a foto.');
    currentCustomer={...currentCustomer,...d}; saveCustomerToStorage(); renderAccountBoxes(); renderProfile(); fillProfileForm();
    stat('#pfPhotoStatus','Foto atualizada!',true);
  }catch(e){ stat('#pfPhotoStatus',e.message||'Não foi possível ler essa imagem.',false); }
  finally{ $('#pfPhotoInput').value=''; }
}
async function removeProfilePhoto(){
  if(!confirm('Remover a foto do perfil?')) return;
  try{
    const r=await fetch('/api/me/avatar',{method:'DELETE',headers:customerHeaders()}), d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Não foi possível remover.');
    currentCustomer={...currentCustomer,...d}; saveCustomerToStorage(); renderAccountBoxes(); renderProfile(); fillProfileForm();
    stat('#pfPhotoStatus','Foto removida.',true);
  }catch(e){ stat('#pfPhotoStatus',e.message,false); }
}
async function savePassword(){
  const current=$('#pfCurrent').value, next=$('#pfNew').value;
  if(next.length<8) return stat('#pfPassStatus','A nova senha precisa ter pelo menos 8 caracteres.',false);
  if(next!==$('#pfConfirm').value) return stat('#pfPassStatus','As senhas não conferem.',false);
  const btn=$('#pfPasswordSave'); btn.disabled=true;
  try{
    const r=await fetch('/api/me/password',{method:'POST',headers:{...customerHeaders(),'Content-Type':'application/json'},body:JSON.stringify({current_password:current,new_password:next})}), d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Erro ao salvar a senha.');
    currentCustomer.has_password=true; saveCustomerToStorage(); fillProfileForm();
    ['#pfCurrent','#pfNew','#pfConfirm'].forEach(s=>$(s).value='');
    $('#pfPasswordForm').hidden=true;
    stat('#pfStatus','Senha salva! Os outros aparelhos saíram da conta.',true);
  }catch(e){ stat('#pfPassStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
/* ---------- LGPD: cópia dos dados e exclusão da conta ---------- */
async function exportMyData(){
  const btn=$('#pfExport'); btn.disabled=true;
  try{
    const r=await fetch('/api/me/export',{headers:customerHeaders()});
    if(r.status===401){ logoutCustomer(); return openAuthModal(); }
    if(!r.ok) throw new Error('Não foi possível gerar o arquivo agora.');
    const a=document.createElement('a'); a.href=URL.createObjectURL(await r.blob()); a.download='meus-dados-ripfire.json'; a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    stat('#pfStatus','Arquivo com seus dados baixado.',true);
  }catch(e){ stat('#pfStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
async function deleteMyAccount(){
  const confirmText=$('#pfDeleteConfirm').value.trim();
  if(confirmText.toUpperCase()!=='EXCLUIR') return stat('#pfDeleteStatus','Digite EXCLUIR para confirmar.',false);
  const btn=$('#pfDeleteSave'); btn.disabled=true;
  try{
    const r=await fetch('/api/me',{method:'DELETE',headers:{...customerHeaders(),'Content-Type':'application/json'},body:JSON.stringify({confirm:confirmText,password:$('#pfDeletePass').value})});
    const d=await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(d.detail||'Não foi possível excluir agora.');
    // O token já não existe no servidor: só limpa o navegador.
    currentCustomer=null; profileData=null; saveCustomerToStorage(); renderAccountBoxes(); tab('home');
    alert('Sua conta foi excluída.');
  }catch(e){ stat('#pfDeleteStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
/* ---------- Admin: backup dos dados ---------- */
const fmtSize=b=>b>1048576?(b/1048576).toFixed(1).replace('.',',')+' MB':Math.max(1,Math.round(b/1024))+' KB';
async function loadBackups(){
  if(!adminKey) return;
  const r=await fetch('/api/admin/backups',{headers:adminHeaders()});
  if(r.status===401){ clearAdmin(); return; }
  const d=await r.json().catch(()=>({}));
  if(!r.ok){ $('#backupList').innerHTML=`<p>${esc(d.detail||'Erro ao carregar.')}</p>`; return; }
  const last=d.backups[0];
  $('#backupInfo').textContent=`Automático a cada ${d.every_hours} h, guarda ${d.keep_days} dias. `
    +(last?`Último: ${new Date(last.created_at*1000).toLocaleString('pt-BR')}.`:'Nenhum backup ainda.')+` Pasta: ${d.folder}`;
  $('#backupList').innerHTML=d.backups.map(b=>`<div class="gang-item"><div class="gi-info"><b>${esc(b.name.replace(/^studio_|\.db$/g,''))}</b><small>${fmtSize(b.size)}</small></div>
      <button type="button" data-backup="${esc(b.name)}" aria-label="Baixar o backup ${esc(b.name)}">Baixar</button></div>`).join('')
    ||'<p class="small-note">O primeiro backup é feito quando o servidor liga.</p>';
  $$('[data-backup]').forEach(b=>b.onclick=async()=>{
    b.disabled=true;
    try{
      const r=await fetch(`/api/admin/backups/${encodeURIComponent(b.dataset.backup)}`,{headers:adminHeaders()});
      if(r.status===401){ clearAdmin(); return; }
      if(!r.ok) throw new Error('Não foi possível baixar.');
      const a=document.createElement('a'); a.href=URL.createObjectURL(await r.blob()); a.download=b.dataset.backup; a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    }catch(e){ stat('#backupStatus',e.message,false); }
    finally{ b.disabled=false; }
  });
}
async function backupNow(){
  const btn=$('#backupNow'); btn.disabled=true;
  try{
    const r=await fetch('/api/admin/backups',{method:'POST',headers:adminHeaders()}), d=await r.json().catch(()=>({}));
    if(r.status===401){ clearAdmin(); return; }
    if(!r.ok) throw new Error(d.detail||'Erro ao fazer o backup.');
    stat('#backupStatus','Backup feito: '+d.name,true);
    loadBackups();
  }catch(e){ stat('#backupStatus',e.message,false); }
  finally{ btn.disabled=false; }
}
/* ============ Admin: painel, pedidos, clientes, custos, artes, mockups ============ */
const ADM={pane:'dash',days:7,group:'day',orders:[],customers:[],dash:null,filter:'ALL',libSel:null};
const STAGES=[['PAGO','Pago'],['EM_ANALISE','Em análise'],['EM_FILA','Em fila'],['EM_IMPRESSAO','Em impressão'],['FINALIZADO','Finalizado'],['ENVIADO','Enviado']];
const STAGE_LABEL=Object.fromEntries(STAGES);
const ORDER_FILTERS=[['ALL','Todos'],['AGUARDANDO','Aguardando pagamento'],...STAGES,['PREMIUM','Premium'],['CANCELADO','Cancelados']];
const FILTER_LABEL=Object.fromEntries(ORDER_FILTERS);
// Em que ponto o pedido está, numa chave só (filtro, cor e contagem).
function orderStageKey(o){
  if(o.status==='CANCELADO') return 'CANCELADO';
  if(o.payment_status!=='PAID') return 'AGUARDANDO';
  if(o.sale_type==='PREMIUM_SUB') return 'PREMIUM';
  return o.stage||(o.status==='PRONTO'?'FINALIZADO':'PAGO');
}
async function admFetch(url,opts={}){
  const r=await fetch(url,{...opts,headers:adminHeaders(opts.headers)}), d=await r.json().catch(()=>({}));
  if(r.status===401){ clearAdmin(); openAdminLogin('Sua sessão da equipe terminou. Entre de novo.'); throw new Error('Entre de novo.'); }
  if(!r.ok) throw new Error(d.detail||'Erro ao falar com o servidor.');
  return d;
}
const pct=(a,b)=>b?(a/b*100).toFixed(1).replace('.',',')+'%':'–';
const localDay=t=>{const d=new Date(t);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};
const waLink=phone=>{const d=String(phone||'').replace(/\D/g,'');return d?`https://wa.me/${d.length<=11?'55'+d:d}`:''};

function admShow(pane){
  ADM.pane=pane;
  $$('[data-adm]').forEach(b=>{const on=b.dataset.adm===pane; b.classList.toggle('on',on); b.setAttribute('aria-selected',String(on));});
  $$('.adm-pane').forEach(p=>p.hidden=p.dataset.pane!==pane);
  ({dash:loadDashboard,orders:loadOrders,customers:loadCustomers,costs:loadCosts,arts:renderLibraryAdmin,
    mockups:renderMockupsList,more:()=>{loadLgpdRequests();loadBackups()},security:loadSecurity}[pane]||(()=>{}))();
}
// Quem não é admin só vê Pedidos (sem valores; a prensa só os com camiseta).
const STAFF_PANES={impressao:['orders'],prensa:['orders'],sync:['orders']};
async function enterAdmin(){
  if(!adminKey){ openAdminLogin(); return; }
  let me=null;
  try{ me=await admFetch('/api/admin/me'); }catch(e){ return; }
  ADM.mustSetup2fa=!!(me.two_factor_required&&!me.two_factor);
  if(me.role&&me.role!==adminRole){ adminRole=me.role; saveAdminSession(); }
  ADM.money=me.sees_money!==false;
  const allowed=ADM.mustSetup2fa?['security']:STAFF_PANES[adminRole];
  if(ADM.mustSetup2fa) ADM.pane='security';
  $('#admWho').textContent=`Logado como ${adminUser} · ${me.role_name||'Admin'}`;
  $$('[data-adm]').forEach(b=>b.hidden=!!allowed&&!allowed.includes(b.dataset.adm));
  if(allowed&&!allowed.includes(ADM.pane)) ADM.pane='orders';
  admShow(ADM.pane);
  if(adminRole==='admin') setTimeout(fixAllMissingThumbs,3000);
}
/* Artes da biblioteca sem miniatura (grandes demais pro servidor): o navegador
   do Admin faz as que faltam, em segundo plano, toda vez que ele abre o painel.
   Antes só acontecia navegando pela pasta da arte, e 10 artes ficaram sem prévia. */
let thumbSweepDone=false;
async function fixAllMissingThumbs(){
  if(thumbSweepDone||fixingThumbs||!staffArts()) return;
  thumbSweepDone=true;
  let missing=[];
  try{ missing=(await libAdminFetch('/api/admin/library/missing-thumbs')).missing||[]; }catch{ thumbSweepDone=false; return; }
  if(!missing.length) return;
  console.info(`[miniaturas] gerando ${missing.length} prévia(s) da biblioteca`);
  fixingThumbs=true;
  try{
    for(const a of missing){
      try{
        const f=await fetch(`/api/library/arts/${a.id}/file`,{headers:adminHeaders()});
        if(!f.ok) continue;
        await sendArtThumb(a.id,await f.blob());
      }catch(e){ console.warn('miniatura',a.id,e); }
    }
  }finally{ fixingThumbs=false; }
}
function bindAdmin(){
  $$('[data-adm]').forEach(b=>b.onclick=()=>admShow(b.dataset.adm));
  $('#refreshOrders').onclick=()=>admShow(ADM.pane);
  $('#adminLogout').onclick=logoutAdmin;
  $('#staffForm').onsubmit=addStaff;
  $$('#admin [data-days]').forEach(b=>b.onclick=()=>{ADM.days=Number(b.dataset.days);$$('#admin [data-days]').forEach(x=>x.classList.toggle('on',x===b));loadDashboard()});
  $$('#admin [data-group]').forEach(b=>b.onclick=()=>{ADM.group=b.dataset.group;$$('#admin [data-group]').forEach(x=>x.classList.toggle('on',x===b));if(ADM.dash)renderDashboard()});
  $('#ordersSearch').oninput=renderOrders;
  bindWaMessage();
  $('#customersSearch').oninput=renderCustomers;
  $('#costsForm').onsubmit=saveCosts;
  $('#mockupToggle').onclick=()=>{const w=$('#mockupFormWrap'), open=w.hidden; w.hidden=!open; $('#mockupToggle').setAttribute('aria-expanded',String(open));
    $('#mockupToggle').textContent=open?'Fechar':'+ Adicionar ou trocar foto'; if(open) w.scrollIntoView({block:'nearest'});};
  const drop=$('#libUploadForm');
  ['dragenter','dragover'].forEach(e=>drop.addEventListener(e,ev=>{ev.preventDefault();drop.classList.add('drag')}));
  ['dragleave','dragend','drop'].forEach(e=>drop.addEventListener(e,()=>drop.classList.remove('drag')));
  drop.addEventListener('drop',ev=>{ev.preventDefault();uploadLibraryFiles([...ev.dataTransfer.files])});
  $('#libFiles').onchange=e=>{uploadLibraryFiles([...e.target.files]);e.target.value=''};
}

/* ---------- Painel ---------- */
async function loadDashboard(){
  if(!adminKey) return;
  $('#dashCards').innerHTML='<p class="adm-note">Carregando...</p>';
  try{
    const [dash,orders]=await Promise.all([admFetch(`/api/admin/dashboard?days=${ADM.days}`),admFetch('/api/orders')]);
    ADM.dash=dash; ADM.orders=orders;
  }catch(e){ $('#dashCards').innerHTML=`<p class="error">${esc(e.message)}</p>`; return; }
  renderDashboard();
}
function periodKey(day,group){
  if(group==='day') return day;
  if(group==='month') return day.slice(0,7);
  const d=new Date(day+'T12:00:00'); d.setDate(d.getDate()-((d.getDay()+6)%7)); return localDay(d.getTime()); // segunda-feira
}
function periodLabel(k,group){
  if(group==='month'){const [y,m]=k.split('-');return `${MONTHS[+m-1]}/${y.slice(2)}`;}
  const [,m,d]=k.split('-'); return `${group==='week'?'sem ':''}${d}/${m}`;
}
function renderDashboard(){
  const D=ADM.dash, g=ADM.group, rows={};
  const R=k=>rows[k]||(rows[k]={visits:0,signups:0,deleted:0,premium:0,orders:0,paid:0,done:0,revenue:0,cost:0});
  for(let t=Date.now()-(D.days-1)*864e5;t<=Date.now()+1;t+=864e5) R(periodKey(localDay(t),g));
  // "visit" = abriu o site (1 por aba). Antes dele existir, conta a página inicial.
  const hasVisit=D.hits.some(h=>h.page==='visit');
  D.hits.forEach(h=>{ if(h.page===(hasVisit?'visit':'home')) R(periodKey(h.day,g)).visits+=h.hits; });
  D.signups.forEach(s=>{ R(periodKey(s.day,g)).signups+=s.n; });
  (D.deletions||[]).forEach(s=>{ R(periodKey(s.day,g)).deleted+=s.n; });
  D.orders.forEach(o=>{
    const x=R(periodKey(o.day,g)), paid=o.payment_status==='PAID';
    if(o.sale_type==='PREMIUM_SUB'){ if(paid) x.premium++; }
    else { x.orders++; if(paid) x.paid++; if(['FINALIZADO','ENVIADO'].includes(o.stage)) x.done++; }
    if(paid){ x.revenue+=Number(o.total)||0; x.cost+=Number(o.cost)||0; }
  });
  const keys=Object.keys(rows).sort(), sum=k=>keys.reduce((a,x)=>a+rows[x][k],0);
  const visits=sum('visits'), revenue=sum('revenue'), cost=sum('cost'), profit=revenue-cost, paid=sum('paid');
  const T=D.totals||{};
  $('#dashCostsHint').hidden=!!D.costs_set;
  const card=(label,value,sub='',cls='')=>`<div class="adm-kpi ${cls}"><span>${label}</span><b>${value}</b>${sub?`<small>${sub}</small>`:''}</div>`;
  // Meta do mês: o que entrou desde o dia 1 contra a meta que o Admin define (independe do período escolhido).
  const G=D.goal||{month:0,revenue:0}, goalPct=G.month?Math.round(G.revenue/G.month*100):0;
  const goalCard=`<div class="adm-kpi goal"><span>Meta do mês</span>
      <b>${G.month?`${goalPct}%`:'–'}</b>
      ${G.month?`<div class="adm-goal-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(goalPct,100)}"><i style="width:${Math.min(goalPct,100)}%"></i></div>`:''}
      <small>${G.month?`${money(G.revenue)} de ${money(G.month)}`:`${money(G.revenue)} no mês, sem meta`}</small>
      <button type="button" class="plink" data-set-goal>${G.month?'Mudar meta':'Definir meta'}</button></div>`;
  const carts=D.carts||[], cartItems=carts.reduce((a,c)=>a+c.items,0), cartTotal=carts.reduce((a,c)=>a+Number(c.total||0),0);
  const waiting=D.orders.filter(o=>o.sale_type!=='PREMIUM_SUB'&&o.payment_status!=='PAID'&&o.status!=='CANCELADO').length;
  const row=(title,cards)=>`<h3 class="adm-cards-title">${title}</h3><div class="adm-cards adm-cards4">${cards.join('')}</div>`;
  $('#dashCards').innerHTML=
    row('Público',[
      card('Visitas',visits.toLocaleString('pt-BR'),'pessoas que abriram o site'),
      card('Contas criadas',sum('signups'),`${T.customers||0} no total`),
      card('Contas Premium',T.premium_active||0,`${sum('premium')} ${sum('premium')===1?'nova':'novas'} no período`),
      card('Contas excluídas',sum('deleted'),'pelo cliente ou pela loja'),
    ])+
    row('Financeiro',[
      goalCard,
      card('Receita',money(revenue),`ticket médio ${paid?money(revenue/(paid+sum('premium'))):'–'}`,'money'),
      card('Custo',money(cost),D.costs_set?'pela aba Custos':'preencha a aba Custos','cost'),
      card('Lucro',money(profit),`margem ${pct(profit,revenue)}`,profit>=0?'profit':'loss'),
    ])+
    row('Pedidos',[
      card('Pedidos iniciados',sum('orders'),`${paid} pagos · ${waiting} aguardando · conversão ${pct(paid,visits)}`),
      `<button type="button" class="adm-kpi adm-kpi-btn" data-goto-carts${carts.length?'':' disabled'}><span>No carrinho</span><b>${carts.length}</b>
        <small>${carts.length?`${carts.length===1?'cliente':'clientes'} · ${cartItems} ${cartItems===1?'item':'itens'} · ${money(cartTotal)}${carts.length?' · ver quem':''}`:'nenhum carrinho aberto'}</small></button>`,
      card('Em processo',T.in_production||0,'pagos e ainda não finalizados'),
      card('Finalizados',sum('done'),'finalizados ou enviados no período'),
    ]);
  $('#dashCards [data-set-goal]').onclick=setMonthlyGoal;
  const goCarts=$('#dashCards [data-goto-carts]'); if(goCarts) goCarts.onclick=()=>$('#dashCarts').scrollIntoView({behavior:'smooth',block:'start'});
  $('#dashCarts').hidden=!carts.length;
  const wa=p=>{const d=String(p||'').replace(/\D/g,'');return d?`https://wa.me/${d.length<=11?'55'+d:d}`:''};
  $('#dashCartsTable').innerHTML=carts.length?`<table class="adm-table"><thead><tr><th>Cliente</th><th>Itens</th>${ADM.money?'<th>Valor</th>':''}<th>No carrinho desde</th><th>Último item</th><th></th></tr></thead><tbody>
    ${carts.map(c=>`<tr><td><b>${esc(c.name||'')}</b><small>${esc(c.email||'')}</small></td><td>${c.items}</td>${ADM.money?`<td>${money(c.total)}</td>`:''}
      <td>${new Date(c.since*1000).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'})}</td>
      <td>${new Date(c.last*1000).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'})}</td>
      <td>${wa(c.whatsapp)?`<a class="adm-btn sm" href="${wa(c.whatsapp)}" target="_blank" rel="noopener">WhatsApp</a>`:''}</td></tr>`).join('')}
    </tbody></table>`:'';
  const labels=keys.map(k=>periodLabel(k,g));
  barChart($('#dashChartMoney'),labels,[
    {name:'Receita',color:'#9b59b6',values:keys.map(k=>rows[k].revenue)},
    {name:'Custo',color:'#e2873d',values:keys.map(k=>rows[k].cost)},
    {name:'Lucro',color:'#2e9e6b',values:keys.map(k=>rows[k].revenue-rows[k].cost)}],v=>money(v));
  barChart($('#dashChartPeople'),labels,[
    {name:'Visitas',color:'#6a6ad1',values:keys.map(k=>rows[k].visits)},
    {name:'Contas novas',color:'#c39bd3',values:keys.map(k=>rows[k].signups)}],v=>String(Math.round(v)));
  renderDashStages();
  const list=[...keys].reverse().filter(k=>Object.values(rows[k]).some(Boolean));
  $('#dashTable').innerHTML=list.length?`<table class="adm-table"><thead><tr><th>${{day:'Dia',week:'Semana',month:'Mês'}[g]}</th><th>Visitas</th><th>Contas</th><th>Excluídas</th><th>Premium</th><th>Pedidos</th><th>Pagos</th><th>Receita</th><th>Custo</th><th>Lucro</th></tr></thead><tbody>
    ${list.map(k=>{const x=rows[k];return `<tr><td><b>${periodLabel(k,g)}</b></td><td>${x.visits}</td><td>${x.signups}</td><td>${x.deleted}</td><td>${x.premium}</td><td>${x.orders}</td><td>${x.paid}</td><td>${money(x.revenue)}</td><td>${money(x.cost)}</td><td class="${x.revenue-x.cost<0?'neg':''}">${money(x.revenue-x.cost)}</td></tr>`}).join('')}
    </tbody></table>`:'<p class="adm-empty">Sem movimento no período.</p>';
}
async function setMonthlyGoal(){
  const cur=ADM.dash?.goal?.month||0;
  const v=prompt('Meta de receita do mês (R$). Deixe 0 para tirar a meta.',cur?String(cur).replace('.',','):'');
  if(v===null) return;
  // Aceita 1500, 1.500 ou 1.500,00
  const num=/,/.test(v)?v.replace(/\./g,'').replace(',','.'):v.replace(/\.(?=\d{3}(\D|$))/g,'');
  try{ await admFetch('/api/admin/goal',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({month:num.trim()||'0'})});
    await loadDashboard(); }
  catch(e){ alert(e.message); }
}
function renderDashStages(){
  const count={}; ADM.orders.forEach(o=>{const k=orderStageKey(o); count[k]=(count[k]||0)+1;});
  $('#dashStages').innerHTML=[['AGUARDANDO','Aguardando pagamento'],...STAGES].map(([k,l])=>
    `<button type="button" class="adm-stage st-${k}" data-goto-stage="${k}"><b>${count[k]||0}</b><span>${l}</span></button>`).join('');
  $$('#dashStages [data-goto-stage]').forEach(b=>b.onclick=()=>{ADM.filter=b.dataset.gotoStage;admShow('orders')});
}
// Gráfico de barras simples em SVG (sem biblioteca).
function barChart(el,labels,series,fmt){
  const W=640,H=230,pl=58,pb=28,pt=10,pr=8, n=labels.length||1;
  const vals=series.flatMap(s=>s.values), max=Math.max(1,...vals), min=Math.min(0,...vals), span=max-min;
  const y=v=>pt+(H-pt-pb)*(1-(v-min)/span), gw=(W-pl-pr)/n, bw=Math.max(1.5,Math.min(18,(gw-4)/series.length));
  const ticks=[0,.25,.5,.75,1].map(f=>min+span*f);
  const step=Math.ceil(n/12);
  el.innerHTML=`<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map(s=>s.name).join(', '))}">
    ${ticks.map(v=>`<line x1="${pl}" x2="${W-pr}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${pl-6}" y="${y(v)+4}" class="ax" text-anchor="end">${esc(fmt(v))}</text>`).join('')}
    ${series.map((s,si)=>s.values.map((v,i)=>{const x=pl+gw*i+(gw-bw*series.length)/2+bw*si, y0=y(Math.max(0,v)), y1=y(Math.min(0,v));
      return `<rect x="${x}" y="${y0}" width="${bw}" height="${Math.max(0,y1-y0)}" rx="2" fill="${s.color}"><title>${esc(labels[i])} · ${esc(s.name)}: ${esc(fmt(v))}</title></rect>`}).join('')).join('')}
    ${labels.map((l,i)=>i%step?'':`<text x="${pl+gw*i+gw/2}" y="${H-8}" class="ax" text-anchor="middle">${esc(l)}</text>`).join('')}
  </svg><div class="adm-legend">${series.map(s=>`<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('')}</div>`;
}

/* ---------- Pedidos ---------- */
async function loadOrders(){
  if(!adminKey) return;
  try{ ADM.orders=await admFetch('/api/orders'); }
  catch(e){ $('#ordersTable').innerHTML=`<p class="error">${esc(e.message)}</p>`; return; }
  if(!ADM.waMsg) await loadWaMessage();
  renderOrders();
  if(ADM.pane==='dash'&&ADM.dash) renderDashStages();
}
function orderLine(o){
  const d=o.data||{}, p=d.product||{};
  if(isSheetType(o.sale_type)){const a=d.production_art||{}, dpi=Number(CONFIG.dpi)||300;
    return a.height_px?`chapa ${fmtCm(a.height_px/dpi*2.54)} cm · ${(d.sources||[]).length} arte(s)`:'chapa';}
  if(o.sale_type==='PREMIUM_SUB') return `${d.premium_days||30} dias`;
  const sizes=Object.entries(p.sizes||{}).filter(([,q])=>q>0).map(([s,q])=>`${s}×${q}`).join(' ');
  return `${p.shirt_model||''} ${p.color||''} · ${sizes}`;
}
// Apagar de vez pedido cancelado (com os arquivos). Teve pagamento? Avisa antes.
async function admForget(url,method,list){
  const hadPay=list.filter(o=>o.payment_status!=='PENDING').length;
  const q=`Apagar de vez ${list.length===1?`o pedido ${list[0].order_number}`:`${list.length} pedidos cancelados`} e os arquivos? Não tem volta.`
    +(hadPay?`\n\nAtenção: ${hadPay} deles teve pagamento (estornado ou recebido). O registro some daqui; o comprovante continua no Mercado Pago.`:'');
  if(!confirm(q)) return;
  try{ const d=await admFetch(url,{method}); loadOrders(); alert(`${d.removed} pedido(s) apagado(s).`); }
  catch(e){ alert(e.message); }
}
// Cancelar (Admin): pago pelo Mercado Pago pode devolver o dinheiro na hora.
function openCancelOrder(o){
  if(!o) return;
  const paid=o.payment_status==='PAID', viaMp=paid&&/^\d+$/.test(String(o.payment_ref||''));
  $('#cancelTitle').textContent=`Cancelar o pedido ${o.order_number}`;
  $('#cancelInfo').textContent=`${o.customer_name} · ${ORDER_TYPES[o.sale_type]||o.sale_type} · ${money(o.total)} · ${paid?'pago':'não pago'}`;
  $('#cancelReason').value='';
  $('#cancelRefundWrap').hidden=!viaMp; $('#cancelRefund').checked=viaMp;
  $('#cancelNoMp').hidden=!(paid&&!viaMp);
  $('#cancelPremium').hidden=!(paid&&o.sale_type==='PREMIUM_SUB');
  $('#cancelStatus').textContent=''; $('#cancelStatus').className='';
  $('#cancelClose').onclick=()=>$('#cancelModal').close();
  $('#cancelForm').onsubmit=async ev=>{
    ev.preventDefault();
    const refund=viaMp&&$('#cancelRefund').checked;
    if(refund&&!confirm(`Devolver ${money(o.total)} para ${o.customer_name} pelo Mercado Pago? Isso não tem volta.`)) return;
    const btn=$('#cancelForm .primary'); btn.disabled=true;
    try{ const d=await admFetch(`/api/admin/orders/${o.id}/cancel`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason:$('#cancelReason').value.trim(),refund})});
      $('#cancelModal').close(); loadOrders(); alert(d.refunded?'Pedido cancelado e valor devolvido pelo Mercado Pago.':'Pedido cancelado.'); }
    catch(e){ stat('#cancelStatus',e.message,false); }
    finally{ btn.disabled=false; }
  };
  $('#cancelModal').showModal();
}
/* ---------- Aviso de pedido pelo WhatsApp ---------- */
// O botão abre o WhatsApp da loja na conversa do cliente com o texto pronto.
async function loadWaMessage(){
  try{ const d=await admFetch('/api/admin/whatsapp-message'); ADM.waMsg=d.message; ADM.waDefault=d.default; }
  catch(e){ ADM.waMsg=ADM.waMsg||''; }
  const box=$('#waMsgText'); if(box&&!box.matches(':focus')) box.value=ADM.waMsg||'';
  $('#waMsgCard').hidden=adminRole!=='admin';
  renderWaPreview();
}
function waFill(tpl,o){
  const full=String(o.customer_name||'').trim(), first=full.split(/\s+/)[0]||'';
  const nice=first?first[0].toUpperCase()+first.slice(1).toLowerCase():'';
  return String(tpl||'').replace(/\{(nome_completo|nome|pedido|valor)\}/g,(m,k)=>
    k==='nome'?nice:k==='nome_completo'?full:k==='pedido'?String(o.order_number||''):money(o.total));
}
function renderWaPreview(){
  const el=$('#waMsgPreview'); if(!el) return;
  el.textContent=waFill($('#waMsgText').value,{customer_name:'Maria Souza',order_number:'261107-0001',total:89.9});
}
function bindWaMessage(){
  $('#waMsgText').oninput=renderWaPreview;
  $('#waMsgReset').onclick=()=>{ $('#waMsgText').value=ADM.waDefault||''; renderWaPreview(); };
  $('#waMsgSave').onclick=async()=>{
    const b=$('#waMsgSave'); b.disabled=true;
    try{ const d=await admFetch('/api/admin/whatsapp-message',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:$('#waMsgText').value})});
      ADM.waMsg=d.message; stat('#waMsgStatus','Mensagem salva.',true); }
    catch(e){ stat('#waMsgStatus',e.message,false); }
    finally{ b.disabled=false; }
  };
}
// Fotos da camisa com a arte no lugar que o cliente escolheu (pra prensa).
function placementSides(o){
  const d=o.data||{}; return [['FRONT','Frente','placement_front'],['BACK','Costas','placement_back']].filter(([,,k])=>d[k]&&d[k].file);
}
async function showPlacement(o){
  if(!o) return;
  const dlg=$('#placementModal'), body=$('#placementBody');
  $('#placementTitle').textContent=`Posição do DTF · pedido ${o.order_number}`;
  const p=(o.data||{}).product||{}, sizes=Object.entries(p.sizes||{}).filter(([,q])=>q>0).map(([s,q])=>`${s}×${q}`).join(' ');
  $('#placementInfo').textContent=[o.customer_name,`${p.shirt_model||''} ${p.color||''}`.trim(),sizes].filter(Boolean).join(' · ');
  body.innerHTML=placementSides(o).map(([side,label])=>`<figure><figcaption>${label}</figcaption><div class="pos-img" data-side="${side}">Carregando…</div></figure>`).join('');
  dlg.showModal();
  for(const [side] of placementSides(o)){
    const box=body.querySelector(`[data-side="${side}"]`);
    try{
      const r=await fetch(`/api/admin/orders/${o.id}/placement/${side}`,{headers:adminHeaders()});
      if(!r.ok) throw new Error('Foto não encontrada.');
      const url=URL.createObjectURL(await r.blob());
      box.innerHTML=`<a href="${url}" target="_blank" rel="noopener" title="Abrir em tamanho grande"><img src="${url}" alt="Posição: ${side==='FRONT'?'frente':'costas'}"></a>`;
    }catch(e){ box.textContent=e.message; }
  }
}
function waCell(o){
  if(o.payment_status!=='PAID'||o.sale_type==='PREMIUM_SUB') return '';
  const wa=waLink(o.customer_whatsapp);
  if(!wa) return `<span class="adm-wa-none" title="O cliente não cadastrou WhatsApp">sem WhatsApp</span>`;
  const href=`${wa}?text=${encodeURIComponent(waFill(ADM.waMsg,o))}`;
  if(o.wa_notified_at) return `<span class="adm-wa-done" title="Avisado por ${esc(o.wa_notified_by||'')} em ${new Date(o.wa_notified_at*1000).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'})}">✓ Avisado</span>
    <a class="adm-wa-again" href="${href}" target="_blank" rel="noopener" data-wa="${o.id}">reenviar</a>`;
  return `<a class="adm-btn sm adm-wa-btn" href="${href}" target="_blank" rel="noopener" data-wa="${o.id}">Avisar no WhatsApp</a>`;
}
function renderOrders(){
  const counts={ALL:ADM.orders.length}; ADM.orders.forEach(o=>{const k=orderStageKey(o);counts[k]=(counts[k]||0)+1;});
  $('#ordersFilters').innerHTML=ORDER_FILTERS.filter(([k])=>k==='ALL'||counts[k]).map(([k,l])=>
    `<button type="button" class="adm-chip st-${k}${ADM.filter===k?' on':''}" data-ofilter="${k}">${l} <b>${counts[k]||0}</b></button>`).join('');
  $$('#ordersFilters [data-ofilter]').forEach(b=>b.onclick=()=>{ADM.filter=b.dataset.ofilter;renderOrders()});
  const q=normTxt($('#ordersSearch').value.trim());
  const list=ADM.orders.filter(o=>(ADM.filter==='ALL'||orderStageKey(o)===ADM.filter)
    &&(!q||normTxt(`${o.order_number} ${o.data?.label||''} ${o.customer_name} ${o.customer_email||''}`).includes(q)));
  $('#ordersTable').innerHTML=list.length?`<table class="adm-table adm-orders"><thead><tr>
      <th>Pedido</th><th>Cliente</th><th>Produto</th>${ADM.money?'<th>Valor</th>':''}<th>Etapa</th><th>Ações</th></tr></thead><tbody>
    ${list.map(o=>{const k=orderStageKey(o), canceled=o.status==='CANCELADO', prod=o.payment_status==='PAID'&&o.sale_type!=='PREMIUM_SUB'&&!canceled, wa=waLink(o.customer_whatsapp);
      const profit=o.cost==null?null:Number(o.total)-Number(o.cost);
      return `<tr>
        <td>${adminRole==='admin'&&canceled?`<button type="button" class="o-trash" data-forget="${o.id}" title="Apagar este pedido cancelado" aria-label="Apagar o pedido cancelado ${esc(o.order_number)}">🗑</button>`:''}<b>${esc(o.order_number)}</b>${o.data?.label?` <span class="o-label">${esc(o.data.label)}</span>`:''}${adminRole==='admin'?` <button type="button" class="o-label-edit" data-olabel="${o.id}" title="${o.data?.label?'Trocar a etiqueta':'Pôr etiqueta (ex.: RIPFIRE)'}" aria-label="Etiqueta do pedido ${esc(o.order_number)}">${o.data?.label?'✎':'+ etiqueta'}</button>`:''}<small>${orderWhen(o)}${o.data?.cart?`<span class="o-when">item ${o.data.cart.item} de ${o.data.cart.of} da compra ${esc(o.data.cart.number)}</span>`:''}</small></td>
        <td>${esc(o.customer_name)}<small>${esc(o.customer_email||'')}${wa?` · <a href="${wa}" target="_blank" rel="noopener">WhatsApp</a>`:''}</small></td>
        <td>${esc(ORDER_TYPES[o.sale_type]||o.sale_type)}<small>${esc(orderLine(o))}</small></td>
        ${ADM.money?`<td><b>${money(o.total)}</b>${profit==null?'':`<small>custo ${money(o.cost)} · <span class="${profit<0?'neg':'pos'}">lucro ${money(profit)}</span></small>`}</td>`:''}
        <td>${prod?`<select class="adm-stage-sel st-${k}" data-stage="${o.id}" aria-label="Etapa do pedido ${esc(o.order_number)}">${STAGES.map(([sk,sl])=>`<option value="${sk}"${sk===k?' selected':''}>${sl}</option>`).join('')}</select>`
          :`<span class="adm-pill st-${k}">${FILTER_LABEL[k]}</span>`}${o.payment_ref==='TESTE'?'<span class="adm-pill st-TESTE">TESTE</span>':''}${o.payment_ref==='INTERNO'?'<span class="adm-pill st-INTERNO">INTERNO</span>':''}${o.status==='CANCELADO'&&o.cancel_by?`<small>${o.payment_status==='REFUNDED'?'estornado · ':''}por ${esc(o.cancel_by)}${o.cancel_reason&&o.cancel_by!=='cliente'?` · ${esc(o.cancel_reason)}`:''}</small>`:''}${o.status!=='CANCELADO'&&o.stage_by?`<small>por ${esc(o.stage_by)}${o.stage_at?` · ${new Date(o.stage_at*1000).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'})}`:''}</small>`:''}</td>
        <td class="adm-actions">${waCell(o)}${placementSides(o).length?`<button type="button" class="adm-btn sm adm-pos-btn" data-place="${o.id}" title="Onde o cliente posicionou o DTF na camisa">Ver posição</button>`:''}${adminRole==='admin'&&o.payment_status!=='PAID'&&o.status!=='CANCELADO'?`<button type="button" class="adm-btn sm" data-pay="${o.id}" data-num="${esc(o.order_number)}" title="Pagamento recebido fora do site">Marcar pago</button>`:''}
          ${adminRole==='admin'&&o.status!=='CANCELADO'?`<button type="button" class="adm-btn sm danger" data-cancel="${o.id}">Cancelar</button>`:''}
          ${o.sale_type==='PREMIUM_SUB'?'':o.files_purged_at?`<span class="adm-files-gone" title="As artes saíram do servidor 24 h depois do pedido. Estão na pasta PEDIDOS do Google Drive.">Artes no Drive</span>`:`<button type="button" class="adm-btn sm ghost" data-files="${o.id}" data-name="${esc(o.order_number)}" title="Artes e dados do pedido num .zip">Baixar ZIP</button>`}</td>
      </tr>`;}).join('')}</tbody></table>`
    :`<p class="adm-empty">${ADM.orders.length?'Nenhum pedido com esse filtro.':'Nenhum pedido ainda.'}</p>`;
  $$('#ordersTable [data-stage]').forEach(sel=>sel.onchange=async()=>{
    sel.disabled=true;
    try{ const d=await admFetch(`/api/admin/orders/${sel.dataset.stage}/stage`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({stage:sel.value})});
      const o=ADM.orders.find(x=>x.id===sel.dataset.stage); o.stage=sel.value; o.stage_by=d.stage_by; o.stage_at=Date.now()/1000; if(['FINALIZADO','ENVIADO'].includes(sel.value)) o.status='PRONTO';
      renderOrders(); }
    catch(e){ alert(e.message); sel.disabled=false; }
  });
  $$('#ordersTable [data-olabel]').forEach(b=>b.onclick=async()=>{
    const o=ADM.orders.find(x=>x.id===b.dataset.olabel); if(!o) return;
    const typed=prompt(`Etiqueta do pedido ${o.order_number} (ex.: RIPFIRE, IMPURE). Deixe vazio para tirar.${o.stage&&o.stage!=='PAGO'?'\n\nO PC da impressão já baixou este pedido: os arquivos que já estão lá continuam com o nome antigo.':''}`,o.data?.label||'');
    if(typed===null) return;
    try{ const d=await admFetch(`/api/admin/orders/${o.id}/label`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({label:typed})});
      rememberLabel(d.label);
      ADM.orders.filter(x=>x.id===o.id||(o.cart_id&&x.cart_id===o.cart_id)).forEach(x=>{ x.data={...(x.data||{})}; if(d.label) x.data.label=d.label; else delete x.data.label; });
      renderOrders(); }
    catch(e){ alert(e.message); }
  });
  $$('#ordersTable [data-place]').forEach(b=>b.onclick=()=>showPlacement(ADM.orders.find(x=>x.id===b.dataset.place)));
  $$('#ordersTable [data-wa]').forEach(a=>a.addEventListener('click',async()=>{
    // O link abre o WhatsApp; aqui só registra que a equipe avisou.
    try{ const d=await admFetch(`/api/admin/orders/${a.dataset.wa}/wa-notified`,{method:'POST'});
      const o=ADM.orders.find(x=>x.id===a.dataset.wa); if(o){ o.wa_notified_at=d.wa_notified_at; o.wa_notified_by=d.wa_notified_by; }
      setTimeout(renderOrders,300); }
    catch(e){ console.warn(e); }
  }));
  const canc=ADM.orders.filter(o=>o.status==='CANCELADO');
  $('#admClearCanceled').hidden=adminRole!=='admin'||!canc.length;
  $('#admClearCanceled').textContent=`Apagar todos os cancelados (${canc.length})`;
  $('#admClearCanceled').onclick=()=>admForget('/api/admin/orders/clear-canceled','POST',canc);
  $$('#ordersTable [data-forget]').forEach(b=>b.onclick=()=>admForget(`/api/admin/orders/${b.dataset.forget}`,'DELETE',ADM.orders.filter(x=>x.id===b.dataset.forget)));
  $$('#ordersTable [data-cancel]').forEach(b=>b.onclick=()=>openCancelOrder(ADM.orders.find(x=>x.id===b.dataset.cancel)));
  $$('#ordersTable [data-pay]').forEach(b=>b.onclick=async()=>{
    // Libera a produção: com pagamento real no site, um clique errado sai caro.
    if(!confirm(`Marcar o pedido ${b.dataset.num} como pago? Use só se o pagamento foi recebido fora do site.`)) return;
    try{ await admFetch(`/api/orders/${b.dataset.pay}/mark-paid`,{method:'POST'}); loadOrders(); }catch(e){ alert(e.message); }
  });
  $$('#ordersTable [data-files]').forEach(b=>b.onclick=async()=>{
    b.disabled=true;
    try{
      const r=await fetch(`/api/admin/orders/${b.dataset.files}/files`,{headers:adminHeaders()});
      if(r.status===401){ clearAdmin(); return openAdminLogin('Sua sessão da equipe terminou. Entre de novo.'); }
      if(!r.ok){ const d=await r.json().catch(()=>({})); throw new Error(d.detail||'Erro ao baixar os arquivos do pedido'); }
      const a=document.createElement('a'); a.href=URL.createObjectURL(await r.blob()); a.download=`pedido_${b.dataset.name}.zip`; a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),10000);
    }catch(e){ alert(e.message); }
    finally{ b.disabled=false; }
  });
}

/* ---------- Clientes ---------- */
async function loadCustomers(){
  closeCustomerReport();
  try{ ADM.customers=await admFetch('/api/admin/customers'); }
  catch(e){ $('#customersTable').innerHTML=`<p class="error">${esc(e.message)}</p>`; return; }
  renderCustomers();
}
// Tipo de cada conta, para o filtro e os selos.
function custKinds(c,now=Date.now()/1000){
  const k=[]; if(c.internal) k.push('interna'); if(c.vip) k.push('vip');
  if(c.premium_until>now&&!c.internal) k.push('premium'); if(!k.length) k.push('normal'); return k;
}
const CUST_FILTERS=[['all','Todos'],['vip','VIP'],['premium','Premium'],['interna','Interna'],['normal','Sem plano']];
function custPriceCell(c){
  const pr=CONFIG.pricing||{}, normal=[Number(pr.dtf_price_per_m)||0, Number(pr.dtf_uv_price_per_m)||0];
  if(c.internal) return '<small>sem cobrança</small>';
  const off=c.premium_until>Date.now()/1000?Number(CONFIG.premium_dtf_discount)||0:0;
  const line=(label,vip,base)=>vip?`<span class="cust-price vip">${label} <b>${money(vip)}</b></span>`
    :`<span class="cust-price">${label} ${money(base*(1-off/100))}${off?` <i>−${off}%</i>`:''}</span>`;
  return line('Têxtil',c.vip?Number(c.vip_dtf_price)||0:0,normal[0])+line('UV',c.vip?Number(c.vip_uv_price)||0:0,normal[1]);
}
// Menu "⋯": fecha ao clicar fora.
document.addEventListener('click',ev=>{ $$('details.adm-more[open]').forEach(d=>{ if(!d.contains(ev.target)) d.open=false; }); });
function renderCustomers(){
  const q=normTxt($('#customersSearch').value.trim()), now=Date.now()/1000;
  const f=ADM.custFilter||'all';
  const count=k=>ADM.customers.filter(c=>custKinds(c,now).includes(k)).length;
  $('#customersFilters').innerHTML=CUST_FILTERS.filter(([k])=>k==='all'||count(k)).map(([k,l])=>
    `<button type="button" class="adm-chip${f===k?' on':''}" data-cfilter="${k}">${l} <b>${k==='all'?ADM.customers.length:count(k)}</b></button>`).join('');
  $$('#customersFilters [data-cfilter]').forEach(b=>b.onclick=()=>{ADM.custFilter=b.dataset.cfilter;renderCustomers()});
  const list=ADM.customers.filter(c=>(f==='all'||custKinds(c,now).includes(f))
    &&(!q||normTxt(`${c.full_name} ${c.email} ${c.phone} ${c.username||''}`).includes(q)));
  $('#customersCount').textContent=`${plural(ADM.customers.length,'conta','contas')} · ${count('vip')} VIP · ${count('premium')} premium`;
  $('#customersTable').innerHTML=list.length?`<table class="adm-table adm-customers"><thead><tr><th>Cliente</th><th>Contato</th><th>Plano</th><th>Preço do metro</th><th>Pedidos</th><th>Total</th><th></th></tr></thead><tbody>
    ${list.map(c=>{const wa=waLink(c.phone), live=c.premium_until>now;return `<tr>
      <td><b>${esc(c.full_name)}</b><small>${esc(c.email)}${c.username?` · usuário <b>${esc(c.username)}</b>`:''}${c.google?' · Google':''}</small><small class="cust-since">desde ${fmtDate(c.created_at)}</small></td>
      <td>${c.phone?`${esc(formatPhoneBR(c.phone))}${wa?`<small><a href="${wa}" target="_blank" rel="noopener">WhatsApp</a></small>`:''}`:'–'}</td>
      <td class="cust-plans">${c.internal?'<span class="adm-pill st-INTERNO">Interna</span>':''}${c.vip?'<span class="adm-pill st-VIP">VIP</span>':''}${!c.internal&&live?`<span class="adm-pill st-PREMIUM">Premium até ${fmtDate(c.premium_until)}</span>`:''}${!c.internal&&!live&&c.premium_until?'<small>Premium vencido</small>':''}${!c.internal&&!c.vip&&!c.premium_until?'<small>–</small>':''}</td>
      <td class="cust-prices">${custPriceCell(c)}</td>
      <td>${c.orders}</td>
      <td>${c.internal?`<span title="Pedidos da conta interna não são cobrados: é o valor de referência">${money(c.spent)}<small>referência</small></span>`:money(c.spent)}</td>
      <td class="adm-actions"><button type="button" class="adm-btn sm" data-custreport="${c.id}">Ver painel</button>
        <button type="button" class="adm-btn sm" data-custedit="${c.id}">Editar</button>
        <details class="adm-more"><summary class="adm-btn sm ghost" aria-label="Mais ações">⋯</summary><div>
          <button type="button" data-resetlink="${c.id}" title="Para quem esqueceu a senha: o link vai pelo seu WhatsApp">Link de nova senha</button>
          <button type="button" class="danger" data-custdel="${c.id}">Excluir conta</button></div></details></td></tr>`}).join('')}</tbody></table>`
    :`<p class="adm-empty">${ADM.customers.length?'Nenhum cliente encontrado.':'Nenhuma conta criada ainda.'}</p>`;
  $$('#customersTable [data-custreport]').forEach(b=>b.onclick=()=>openCustomerReport(b.dataset.custreport));
  $$('#customersTable [data-custedit]').forEach(b=>b.onclick=()=>openCustomerEdit(ADM.customers.find(x=>x.id===b.dataset.custedit)));
  $$('#customersTable [data-custdel]').forEach(b=>b.onclick=()=>deleteCustomer(ADM.customers.find(x=>x.id===b.dataset.custdel)));
  $$('#customersTable [data-resetlink]').forEach(b=>b.onclick=()=>{
    const c=ADM.customers.find(x=>x.id===b.dataset.resetlink);
    showResetLink(`/api/admin/customers/${encodeURIComponent(b.dataset.resetlink)}/reset-link`,c?c.full_name:'o cliente');
  });
}

/* ---------- Painel de um cliente ---------- */
// Pedidos, valor pago, metros de DTF, camisas por modelo/tamanho e artes usadas,
// no período escolhido. Só pedidos pagos (sem teste) contam como comprados.
const CR={data:null,days:0,group:'month'};
function closeCustomerReport(){ $('#custReport').hidden=true; $('#customersList').hidden=false; }
async function openCustomerReport(id){
  $('#customersList').hidden=true; $('#custReport').hidden=false;
  $('#custReportHead').innerHTML='<p class="adm-note">Carregando...</p>';
  ['#custReportCards','#custReportShirts','#custReportArts','#custReportChart','#custReportPeriods','#custReportOrders'].forEach(s=>$(s).innerHTML='');
  $('#custReportBack').onclick=closeCustomerReport;
  $$('#custReport [data-cdays]').forEach(b=>b.onclick=()=>{CR.days=Number(b.dataset.cdays);$$('#custReport [data-cdays]').forEach(x=>x.classList.toggle('on',x===b));renderCustomerReport()});
  $$('#custReport [data-cgroup]').forEach(b=>b.onclick=()=>{CR.group=b.dataset.cgroup;$$('#custReport [data-cgroup]').forEach(x=>x.classList.toggle('on',x===b));renderCustomerReport()});
  window.scrollTo({top:$('#admin').offsetTop,behavior:'smooth'});
  try{ CR.data=await admFetch(`/api/admin/customers/${encodeURIComponent(id)}/report`); }
  catch(e){ $('#custReportHead').innerHTML=`<p class="error">${esc(e.message)}</p>`; return; }
  renderCustomerReport();
}
function renderCustomerReport(){
  const D=CR.data; if(!D) return;
  const c=D.customer, now=Date.now()/1000, g=CR.group;
  const wa=waLink(c.phone);
  $('#custReportHead').innerHTML=`<h3>${esc(c.full_name)}${c.internal?' <span class="adm-pill st-INTERNO">Conta interna</span>':''}</h3><p>${esc(c.email)}${c.phone?` · ${esc(formatPhoneBR(c.phone))}`:''}${wa?` · <a href="${wa}" target="_blank" rel="noopener">WhatsApp</a>`:''}
    · cliente desde ${fmtDate(c.created_at)}${c.premium_until>now?` · <span class="adm-pill st-PREMIUM">${c.internal?'Premium sem prazo':`Premium até ${fmtDate(c.premium_until)}`}</span>`:''}</p>`;
  const since=CR.days?now-CR.days*86400:0;
  const list=D.orders.filter(o=>o.created_at>=since);
  // Conta interna: os pedidos contam (metros, camisas, artes), mas não são valor pago.
  const bought=list.filter(o=>o.payment_status==='PAID'&&!o.test&&o.status!=='CANCELADO');
  const goods=bought.filter(o=>o.sale_type!=='PREMIUM_SUB');
  const paidTotal=bought.filter(o=>!o.internal).reduce((a,o)=>a+o.total,0);
  const internalTotal=bought.filter(o=>o.internal).reduce((a,o)=>a+o.total,0);
  const meters=goods.reduce((a,o)=>a+o.meters,0), sheets=goods.filter(o=>o.meters>0).length;
  const shirtsN=goods.reduce((a,o)=>a+o.shirts.reduce((s,x)=>s+x.qty,0),0), shirtOrders=goods.filter(o=>o.shirts.length).length;
  const waiting=list.filter(o=>o.payment_status!=='PAID'&&o.status!=='CANCELADO').length;
  const fmtM=v=>`${v.toLocaleString('pt-BR',{maximumFractionDigits:2})} m`;
  const card=(label,value,sub='',cls='')=>`<div class="adm-kpi ${cls}"><span>${label}</span><b>${value}</b>${sub?`<small>${sub}</small>`:''}</div>`;
  $('#custReportCards').innerHTML=[
    card('Pedidos feitos',list.filter(o=>o.sale_type!=='PREMIUM_SUB').length,`${goods.length} pagos · ${waiting} aguardando${D.cart.items?` · ${D.cart.items} no carrinho agora`:''}`),
    internalTotal&&!paidTotal
      ?card('Valor de referência',money(internalTotal),'pedidos internos, sem cobrança','money')
      :card('Total pago',money(paidTotal),`ticket médio ${bought.filter(o=>!o.internal).length?money(paidTotal/bought.filter(o=>!o.internal).length):'–'}${internalTotal?` · ${money(internalTotal)} em pedidos internos`:''}`,'money'),
    card('Metros de DTF',fmtM(meters),sheets?`em ${plural(sheets,'chapa','chapas')}`:'nenhuma chapa no período'),
    card('Camisas compradas',shirtsN,shirtOrders?`em ${plural(shirtOrders,'pedido','pedidos')}`:'nenhuma no período'),
  ].join('');
  // Camisas por modelo e tamanho (na ordem dos tamanhos da loja)
  const sizeOrder=[...(CONFIG.sizes||[]),...((CONFIG.shirt_models||[]).flatMap(m=>m.sizes||[]))];
  const sh={}; goods.forEach(o=>o.shirts.forEach(s=>{const k=`${s.model}|${s.size}`;(sh[k]=sh[k]||{model:s.model,size:s.size,qty:0,colors:{}}).qty+=s.qty;sh[k].colors[s.color]=(sh[k].colors[s.color]||0)+s.qty;}));
  const shRows=Object.values(sh).sort((a,b)=>a.model.localeCompare(b.model)||sizeOrder.indexOf(a.size)-sizeOrder.indexOf(b.size));
  $('#custReportShirts').innerHTML=shRows.length?`<table class="adm-table"><thead><tr><th>Modelo</th><th>Tamanho</th><th>Unidades</th><th>Cores</th></tr></thead><tbody>
    ${shRows.map(r=>`<tr><td><b>${esc(r.model)}</b></td><td>${esc(r.size)}</td><td>${r.qty}</td><td><small>${Object.entries(r.colors).map(([c,q])=>`${esc(c)} ×${q}`).join(', ')}</small></td></tr>`).join('')}
    </tbody></table>`:'<p class="adm-empty">Nenhuma camisa comprada no período.</p>';
  const arts={}; goods.forEach(o=>o.arts.forEach(a=>arts[a]=(arts[a]||0)+1));
  const artRows=Object.entries(arts).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
  $('#custReportArts').innerHTML=artRows.length?`<table class="adm-table"><thead><tr><th>Arte</th><th>Vezes</th></tr></thead><tbody>
    ${artRows.map(([a,n])=>`<tr><td>${esc(a)}</td><td>${n}</td></tr>`).join('')}</tbody></table>`:'<p class="adm-empty">Nenhuma arte em pedidos pagos no período.</p>';
  // Por período
  const rows={}, R=k=>rows[k]||(rows[k]={orders:0,paid:0,value:0,meters:0,shirts:0});
  if(CR.days) for(let t=Date.now()-(CR.days-1)*864e5;t<=Date.now()+1;t+=864e5) R(periodKey(localDay(t),g));
  list.filter(o=>o.sale_type!=='PREMIUM_SUB').forEach(o=>R(periodKey(localDay(o.created_at*1000),g)).orders++);
  bought.forEach(o=>{const x=R(periodKey(localDay(o.created_at*1000),g)); if(o.sale_type!=='PREMIUM_SUB') x.paid++;
    if(!o.internal) x.value+=o.total; x.meters+=o.meters; x.shirts+=o.shirts.reduce((s,y)=>s+y.qty,0);});
  const keys=Object.keys(rows).sort();
  if(keys.length) barChart($('#custReportChart'),keys.map(k=>periodLabel(k,g)),[{name:'Valor pago',color:'#9b59b6',values:keys.map(k=>rows[k].value)}],v=>money(v));
  else $('#custReportChart').innerHTML='';
  const pl=[...keys].reverse().filter(k=>Object.values(rows[k]).some(Boolean));
  $('#custReportPeriods').innerHTML=pl.length?`<table class="adm-table"><thead><tr><th>${{day:'Dia',week:'Semana',month:'Mês'}[g]}</th><th>Pedidos</th><th>Pagos</th><th>Valor pago</th><th>Metros DTF</th><th>Camisas</th></tr></thead><tbody>
    ${pl.map(k=>{const x=rows[k];return `<tr><td><b>${periodLabel(k,g)}</b></td><td>${x.orders}</td><td>${x.paid}</td><td>${money(x.value)}</td><td>${x.meters?fmtM(x.meters):'–'}</td><td>${x.shirts||'–'}</td></tr>`}).join('')}
    </tbody></table>`:'<p class="adm-empty">Sem pedidos no período.</p>';
  // Pedidos
  $('#custReportOrders').innerHTML=list.length?`<table class="adm-table"><thead><tr><th>Pedido</th><th>Produto</th><th>Artes</th><th>Valor</th><th>Situação</th></tr></thead><tbody>
    ${list.map(o=>{const k=orderStageKey(o);
      const det=o.meters?`chapa ${fmtM(o.meters)}`:o.shirts.length?o.shirts.map(s=>`${esc(s.model)} ${esc(s.color)} ${esc(s.size)} ×${s.qty}`).join(', '):'';
      return `<tr><td><b>${esc(o.order_number)}</b><small>${orderWhen(o)}</small></td>
        <td>${esc(ORDER_TYPES[o.sale_type]||o.sale_type)}${det?`<small>${det}</small>`:''}</td>
        <td><small>${o.arts.length?o.arts.map(esc).join('<br>'):'–'}</small></td>
        <td><b>${money(o.total)}</b></td>
        <td><span class="adm-pill st-${k}">${FILTER_LABEL[k]||k}</span>${o.test?'<span class="adm-pill st-TESTE">TESTE</span>':''}${o.internal?'<span class="adm-pill st-INTERNO">INTERNO</span>':''}</td></tr>`}).join('')}
    </tbody></table>`:'<p class="adm-empty">Nenhum pedido no período.</p>';
}

// Editar e excluir conta de cliente (Admin).
function openCustomerEdit(c){
  if(!c) return;
  $('#custEditTitle').textContent=`Editar ${c.full_name}`;
  $('#custEditName').value=c.full_name||''; $('#custEditEmail').value=c.email||'';
  $('#custEditPhone').value=c.phone?formatPhoneBR(c.phone):''; $('#custEditCep').value=c.cep||'';
  $('#custEditNumber').value=c.address_number||''; $('#custEditDoc').value=c.document||'';
  $('#custEditGoogle').hidden=!c.google;
  $('#custEditInternal').checked=!!c.internal;
  const pr=CONFIG.pricing||{};
  $('#custEditVip').checked=!!c.vip;
  $('#custEditVipDtf').value=c.vip&&Number(c.vip_dtf_price)?c.vip_dtf_price:'';
  $('#custEditVipUv').value=c.vip&&Number(c.vip_uv_price)?c.vip_uv_price:'';
  $('#custEditVipDtf').placeholder=`normal ${money(pr.dtf_price_per_m||0)}`;
  $('#custEditVipUv').placeholder=`normal ${money(pr.dtf_uv_price_per_m||0)}`;
  const syncVip=()=>{$('#custEditVipBox').hidden=!$('#custEditVip').checked};
  $('#custEditVip').onchange=syncVip; syncVip();
  $('#custEditStatus').textContent=''; $('#custEditStatus').className='';
  $('#custEditClose').onclick=()=>$('#custEditModal').close();
  $('#custEditForm').onsubmit=async ev=>{
    ev.preventDefault();
    const body={full_name:$('#custEditName').value.trim(),email:$('#custEditEmail').value.trim(),phone:$('#custEditPhone').value.trim(),
      cep:$('#custEditCep').value.trim(),address_number:$('#custEditNumber').value.trim(),document:$('#custEditDoc').value.trim(),
      internal:$('#custEditInternal').checked,
      vip:$('#custEditVip').checked,
      vip_dtf_price:Number(String($('#custEditVipDtf').value).replace(',','.'))||0,
      vip_uv_price:Number(String($('#custEditVipUv').value).replace(',','.'))||0};
    try{ await admFetch(`/api/admin/customers/${encodeURIComponent(c.id)}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      $('#custEditModal').close(); loadCustomers(); }
    catch(e){ stat('#custEditStatus',e.message,false); }
  };
  $('#custEditModal').showModal();
}
async function deleteCustomer(c){
  if(!c) return;
  const typed=prompt(`Excluir a conta de ${c.full_name} (${c.email})?\n\nIsso não tem volta: some a conta e os pedidos NÃO pagos. Pedidos pagos ficam guardados (obrigação fiscal).\n\nDigite EXCLUIR para confirmar:`);
  if(typed==null) return;
  if(typed.trim().toUpperCase()!=='EXCLUIR') return alert('Não excluído: era preciso digitar EXCLUIR.');
  try{ const d=await admFetch(`/api/admin/customers/${encodeURIComponent(c.id)}`,{method:'DELETE'});
    alert(`Conta excluída.${d.deleted_unpaid_orders?` ${d.deleted_unpaid_orders} pedido(s) não pago(s) apagado(s).`:''}`); loadCustomers(); }
  catch(e){ alert(e.message); }
}
// Link de nova senha (cliente ou equipe) para mandar pelo WhatsApp do Admin.
async function showResetLink(url,whoLabel){
  let d;
  try{ d=await admFetch(url,{method:'POST'}); }catch(e){ return alert(e.message); }
  const msg=`Olá${d.name?', '+d.name.split(' ')[0]:''}! Aqui está o link para criar sua senha nova na Ripfire (vale ${d.minutes} minutos e uma vez só):\n${d.link}`;
  $('#resetLinkHint').textContent=`Link para ${whoLabel}. Vale ${d.minutes} minutos e funciona uma vez só. Confira que é a pessoa certa antes de enviar.`;
  $('#resetLinkText').value=d.link;
  const wa=waLink(d.phone);
  $('#resetLinkWa').href=wa?`${wa}?text=${encodeURIComponent(msg)}`:`https://wa.me/?text=${encodeURIComponent(msg)}`;
  $('#resetLinkStatus').textContent='';
  $('#resetLinkCopy').onclick=async()=>{ try{ await navigator.clipboard.writeText(msg); stat('#resetLinkStatus','Mensagem com o link copiada.',true); }
    catch{ $('#resetLinkText').select(); stat('#resetLinkStatus','Selecione e copie o link (Ctrl+C).',false); } };
  $('#resetLinkModal').showModal();
}

/* ---------- Custos ---------- */
/* Calculadora do custo do metro: PET (rolo menos a perda) e cada tinta pelo
   consumo (por dia, semana ou mês) dividido pelos metros impressos no período.
   O CMYK são 4 cores: o consumo é por cor. O total vai para o campo do custo. */
const CALC_DEFAULT={dias_mes:26,
  textil:{luz_m:3.5,func_m:3.5,m_dia:90,pet_preco:340,pet_m:100,pet_perda:10,branca_preco:180,branca_qtd:2,branca_per:'dia',cmyk_preco:180,cmyk_qtd:1},
  uv:{luz_m:3.5,func_m:3.5,m_dia:10,pet_preco:500,pet_m:100,pet_perda:10,branca_preco:190,branca_qtd:1,branca_per:'semana',verniz_preco:190,verniz_qtd:1,verniz_per:'semana',cmyk_preco:190,cmyk_qtd:1}};
const CALC_TYPES=[
  {id:'textil',name:'DTF Têxtil',target:'dtf_per_meter',inks:[['branca','Tinta branca']]},
  {id:'uv',name:'DTF UV',target:'dtf_uv_per_meter',inks:[['branca','Tinta branca'],['verniz','Tinta verniz']]}];
const PER_LABEL={dia:'por dia',semana:'por semana',mes:'por mês'};
let costCalc=null;
function calcCost(t){
  const v=costCalc[t], dm=Number(costCalc.dias_mes)||26, md=Number(v.m_dia)||0;
  const metersIn={dia:md, semana:md*dm*12/52, mes:md*dm};
  const per=(cost,period)=>metersIn[period]>0?cost/metersIn[period]:0;
  const useful=(Number(v.pet_m)||0)-(Number(v.pet_perda)||0);
  const lines=[['PET',useful>0?(Number(v.pet_preco)||0)/useful:0]];
  CALC_TYPES.find(x=>x.id===t).inks.forEach(([k,l])=>lines.push([l,per((Number(v[k+'_preco'])||0)*(Number(v[k+'_qtd'])||0),v[k+'_per']||'dia')]));
  lines.push(['Tinta CMYK (4 cores)',per((Number(v.cmyk_preco)||0)*(Number(v.cmyk_qtd)||0)*4,'mes')]);
  lines.push(['Luz',Number(v.luz_m)||0],['Funcionário',Number(v.func_m)||0]);
  return {lines,total:lines.reduce((a,[,x])=>a+x,0)};
}
function renderCostCalc(){
  const num=(path,val,suffix,step='0.01')=>`<div class="adm-money">${suffix==='R$'?'<i>R$</i>':''}<input type="number" min="0" step="${step}" data-calc="${path}" value="${val??''}">${suffix&&suffix!=='R$'?`<i>${suffix}</i>`:''}</div>`;
  const perSel=(path,val)=>`<select data-calc="${path}">${Object.entries(PER_LABEL).map(([k,l])=>`<option value="${k}"${val===k?' selected':''}>${l}</option>`).join('')}</select>`;
  $('#costCalc').innerHTML=`<h3 style="margin-top:22px">Calculadora do custo do metro</h3>
    <p class="adm-note">Preencha preço e consumo: o custo do metro de cada um é calculado e vai para os campos de cima. Tinta: preço do litro (ou do frasco) e quantos vocês gastam no período. CMYK são 4 cores: informe quantos litros de <b>cada</b> cor vão por mês.</p>
    <label class="cc-days"><span>Dias de trabalho por mês</span>${num('dias_mes',costCalc.dias_mes,'dias','1')}</label>
    <div class="cc-grid">${CALC_TYPES.map(T=>{const v=costCalc[T.id]; return `<div class="cc-card" data-cc="${T.id}"><h4>${T.name}</h4>
      <label><span>Metros bons impressos por dia</span>${num(T.id+'.m_dia',v.m_dia,'m','0.1')}</label>
      <div class="cc-sub">Petfilm (PET)</div>
      <div class="cc-row"><label><span>Preço do rolo</span>${num(T.id+'.pet_preco',v.pet_preco,'R$')}</label>
        <label><span>Metros do rolo</span>${num(T.id+'.pet_m',v.pet_m,'m','0.1')}</label>
        <label><span>Perda por rolo</span>${num(T.id+'.pet_perda',v.pet_perda,'m','0.1')}</label></div>
      ${T.inks.map(([k,l])=>`<div class="cc-sub">${l}</div>
      <div class="cc-row"><label><span>Preço do litro</span>${num(`${T.id}.${k}_preco`,v[k+'_preco'],'R$')}</label>
        <label><span>Quantos litros</span>${num(`${T.id}.${k}_qtd`,v[k+'_qtd'],'L','0.1')}</label>
        <label><span>Período</span>${perSel(`${T.id}.${k}_per`,v[k+'_per'])}</label></div>`).join('')}
      <div class="cc-sub">Tinta CMYK (4 cores)</div>
      <div class="cc-row"><label><span>Preço do litro</span>${num(T.id+'.cmyk_preco',v.cmyk_preco,'R$')}</label>
        <label><span>Litros de cada cor por mês</span>${num(T.id+'.cmyk_qtd',v.cmyk_qtd,'L','0.1')}</label></div>
      <div class="cc-sub">Luz e funcionário</div>
      <div class="cc-row"><label><span>Luz por metro</span>${num(T.id+'.luz_m',v.luz_m,'R$')}</label>
        <label><span>Funcionário por metro</span>${num(T.id+'.func_m',v.func_m,'R$')}</label></div>
      <div class="cc-result" data-ccres="${T.id}"></div></div>`;}).join('')}</div>`;
  $$('#costCalc [data-calc]').forEach(el=>el.addEventListener(el.tagName==='SELECT'?'change':'input',()=>{
    const [a,b]=el.dataset.calc.split('.'), val=el.tagName==='SELECT'?el.value:el.value;
    if(b) costCalc[a][b]=val; else costCalc[a]=val;
    updateCostCalc(true);
  }));
  updateCostCalc(false);
}
function updateCostCalc(fill){
  const f=$('#costsForm').elements, price={textil:Number(f.dtf_price_per_m.value)||0, uv:Number(f.dtf_uv_price_per_m.value)||0};
  CALC_TYPES.forEach(T=>{
    const {lines,total}=calcCost(T.id), sale=price[T.id], prem=sale*(1-(ADM.premiumOff||0)/100);
    if(fill) f[T.target].value=total.toFixed(2);
    $(`[data-ccres="${T.id}"]`).innerHTML=`<table>${lines.map(([l,x])=>`<tr><td>${l}</td><td>${money(x)}/m</td></tr>`).join('')}
      <tr class="cc-total"><td>Custo do metro</td><td>${money(total)}/m</td></tr>
      ${sale?`<tr><td>Lucro vendendo a ${money(sale)}</td><td>${money(sale-total)}/m</td></tr>
      <tr><td>Lucro no Premium (${money(prem)})</td><td>${money(prem-total)}/m</td></tr>`:''}</table>
      ${!fill&&Math.abs((Number(f[T.target].value)||0)-total)>0.005?`<button type="button" class="adm-btn sm" data-ccuse="${T.id}">Usar ${money(total)} no custo do ${T.name}</button>`:''}`;
  });
  $$('#costCalc [data-ccuse]').forEach(b=>b.onclick=()=>updateCostCalc(true));
}
const COST_KEYS=['dtf_per_meter','dtf_uv_per_meter','fee_pix_pct','fee_boleto_fixed','fee_card_pct'];
async function loadCosts(){
  let d; try{ d=await admFetch('/api/admin/costs'); }catch(e){ return stat('#costsStatus',e.message,false); }
  const f=$('#costsForm');
  COST_KEYS.forEach(k=>f.elements[k].value=d.costs[k]??'');
  f.elements.dtf_price_per_m.value=d.dtf_price_per_m??'';
  f.elements.dtf_uv_price_per_m.value=d.dtf_uv_price_per_m??'';
  ADM.premiumOff=d.premium_dtf_discount||0; showDtfPremium();
  f.elements.dtf_price_per_m.oninput=showDtfPremium; f.elements.dtf_uv_price_per_m.oninput=showDtfPremium;
  $('#costsRoll').textContent=fmtCm(sheetWidthCm('DTF_ONLY')); $('#costsRollUv').textContent=fmtCm(sheetWidthCm('DTF_UV'));
  const saved=d.cost_calc||{};
  costCalc={dias_mes:saved.dias_mes??CALC_DEFAULT.dias_mes,
    textil:{...CALC_DEFAULT.textil,...(saved.textil||{})}, uv:{...CALC_DEFAULT.uv,...(saved.uv||{})}};
  renderCostCalc();
  const field=(label,attrs,val)=>`<label><span>${esc(label)}</span><div class="adm-money"><i>R$</i><input type="number" min="0" step="0.01" ${attrs} value="${val??''}"></div></label>`;
  $('#costsShirts').innerHTML=d.models.map(m=>m.fabrics
    ?m.fabrics.map(fb=>field(`${m.name} ${fb.name}`,`data-shirt="${m.id}" data-fabric="${fb.id}"`,fb.price)).join('')
    :field(m.name,`data-shirt="${m.id}"`,m.price)).join('');
}
function showDtfPremium(){
  const f=$('#costsForm').elements, off=ADM.premiumOff||0;
  [['dtf_price_per_m','#dtfPremiumPrice'],['dtf_uv_price_per_m','#dtfUvPremiumPrice']].forEach(([k,sel])=>{
    const v=Number(f[k].value)||0;
    $(sel).textContent=v?`Premium paga ${money(v*(1-off/100))} (${off}% de desconto).`:'';
  });
}
async function saveCosts(ev){
  ev.preventDefault();
  const f=ev.currentTarget, body={shirt_prices:{}};
  COST_KEYS.forEach(k=>body[k]=f.elements[k].value||0);
  body.dtf_price_per_m=f.elements.dtf_price_per_m.value;
  body.dtf_uv_price_per_m=f.elements.dtf_uv_price_per_m.value;
  if(costCalc) body.cost_calc=costCalc;
  $$('#costsShirts [data-shirt]').forEach(i=>{
    const m=body.shirt_prices[i.dataset.shirt]||(body.shirt_prices[i.dataset.shirt]={});
    if(i.dataset.fabric) (m.fabrics||(m.fabrics=[])).push({id:i.dataset.fabric,price:i.value||0}); else m.price=i.value||0;
  });
  try{ const d=await admFetch('/api/admin/costs',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    CONFIG.shirt_models=d.models; CONFIG.pricing={...CONFIG.pricing,dtf_price_per_m:d.dtf_price_per_m,dtf_uv_price_per_m:d.dtf_uv_price_per_m}; if(typeof updatePrice==='function') updatePrice();
    stat('#costsStatus','Salvo. O painel e os preços do site já usam os valores novos.',true); ADM.dash=null; }
  catch(e){ stat('#costsStatus',e.message,false); }
}

/* ---------- Artes (biblioteca) ---------- */
function renderLibraryAdmin(){
  const byName=list=>[...list].sort((a,b)=>a.name.localeCompare(b.name,'pt-BR',{numeric:true}));
  if(!libCat(ADM.libSel)) ADM.libSel=(byName(libSubs('free'))[0]||byName(libSubs('premium'))[0]||{}).id||null;
  $('#libTree').innerHTML=LIB_SIDES.filter(libCat).map(id=>`<div class="adm-lib-group"><div class="adm-lib-gtitle ${id}">${id==='premium'?'★':'↓'} ${esc(libCat(id).name)}
      <small>${plural(libTotal(id),'arte','artes')}</small></div>
      ${byName(libSubs(id)).map(c=>`<button type="button" class="adm-lib-folder${c.id===ADM.libSel?' on':''}" data-lib-sel="${c.id}">
        <span>${c.private?'🔒 ':''}${esc(c.name)}</span><small>${c.art_count||0}</small></button>`).join('')||'<p class="adm-note">Nenhuma pasta.</p>'}</div>`).join('');
  $$('#libTree [data-lib-sel]').forEach(b=>b.onclick=()=>{ADM.libSel=b.dataset.libSel;renderLibraryAdmin()});
  const c=libCat(ADM.libSel);
  $('#libUploadForm').hidden=!c;
  if(!c){ $('#libFolderHead').innerHTML='<h3>Crie uma pasta pra começar</h3>'; $('#libAdminArts').innerHTML=''; return; }
  const to=c.access==='premium'?'free':'premium';
  $('#libFolderHead').innerHTML=`<div><h3>${esc(c.name)}</h3><span class="lib-badge ${c.access}">${ACCESS_LABEL[c.access]}</span> ${privBadge(c)} <small class="adm-note">${plural(c.art_count||0,'arte','artes')}</small></div>
    <div class="adm-lib-actions"><button type="button" class="adm-btn sm ghost" data-lib-act="rename">Renomear</button>
      <button type="button" class="adm-btn sm ghost" data-lib-act="move">Mover para ${ACCESS_LABEL[to]}</button>
      <button type="button" class="adm-btn sm ghost" data-lib-act="private" title="Pasta só da empresa: some para o público; só o Admin e as contas internas veem e usam">${c.private?'Mostrar para o público':'Ocultar (só empresa)'}</button>
      <button type="button" class="adm-btn sm danger" data-lib-act="delete">Excluir pasta</button></div>`;
  const act=async fn=>{try{await fn();await loadLibrary()}catch(e){alert(e.message)}};
  const patch=body=>libAdminFetch(`/api/admin/library/categories/${c.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  $$('#libFolderHead [data-lib-act]').forEach(b=>b.onclick=()=>{
    const a=b.dataset.libAct;
    if(a==='rename'){const name=prompt('Novo nome da pasta:',c.name); if(name&&name.trim()) act(()=>patch({name}));}
    if(a==='move'&&confirm(`Mover "${c.name}" para ${ACCESS_LABEL[to]}? ${c.art_count?`As ${plural(c.art_count,'arte','artes')} passam a ser ${to==='premium'?'premium':'grátis'}.`:''}`)) act(()=>patch({parent_id:to}));
    if(a==='private'&&confirm(c.private?`Mostrar "${c.name}" para o público de novo? As artes voltam a aparecer para os clientes (${ACCESS_LABEL[c.access]}).`
      :`Ocultar "${c.name}" do público? A pasta some para clientes grátis e premium; só o Admin e as contas internas veem e usam as artes.`)) act(()=>patch({private:!c.private}));
    if(a==='delete'&&confirm(`Excluir a pasta "${c.name}" e ${plural(c.art_count||0,'arte','artes')}? Os arquivos são apagados e não dá para desfazer.`))
      act(()=>libAdminFetch(`/api/admin/library/categories/${c.id}`,{method:'DELETE'}));
  });
  renderLibraryAdminArts(c);
}
async function renderLibraryAdminArts(c){
  const box=$('#libAdminArts');
  if(!libArts[c.id]){ box.innerHTML='<p class="adm-note">Carregando artes...</p>';
    try{ const r=await fetch(`/api/library/categories/${c.id}/arts`,{headers:libHeaders()}); libArts[c.id]=r.ok?await r.json().catch(()=>[]):[]; }catch{ libArts[c.id]=[]; } }
  if(ADM.libSel!==c.id) return;
  const arts=[...libArts[c.id]].sort((a,b)=>b.created_at-a.created_at);
  arts.forEach(a=>{libArtIndex[a.id]={name:a.name,access:c.access}});
  box.innerHTML=arts.map(a=>`<figure class="adm-art"><div><img src="${thumbSrc(a)}" alt="" loading="lazy"></div>
      <figcaption title="${esc(a.name)}">${esc(a.name)}</figcaption><button type="button" data-lib-del="${a.id}" aria-label="Excluir ${esc(a.name)}" title="Excluir">🗑</button></figure>`).join('')
    ||'<p class="adm-empty">Nenhuma arte nesta pasta. Envie pela área acima.</p>';
  $$('#libAdminArts [data-lib-del]').forEach(b=>b.onclick=()=>deleteLibraryArt(b.dataset.libDel));
  fixMissingThumbs(arts);
}
async function createLibraryCategory(ev){
  ev.preventDefault();
  try{
    const d=await libAdminFetch('/api/admin/library/categories',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name:$('#libCatName').value,parent_id:$('#libParent').value})});
    $('#libCatName').value=''; stat('#libCatStatus','Pasta criada!',true); ADM.libSel=d.id; await loadLibrary();
  }catch(e){ stat('#libCatStatus',e.message,false); }
}
function uploadLibraryArts(ev){ ev.preventDefault(); }
// Miniatura feita aqui no navegador: a arte original (PNG de impressão) pode ser
// grande demais para o servidor abrir com os 512 MB que ele tem.
async function makeArtThumb(blob){
  const bmp=await createImageBitmap(blob);
  const k=Math.min(1,600/Math.max(bmp.width,bmp.height)), w=Math.max(1,Math.round(bmp.width*k)), h=Math.max(1,Math.round(bmp.height*k));
  const cv=document.createElement('canvas'); cv.width=w; cv.height=h;
  const cx=cv.getContext('2d'); cx.imageSmoothingQuality='high'; cx.drawImage(bmp,0,0,w,h); bmp.close&&bmp.close();
  return await new Promise(r=>cv.toBlob(r,'image/webp',0.88));
}
async function sendArtThumb(id,blob){
  const fd=new FormData(); fd.append('thumb',await makeArtThumb(blob),'thumb.webp');
  await libAdminFetch(`/api/admin/library/arts/${id}/thumb`,{method:'POST',body:fd});
}
// Artes antigas sem miniatura (o servidor responde com X-Thumb-Missing): uma de cada vez.
let fixingThumbs=false;
async function fixMissingThumbs(arts){
  if(fixingThumbs) return; fixingThumbs=true;
  try{
    for(const a of arts){
      const r=await fetch(`/api/library/arts/${a.id}/thumb`,{cache:'no-store',headers:adminHeaders()}).catch(()=>null);
      if(!r||r.headers.get('X-Thumb-Missing')!=='1') continue;
      try{
        const f=await fetch(`/api/library/arts/${a.id}/file`,{headers:adminHeaders()});
        if(!f.ok) continue;
        await sendArtThumb(a.id,await f.blob());
        $$(`img[src^="/api/library/arts/${a.id}/thumb"]`).forEach(img=>img.src=`${thumbSrc(a)}${a.thumb?'&':'?'}v=${Date.now()}`);
      }catch(e){ console.warn('miniatura',a.id,e); }
    }
  }finally{ fixingThumbs=false; }
}
async function uploadLibraryFiles(files){
  const target=ADM.libSel;
  files=files.filter(f=>/^image\//.test(f.type));
  if(!target) return stat('#libUploadStatus','Crie ou escolha uma pasta primeiro.',false);
  if(!files.length) return stat('#libUploadStatus','Escolha imagens PNG, JPG ou WEBP.',false);
  const fd=new FormData(); fd.append('category_id',target); files.forEach(f=>fd.append('files',f));
  $('#libUploadForm').classList.add('busy');
  stat('#libUploadStatus',`Enviando ${plural(files.length,'arte','artes')}...`,true);
  try{
    const d=await libAdminFetch('/api/admin/library/arts',{method:'POST',body:fd});
    stat('#libUploadStatus',`${d.saved} ${d.saved===1?'arte enviada':'artes enviadas'}${d.skipped.length?`. Ignorados: ${d.skipped.join(', ')}`:''}. Gerando as prévias...`,true);
    for(const s of d.ids||[]){ const f=files.find(x=>x.name===s.filename); if(f) await sendArtThumb(s.id,f).catch(e=>console.warn('miniatura',e)); }
    stat('#libUploadStatus',`${d.saved} ${d.saved===1?'arte enviada':'artes enviadas'}${d.skipped.length?`. Ignorados: ${d.skipped.join(', ')}`:''}.`,true);
    delete libArts[target]; await loadLibrary();
  }catch(e){ stat('#libUploadStatus',e.message,false); }
  finally{ $('#libUploadForm').classList.remove('busy'); }
}

/* ---------- Mockups ---------- */
function renderMockupsList(){
  const models=(CONFIG?.shirt_models)||[], byModel={};
  shirtMockups.forEach(m=>(byModel[m.model_id]||(byModel[m.model_id]=[])).push(m));
  const ids=[...models.map(m=>m.id),...Object.keys(byModel).filter(id=>!models.some(m=>m.id===id))];
  $('#mockupsList').innerHTML=ids.filter(id=>byModel[id]).map(id=>{
    const name=models.find(m=>m.id===id)?.name||id;
    const list=byModel[id].sort((a,b)=>(a.color+a.side).localeCompare(b.color+b.side));
    return `<div class="adm-mk-group"><h4>${esc(name)} <small>${plural(list.length,'foto','fotos')}</small></h4><div class="adm-mk-grid">
      ${list.map(m=>`<figure class="adm-mk"><div><img src="${m.preview_url}" alt="" loading="lazy"></div>
        <figcaption><b>${esc(m.color)}</b> · ${m.side==='BACK'?'Costas':'Frente'}</figcaption>
        <button type="button" data-delmock="${m.id}" aria-label="Remover foto ${esc(name)} ${esc(m.color)}" title="Remover">🗑</button></figure>`).join('')}</div></div>`;
  }).join('')||'<p class="adm-empty">Nenhuma foto cadastrada: o editor usa o desenho padrão.</p>';
  $$('#mockupsList [data-delmock]').forEach(b=>b.onclick=async()=>{
    if(!confirm('Remover esta foto de mockup?')) return;
    try{ await admFetch(`/api/admin/shirt-mockups/${b.dataset.delmock}`,{method:'DELETE'}); }catch(e){ return alert(e.message); }
    await loadShirtMockups(); renderMockupsList(); updateShirtVisual();
  });
}

/* ---------- Admin: segurança (2FA e equipe) ---------- */
async function loadSecurity(){
  let me;
  try{ me=await admFetch('/api/admin/me'); }catch(e){ return; }
  const badge=$('#tfaBadge');
  badge.textContent=me.two_factor?'Ligada':'Desligada';
  badge.style.setProperty('--sc',me.two_factor?'#2e9e6b':'#9a9aa0');
  $('#tfaBody').innerHTML=me.two_factor
    ?`<p class="adm-note">Seu login já pede o código do app. Para desligar, confirme a senha e um código.</p>
      <form id="tfaOff" class="adm-staff-form"><label><span class="adm-label">Senha</span><input id="tfaOffPass" type="password" required autocomplete="current-password"></label>
      <label><span class="adm-label">Código</span><input id="tfaOffCode" inputmode="numeric" maxlength="7" required></label>
      <button class="adm-btn danger">Desligar 2FA</button></form><div id="tfaStatus" role="status" aria-live="polite"></div>`
    :`<button type="button" id="tfaStart" class="primary">Ligar verificação em duas etapas</button><div id="tfaSetup"></div><div id="tfaStatus" role="status" aria-live="polite"></div>`;
  if(me.two_factor){
    $('#tfaOff').onsubmit=async ev=>{ev.preventDefault();
      try{ await admFetch('/api/admin/2fa/disable',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('#tfaOffPass').value,code:$('#tfaOffCode').value})});
        loadSecurity(); }catch(e){ stat('#tfaStatus',e.message,false); } };
  }else{
    $('#tfaStart').onclick=startTwoFactor;
  }
  $('#staffCard').hidden=me.role!=='admin';
  $('#tfaRequired')?.remove();
  if(me.two_factor_required&&!me.two_factor)
    $('#tfaBody').insertAdjacentHTML('beforebegin','<div id="tfaRequired" class="adm-hint"><b>Ligue a verificação em duas etapas para liberar o Admin.</b> Até lá só esta aba fica disponível.</div>');
  if(me.role==='admin') loadStaff();
}
async function startTwoFactor(){
  try{
    const d=await admFetch('/api/admin/2fa/setup',{method:'POST'});
    $('#tfaStart').hidden=true;
    $('#tfaSetup').innerHTML=`<div class="adm-tfa">
      <canvas id="tfaQr" width="220" height="220" aria-label="QR code para o app autenticador"></canvas>
      <ol><li>Abra o app autenticador no celular e escolha <b>adicionar conta</b> / <b>ler QR code</b>.</li>
      <li>Aponte para o QR code. Sem câmera? Digite a chave: <code>${esc(d.secret.replace(/(.{4})/g,'$1 ').trim())}</code></li>
      <li>Digite o código de 6 dígitos que aparece no app:</li></ol>
      <form id="tfaConfirm" class="adm-staff-form"><input id="tfaCode" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000 000" required>
      <button class="primary">Confirmar e ligar</button></form></div>`;
    try{ await loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/qrious/4.0.2/qrious.min.js'); new QRious({element:$('#tfaQr'),value:d.uri,size:220,padding:12}); }
    catch{ $('#tfaQr').hidden=true; }
    $('#tfaCode').focus();
    $('#tfaConfirm').onsubmit=async ev=>{ev.preventDefault();
      try{ await admFetch('/api/admin/2fa/enable',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:$('#tfaCode').value})});
        stat('#tfaStatus','Pronto! A partir de agora o login do Admin pede o código do app.',true);
        if(ADM.mustSetup2fa){ ADM.pane='dash'; await enterAdmin(); } else await loadSecurity(); }
      catch(e){ stat('#tfaStatus',e.message,false); } };
  }catch(e){ stat('#tfaStatus',e.message,false); }
}
async function loadStaff(){
  let info;
  try{ info=await admFetch('/api/admin/staff'); }catch(e){ return stat('#staffStatus',e.message,false); }
  const list=info.staff, box=$('#configLoginsBox');
  box.hidden=!info.config_logins;
  if(info.config_logins){
    box.innerHTML=info.config_logins_disabled
      ?`<b>Logins do config.json desligados.</b> Só entram os usuários criados aqui. <button type="button" class="adm-btn sm" data-cfglogins="0">Religar</button>`
      :`<b>${info.config_logins} login(s) do config.json ativo(s)</b> (sem e-mail, sem recuperação de senha). Crie seus admins aqui com e-mail, entre com um deles, ligue o 2FA e então
         <button type="button" class="adm-btn sm danger" data-cfglogins="1">Desligar logins do config.json</button>`;
    box.querySelector('[data-cfglogins]').onclick=async ev=>{
      const off=ev.target.dataset.cfglogins==='1';
      if(off&&!confirm('Desligar os logins do config.json? Depois disso só entram os usuários criados aqui.')) return;
      try{ await admFetch('/api/admin/config-logins',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({disabled:off})}); loadStaff(); }
      catch(e){ stat('#staffStatus',e.message,false); }
    };
  }
  $('#staffTable').innerHTML=`${info.email_ready?'':'<p class="adm-note"><b>Atenção:</b> o envio de e-mail (recuperar senha) ainda não está configurado no servidor.</p>'}<table class="adm-table"><thead><tr><th>Usuário</th><th>E-mail</th><th>Papel</th><th>2FA</th><th>Origem</th><th></th></tr></thead><tbody>
    ${list.map(u=>`<tr${u.active?'':' class="off"'}><td><b>${esc(u.user)}</b>${u.user===adminUser?' <small>(você)</small>':''}</td><td>${esc(u.email||'–')}</td><td>${esc(u.role_name)}</td>
      <td>${u.two_factor?'<span class="pos">Ligado</span>':'<span class="neg">Desligado</span>'}</td>
      <td>${u.source==='config'?(u.active?'config.json':'config.json (desligado)'):u.source==='duplicado'?'<span class="neg">Duplicado: o do config.json é que vale</span>':'Criado no Admin'}</td>
      <td class="adm-actions">${u.source==='equipe'?`<button type="button" class="adm-btn sm" data-staffedit="${esc(u.user)}">Editar</button>`:''}${u.source==='equipe'&&u.user!==adminUser?`<button type="button" class="adm-btn sm" data-stafflink="${esc(u.user)}">Link de nova senha</button>`:''}
        ${u.two_factor&&u.user!==adminUser&&u.source!=='duplicado'?`<button type="button" class="adm-btn sm" data-reset2fa="${esc(u.user)}">Zerar 2FA</button>`:''}
        ${(u.source==='equipe'&&u.user!==adminUser)||u.source==='duplicado'?`<button type="button" class="adm-btn sm danger" data-delstaff="${esc(u.user)}">Remover</button>`:''}</td></tr>`).join('')}
    </tbody></table>`;
  $$('[data-reset2fa]').forEach(b=>b.onclick=async()=>{ if(!confirm(`Desligar o 2FA de ${b.dataset.reset2fa}? Use quando a pessoa perdeu o celular.`)) return;
    try{ await admFetch(`/api/admin/staff/${encodeURIComponent(b.dataset.reset2fa)}/2fa`,{method:'DELETE'}); loadStaff(); }catch(e){ stat('#staffStatus',e.message,false); } });
  $$('[data-staffedit]').forEach(b=>b.onclick=()=>openStaffEdit(list.find(u=>u.user===b.dataset.staffedit)));
  $$('[data-stafflink]').forEach(b=>b.onclick=()=>showResetLink(`/api/admin/staff/${encodeURIComponent(b.dataset.stafflink)}/reset-link`,b.dataset.stafflink));
  $$('[data-delstaff]').forEach(b=>b.onclick=async()=>{ if(!confirm(`Remover o usuário ${b.dataset.delstaff}?`)) return;
    try{ await admFetch(`/api/admin/staff/${encodeURIComponent(b.dataset.delstaff)}`,{method:'DELETE'}); loadStaff(); }catch(e){ stat('#staffStatus',e.message,false); } });
}
// Editar alguém da equipe: papel, e-mail e (se preencher) senha nova.
function openStaffEdit(u){
  if(!u) return;
  const self=u.user===adminUser;
  $('#staffEditTitle').textContent=`Editar ${u.user}`;
  $('#staffEditRole').value=u.role; $('#staffEditRole').disabled=self;
  $('#staffEditRoleHint').hidden=!self;
  $('#staffEditEmail').value=u.email||''; $('#staffEditPass').value='';
  $('#staffEditStatus').textContent=''; $('#staffEditStatus').className='';
  $('#staffEditForm').onsubmit=async ev=>{
    ev.preventDefault();
    const body={email:$('#staffEditEmail').value.trim()};
    if(!self) body.role=$('#staffEditRole').value;
    if($('#staffEditPass').value) body.password=$('#staffEditPass').value;
    try{
      await admFetch(`/api/admin/staff/${encodeURIComponent(u.user)}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      $('#staffEditModal').close(); stat('#staffStatus',`${u.user} atualizado.`,true); loadStaff();
    }catch(e){ stat('#staffEditStatus',e.message,false); }
  };
  $('#staffEditClose').onclick=()=>$('#staffEditModal').close();
  $('#staffEditModal').showModal();
}
async function addStaff(ev){
  ev.preventDefault();
  try{
    await admFetch('/api/admin/staff',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({user:$('#staffUser').value.trim(),email:$('#staffEmail').value.trim(),password:$('#staffPass').value,role:$('#staffRole').value})});
    $('#staffForm').reset(); stat('#staffStatus','Usuário criado.',true); loadStaff();
  }catch(e){ stat('#staffStatus',e.message,false); }
}

/* ---------- Admin: solicitações LGPD ---------- */
const LGPD_STATUS={ABERTO:'Aberto',EM_ANDAMENTO:'Em andamento',CONCLUIDO:'Concluído',RECUSADO:'Recusado'};
async function loadLgpdRequests(){
  if(!adminKey) return;
  const r=await fetch('/api/admin/lgpd/requests',{headers:adminHeaders()});
  if(r.status===401){ clearAdmin(); return; }
  const list=await r.json().catch(()=>[]);
  if(!r.ok){ $('#lgpdTable').innerHTML=`<p>${esc(list.detail||'Erro ao carregar.')}</p>`; return; }
  const now=Date.now()/1000;
  $('#lgpdTable').innerHTML=list.length?`<table class="orders-table"><thead><tr>
      <th>Protocolo</th><th>Titular</th><th>Pedido</th><th>Mensagem</th><th>Prazo</th><th>Situação</th></tr></thead><tbody>
    ${list.map(q=>{const open=q.status==='ABERTO'||q.status==='EM_ANDAMENTO', late=open&&now>q.due_at;
      return `<tr><td><b>${esc(q.protocol)}</b><br><small>${fmtDate(q.created_at)}</small></td>
        <td>${esc(q.name)}<br><small>${esc(q.email)}${q.document?' · '+esc(q.document):''}${q.customer_id?' · tem conta':''}</small></td>
        <td>${esc(q.kind_label)}</td><td style="max-width:320px;white-space:pre-wrap">${esc(q.message)||'-'}</td>
        <td>${open?`<span class="badge"${late?' style="background:#fdd;color:#b11"':''}>${late?'ATRASADO · ':''}${fmtDate(q.due_at)}</span>`:(q.answered_at?'respondido '+fmtDate(q.answered_at):'-')}</td>
        <td><select data-lgpd="${q.id}">${Object.entries(LGPD_STATUS).map(([k,l])=>`<option value="${k}"${k===q.status?' selected':''}>${l}</option>`).join('')}</select></td></tr>`;}).join('')}
    </tbody></table>`:'<p>Nenhuma solicitação.</p>';
  $$('[data-lgpd]').forEach(s=>s.onchange=async()=>{
    const r=await fetch(`/api/admin/lgpd/requests/${s.dataset.lgpd}`,{method:'PATCH',headers:adminHeaders({'Content-Type':'application/json'}),body:JSON.stringify({status:s.value})});
    if(r.status===401){ clearAdmin(); return; }
    if(!r.ok) alert('Não foi possível salvar a situação.');
    loadLgpdRequests();
  });
}
function stat(sel,msg,ok){const e=$(sel);e.textContent=msg;e.className=ok?'success':'error'}

/* ============ Chapa de produção (DTF gang sheet) ============ */
const GANG_SCALE=6.5; // px por cm na tela (a exportação final usa o DPI de verdade) — só afeta o zoom visual, a chapa continua com o tamanho real em cm
let gangItems=[];   // {id, img, url, name, wCm, hCm, qty}
let gangPieces=[];  // instâncias já posicionadas: {itemId,img,wCm,hCm,xCm,yCm,angle,flipX,flipY}
let gangHeightCm=20;
let gangDrag=null;
let gangSelected=null;       // única peça selecionada (controla os handles de girar/esticar)
let gangSelectedSet=new Set(); // seleção múltipla (shift+clique / quadrante)
let gangAnchor=null;         // âncora do shift+clique
let gangMarquee=null;        // quadrante sendo arrastado pra selecionar
const gangCanvas=$('#gangCanvas'), gctx=gangCanvas.getContext('2d');
function setGangSelection(pieces){
  gangSelectedSet=new Set(pieces);
  gangSelected=gangSelectedSet.size===1 ? [...gangSelectedSet][0] : null;
  updateGangPieceButtons();
}
function piecesInRect(x1,y1,x2,y2){
  const rx1=Math.min(x1,x2), rx2=Math.max(x1,x2), ry1=Math.min(y1,y2), ry2=Math.max(y1,y2);
  return gangPieces.filter(p=>p.xCm<rx2 && p.xCm+p.wCm>rx1 && p.yCm<ry2 && p.yCm+p.hCm>ry1);
}

function sheetWidthCm(t=sheetType()){return t==='DTF_UV'?Number(CONFIG.dtf_uv_sheet_width_cm)||29:Number(CONFIG.dtf_sheet_width_cm)||58.5}
function sheetMinHeightCm(t=sheetType()){return t==='DTF_UV'?Number(CONFIG.dtf_uv_sheet_min_height_cm)||100:Number(CONFIG.dtf_sheet_min_height_cm)||200}

// Chapa: a arte pode ir até a borda do rolo (largura útil = rolo inteiro: 58,5
// no Têxtil, 29 no UV), 0,6 cm de folga em cima e embaixo e 0,6 cm entre as artes.
const GANG_EDGE_X=0, GANG_EDGE=0.6, GANG_GAP=0.6;
function onGangUpload(e){
  const f=e.target.files[0];
  if(f) handleGangFile(f);
}
/* PDF e TIFF: o navegador não mostra sozinho. Os leitores (pdf.js e UTIF)
   só são baixados quando o cliente escolhe um arquivo desses. O arquivo
   original vai junto no pedido; a produção usa ele, não a prévia. */
const GANG_LIBS={
  pdf:['https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'],
  tiff:['https://cdnjs.cloudflare.com/ajax/libs/pako/1.0.11/pako.min.js','https://cdn.jsdelivr.net/npm/utif@3.1.0/UTIF.min.js']
};
const gangLibLoads={};
function loadScriptOnce(src){
  return new Promise((res,rej)=>{const s=document.createElement('script');s.src=src;s.onload=res;
    s.onerror=()=>{s.remove();rej(new Error('Não foi possível abrir esse tipo de arquivo agora. Confira sua internet e tente de novo.'))};
    document.head.appendChild(s);});
}
function needGangLib(kind){
  if(!gangLibLoads[kind]) gangLibLoads[kind]=(async()=>{for(const u of GANG_LIBS[kind]) await loadScriptOnce(u);})()
    .catch(e=>{delete gangLibLoads[kind];throw e;});
  return gangLibLoads[kind];
}
function gangFileKind(f){
  const n=(f.name||'').toLowerCase();
  if(f.type==='application/pdf'||n.endsWith('.pdf')) return 'pdf';
  if(f.type==='image/tiff'||/\.tiff?$/.test(n)) return 'tiff';
  if(/^image\/(png|jpeg|webp)$/.test(f.type)||/\.(png|jpe?g|webp)$/.test(n)) return 'png';
  return null;
}
const canvasToURL=c=>new Promise((res,rej)=>c.toBlob(b=>b?res(URL.createObjectURL(b)):rej(new Error('Arquivo grande demais para mostrar.')),'image/png'));
async function pdfPreview(f){
  await needGangLib('pdf');
  pdfjsLib.GlobalWorkerOptions.workerSrc='https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  const doc=await pdfjsLib.getDocument({data:new Uint8Array(await f.arrayBuffer())}).promise;
  const page=await doc.getPage(1), base=page.getViewport({scale:1});
  // Prévia em até ~4000 px no lado maior (a produção usa o PDF original, em vetor).
  const scale=Math.min(300/72, 4000/Math.max(base.width,base.height));
  const vp=page.getViewport({scale}), c=document.createElement('canvas');
  c.width=Math.max(1,Math.round(vp.width)); c.height=Math.max(1,Math.round(vp.height));
  await page.render({canvasContext:c.getContext('2d'),viewport:vp,background:'rgba(0,0,0,0)'}).promise;
  doc.destroy();
  return {url:await canvasToURL(c), widthCm:base.width/72*2.54};
}
// PDF é vetor: na hora de gerar a chapa, desenha de novo na resolução exata da
// impressão (a prévia do editor tem no máximo ~4000 px e sairia borrada grande).
async function pdfRenderAt(f,pxW){
  await needGangLib('pdf');
  const doc=await pdfjsLib.getDocument({data:new Uint8Array(await f.arrayBuffer())}).promise;
  const page=await doc.getPage(1), base=page.getViewport({scale:1});
  let scale=pxW/base.width;
  scale=Math.min(scale,14000/Math.max(base.width,base.height)); // teto de memória
  const vp=page.getViewport({scale}), c=document.createElement('canvas');
  c.width=Math.max(1,Math.round(vp.width)); c.height=Math.max(1,Math.round(vp.height));
  await page.render({canvasContext:c.getContext('2d'),viewport:vp,background:'rgba(0,0,0,0)'}).promise;
  doc.destroy();
  return c;
}
async function tiffPreview(f){
  await needGangLib('tiff');
  const buf=await f.arrayBuffer(), ifds=UTIF.decode(buf), ifd=ifds[0];
  if(!ifd) throw new Error('Esse TIFF não tem imagem.');
  UTIF.decodeImage(buf,ifd);
  const rgba=UTIF.toRGBA8(ifd), c=document.createElement('canvas');
  c.width=ifd.width; c.height=ifd.height;
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer,rgba.byteOffset,rgba.length),ifd.width,ifd.height),0,0);
  // Tamanho físico gravado no arquivo (XResolution, em dpi), quando existe.
  const xr=Array.isArray(ifd.t282)?Number(ifd.t282[0]):Number(ifd.t282), unit=ifd.t296?Number(ifd.t296[0]):2;
  const dpi=xr>0?(unit===3?xr*2.54:xr):0;
  return {url:await canvasToURL(c), widthCm:dpi>=72?ifd.width/dpi*2.54:0};
}
async function handleGangFile(f){
  const kind=gangFileKind(f);
  if(!kind) return stat('#gangAddStatus','Use PNG, PDF, TIFF, JPG ou WEBP.',false);
  if(kind==='png') return handleGangImageURL(URL.createObjectURL(f), f.name, null, {file:f,kind,dpi:await artDpi(f)});
  stat('#gangAddStatus',`Abrindo o ${kind.toUpperCase()}...`,true);
  try{
    const p=kind==='pdf'?await pdfPreview(f):await tiffPreview(f);
    handleGangImageURL(p.url, f.name, null, {file:f,kind,widthCm:p.widthCm});
  }catch(e){ console.error(e); stat('#gangAddStatus',e.message||'Não foi possível abrir esse arquivo.',false); }
}
let gangPendingSource=null; // {file, kind, widthCm} do arquivo que o cliente escolheu
// Esvazia a caixa "Sua imagem" (depois de adicionar, ou na lixeira para escolher outra).
function clearGangPending(){
  gangPendingImg=null; gangPendingSource=null;
  $('#gangUpload').value=''; $('#gangWidthCm').value=''; $('#gangHeightCm').value='';
  ['ratio','pendingUrl','pendingName','pendingPremium'].forEach(k=>delete $('#gangWidthCm').dataset[k]);
  $('#gangDrop').classList.remove('has-file');
  $('#gangDropImg').src=''; $('#gangDropName').textContent='';
}
/* Margem transparente em volta da arte (comum em PNG exportado com a prancheta
   inteira) vira espaço sobrando na chapa. Ao carregar, a arte é recortada até
   onde tem pixel visível; a medida em cm passa a ser só da parte impressa.
   Devolve null quando não há o que cortar. crop = fração da imagem original
   (o PDF é redesenhado em alta na hora de gerar a chapa e recortado igual). */
async function trimTransparent(img){
  const W=img.naturalWidth||img.width, H=img.naturalHeight||img.height;
  if(!W||!H) return null;
  const k=Math.min(1,1500/Math.max(W,H)), w=Math.max(1,Math.round(W*k)), h=Math.max(1,Math.round(H*k));
  const c=document.createElement('canvas'); c.width=w; c.height=h;
  const cx=c.getContext('2d',{willReadFrequently:true}); cx.drawImage(img,0,0,w,h);
  let d; try{ d=cx.getImageData(0,0,w,h).data; }catch{ return null; }
  let minX=w,minY=h,maxX=-1,maxY=-1;
  for(let y=0;y<h;y++){ const row=y*w*4;
    for(let x=0;x<w;x++) if(d[row+x*4+3]>8){ if(x<minX)minX=x; if(x>maxX)maxX=x; if(y<minY)minY=y; if(y>maxY)maxY=y; } }
  if(maxX<0) return null; // toda transparente
  minX=Math.max(0,minX-1); minY=Math.max(0,minY-1); maxX=Math.min(w-1,maxX+1); maxY=Math.min(h-1,maxY+1);
  const sx=Math.floor(minX/w*W), sy=Math.floor(minY/h*H);
  const sw=Math.min(W-sx,Math.ceil((maxX+1)/w*W)-sx), sh=Math.min(H-sy,Math.ceil((maxY+1)/h*H)-sy);
  if(sw>=W*0.995&&sh>=H*0.995) return null; // já está justa
  const out=document.createElement('canvas'); out.width=sw; out.height=sh;
  out.getContext('2d').drawImage(img,sx,sy,sw,sh,0,0,sw,sh);
  const url=await canvasToURL(out); out.width=out.height=0;
  const cut=await new Promise((res,rej)=>{const i=new Image(); i.onload=()=>res(i); i.onerror=rej; i.src=url;});
  return {img:cut,url,crop:{x:sx/W,y:sy/H,w:sw/W,h:sh/H}};
}
function cropCanvas(src,c){
  const sx=Math.round(c.x*src.width), sy=Math.round(c.y*src.height);
  const sw=Math.max(1,Math.min(src.width-sx,Math.round(c.w*src.width))), sh=Math.max(1,Math.min(src.height-sy,Math.round(c.h*src.height)));
  const out=document.createElement('canvas'); out.width=sw; out.height=sh;
  out.getContext('2d').drawImage(src,sx,sy,sw,sh,0,0,sw,sh);
  return out;
}
function handleGangImageURL(url,name,premiumId=null,source=null){
  const raw=new Image();
  raw.crossOrigin='anonymous';
  raw.onload=async()=>{
    const t=await trimTransparent(raw).catch(()=>null);
    const img=t?t.img:raw, crop=t?t.crop:null;
    if(t) url=t.url;
    gangPendingSource=source||crop?{...(source||{}),crop}:null;
    $('#gangWidthCm').dataset.ratio=String(img.height/img.width);
    // Largura real do arquivo (cm gravado no PDF/TIFF ou pixels ÷ dpi), até a largura útil do rolo.
    const wcm=source?(source.widthCm?source.widthCm*(crop?crop.w:1):(source.dpi?img.width/source.dpi*2.54:0)):0;
    const natural=wcm>=1?Math.min(Number(wcm.toFixed(1)),gangMaxW()):0;
    if(natural) $('#gangWidthCm').value=natural;
    else if(!$('#gangWidthCm').value)$('#gangWidthCm').value=18;
    $('#gangWidthCm').dataset.pendingUrl=url;
    $('#gangWidthCm').dataset.pendingName=name;
    $('#gangWidthCm').dataset.pendingPremium=premiumId||'';
    gangPendingImg=img;
    updateGangHeightPreview();
    $('#gangDropImg').src=url;
    $('#gangDropName').textContent=name;
    $('#gangDrop').classList.add('has-file');
    stat('#gangAddStatus',crop?'Imagem carregada, sem a margem transparente em volta — confira a largura e clique em Adicionar.':'Imagem carregada — confira a largura e clique em Adicionar.',true);
  };
  raw.onerror=()=>stat('#gangAddStatus','Não foi possível carregar essa imagem.',false);
  raw.src=url;
}
async function useGangCatalog(id){
  const a=artworks.find(x=>x.id===id);
  if(a) handleGangImageURL(a.preview_url, a.name);
}
async function generateGangAI(){
  const prompt=$('#gangAiPrompt').value.trim();
  if(!prompt)return;
  if(!currentCustomer){$('#gangAiStatus').textContent='Entre na sua conta para gerar com IA.';return openAuthModal()}
  const btn=$('#gangGenerateAI');btn.disabled=true; // cada clique é uma geração paga
  $('#gangAiStatus').textContent='Gerando...';
  try{
    const d=await requestAI(prompt);
    handleGangImageURL(d.url,'Arte IA');
    $('#gangAiStatus').textContent=`Gerada com ${d.model}`;
  }catch(e){ $('#gangAiStatus').textContent=e.message; }
  finally{ btn.disabled=false; }
}
let gangPendingImg=null;
function updateGangHeightPreview(){
  const ratio=Number($('#gangWidthCm').dataset.ratio||0);
  const w=Number($('#gangWidthCm').value)||0;
  $('#gangHeightCm').value = ratio&&w ? (w*ratio).toFixed(1) : '';
}
function addGangImage(){
  if(!gangPendingImg)return stat('#gangAddStatus','Selecione uma imagem primeiro.',false);
  const wCm=Number($('#gangWidthCm').value);
  if(!wCm||wCm<=0)return stat('#gangAddStatus','Informe a largura.',false);
  const ratio=Number($('#gangWidthCm').dataset.ratio||(gangPendingImg.height/gangPendingImg.width));
  const hCm=Number((wCm*ratio).toFixed(2));
  const maxW=gangMaxW(); // largura do rolo menos a margem dos dois lados
  if(wCm>maxW && hCm>maxW) return stat('#gangAddStatus',`A imagem não cabe na largura da chapa (máx. ${fmtCm(maxW)} cm).`,false);
  const qty=Math.max(1,Math.floor(Number($('#gangQty').value))||1);
  const newItem={
    id:crypto.randomUUID(), img:gangPendingImg,
    url:$('#gangWidthCm').dataset.pendingUrl,
    name:$('#gangWidthCm').dataset.pendingName||'Sem título',
    premiumId:$('#gangWidthCm').dataset.pendingPremium||null,
    wCm, hCm, qty,
    file:gangPendingSource?gangPendingSource.file||null:null,
    kind:gangPendingSource?.kind||'png',
    crop:gangPendingSource?.crop||null
  };
  gangItems.push(newItem);
  clearGangPending(); $('#gangQty').value=1;
  stat('#gangAddStatus','Imagem adicionada à chapa.',true);
  renderGangList();
  appendGangPieces(newItem);
  renderGangCanvas();
  updatePrice();
}
/* Nova imagem sempre entra no final da fila (embaixo das já colocadas),
   sem reorganizar o que o cliente já posicionou/girou/esticou. */
function appendGangPieces(it){
  const width=sheetWidthCm(), E=GANG_EDGE_X, G=GANG_GAP;
  const startY=gangPieces.length?gangPieces.reduce((m,p)=>Math.max(m,p.yCm+p.hCm),0)+G:GANG_EDGE;
  let x=E, y=startY, shelfH=0;
  // Mais larga que o rolo: entra deitada (igual ao packGangSheet).
  let w=it.wCm, h=it.hCm, angle=0;
  if(w>width-2*E && h<=width-2*E){ [w,h]=[h,w]; angle=90; }
  for(let i=0;i<it.qty;i++){
    if(x+w > width-E+1e-6){ y+=shelfH+G; x=E; shelfH=0; }
    gangPieces.push({itemId:it.id,img:it.img,wCm:w,hCm:h,xCm:x,yCm:y,angle,flipX:false,flipY:false});
    x+=w+G; shelfH=Math.max(shelfH,h);
  }
  recalcGangCanvasHeight();
}
/* Resolução real da arte no tamanho escolhido: pixels do arquivo ÷ polegadas.
   Abaixo de 150 dpi a impressão pode sair pixelada; abaixo de 100, quase certo.
   PDF é vetor (não perde qualidade): não avisa. */
const DPI_WARN=150, DPI_LOW=120, DPI_BAD=100;
// Três faixas, cada uma com a sua mensagem e cor.
const DPI_MSG={soft:'Pode perder detalhes finos',warn:'Pode sair pixelada',bad:'Pode sair pixelada'};
const DPI_COLOR={soft:'#c9a400',warn:'#e67e22',bad:'#d63031'};
function itemDpi(it){
  if(it.kind==='pdf') return null;
  const px=it.img&&(it.img.naturalWidth||it.img.width);
  return px&&it.wCm?Math.round(px/(it.wCm/2.54)):null;
}
function dpiLevel(it){const d=itemDpi(it);return d==null?'':d<DPI_BAD?'bad':d<DPI_LOW?'warn':d<DPI_WARN?'soft':''}
// Aproveitamento: área coberta por arte ÷ área da chapa até a última peça.
function updateGangUsage(){
  const el=$('#gangUsage'); if(!el) return;
  if(!gangPieces.length){ el.hidden=true; return; }
  const used=Math.max(...gangPieces.map(p=>p.yCm+p.hCm))+GANG_EDGE;
  const art=gangPieces.reduce((a,p)=>a+p.wCm*p.hCm,0);
  const pct=Math.min(100,Math.round(art/(sheetWidthCm()*used)*100));
  el.hidden=false;
  el.className='gang-usage '+(pct>=75?'good':pct>=50?'ok':'low');
  el.innerHTML=`Aproveitamento <b>${pct}%</b> · ${fmtCm(used/100).replace(/,0$/,'')} m`;
}
/* Lista "Imagens": cada arte com a medida (largura × altura) e a quantidade.
   A medida é a mesma da chapa: esticar uma peça na chapa muda a medida da arte
   (e de todas as cópias dela), e mudar aqui muda as peças na chapa. */
const r1=v=>Math.round(Number(v)*10)/10;
const gangMaxW=()=>sheetWidthCm()-2*GANG_EDGE_X; // largura útil = largura do rolo
function pieceUnrotated(p){ const odd=(p.angle||0)%180===90; return odd?{w:p.hCm,h:p.wCm}:{w:p.wCm,h:p.hCm}; }
function applyItemSizeToPieces(it,except){
  gangPieces.filter(o=>o.itemId===it.id&&o!==except).forEach(o=>{
    const odd=(o.angle||0)%180===90;
    o.wCm=odd?it.hCm:it.wCm; o.hCm=odd?it.wCm:it.hCm;
    clampGangPiece(o);
  });
}
// Depois de esticar uma peça na chapa: a arte passa a ter essa medida.
function syncGangItemFromPiece(p){
  const it=p&&gangItems.find(x=>x.id===p.itemId);
  if(!it) return;
  const s=pieceUnrotated(p);
  it.wCm=r1(s.w); it.hCm=r1(s.h);
  applyItemSizeToPieces(it,p);
  recalcGangCanvasHeight();
  renderGangList();
}
function setGangItemSize(it,dim,value){
  let v=Number(String(value).replace(',','.'));
  if(!(v>0)) return renderGangList();
  const ratio=it.hCm/it.wCm;
  let w=dim==='w'?v:v/ratio;
  w=Math.min(Math.max(w,1),gangMaxW());
  it.wCm=r1(w); it.hCm=r1(w*ratio);
  applyItemSizeToPieces(it,null);
  renderGangList(); autoArrangeGang(true,false);
}
function setGangItemQty(it,qty){
  it.qty=Math.max(1,Math.min(999,Math.floor(Number(qty))||1));
  renderGangList(); autoArrangeGang(true,false); // mantém o lado (em pé/deitada) que o cliente escolheu
}
function renderGangList(){
  $('#gangCount').textContent=gangItems.length;
  $('#gangList').innerHTML=gangItems.map(it=>`
    <div class="gl-item" data-item="${it.id}">
      <div class="gl-top">
        <img src="${it.url}" alt="">
        <div class="gl-name"><b title="${esc(it.name)}">${esc(it.name)}</b><small>${fmtCm(it.wCm)} × ${fmtCm(it.hCm)} cm · ${it.qty} ${it.qty===1?'peça':'peças'}</small>${dpiLevel(it)?`<small class="gl-dpi ${dpiLevel(it)}" title="A arte tem poucos pixels para esse tamanho. Diminua a largura ou use um arquivo com mais resolução.">⚠ ${itemDpi(it)} dpi · ${DPI_MSG[dpiLevel(it)]}</small>`:''}</div>
        <button type="button" class="gl-del" data-del="${it.id}" title="Remover" aria-label="Remover ${esc(it.name)}">🗑</button>
      </div>
      <div class="gl-controls">
        <div class="gl-size">
          <label><span>Largura</span><input type="number" min="1" step="0.5" value="${r1(it.wCm)}" data-gl-w="${it.id}" aria-label="Largura em cm de ${esc(it.name)}"></label>
          <span class="gl-x" aria-hidden="true">×</span>
          <label><span>Altura</span><input type="number" min="1" step="0.5" value="${r1(it.hCm)}" data-gl-h="${it.id}" aria-label="Altura em cm de ${esc(it.name)}"></label>
          <span class="gl-unit">cm</span>
        </div>
        <div class="gl-qty" role="group" aria-label="Quantidade de ${esc(it.name)}">
          <span>Qtd</span>
          <button type="button" data-q="${it.id}:-1" aria-label="Menos uma">−</button>
          <input type="number" min="1" value="${it.qty}" data-qty="${it.id}" aria-label="Quantidade">
          <button type="button" data-q="${it.id}:1" aria-label="Mais uma">+</button>
        </div>
      </div>
    </div>
  `).join('') || '<p class="gl-empty">Nenhuma imagem adicionada.</p>';
  const item=id=>gangItems.find(x=>x.id===id);
  $$('#gangList [data-gl-w]').forEach(inp=>inp.onchange=()=>{const it=item(inp.dataset.glW); if(it) setGangItemSize(it,'w',inp.value)});
  $$('#gangList [data-gl-h]').forEach(inp=>inp.onchange=()=>{const it=item(inp.dataset.glH); if(it) setGangItemSize(it,'h',inp.value)});
  $$('#gangList [data-qty]').forEach(inp=>inp.onchange=()=>{const it=item(inp.dataset.qty); if(it) setGangItemQty(it,inp.value)});
  $$('#gangList [data-q]').forEach(b=>b.onclick=()=>{const [id,d]=b.dataset.q.split(':'), it=item(id); if(it) setGangItemQty(it,it.qty+Number(d))});
  $$('#gangList [data-del]').forEach(b=>b.onclick=()=>{
    gangItems=gangItems.filter(x=>x.id!==b.dataset.del);
    renderGangList(); autoArrangeGang(true);
  });
}

/* Encaixe automático das peças na chapa (MaxRects, "mais embaixo e mais à
   esquerda"): cada peça vai no buraco livre mais alto possível, inclusive ao
   lado e embaixo das outras, e pode deitar (90°) quando isso economiza chapa.
   Testa algumas ordens (mais alta, maior área, maior lado...) e fica com a
   que der a chapa mais curta. rotate=false mantém todas em pé. */
function packPieces(list,W,gap,rotate,edge=GANG_EDGE_X,top=GANG_EDGE){
  // Origem em (margem,margem); cada peça leva o espaço entre artes à direita e
  // embaixo (a área tem esse espaço a mais pra última da linha encostar na margem).
  const U=W-2*edge, BW=U+gap;
  let free=[{x:0,y:0,w:BW,h:1e7}], placed=[];
  const fits=(f,w,h)=>w<=f.w+1e-6&&h<=f.h+1e-6;
  for(const p of list){
    const opts=[[p.wCm,p.hCm,0]];
    if(rotate||p.wCm>U+1e-6) opts.push([p.hCm,p.wCm,90]);
    let best=null;
    for(const [w0,h0,angle] of opts){
      if(angle===0&&p.wCm>U+1e-6&&opts.length>1) continue; // não cabe em pé
      const w=Math.min(w0,U)+gap, h=h0+gap;
      for(const f of free){
        if(!fits(f,w,h)) continue;
        const score=[f.y+h,f.x];
        if(!best||score[0]<best.score[0]-1e-6||(Math.abs(score[0]-best.score[0])<1e-6&&score[1]<best.score[1]))
          best={x:f.x,y:f.y,w,h,angle,score};
      }
    }
    if(!best) return null;
    placed.push({...p,xCm:best.x+edge,yCm:best.y+top,wCm:best.w-gap,hCm:best.h-gap,angle:((p.baseAngle||0)+best.angle)%180});
    // Corta os espaços livres que a peça ocupou (MaxRects).
    const r=best, next=[];
    for(const f of free){
      if(r.x>=f.x+f.w||r.x+r.w<=f.x||r.y>=f.y+f.h||r.y+r.h<=f.y){ next.push(f); continue; }
      if(r.x>f.x) next.push({x:f.x,y:f.y,w:r.x-f.x,h:f.h});
      if(r.x+r.w<f.x+f.w) next.push({x:r.x+r.w,y:f.y,w:f.x+f.w-(r.x+r.w),h:f.h});
      if(r.y>f.y) next.push({x:f.x,y:f.y,w:f.w,h:r.y-f.y});
      if(r.y+r.h<f.y+f.h) next.push({x:f.x,y:r.y+r.h,w:f.w,h:f.y+f.h-(r.y+r.h)});
    }
    free=next.filter((a,ai)=>a.w>1e-6&&a.h>1e-6&&!next.some((b,bi)=>bi!==ai&&
      a.x>=b.x-1e-9&&a.y>=b.y-1e-9&&a.x+a.w<=b.x+b.w+1e-9&&a.y+a.h<=b.y+b.h+1e-9&&(bi<ai||!(b.x>=a.x-1e-9&&b.y>=a.y-1e-9&&b.x+b.w<=a.x+a.w+1e-9&&b.y+b.h<=a.y+a.h+1e-9))));
  }
  return placed;
}
// O jeito antigo (prateleiras): reserva para chapas com muitas peças.
function packShelves(pieces,width,gap,edge=GANG_EDGE_X,top=GANG_EDGE){
  pieces=[...pieces].sort((a,b)=>b.hCm-a.hCm);
  let x=edge, y=top, shelfH=0;
  return pieces.map(p=>{
    let w=p.wCm, h=p.hCm, angle=0;
    if(w>width-2*edge && h<=width-2*edge){ [w,h]=[h,w]; angle=90; }
    if(x+w > width-edge+1e-6){ y+=shelfH+gap; x=edge; shelfH=0; }
    w=Math.min(w,width-2*edge);
    const out={...p, xCm:x, yCm:y, wCm:w, hCm:h, angle:((p.baseAngle||0)+angle)%180};
    x+=w+gap; shelfH=Math.max(shelfH,h);
    return out;
  });
}
/* Cada arte pode ir toda em pé ou toda deitada. Escolher peça por peça
   ("a que fica mais embaixo agora") às vezes deita todas e empilha numa coluna
   só, sobrando a lateral vazia: 34x27 deitada uma embaixo da outra, quando em
   pé (27 de largura) cabem duas lado a lado. Por isso o Automático testa as
   combinações de cada arte em pé/deitada (até 5 artes diferentes = 32
   combinações), além do encaixe peça por peça, e fica com a chapa mais curta. */
function gangPiecesFor(mask){
  const out=[];
  gangItems.forEach((it,i)=>{
    const r=((mask>>i)&1)^(it.rot===90?1:0); // it.rot: o lado que o cliente escolheu ao girar
    for(let k=0;k<it.qty;k++) out.push({itemId:it.id,img:it.img,wCm:r?it.hCm:it.wCm,hCm:r?it.wCm:it.hCm,baseAngle:r?90:0,flipX:false,flipY:false});
  });
  return out;
}
function packGangSheet(rotate=true){
  const width=sheetWidthCm(), gap=GANG_GAP;
  const pieces=gangPiecesFor(0);
  const bottom=pl=>pl.reduce((m,p)=>Math.max(m,p.yCm+p.hCm),0);
  let best=packShelves(pieces,width,gap);
  if(pieces.length<=250){
    const orders=[
      (a,b)=>b.hCm-a.hCm||b.wCm-a.wCm,
      (a,b)=>b.wCm*b.hCm-a.wCm*a.hCm,
      (a,b)=>Math.max(b.wCm,b.hCm)-Math.max(a.wCm,a.hCm),
      (a,b)=>b.wCm-a.wCm||b.hCm-a.hCm,
    ];
    const n=gangItems.length, all=(1<<Math.min(n,30))-1;
    // Reorganizar: tudo como está. Automático: todas as combinações em pé/deitada
    // (com muitas artes ou peças, só "todas em pé" e "todas deitadas").
    const masks=!rotate?[0]:(n<=5&&pieces.length<=150)?[...Array(1<<n).keys()]:[0,all];
    const tries=masks.map(m=>[m,false]);
    if(rotate) tries.push([0,true]); // peça por peça, girando quando ajuda
    for(const [mask,rot] of tries){
      const list=mask?gangPiecesFor(mask):pieces;
      for(const o of orders){
        const pl=packPieces([...list].sort(o),width,gap,rot);
        if(pl&&bottom(pl)<bottom(best)-1e-6) best=pl;
      }
    }
  }
  return {placed:best, totalH:Math.max(bottom(best)+GANG_EDGE, sheetMinHeightCm())};
}
function autoArrangeGang(rerender,rotate=true){
  const {placed,totalH}=packGangSheet(rotate);
  gangPieces=placed; gangHeightCm=totalH;
  // Automático pode deitar artes: o lado escolhido passa a ser o da maioria das cópias.
  if(rotate) gangItems.forEach(it=>{ const ps=placed.filter(p=>p.itemId===it.id);
    if(ps.length) it.rot=ps.filter(p=>(p.angle||0)%180===90).length*2>ps.length?90:0; });
  gangAnchor=null; setGangSelection([]);
  if(rerender) renderGangCanvas();
  updatePrice();
}
function clampGangPiece(p){
  const width=sheetWidthCm();
  p.xCm=Math.min(Math.max(0,p.xCm), Math.max(0,width-p.wCm));
  p.yCm=Math.max(0,p.yCm);
}
function recalcGangCanvasHeight(){
  const maxBottom=gangPieces.reduce((m,p)=>Math.max(m,p.yCm+p.hCm),0);
  gangHeightCm=Math.max(sheetMinHeightCm(), maxBottom+GANG_EDGE);
}
/* Girar alterna entre em pé e deitada (90°), nunca de cabeça pra baixo. O canto
   de cima à esquerda fica no lugar e, se a peça não foi mexida, girar de novo
   volta exatamente para onde estava (antes ela ia descendo a cada giro).
   A arte guarda o lado escolhido (it.rot): mudar a quantidade ou reorganizar
   mantém as cópias deitadas. */
function rotateGangPiece(p,remember=true){
  const u=p._rotUndo;
  if(u&&u.after.x===p.xCm&&u.after.y===p.yCm&&u.after.angle===(p.angle||0)){
    [p.wCm,p.hCm]=[p.hCm,p.wCm]; p.angle=u.before.angle; p.xCm=u.before.x; p.yCm=u.before.y; p._rotUndo=null;
  }else{
    const before={x:p.xCm,y:p.yCm,angle:p.angle||0};
    [p.wCm,p.hCm]=[p.hCm,p.wCm];
    p.angle=((p.angle||0)+90)%180;
    clampGangPiece(p);
    p._rotUndo={before,after:{x:p.xCm,y:p.yCm,angle:p.angle}};
  }
  const it=gangItems.find(x=>x.id===p.itemId);
  if(it&&remember) it.rot=p.angle%180;
}
// Botão Girar: uma peça gira no lugar; várias selecionadas giram juntas e a
// chapa é reorganizada para elas caberem (sem sobrepor).
function rotateGangSelection(){
  const sel=[...gangSelectedSet];
  if(!sel.length) return;
  if(sel.length===1){ rotateGangPiece(sel[0]); recalcGangCanvasHeight(); renderGangCanvas(); updatePrice(); return; }
  // Todas para o mesmo lado: se a maioria está em pé, deita todas; senão, põe em pé.
  const target=sel.filter(p=>(p.angle||0)%180===90).length*2<sel.length?90:0;
  new Set(sel.map(p=>p.itemId)).forEach(id=>{ const it=gangItems.find(x=>x.id===id); if(it) it.rot=target; });
  autoArrangeGang(true,false);
  setGangSelection(gangPieces.filter(p=>sel.some(o=>o.itemId===p.itemId)));
  renderGangCanvas();
}
function updateGangPieceButtons(){
  const has=!!gangSelected, any=gangSelectedSet.size>0;
  $('#gangRotatePiece').disabled=!any;
  $('#gangFlipHBtn').disabled=!any;
  $('#gangFlipVBtn').disabled=!any;
}
// Premium ativo: desconto no metro do DTF (o servidor confere e cobra igual).
const premiumDtfOff=()=>hasPremium()&&!vipPricePerM()?Number(CONFIG.premium_dtf_discount)||0:0;
// Cliente VIP: preço do metro combinado (vale no lugar do normal e do desconto Premium).
function vipPricePerM(t=sheetType()){const v=currentCustomer?.vip; return v?Number(t==='DTF_UV'?v.uv:v.dtf)||0:0}
function calcGangTotal(){
  if(!CONFIG||!gangPieces.length)return 0; // chapa vazia não tem preço (antes já mostrava o mínimo de 2 m)
  const meters=(gangHeightCm||0)/100;
  const vip=vipPricePerM();
  if(vip) return Math.max(meters,0.1)*vip;
  const pr=CONFIG.pricing||{}, pricePerM=Number(sheetType()==='DTF_UV'?pr.dtf_uv_price_per_m:pr.dtf_price_per_m)||50; // um preço só por metro
  return Math.max(meters,0.1)*pricePerM*(1-premiumDtfOff()/100);
}
function renderGangRulers(){
  const width=sheetWidthCm();
  $('#gangAreaLabel').textContent=`ÁREA DE IMPRESSÃO — ${width}CM × ${gangHeightCm.toFixed(0)}CM`;
  const top=$('#gangRulerTop'), left=$('#gangRulerLeft');
  top.style.width=(width*GANG_SCALE)+'px'; top.innerHTML='';
  for(let c=0;c<=width;c+=10){const m=document.createElement('div');m.className='ruler-mark';m.style.left=(c*GANG_SCALE)+'px';m.textContent=c;top.appendChild(m);}
  left.style.height=(gangHeightCm*GANG_SCALE)+'px'; left.innerHTML='';
  for(let c=0;c<=gangHeightCm;c+=10){const m=document.createElement('div');m.className='ruler-mark';m.style.top=(c*GANG_SCALE)+'px';m.textContent=c;left.appendChild(m);}
}
function pieceOverlaps(a,b){
  return a.xCm < b.xCm+b.wCm && a.xCm+a.wCm > b.xCm && a.yCm < b.yCm+b.hCm && a.yCm+a.hCm > b.yCm;
}
function renderGangCanvas(){
  const width=sheetWidthCm();
  gangCanvas.width=Math.round(width*GANG_SCALE);
  gangCanvas.height=Math.round(Math.max(gangHeightCm,10)*GANG_SCALE);
  renderGangRulers();
  gctx.clearRect(0,0,gangCanvas.width,gangCanvas.height);
  gangPieces.forEach((p,i)=>{
    const x=p.xCm*GANG_SCALE, y=p.yCm*GANG_SCALE, w=p.wCm*GANG_SCALE, h=p.hCm*GANG_SCALE;
    const angle=p.angle||0, odd=angle%180===90;
    gctx.save();
    gctx.translate(x+w/2,y+h/2);
    if(angle) gctx.rotate(angle*Math.PI/180);
    if(p.flipX) gctx.scale(-1,1);
    if(p.flipY) gctx.scale(1,-1);
    const dw=odd?h:w, dh=odd?w:h;
    gctx.drawImage(p.img,-dw/2,-dh/2,dw,dh);
    gctx.restore();
    const colliding=gangPieces.some((o,j)=>j!==i&&pieceOverlaps(p,o));
    const isSelected=gangSelectedSet.has(p);
    gctx.strokeStyle = colliding ? '#e23c3c' : isSelected ? '#9b59b6' : (odd?'#12a06b':'#6a6ad1');
    gctx.setLineDash(colliding||isSelected?[]:[5,3]);
    gctx.lineWidth = isSelected?3:2;
    gctx.strokeRect(x,y,w,h);
    drawDimBadge(gctx, p.wCm.toFixed(1)+'cm', x+w/2, y+7, false);
    drawDimBadge(gctx, p.hCm.toFixed(1)+'cm', x+7, y+h/2, true);
    const it=gangItems.find(g=>g.id===p.itemId), lvl=it&&dpiLevel(it);
    if(lvl){ // aviso de baixa resolução no canto da peça
      gctx.save(); gctx.font='bold 10px Arial';
      const t=`⚠ ${itemDpi(it)} dpi`, tw=gctx.measureText(t).width+8;
      gctx.fillStyle=DPI_COLOR[lvl];
      gctx.fillRect(x+w-tw-3,y+h-17,tw,14);
      gctx.fillStyle='#fff'; gctx.textBaseline='middle'; gctx.fillText(t,x+w-tw+1,y+h-10);
      gctx.restore();
    }
  });
  updateGangUsage();
  if(gangMarquee){
    const x1=gangMarquee.x1*GANG_SCALE, y1=gangMarquee.y1*GANG_SCALE, x2=gangMarquee.x2*GANG_SCALE, y2=gangMarquee.y2*GANG_SCALE;
    gctx.save();
    gctx.fillStyle='rgba(155,89,182,.15)';
    gctx.strokeStyle='#9b59b6';
    gctx.lineWidth=1.5;
    gctx.setLineDash([4,3]);
    gctx.fillRect(Math.min(x1,x2),Math.min(y1,y2),Math.abs(x2-x1),Math.abs(y2-y1));
    gctx.strokeRect(Math.min(x1,x2),Math.min(y1,y2),Math.abs(x2-x1),Math.abs(y2-y1));
    gctx.restore();
  }
  positionGangHandles();
}
function drawDimBadge(context, text, cx, cy, vertical){
  context.save();
  context.translate(cx,cy);
  if(vertical) context.rotate(-Math.PI/2);
  context.font='9px Arial';
  const tw=context.measureText(text).width;
  const padX=3, padY=1.5, bw=tw+padX*2, bh=9+padY*2;
  context.fillStyle='rgba(5,5,5,.72)';
  if(context.roundRect){ context.beginPath(); context.roundRect(-bw/2,-bh/2,bw,bh,3); context.fill(); }
  else context.fillRect(-bw/2,-bh/2,bw,bh);
  context.fillStyle='#fff';
  context.textAlign='center';
  context.textBaseline='middle';
  context.fillText(text,0,0.5);
  context.restore();
}
function positionGangHandles(){
  const wrap=$('#gangHandles');
  if(!gangSelected){ wrap.hidden=true; return; }
  wrap.hidden=false;
  const x=gangSelected.xCm*GANG_SCALE, y=gangSelected.yCm*GANG_SCALE, w=gangSelected.wCm*GANG_SCALE, h=gangSelected.hCm*GANG_SCALE;
  $('#gangHandleRotate').style.left=(x+4)+'px';
  $('#gangHandleRotate').style.top=(y+h-4)+'px';
  $('#gangHandleResize').style.left=(x+w-4)+'px';
  $('#gangHandleResize').style.top=(y+h-4)+'px';
}
function gangPos(ev){
  const r=gangCanvas.getBoundingClientRect();
  return {x:(ev.clientX-r.left)*gangCanvas.width/r.width/GANG_SCALE, y:(ev.clientY-r.top)*gangCanvas.height/r.height/GANG_SCALE};
}
let gangResize=null;
gangCanvas.onpointerdown=ev=>{
  const p=gangPos(ev);
  const hit=[...gangPieces].reverse().find(pc=>p.x>=pc.xCm&&p.x<=pc.xCm+pc.wCm&&p.y>=pc.yCm&&p.y<=pc.yCm+pc.hCm);

  if(hit && ev.shiftKey){
    if(gangAnchor){
      const ax1=gangAnchor.xCm, ay1=gangAnchor.yCm, ax2=ax1+gangAnchor.wCm, ay2=ay1+gangAnchor.hCm;
      const bx1=hit.xCm, by1=hit.yCm, bx2=bx1+hit.wCm, by2=by1+hit.hCm;
      setGangSelection(piecesInRect(Math.min(ax1,bx1),Math.min(ay1,by1),Math.max(ax2,bx2),Math.max(ay2,by2)));
    } else {
      gangAnchor=hit;
      setGangSelection([hit]);
    }
    renderGangCanvas();
    return;
  }

  if(hit && (ev.ctrlKey || ev.metaKey)){
    const next=new Set(gangSelectedSet);
    if(next.has(hit)) next.delete(hit); else next.add(hit);
    setGangSelection(next);
    gangAnchor=hit;
    renderGangCanvas();
    return;
  }

  if(hit){
    gangAnchor=hit;
    if(!gangSelectedSet.has(hit) || gangSelectedSet.size<=1) setGangSelection([hit]);
    const pieces=[...gangSelectedSet];
    gangDrag={
      pieces,
      startPointer:{x:p.x,y:p.y},
      startPositions:pieces.map(pc=>({piece:pc,xCm:pc.xCm,yCm:pc.yCm})),
      pointerId:ev.pointerId
    };
    gangCanvas.setPointerCapture(ev.pointerId);
    renderGangCanvas();
    return;
  }

  // clicou em espaço vazio: começa a desenhar um quadrante de seleção
  gangAnchor=null;
  gangMarquee={x1:p.x,y1:p.y,x2:p.x,y2:p.y,pointerId:ev.pointerId,moved:false};
  gangCanvas.setPointerCapture(ev.pointerId);
  renderGangCanvas();
};
gangCanvas.onpointermove=ev=>{
  const p=gangPos(ev);
  if(gangDrag){
    const dx=p.x-gangDrag.startPointer.x, dy=p.y-gangDrag.startPointer.y;
    gangDrag.startPositions.forEach(sp=>{ sp.piece.xCm=sp.xCm+dx; sp.piece.yCm=sp.yCm+dy; });
    gangDrag.pieces.forEach(clampGangPiece);
    renderGangCanvas();
  } else if(gangResize){
    const pc=gangResize.piece, width=sheetWidthCm();
    let newW=Math.max(1,p.x-pc.xCm), newH=Math.max(1,p.y-pc.yCm);
    newW=Math.min(newW, width-pc.xCm);
    pc.wCm=newW; pc.hCm=newH;
    renderGangCanvas();
  } else if(gangMarquee){
    gangMarquee.x2=p.x; gangMarquee.y2=p.y;
    if(Math.hypot(gangMarquee.x2-gangMarquee.x1, gangMarquee.y2-gangMarquee.y1)>1) gangMarquee.moved=true;
    renderGangCanvas();
  }
};
function endGangInteraction(){
  if(gangDrag){
    if(gangCanvas.hasPointerCapture(gangDrag.pointerId)) gangCanvas.releasePointerCapture(gangDrag.pointerId);
    recalcGangCanvasHeight();
    renderGangCanvas();
    updatePrice();
    gangDrag=null;
  }
  if(gangResize){
    if(gangCanvas.hasPointerCapture(gangResize.pointerId)) gangCanvas.releasePointerCapture(gangResize.pointerId);
    syncGangItemFromPiece(gangResize.piece);
    recalcGangCanvasHeight();
    renderGangCanvas();
    updatePrice();
    gangResize=null;
  }
  if(gangMarquee){
    if(gangCanvas.hasPointerCapture(gangMarquee.pointerId)) gangCanvas.releasePointerCapture(gangMarquee.pointerId);
    if(gangMarquee.moved){
      setGangSelection(piecesInRect(gangMarquee.x1,gangMarquee.y1,gangMarquee.x2,gangMarquee.y2));
      gangAnchor=gangSelected||[...gangSelectedSet][0]||null;
    } else {
      setGangSelection([]);
      gangAnchor=null;
    }
    gangMarquee=null;
    renderGangCanvas();
  }
}
gangCanvas.onpointerup=endGangInteraction;
gangCanvas.onpointercancel=endGangInteraction;
/* ---------- Teclado e leitor de tela (chapa de DTF) ---------- */
function describeGang(){
  if(!gangSelected) return gangPieces.length?`${gangPieces.length} ${gangPieces.length===1?'peça':'peças'} na chapa. Aperte N para escolher.`:'A chapa ainda está vazia.';
  const p=gangSelected, item=gangItems.find(it=>it.id===p.itemId), i=gangPieces.indexOf(p)+1;
  return `Peça ${i} de ${gangPieces.length}${item?`, ${item.name}`:''}: ${fmtCm(p.wCm)} por ${fmtCm(p.hCm)} cm, a ${fmtCm(p.xCm)} cm da esquerda e ${fmtCm(p.yCm)} cm do topo.`;
}
gangCanvas.onkeydown=ev=>{
  const k=ev.key, step=ev.shiftKey?5:0.5;
  if(k==='n'||k==='N'){
    if(gangPieces.length){ const i=gangPieces.indexOf(gangSelected), n=gangPieces.length; gangAnchor=gangPieces[ev.shiftKey?(i-1+n)%n:(i+1)%n]; setGangSelection([gangAnchor]); renderGangCanvas(); }
    announce(describeGang()); ev.preventDefault(); return;
  }
  const p=gangSelected;
  if(!p){ if(k.startsWith('Arrow')){ announce(describeGang()); ev.preventDefault(); } return; }
  const moves={ArrowLeft:[-step,0],ArrowRight:[step,0],ArrowUp:[0,-step],ArrowDown:[0,step]};
  if(moves[k]){ p.xCm+=moves[k][0]; p.yCm+=moves[k][1]; clampGangPiece(p); }
  else if(k==='+'||k==='='||k==='-'||k==='_'){
    const f=(k==='-'||k==='_')?(ev.shiftKey?0.8:0.95):(ev.shiftKey?1.2:1.05);
    p.wCm=Math.max(1,Math.min(p.wCm*f,sheetWidthCm())); p.hCm=Math.max(1,p.hCm*f); clampGangPiece(p);
    syncGangItemFromPiece(p);
  }
  else if(k==='r'||k==='R') rotateGangPiece(p);
  else if(k==='h'||k==='H') p.flipX=!p.flipX;
  else if(k==='v'||k==='V') p.flipY=!p.flipY;
  else if(k==='Escape'){ setGangSelection([]); renderGangCanvas(); announce('Nenhuma peça selecionada.'); return; }
  else return;
  ev.preventDefault(); recalcGangCanvasHeight(); renderGangCanvas(); updatePrice(); announce(describeGang());
};
$('#gangHandleRotate').onclick=()=>{
  if(!gangSelected)return;
  rotateGangPiece(gangSelected);
  recalcGangCanvasHeight();
  renderGangCanvas();
  updatePrice();
};
$('#gangHandleResize').onkeydown=ev=>{
  const d={ArrowRight:[1,0],ArrowLeft:[-1,0],ArrowDown:[0,1],ArrowUp:[0,-1]}[ev.key];
  if(!d||!gangSelected) return;
  ev.preventDefault();
  const p=gangSelected, s=ev.shiftKey?5:0.5;
  p.wCm=Math.max(1,Math.min(p.wCm+d[0]*s,sheetWidthCm()-p.xCm)); p.hCm=Math.max(1,p.hCm+d[1]*s);
  syncGangItemFromPiece(p);
  recalcGangCanvasHeight(); renderGangCanvas(); updatePrice(); announce(describeGang());
};
$('#gangHandleResize').onpointerdown=ev=>{
  if(!gangSelected)return;
  ev.preventDefault();
  gangResize={piece:gangSelected,pointerId:ev.pointerId};
  gangCanvas.setPointerCapture(ev.pointerId);
};

// Desenha as peças da chapa num contexto: sx/sy = px por cm, top = cm do topo do contexto.
function drawGangPieces(ctx,sx,sy,top,pieces=gangPieces){
  pieces.forEach(p=>{
    const x=p.xCm*sx, y=(p.yCm-top)*sy, w=p.wCm*sx, h=p.hCm*sy;
    const angle=p.angle||0, odd=angle%180===90;
    const dw=odd?h:w, dh=odd?w:h;
    ctx.save(); ctx.translate(x+w/2,y+h/2);
    if(angle) ctx.rotate(angle*Math.PI/180);
    if(p.flipX) ctx.scale(-1,1);
    if(p.flipY) ctx.scale(1,-1);
    ctx.drawImage(p.img,-dw/2,-dh/2,dw,dh);
    ctx.restore();
  });
}
/* PNG em faixas: o navegador não cria canvas com mais de ~32 mil px de altura
   (≈ 2,7 m a 300 dpi). Aqui a chapa é desenhada em faixas de ~2 mil px e cada
   faixa entra direto no PNG, comprimida pelo próprio navegador
   (CompressionStream). Assim não há limite de comprimento. */
const CRC_T=(()=>{const t=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xEDB88320^(c>>>1):c>>>1;t[n]=c>>>0}return t})();
function crcBytes(c,b){for(let i=0,n=b.length;i<n;i++)c=CRC_T[(c^b[i])&255]^(c>>>8);return c}
function pngChunk(type,data){
  const head=new Uint8Array(8), dv=new DataView(head.buffer), t=new TextEncoder().encode(type);
  dv.setUint32(0,data.length); head.set(t,4);
  const crc=new Uint8Array(4); new DataView(crc.buffer).setUint32(0,(crcBytes(crcBytes(0xFFFFFFFF,t),data)^0xFFFFFFFF)>>>0);
  return [head,data,crc];
}
async function encodePngInStrips(ow,oh,dpi,drawStrip,onProgress){
  const parts=[new Uint8Array([137,80,78,71,13,10,26,10])];
  const ihdr=new Uint8Array(13), hv=new DataView(ihdr.buffer);
  hv.setUint32(0,ow); hv.setUint32(4,oh); ihdr.set([8,6,0,0,0],8); // 8 bits, RGBA
  parts.push(...pngChunk('IHDR',ihdr));
  const phys=new Uint8Array(9), pv=new DataView(phys.buffer), ppm=Math.round(dpi/0.0254);
  pv.setUint32(0,ppm); pv.setUint32(4,ppm); phys[8]=1;
  parts.push(...pngChunk('pHYs',phys));
  const cs=new CompressionStream('deflate'), writer=cs.writable.getWriter(), reader=cs.readable.getReader();
  // Junta a saída comprimida em blocos IDAT de até 4 MB.
  const reading=(async()=>{
    let buf=[], size=0;
    const flush=()=>{ if(!size) return; const d=new Uint8Array(size); let o=0; for(const b of buf){d.set(b,o);o+=b.length} parts.push(...pngChunk('IDAT',d)); buf=[]; size=0; };
    for(;;){ const {value,done}=await reader.read(); if(done) break; buf.push(value); size+=value.length; if(size>=4<<20) flush(); }
    flush();
  })();
  const stripH=Math.max(64,Math.min(oh,Math.floor(16e6/ow)));
  const c=document.createElement('canvas'); c.width=ow; c.height=stripH;
  const ctx=c.getContext('2d',{willReadFrequently:true}), row=ow*4;
  for(let y0=0;y0<oh;y0+=stripH){
    const h=Math.min(stripH,oh-y0);
    ctx.clearRect(0,0,ow,stripH);
    drawStrip(ctx,y0);
    const px=ctx.getImageData(0,0,ow,h).data, out=new Uint8Array(h*(row+1));
    for(let y=0;y<h;y++){ // filtro "Sub": cada byte menos o do pixel à esquerda (comprime bem)
      const o=y*(row+1), r=y*row; out[o]=1;
      for(let i=0;i<4&&i<row;i++) out[o+1+i]=px[r+i];
      for(let i=4;i<row;i++) out[o+1+i]=(px[r+i]-px[r+i-4])&255;
    }
    await writer.ready; await writer.write(out);
    if(onProgress) onProgress(Math.min(1,(y0+h)/oh));
    await new Promise(r=>setTimeout(r,0)); // deixa a tela respirar
  }
  await writer.close(); await reading;
  parts.push(...pngChunk('IEND',new Uint8Array(0)));
  return new Blob(parts,{type:'image/png'});
}
// Medidas do arquivo da chapa: vai só de onde começa a arte até onde ela termina
// (com a mesma folga de 0,6 cm das peças); a chapa da tela tem no mínimo 2 m.
function gangSheetDims(pieces){
  const width=sheetWidthCm(), dpi=CONFIG.dpi, gap=GANG_EDGE;
  const top=Math.max(0,Math.min(...pieces.map(p=>p.yCm))-gap);
  const heightCm=Math.max(...pieces.map(p=>p.yCm+p.hCm))+gap-top;
  return {width,dpi,top,heightCm,ow:Math.round(width/2.54*dpi),oh:Math.round(heightCm/2.54*dpi)};
}
async function exportGangSheet(onProgress,pieces=gangPieces){
  if(!pieces.length) throw new Error('Adicione ao menos uma imagem à chapa.');
  const {width,dpi,top,heightCm,ow,oh}=gangSheetDims(pieces);
  const sx=ow/width, sy=oh/heightCm;
  let blob=null;
  // Chapa curta: um canvas só (o PNG do navegador comprime um pouco melhor).
  if(oh<=16000&&ow*oh<=100e6){
    const out=document.createElement('canvas'); out.width=ow; out.height=oh;
    drawGangPieces(out.getContext('2d'),sx,sy,top,pieces);
    blob=await new Promise(r=>out.toBlob(r,'image/png'));
    out.width=out.height=0; // libera a memória
  }
  if(!blob){
    if(typeof CompressionStream==='undefined') throw new Error('A chapa ficou comprida demais para este navegador. Atualize o navegador ou use o Chrome.');
    blob=await encodePngInStrips(ow,oh,dpi,(ctx,y0)=>drawGangPieces(ctx,sx,sy,top+y0/sy,pieces),onProgress);
  }
  return {blob, widthCm:width, heightCm:Number(heightCm.toFixed(2)), widthPx:ow, heightPx:oh, dpi};
}
async function createGangOrder(){
  if(!currentCustomer&&!adminBuyer()){ openAuthModal(); return stat('#checkoutStatusGang','Entre ou crie uma conta para adicionar ao carrinho.',false); }
  if(!gangItems.length||!gangPieces.length) return stat('#checkoutStatusGang','Adicione ao menos uma imagem.',false);
  // Fotografa a chapa como está agora: o carrinho abre na hora e a chapa é
  // gerada lá, enquanto o cliente pode continuar mexendo no editor.
  const pieces=gangPieces.map(p=>({...p})), items=gangItems.map(it=>({...it}));
  const dims=gangSheetDims(pieces), hCm=Number(dims.heightCm.toFixed(2));
  const totalQty=items.reduce((a,it)=>a+it.qty,0);
  const data={
    sale_type:sheetType(),
    customer:customerPayload(),
    product:null,
    dtf_quantity:totalQty,
    design:{width_cm:dims.width,height_cm:hCm,dpi:dims.dpi,width_px:dims.ow,height_px:dims.oh},
    sources:null,
    total:Math.round(calcGangTotal()*100)/100,
    tracking:trackingContext()
  };
  stat('#checkoutStatusGang','',true);
  startCartUpload({label:sheetType()==='DTF_UV'?'Chapa de DTF UV':'Chapa de DTF Têxtil',type:sheetType(),total:data.total,thumb:items[0]?.img?.src||'',
    meta:`${fmtCm(dims.width)} × ${fmtCm(hCm)} cm · ${items.length} ${items.length===1?'imagem':'imagens'}`},
    async report=>{
      report('Gerando chapa...',0);
      // Artes em PDF: redesenha na resolução da impressão antes de montar a chapa.
      for(const it of items){
        if(it.kind!=='pdf'||!it.file) continue;
        try{
          // Arte recortada (sem a margem transparente): desenha a página inteira na
          // escala certa e corta o mesmo pedaço.
          const c=it.crop, full=await pdfRenderAt(it.file,Math.round(it.wCm/(c?c.w:1)/2.54*(Number(CONFIG.dpi)||300)));
          const hi=c?cropCanvas(full,c):full;
          pieces.forEach(p=>{ if(p.itemId===it.id) p.img=hi; });
        }catch(e){ console.warn('PDF em alta resolução falhou; usando a prévia',e); }
      }
      // Vai só a chapa (as artes separadas não sobem mais: envio bem menor).
      const p=await exportGangSheet(f=>report(`Gerando chapa... ${Math.round(f*100)}%`,f),pieces);
      data.sources=items.map(it=>({type:'image',origin:it.premiumId?'PREMIUM':'UPLOAD',premium_id:it.premiumId||null,name:it.name,width_cm:it.wCm,height_cm:it.hCm,qty:it.qty,format:'png'}));
      return sendOrder(data,[['design',p.blob,'chapa_producao.png']],report);
    });
}

/* ---------- Estados para o leitor de tela ---------- */
// O site marca a aba/botão ativo com a classe "active"/"on". Aqui isso vira
// aria-pressed / aria-current, em qualquer lugar e mesmo nos botões que o JS cria depois.
const PRESSABLE='.side-tab,.model-tab,#profileTabs button,.auth-tab,.lib-side';
function syncAriaStates(){
  $$(PRESSABLE).forEach(b=>{const v=String(b.classList.contains('active')||b.classList.contains('on')); if(b.getAttribute('aria-pressed')!==v) b.setAttribute('aria-pressed',v);});
  $$('.nav-btn,#navAccount').forEach(b=>{const on=b.classList.contains('active')||b.classList.contains('current'); if(on!==b.hasAttribute('aria-current')) on?b.setAttribute('aria-current','page'):b.removeAttribute('aria-current');});
}
let ariaQueued=false;
new MutationObserver(()=>{ if(ariaQueued) return; ariaQueued=true; requestAnimationFrame(()=>{ariaQueued=false;syncAriaStates()}); })
  .observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});
// Ao fechar um modal, o foco volta pro botão que abriu (antes caía no começo da página).
$$('dialog').forEach(d=>{
  const open=d.showModal.bind(d);
  d.showModal=()=>{ d._opener=document.activeElement; open(); };
  d.addEventListener('close',()=>{ if(d._opener&&document.contains(d._opener)) d._opener.focus(); });
});

init().catch(e=>{console.error(e);alert('Erro ao iniciar: '+e.message)});
})();
