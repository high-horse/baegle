// Package sqlparams tokenizes Baegle's portable :name parameter syntax while
// leaving quoted SQL, comments and PostgreSQL casts untouched.
package sqlparams

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

type Parameter struct {
	Name  string `json:"name"`
	Type  string `json:"type,omitempty"`
	Value any    `json:"value"`
}

func Parse(sql, dialect string, values map[string]Parameter) (string, []any, []string, error) {
	p := &parser{dialect: dialect, values: values, fragments: map[string]bool{}}
	query, err := p.expand(sql, false)
	if err != nil {
		return "", nil, nil, err
	}
	return query, p.args, p.names, nil
}

type parser struct {
	dialect   string
	values    map[string]Parameter
	args      []any
	names     []string
	fragments map[string]bool
}

func (p *parser) expand(sql string, fragment bool) (string, error) {
	var out strings.Builder
	for i := 0; i < len(sql); {
		c := sql[i]
		lineComment := strings.HasPrefix(sql[i:], "--") && (p.dialect != "mysql" || i+2 == len(sql) || sql[i+2] <= ' ')
		if lineComment || p.dialect == "mysql" && c == '#' {
			for i < len(sql) && sql[i] != '\n' {
				out.WriteByte(sql[i])
				i++
			}
			continue
		}
		if strings.HasPrefix(sql[i:], "/*") {
			depth := 1
			out.WriteString("/*")
			i += 2
			for i < len(sql) && depth > 0 {
				if strings.HasPrefix(sql[i:], "/*") {
					depth++
					out.WriteString("/*")
					i += 2
				} else if strings.HasPrefix(sql[i:], "*/") {
					depth--
					out.WriteString("*/")
					i += 2
				} else {
					out.WriteByte(sql[i])
					i++
				}
			}
			continue
		}
		if (c == 'q' || c == 'Q') && p.dialect == "oracle" && i+2 < len(sql) && sql[i+1] == '\'' {
			end := sql[i+2]
			switch end {
			case '[':
				end = ']'
			case '{':
				end = '}'
			case '(':
				end = ')'
			case '<':
				end = '>'
			}
			if close := strings.Index(sql[i+3:], string([]byte{end, '\''})); close >= 0 {
				next := i + 3 + close + 2
				out.WriteString(sql[i:next])
				i = next
				continue
			}
		}
		if c == '\'' || c == '"' || c == '`' || c == '[' && (p.dialect == "sqlite" || p.dialect == "sqlserver") {
			end := c
			if c == '[' {
				end = ']'
			}
			out.WriteByte(c)
			escaped := p.dialect == "mysql" || (p.dialect == "pgx" || p.dialect == "postgres") && c == '\'' && i > 0 && (sql[i-1] == 'E' || sql[i-1] == 'e') && (i < 2 || !isPart(sql[i-2]))
			i++
			for i < len(sql) {
				if sql[i] == '\\' && escaped && i+1 < len(sql) {
					out.WriteByte(sql[i])
					out.WriteByte(sql[i+1])
					i += 2
					continue
				}
				out.WriteByte(sql[i])
				if sql[i] == end {
					i++
					if i < len(sql) && sql[i] == end {
						out.WriteByte(sql[i])
						i++
						continue
					}
					break
				}
				if sql[i] == '\\' && p.dialect == "mysql" && i+1 < len(sql) {
					i++
					out.WriteByte(sql[i])
				}
				i++
			}
			continue
		}
		if c == '$' && (p.dialect == "pgx" || p.dialect == "postgres") {
			j := i + 1
			for j < len(sql) && ((sql[j] >= 'a' && sql[j] <= 'z') || (sql[j] >= 'A' && sql[j] <= 'Z') || (sql[j] >= '0' && sql[j] <= '9') || sql[j] == '_') {
				j++
			}
			if j < len(sql) && sql[j] == '$' {
				tag := sql[i : j+1]
				end := strings.Index(sql[j+1:], tag)
				if end >= 0 {
					end += j + 1 + len(tag)
					out.WriteString(sql[i:end])
					i = end
					continue
				}
			}
		}
		if c == ':' && (i == 0 || sql[i-1] != ':') && i+1 < len(sql) && isStart(sql[i+1]) {
			j := i + 2
			for j < len(sql) && isPart(sql[j]) {
				j++
			}
			name := sql[i+1 : j]
			value, ok := p.values[name]
			if !ok {
				return "", fmt.Errorf("missing SQL parameter :%s", name)
			}
			p.names = append(p.names, name)
			if value.Type == "SQL Fragment" {
				fragmentText, ok := value.Value.(string)
				if !ok {
					return "", fmt.Errorf("parameter :%s: SQL Fragment value must be text", name)
				}
				if strings.TrimSpace(fragmentText) == "" {
					return "", fmt.Errorf("parameter :%s: SQL Fragment cannot be empty", name)
				}
				if p.fragments[name] {
					return "", fmt.Errorf("parameter :%s: cyclic SQL Fragment reference", name)
				}
				p.fragments[name] = true
				expanded, err := p.expand(fragmentText, true)
				delete(p.fragments, name)
				if err != nil {
					return "", fmt.Errorf("parameter :%s: %w", name, err)
				}
				out.WriteString(expanded)
			} else {
				v, err := convert(value)
				if err != nil {
					return "", fmt.Errorf("parameter :%s: %w", name, err)
				}
				p.args = append(p.args, v)
				switch p.dialect {
				case "pgx", "postgres":
					fmt.Fprintf(&out, "$%d", len(p.args))
				case "sqlserver":
					fmt.Fprintf(&out, "@p%d", len(p.args))
				case "oracle":
					fmt.Fprintf(&out, ":%d", len(p.args))
				default:
					out.WriteByte('?')
				}
			}
			i = j
			continue
		}
		if c == ';' && fragment {
			return "", fmt.Errorf("SQL Fragment cannot contain a statement separator")
		}
		out.WriteByte(c)
		i++
	}
	return out.String(), nil
}
func isStart(c byte) bool { return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c == '_' }
func isPart(c byte) bool  { return isStart(c) || c >= '0' && c <= '9' }
func convert(p Parameter) (any, error) {
	if p.Type == "" {
		return p.Value, nil
	}
	if p.Type == "Null" {
		return nil, nil
	}
	s := fmt.Sprint(p.Value)
	switch p.Type {
	case "String":
		return s, nil
	case "Integer":
		return strconv.ParseInt(s, 10, 64)
	case "Decimal":
		return strconv.ParseFloat(s, 64)
	case "Boolean":
		return strconv.ParseBool(s)
	case "Date":
		return time.Parse("2006-01-02", s)
	case "DateTime":
		if parsed, err := time.Parse(time.RFC3339, s); err == nil {
			return parsed, nil
		}
		return time.ParseInLocation("2006-01-02T15:04", s, time.Local)
	default:
		return nil, fmt.Errorf("unsupported type %q", p.Type)
	}
}
