import { isProjectId, projectRecord, projectText } from './project-contract.ts';

export type CreatePayload = {kind:'create';title:string;description:string;visibility:'private'|'public'};
export type PendingCreate = {accountId:string;commandId:string;payload:CreatePayload};
type ReadResult = {status:'ready';pending:PendingCreate}|{status:'empty'}|{status:'unavailable'};
export type PendingCreateReadResult = ReadResult
  |{status:'marked';markers:string[]}
  |{status:'conflict';pending:PendingCreate;markers:string[]};
/** Require the exact reviewed journal before deleting any browser copy. */
export function sameProjectJournalSnapshot(reviewed:PendingCreateReadResult,current:PendingCreateReadResult):boolean {
  if(reviewed.status!==current.status||reviewed.status==='unavailable')return false;
  const sameMarkers=(a:string[],b:string[])=>{
    if(a.length!==b.length)return false;
    const left=[...a].sort(),right=[...b].sort();
    return left.every((value,index)=>value===right[index]);
  };
  const samePending=(a:PendingCreate,b:PendingCreate)=>a.accountId===b.accountId&&a.commandId===b.commandId
    &&JSON.stringify(a.payload)===JSON.stringify(b.payload);
  if(reviewed.status==='empty')return current.status==='empty';
  if(reviewed.status==='ready'&&current.status==='ready')return samePending(reviewed.pending,current.pending);
  if(reviewed.status==='marked'&&current.status==='marked')return sameMarkers(reviewed.markers,current.markers);
  return reviewed.status==='conflict'&&current.status==='conflict'
    &&samePending(reviewed.pending,current.pending)&&sameMarkers(reviewed.markers,current.markers);
}
/** Retry/recovery sends must still match the durable row after taking the account lock. */
export function canSendProjectCreate(item:PendingCreate,local:PendingCreateReadResult,requireSavedRow:boolean):boolean {
  const matches=(saved:PendingCreate)=>saved.commandId===item.commandId&&JSON.stringify(saved.payload)===JSON.stringify(item.payload);
  if(local.status==='ready')return matches(local.pending);
  if(requireSavedRow||local.status==='conflict')return false;
  if(local.status==='marked')return local.markers.length===1&&local.markers[0]===item.commandId;
  return local.status==='empty'||local.status==='unavailable';
}
type Scope='validation'|'preview';
const dbName=(scope:Scope)=>`idealab-mec-${scope}-project-create-v1`, storeName='pending';
const prefix=(accountId:string,scope:Scope)=>`idealab-mec:${scope}-project-create:v1:${accountId}:`;
export type ProjectJournalLockResult<T>={status:'acquired';value:T}|{status:'unavailable'}|{status:'callback_failed'};
/** Serialize send and reviewed cleanup across same-origin tabs; fail closed if Web Locks are unavailable. */
export async function withProjectJournalLock<T>(accountId:string,scope:Scope,work:()=>Promise<T>):Promise<ProjectJournalLockResult<T>> {
  if(!isProjectId(accountId)||typeof navigator==='undefined'||!navigator.locks?.request)return {status:'unavailable'};
  let callbackEntered=false;
  try {
    const value=await navigator.locks.request(`${dbName(scope)}:${accountId}`,{mode:'exclusive'},async()=>{callbackEntered=true;return work();});
    return {status:'acquired',value};
  }catch{return {status:callbackEntered?'callback_failed':'unavailable'};}
}
function markers(accountId:string,scope:Scope):string[] {
  const found:string[]=[];const start=prefix(accountId,scope);
  for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(key?.startsWith(start))found.push(key.slice(start.length));}
  return found;
}
export function projectMarkers(accountId:string,scope:Scope='validation'):string[] {
  if(!isProjectId(accountId))return [];
  try {const result=markers(accountId,scope);return result.length<=10&&result.every(isProjectId)?result:[];}catch{return [];}
}
/** Clear only reviewed stale markers while preserving the server's active command marker. */
export function clearReviewedStaleProjectMarkers(accountId:string,preserveCommandId:string|null,expectedMarkers:string[],scope:Scope='validation'):boolean {
  if(!isProjectId(accountId)||(preserveCommandId!==null&&!isProjectId(preserveCommandId))||!Array.isArray(expectedMarkers)
    ||expectedMarkers.length<1||expectedMarkers.length>10||(preserveCommandId!==null&&!expectedMarkers.includes(preserveCommandId))
    ||new Set(expectedMarkers).size!==expectedMarkers.length||!expectedMarkers.every(isProjectId))return false;
  try {
    const current=markers(accountId,scope);
    if(current.length!==expectedMarkers.length||current.some(marker=>!expectedMarkers.includes(marker)))return false;
    for(const marker of expectedMarkers)if(marker!==preserveCommandId)localStorage.removeItem(prefix(accountId,scope)+marker);
    const remaining=markers(accountId,scope);
    return preserveCommandId===null?remaining.length===0:remaining.length===1&&remaining[0]===preserveCommandId;
  }catch{return false;}
}
function parse(value:unknown,accountId:string):PendingCreate|null {
  if(!projectRecord(value,['accountId','commandId','payload'])||value.accountId!==accountId||!isProjectId(value.commandId)
    ||!projectRecord(value.payload,['kind','title','description','visibility']))return null;
  const p=value.payload;
  if(p.kind!=='create'||!projectText(p.title,160)||p.title!==p.title.trim()||!projectText(p.description,4000,true)||p.description!==p.description.trim()
    ||(p.visibility!=='private'&&p.visibility!=='public'))return null;
  return {accountId,commandId:value.commandId,payload:{kind:'create',title:p.title,description:p.description,visibility:p.visibility}};
}
async function open(scope:Scope):Promise<IDBDatabase> {
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(dbName(scope),1);let blocked=false;
    req.onupgradeneeded=()=>req.result.createObjectStore(storeName,{keyPath:'accountId'});
    req.onerror=()=>reject(req.error);req.onblocked=()=>{blocked=true;reject(new Error('Journal unavailable'));};
    req.onsuccess=()=>{if(blocked)req.result.close();else resolve(req.result);};
  });
}
export async function readPendingCreate(accountId:string,scope:Scope='validation'):Promise<PendingCreateReadResult> {
  if(!isProjectId(accountId))return {status:'unavailable'};
  let db:IDBDatabase|undefined;
  try {db=await open(scope);return await new Promise((resolve,reject)=>{
    const tx=db!.transaction(storeName,'readonly'),get=tx.objectStore(storeName).get(accountId);
    get.onsuccess=()=>{try {const saved=get.result===undefined?null:parse(get.result,accountId),m=markers(accountId,scope);
      if(m.length>10||!m.every(isProjectId)){resolve({status:'unavailable'});return;}
      if(get.result===undefined){resolve(m.length?{status:'marked',markers:m}:{status:'empty'});return;}
      if(!saved){resolve({status:'unavailable'});return;}
      resolve(m.every(id=>id===saved.commandId)?{status:'ready',pending:saved}:{status:'conflict',pending:saved,markers:m});
    }catch{resolve({status:'unavailable'});}};
    tx.onerror=tx.onabort=()=>reject(tx.error);
  });}catch{return {status:'unavailable'};}finally{db?.close();}
}
/** One transaction per account prevents competing tabs from replacing a command. */
export async function preparePendingCreate(accountId:string,commandId:string,payload:CreatePayload,scope:Scope='validation'):Promise<ReadResult> {
  const incoming=parse({accountId,commandId,payload},accountId);
  if(!incoming||!isProjectId(accountId))return {status:'unavailable'};
  let db:IDBDatabase|undefined;
  try {db=await open(scope);return await new Promise((resolve,reject)=>{
    const tx=db!.transaction(storeName,'readwrite'),store=tx.objectStore(storeName),get=store.get(accountId);let pending:PendingCreate|null=null;
    get.onsuccess=()=>{try {const m=markers(accountId,scope);
      if(get.result!==undefined){pending=parse(get.result,accountId);if(!pending||m.some(id=>id!==pending!.commandId))tx.abort();}
      else if(m.length)tx.abort();else {pending=incoming;store.add(incoming);}
    }catch{tx.abort();}};
    tx.oncomplete=()=>resolve(pending?{status:'ready',pending}:{status:'unavailable'});tx.onerror=tx.onabort=()=>reject(tx.error);
  });}catch{return {status:'unavailable'};}finally{db?.close();}
}
export function markPendingCreate(pending:PendingCreate,scope:Scope='validation'):boolean {
  try {if(!parse(pending,pending.accountId)||markers(pending.accountId,scope).some(id=>id!==pending.commandId))return false;
    const key=prefix(pending.accountId,scope)+pending.commandId;localStorage.setItem(key,'1');return localStorage.getItem(key)==='1';
  }catch{return false;}
}
/** Clear only after the server confirms the exact owned create command. */
export async function clearConfirmedCreate(accountId:string,commandId:string,scope:Scope='validation'):Promise<boolean> {
  if(!isProjectId(accountId)||!isProjectId(commandId))return false;
  let db:IDBDatabase|undefined;
  try {db=await open(scope);return await new Promise((resolve,reject)=>{
    const tx=db!.transaction(storeName,'readwrite'),store=tx.objectStore(storeName),get=store.get(accountId);let safe=false;
    const removeMarker=()=>{try{localStorage.removeItem(prefix(accountId,scope)+commandId);return true;}catch{return false;}};
    get.onsuccess=()=>{const saved=get.result===undefined?null:parse(get.result,accountId);
      if(get.result===undefined){try{safe=localStorage.getItem(prefix(accountId,scope)+commandId)==='1'&&removeMarker();}catch{safe=false;}}
      else if(saved?.commandId===commandId){if(removeMarker()){safe=true;store.delete(accountId);}}
      else if(saved){try{safe=localStorage.getItem(prefix(accountId,scope)+commandId)==='1'&&removeMarker();}catch{safe=false;}}};
    tx.oncomplete=()=>resolve(safe);
    tx.onerror=tx.onabort=()=>reject(tx.error);
  });}catch{return false;}finally{db?.close();}
}

