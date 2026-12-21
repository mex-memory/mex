package delivery

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

const (
	verifiedRuleFile   = "src/foo/node.go"
	verifiedRuleBody   = "export function node() {\n  return 1;\n}\n"
	verifiedRuleClaim  = "Keep the node lock across the flush."
	verifiedRuleFull   = verifiedRuleClaim + " Because the writer lock covers the flush."
	verifiedAnchorFile = "src/foo/router.go"
	verifiedAnchorBody = "export function router() {\n  return 2;\n}\n"
	verifiedOtherFile  = "src/foo/format.go"
	verifiedOtherClaim = "Format the node id before logging."
	verifiedUnrelated  = "src/bar/other.go"
	verifiedDoc        = "src/foo/README.md"
)

func verifiedScopeFixture(t *testing.T) (*fixture, Environment) {
	t.Helper()
	f := rescueFixture(t)
	f.agent = "codex"
	f.entry(spec{id: "mx_vscope1", kind: "rule", level: "personal", scope: verifiedRuleFile, evidence: "observed", source: "observed",
		ref: "capture journal", oneLine: verifiedRuleClaim})
	f.entry(spec{id: "mx_vscfmt", kind: "rule", level: "personal", scope: verifiedOtherFile, evidence: "observed", source: "observed",
		ref: "capture journal", oneLine: verifiedOtherClaim})
	plantIndex(t, f, map[string][]plantedSymbol{
		verifiedRuleFile: {}, verifiedAnchorFile: {}, verifiedOtherFile: {}, verifiedUnrelated: {}, verifiedDoc: {},
	})
	indexedSource(t, f, verifiedRuleFile, verifiedRuleBody)
	indexedSource(t, f, verifiedAnchorFile, verifiedAnchorBody)
	f.file(verifiedOtherFile, "export const format = 1;\n")
	f.file(verifiedUnrelated, "export const other = 1;\n")
	f.file(verifiedDoc, "# Notes\n")
	env := f.env()
	env.Surfaces = `{"prompt-anchor":"on"}`
	return f, env
}

func promptVerified(t *testing.T, f *fixture, env Environment, text string) {
	t.Helper()
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: text}
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(reply.Context, verifiedRuleClaim) || strings.Contains(reply.Context, verifiedOtherClaim) {
		t.Fatalf("prompt delivered a rule: %q", reply.Context)
	}
}

func assertVerifiedSilent(t *testing.T, got string) {
	t.Helper()
	if strings.Contains(got, verifiedRuleClaim) || strings.Contains(got, verifiedOtherClaim) || strings.Contains(got, verifiedRuleFull) {
		t.Fatalf("delivered: %q", got)
	}
}

func assertVerifiedScope(t *testing.T, f *fixture, got string) {
	t.Helper()
	if !strings.Contains(got, verifiedRuleClaim) || strings.Contains(got, verifiedOtherClaim) {
		t.Fatalf("scoped read: %q", got)
	}
	rows := f.rows("entry_id='mx_vscope1' AND action='given'")
	if len(rows) != 1 || !strings.Contains(rows[0], ":anchor-touch:") {
		t.Fatal(rows)
	}
}

// verifiedRGHit is one realistic rg -n line for 'alpha|beta' under src.
func verifiedRGHit(t *testing.T, f *fixture) string {
	t.Helper()
	f.file(verifiedUnrelated, "alpha\n")
	return verifiedUnrelated + ":1:alpha\n"
}

func TestOrdinarySourcePath(t *testing.T) {
	for _, rel := range []string{"src/keys.pem", "src/secrets", "src/data.csv", "src/foo/README.md", "foo.test.ts", "node.go"} {
		if ordinarySourcePath(rel) {
			t.Fatalf("admitted %s", rel)
		}
	}
	for _, rel := range []string{"src/foo.test.ts", "src/foo/node.go", verifiedRuleFile} {
		if !ordinarySourcePath(rel) {
			t.Fatalf("rejected %s", rel)
		}
	}
}

