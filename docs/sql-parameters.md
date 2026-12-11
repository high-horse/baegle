# SQL parameters

Baegle SQL consoles accept portable named parameters written as `:name`:

```sql
SELECT * FROM users WHERE country = :country AND age >= :min_age;
```

## Set `:country` to a value

To set it before running the query:

1. Click **Variables** in the query console toolbar.
2. Click **Add variable**. A new row appears with **Name**, **Type**, **Value**, and **Scope** controls.
3. Enter `country` in **Name** (without the colon) and `Nepal` in **Value**. Select **String** for **Type** and the scope where you want to save it.
4. Click **Done**. In SQL, write `:country` where the value should be used, then click **Run**. Baegle binds the saved value `Nepal` to that parameter.

You can also create it on first use: write `:country` in the SQL editor and click **Run**. The **Query parameters** dialog opens; enter `Nepal` in the row labeled `:country` under **Value**, choose its type and scope, then click **Run** in the dialog. That value is saved and reused on later runs.

For example, to set both values in this query, enter `Nepal` for `:country` and `18` for `:min_age` in the corresponding **Value** fields:

For example, running this query the first time prompts for both values:

```sql
SELECT *
FROM users
WHERE country = :country
  AND age >= :min_age;
```

The next run reuses those values. To change one, edit its **Value** field in **Variables**, or run the query and change it in **Query parameters**.

The **Variables** panel lets you add variables before using them, edit their names, types, values, and scopes, or delete them. A variable can also be created on first run by responding to the parameter prompt for an undefined name. Existing variables appear in `:` autocomplete; undefined names are highlighted in the editor.

Values are retained according to scope:

- **Query** keeps the variable with that query tab and its saved console.
- **Session** makes it available to open query tabs until Baegle restarts.
- **Global** saves it in the current browser profile for other tabs and later sessions. It is not synced across devices or accounts.

Each variable has one saved value for its selected scope. If multiple scopes define the same name, the query value takes precedence, then the session value, then the global value.

Supported types are String, Integer, Decimal, Boolean, Date, DateTime, Null, and SQL Fragment. Scalar values are sent separately from SQL and bound by the database driver; they are never inserted into SQL text.

## Reuse a SQL condition or subquery

Use **SQL Fragment** only when a variable must represent SQL syntax, such as a condition or subquery. For example, create a query-scoped variable named `condition_1`, set its type to **SQL Fragment**, and set its value to:

```sql
common_name LIKE :country
```

Then write:

```sql
SELECT *
FROM `countries` AS c
WHERE :condition_1;
```

Create a String variable named `country` with value `Nepal`. Baegle expands the explicitly typed fragment as SQL syntax, then binds `:country` as a normal value. Missing nested parameters are included in the parameter prompt. Fragments may reference other SQL Fragment variables too.

SQL Fragment is executable SQL, unlike String. Use only SQL fragments you trust. Fragments cannot contain statement separators, and recursive fragment references are rejected. Keep user-provided data in scalar parameters inside the fragment rather than embedding it in the fragment text.

The portable syntax is recognized outside quoted strings, quoted identifiers, and comments. PostgreSQL `::` casts are preserved. Repeated names bind the same value at each occurrence. For positional drivers, Baegle emits one positional argument per occurrence. Query scripts use the same parameter bindings; define and save values from the Variables dialog before using **Run script**.

Parameter binding uses the active SQL dialect's placeholder form: `?` for MySQL, SQLite, and Db2; `$1`, `$2`, … for PostgreSQL; `@p1`, `@p2`, … for SQL Server; and `:1`, `:2`, … for Oracle. Database navigation and sorting for parameterized results are not available yet; rerun the query to change its result.

Baegle's non-SQL drivers do not accept SQL parameters.
