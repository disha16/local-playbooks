const $=id=>document.getElementById(id),api=window.playbooks;
const plain=error=>String(error?.message||error).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/,'');
const el=(tag,props={},...children)=>{const node=Object.assign(document.createElement(tag),props);node.append(...children);return node;};
const say=(id,text,error=false)=>{$(id).textContent=text;$(id).classList.toggle('error',error);};
const duration=s=>s<60?`${Math.max(1,s)} sec`:`${Math.round(s/60)} min`;

// Tabs
function show(name){
  for(const page of ['record','reports','settings']){$(`page-${page}`).hidden=page!==name;$(`tab-${page}`).setAttribute('aria-selected',String(page===name));}
  if(name==='reports')listReports();
  if(name==='settings')refreshSetup().catch(e=>say('settings-status',plain(e),true));
  window.scrollTo(0,0);
}
for(const name of ['record','reports','settings'])$(`tab-${name}`).onclick=()=>show(name);
$('go-settings').onclick=()=>show('settings');

// Record
let ready=false,working=false,recording='stopped',count=0,started=0,waiting=null,mic=null,note='';
function draw(){
  const on=['starting','recording','stopping'].includes(recording);
  $('record').textContent=on?'Stop':'Start';$('record').classList.toggle('on',on);
  $('record').disabled=on?recording==='stopping':(!ready||working||Boolean(mic));
  // A description can be added before Start, or after Stop and before the report.
  $('description').disabled=on||working;$('mic').disabled=on||working&&!mic;
  $('generate').hidden=on||!waiting;$('generate').disabled=working||Boolean(mic);
  $('go-settings').hidden=ready;
  if(on){const s=Math.floor((Date.now()-started)/1000);say('record-status',recording==='stopping'?'Finishing…':`Recording ${Math.floor(s/60)}:${String(s%60).padStart(2,'0')} · ${count} screenshot${count===1?'':'s'}${note?` · ${note}`:''}`);}
}
setInterval(()=>{if(recording==='recording')draw();},1000);
const NOTES={password:'paused while you type a password','skipped-app':'switch to the app you’re working in','no-picture':'this window can’t be recorded',disk:'can’t save pictures, free up space'};
api.onRecord(s=>{
  if(s.state==='recording'&&recording!=='recording')started=Date.now();
  recording=s.state;count=s.count;if(s.status)note=NOTES[s.status]||'';
  draw();if(s.problem){say('record-status',s.problem,true);api.recordStatus().then(r=>{waiting=r.waiting;draw();});}
});
$('record').onclick=async()=>{
  if(recording==='recording'||recording==='starting'){
    try{const r=await api.recordStop();waiting=r.waiting;recording='stopped';
      say('record-status',waiting?`${waiting.count} screenshot${waiting.count===1?'':'s'} saved. Add or edit your description, then generate the report.`:'Nothing was recorded. Press Start, then switch to the app you’re working in.');
    }catch(e){say('record-status',plain(e),true);}
    return draw();
  }
  working=true;note='';count=0;started=Date.now();say('progress','');draw();
  try{if(waiting){$('description').value=waiting.description===$('description').value?'':$('description').value;waiting=null;}
    await api.recordStart($('description').value);}
  catch(e){recording='stopped';say('record-status',plain(e),true);}
  working=false;draw();
};
api.onProgress(text=>say('progress',`${text}…`));
$('generate').onclick=async()=>{
  working=true;draw();say('record-status','');say('progress','Getting ready…');
  try{const report=await api.generate({id:waiting.id,description:$('description').value});waiting=null;$('description').value='';say('progress','');show('reports');await openReport(report.id);}
  catch(e){say('progress',plain(e),true);}
  working=false;draw();
};

