import {app,BrowserWindow,ipcMain,dialog,shell,session,systemPreferences,safeStorage} from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {HARD_MIN_DISK_BYTES,HARD_MIN_DISK_BYTES_REMOTE_AI,SetupManager,preflight} from '../src/setup.js';
import {captureDirectory} from '../src/desktop-capture.js';
import {createNameDetector} from '../src/names.js';
import {ScreenRecorder,RECORDER_NAME} from '../src/recording/recorder.js';
import {Store} from '../src/recording/store.js';
import {askReport} from '../src/recording/chat.js';
import {transcribe} from '../src/speech.js';
import {PROVIDERS,DEFAULT_AI_CONFIG,validateAiConfig,createRemoteEngine} from '../src/llm/providers.js';

const here=path.dirname(fileURLToPath(import.meta.url));
// The override lets a test copy run without touching real recordings.
const userData=process.env.LOCAL_PLAYBOOKS_USER_DATA||path.join(app.getPath('appData'),'LocalPlaybooks');
app.setPath('userData',userData);
const payload=path.join(userData,'local-data');
const modelEnvironment={
  LOCAL_PLAYBOOKS_MODELS_DIR:path.join(payload,'models'),
  LOCAL_PLAYBOOKS_PRIVACY_CACHE:path.join(payload,'privacy'),
  LOCAL_PLAYBOOKS_AUDIO_CACHE:path.join(payload,'audio-models'),
  HF_HOME:path.join(payload,'huggingface'),HF_HUB_DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1'
};
Object.assign(process.env,modelEnvironment);
const store=new Store(payload);
const APP_ID='com.disharawal.localplaybooks';
// Summary AI choice. The API key is encrypted with the OS keychain (safeStorage)
// and never sent to the window.
const aiFile=path.join(payload,'ai.json'),aiKeyFile=path.join(payload,'ai-key.bin');
async function readAi(){
  let config=DEFAULT_AI_CONFIG;
  try{config=validateAiConfig(JSON.parse(await fs.readFile(aiFile,'utf8')));}catch{}
  let apiKey=null;
  try{const raw=await fs.readFile(aiKeyFile);apiKey=safeStorage.isEncryptionAvailable()?safeStorage.decryptString(raw):null;}catch{}
  return {config,apiKey};
}
async function saveAi(input,apiKey){
  const config=validateAiConfig(input);
  await fs.mkdir(payload,{recursive:true,mode:0o700});
  await fs.writeFile(aiFile,JSON.stringify(config),{mode:0o600});
  if(apiKey){
    if(!safeStorage.isEncryptionAvailable())throw new Error('This computer cannot store the key securely.');
    await fs.writeFile(aiKeyFile,safeStorage.encryptString(String(apiKey).trim()),{mode:0o600});
  }
  if(!PROVIDERS[config.provider].needsKey&&config.provider!=='custom')await fs.rm(aiKeyFile,{force:true});
  return config;
}
async function summaryEngine({allowDownload=false,onProgress}={}){
  const {config,apiKey}=await readAi();
  if(config.provider==='local')return (await import('../src/llm/local.js')).createLocalEngine({allowDownload,onProgress});
  return createRemoteEngine(config,{apiKey});
}
let window,recorder,setup,busy=false,quitting=false,recordingId=null;
const send=(channel,data)=>{if(window&&!window.isDestroyed())window.webContents.send(channel,data);};
const guarded=fn=>async(event,...args)=>{
  if(event.sender!==window?.webContents || event.senderFrame!==window.webContents.mainFrame)throw new Error('Untrusted window');
  return fn(...args);
};
const exclusive=fn=>async(...args)=>{
  if(busy)throw new Error('Wait for the current task to finish.');busy=true;
  try{return await fn(...args);}finally{busy=false;}
};
const isMac=process.platform==='darwin';
const cleanDescription=text=>String(text??'').replace(/\r/g,'').trim().slice(0,4000);
app.whenReady().then(async()=>{
  const binary=path.join(captureDirectory(app.isPackaged?process.resourcesPath:null),RECORDER_NAME);
  // Asked fresh each time: macOS caches the answer inside a running app.
  const screenAllowed=()=>{if(!isMac)return false;try{return JSON.parse(spawnSync(binary,['check'],{encoding:'utf8',timeout:5000}).stdout).screen===true;}catch{return false;}};
  const permissions=()=>({screen:screenAllowed()?'granted':'not granted',microphone:systemPreferences.getMediaAccessStatus('microphone'),accessibility:isMac&&systemPreferences.isTrustedAccessibilityClient(false)?'granted':'off (optional)'});
  const check=async()=>{const {config}=await readAi();return preflight({tools:[['Screen recorder',binary]],dataDir:payload,hardMinBytes:config.provider==='local'?HARD_MIN_DISK_BYTES:HARD_MIN_DISK_BYTES_REMOTE_AI});};
  if(isMac)spawn(binary,['warm'],{stdio:'ignore'}).on('error',()=>{}).unref(); // so the first recording misses nothing
  recorder=new ScreenRecorder({binary,exclude:[APP_ID],onUpdate:s=>send('record-state',s)});
  const nameDetector=async options=>{
    const detector=await createNameDetector({cacheDir:modelEnvironment.LOCAL_PLAYBOOKS_PRIVACY_CACHE,...options});
    if(!detector)throw new Error('The name-hiding model is missing. Run setup again in Settings.');
    return detector;
  };
  setup=new SetupManager({stateFile:path.join(payload,'setup.json'),onProgress:p=>send('setup-progress',p),
    preparePrivacy:async()=>{
      const detector=await nameDetector({allowDownload:true,onProgress:p=>{
        if(Number.isFinite(p.progress))send('setup-progress',{phase:'privacy',status:'running',percent:Math.round(p.progress)});
      }});
      try{await detector('Alice Smith lives at 12 Example Road.');}finally{await detector.close();}
    },
    prepareSummary:async()=>{
      // Built-in: download the model. Ollama / API key: just check the connection.
      const engine=await summaryEngine({allowDownload:true,onProgress:p=>{
        if(p.totalSize>0)send('setup-progress',{phase:'summary',status:'running',percent:Math.round(p.downloadedSize/p.totalSize*100)});
      }});
      try{await engine.complete('Reply with one word.','Say OK.');}finally{await engine.close();}
    },
    prepareAudio:async()=>{}
  });
  const local=url=>url.startsWith('file:')||url.startsWith('devtools:')||url.startsWith('data:');
  session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!local(details.url)}));
  // The page may use the microphone for a spoken description, and nothing else.
  const micOnly=(permission,details)=>permission==='media'&&!(details?.mediaTypes||[]).includes('video')&&details?.mediaType!=='video';
  session.defaultSession.setPermissionRequestHandler((contents,permission,callback,details)=>callback(contents===window?.webContents&&micOnly(permission,details)));
  session.defaultSession.setPermissionCheckHandler((contents,permission,_origin,details)=>contents===window?.webContents&&micOnly(permission,details));
  ipcMain.handle('ai-get',guarded(async()=>{
    const {config,apiKey}=await readAi();
    return {config,hasKey:Boolean(apiKey),providers:Object.fromEntries(Object.entries(PROVIDERS).map(([id,p])=>[id,{label:p.label,url:p.url||'',model:p.model||'',needsKey:p.needsKey,leavesComputer:p.leavesComputer}]))};
  }));
  ipcMain.handle('ai-save',guarded(exclusive(async input=>{
    const previous=await readAi();
    const config=await saveAi(input,input?.apiKey||null);
    // A saved choice changes what setup must prepare, so re-run the summary check.
    if(JSON.stringify(previous.config)!==JSON.stringify(config)||input?.apiKey){
      const state=await setup.status();if(state?.components?.summary){delete state.components.summary;state.completed=false;await fs.writeFile(path.join(payload,'setup.json'),JSON.stringify(state,null,2),{mode:0o600});}
    }
    return {config};
  })));
  ipcMain.handle('ai-test',guarded(exclusive(async()=>{
    const {config}=await readAi();
    if(config.provider==='local')return {ok:true,message:'Built-in model is checked during setup.'};
    const engine=await summaryEngine();
    try{const reply=await engine.complete('Reply with one word.','Say OK.');return {ok:true,message:`Connected to ${engine.name}. It replied: “${reply.trim().slice(0,40)}”`};}
    finally{await engine.close();}
  })));
  ipcMain.handle('setup-status',guarded(async()=>({state:await setup.status(),preflight:await check(),permissions:permissions(),mac:isMac})));
  ipcMain.handle('setup-run',guarded(exclusive(async()=>{
    if(!(await check()).ok)throw new Error('Fix the items marked ✗ first.');
    const {config}=await readAi();
    const builtIn=config.provider==='local';
    const answer=await dialog.showMessageBox(window,{type:'question',buttons:['Cancel','Set up'],cancelId:0,defaultId:1,
      message:'Set up Local Playbooks on this computer?',detail:builtIn?'Downloads the name-hiding model and the built-in AI (about 3 GB) unless they are already here. The built-in Llama model has Meta’s separate terms.':'Downloads the name-hiding model (about 1 GB) unless it is already here, and checks your AI connection.'});
    if(answer.response!==1)return {cancelled:true};
    return {state:await setup.run({audio:false})};
  })));
  ipcMain.handle('open-permissions',guarded(async kind=>{
    if(!['screen','microphone','accessibility'].includes(kind))throw new Error('Unknown permission');
    if(!isMac)return shell.openExternal('ms-settings:privacy-microphone');
    if(kind==='screen')spawnSync(binary,['ask'],{timeout:5000}); // adds the app to the list in System Settings
    if(kind==='accessibility')systemPreferences.isTrustedAccessibilityClient(true); // same, for the optional extra
    return shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${{screen:'Privacy_ScreenCapture',microphone:'Privacy_Microphone',accessibility:'Privacy_Accessibility'}[kind]}`);
  }));

  ipcMain.handle('record-start',guarded(exclusive(async description=>{
    if(!isMac)throw new Error('Recording is only available on Mac for now.');
    if(!(await setup.status())?.completed)throw new Error('Finish setup in Settings first.');
    if(!screenAllowed()){spawnSync(binary,['ask'],{timeout:5000});throw new Error('Allow Screen Recording for Local Playbooks in System Settings, then quit and reopen the app.');}
    const {id,folder}=await store.newRecording(cleanDescription(description));
    recordingId=id;
    try{await recorder.start(folder);}
    catch(error){recordingId=null;await fs.rm(folder,{recursive:true,force:true});
      throw new Error(error.message==='SCREEN_PERMISSION'?'Allow Screen Recording for Local Playbooks in System Settings, then quit and reopen the app.':error.message);}
    return {id};
  })));
  ipcMain.handle('record-stop',guarded(async()=>{const count=await recorder.stop();recordingId=null;return {count,waiting:await store.waiting()};}));
  ipcMain.handle('record-status',guarded(async()=>({state:recorder.state,count:recorder.count,waiting:recorder.child?null:await store.waiting()})));
  ipcMain.handle('generate',guarded(exclusive(async({id,description}={})=>{
    if(recorder.child)throw new Error('Press Stop first.');
    if(!(await setup.status())?.completed)throw new Error('Finish setup in Settings first.');
    await store.updateRecording(String(id),{description:cleanDescription(description)});
    send('progress','Getting ready');
    const detector=await nameDetector({allowDownload:false});
    let engine;
    try{
      engine=await summaryEngine();
      return await store.createReport({recordingId:String(id),detect:detector,engine,onStep:message=>send('progress',message)});
    }finally{await engine?.close();await detector.close();}
  })));

  ipcMain.handle('reports',guarded(()=>store.listReports()));
  ipcMain.handle('report',guarded(async id=>({report:await store.readReport(String(id)),chat:await store.chat(String(id))})));
  ipcMain.handle('picture',guarded((id,name)=>store.picture(String(id),String(name))));
  ipcMain.handle('picture-remove',guarded(async(id,name)=>{
    const answer=await dialog.showMessageBox(window,{type:'question',buttons:['Cancel','Remove picture'],cancelId:0,defaultId:0,message:'Remove this picture from the report?',detail:'The step stays. The picture in the report is deleted.'});
    if(answer.response!==1)return {cancelled:true};
    await store.removePicture(String(id),String(name));return {removed:true};
  }));
  ipcMain.handle('ask',guarded(exclusive(async(id,question)=>{
    const report=await store.readReport(String(id)),history=await store.chat(report.id);
    const engine=await summaryEngine();
    try{
      const text=await askReport({report,screens:await store.screens(report.id),history,question,engine});
      const chat=[...history,{role:'user',text:String(question).trim().slice(0,2000)},{role:'assistant',text}];
      await store.saveChat(report.id,chat);return chat;
    }finally{await engine.close();}
  })));
  ipcMain.handle('mic-allow',guarded(async()=>!isMac||systemPreferences.askForMediaAccess('microphone')));
  ipcMain.handle('transcribe',guarded(exclusive(async samples=>{
    if(!(samples instanceof Float32Array)||samples.length>16000*300)throw new Error('That recording is too long. Keep it under 5 minutes.');
    return transcribe(samples,{cacheDir:path.join(payload,'speech'),onProgress:p=>{if(p.status==='progress_total'||p.status==='progress')send('speech-progress',Math.round(p.progress||0));}});
  })));
  ipcMain.handle('clear-local-data',guarded(exclusive(async()=>{
    const answer=await dialog.showMessageBox(window,{type:'warning',buttons:['Cancel','Delete everything'],defaultId:0,cancelId:0,
      message:'Delete Local Playbooks data on this computer?',detail:'Stops recording and deletes this app’s recordings, reports, models, and setup. This cannot be undone.'});
    if(answer.response!==1)return {cancelled:true};
    await recorder.stop();await fs.rm(payload,{recursive:true,force:true});return {deleted:true};
  })));
  window=new BrowserWindow({width:980,height:780,minWidth:640,minHeight:560,title:'Local Playbooks',backgroundColor:'#f5f5f0',
    webPreferences:{preload:path.join(here,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));window.webContents.on('will-navigate',event=>event.preventDefault());
  await window.loadFile(path.join(here,'index.html'));
});
app.on('window-all-closed',()=>app.quit());
app.on('before-quit',event=>{
  if(quitting)return;
  if(busy){event.preventDefault();dialog.showMessageBox(window,{message:'Finish the current task before closing',detail:'Wait for setup or the report to finish before quitting.'});return;}
  if(!recorder?.child)return;event.preventDefault();quitting=true;recorder.stop().finally(()=>app.quit());
});
