const $=id=>document.getElementById(id);let ready=false,busy=false,currentState='stopped';
function controls(){
  $('start').disabled=!ready||busy||['starting','recording','reading','stopping'].includes(currentState);
  $('stop').disabled=!['starting','recording'].includes(currentState);
  $('generate').disabled=!ready||busy;
  $('setup').disabled=busy||!$('setup').dataset.preflight;
  $('clear').disabled=busy;$('recheck').disabled=busy;$('ai-save').disabled=busy;
}
function state(value){currentState=value;$('state').textContent=value[0].toUpperCase()+value.slice(1);$('dot').className=value==='recording'?'recording':'';controls();}
function progress(message,error=false){$('progress').textContent=message;$('progress').className=error?'error':'';}
async function work(fn){if(busy)return;busy=true;controls();try{await fn();}catch(error){progress(error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/,''),true);}finally{busy=false;controls();}}
async function refresh(){
  const info=await window.playbooks.setupStatus();ready=info.state?.completed===true&&info.preflight.ok;
  $('checks').replaceChildren(...info.preflight.checks.map(check=>{const p=document.createElement('p');p.textContent=`${check.ok?(check.warn?'⚠':'✓'):'✗'} ${check.label}${check.detail?': '+check.detail:''}`;if(!check.ok)p.className='check-failed';return p;}));
  $('setup').dataset.preflight=info.preflight.ok?'true':'';
  $('setup').textContent=ready?'Recheck installed models…':'Download models and finish setup…';
  $('memory').textContent=`${info.preflight.memoryGB} GB RAM detected. Local AI speed depends on this computer.`;
  $('permissions').textContent=`Screen: ${info.permissions.screen} · Microphone: ${info.permissions.microphone} · Accessibility: ${info.permissions.accessibility}`;
  if(ready)$('setup-progress').textContent='Setup complete. Recording is still stopped until you select Start.';
  controls();
}
$('setup').onclick=()=>work(async()=>{const result=await window.playbooks.setup({audio:$('setup-audio').checked});if(!result.cancelled){await refresh();progress('Setup complete. You can now start a sample recording.');}});
$('recheck').onclick=()=>work(refresh);
for(const kind of ['screen','microphone','accessibility'])$(`${kind}-permission`).onclick=()=>work(async()=>{await window.playbooks.openPermission(kind);await refresh();});
$('start').onclick=()=>work(async()=>{progress('Starting capture. Approve OS permissions if asked.');await window.playbooks.start({audio:$('audio').checked});progress('Recording. Select Stop when you finish.');});
// Stop remains available during startup.
$('stop').onclick=async()=>{try{await window.playbooks.stop();progress('Recording stopped.');}catch(e){progress(e.message,true);}};
$('generate').onclick=()=>work(async()=>{progress('Creating report…');const result=await window.playbooks.generate({mode:$('mode').value,hours:$('hours').value});$('report').textContent=result.markdown;$('saved').textContent='Saved locally';progress('Report saved. Review it before sharing.');});
$('folder').onclick=()=>work(()=>window.playbooks.openOutput());
$('clear').onclick=()=>work(async()=>{const result=await window.playbooks.clear();if(result.deleted){$('report').textContent='Your report will appear here.';$('saved').textContent='';$('setup-progress').textContent='';await refresh();progress('This desktop app’s recordings, reports, and model files were removed.');}});
window.playbooks.onState(state);window.playbooks.onProgress(progress);window.playbooks.onSetupProgress(value=>{
 const label={privacy:'Privacy Filter',summary:'Summary model',audio:'Audio models'}[value.phase]||'Setup';
 $('setup-progress').textContent=`${label}: ${value.status}${Number.isFinite(value.percent)?` · ${value.percent}%`:''}${value.detail?` · ${value.detail}`:''}`;
});
window.playbooks.status().then(state);refresh().catch(error=>progress(error.message,true));

// Summary AI choice (built-in, Ollama, API key, or your own server).
let ai=null;
function aiFields(){
  const id=$('ai-provider').value,spec=ai.providers[id],saved=ai.config.provider===id?ai.config:{};
  const show=(row,on)=>{$(row).hidden=!on;};
  show('ai-url-row',id==='custom'||id==='ollama');show('ai-model-row',id!=='local');show('ai-key-row',spec.needsKey||id==='custom');
  $('ai-url').value=saved.url||spec.url||'';$('ai-model').value=saved.model||spec.model||'';$('ai-key').value='';
  $('ai-key').placeholder=ai.config.provider===id&&ai.hasKey?'Saved. Paste a new key to replace it':(id==='custom'?'Optional':'Paste your key');
  $('ai-note').textContent=id==='local'?'Runs fully offline on this computer. Slower and less polished than the options below.'
    :id==='ollama'?'Runs on this computer through the Ollama app. Install Ollama and run “ollama pull '+($('ai-model').value||'llama3.2')+'” once.'
    :'Report text is sent to this service after names, IDs, dates of birth and phone numbers are hidden on your computer. Don’t use real patient data unless your organization allows this service.';
  $('ai-note').className=spec.leavesComputer?'ai-note warn':'ai-note';
}
async function loadAi(){
  ai=await window.playbooks.aiGet();
  $('ai-provider').replaceChildren(...Object.entries(ai.providers).map(([id,p])=>{const o=document.createElement('option');o.value=id;o.textContent=p.label;return o;}));
  $('ai-provider').value=ai.config.provider;aiFields();
}
$('ai-provider').onchange=aiFields;
$('ai-save').onclick=()=>work(async()=>{
  const id=$('ai-provider').value;
  await window.playbooks.aiSave({provider:id,url:$('ai-url').value,model:$('ai-model').value,apiKey:$('ai-key').value||undefined});
  $('ai-status').textContent='Saved. Testing…';
  try{const r=await window.playbooks.aiTest();$('ai-status').textContent=r.message;}
  catch(e){$('ai-status').textContent=e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/,'');}
  await loadAi();await refresh();
});
loadAi().catch(error=>progress(error.message,true));