// Spoken description: recorded here, turned into text on this computer, then discarded.
$('mic').onclick=async()=>{
  if(mic){mic.stop();return;}
  try{
    if(!await api.micAllow())throw new Error('Allow the microphone for Local Playbooks in System Settings, then try again.');
    const stream=await navigator.mediaDevices.getUserMedia({audio:true}),recorder=new MediaRecorder(stream),parts=[];
    const limit=setTimeout(()=>recorder.state==='recording'&&recorder.stop(),4.5*60e3);
    recorder.ondataavailable=e=>parts.push(e.data);
    recorder.onstop=async()=>{
      clearTimeout(limit);stream.getTracks().forEach(t=>t.stop());mic=null;$('mic').classList.remove('on');working=true;draw();say('mic-status','Turning your words into text…');
      try{
        const audio=await new OfflineAudioContext(1,1,16000).decodeAudioData(await new Blob(parts).arrayBuffer());
        const text=await api.transcribe(new Float32Array(audio.getChannelData(0)));
        const box=$('description');if(text)box.value=[box.value.trim(),text].filter(Boolean).join(' ');
        say('mic-status',text?'':'No speech was heard. Try again a little closer to the microphone.');
      }catch(e){say('mic-status',plain(e),true);}
      working=false;draw();$('description').focus();
    };
    recorder.start();mic=recorder;$('mic').classList.add('on');say('mic-status','Listening… click the mic again when you’re done.');
  }catch(e){say('mic-status',plain(e),true);}
  draw();
};
api.onSpeechProgress(p=>{if(p<100)say('mic-status',`Getting the speech model, first time only… ${p}%`);else say('mic-status','Turning your words into text…');});

// Reports
let open=null;
async function listReports(){
  open=null;$('report').hidden=true;$('report-list').hidden=false;
  const reports=await api.reports();
  $('report-list').replaceChildren(...(reports.length?reports.map(r=>el('button',{className:'report-item',onclick:()=>openReport(r.id)},r.title,el('small',{},`${new Date(r.createdAt).toLocaleString([],{dateStyle:'medium',timeStyle:'short'})} · ${r.steps} steps · ${duration(r.seconds)}`))):[el('p',{className:'hint'},'No reports yet. Record a task first.')]));
}
async function openReport(id){
  const {report:r,chat}=await api.report(id);open=r;
  $('report-list').hidden=true;$('report').hidden=false;
  $('report-title').textContent=r.title;
  $('report-meta').textContent=`${new Date(r.createdAt).toLocaleString([],{dateStyle:'medium',timeStyle:'short'})} · ${duration(r.seconds)} · ${r.screenshots} screenshots · written by ${r.ai}`;
  $('report-summary').textContent=r.summary;
  $('steps').replaceChildren(...r.steps.map((s,i)=>{
    const item=el('li',{},el('h3',{},s.action));if(s.detail)item.append(el('p',{},s.detail));
    item.append(el('p',{className:'hint'},`${s.app}${s.seconds?` · ${duration(s.seconds)}`:''}`));
    if(s.picture){const image=el('img',{alt:`Screen for step ${i+1}`}),button=el('button',{className:'shot',ariaLabel:`Enlarge the picture for step ${i+1}`,onclick:()=>view(r.id,s.picture,image.src)},image);
      item.append(button);api.picture(r.id,s.picture).then(src=>{image.src=src;},()=>button.remove());}
    return item;}));
  const list=(title,items)=>items?.length?[el('h2',{},title),el('ul',{},...items.map(t=>el('li',{},t)))]:[];
  $('extras').replaceChildren(...list('Decision points',r.decisions),...list('Left open',r.openItems));
  messages(chat);say('ask-status','');window.scrollTo(0,0);
}
$('back').onclick=()=>listReports();
const messages=chat=>$('messages').replaceChildren(...chat.map(m=>el('div',{className:`message ${m.role}`},m.text)));
$('ask').onsubmit=async event=>{
  event.preventDefault();const question=$('question').value.trim(),id=open?.id;if(!question||!id)return;
  $('send').disabled=true;$('messages').append(el('div',{className:'message user'},question));$('question').value='';say('ask-status','Looking through the recording…');
  try{const chat=await api.ask(id,question);if(open?.id===id){messages(chat);say('ask-status','');}}
  catch(e){if(open?.id===id){$('messages').lastChild?.remove();$('question').value=question;say('ask-status',plain(e),true);}}
  $('send').disabled=false;
};
function view(id,name,src){
  $('viewer-image').src=src;$('viewer').showModal();
  $('viewer-remove').onclick=async()=>{const r=await api.removePicture(id,name);if(r.removed){$('viewer').close();await openReport(id);}};
}
$('viewer-close').onclick=()=>$('viewer').close();

