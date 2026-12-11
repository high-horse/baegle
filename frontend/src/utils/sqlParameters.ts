/** Finds Baegle :name parameters while skipping SQL literals and comments. */
export function findSQLParameters(sql: string, dialect: string): string[] {
  return [...new Set(scanSQLParameters(sql,dialect).map(token=>token.name))];
}

export function scanSQLParameters(sql: string, dialect: string): Array<{name:string;from:number;to:number}> {
  const tokens: Array<{name:string;from:number;to:number}> = [];
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    const dashComment = sql.startsWith('--',i) && (dialect !== 'mysql' || i+2===sql.length || /\s/.test(sql[i+2]));
    if (dashComment || (dialect === 'mysql' && c === '#')) { while (i < sql.length && sql[i] !== '\n') i++; continue; }
    if (sql.startsWith('/*', i)) { const end = sql.indexOf('*/', i + 2); i = end < 0 ? sql.length : end + 2; continue; }
    if ((c === 'q' || c === 'Q') && dialect === 'oracle' && sql[i+1] === "'") {
      const open=sql[i+2]; const close=({ '[':']','{':'}','(':')','<':'>' } as Record<string,string>)[open] ?? open;
      const end=sql.indexOf(`${close}'`,i+3); i=end<0?sql.length:end+2; continue;
    }
    if (c === '$' && ['pgx','postgres'].includes(dialect)) { const match=/^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i)); if(match){const end=sql.indexOf(match[0],i+match[0].length);i=end<0?sql.length:end+match[0].length;continue;} }
    if (c === "'" || c === '"' || c === '`' || (c === '[' && ['sqlite','sqlserver'].includes(dialect))) {
      const end = c === '[' ? ']' : c;
      const escaped = dialect === 'mysql' || ['pgx','postgres'].includes(dialect) && c === "'" && /[eE]$/.test(sql.slice(0,i)) && (i < 2 || !/[A-Za-z0-9_]/.test(sql[i-2]));
      i++;
      while (i < sql.length) { if (sql[i] === end) { i++; if (sql[i] === end) { i++; continue; } break; } if (sql[i] === '\\' && escaped) i++; i++; }
      continue;
    }
    if (c === ':' && sql[i-1] !== ':' && /[A-Za-z_]/.test(sql[i+1] ?? '')) { const from=i; let j=i+2; while (/[A-Za-z0-9_]/.test(sql[j] ?? '')) j++; tokens.push({name:sql.slice(i+1,j),from,to:j}); i=j; continue; }
    i++;
  }
  return tokens;
}