func TestVerifiedScopedReadSiblingCat(t *testing.T) {
	f, env := verifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	anchor := bareCodex("cat "+verifiedAnchorFile, verifiedAnchorBody)
	assertVerifiedSilent(t, postArmed(t, f, env, anchor))
	tool := bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)
	assertBareUnknown(t, f, tool)
	got := postArmed(t, f, env, tool)
	if !strings.Contains(got, verifiedRuleClaim) || strings.Contains(got, verifiedOtherClaim) {
		t.Fatalf("sibling read: %q", got)
	}
	rows := f.rows("entry_id='mx_vscope1' AND action='given'")
	if len(rows) != 1 || !strings.Contains(rows[0], ":anchor-touch:") {
		t.Fatal(rows)
	}
}

func TestVerifiedScopedReadNoArm(t *testing.T) {
	f, env := verifiedScopeFixture(t)
	assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
}

func TestVerifiedScopedReadUnverifiedPrompt(t *testing.T) {
	for _, text := range []string{
		"Investigate " + verifiedUnrelated,
		"Investigate src/foo/missing.go",
		"Investigate " + verifiedDoc,
	} {
		t.Run(text, func(t *testing.T) {
			f, env := verifiedScopeFixture(t)
			promptVerified(t, f, env, text)
			assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
		})
	}
}

func TestVerifiedScopedReadRevisionMismatch(t *testing.T) {
	f, env := verifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	const revised = "Keep a different node lock across the flush."
	f.entry(spec{id: "mx_vscope1", kind: "rule", level: "personal", scope: verifiedRuleFile, evidence: "observed", source: "observed",
		ref: "capture journal", oneLine: revised})
	got := postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedSilent(t, got)
	if strings.Contains(got, revised) {
		t.Fatalf("revised rule delivered without a new anchor: %q", got)
	}
}

func TestVerifiedScopedReadSetting(t *testing.T) {
	t.Run("disabled", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		env.Surfaces = `{"prompt-anchor":"off"}`
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
	t.Run("disabled after prompt", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		env.Surfaces = `{"prompt-anchor":"off"}`
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
	t.Run("unset", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		env.Surfaces = ""
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		got := postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody))
		if !strings.Contains(got, verifiedRuleClaim) {
			t.Fatalf("default surface stayed silent: %q", got)
		}
	})
}

func TestVerifiedScopedReadDuplicate(t *testing.T) {
	f, env := verifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	tool := bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)
	if !strings.Contains(postArmed(t, f, env, tool), verifiedRuleClaim) {
		t.Fatal("first read silent")
	}
	assertVerifiedSilent(t, postArmed(t, f, env, tool))
	rows := f.rows("entry_id='mx_vscope1'")
	if len(rows) != 2 || !strings.HasPrefix(rows[0], "mx_vscope1:given:anchor-touch:") || !strings.HasPrefix(rows[1], "mx_vscope1:control:anchor-touch:") {
		t.Fatal(rows)
	}
}

func TestVerifiedScopedReadChangedSource(t *testing.T) {
	f := rescueFixture(t)
	f.agent = "codex"
	hash := contentHash(strings.Join(strings.Fields(verifiedRuleBody), " "))
	f.entry(spec{id: "mx_vscope1", kind: "rule", level: "personal", scope: verifiedRuleFile, evidence: "observed", source: "observed",
		ref: "capture journal", oneLine: verifiedRuleClaim, text: verifiedRuleFull,
		checks: []string{fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {file: %s}\n      saw: {hash: %s}\n      files: {}\n", verifiedRuleFile, hash)}})
	plantIndex(t, f, map[string][]plantedSymbol{verifiedRuleFile: {}, verifiedAnchorFile: {}})
	indexedSource(t, f, verifiedRuleFile, verifiedRuleBody)
	indexedSource(t, f, verifiedAnchorFile, verifiedAnchorBody)
	if got := stageVerdict(t, f, "mx_vscope1"); got != held {
		t.Fatalf("verdict %q, want held", got)
	}
	env := f.env()
	env.Surfaces = `{"prompt-anchor":"on"}`
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	if got := postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)); !strings.Contains(got, verifiedRuleFull) {
		t.Fatalf("checked read withheld the rule: %q", got)
	}
	changed := "export function node() {\n  return 2;\n}\n"
	f.file(verifiedRuleFile, changed)
	f.session = "verified-changed"
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, changed)))
}

