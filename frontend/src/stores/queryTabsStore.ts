import { consoleExtension, hasMultipleSQLStatements } from "@/utils/databaseDialect";
import { Dialog, Notify } from "quasar";
import { useTableEditsStore } from "@/stores/tableEditsStore";
import { defineStore } from "pinia";
import { computed, markRaw, ref, watch } from "vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useResultSettingsStore } from "@/stores/resultSettingsStore";
import type { SavedConsole } from "@bindings/db-lens/internal/types";
import type { QueryTab, QueryResult } from "@/types/queryTab";
import { DbService, DatabaseService } from "@bindings/db-lens/internal/app";
import { QueryExecutionType } from "@bindings/db-lens/internal/engine/entities";
import type { QueryResult as BackendResult } from "@bindings/db-lens/internal/engine/entities";

const initialTab: QueryTab = {
  id: "query-1",
  title: "console_1.sql",
  type: "query",
  
  sql: "",

  result: null,

  loading: false,

  error: null,

  dirty: false,

  createdAt: Date.now(),

  connectionId: undefined,
};

export const useQueryTabsStore = defineStore("queryTabs", () => {
  const tabs = ref<QueryTab[]>([{ ...initialTab, id: crypto.randomUUID() }]);
  const recentlyClosedTabs = ref<Array<Pick<QueryTab, 'id'|'title'|'type'|'sql'|'variables'|'connectionId'|'tableRef'|'createdAt'|'importedScript'>>>([]);
  const runningQueries = new Map<string, { requestID: string; stopping: boolean }>();
  const rowCounts = new Map<string, { requestID: string; cancelled: boolean; stopping: boolean }>();
  const pendingSaves = new Map<string, Promise<boolean>>();
  const restoringConsoles = ref(false);
  const closingTabs = ref(false);
  let restoreVersion = 0;
  let autosaveTimer: ReturnType<typeof setTimeout> | undefined;
  // The initial placeholder must never overwrite a previous workspace before
  // connection restoration has finished.
  let persistenceEnabled = false;
  const persistedSnapshots = new Map<string, SavedConsole>();
  const snapshotCache = new WeakMap<QueryTab, SavedConsole>();
  const serializedSnapshots = new WeakMap<SavedConsole, string>();
  const copyVariables = (variables: QueryTab['variables']) => variables
    ? Object.fromEntries(Object.entries(variables).map(([name, value]) => [name, { ...value }]))
    : undefined;

  const activeTabId = ref<string | null>(tabs.value[0].id);

  const activeTab = computed(() => {
    return tabs.value.find((tab) => tab.id === activeTabId.value) ?? null;
  });

  function createTab(connectionId?: string) {
    const id = crypto.randomUUID();

    const tab: QueryTab = {
      id,
      title: `console_${tabs.value.length + 1}.${consoleExtension(useConnectionStore().activeConnection?.driver)}`,
      type: "query",
      sql: "",
      result: null,
      loading: false,
      error: null,
      dirty: false,
      createdAt: Date.now(),
      connectionId: connectionId ?? (useConnectionStore().activeConnection ? String(useConnectionStore().activeConnection!.id) : undefined),
    };

    tabs.value.push(tab);

    activeTabId.value = id;

    return tab;
  }

  function createResultTab(title: string, connectionId?: string, tableRef?: QueryTab["tableRef"]) {
    const id = crypto.randomUUID();

    const tab: QueryTab = {
      id,
      title,
      type: "result",
      sql: "",
      result: null,
      loading: false,
      error: null,
      dirty: false,
      createdAt: Date.now(),
      connectionId: connectionId ?? (useConnectionStore().activeConnection ? String(useConnectionStore().activeConnection!.id) : undefined),
      tableRef,
    };

    tabs.value.push(tab);

    activeTabId.value = id;

    return tab;
  }

  function selectTab(id: string) {
    const exists = tabs.value.some((tab) => tab.id === id);

    if (!exists) {
      return;
    }

    activeTabId.value = id;
  }

  function moveTab(id: string, targetId: string, side: "before" | "after") {
    if (id === targetId) return;
    const from = tabs.value.findIndex(tab => tab.id === id);
    if (from < 0 || !tabs.value.some(tab => tab.id === targetId)) return;
    const [tab] = tabs.value.splice(from, 1);
    const target = tabs.value.findIndex(tab => tab.id === targetId);
    tabs.value.splice(target + (side === "after" ? 1 : 0), 0, tab);
  }

  async function closeTab(id: string, discard = false): Promise<boolean> {
    const edits = useTableEditsStore();
    if (edits.isSaving(id)) return false;
    if (!discard && edits.hasPending(id)) {
      return new Promise(resolve => {
        Dialog.create({ title: "Unsaved changes", message: "Discard the staged row changes and close this tab?", cancel: true, ok: "Discard" })
          .onOk(() => { void closeTab(id, true).then(resolve); })
          .onCancel(() => resolve(false));
      });
    }
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab || tab.closing) return false;
    tab.closing = true;
    try {
      // Wait for an in-flight Save before deleting, so it cannot recreate a closed tab.
      const saving = pendingSaves.get(id);
      if (saving) await saving;
      if (tab.savedSql !== undefined && tab.connectionId) {
        await DatabaseService.DeleteSavedConsole(Number(tab.connectionId), id);
      }
    } catch (error) {
      tab.closing = false;
      Notify.create({ type: "negative", message: `Could not close saved console: ${String(error)}` });
      return false;
    }
    const index = tabs.value.findIndex(tab => tab.id === id);
    if (index === -1) return true;
    const closed = tabs.value[index];
    const snapshot = {
      id: closed.id, title: closed.title, type: closed.type, sql: closed.sql,
      variables: copyVariables(closed.variables),
      connectionId: closed.connectionId,
      tableRef: closed.tableRef ? { ...closed.tableRef } : undefined,
      createdAt: closed.createdAt,
      importedScript: closed.importedScript,
    };
    recentlyClosedTabs.value = [...recentlyClosedTabs.value.filter(item => item.id !== id), snapshot].slice(-10);
    edits.clear(id);
    persistedSnapshots.delete(id);

    const wasActive = activeTabId.value === id;

    void cancelQuery(id);
    void cancelRowCount(id);

    releaseCursor(tabs.value[index].cursor);

    tabs.value.splice(index, 1);

    if (!wasActive) {
      return true;
    }

    if (tabs.value.length === 0) {
      activeTabId.value = null;
      return true;
    }

    const nextIndex = Math.min(index, tabs.value.length - 1);

    activeTabId.value = tabs.value[nextIndex].id;
    return true;
  }

  async function closeTabs(ids: string[]) {
    if (closingTabs.value) return;
    closingTabs.value = true;
    try {
      // Snapshot the requested tabs before asynchronous saves/dialogs can change
      // their positions. Cancel or failure stops the remaining batch.
      for (const id of [...new Set(ids)]) {
        if (!tabs.value.some(tab => tab.id === id)) continue;
        if (!(await closeTab(id))) break;
      }
    } finally { closingTabs.value = false; }
  }

  function reopenClosedTab(): QueryTab | null {
    const snapshot = recentlyClosedTabs.value.pop();
    if (!snapshot) return null;
    const existing = tabs.value.find(tab => tab.id === snapshot.id);
    if (existing) { activeTabId.value = existing.id; return existing; }
    const tab: QueryTab = {
      ...snapshot,
      type: snapshot.type,
      sql: snapshot.sql,
      result: null,
      loading: false,
      error: null,
      dirty: snapshot.type === 'query' && snapshot.sql.length > 0,
      variables: copyVariables(snapshot.variables),
      needsTableRestore: snapshot.type === 'result' && !!snapshot.tableRef,
    };
    tabs.value.push(tab);
    activeTabId.value = tab.id;
    return tab;
  }

  const recoveryKey = (connectionId: string) => `baegle.workspace.${connectionId}`;
  function parseTabState(value?: string): { active?: boolean; table?: QueryTab["tableRef"]; variables?: QueryTab['variables'] } {
    try {
      const state = JSON.parse(value || "{}");
      const table = state.table;
      return { active: state.active === true, table: state.type === "result" && table
        && typeof table.name === "string" && typeof table.schema === "string" && typeof table.database === "string" ? table : undefined,
        variables: state.variables && typeof state.variables === 'object' ? state.variables : undefined };
    } catch { return {}; }
  }
  function sameSnapshot(a: SavedConsole | undefined, b: SavedConsole) {
    return !!a && a.connectionId === b.connectionId && a.id === b.id && a.title === b.title && a.sql === b.sql
      && a.position === b.position && a.createdAt === b.createdAt && a.tabState === b.tabState;
  }
  function tabSnapshot(tab: QueryTab, position: number): SavedConsole {
    const queryVariables = Object.fromEntries(Object.entries(tab.variables ?? {}).filter(([, variable]) => !variable.scope || variable.scope === 'query'));
    const snapshot = { connectionId: Number(tab.connectionId ?? useConnectionStore().activeConnection?.id),
      id: tab.id, title: tab.title, sql: tab.sql, position, createdAt: tab.createdAt,
      tabState: JSON.stringify({ type: tab.type, table: tab.tableRef, variables: queryVariables, active: activeTabId.value === tab.id }) };
    const cached = snapshotCache.get(tab);
    if (sameSnapshot(cached, snapshot)) return cached!;
    snapshotCache.set(tab, snapshot);
    return snapshot;
  }
  function workspaceSnapshot() {
    return tabs.value.flatMap((tab, position) => {
      if (tab.closing) return [];
      const snapshot = tabSnapshot(tab, position);
      return Number.isSafeInteger(snapshot.connectionId) && snapshot.connectionId > 0 ? [snapshot] : [];
    });
  }
  function serializeRecovery(snapshot: SavedConsole[], connectionId: number) {
    return '[' + snapshot.filter(tab => tab.connectionId === connectionId).map(tab => {
      let text = serializedSnapshots.get(tab);
      if (text === undefined) {text = JSON.stringify(tab); serializedSnapshots.set(tab, text);}
      return text;
    }).join(',') + ']';
  }
  function scheduleAutosave() {
    if (!persistenceEnabled || restoringConsoles.value) return;
    const snapshot = workspaceSnapshot();
    // Keep the latest keystrokes synchronously, including when the window exits
    // before the debounced database write can finish. Never cache result rows.
    const connectionIds = new Set(snapshot.map(tab => tab.connectionId));
    const activeId = Number(useConnectionStore().activeConnection?.id);
    if (Number.isSafeInteger(activeId) && activeId > 0) connectionIds.add(activeId);
    try {
      for (const id of connectionIds) localStorage.setItem(recoveryKey(String(id)), serializeRecovery(snapshot, id));
    } catch { /* Continue saving to the application database. */ }
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(flushAutosave, 400);
  }
  async function flushAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = undefined;
    if (restoringConsoles.value) return;
    const snapshot = workspaceSnapshot();
    await Promise.all(snapshot.filter(tab => !sameSnapshot(persistedSnapshots.get(tab.id), tab)).map(tab => saveConsole(tab.id)));
    const current = workspaceSnapshot();
    if (snapshot.length !== current.length || snapshot.some((tab, index) => !sameSnapshot(tab, current[index]))
      || snapshot.some(tab => !sameSnapshot(persistedSnapshots.get(tab.id), tab))) return;
    // Once durable, stop treating recovery data as authoritative over the DB.
    const ids = new Set(snapshot.map(tab => tab.connectionId));
    const activeId = Number(useConnectionStore().activeConnection?.id);
    if (Number.isSafeInteger(activeId) && activeId > 0) ids.add(activeId);
    try {
      for (const id of ids) {
        const key = recoveryKey(String(id));
        if (localStorage.getItem(key) === serializeRecovery(snapshot, id)) localStorage.removeItem(key);
      }
    } catch { /* Recovery remains safe to replay when storage is unavailable. */ }
  }

  function saveConsole(id: string): Promise<boolean> {
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab || tab.closing) return Promise.resolve(false);
    const pending = pendingSaves.get(id);
    if (pending) return pending.then(() => saveConsole(id));
    const connectionID = Number(tab.connectionId ?? useConnectionStore().activeConnection?.id);
    if (!Number.isSafeInteger(connectionID) || connectionID < 1) {
      Notify.create({ type: "warning", message: "Save this connection first to keep its consoles between sessions." });
      return Promise.resolve(false);
    }
    tab.connectionId = String(connectionID);
    const snapshot = tabSnapshot(tab, tabs.value.indexOf(tab));
    tab.savingConsole = true;
    const task = Promise.resolve().then(async () => {
      try {
        await DatabaseService.SaveConsole(snapshot);
        persistedSnapshots.set(id, snapshot);
        tab.savedSql = snapshot.sql;
        tab.dirty = tab.sql !== snapshot.sql;
        return true;
      } catch (error) {
        Notify.create({ type: "negative", message: `Could not save console: ${String(error)}` });
        return false;
      } finally {
        tab.savingConsole = false;
        pendingSaves.delete(id);
      }
    });
    pendingSaves.set(id, task);
    return task;
  }

  async function restoreConsoles(connectionId: string) {
    const version = ++restoreVersion;
    restoringConsoles.value = true;
    clearTimeout(autosaveTimer);
    let restoredSuccessfully = false;
    try {
      await Promise.all([...pendingSaves.values()]);
      const stored = Number(connectionId) > 0 ? await DatabaseService.GetSavedConsoles(Number(connectionId)) : [];
      if (version !== restoreVersion) return;
      let saved = stored;
      let recovered = false;
      try {
        const recovery = localStorage.getItem(recoveryKey(connectionId));
        if (recovery !== null) {
          const parsed: unknown = JSON.parse(recovery);
          if (Array.isArray(parsed) && parsed.every(item => item && typeof item.id === "string"
            && typeof item.sql === "string" && typeof item.title === "string" && item.connectionId === Number(connectionId))) {
            saved = parsed;
            recovered = true;
          }
        }
      } catch { /* Database persistence also works when browser storage is unavailable. */ }
      if (recovered) {
        // Finish closes interrupted by window shutdown before removing recovery.
        await Promise.all((stored ?? []).filter(tab => !(saved ?? []).some(item => item.id === tab.id))
          .map(tab => DatabaseService.DeleteSavedConsole(Number(connectionId), tab.id)));
        if (version !== restoreVersion) return;
      }
      // Keep any text entered while the saved tabs were loading.
      const existing = tabs.value.filter(tab => (!tab.connectionId || tab.connectionId === connectionId)
        && (tab.type !== "query" || tab.sql.length > 0 || tab.loading || tab.savedSql !== undefined));
      const restored: QueryTab[] = (saved ?? []).map(console => {
        const existingTab = existing.find(tab => tab.id === console.id);
        if (existingTab) return existingTab;
        const state = parseTabState(console.tabState);
        return {
          id: console.id, title: console.title, type: state.table ? "result" : "query", sql: console.sql, savedSql: console.sql,
          tableRef: state.table, needsTableRestore: !!state.table, variables: state.variables,
          connectionId, createdAt: console.createdAt, result: null, loading: false, error: null, dirty: false,
        };
      });
      tabs.value = [...restored, ...existing.filter(tab => !restored.some(saved => saved.id === tab.id))];
      for (const tab of tabs.value) tab.connectionId ??= connectionId;
      if (!tabs.value.length) createTab(connectionId);
      else {
        const selected = saved?.find(console => parseTabState(console.tabState).active);
        if (selected && tabs.value.some(tab => tab.id === selected.id)) activeTabId.value = selected.id;
        else if (!tabs.value.some(tab => tab.id === activeTabId.value)) activeTabId.value = tabs.value[0].id;
      }
      restoredSuccessfully = true;
    } catch (error) {
      if (version !== restoreVersion) return;
      Notify.create({ type: "negative", message: `Could not restore saved consoles: ${String(error)}` });
      if (!tabs.value.length) createTab(connectionId);
    } finally {
      if (version === restoreVersion) {
        restoringConsoles.value = false;
        persistenceEnabled = true;
        if (restoredSuccessfully) scheduleAutosave();
      }
    }
  }

  function updateSql(id: string, sql: string) {
    const tab = tabs.value.find((tab) => tab.id === id);

    if (!tab) {
      return;
    }

    tab.sql = sql;
    tab.dirty = tab.savedSql === undefined ? sql.length > 0 : sql !== tab.savedSql;
  }

  function setResult(id: string, result: QueryResult) {
    const tab = tabs.value.find((tab) => tab.id === id);

    if (!tab) {
      return;
    }

    tab.result = markRaw(result);
    tab.loading = false;
    tab.error = null;
  }

  function setLoading(id: string, loading: boolean) {
    const tab = tabs.value.find((tab) => tab.id === id);

    if (tab) {
      tab.loading = loading;
    }
  }

  function setError(id: string, error: string) {
    const tab = tabs.value.find((tab) => tab.id === id);

    if (!tab) {
      return;
    }

    tab.loading = false;
    tab.error = error;
  }

  function releaseCursor(cursor?: string) {
    if (!cursor) return;
    void DbService.ExecuteQuery({ query: "", cursor, type: QueryExecutionType.QueryExecutionClose, pageSize: 0, page: 0, sortColumn: 0, sortDirection: "" }).catch(() => {});
  }

  function mapResult(response: BackendResult): QueryResult {
    return markRaw({
      Duration: response.duration,
      Columns: (response.columns ?? []).map(column => ({ Name: column.name, Type: column.databaseType, Nullable: column.nullable, DefaultValue: column.defaultValue })),
      Rows: (response.rows ?? []).map(row => row ?? []),
      Documents: response.documents ?? undefined,
      Cursor: response.cursor, HasMore: response.hasMore,
      StartRow: response.startRow, PageSize: response.pageSize, IsQuery: response.isQuery, CanNavigate: response.canNavigate,
      CanSort: response.canNavigate && useConnectionStore().activeConnection?.driver !== "mongodb",
    });
  }

  async function execute(id: string, sql: string, afterSave = false, script = false, parameters?: Record<string, {name:string;type:string;value:any}>) {
    if (!afterSave && (useTableEditsStore().hasPending(id) || useTableEditsStore().isSaving(id))) return;
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab || tab.loading || runningQueries.has(id) || !sql.trim()) return;
    parameters ??= Object.fromEntries(Object.entries(tab.variables ?? {}).map(([name, value]) => [name, { name, type: value.type, value: value.value }]));
    script ||= !afterSave && hasMultipleSQLStatements(sql, useConnectionStore().activeConnection?.driver);
    void cancelRowCount(id);
    tab.countError = undefined;
    const operation = { requestID: crypto.randomUUID(), stopping: false };
    runningQueries.set(id, operation);
    tab.runningQuery = true;
    tab.runningScript = script;
    tab.scriptResult = undefined;
    tab.scriptProgress = undefined;
    tab.queryStartedAt = performance.now();
    tab.stopping = false;
    const previousCursor = tab.cursor ?? "";
    const refreshPage = afterSave && tab.result?.CanNavigate
      ? Math.floor((tab.result.StartRow - 1) / tab.result.PageSize) + 1 : 1;
    const defaultPageSize = useResultSettingsStore().settings.rowsPerPage;
    const pageSize = afterSave ? tab.result?.PageSize ?? defaultPageSize : defaultPageSize;
    const preserveOrder = afterSave || (!!tab.tableRef && tab.executedSql === sql);
    const refreshSortColumn = preserveOrder ? tab.sortColumn ?? 0 : 0;
    const refreshSortDirection = preserveOrder ? tab.sortDirection : undefined;
    tab.loading = true;
    tab.error = null;
    tab.pageError = undefined;
    tab.totalRows = undefined;
    tab.fetchingLast = false;
    tab.sortColumn = refreshSortColumn;
    tab.sortDirection = refreshSortDirection;
    if (!preserveOrder) { tab.resultWhere = ''; tab.resultOrder = ''; tab.resultOrderSQL = ''; }
    tab.streamNextPage = 2;
    if (!afterSave) tab.result = null;
    tab.pages = [];
    tab.pageIndex = 0;
    tab.cursor = "";
    tab.executedSql = script ? undefined : sql;
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    try {
      if (script) {
        releaseCursor(previousCursor);
        let polling = false;
        const pollProgress = async () => {
          if (polling) return;
          polling = true;
          try {
            const progress = await DbService.GetConsoleScriptProgress(id, operation.requestID);
            if (runningQueries.get(id) === operation && tab.runningScript && tabs.value.includes(tab) && progress?.requestID === operation.requestID) {
              tab.scriptProgress = progress;
            }
          } catch { /* Progress reporting must not interrupt script execution. */ }
          finally { polling = false; }
        };
        progressTimer = setInterval(() => { void pollProgress(); }, 250);
        const response = await DbService.ExecuteConsoleScript(id, operation.requestID,
          tab.connectionId ?? String(useConnectionStore().activeConnection?.id ?? ''), sql, parameters);
        if (!response) throw new Error('Script returned no response');
        if (!tabs.value.includes(tab)) return;
        tab.scriptResult = {
          ...response,
          statements: (response.statements ?? []).map(statement => ({
            ...statement,
            results: (statement.results ?? []).map(result => ({
              ...result,
              columns: result.columns ?? [],
              rows: (result.rows ?? []).map(row => row ?? []),
            })),
          })),
        };
        tab.error = response.error || null;
        return;
      }
      const response = await DbService.ExecuteConsoleQuery(id, operation.requestID, { query: sql, cursor: previousCursor,
        type: afterSave && tab.result?.CanNavigate ? QueryExecutionType.QueryExecutionNavigate : QueryExecutionType.QueryExecutionExecute,
        pageSize, page: refreshPage, sortColumn: refreshSortColumn, sortDirection: refreshSortDirection ?? "", parameters,
        where: tab.resultWhere, orderBy: tab.resultOrderSQL,
      });
      if (!response) throw new Error("Query returned no response");
      if (operation.stopping) { releaseCursor(response.cursor); throw new Error("Query cancelled"); }
      if (!tabs.value.includes(tab)) { releaseCursor(response.cursor); return; }
      const result = mapResult(response);
      tab.pages = [result];
      tab.cursor = result.Cursor;
      tab.streamNextPage = Math.floor((result.StartRow - 1) / result.PageSize) + 2;
      if (response.totalRows != null) tab.totalRows = response.totalRows;
      else if (!result.HasMore) tab.totalRows = result.StartRow - 1 + result.Rows.length;
      setResult(id, result);
    } catch (error) {
      const message = operation.stopping ? script ? "Script cancelled; earlier commits may remain" : "Query cancelled" : error instanceof Error ? error.message : String(error);
      if (script) tab.scriptResult = { completed: 0, total: 0, error: message, errorLine: 0,
        cancelled: operation.stopping, duration: Math.round(performance.now() - (tab.queryStartedAt ?? performance.now())) };
      if (afterSave && tab.result) tab.pageError = message;
      else setError(id, message);
    } finally {
      if (progressTimer !== undefined) clearInterval(progressTimer);
      tab.scriptProgress = undefined;
      runningQueries.delete(id);
      tab.loading = false;
      tab.runningQuery = false;
      tab.runningScript = false;
      tab.queryStartedAt = undefined;
      tab.stopping = false;
    }
  }

  function openSQLScript(name: string, sql: string, connectionId: string) {
    const created = createTab(connectionId);
    const tab = tabs.value.find(tab => tab.id === created.id)!;
    tab.title = name;
    tab.importedScript = true;
    updateSql(tab.id, sql);
    return tab;
  }

  function executeScript(id: string) {
    const tab = tabs.value.find(tab => tab.id === id);
    if (tab?.type !== 'query') return;
    const parameters = Object.fromEntries(Object.entries(tab.variables ?? {}).map(([name, value]) => [name, { name, type: value.type, value: value.value }]));
    return execute(id, tab.sql, false, true, parameters);
  }

  async function cancelQuery(id: string) {
    const operation = runningQueries.get(id);
    if (!operation || operation.stopping) return;
    const tab = tabs.value.find(tab => tab.id === id);
    operation.stopping = true;
    if (tab) tab.stopping = true;
    try {
      // Stop may arrive before the execution call registers on the backend.
      while (runningQueries.get(id) === operation) {
        if (await DbService.CancelConsoleQuery(id, operation.requestID)) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error) {
      if (runningQueries.get(id) !== operation) return;
      operation.stopping = false;
      if (tab) {
        tab.stopping = false;
        tab.error = `Could not cancel query: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  async function countRows(id: string): Promise<boolean> {
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab?.result?.CanSort || !tab.executedSql || tab.loading || tab.closing || rowCounts.has(id)
        || useTableEditsStore().hasPending(id) || useTableEditsStore().isSaving(id)) return false;
    const operation = { requestID: crypto.randomUUID(), cancelled: false, stopping: false };
    rowCounts.set(id, operation);
    const query = tab.executedSql;
    tab.countingRows = true;
    tab.stoppingCount = false;
    tab.countError = undefined;
    try {
      const response = await DbService.ExecuteConsoleQuery(`${id}:count`, operation.requestID, {
        query, parameters: Object.fromEntries(Object.entries(tab.variables ?? {}).map(([name, value]) => [name, { name, type: value.type, value: value.value }])),
        where: tab.resultWhere, cursor: "", type: QueryExecutionType.QueryExecutionCount, pageSize: 0, page: 0, sortColumn: 0, sortDirection: "",
      });
      if (operation.cancelled || !tabs.value.includes(tab) || tab.executedSql !== query) return false;
      if (response?.totalRows == null) throw new Error("No row count returned");
      tab.totalRows = response.totalRows;
      return true;
    } catch (error) {
      if (!operation.cancelled && tabs.value.includes(tab)) tab.countError = `Count failed: ${error instanceof Error ? error.message : String(error)}`;
      return false;
    } finally {
      if (rowCounts.get(id) === operation) rowCounts.delete(id);
      tab.countingRows = false;
      tab.stoppingCount = false;
    }
  }

  async function cancelRowCount(id: string) {
    const operation = rowCounts.get(id);
    if (!operation || operation.stopping) return;
    operation.cancelled = true;
    operation.stopping = true;
    const tab = tabs.value.find(tab => tab.id === id);
    if (tab) tab.stoppingCount = true;
    try {
      // Stop can arrive before the count registers with the backend.
      while (rowCounts.get(id) === operation) {
        if (await DbService.CancelConsoleQuery(`${id}:count`, operation.requestID)) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error) {
      if (rowCounts.get(id) !== operation) return;
      operation.stopping = false;
      if (tab) {
        tab.stoppingCount = false;
        tab.countError = `Could not cancel count: ${String(error)}`;
      }
    }
  }

  async function navigate(id: string, direction: "first" | "previous" | "next" | "last") {
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab || tab.loading || !tab.pages?.length || useTableEditsStore().hasPending(id) || useTableEditsStore().isSaving(id)) return;
    if (tab.result?.CanNavigate) {
      if (direction === "last" && tab.totalRows == null) {
        if (!(await countRows(id)) || !tabs.value.includes(tab) || tab.loading) return;
      }
      const page = Math.floor((tab.result.StartRow - 1) / tab.result.PageSize) + 1;
      const lastPage = tab.totalRows == null ? undefined : Math.max(1, Math.ceil(tab.totalRows / tab.result.PageSize));
      if (direction === "last" && lastPage == null || direction === "next" && !tab.result.HasMore) return;
      const target = direction === "first" ? 1 : direction === "last" ? lastPage! : page + (direction === "next" ? 1 : -1);
      if (target < 1 || (lastPage != null && target > lastPage) || target === page) return;
      await fetchReadPage(tab, target);
      return;
    }
    // A streaming cursor cannot seek. Last must never drain it page by page.
    if (direction === "last" && tab.cursor) return;
    const index = tab.pageIndex ?? 0;
    const target = direction === "first"
      ? tab.pages.findIndex(result => result.StartRow === 1)
      : direction === "last"
      ? tab.pages.length - 1
      : index + (direction === "next" ? 1 : -1);
    if (target < 0) return;
    if (target < tab.pages.length) {
      tab.pageIndex = target;
      tab.result = tab.pages[target];
      tab.pageError = undefined;
      return;
    }
    if (!tab.cursor) return;
    tab.loading = true;
    tab.pageError = undefined;
    try {
      const last = tab.pages[tab.pages.length - 1];
      const response = await DbService.ExecuteQuery({ query: "", cursor: tab.cursor, type: QueryExecutionType.QueryExecutionFetchPaged, pageSize: last.PageSize, page: tab.streamNextPage ?? 2, sortColumn: 0, sortDirection: "" });
      if (!response) throw new Error("No result page returned");
      if (!tabs.value.includes(tab)) { releaseCursor(response.cursor); return; }
      const result = mapResult(response);
      tab.cursor = result.Cursor;
      if (!result.HasMore) tab.totalRows = result.StartRow - 1 + result.Rows.length;
      tab.streamNextPage = (tab.streamNextPage ?? 2) + 1;
      tab.pages.push(result);
      // Keep navigation memory bounded regardless of the database size.
      if (tab.pages.length > 10) tab.pages.shift();
      tab.pageIndex = tab.pages.length - 1;
      tab.result = markRaw(result);
    } catch (error) {
      tab.pageError = error instanceof Error ? error.message : String(error);
    } finally { tab.loading = false; }
  }

  async function fetchReadPage(tab: QueryTab, page: number, sort?: { column: number; direction?: "asc" | "desc"; where?: string; order?: string; orderSQL?: string }) {
    if (!tab.result || tab.loading) return;
    const size = tab.result.PageSize;
    if (!sort) {
      const cached = tab.pages?.findIndex(result => result.StartRow === (page - 1) * size + 1) ?? -1;
      if (cached >= 0 && tab.pages) {
        tab.pageIndex = cached;
        tab.result = tab.pages[cached];
        tab.pageError = undefined;
        return;
      }
    }
    const useCursor = !sort && !!tab.cursor && page === tab.streamNextPage;
    tab.loading = true;
    tab.pageError = undefined;
    try {
      const response = await DbService.ExecuteQuery({
        query: tab.executedSql ?? "", cursor: tab.cursor ?? "",
        type: useCursor ? QueryExecutionType.QueryExecutionFetchPaged : QueryExecutionType.QueryExecutionNavigate,
        pageSize: size, page,
        sortColumn: sort?.column ?? tab.sortColumn ?? 0,
        sortDirection: sort ? sort.direction ?? "" : tab.sortDirection ?? "",
        where: sort?.where ?? tab.resultWhere,
        orderBy: sort ? sort.orderSQL ?? '' : tab.resultOrderSQL,
      });
      if (!response) throw new Error("No result page returned");
      if (!tabs.value.includes(tab)) { releaseCursor(response.cursor); return; }
      const result = mapResult(response);
      tab.cursor = result.Cursor;
      tab.streamNextPage = Math.floor((result.StartRow - 1) / size) + 2;
      if (sort) tab.totalRows = undefined;
      if (response.totalRows != null) tab.totalRows = response.totalRows;
      if (sort) {
        tab.sortColumn = sort.column;
        tab.sortDirection = sort.direction;
        tab.resultWhere = sort.where ?? tab.resultWhere;
        tab.resultOrder = sort.order ?? '';
        tab.resultOrderSQL = sort.orderSQL ?? '';
        tab.pages = [];
      }
      tab.pages ??= [];
      tab.pages = tab.pages.filter(cached => cached.StartRow !== result.StartRow);
      tab.pages.push(result);
      if (tab.pages.length > 10) tab.pages.shift();
      tab.pageIndex = tab.pages.length - 1;
      tab.result = markRaw(result);
    } catch (error) {
      // A random jump closes the old stream before opening the new one.
      if (!useCursor) tab.cursor = "";
      tab.pageError = error instanceof Error ? error.message : String(error);
    } finally { tab.loading = false; }
  }

  async function sortResult(id: string, column: number, direction?: "asc" | "desc") {
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab?.result?.CanNavigate || tab.loading || useTableEditsStore().hasPending(id) || useTableEditsStore().isSaving(id)) return;
    void cancelRowCount(id);
    await fetchReadPage(tab, 1, { column, direction });
  }

  async function applyResultExpressions(id: string, where: string, order: string, orderSQL: string) {
    const tab = tabs.value.find(tab => tab.id === id);
    if (!tab?.result?.CanSort || tab.loading || useTableEditsStore().hasPending(id) || useTableEditsStore().isSaving(id)) return;
    void cancelRowCount(id);
    tab.countError = undefined;
    await fetchReadPage(tab, 1, { column: 0, where, order, orderSQL });
  }

  function stopFetching(id: string) {
    const tab = tabs.value.find(tab => tab.id === id);
    // Complete the in-flight batch, preserving a resumable cursor.
    if (tab) tab.fetchingLast = false;
  }

  function clearResults() {
    void flushAutosave();
    persistenceEnabled = false;
    restoreVersion++;
    restoringConsoles.value = false;
    useTableEditsStore().clearAll();
    for (const tab of tabs.value) { void cancelQuery(tab.id); void cancelRowCount(tab.id); releaseCursor(tab.cursor); }
    tabs.value = [];
    activeTabId.value = null;
  }

  // Track only persistence fields. Traversing/serializing every console's SQL
  // here made each keystroke re-encode all open documents before scheduling.
  watch(() => [activeTabId.value, useConnectionStore().activeConnection?.id,
    ...tabs.value.map(tab => [tab.id, tab.title, tab.sql, tab.type, tab.connectionId, tab.createdAt, tab.closing,
      tab.tableRef?.name, tab.tableRef?.schema, tab.tableRef?.database,
      ...Object.entries(tab.variables ?? {}).flatMap(([name, variable]) => [name, variable.type, variable.value, variable.scope, variable.set])])], scheduleAutosave, { flush: "sync" });

  return {
    tabs,
    activeTabId,
    activeTab,

    createTab,
    createResultTab,
    selectTab,
    moveTab,
    closeTab,
    closeTabs,
    recentlyClosedTabs,
    reopenClosedTab,
    closingTabs,
    saveConsole,
    flushAutosave,
    restoreConsoles,
    restoringConsoles,
    updateSql,
    setResult,
    setLoading,
    setError,
    execute,
    executeScript,
    openSQLScript,
    cancelQuery,
    countRows,
    cancelRowCount,
    navigate,
    stopFetching,
    sortResult,
    applyResultExpressions,
    clearResults,
  };
});
