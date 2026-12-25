'use client';
import Link from 'next/link';
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from 'react';
import {useRouter} from 'next/navigation';
import {acknowledgeProjectCreate,changeProject,findUnresolvedProjectCreate} from '@/app/app/projects/actions';
import {assessProjectCreateJournal,buildProjectCommand,distinctProjectCommandId,type ProjectCreateIntent} from './project-command';
import {planProjectAccountRecheck} from './project-account-recheck';
import {recoveryNoteActionLabel,recoveryNoteSummary} from './project-recovery-copy';
import {canSendProjectCreate,clearConfirmedCreate,clearReviewedLocalProjectJournal,clearReviewedStaleProjectMarkers,discardReviewedLocalCreate,markPendingCreate,preparePendingCreate,projectMarkers,readPendingCreate,sameProjectJournalSnapshot,withProjectJournalLock,type CreatePayload,type PendingCreate,type PendingCreateReadResult} from './pending-create';

/** The database intent is authoritative; the browser journal is an extra retry aid. */
export function ProjectCreate({accountId,initialCommandId,preview=false}:{accountId:string;initialCommandId:string;preview?:boolean}) {
  const router=useRouter();
  const id=`create-${useId().replaceAll(':','')}`;
  const scope=preview?'preview':'validation';
  const [commandId,setCommandId]=useState(initialCommandId);
  const [createGeneration,setCreateGeneration]=useState<string|null>(null);
  const [checking,setChecking]=useState(true),[sending,setSending]=useState(false),[unavailable,setUnavailable]=useState(false);
  const [journalAcknowledgementReady,setJournalAcknowledgementReady]=useState(false);
  const [postAcknowledgementJournal,setPostAcknowledgementJournal]=useState<PendingCreateReadResult|null>(null);
  const [reviewedPostAcknowledgementJournal,setReviewedPostAcknowledgementJournal]=useState(false);
  const [pending,setPending]=useState<PendingCreate|null>(null),[recovery,setRecovery]=useState<ProjectCreateIntent|null>(null);
  const [markers,setMarkers]=useState<string[]>([]),[message,setMessage]=useState('');
  const [staleMarkers,setStaleMarkers]=useState<string[]>([]),[reviewedStaleMarkers,setReviewedStaleMarkers]=useState(false);
  const [olderLocal,setOlderLocal]=useState<PendingCreate|null>(null),[localJournalUnavailable,setLocalJournalUnavailable]=useState(false),[reviewedOlderLocal,setReviewedOlderLocal]=useState(false);
  const [title,setTitle]=useState(''),[description,setDescription]=useState(''),[visibility,setVisibility]=useState('private');
  const [savedCopy,setSavedCopy]=useState<CreatePayload|null>(null);
  const account=useRef<string|null>(accountId),busy=useRef(false);
  const initialServerCheck=useRef(true);
  const deferredAccountRecheck=useRef(false);
  const feedback=useRef<HTMLParagraphElement>(null);
  useEffect(()=>{if(message)feedback.current?.focus();},[message]);
  useLayoutEffect(()=>{
    const changed=account.current!==accountId;
    account.current=accountId;
    if(changed){
      initialServerCheck.current=true;busy.current=false;
      deferredAccountRecheck.current=false;
      setChecking(true);setSending(false);setUnavailable(false);setJournalAcknowledgementReady(false);
      setPostAcknowledgementJournal(null);setReviewedPostAcknowledgementJournal(false);setPending(null);setRecovery(null);
      setMarkers([]);setStaleMarkers([]);setReviewedStaleMarkers(false);setOlderLocal(null);setReviewedOlderLocal(false);
      setLocalJournalUnavailable(false);setSavedCopy(null);setTitle('');setDescription('');setVisibility('private');setMessage('');
    }
    return()=>{account.current=null;};
  },[accountId]);

  useEffect(()=>{
    let active=true;initialServerCheck.current=true;
    void (async()=>{
      try {
        if(!preview) {
          const server=await findUnresolvedProjectCreate(accountId);
          if(!active)return;
          if(server.status==='account_changed'){account.current=null;router.replace('/app');return;}
          if(server.status==='unavailable') {
            setUnavailable(true);setChecking(false);setMessage('The server could not check for an earlier project. New creations are paused until its status can be confirmed.');return;
          }
          setCreateGeneration(server.generation);
          if(server.status==='unresolved') {
            const local=await readPendingCreate(accountId,scope);
            if(!active)return;
            const assessment=assessProjectCreateJournal(local,server.intent);
            setOlderLocal(assessment.olderLocal);setReviewedOlderLocal(false);
            setLocalJournalUnavailable(assessment.journalUnavailable);
            setJournalAcknowledgementReady(assessment.canAcknowledge);
            setStaleMarkers(assessment.staleMarkers);setReviewedStaleMarkers(false);
            setMarkers(local.status==='unavailable'?projectMarkers(accountId,scope)
              :assessment.markers);
            setRecovery(server.intent);setChecking(false);return;
          }
        }
        const local=await readPendingCreate(accountId,scope);
        if(!active)return;
        if(local.status==='marked'||local.status==='conflict'){
          setPostAcknowledgementJournal(local);setReviewedPostAcknowledgementJournal(false);
          setPending(null);setSavedCopy(local.status==='conflict'?local.pending.payload:null);
          setUnavailable(false);setLocalJournalUnavailable(false);setMarkers(local.markers);
          setOlderLocal(null);setReviewedOlderLocal(false);setChecking(false);
          setMessage('A browser submission needs review. The server will be checked again before this exact note can be cleared.');return;
        }
        setSavedCopy(local.status==='ready'?local.pending.payload:null);
        setPending(local.status==='ready'?local.pending:null);
        setUnavailable(local.status==='unavailable');
        setLocalJournalUnavailable(local.status==='unavailable');
        setOlderLocal(null);setReviewedOlderLocal(false);setStaleMarkers([]);setReviewedStaleMarkers(false);
        setMarkers(local.status==='unavailable'?projectMarkers(accountId,scope):[]);
        setChecking(false);
      } catch {
        if(active){setUnavailable(true);setChecking(false);setMessage('The earlier project status could not be confirmed. New creations are paused for now.');}
      } finally {if(active)initialServerCheck.current=false;}
    })();
    return()=>{active=false;};
  },[accountId,scope,preview,router]);

  function showSaved(item:PendingCreate,projectId:string) {
    setPending(null);
    setUnavailable(false);
    setJournalAcknowledgementReady(true);
    setRecovery({commandId:item.commandId,projectId,payload:item.payload});
    setMessage('Your project is saved. Review it below, then acknowledge it before starting another project.');
  }

  const freshCommandId=useCallback((avoiding:string[]=[]):string=>{
    return distinctProjectCommandId([commandId,...avoiding],globalThis.crypto.randomUUID());
  },[commandId]);

  const refreshServerIntent=useCallback(async()=>{
    const current=await findUnresolvedProjectCreate(accountId);
    if(account.current!==accountId)return;
    if(current.status==='account_changed'){account.current=null;router.replace('/app');return;}
    if(current.status==='unresolved'){
      setCreateGeneration(current.generation);
      const local=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      const assessment=assessProjectCreateJournal(local,current.intent);
      setOlderLocal(assessment.olderLocal);setReviewedOlderLocal(false);
      setLocalJournalUnavailable(assessment.journalUnavailable);
      setJournalAcknowledgementReady(assessment.canAcknowledge);
      setStaleMarkers(assessment.staleMarkers);setReviewedStaleMarkers(false);
      setMarkers(local.status==='unavailable'?projectMarkers(accountId,scope)
        :assessment.markers);
      setRecovery(current.intent);setUnavailable(false);if(!deferredAccountRecheck.current)setChecking(false);return;
    }
    if(current.status==='clear'){
      setCreateGeneration(current.generation);
      const local=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      setRecovery(null);setOlderLocal(null);setPending(local.status==='ready'?local.pending:null);
      setSavedCopy(local.status==='ready'||local.status==='conflict'?local.pending.payload:null);
      setLocalJournalUnavailable(local.status==='unavailable');setJournalAcknowledgementReady(false);
      setStaleMarkers([]);setReviewedStaleMarkers(false);setReviewedOlderLocal(false);
      setPostAcknowledgementJournal(null);setReviewedPostAcknowledgementJournal(false);
      setMarkers(local.status==='marked'||local.status==='conflict'?local.markers
        :local.status==='unavailable'?projectMarkers(accountId,scope):[]);
      setUnavailable(local.status==='unavailable');
      if(!deferredAccountRecheck.current)setChecking(false);
      if(local.status==='marked'||local.status==='conflict'){
        setPostAcknowledgementJournal(local);
        setMessage('No unresolved server project remains. Review this browser-only note before clearing it.');return;
      }
      if(local.status==='ready'){
        setMessage('No unresolved server project remains. The saved browser submission is available for an exact retry.');return;
      }
      if(local.status==='unavailable'){
        setMessage('No unresolved server project remains, but this browser’s saved submission could not be checked. Restore storage access before starting another.');return;
      }
      try {setCommandId(freshCommandId());setMessage('No unresolved server project remains. Check My projects before starting another.');}
      catch {setUnavailable(true);setMessage('No unresolved server project remains. Reload before starting another.');}
      return;
    }
    setJournalAcknowledgementReady(false);setUnavailable(true);setPending(null);setRecovery(null);setSavedCopy(null);
    setPostAcknowledgementJournal(null);setMarkers([]);setTitle('');setDescription('');
    setMessage('The server could not confirm which project needs recovery. New creations remain paused.');
    if(!deferredAccountRecheck.current)setChecking(false);
  },[accountId,scope,freshCommandId,router]);

  useEffect(()=>{
    if(preview)return;
    let active=true,inFlight=false,lastChecked=0;
    const clearMemberState=()=>{
      account.current=null;setChecking(true);setSending(false);setUnavailable(true);
      setJournalAcknowledgementReady(false);setPostAcknowledgementJournal(null);setReviewedPostAcknowledgementJournal(false);
      setPending(null);setRecovery(null);setMarkers([]);setStaleMarkers([]);setReviewedStaleMarkers(false);
      setOlderLocal(null);setReviewedOlderLocal(false);setLocalJournalUnavailable(false);setSavedCopy(null);
      setTitle('');setDescription('');setVisibility('private');
    };
    const recheck=async()=>{
      const now=Date.now();
      const decision=planProjectAccountRecheck({active,initialCheck:initialServerCheck.current,visible:document.visibilityState==='visible',inFlight,busy:busy.current,
        deferred:deferredAccountRecheck.current,lastCheckedAt:lastChecked,now});
      if(decision==='skip')return;
      setChecking(true);
      if(decision==='defer'){deferredAccountRecheck.current=true;return;}
      deferredAccountRecheck.current=false;inFlight=true;lastChecked=now;
      try {
        await refreshServerIntent();
      } catch {
        if(active){clearMemberState();setChecking(false);setMessage('The signed-in account could not be rechecked. Reload before continuing.');}
      } finally {inFlight=false;}
    };
    window.addEventListener('focus',recheck);
    document.addEventListener('visibilitychange',recheck);
    return()=>{active=false;window.removeEventListener('focus',recheck);document.removeEventListener('visibilitychange',recheck);};
  },[accountId,preview,refreshServerIntent,router]);

  function finishBusy(){
    busy.current=false;
    if(deferredAccountRecheck.current&&typeof document!=='undefined'&&document.visibilityState==='visible')window.dispatchEvent(new Event('focus'));
  }

  async function recheckRecovery() {
    if(!recovery||busy.current)return;
    busy.current=true;setSending(true);
    try {await refreshServerIntent();}
    catch {if(account.current===accountId)setMessage('The saved recovery status could not be refreshed. Your submission remains unchanged.');}
    finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function send(item:PendingCreate,generation:string|null=createGeneration,requireSavedRow=false) {
    if(account.current!==item.accountId)return;
    if(preview){setMessage('Design preview only. No project was submitted.');return;}
    if(!generation){setUnavailable(true);setMessage('The server could not confirm the current project creation status. Reload before trying again.');return;}
    const form=new FormData();form.set('expected_account',item.accountId);form.set('command_id',item.commandId);
    form.set('create_generation',generation);
    for(const [key,value] of Object.entries(item.payload))form.set(key,value);
    try {
      const locked=await withProjectJournalLock(item.accountId,scope,async()=>{
        const local=await readPendingCreate(item.accountId,scope);
        if(!canSendProjectCreate(item,local,requireSavedRow))return {kind:'journal_conflict' as const,local};
        if(!markPendingCreate(item,scope))return {kind:'journal_conflict' as const,local};
        return {kind:'response' as const,result:await changeProject({status:'idle',message:''},form)};
      });
      if(account.current!==item.accountId)return;
      if(locked.status==='callback_failed'){
        setUnavailable(true);setMessage('The project request result could not be confirmed. Reload to check the server recovery status before continuing.');return;
      }
      if(locked.status==='unavailable'){
        setUnavailable(true);setMessage('This browser could not coordinate project recovery across tabs. No project was submitted; reload in a browser with cross-tab locking enabled.');return;
      }
      if(locked.value.kind==='journal_conflict'){
        const local=locked.value.local;
        let commandReady=true;
        if(local.status==='marked'){
          setPending(null);setRecovery(null);setOlderLocal(null);setReviewedOlderLocal(false);
          setPostAcknowledgementJournal(local);setReviewedPostAcknowledgementJournal(false);
          setSavedCopy(null);setUnavailable(false);setLocalJournalUnavailable(false);setMarkers(local.markers);
          setMessage('Browser recovery markers changed. Review them before continuing.');return;
        }
        if(local.status==='conflict'){
          setPending(null);setRecovery(null);setOlderLocal(null);setReviewedOlderLocal(false);
          setPostAcknowledgementJournal(local);setReviewedPostAcknowledgementJournal(false);
          setSavedCopy(local.pending.payload);setUnavailable(false);setLocalJournalUnavailable(false);setMarkers(local.markers);
          setMessage('Another browser changed the saved submission. Review it before continuing.');return;
        }
        if(local.status==='ready'){
          setPending(local.pending);setSavedCopy(local.pending.payload);setOlderLocal(null);setReviewedOlderLocal(false);
          setMarkers([]);
        }else{
          setPending(null);setOlderLocal(null);setReviewedOlderLocal(false);setMarkers(local.status==='unavailable'?projectMarkers(item.accountId,scope):[]);
          setSavedCopy(local.status==='empty'?null:item.payload);
          if(local.status==='empty')try{setCommandId(freshCommandId([item.commandId]));}catch{commandReady=false;}
        }
        setUnavailable(local.status==='unavailable'||!commandReady);
        setLocalJournalUnavailable(local.status==='unavailable');
        setMessage(local.status==='empty'?'The saved browser note was cleared in another tab. Review your details and start a fresh project if you still want to submit it.':'Another browser changed the saved submission. Review the current browser note before retrying.');return;
      }
      const result=locked.value.result;
      if(account.current!==item.accountId)return;
      if(result.status==='saved'&&result.projectId){showSaved(item,result.projectId);return;}
      if(result.status==='unresolved_create'){await refreshServerIntent();return;}
      if(result.status==='stale_create'){await refreshServerIntent();return;}
      setMessage('We could not confirm creation. Check My projects or retry the saved submission with the same details.');
    } catch {
      if(account.current===item.accountId)setMessage('We could not confirm creation. Check My projects or retry the saved submission with the same details.');
    }
  }

  async function create(form:FormData) {
    if(checking||unavailable||recovery||pending||busy.current)return;
    if(!preview&&!createGeneration){setUnavailable(true);setMessage('The server could not confirm the current project creation status. Reload before trying again.');return;}
    form.set('command_id',commandId);form.set('kind','create');
    const input=buildProjectCommand(form);
    if(!input||input.kind!=='create'){setMessage('Check the title, description and visibility.');return;}
    busy.current=true;setSending(true);
    try {
      const result=await preparePendingCreate(accountId,commandId,input.p_command as CreatePayload,scope);
      if(account.current!==accountId)return;
      if(result.status==='ready'){
        setPending(result.pending);
        if(JSON.stringify(result.pending.payload)!==JSON.stringify(input.p_command)){
          setMessage('An earlier creation is unresolved. Review and retry its saved details before sending a different project.');return;
        }
        await send(result.pending,createGeneration,true);return;
      }
      // Local storage can fail. The server-side intent still prevents duplicate creates.
      const direct:PendingCreate={accountId,commandId,payload:input.p_command as CreatePayload};
      setSavedCopy(direct.payload);
      if(preview){setUnavailable(true);setMarkers(projectMarkers(accountId,scope));setMessage('This browser could not safely save a preview retry. The design preview did not submit anything.');return;}
      await send(direct,createGeneration);
    } finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function retry() {
    if(busy.current)return;busy.current=true;setSending(true);
    try {
      const result=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      if(result.status==='conflict'){
        setPending(null);setRecovery(null);setOlderLocal(null);setReviewedOlderLocal(false);
        setPostAcknowledgementJournal(result);setReviewedPostAcknowledgementJournal(false);
        setLocalJournalUnavailable(false);setUnavailable(false);setMarkers(result.markers);
        setMessage('A different browser submission is still saved. Review it before retrying this project.');return;
      }
      if(result.status==='marked'){
        setPending(null);setRecovery(null);setPostAcknowledgementJournal(result);setReviewedPostAcknowledgementJournal(false);
        setUnavailable(false);setLocalJournalUnavailable(false);setMarkers(result.markers);
        setMessage('Browser recovery markers changed. Review them before continuing.');return;
      }
      if(result.status==='empty'){
        setPending(null);setUnavailable(false);setLocalJournalUnavailable(false);setMarkers([]);
        try{setCommandId(freshCommandId(pending?[pending.commandId]:[]));}catch{setUnavailable(true);setMessage('The saved note was cleared elsewhere. Reload before starting another project.');return;}
        setMessage('The saved browser note was cleared elsewhere. Review your details and start a fresh project if you still want to submit it.');return;
      }
      if(result.status==='unavailable'){
        setSavedCopy(pending?.payload??savedCopy);setPending(null);setUnavailable(true);setMarkers(projectMarkers(accountId,scope));
        setMessage('The saved submission could not be checked. Its browser data is protected; restore storage access before retrying.');return;
      }
      if(result.status!=='ready'){
        setUnavailable(true);setMarkers(projectMarkers(accountId,scope));
        setMessage('The saved submission is no longer available. Check My projects before starting another.');return;
      }
      const item=result.pending;
      setPending(item);await send(item,createGeneration,true);
    } finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function recover(marker:string) {
    if(preview){setMessage('Design preview only. No submission was checked.');return;}
    if(busy.current)return;busy.current=true;setSending(true);
    try {
      const local=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      if(local.status==='ready'&&local.pending.commandId===marker){setPending(local.pending);await send(local.pending,createGeneration,true);return;}
      if(local.status==='conflict'){
        setOlderLocal(local.pending);setReviewedOlderLocal(false);setLocalJournalUnavailable(false);setMarkers(local.markers);
      }
      const server=await findUnresolvedProjectCreate(accountId);
      if(account.current!==accountId)return;
      if(server.status==='unresolved'&&server.intent.commandId===marker){await refreshServerIntent();return;}
      setMessage('That browser marker has no matching server recovery record. Check My projects before trying again.');
    } catch {if(account.current===accountId)setMessage('We could not confirm the earlier creation. Check My projects and try again later.');}
    finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function acknowledge() {
    if(!recovery||(!recovery.projectId&&!recovery.payload)||busy.current)return;
    if(olderLocal){setMessage('Review and clear this device’s older saved submission before acknowledging the current project.');return;}
    busy.current=true;setSending(true);
    try {
      const locked=await withProjectJournalLock(accountId,scope,async()=>{
      setCreateGeneration(null);
      // The server slot is still active, so clear only a matching browser retry note
      // before acknowledging. This prevents a stale local journal from blocking or
      // reopening a different project after the server slot has been cleared.
      const local=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      if(local.status==='unavailable'){
        setLocalJournalUnavailable(true);setMarkers(projectMarkers(accountId,scope));
        setJournalAcknowledgementReady(false);setStaleMarkers([]);setReviewedStaleMarkers(false);setOlderLocal(null);setReviewedOlderLocal(false);
        setMessage('This browser’s saved project could not be checked. Restore access to its local storage before acknowledging this project.');return;
      }
      const assessment=assessProjectCreateJournal(local,recovery);
      if(!assessment.canAcknowledge){
        setOlderLocal(assessment.olderLocal);setReviewedOlderLocal(false);
        setLocalJournalUnavailable(assessment.journalUnavailable);setJournalAcknowledgementReady(false);
        setStaleMarkers(assessment.staleMarkers);setReviewedStaleMarkers(false);setMarkers(assessment.markers);
        setMessage(assessment.staleMarkers.length
          ?'The browser markers changed. Review and clear only the listed stale markers before acknowledging this project.'
          :'A different browser submission needs review before acknowledging this project.');return;
      }
      if((local.status==='ready'||local.status==='marked')
        &&!await clearConfirmedCreate(accountId,recovery.commandId,scope)) {
        setMessage('The saved browser recovery note could not be cleared. Try again before continuing.');return;
      }
      const afterClear=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      if(afterClear.status!=='empty'){
        if(afterClear.status==='ready'||afterClear.status==='conflict'){
          setOlderLocal(afterClear.pending);setReviewedOlderLocal(false);setLocalJournalUnavailable(false);
          setMarkers(afterClear.status==='conflict'?afterClear.markers:[]);
          setMessage('Another browser submission appeared. Review it before acknowledging this project.');
        }else{
          setOlderLocal(null);setReviewedOlderLocal(false);setLocalJournalUnavailable(true);
          setMarkers(afterClear.status==='marked'?afterClear.markers:projectMarkers(accountId,scope));
          setMessage('This browser’s saved project status is still unclear. Resolve it before acknowledging this project.');
        }
        return;
      }
      const result=await acknowledgeProjectCreate(recovery.commandId,accountId);
      if(account.current!==accountId)return;
      if(result.status!=='acknowledged'){await refreshServerIntent();return;}
      try {setCommandId(freshCommandId([recovery.commandId]));}
      catch {setUnavailable(true);setJournalAcknowledgementReady(false);setMessage('Your project was recovered. Reload before starting another project.');return;}
      const current=await findUnresolvedProjectCreate(accountId);
      if(account.current!==accountId)return;
      if(current.status==='unresolved'){
        setCreateGeneration(current.generation);
        const local=await readPendingCreate(accountId,scope);
        if(account.current!==accountId)return;
        const assessment=assessProjectCreateJournal(local,current.intent);
        setOlderLocal(assessment.olderLocal);setReviewedOlderLocal(false);setLocalJournalUnavailable(assessment.journalUnavailable);
        setJournalAcknowledgementReady(assessment.canAcknowledge);
        setStaleMarkers(assessment.staleMarkers);setReviewedStaleMarkers(false);
        setMarkers(local.status==='unavailable'?projectMarkers(accountId,scope):assessment.markers);
        setRecovery(current.intent);setUnavailable(false);setMessage('Another project creation needs recovery before continuing.');return;
      }
       if(current.status!=='clear'){setJournalAcknowledgementReady(false);setUnavailable(true);setMessage('Your project was acknowledged, but the server could not confirm that the recovery queue is clear. Reload before continuing.');return;}
      setCreateGeneration(current.generation);
       const remaining=await readPendingCreate(accountId,scope);
       if(account.current!==accountId)return;
       if(remaining.status!=='empty'){
         setPostAcknowledgementJournal(remaining);setReviewedPostAcknowledgementJournal(false);
         setRecovery(null);setPending(null);setJournalAcknowledgementReady(false);
         setOlderLocal(null);setReviewedOlderLocal(false);setLocalJournalUnavailable(remaining.status!=='ready');
         setMarkers(remaining.status==='marked'||remaining.status==='conflict'?remaining.markers
           :remaining.status==='unavailable'?projectMarkers(accountId,scope):[]);
         setUnavailable(remaining.status==='unavailable');
         setMessage('Another browser submission appeared while recovery was finishing. Review it before starting another project.');return;
       }
       setPostAcknowledgementJournal(null);
      const sameRecoveredDraft=!!recovery.payload&&title.trim()===recovery.payload.title
        &&description.trim()===recovery.payload.description&&visibility===recovery.payload.visibility;
       setRecovery(null);setPending(null);setUnavailable(false);setJournalAcknowledgementReady(false);setMarkers([]);
      if(sameRecoveredDraft){setTitle('');setDescription('');setVisibility('private');}
       if(account.current===accountId)setMessage('Recovered. You can start another project when you’re ready.');
      });
      if(locked.status==='callback_failed'){setUnavailable(true);setJournalAcknowledgementReady(false);setMessage('The recovery result could not be confirmed. Reload to check its server status before continuing.');}
      else if(locked.status==='unavailable')setMessage('This browser could not coordinate recovery with another tab. No recovery data was cleared; reload and try again.');
    } catch {if(account.current===accountId)setMessage('The project is still protected. Retry this acknowledgment or reload the page.');}
    finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function clearStaleMarkers() {
    if(!recovery||!staleMarkers.length||!reviewedStaleMarkers||busy.current)return;
    busy.current=true;setSending(true);
    try {
      const locked=await withProjectJournalLock(accountId,scope,async()=>{
      const server=await findUnresolvedProjectCreate(accountId);
      if(account.current!==accountId)return;
      if(server.status!=='unresolved'||server.intent.commandId!==recovery.commandId){setJournalAcknowledgementReady(false);setMessage('The server recovery changed. Reload and review the current project before clearing browser markers.');return;}
      const preservedCommand=markers.includes(recovery.commandId)?recovery.commandId:null;
      const cleared=clearReviewedStaleProjectMarkers(accountId,preservedCommand,markers,scope);
      if(!cleared){setJournalAcknowledgementReady(false);setLocalJournalUnavailable(true);setReviewedStaleMarkers(false);setMessage('The browser markers changed. Reload and review the updated submission before continuing.');return;}
      const local=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      const assessment=assessProjectCreateJournal(local,recovery);
      setOlderLocal(assessment.olderLocal);setReviewedOlderLocal(false);setLocalJournalUnavailable(assessment.journalUnavailable);
      setJournalAcknowledgementReady(assessment.canAcknowledge);
      setStaleMarkers(assessment.staleMarkers);setReviewedStaleMarkers(false);
      setMarkers(local.status==='unavailable'?projectMarkers(accountId,scope):assessment.markers);
      if(!assessment.canAcknowledge){setMessage('The browser journal changed during cleanup. Review its current state before continuing.');return;}
      setMessage('Stale markers were cleared from this browser. The saved server project is still available to acknowledge.');
      });
      if(locked.status==='callback_failed'){setUnavailable(true);setMessage('The marker cleanup result could not be confirmed. Reload to review the current recovery state.');}
      else if(locked.status==='unavailable')setMessage('This browser could not coordinate marker cleanup with another tab. No markers were cleared.');
    } catch {if(account.current===accountId)setMessage('The stale browser markers could not be cleared. The saved server project is unchanged.');}
    finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function clearPostAcknowledgementJournal() {
    if(!postAcknowledgementJournal||postAcknowledgementJournal.status==='empty'||postAcknowledgementJournal.status==='unavailable'
      ||!reviewedPostAcknowledgementJournal||busy.current)return;
    if(preview){setMessage('Design preview only. No browser note was cleared.');return;}
    busy.current=true;setSending(true);
    try {
      const locked=await withProjectJournalLock(accountId,scope,async()=>{
      const server=await findUnresolvedProjectCreate(accountId);
      if(account.current!==accountId)return;
      if(server.status==='unresolved'){
        const local=await readPendingCreate(accountId,scope);
        if(account.current!==accountId)return;
        const assessment=assessProjectCreateJournal(local,server.intent);
        setPostAcknowledgementJournal(null);setCreateGeneration(server.generation);setRecovery(server.intent);
        setOlderLocal(assessment.olderLocal);setReviewedOlderLocal(false);setLocalJournalUnavailable(assessment.journalUnavailable);
        setJournalAcknowledgementReady(assessment.canAcknowledge);setStaleMarkers(assessment.staleMarkers);
        setReviewedStaleMarkers(false);setMarkers(local.status==='unavailable'?projectMarkers(accountId,scope):assessment.markers);
        setUnavailable(false);setMessage('A new project needs recovery. Its server record stays protected; review it before clearing browser notes.');return;
      }
      if(server.status!=='clear'){setMessage('The server could not confirm that no project needs recovery. Browser notes were kept.');return;}
      const local=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      if(local.status==='empty'){
        setPostAcknowledgementJournal(null);setUnavailable(false);
        try{
          const previous=postAcknowledgementJournal.status==='ready'||postAcknowledgementJournal.status==='conflict'
            ?[postAcknowledgementJournal.pending.commandId]:postAcknowledgementJournal.status==='marked'?postAcknowledgementJournal.markers:[];
          setCommandId(freshCommandId(previous));setMessage('The browser journal is already clear. You can start another project.');
        }
        catch{setUnavailable(true);setMessage('The browser journal is clear. Reload before starting another project.');}
        return;
      }
      if(local.status==='unavailable'){setPostAcknowledgementJournal(local);setReviewedPostAcknowledgementJournal(false);setMessage('The browser journal could not be read. Its data was kept; restore local storage and reload.');return;}
      if(!sameProjectJournalSnapshot(postAcknowledgementJournal,local)){
        setPostAcknowledgementJournal(local);setReviewedPostAcknowledgementJournal(false);
        setMarkers(local.status==='marked'||local.status==='conflict'?local.markers:[]);
        setMessage('The browser note changed after you reviewed it. Review the current note again before clearing it.');return;
      }
      const rowCommandId=local.status==='ready'||local.status==='conflict'?local.pending.commandId:null;
      const expectedMarkers=local.status==='marked'||local.status==='conflict'?local.markers:projectMarkers(accountId,scope);
      const cleared=await clearReviewedLocalProjectJournal(accountId,rowCommandId,expectedMarkers,scope);
      if(account.current!==accountId)return;
      if(!cleared){const fresh=await readPendingCreate(accountId,scope);if(account.current===accountId){setPostAcknowledgementJournal(fresh);setReviewedPostAcknowledgementJournal(false);}setMessage('The browser journal changed before cleanup. Its current data is shown for review.');return;}
      const verified=await readPendingCreate(accountId,scope);
      if(account.current!==accountId)return;
      if(verified.status!=='empty'){setPostAcknowledgementJournal(verified);setReviewedPostAcknowledgementJournal(false);setMessage('The browser journal changed during cleanup. Review it again before continuing.');return;}
      setPostAcknowledgementJournal(null);setReviewedPostAcknowledgementJournal(false);setMarkers([]);
      setLocalJournalUnavailable(false);setUnavailable(false);setPending(null);
      try{
        const previous=postAcknowledgementJournal.status==='ready'||postAcknowledgementJournal.status==='conflict'
          ?[postAcknowledgementJournal.pending.commandId]:postAcknowledgementJournal.status==='marked'?postAcknowledgementJournal.markers:[];
        setCommandId(freshCommandId(previous));setMessage('The reviewed browser note was cleared. You can start another project.');
      }
      catch{setUnavailable(true);setMessage('The reviewed browser note was cleared. Reload before starting another project.');}
      });
      if(locked.status==='callback_failed'){setUnavailable(true);setMessage('The journal cleanup result could not be confirmed. Reload to review the current recovery state.');}
      else if(locked.status==='unavailable')setMessage('This browser could not coordinate journal cleanup with another tab. No browser notes were cleared.');
    } catch {if(account.current===accountId)setMessage('The browser note could not be cleared. Its details remain available for review.');}
    finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  async function clearOlderLocal() {
    if(!olderLocal||!reviewedOlderLocal||busy.current)return;
    busy.current=true;setSending(true);
    try {
      const locked=await withProjectJournalLock(accountId,scope,async()=>{
        if(recovery){
          const server=await findUnresolvedProjectCreate(accountId);
          if(account.current!==accountId||server.status!=='unresolved'||server.intent.commandId!==recovery.commandId)return false;
        }
        return discardReviewedLocalCreate(olderLocal,scope,recovery?.commandId);
      });
      if(account.current!==accountId)return;
      if(locked.status==='callback_failed'){setUnavailable(true);setMessage('The browser note cleanup result could not be confirmed. Reload to review the current recovery state.');return;}
      if(locked.status==='unavailable'){setMessage('This browser could not coordinate note cleanup with another tab. No browser data was cleared.');return;}
      const cleared=locked.value;
      if(!cleared){setMessage('The older browser note changed or could not be cleared. Copy its details and reload before continuing.');return;}
      setOlderLocal(null);setReviewedOlderLocal(false);setMarkers(projectMarkers(accountId,scope));
      setLocalJournalUnavailable(false);setJournalAcknowledgementReady(true);
      setMessage('The older note was cleared from this browser. The current server project still needs recovery.');
    } catch {if(account.current===accountId)setMessage('The older browser note could not be cleared. Its details remain visible here.');}
    finally {finishBusy();if(account.current===accountId)setSending(false);}
  }

  const differentDraft=!!recovery?.payload&&!!(title||description)
    &&(title.trim()!==recovery.payload.title||description.trim()!==recovery.payload.description||visibility!==recovery.payload.visibility);

  return <div className="project-form" aria-busy={checking||sending}>
    {checking?<p role="status">Checking for an unfinished submission…</p>
       :recovery?<section className="notice" aria-label="Recover a saved project">
        <h2>{recovery.payload?'Recover your earlier project':'Earlier project needs review'}</h2>
        {recovery.payload&&<>
          <p>This project was saved. Review its details before acknowledging the recovery.</p>
          <p><strong>{recovery.payload.title}</strong></p><p>{recovery.payload.description}</p><p>Visibility: {recovery.payload.visibility}</p>
        </>}
        {recovery.projectId?<><p>Open the saved project to review its current details.</p><Link className="button" href={`/app/projects/${recovery.projectId}`}>Open saved project</Link></>
          :recovery.payload&&<p>The original project record is no longer available. Review the saved submission above before acknowledging it.</p>}
        {olderLocal&&<div className="notice" aria-label="Older browser submission">
          <h3>This device has an older saved submission</h3><p>It may not have reached the server. Copy these details before clearing this browser note. The current project above stays protected.</p>
          <p><strong>{olderLocal.payload.title}</strong></p><p>{olderLocal.payload.description}</p><p>Visibility: {olderLocal.payload.visibility}</p>
          <label><input type="checkbox" checked={reviewedOlderLocal} onChange={event=>setReviewedOlderLocal(event.target.checked)}/> I copied or no longer need this older browser note.</label>
          <button type="button" className="button" disabled={!reviewedOlderLocal||sending} onClick={clearOlderLocal}>{sending?'Saving…':'Clear older note from this browser'}</button>
        </div>}
        {localJournalUnavailable&&!olderLocal&&<p>This browser’s saved submission or recovery marker could not be matched safely. Resolve it in the browser that saved it before continuing.</p>}
        {staleMarkers.length>0&&<div className="notice" aria-label="Stale browser recovery markers">
          <h3>Older browser markers need review</h3>{markers.includes(recovery.commandId)
            ?<p>The project above matches the server record. These extra markers belong only to this browser and can be cleared while the current project marker stays in place.</p>
            :<p>No browser marker matches the server recovery. Review and clear these exact local markers; the saved server project remains protected.</p>}
         <p>{recoveryNoteSummary(staleMarkers.length)} Clearing these affects only this browser&apos;s saved notes; it does not change or delete the saved server project.</p>
          <label><input type="checkbox" checked={reviewedStaleMarkers} onChange={event=>setReviewedStaleMarkers(event.target.checked)}/> I reviewed the saved project and want to clear only these extra browser markers.</label>
          <button type="button" className="button" disabled={!reviewedStaleMarkers||sending} onClick={clearStaleMarkers}>{sending?'Saving…':'Clear reviewed markers'}</button>
        </div>}
        {(recovery.payload||recovery.projectId)?<button type="button" className="button button-primary" disabled={sending||!journalAcknowledgementReady||!!olderLocal||localJournalUnavailable} onClick={acknowledge}>{sending?'Saving…':'I’ve recovered this project — continue'}</button>
          :<p>New project creation remains paused because the saved record cannot be verified. Ask the IDEALAB core to review it.</p>}
        {(olderLocal||localJournalUnavailable||staleMarkers.length>0)&&<button type="button" className="button" disabled={sending} onClick={recheckRecovery}>Recheck saved recovery status</button>}
        {differentDraft&&<><p>Your new idea has not been sent. Copy it before continuing.</p><label htmlFor={`${id}-other-title`}>Your other title</label><input id={`${id}-other-title`} readOnly value={title}/><label htmlFor={`${id}-other-description`}>Your other description</label><textarea id={`${id}-other-description`} readOnly rows={5} value={description}/><p>Other visibility: {visibility}</p></>}
      </section>
      :postAcknowledgementJournal?<section className="notice" aria-label="Review a browser submission after recovery">
        <h2>Review another browser submission</h2><p>A different browser submission needs review before continuing. The server status will be checked again before this note is cleared.</p>
        {(postAcknowledgementJournal.status==='ready'||postAcknowledgementJournal.status==='conflict')&&<>
          <p><strong>{postAcknowledgementJournal.pending.payload.title}</strong></p><p>{postAcknowledgementJournal.pending.payload.description}</p><p>Visibility: {postAcknowledgementJournal.pending.payload.visibility}</p>
        </>}
         {(postAcknowledgementJournal.status==='marked'||postAcknowledgementJournal.status==='conflict')&&<p>{recoveryNoteSummary(postAcknowledgementJournal.markers.length)}</p>}
        {postAcknowledgementJournal.status==='unavailable'&&<p>The browser journal could not be read. Its data stays protected; restore local storage and reload.</p>}
        {postAcknowledgementJournal.status!=='unavailable'&&<>
          <label><input type="checkbox" checked={reviewedPostAcknowledgementJournal} onChange={event=>setReviewedPostAcknowledgementJournal(event.target.checked)}/> I copied or no longer need this browser note and want to clear this exact reviewed journal.</label>
          <button type="button" className="button" disabled={!reviewedPostAcknowledgementJournal||sending} onClick={clearPostAcknowledgementJournal}>{sending?'Saving…':'Clear reviewed browser note'}</button>
        </>}
      </section>
      :pending?<section className="notice" aria-label="Unresolved project creation"><h2>Review the saved submission</h2><p>An earlier creation may already have been saved. Retry sends these exact details with the same command.</p><p><strong>{pending.payload.title}</strong></p><p>{pending.payload.description}</p><p>Visibility: {pending.payload.visibility}</p>{(title||description)&&(title.trim()!==pending.payload.title||description.trim()!==pending.payload.description||visibility!==pending.payload.visibility)&&<><p>Your other idea was not sent. Copy it before leaving this page.</p><label htmlFor={`${id}-other-title`}>Your other title</label><input id={`${id}-other-title`} readOnly value={title}/><label htmlFor={`${id}-other-description`}>Your other description</label><textarea id={`${id}-other-description`} readOnly rows={5} value={description}/><p>Other visibility: {visibility}</p></>}<button type="button" className="button button-primary" onClick={retry} disabled={sending}>{sending?'Checking…':'Retry saved submission'}</button></section>
      :unavailable?<section className="notice"><h2>Check your earlier submission</h2><p>This browser or server cannot safely recover a creation. Check My projects before creating another project.</p>{savedCopy&&<><p>Copy the saved submission before leaving this page.</p><label htmlFor={`${id}-saved-title`}>Saved submission title</label><input id={`${id}-saved-title`} readOnly value={savedCopy.title}/><label htmlFor={`${id}-saved-description`}>Saved submission description</label><textarea id={`${id}-saved-description`} readOnly rows={5} value={savedCopy.description}/><p>Saved visibility: {savedCopy.visibility}</p></>}{(title||description)&&<><p>Copy your entered details before leaving this page. They are kept here only while this page remains open.</p><label htmlFor={`${id}-copy-title`}>Your title</label><input id={`${id}-copy-title`} readOnly value={title}/><label htmlFor={`${id}-copy-description`}>Your description</label><textarea id={`${id}-copy-description`} readOnly rows={5} value={description}/><p>Visibility: {visibility}</p></>}{markers.map((marker,index)=><button key={marker} type="button" className="button" aria-label={recoveryNoteActionLabel(index,markers.length)} disabled={sending} onClick={()=>recover(marker)}>{recoveryNoteActionLabel(index,markers.length)}</button>)}</section>
      :<form method="post" onSubmit={event=>{event.preventDefault();void create(new FormData(event.currentTarget));}}><fieldset disabled={sending}><legend>Start with the idea.</legend>
        <label htmlFor={`${id}-title`}>Project title</label><input id={`${id}-title`} name="title" required maxLength={160} value={title} onChange={event=>setTitle(event.target.value)}/>
        <label htmlFor={`${id}-description`}>What are you building?</label><textarea id={`${id}-description`} name="description" required rows={5} maxLength={4000} value={description} onChange={event=>setDescription(event.target.value)}/><p className="small-copy">Avoid contact details and other sensitive information.</p>
        <label htmlFor={`${id}-visibility`}>Who can discover it?</label><select id={`${id}-visibility`} name="visibility" value={visibility} onChange={event=>setVisibility(event.target.value)}><option value="private">Private — project team only</option><option value="public">Public — signed-in members can discover it</option></select>
        <p className="small-copy">A code only starts a join request. You approve who joins. Profile privacy permissions are still being validated before member rollout.</p></fieldset><button type="submit" className="button button-primary" disabled={sending}>{sending?'Saving…':'Create project'}</button></form>}
    {message&&<p ref={feedback} tabIndex={-1} role="alert" className="project-feedback">{message}</p>}
    {markers.length>0&&<p className="small-copy">{recoveryNoteSummary(markers.length)}</p>}
    <noscript><p>Turn on JavaScript to safely save and recover a project submission.</p></noscript>
    <p className="small-copy"><Link href="/app/projects?view=mine">Check My projects</Link>. Unacknowledged creations remain recoverable on another device until you acknowledge them.</p>
  </div>;
}
