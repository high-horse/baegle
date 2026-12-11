<template>
    <div
        class="h-full w-full min-w-0 min-h-0 flex flex-col flex-nowrap bg-[var(--surface-data)] overflow-hidden"
    >

        <!-- Query info -->
        <div
            class="h-7 shrink-0 bg-[var(--surface-panel)] border-b border-[var(--border-default)] flex flex-nowrap items-center justify-between gap-2 min-w-0 overflow-hidden px-3"
        >
            <div class="flex flex-nowrap items-center gap-3 min-w-0">
                <span
                    v-if="activeTab"
                    class="text-[length:var(--ui-font-size)] font-mono text-[var(--text-muted)] truncate"
                >
                    {{ activeTab.title }}
                </span>

                <span
                    v-if="activeTab?.dirty"
                    class="text-[length:var(--ui-font-size)] text-secondary"
                >
                    Modified
                </span>
                <span v-else-if="activeTab?.savingConsole" class="text-[length:var(--ui-font-size)] text-[var(--text-muted)]">Saving…</span>
                <span v-else-if="activeTab?.savedSql !== undefined" class="text-[length:var(--ui-font-size)] text-teal-400">Autosaved</span>
            </div>

            <div
                v-if="activeTab"
                class="flex flex-nowrap shrink-0 items-center gap-2 text-[length:var(--ui-font-size)] text-[var(--text-muted)]"
            >
                <QueryHistory />
                <q-btn flat dense no-caps size="sm" class="query-action" icon="tune" label="Variables" title="Manage query variables" @click="openVariableManager" />
                <span v-if="isNoSQL(dbDriver)">{{ dbDriver === 'cassandra' ? 'CQL' : dbDriver === 'redis' ? 'Redis command array' : dbDriver === 'couchdb' ? 'CouchDB JSON request' : 'MongoDB JSON command' }}</span>
                <q-btn flat dense no-caps size="sm" class="query-action" icon="save" label="Save" color="primary" :loading="activeTab.savingConsole" :disable="activeTab.closing" title="Save console (Ctrl+S)" aria-label="Save console" @click="queryTabsStore.saveConsole(activeTab.id)" />
                <span>{{ activeTab.stopping ? 'Stopping…' : activeTab.runningScript ? activeTab.scriptProgress?.total ? `Statement ${activeTab.scriptProgress.current} of ${activeTab.scriptProgress.total} · ${activeTab.scriptProgress.completed} completed` : 'Preparing script…' : activeTab.runningQuery ? 'Query running…' : 'Ctrl + Enter' }}</span>
                <QueryElapsedTime v-if="activeTab.runningQuery && activeTab.queryStartedAt != null" :started-at="activeTab.queryStartedAt" />

                <q-btn v-if="activeTab.runningQuery" unelevated dense no-caps color="negative" size="sm" class="query-action" icon="stop" :label="activeTab.stopping ? 'Stopping…' : 'Stop'" :disable="activeTab.stopping" aria-label="Cancel running query" @click="queryTabsStore.cancelQuery(activeTab.id)" />

                <q-btn v-if="!isNoSQL(dbDriver)" flat dense no-caps size="sm" class="query-action" icon="playlist_play" label="Run script"
                    title="Execute all statements in this console (Alt+X)" aria-label="Run SQL script"
                    :disable="activeTab.loading || !activeTab.sql.trim()"
                    @click="executeScript" />

                <q-btn
                    unelevated
                    dense
                    no-caps
                    color="primary"
                    text-color="black"
                    size="sm"
                    class="query-action"
                    icon="play_arrow"
                    label="Run"
                    :disable="!activeTab || activeTab.loading || !activeTab.sql.trim()"
                    :loading="activeTab?.loading"
                    @click.prevent="sqlEditorRef?.execute()"
                />
            </div>
        </div>

        <div v-if="dbDriver === 'mongodb'" class="shrink-0 px-3 py-2 text-[length:var(--ui-font-size)] font-mono text-[#94a3b8] border-b border-[var(--border-default)]">
            Example: {"find":"users","filter":{},"sort":{"_id":1}} · Double-click a result document to inspect it.
        </div>
        <div v-if="dbDriver === 'couchdb'" class="shrink-0 px-3 py-2 text-[length:var(--ui-font-size)] font-mono text-[#94a3b8] border-b border-[var(--border-default)]">
            Example: {"method":"POST","path":"/_find","body":{"selector":{}}} · Paths are relative to the selected database.
        </div>
        <div v-if="dbDriver === 'redis'" class="shrink-0 px-3 py-2 text-[length:var(--ui-font-size)] font-mono text-[#94a3b8] border-b border-[var(--border-default)]">
            Examples: ["SCAN","0","MATCH","*"] · ["GET","key"] · ["HGETALL","key"]
        </div>
        <div v-if="dbDriver === 'cassandra'" class="shrink-0 px-3 py-2 text-[length:var(--ui-font-size)] font-mono text-[#94a3b8] border-b border-[var(--border-default)]">
            Run one CQL statement at a time. Results use native Cassandra paging.
        </div>
        <div v-if="activeTab?.runningScript || activeTab?.importedScript || activeTab?.scriptResult" class="script-info shrink-0 px-3 py-2 text-[length:var(--ui-font-size)] border-b border-[var(--border-default)]" role="status">
            <template v-if="activeTab.runningScript">
                <div v-if="activeTab.scriptProgress">Executing statement {{ activeTab.scriptProgress.current }} of {{ activeTab.scriptProgress.total }} (line {{ activeTab.scriptProgress.line }}). {{ activeTab.scriptProgress.completed }} completed.</div>
                <div v-else>Preparing script…</div>
                <q-linear-progress :indeterminate="!activeTab.scriptProgress?.total" :value="activeTab.scriptProgress?.total ? activeTab.scriptProgress.completed / activeTab.scriptProgress.total : 0" color="primary" class="mt-2" aria-label="SQL script progress" />
            </template>
            <template v-else-if="activeTab.scriptResult">
                <span :class="activeTab.scriptResult.error ? 'text-red-300' : 'text-teal-300'">
                    {{ activeTab.scriptResult.cancelled ? 'Script stopped' : activeTab.scriptResult.error ? 'Script failed' : 'Script finished' }}:
                    {{ activeTab.scriptResult.completed }} / {{ activeTab.scriptResult.total }} statements completed in {{ formatDuration(activeTab.scriptResult.duration) }}.
                </span>
                <div v-if="activeTab.scriptResult.error" class="text-red-300">{{ activeTab.scriptResult.error }}
                    <q-btn v-if="activeTab.scriptResult.errorLine" flat dense no-caps label="Go to line" @click="sqlEditorRef?.focusLine(activeTab!.scriptResult!.errorLine)" />
                </div>
            </template>
            <template v-else>SQL file loaded for review. Use Ctrl+A then Ctrl+Enter to execute the file, or <strong>Run script</strong> (Alt+X). Run / Ctrl+Enter executes the current statement or selection; multiple selected statements run as a script.</template>
            <div class="text-[var(--text-muted)]">Script execution stops on the first error. Earlier commits remain; use explicit transactions when needed. This console saves automatically.</div>
        </div>
        <!-- Query Editor -->
        <div
            v-if="activeTab"
            class="flex-1 min-h-0 min-w-0 relative overflow-hidden"
        >
            <SqlEditor
                ref="sqlEditorRef"
                :model-value="activeTab.sql"
                :viewport="activeTab.consoleViewport"
                @viewport-change="activeTab.consoleViewport = $event"
                :db-driver="dbDriver"
                :tables="connectionStore.activeConnectionMetadata ?? []"
                :variables="editorVariables"
                @update:model-value="handleSqlUpdate"
                @execute="executeActiveTab"
                @execute-script="executeScript"
                @open-table="emit('openTable', $event)"
            />
        </div>

        <q-dialog v-model="parameterDialog">
            <q-card class="parameter-card parameter-input-card" @keyup.enter="submitParameters">
                <q-card-section class="text-h6">Query parameters</q-card-section>
                <q-card-section class="q-gutter-sm">
                    <div v-if="parameterNames.some(name => parameterValues[name]?.type === 'SQL Fragment')" class="text-caption text-orange-4">SQL Fragment values are inserted as SQL syntax. Use fragments you trust; values inside them remain bound parameters.</div>
                    <div v-for="name in parameterNames" :key="name" class="parameter-row parameter-input-row">
                        <div class="font-mono parameter-name">:{{ name }}</div>
                        <q-select dense outlined v-model="parameterValues[name].type" :options="parameterTypes" label="Type" />
                        <q-toggle v-if="parameterValues[name].type === 'Boolean'" v-model="parameterValues[name].value" true-value="true" false-value="false" label="Boolean" />
                        <q-input v-else-if="parameterValues[name].type !== 'Null'" dense outlined v-model="parameterValues[name].value" :type="parameterValues[name].type === 'SQL Fragment' ? 'textarea' : parameterValues[name].type === 'Date' ? 'date' : parameterValues[name].type === 'DateTime' ? 'datetime-local' : 'text'" :autogrow="parameterValues[name].type === 'SQL Fragment'" :label="parameterValues[name].type === 'Date' || parameterValues[name].type === 'DateTime' ? undefined : 'Value'" />
                        <div v-else class="parameter-null">SQL NULL</div>
                        <q-select dense outlined v-model="parameterValues[name].scope" :options="scopeTypes" label="Scope" />
                    </div>
                </q-card-section>
                <q-card-actions align="right"><q-btn flat label="Cancel" @click="parameterDialog=false" /><q-btn unelevated color="primary" text-color="black" label="Run" @click="submitParameters" /></q-card-actions>
            </q-card>
        </q-dialog>
        <q-dialog v-model="variableManager">
            <q-card class="parameter-card">
                <q-card-section class="text-h6">Query variables</q-card-section>
                <q-card-section class="q-gutter-sm">
                    <div v-if="Object.values(editorVariables).some(variable => variable.type === 'SQL Fragment')" class="text-caption text-orange-4">SQL Fragment values are executable SQL syntax. Only use fragments you trust.</div>
                    <div v-for="(variable, name) in editorVariables" :key="name" class="parameter-row variable-manager-row">
                        <q-input dense outlined hide-bottom-space :model-value="renameDrafts[String(name)] ?? String(name)" label="Name"
                            @update:model-value="renameDrafts[String(name)] = String($event ?? '')"
                            @blur="renameVariable(String(name), renameDrafts[String(name)] ?? String(name))"
                            @keyup.enter.prevent="renameVariable(String(name), renameDrafts[String(name)] ?? String(name))" />
                        <q-select dense outlined hide-bottom-space v-model="variable.type" :options="parameterTypes" label="Type" />
                        <q-input dense outlined hide-bottom-space v-model="variable.value" label="Value" :type="variable.type === 'SQL Fragment' ? 'textarea' : 'text'" :autogrow="variable.type === 'SQL Fragment'" />
                        <q-select class="variable-scope-select" dense outlined hide-bottom-space v-model="variable.scope" :options="scopeTypes" label="Scope" />
                        <q-btn flat round dense icon="delete" aria-label="Delete variable" @mousedown.prevent @click="deleteVariable(String(name))" />
                    </div>
                    <div v-if="!Object.keys(editorVariables).length" class="text-[var(--text-muted)]">No variables yet. Create one or run a query with an undefined :parameter.</div>
                </q-card-section>
                <q-card-actions align="between"><q-btn flat label="Add variable" icon="add" @click="addVariable" /><q-btn unelevated color="primary" text-color="black" label="Done" @click="saveVariableManager" /></q-card-actions>
            </q-card>
        </q-dialog>

        <!-- No active query -->
        <div
            v-if="!activeTab"
            class="flex-1 min-h-0 min-w-0 flex flex-col flex-nowrap items-center justify-center gap-3 bg-[var(--surface-data)]"
        >
            <q-icon
                name="code"
                size="36px"
                class="text-[var(--text-muted)]"
            />

            <div class="text-[length:var(--ui-font-size)] text-[var(--text-muted)]">
                No query tab open
            </div>

            <q-btn
                unelevated
                color="primary"
                text-color="black"
                size="sm"
                dense
                label="New Query"
                icon="add"
                @click="createTab"
            />
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref, computed } from "vue";
import { Notify } from 'quasar';
import { formatDuration } from "@/utils/formatDuration";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueryTabsStore } from "@/stores/queryTabsStore";
import { isNoSQL } from '@/utils/databaseDialect';
const queryTabsStore = useQueryTabsStore();
const connectionStore = useConnectionStore();
const dbDriver = computed(() => {
 const driver = connectionStore.activeConnection?.driver;
 return driver === "mysql" || driver === "sqlite" || driver === "mongodb" || driver === "oracle" || driver === "sqlserver" || driver === "db2" || driver === "cassandra" || driver === "couchdb" || driver === "redis" ? driver : "pgx";
});
import type { QueryTab } from "@/types/queryTab";
import type { InspectTableInfo } from "@bindings/db-lens/internal/engine/entities";
import SqlEditor from "./SqlEditor.vue";
import QueryElapsedTime from "./QueryElapsedTime.vue";
import QueryHistory from "./QueryHistory.vue";
import { findSQLParameterDependencies } from '@/utils/sqlParameters';
import { getScopedVariable, listScopedVariables, putScopedVariable, deleteScopedVariable } from '@/utils/variableScopes';

