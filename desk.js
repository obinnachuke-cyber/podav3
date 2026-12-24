(() => {
'use strict';
const $ = selector => document.querySelector(selector);
const phone=window.matchMedia('(max-width:760px)');
const buttons = [...document.querySelectorAll('[data-filter]')];
const base = '/';
const original = {id:'NOTE-26-007', title:'lowlife', subtitle:'The Recent Resurgence of the Low Sneaker Silhouette', category:'buy', publishedAt:'2026-10-05T12:00:00Z', coverImage:'assets/inbox/lowlife.webp', status:'published'};
const excerpt = 'The sneaker used to dictate the fit. Now, it has to fit into it.';
const words = 'Trousers became wider, hems became longer, and the shoe was increasingly covered by the outfit rather than displayed beneath it. As clothing gained volume, the sneaker became lower and quieter. The sneaker used to dictate the fit. Now, it has to fit into it. ';
const category = n => ({buy:'Bullish',bullish:'Bullish',sell:'Bearish',bearish:'Bearish',watch:'Watch'}[String(n.category).toLowerCase()] || 'Note');
const date = n => n.publishedAt || n.createdAt;
const timestamp = n => Date.parse(date(n)) || 0;
const format = n => timestamp(n) ? new Date(date(n)).toLocaleDateString('en-US',{month:'short',day:'2-digit',year:'numeric',timeZone:'America/New_York'}) : '';
const href = n => base + 'note?id=' + encodeURIComponent(n.id);
const picture = n => n.coverImage || (n.id===original.id?'assets/inbox/lowlife.webp':'assets/inbox/group.webp');
let notes=[original], updates=[], filter='new', isOffline=false;
function printSuit(str){
  const layer=$('#overprint');
  layer.replaceChildren();
  const block=(str+' ').repeat(Math.ceil(915/(str.length+1)));
  for(let i=0;i<19;i++){
    const line=document.createElementNS('http://www.w3.org/2000/svg','text');
    line.setAttribute('x',-25);line.setAttribute('y',90+i*49);
    line.textContent=block.slice(i*47,i*47+47);
    layer.append(line);
  }
}
function fit(){
  const heading=$('.feature h2'), sub=$('.sub');
  if(!heading.offsetWidth)return;
  heading.style.transform='none';heading.style.whiteSpace=heading.textContent.length<=8?'nowrap':'normal';heading.style.fontSize='';sub.style.fontSize='';
  if(phone.matches){
    if(heading.textContent.length>8){
      heading.style.fontSize=heading.textContent.length>22?'10cqw':'14cqw';
    }else{
      const range=document.createRange();
      range.selectNodeContents(heading);
      const ink=range.getBoundingClientRect().width;
      if(ink)heading.style.transform='scaleX('+Math.min(1.7,heading.clientWidth*.96/ink)+')';
    }
    return;
  }
  const paper=$('.paper').clientHeight;
  for(let i=0;i<35 && (heading.scrollWidth>heading.clientWidth+1 || heading.scrollHeight>paper*.245);i++){
    heading.style.fontSize=Math.max(17,parseFloat(getComputedStyle(heading).fontSize)*.92)+'px';
  }
  if(heading.textContent.length<=8){
    const range=document.createRange();
    range.selectNodeContents(heading);
    const ink=range.getBoundingClientRect().width;
    if(ink>0)heading.style.transform='scaleX('+Math.min(1.56,heading.clientWidth*.97/ink)+')';
  }
  for(let i=0;i<18 && sub.scrollHeight>paper*.32;i++)sub.style.fontSize=Math.max(15,parseFloat(getComputedStyle(sub).fontSize)*.91)+'px';
}
function show(){
  for(const button of buttons)button.setAttribute('aria-pressed',String(button.dataset.filter===filter));
  const current=notes.filter(n=>filter==='new'||category(n).toLowerCase()===filter);
  const lead=current[0], cover=current[1]||lead;
  const caption=filter.charAt(0).toUpperCase()+filter.slice(1);
  $('.feature').hidden=!lead;$('.empty').hidden=!!lead;$('.cover').hidden=!cover;
  $('#category').textContent=lead?category(lead):caption;
  $('#date').textContent=lead?format(lead):'';
  if(lead){
    const first=lead.id===original.id;
    $('.feature').href=href(lead);
    $('.feature h2').textContent=lead.title;
    $('.sub').textContent=lead.subtitle||'';
    $('.quote').textContent=first?excerpt:'';
    $('.art').src=first?'assets/inbox/shoe.webp':picture(lead);
    $('.cover a').href=href(cover);
    $('.cover img').src=picture(cover);
    $('.cover img').alt='Read '+cover.title;
    $('.filename').textContent=cover.title+'.jpg';
    $('.cover').setAttribute('aria-label',current[1]?'Previous article':'Article cover');
    printSuit(first?words:[lead.title,lead.subtitle,typeof lead.body==='string'?lead.body:''].filter(Boolean).join(' ').slice(0,1200));
    fit();
  } else {
    $('.empty h2').textContent=filter==='new'?'Inbox':caption;
    $('.empty p').textContent=filter==='new'?'No notes published yet.':'No '+caption+' notes yet.';
    $('.empty button').hidden=filter==='new';
    printSuit('poda   /   Market Notes    '+caption+'   ');
  }
  $('#listTitle').textContent=filter==='new'?'All market notes':caption+' notes';
  const rows=$('#rows');rows.replaceChildren();
  const items=current.map(n=>({title:n.title,subtitle:n.subtitle,meta:category(n),url:href(n),n}));
  if(filter==='new')items.push(...updates);
  items.sort((a,b)=>timestamp(b.n)-timestamp(a.n));
  $('#count').textContent='('+String(items.length).padStart(2,'0')+')';
  if(isOffline){
    const info=document.createElement('p');
    info.textContent='Showing the saved issue. ';const retry=document.createElement('button');retry.textContent='Retry live feed';retry.onclick=load;info.append(retry);rows.append(info);
  }
  for(const item of items){
    const a=document.createElement('a');a.className='row';a.href=item.url;
    for(const [tag,cls,txt] of [['strong','',item.title],['span','desc',item.subtitle],['span','meta',item.meta+' · '+format(item.n)]]){
      const el=document.createElement(tag);el.className=cls;el.textContent=txt||'';a.append(el);
    }
    rows.append(a);
  }
}
function choose(value){filter=value;show()}
buttons.forEach(b=>b.onclick=()=>choose(b.dataset.filter));
$('.empty button').onclick=()=>choose('new');
const win=$('.win'), dialog=$('dialog');
$('.mailLink').onclick=()=>{win.hidden=false;$('.mailLink').hidden=true;win.style.translate='';$('input').focus()};
$('.win .chrome').onclick=()=>{win.hidden=true;$('.mailLink').hidden=false;$('.mailLink').focus({preventScroll:true})};
$('.cover .chrome').onclick=()=>{
  $('dialog img').src=$('.cover img').src;$('dialog img').alt=$('.cover img').alt;
  $('dialog a').href=$('.cover a').href;dialog.showModal();
};
$('dialog .chrome').onclick=()=>dialog.close();
document.addEventListener('keydown',e=>{
  if(e.ctrlKey||e.metaKey||e.altKey||dialog.open)return;
  if(e.key==='Escape'&&!win.hidden){$('.win .chrome').click();return}
  if(e.target.matches('input,textarea,[contenteditable]'))return;
  const btn=buttons.find(b=>b.querySelector('kbd').textContent===e.key.toUpperCase());
  if(btn)choose(btn.dataset.filter);
});
for(const bar of document.querySelectorAll('.handle')){
  const box=bar.parentElement;
  bar.onpointerdown=e=>{
    if(phone.matches||e.pointerType==='touch'||e.target.closest('button')||e.button!==0)return;
    bar.setPointerCapture(e.pointerId);
    const area=$('.desk').getBoundingClientRect(),rect=box.getBoundingClientRect();
    const dx=e.clientX-rect.left,dy=e.clientY-rect.top;
    bar.onpointermove=event=>{
      if(!bar.hasPointerCapture(event.pointerId))return;
      const x=Math.min(area.width-rect.width,Math.max(0,event.clientX-area.left-dx));
      const y=Math.min(area.height-rect.height,Math.max(0,event.clientY-area.top-dy));
      box.style.translate=(x-box.offsetLeft)+'px '+(y-box.offsetTop)+'px';
    };
  };
  bar.onlostpointercapture=()=>bar.onpointermove=null;
  bar.ondblclick=()=>box.style.translate='';
}
window.addEventListener('resize',()=>{fit();for(const box of [win,$('.cover')])box.style.translate=''});
$('form').onsubmit=async e=>{
  e.preventDefault();
  const email=$('input'),btn=$('.entry button'),notice=$('.notice');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())){notice.textContent='Enter a valid email address.';return}
  btn.disabled=true;notice.textContent='Signing up…';
  try{
    const result=await window.PodaDB.subscribe({email:email.value.trim().toLowerCase(),source:'inbox',consent:true,consentNote:'Get Market Notes in your inbox.'});
    if(!result?.ok&&!result?.duplicate)throw Error();
    notice.textContent=result.duplicate?'You’re already on the list.':'You’re on the list. Thank you.';
    email.value='';
  }catch{notice.textContent='Couldn’t sign up. Please try again.'}
  finally{btn.disabled=false}
};
async function load(){
  try{
    const client=window.PodaDB.getClient();
    const {data,error}=await client.from('notes').select('data').eq('data->>status','published');
    if(error)throw error;
    notes=data.map(row=>row.data).filter(n=>n?.status==='published').sort((a,b)=>timestamp(b)-timestamp(a));
    isOffline=false;
    window.PodaFolders?.markSeen('inbox');
  }catch{isOffline=true}
  show();
  try{
    const [folders,feed]=await Promise.all([window.PodaMarketplace.getPublicFolders(),window.PodaMarketplace.getPublicUpdates()]);
    updates=feed.filter(u=>folders.some(f=>f.id===u.edit_id)).map(u=>({title:'Folder update',subtitle:String(u.body||'').slice(0,110),meta:'Update',n:{createdAt:u.created_at},url:base+'folder?id='+encodeURIComponent(u.edit_id)+'#updates'}));
    if(updates.length)show();
  }catch{}
}
document.fonts?.ready.then(fit);
show();document.addEventListener('DOMContentLoaded',load);
})();