/** Remove one exact, explicitly reviewed stale local note without changing server state. */
export async function discardReviewedLocalCreate(reviewed:PendingCreate,scope:Scope='validation',preserveMarkerCommandId?:string):Promise<boolean> {
  let snapshot:PendingCreate|null;
  try {snapshot=parse(reviewed,reviewed.accountId);}catch{return false;}
  if(!snapshot)return false;
  const {accountId,commandId}=snapshot;
  const preserve=preserveMarkerCommandId&&isProjectId(preserveMarkerCommandId)&&preserveMarkerCommandId!==commandId?preserveMarkerCommandId:null;
  let db:IDBDatabase|undefined;
  try {db=await open(scope);return await new Promise((resolve,reject)=>{
    const tx=db!.transaction(storeName,'readwrite'),store=tx.objectStore(storeName),get=store.get(accountId);let safe=false;
    get.onsuccess=()=>{try {
      const saved=get.result===undefined?null:parse(get.result,accountId);
      const currentMarkers=markers(accountId,scope);
      const allowed=new Set([commandId,...(preserve?[preserve]:[])]);
      const markerSet=new Set(currentMarkers);
      const sameReviewedNote=saved?.accountId===snapshot.accountId&&saved.commandId===snapshot.commandId
        &&JSON.stringify(saved.payload)===JSON.stringify(snapshot.payload);
      if(sameReviewedNote&&markerSet.size<=allowed.size&&[...markerSet].every(marker=>allowed.has(marker))) {
        localStorage.removeItem(prefix(accountId,scope)+commandId);safe=true;store.delete(accountId);
      }
    }catch{tx.abort();}};
    tx.oncomplete=()=>resolve(safe);
    tx.onerror=tx.onabort=()=>reject(tx.error);
  });}catch{return false;}finally{db?.close();}
}