const parameterDialog = ref(false);
const variableManager = ref(false);
const parameterNames = ref<string[]>([]);
const renameDrafts = ref<Record<string,string>>({});
const parameterTypes = ['String','Integer','Decimal','Boolean','Date','DateTime','Null','SQL Fragment'];
const scopeTypes = ['query','session','global'];
const editorVariables = computed(() => { const scoped=listScopedVariables(); return {...scoped.global,...scoped.session,...(props.activeTab?.variables ?? {})}; });
const parameterValues = ref<Record<string,{type:string;value:string;scope:'query'|'session'|'global';assigned:boolean}>>({});
let pendingSQL = '';
function openVariableManager() { if (props.activeTab) { props.activeTab.variables ??= {}; variableManager.value = true; } }
function addVariable() { if (!props.activeTab) return; props.activeTab.variables ??= {}; let index=1; while (editorVariables.value[`variable_${index}`]) index++; props.activeTab.variables[`variable_${index}`]={type:'String',value:'',scope:'query',set:false}; }
function deleteVariable(name: string) { const variable=editorVariables.value[name]; if (variable?.scope && variable.scope!=='query') deleteScopedVariable(name,variable.scope); if (props.activeTab?.variables) delete props.activeTab.variables[name]; delete renameDrafts.value[name]; }
function renameVariable(oldName: string, candidate: string) { const name=candidate.trim(); if (!name || name===oldName) { delete renameDrafts.value[oldName]; return; } if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || editorVariables.value[name]) { Notify.create({type:'warning',message:'Use a unique variable name containing letters, numbers, and underscores.'}); delete renameDrafts.value[oldName]; return; } const variable=editorVariables.value[oldName]; if (!variable) return; if (variable.scope==='query') { if (props.activeTab?.variables) { delete props.activeTab.variables[oldName]; props.activeTab.variables[name]=variable; } } else { deleteScopedVariable(oldName,variable.scope ?? 'global'); putScopedVariable(name,variable); } delete renameDrafts.value[oldName]; }
function saveVariableManager() { for (const [name,variable] of Object.entries(editorVariables.value)) { variable.set = variable.type === 'Null' || variable.value !== ''; if (variable.scope==='session'||variable.scope==='global') putScopedVariable(name,variable); else { deleteScopedVariable(name,'session'); deleteScopedVariable(name,'global'); } } variableManager.value=false; }

