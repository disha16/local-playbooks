const {contextBridge,ipcRenderer}=require('electron');
const call=channel=>(...args)=>ipcRenderer.invoke(channel,...args);
const on=channel=>fn=>ipcRenderer.on(channel,(_event,value)=>fn(value));
contextBridge.exposeInMainWorld('playbooks',{
  recordStart:call('record-start'),recordStop:call('record-stop'),recordStatus:call('record-status'),generate:call('generate'),
  reports:call('reports'),report:call('report'),picture:call('picture'),removePicture:call('picture-remove'),ask:call('ask'),
  micAllow:call('mic-allow'),transcribe:call('transcribe'),
  aiGet:call('ai-get'),aiSave:call('ai-save'),aiTest:call('ai-test'),
  setupStatus:call('setup-status'),setup:call('setup-run'),openPermission:call('open-permissions'),clear:call('clear-local-data'),
  onRecord:on('record-state'),onProgress:on('progress'),onSetupProgress:on('setup-progress'),onSpeechProgress:on('speech-progress')
});