/** Clear an exact, user-reviewed browser journal after the server recovery slot is confirmed clear. */
export async function clearReviewedLocalProjectJournal(accountId:string,rowCommandId:string|null,expectedMarkers:string[],scope:Scope='validation'):Promise<boolean> {
  if(!isProjectId(accountId)||(rowCommandId!==null&&!isProjectId(rowCommandId))||!Array.isArray(expectedMarkers)
    ||expectedMarkers.length>10||new Set(expectedMarkers).size!==expectedMarkers.length||!expectedMarkers.every(isProjectId))return false;
  let db:IDBDatabase|undefined;
  try {db=await open(scope);return await new Promise((resolve,reject)=>{
    const tx=db!.transaction(storeName,'readwrite'),store=tx.objectStore(storeName),get=store.get(accountId);let safe=false;
    get.onsuccess=()=>{try {
      const raw=get.result;
      const saved=raw===undefined?null:parse(raw,accountId);
      const rowMatches=rowCommandId===null?raw===undefined:saved?.commandId===rowCommandId;
      const currentMarkers=markers(accountId,scope);
      const exactMarkers=currentMarkers.length===expectedMarkers.length&&currentMarkers.every(marker=>expectedMarkers.includes(marker));
      if(!rowMatches||!exactMarkers)return;
      for(const marker of expectedMarkers)localStorage.removeItem(prefix(accountId,scope)+marker);
      if(rowCommandId!==null)store.delete(accountId);
      safe=true;
    }catch{tx.abort();}};
    tx.oncomplete=()=>{try{resolve(safe&&markers(accountId,scope).length===0);}catch{resolve(false);}};
    tx.onerror=tx.onabort=()=>reject(tx.error);
  });}catch{return false;}finally{db?.close();}
}