const sqlEditorRef =
    ref<InstanceType<typeof SqlEditor> | null>(null);
defineExpose({ focusLine: (line: number) => sqlEditorRef.value?.focusLine(line) });

const props = defineProps<{
    activeTab: QueryTab | null;
    onExecute: (id: string, sql: string, parameters?: Record<string,{name:string;type:string;value:any}>) => void;
}>();

const emit = defineEmits<{
    createTab: [];
    updateSql: [id: string, sql: string];
    openTable: [table: InspectTableInfo];
}>();

function createTab() {
    emit("createTab");
}

function handleSqlUpdate(sql: string) {
    if (!props.activeTab) {
        return;
    }

    emit(
        "updateSql",
        props.activeTab.id,
        sql,
    );
}

function executeActiveTab(sql: string) {
    if (!props.activeTab) {
        return;
    }

    if (!sql.trim()) {
        return;
    }

    executeWithParameters(sql, false);
}

function executeWithParameters(sql: string, forceScript: boolean) {
    if (!props.activeTab) return;
    forceScriptMode = forceScript;
    let names: string[];
    try { names = findSQLParameterDependencies(sql, dbDriver.value, editorVariables.value); }
    catch (error) { Notify.create({type:'negative',message:error instanceof Error ? error.message : String(error)}); return; }
    const vars = props.activeTab.variables ?? (props.activeTab.variables = {});
    parameterNames.value = names;
    pendingSQL = sql;
    for (const name of names) {
        const local = vars[name];
        const saved = local?.scope === 'query' ? local : getScopedVariable(name) ?? local;
        parameterValues.value[name] = { type: saved?.type ?? 'String', value: saved?.value ?? '', scope: saved?.scope ?? 'query', assigned: saved?.set ?? (!!saved && saved.value !== '') };
    }
    if (names.some(name => !parameterValues.value[name].assigned)) { parameterDialog.value = true; return; }
    runParameterized(sql, names, forceScript);
}

