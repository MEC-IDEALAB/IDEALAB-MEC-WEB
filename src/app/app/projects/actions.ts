'use server';
import { revalidatePath } from 'next/cache';
import { requireMember } from '@/lib/member';
import { serverClient } from '@/lib/supabase';
import { buildProjectCommand,confirmedProjectCreateReceipt,parseProjectAction,parseProjectCreateAcknowledgement,parseProjectCreateIntentLookup,projectMutationRpc,type ProjectActionState,type ProjectCreateAcknowledgement,type ProjectCreateIntentLookup } from '@/features/projects/project-command';
import { isProjectId,isProjectRevision } from '@/features/projects/project-contract';
import { projectCoreEnabled } from '@/features/projects/project-config';
import { matchesExpectedAccountId,matchesFormAccount } from '@/lib/form-account';
export async function changeProject(_previous:ProjectActionState,form:FormData):Promise<ProjectActionState> {
  const member=await requireMember();
  if(!projectCoreEnabled())return {status:'error',message:'Project actions are not available in this environment.'};
  if(!matchesFormAccount(form,member.user.id))return {status:'error',message:'Your signed-in account changed. Copy any changes, then reload before continuing.'};
  const input=buildProjectCommand(form);
  if(!input) return {status:'error',message:'Check the form fields, required choices and text limits.'};
  const createGeneration=form.get('create_generation');
  if(input.kind==='create'&&(form.getAll('create_generation').length!==1||!isProjectRevision(createGeneration)))
    return {status:'error',message:'The project creation status changed. Reload this page before creating a project.'};
  const mutation=projectMutationRpc(input,input.kind==='create'?createGeneration:null,member.user.id);
  if(!mutation)return parseProjectAction(null,input.kind);
  const client=await serverClient({ writable: true }); if(!client) return parseProjectAction(null,input.kind);
  try {
    const result=await client.rpc(mutation.name,mutation.args);
    const state=parseProjectAction(result.error?null:result.data,input.kind);
    revalidatePath('/app/projects','layout'); revalidatePath('/app'); revalidatePath('/app/lab');
    return state;
  } catch { return parseProjectAction(null,input.kind); }
}

/** A null result cannot prove a create failed or is no longer in flight. */
export async function findConfirmedProjectCreate(accountId:string, commandId:string):Promise<string|null> {
  if(!isProjectId(accountId)||!isProjectId(commandId)) return null;
  const member=await requireMember();
  if(!projectCoreEnabled()) return null;
  if(member.user.id!==accountId) return null;
  const client=await serverClient({writable:true});
  if(!client) return null;
  try {
    const result=await client.rpc('get_own_project_create_receipt_v1',{p_command_id:commandId});
    return result.error ? null : confirmedProjectCreateReceipt(result.data);
  } catch { return null; }
}

/** The server-owned slot survives a cleared browser journal and device changes. */
export async function findUnresolvedProjectCreate(expectedAccountId:string):Promise<ProjectCreateIntentLookup|{status:'account_changed'}> {
  const member=await requireMember();
  if(!matchesExpectedAccountId(expectedAccountId,member.user.id))return {status:'account_changed'};
  if(!projectCoreEnabled())return {status:'unavailable'};
  const client=await serverClient({writable:true});
  if(!client)return {status:'unavailable'};
  try {
    const result=await client.rpc('get_own_project_create_intent_v1');
    return result.error?{status:'unavailable'}:parseProjectCreateIntentLookup(result.data);
  } catch {return {status:'unavailable'};}
}

/** Acknowledge only the exact saved command, using the current authenticated account. */
export async function acknowledgeProjectCreate(commandId:string,expectedAccountId:string):Promise<ProjectCreateAcknowledgement> {
  const member=await requireMember();
  if(!isProjectId(commandId)||!matchesExpectedAccountId(expectedAccountId,member.user.id)||!projectCoreEnabled())return {status:'unavailable'};
  const client=await serverClient({writable:true});
  if(!client)return {status:'unavailable'};
  try {
    const result=await client.rpc('ack_own_project_create_v1',{p_command_id:commandId});
    return result.error?{status:'unavailable'}:parseProjectCreateAcknowledgement(result.data);
  } catch {return {status:'unavailable'};}
}
