package delivery

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

// Every hook call starts a new process, so a pattern compiled at package
// start is paid on the no-op path too. These packages compile on first use.
func TestNoEagerPackageRegexps(t *testing.T) {
	for _, dir := range []string{".", "entries", "../internal/hook", "../internal/shellparse", "../capture"} {
		files, err := filepath.Glob(filepath.Join(dir, "*.go"))
		if err != nil {
			t.Fatal(err)
		}
		for _, file := range files {
			if strings.HasSuffix(file, "_test.go") {
				continue
			}
			parsed, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
			if err != nil {
				t.Fatal(err)
			}
			for _, decl := range parsed.Decls {
				gen, ok := decl.(*ast.GenDecl)
				if !ok || gen.Tok != token.VAR {
					continue
				}
				for _, spec := range gen.Specs {
					for i, value := range spec.(*ast.ValueSpec).Values {
						call, ok := value.(*ast.CallExpr)
						if !ok {
							continue
						}
						sel, ok := call.Fun.(*ast.SelectorExpr)
						if !ok || sel.Sel.Name != "MustCompile" {
							continue
						}
						if pkg, ok := sel.X.(*ast.Ident); ok && pkg.Name == "regexp" {
							t.Errorf("%s: %s compiles at start-up; use lazy or sync.OnceValue", file, spec.(*ast.ValueSpec).Names[i].Name)
						}
					}
				}
			}
		}
	}
}