function runParameterized(sql: string, names: string[], forceScript = false) {
    if (!props.activeTab) return;
    const vars = props.activeTab.variables ?? (props.activeTab.variables = {});
    const parameters: Record<string,{name:string;type:string;value:any}> = {};
    for (const name of names) {
        const value = parameterValues.value[name];
        vars[name] = { type: value.type, value: value.value, scope: value.scope, set: true };
        if (value.scope !== 'query') putScopedVariable(name, vars[name]);
        if (value.type === 'Boolean' && !['true','false'].includes(value.value.toLowerCase())) { Notify.create({type:'negative', message:`:${name} must be true or false`}); return; }
        if (value.type === 'Integer' && !/^-?\d+$/.test(value.value) || value.type === 'Decimal' && !/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) { Notify.create({type:'negative', message:`:${name} is not a valid ${value.type.toLowerCase()}`}); return; }
        parameters[name] = { name, type: value.type, value: value.value };
    }
    if (forceScript) void queryTabsStore.execute(props.activeTab.id, sql, false, true, parameters);
    else props.onExecute(props.activeTab.id, sql, parameters);
}

function submitParameters() { parameterDialog.value = false; runParameterized(pendingSQL, parameterNames.value, forceScriptMode); }

let forceScriptMode = false;

function executeScript() {
    if (!props.activeTab || isNoSQL(dbDriver.value)) return;
    executeWithParameters(props.activeTab.sql, true);
}
</script>

