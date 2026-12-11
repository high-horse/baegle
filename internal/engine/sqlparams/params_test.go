package sqlparams

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func TestParseDialectBindingsAndRepeatedNames(t *testing.T) {
	values := map[string]Parameter{"id": {Name: "id", Type: "Integer", Value: "7"}}
	for dialect, want := range map[string]string{"mysql": "SELECT * FROM t WHERE a = ? OR b = ?", "sqlite": "SELECT * FROM t WHERE a = ? OR b = ?", "pgx": "SELECT * FROM t WHERE a = $1 OR b = $2", "sqlserver": "SELECT * FROM t WHERE a = @p1 OR b = @p2", "oracle": "SELECT * FROM t WHERE a = :1 OR b = :2"} {
		got, args, names, err := Parse("SELECT * FROM t WHERE a = :id OR b = :id", dialect, values)
		if err != nil || got != want || !reflect.DeepEqual(args, []any{int64(7), int64(7)}) || !reflect.DeepEqual(names, []string{"id", "id"}) {
			t.Fatalf("%s: sql=%q args=%#v names=%v err=%v", dialect, got, args, names, err)
		}
	}
}

func TestParseMultipleParameterTypes(t *testing.T) {
	query := "SELECT * FROM users WHERE country=:country AND age>=:min_age"
	got, args, names, err := Parse(query, "sqlite", map[string]Parameter{
		"country": {Name: "country", Type: "String", Value: "NP"},
		"min_age": {Name: "min_age", Type: "Integer", Value: "18"},
	})
	if err != nil || got != "SELECT * FROM users WHERE country=? AND age>=?" || !reflect.DeepEqual(args, []any{"NP", int64(18)}) || !reflect.DeepEqual(names, []string{"country", "min_age"}) {
		t.Fatalf("multiple params: %q %#v %v %v", got, args, names, err)
	}
}

func TestParseSkipsSQLTextAndCastsAndFindsMissing(t *testing.T) {
	sql := `SELECT ':string_value', col::text, :actual -- :line_comment
/* :block_comment */ FROM t WHERE value=:actual`
	got, args, _, err := Parse(sql, "pgx", map[string]Parameter{"actual": {Name: "actual", Type: "String", Value: "x' OR 1=1 --"}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got, "$1") || !strings.Contains(got, "$2") || !strings.Contains(got, "col::text") || !strings.Contains(got, "':string_value'") || len(args) != 2 || args[0] != args[1] || !strings.Contains(fmt.Sprint(args[0]), "OR 1=1") {
		t.Fatalf("unexpected binding: %q %#v", got, args)
	}
	_, _, _, err = Parse("SELECT :missing", "sqlite", nil)
	if err == nil || !strings.Contains(err.Error(), "missing SQL parameter :missing") {
		t.Fatalf("expected missing parameter error, got %v", err)
	}
}

func TestParseNullAndInvalidTypes(t *testing.T) {
	got, args, _, err := Parse("SELECT :value", "sqlite", map[string]Parameter{"value": {Name: "value", Type: "Null"}})
	if err != nil || got != "SELECT ?" || len(args) != 1 || args[0] != nil {
		t.Fatalf("null binding: %q %#v %v", got, args, err)
	}
	_, _, _, err = Parse("SELECT :value", "sqlite", map[string]Parameter{"value": {Name: "value", Type: "Integer", Value: "nope"}})
	if err == nil {
		t.Fatal("expected invalid integer error")
	}
}

func TestSQLFragmentExpandsCodeAndBindsNestedValues(t *testing.T) {
	values := map[string]Parameter{
		"condition": {Name: "condition", Type: "SQL Fragment", Value: "common_name LIKE :country AND id > :min_id"},
		"country":   {Name: "country", Type: "String", Value: "Nepal"},
		"min_id":    {Name: "min_id", Type: "Integer", Value: "4"},
	}
	query, args, names, err := Parse("SELECT * FROM countries WHERE :condition", "pgx", values)
	if err != nil || query != "SELECT * FROM countries WHERE common_name LIKE $1 AND id > $2" || !reflect.DeepEqual(args, []any{"Nepal", int64(4)}) || !reflect.DeepEqual(names, []string{"condition", "country", "min_id"}) {
		t.Fatalf("fragment expansion: %q %#v %v %v", query, args, names, err)
	}
}

func TestSQLFragmentRejectsStatementsAndCycles(t *testing.T) {
	for _, values := range []map[string]Parameter{
		{"condition": {Name: "condition", Type: "SQL Fragment", Value: "1=1; DELETE FROM users"}},
		{"condition": {Name: "condition", Type: "SQL Fragment", Value: "EXISTS (SELECT 1 WHERE :condition)"}},
	} {
		_, _, _, err := Parse("SELECT * FROM users WHERE :condition", "sqlite", values)
		if err == nil {
			t.Fatal("expected SQL Fragment validation failure")
		}
	}
}

func TestParseDialectSpecificQuotedLiterals(t *testing.T) {
	values := map[string]Parameter{"yes": {Name: "yes", Type: "String", Value: "ok"}}
	got, args, names, err := Parse("SELECT E'escaped\\':not_a_parameter' WHERE x=:yes", "pgx", values)
	if err != nil || !strings.Contains(got, "E'escaped\\':not_a_parameter'") || !reflect.DeepEqual(args, []any{"ok"}) || !reflect.DeepEqual(names, []string{"yes"}) {
		t.Fatalf("quoted literal parse: %q %#v %v %v", got, args, names, err)
	}
	got, args, names, err = Parse("SELECT q'[ :also_not_a_parameter ]' FROM dual WHERE x=:yes", "oracle", values)
	if err != nil || !strings.Contains(got, "q'[ :also_not_a_parameter ]'") || !reflect.DeepEqual(args, []any{"ok"}) || !reflect.DeepEqual(names, []string{"yes"}) {
		t.Fatalf("Oracle quoted literal parse: %q %#v %v %v", got, args, names, err)
	}
}