func TestVerifiedScopedReadGuards(t *testing.T) {
	fail := 1
	zero := 0
	for _, tc := range []struct {
		name string
		edit func(*fixture, *Environment, *contract.Tool)
	}{
		{name: "nonzero", edit: func(f *fixture, env *Environment, tool *contract.Tool) { tool.Output.ExitCode = &fail }},
		{name: "failed", edit: func(f *fixture, env *Environment, tool *contract.Tool) { tool.Output.OK = false }},
		{name: "interrupted", edit: func(f *fixture, env *Environment, tool *contract.Tool) { tool.Output.Interrupted = true }},
		{name: "background", edit: func(f *fixture, env *Environment, tool *contract.Tool) { tool.Output.Background = true }},
		{name: "contrary header", edit: func(f *fixture, env *Environment, tool *contract.Tool) {
			tool.Output.Text = "Exit code: 1\n" + verifiedRuleBody
		}},
		{name: "contrary exit", edit: func(f *fixture, env *Environment, tool *contract.Tool) {
			tool.Output.ExitCode = &zero
			tool.Output.Text = "Exit code: 1\n" + verifiedRuleBody
		}},
		{name: "child", edit: func(f *fixture, env *Environment, tool *contract.Tool) { f.agentID = "child" }},
		{name: "cwd", edit: func(f *fixture, env *Environment, tool *contract.Tool) {
			// Applied on the event below.
		}},
		{name: "nested", edit: func(f *fixture, env *Environment, tool *contract.Tool) {
			env.Resolve = func(p string, isFile bool) (string, string) {
				if isFile && strings.HasSuffix(slash(p), verifiedRuleFile) {
					return "inner", slash(filepath.Join(filepath.FromSlash(f.root), "inner"))
				}
				return f.project, f.root
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, env := verifiedScopeFixture(t)
			promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
			tool := bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)
			tc.edit(f, &env, &tool)
			ev := f.event(contract.PostTool, tool)
			if tc.name == "cwd" {
				ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src"))
			}
			reply, err := Handle(ev, env)
			if err != nil {
				t.Fatal(err)
			}
			assertVerifiedSilent(t, reply.Context)
		})
	}
	t.Run("batch", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		ev := f.event(contract.PostToolBatch, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("pasted", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile+"\n"+strings.Repeat("line\n", 20))
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
	t.Run("machine", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "```\nInvestigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
}

func TestVerifiedScopedReadProofs(t *testing.T) {
	const rg = "; rg -n 'alpha|beta' src"
	t.Run("sibling cat", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		tool := bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)
		assertBareUnknown(t, f, tool)
		assertVerifiedScope(t, f, postArmed(t, f, env, tool))
	})
	t.Run("rg line", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		tool := bareCodex("cat "+verifiedRuleFile+rg, verifiedRuleBody+verifiedRGHit(t, f))
		assertBareUnknown(t, f, tool)
		assertVerifiedScope(t, f, postArmed(t, f, env, tool))
	})
	t.Run("nested other", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		env.Resolve = func(p string, isFile bool) (string, string) {
			if isFile && strings.HasSuffix(slash(p), verifiedOtherFile) {
				return "inner", slash(filepath.Join(filepath.FromSlash(f.root), "inner"))
			}
			return f.project, f.root
		}
		cmd := "cat " + verifiedRuleFile + " " + verifiedOtherFile + rg
		out := verifiedRuleBody + "export const format = 1;\n" + verifiedRGHit(t, f)
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex(cmd, out)))
	})
	t.Run("sed rg", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		tool := bareCodex("sed -n 1,90p "+verifiedRuleFile+rg, verifiedRuleBody+verifiedRGHit(t, f))
		assertBareUnknown(t, f, tool)
		assertVerifiedScope(t, f, postArmed(t, f, env, tool))
	})
	t.Run("non-source", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		cmd := "cat " + verifiedRuleFile + " " + verifiedDoc
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex(cmd, verifiedRuleBody+"# Notes\n")))
	})
	t.Run("brace", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		tool := bareCodex("cat src/foo/{node,router}.go", verifiedRuleBody+verifiedAnchorBody)
		assertBareUnknown(t, f, tool)
		assertVerifiedScope(t, f, postArmed(t, f, env, tool))
	})
	t.Run("partial", func(t *testing.T) {
		f, env := verifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		line, _, _ := strings.Cut(verifiedRuleBody, "\n")
		assertVerifiedSilent(t, postArmed(t, f, env, bareCodex("sed -n 1,1p "+verifiedRuleFile, line+"\n")))
	})
}
