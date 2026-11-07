import { test, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reconcilePriorNetworkUsage } from '../network-usage.mjs';
import { executionIdentity } from '../execution-identity.mjs';
import { continueMode } from '../recovery.mjs';

test.each([false, true])('SUCCESS跨轮累计回执准确核销，重放与后续累计不二次扣除，轮账模式=%s', async (roundScope) => {
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'round-usage-'));
 const values=[{total_tokens:100,input_tokens:80,output_tokens:20,thinking_tokens:5,cache_read_tokens:50},{total_tokens:160,input_tokens:120,output_tokens:40,thinking_tokens:10,cache_read_tokens:80},{total_tokens:190,input_tokens:140,output_tokens:50,thinking_tokens:12,cache_read_tokens:90}];
 let state={runId:'r',tasks:[{id:'T007'}],currentTaskIndex:0,round:2,lastExecutor:{cleanupConfirmedAt:'confirmed'},phase:'BLOCKED',gateReason:'MAX_TOKENS',budget:{executions:2},timeline:[],networkRetry:{identity:{taskId:'T007',round:2}},tokenUsage:{totalTokens:260,inputTokens:200,outputTokens:60,thinkingTokens:15,cacheReadTokens:130,reportedExecutions:2},taskTokenUsage:{T007:{totalTokens:260,inputTokens:200,outputTokens:60,thinkingTokens:15,cacheReadTokens:130,reportedExecutions:2}}};
 if(roundScope){state.policy={tokenLimitScope:'round'};state.roundBudgets={'T007:1':{usage:{totalTokens:100}},'T007:2':{usage:{totalTokens:160}}};}
 const flow={getState:async()=>structuredClone(state),updateState:async(_,change)=>{state=await change(structuredClone(state));return structuredClone(state);}};
 async function write(index, corrupt=false){const dir=path.join(root,`round-0${index+1}`);await fs.mkdir(dir,{recursive:true});const result={status:'SUCCESS',conversation_id:'same',last_step_index:index+1,usage:values[index]};await fs.writeFile(path.join(dir,'network-attempt.result.json'),JSON.stringify(result));const usage=Object.fromEntries(Object.entries(values[index]).map(([k,v])=>[k,v-(values[index-1]?.[k]||0)]));if(corrupt)usage.total_tokens++;await fs.writeFile(path.join(dir,'antigravity.events.jsonl'),JSON.stringify({step_update:{step_index:index+1,usage}}));return result;}
 try{
  await write(0);state.lastExecution=await write(1,true);
  const run=()=>reconcilePriorNetworkUsage(flow,'r',executionIdentity(state),path.join(root,`round-0${state.round}`));
  await run();expect(state.tokenUsage.totalTokens).toBe(260);
  state.lastExecution=await write(1);await run();
  expect(state.tokenUsage).toEqual({totalTokens:160,inputTokens:120,outputTokens:40,thinkingTokens:10,cacheReadTokens:80,reportedExecutions:2});
  expect(state.taskTokenUsage.T007.totalTokens).toBe(160);expect(state.budget.executions).toBe(2);
  if(roundScope){expect(state.roundBudgets['T007:2'].usage.totalTokens).toBe(60);expect(state.roundBudgets['T007:1'].usage.totalTokens).toBe(100);}
  await run();expect(state.networkUsageCorrections).toHaveLength(1);
  for(const [name,raw] of Object.entries({totalTokens:'total_tokens',inputTokens:'input_tokens',outputTokens:'output_tokens',thinkingTokens:'thinking_tokens',cacheReadTokens:'cache_read_tokens'})){state.tokenUsage[name]+=values[2][raw];state.taskTokenUsage.T007[name]+=values[2][raw];}
  state.round=3;if(roundScope)state.roundBudgets['T007:3']={usage:{totalTokens:190}};state.networkRetry.identity.round=3;state.lastExecution=await write(2);await run();
  expect(state.tokenUsage.totalTokens).toBe(190);expect(state.taskTokenUsage.T007.inputTokens).toBe(140);expect(state.networkUsageCorrections).toHaveLength(2);
  if(roundScope){expect(state.roundBudgets['T007:3'].usage.totalTokens).toBe(30);expect(state.roundBudgets['T007:2'].usage.totalTokens).toBe(60);}
  state.lastRoundDir=root;state.lastExecutor={cleanupConfirmedAt:'yes'};state.gateReason='CUMULATIVE_USAGE_RECONCILED';state.networkProgressRecovery={identity:executionIdentity(state)};
  expect(continueMode(state)).toBe('retry_review');
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