<style scoped>
.query-action {
    height: 24px;
    min-height: 24px;
    padding: 0 8px;
    line-height: 1.2;
    font-weight: 600;
}
.query-action :deep(.q-icon) { font-size: 16px; }
.query-action :deep(.q-icon.on-left) { margin-right: 4px; }
.script-info { max-height: 140px; overflow: auto; overflow-wrap: anywhere; }
.parameter-card { width: min(900px, 96vw); max-width: 96vw; background: var(--surface-panel); color: var(--text-primary); }
.parameter-row { display: grid; grid-template-columns: minmax(100px, 1fr) minmax(120px, .8fr) minmax(150px, 1.2fr); align-items: center; gap: 10px; }
.variable-manager-row { grid-template-columns: 125px 115px minmax(160px, 1fr) 125px 36px; gap: 8px; }
.variable-manager-row > * { min-width: 0; align-self: center; }
.variable-manager-row > .q-field { width: 100%; }
.variable-manager-row > .variable-scope-select { width: 100%; justify-self: stretch; }
.variable-manager-row > .q-btn { width: 32px; height: 32px; justify-self: center; }
.variable-manager-row :deep(.q-field) { min-height: 0; padding-bottom: 0; }
.variable-manager-row :deep(.q-field__control), .variable-manager-row :deep(.q-field__marginal) { box-sizing: border-box; min-height: 36px; height: 36px; }
.variable-manager-row :deep(.q-field__native), .variable-manager-row :deep(.q-field__input) { min-width: 0; }
.variable-manager-row :deep(.q-field--auto-height .q-field__control), .variable-manager-row :deep(.q-field--auto-height .q-field__marginal) { height: auto; min-height: 56px; }
.parameter-input-row { grid-template-columns: minmax(110px, 1fr) minmax(120px, .8fr) minmax(180px, 1.7fr) minmax(115px, .8fr); gap: 8px; }
.parameter-name { overflow-wrap: anywhere; }
.parameter-null { color: var(--text-muted); font-size: var(--ui-font-size); padding: 0 10px; }
</style>
