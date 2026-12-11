import { ref, watch } from 'vue';

export interface VariableValue { type: string; value: string; scope?: 'query'|'session'|'global'; set?: boolean }
const sessionVariables = ref<Record<string,VariableValue>>({});
const globalVariables = ref<Record<string,VariableValue>>(loadGlobal());
const storageKey = 'baegle.sql-variables.global';
function loadGlobal(): Record<string,VariableValue> { try { const parsed=JSON.parse(localStorage.getItem('baegle.sql-variables.global')||'{}'); return parsed&&typeof parsed==='object'?parsed:{}; } catch { return {}; } }
watch(globalVariables, value => { try { localStorage.setItem(storageKey,JSON.stringify(value)); } catch {} }, {deep:true});
export function getScopedVariable(name:string): VariableValue|undefined { return sessionVariables.value[name] ?? globalVariables.value[name]; }
export function putScopedVariable(name:string, variable:VariableValue) {
  if (variable.scope==='global') { delete sessionVariables.value[name]; globalVariables.value[name]=variable; try { localStorage.setItem(storageKey,JSON.stringify(globalVariables.value)); } catch {} }
  else if (variable.scope==='session') { delete globalVariables.value[name]; sessionVariables.value[name]=variable; try { localStorage.setItem(storageKey,JSON.stringify(globalVariables.value)); } catch {} }
}
export function deleteScopedVariable(name:string, scope:string) { if (scope==='global') { delete globalVariables.value[name]; try { localStorage.setItem(storageKey,JSON.stringify(globalVariables.value)); } catch {} } else if (scope==='session') delete sessionVariables.value[name]; }
export function listScopedVariables() { return {session:sessionVariables.value,global:globalVariables.value}; }