// Settings
let ai=null;
async function refreshSetup(){
  const info=await api.setupStatus();ready=info.state?.completed===true&&info.preflight.ok&&info.mac;
  $('checks').replaceChildren(...info.preflight.checks.map(c=>el('p',{className:c.ok?'':'error'},`${c.ok?(c.warn?'⚠':'✓'):'✗'} ${c.label}${c.detail?`: ${c.detail}`:''}`)));
  $('setup').textContent=info.state?.completed?'Check models again':'Set up';$('setup').disabled=!info.preflight.ok;
  $('permissions').textContent=`Screen Recording: ${info.permissions.screen} · Microphone: ${info.permissions.microphone} · Accessibility: ${info.permissions.accessibility}`;
  if(!info.mac)say('record-status','Recording is only available on Mac for now.');
  else if(!ready)say('record-status','Finish setup in Settings to start.');
  draw();
}
const settle=fn=>async()=>{if(working)return;working=true;draw();try{await fn();}catch(e){say('settings-status',plain(e),true);say('setup-progress',plain(e),true);}working=false;draw();};
$('setup').onclick=settle(async()=>{const r=await api.setup();if(!r.cancelled){await refreshSetup();say('setup-progress','Setup is complete.');say('record-status','');}});
$('recheck').onclick=settle(refreshSetup);
for(const kind of ['screen','microphone','accessibility'])$(`${kind}-permission`).onclick=()=>api.openPermission(kind);
$('clear').onclick=settle(async()=>{const r=await api.clear();if(r.deleted){waiting=null;await refreshSetup();say('settings-status','Everything was deleted.');}});
api.onSetupProgress(v=>say('setup-progress',`${{privacy:'Name-hiding model',summary:'AI'}[v.phase]||'Setup'}: ${v.status}${Number.isFinite(v.percent)?` · ${v.percent}%`:''}`,v.status==='failed'));
function aiFields(){
  const id=$('ai-provider').value,spec=ai.providers[id],saved=ai.config.provider===id?ai.config:{};
  $('ai-url-row').hidden=!(id==='custom'||id==='ollama');$('ai-model-row').hidden=id==='local';$('ai-key-row').hidden=!(spec.needsKey||id==='custom');
  $('ai-url').value=saved.url||spec.url||'';$('ai-model').value=saved.model||spec.model||'';$('ai-key').value='';
  $('ai-key').placeholder=ai.config.provider===id&&ai.hasKey?'Saved. Paste a new key to replace it':(id==='custom'?'Optional':'Paste your key');
  $('ai-note').textContent=id==='local'?'Runs on this computer.':id==='ollama'?'Runs on this computer through the Ollama app.'
    :'Text from your screens is sent to this service after private details are hidden. Pictures are never sent. Don’t use real patient data unless your organization allows this service.';
}
async function loadAi(){
  ai=await api.aiGet();$('ai-provider').replaceChildren(...Object.entries(ai.providers).map(([id,p])=>el('option',{value:id},p.label)));
  $('ai-provider').value=ai.config.provider;aiFields();
}
$('ai-provider').onchange=aiFields;
$('ai-save').onclick=settle(async()=>{
  await api.aiSave({provider:$('ai-provider').value,url:$('ai-url').value,model:$('ai-model').value,apiKey:$('ai-key').value||undefined});
  say('ai-status','Saved. Testing…');
  try{say('ai-status',(await api.aiTest()).message);}catch(e){say('ai-status',plain(e),true);}
  await loadAi();await refreshSetup();
});

(async()=>{
  await Promise.all([loadAi(),refreshSetup()]);
  const s=await api.recordStatus();recording=s.state;count=s.count;waiting=s.waiting;
  if(waiting){$('description').value=waiting.description;if(ready)say('record-status',`Your last recording (${waiting.count} screenshots) has no report yet.`);}
  draw();
})().catch(e=>say('record-status',plain(e),true));
