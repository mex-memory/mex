package delivery

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
)

func claudeVerifiedScopeFixture(t *testing.T) (*fixture, Environment) {
	t.Helper()
	f, env := verifiedScopeFixture(t)
	f.agent = "claude-code"
	return f, env
}

func claudeRead(path, body string) contract.Tool {
	return contract.Tool{Name: contract.ToolRead, RawName: "Read", Input: contract.ToolInput{Path: path},
		Output: &contract.ToolOutput{Text: body, OK: true}}
}

func claudeCat(command, out string) contract.Tool {
	return contract.Tool{Name: contract.ToolShell, RawName: "Bash", Input: contract.ToolInput{Command: command},
		Output: &contract.ToolOutput{Text: out, OK: true}}
}

func postClaudeBatch(t *testing.T, f *fixture, env Environment, tools ...contract.Tool) string {
	t.Helper()
	reply, err := Handle(f.event(contract.PostToolBatch, tools...), env)
	if err != nil {
		t.Fatal(err)
	}
	return reply.Context
}

func TestClaudeVerifiedScopedReadSiblingBatch(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedAnchorFile, verifiedAnchorBody)))
	got := postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedScope(t, f, got)
}

func TestClaudeVerifiedScopedReadMixedBatch(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	got := postClaudeBatch(t, f, env,
		claudeCat("cat "+verifiedAnchorFile, verifiedAnchorBody),
		claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedScope(t, f, got)
}

func TestClaudeVerifiedScopedReadNamedReadUnchanged(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)))
}

func TestClaudeVerifiedScopedReadSiblingCat(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedAnchorFile, verifiedAnchorBody)))
	got := postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedScope(t, f, got)
}

func TestClaudeVerifiedScopedReadMissingNewline(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	body := strings.TrimSuffix(verifiedRuleBody, "\n")
	assertVerifiedScope(t, f, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, body)))
}

func TestClaudeVerifiedScopedReadRelativeSubdirCat(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	ev := f.event(contract.PostToolBatch, claudeCat("cat node.go", verifiedRuleBody))
	ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedScope(t, f, reply.Context)
}

func TestClaudeVerifiedScopedReadQuotedCat(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedScope(t, f, postClaudeBatch(t, f, env, claudeCat(`cat "`+verifiedRuleFile+`"`, verifiedRuleBody)))
}

func TestClaudeVerifiedScopedReadProvenCompound(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	tool := claudeCat("cat "+verifiedRuleFile+"; rg -n 'alpha|beta' src", verifiedRuleBody+verifiedRGHit(t, f))
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, tool))
}

func TestClaudeVerifiedScopedReadNoArm(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)))
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
}

func TestClaudeVerifiedScopedReadUnverifiedPrompt(t *testing.T) {
	for _, text := range []string{
		"Investigate " + verifiedUnrelated,
		"Investigate src/foo/missing.go",
		"Investigate " + verifiedDoc,
	} {
		t.Run(text, func(t *testing.T) {
			f, env := claudeVerifiedScopeFixture(t)
			promptVerified(t, f, env, text)
			assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)))
			assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
		})
	}
}

func TestClaudeVerifiedScopedReadAdjacentOnly(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeRead(f.file(verifiedAnchorFile, verifiedAnchorBody), verifiedAnchorBody)))
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedAnchorFile, verifiedAnchorBody)))
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeRead(f.file(verifiedUnrelated, "export const other = 1;\n"), "export const other = 1;\n")))
}

func TestClaudeVerifiedScopedReadPostToolSilent(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	reply, err := Handle(f.event(contract.PostTool, claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)), env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedSilent(t, reply.Context)
	reply, err = Handle(f.event(contract.PostTool, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)), env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedSilent(t, reply.Context)
}

func TestClaudeVerifiedScopedReadRevisionMismatch(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	const revised = "Keep a different node lock across the flush."
	f.entry(spec{id: "mx_vscope1", kind: "rule", level: "personal", scope: verifiedRuleFile, evidence: "observed", source: "observed",
		ref: "capture journal", oneLine: revised})
	got := postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedSilent(t, got)
	if strings.Contains(got, revised) {
		t.Fatalf("revised rule delivered without a new anchor: %q", got)
	}
}

func TestClaudeVerifiedScopedReadSetting(t *testing.T) {
	t.Run("disabled", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		env.Surfaces = `{"prompt-anchor":"off"}`
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
	t.Run("disabled after prompt", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		env.Surfaces = `{"prompt-anchor":"off"}`
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
}

func TestClaudeVerifiedScopedReadGuards(t *testing.T) {
	fail := 1
	offset := 2
	limit := 1
	for _, tc := range []struct {
		name string
		tool func(*fixture) contract.Tool
		edit func(*fixture, *Environment, *contract.Event, *contract.Tool)
	}{
		{name: "partial offset", tool: func(f *fixture) contract.Tool {
			return claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			tool.Input.Offset = &offset
		}},
		{name: "partial limit", tool: func(f *fixture) contract.Tool {
			return claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			tool.Input.Limit = &limit
		}},
		{name: "altered read", tool: func(f *fixture) contract.Tool {
			tool := claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
			tool.Output.Text = "export function node() {\n  return 9;\n}\n"
			return tool
		}},
		{name: "clipped read", tool: func(f *fixture) contract.Tool {
			tool := claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
			tool.Output.Text = "1\texport function node() {"
			return tool
		}},
		{name: "partial cat", tool: func(*fixture) contract.Tool {
			line, _, _ := strings.Cut(verifiedRuleBody, "\n")
			return claudeCat("cat "+verifiedRuleFile, line+"\n")
		}},
		{name: "altered cat", tool: func(*fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, "export function node() {\n  return 9;\n}\n")
		}},
		{name: "persisted", tool: func(*fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, "Output too large. Saved to /tmp/claude-output.txt")
		}},
		{name: "failed cat", tool: func(*fixture) contract.Tool {
			tool := claudeCat("cat "+verifiedRuleFile, "Exit code 1\n"+verifiedRuleBody)
			return tool
		}},
		{name: "failed colon", tool: func(*fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, "Exit code: 1\n"+verifiedRuleBody)
		}},
		{name: "missing result", tool: func(*fixture) contract.Tool {
			tool := claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
			tool.Output = nil
			return tool
		}},
		{name: "outline", tool: func(f *fixture) contract.Tool {
			tool := claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
			tool.Output.Text = "[MEX: 3-line file shown as outline · full text: Read offset=1 limit=3]\nfunction node"
			return tool
		}},
		{name: "unchanged", tool: func(f *fixture) contract.Tool {
			tool := claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
			tool.Output.Text = `{"type":"file_unchanged","file":{"filePath":"src/foo/node.go"}}`
			return tool
		}},
		{name: "traversal", tool: func(*fixture) contract.Tool {
			return claudeCat("cat src/foo/../foo/node.go", verifiedRuleBody)
		}},
		{name: "dot slash", tool: func(*fixture) contract.Tool {
			return claudeCat("cat ./src/foo/node.go", verifiedRuleBody)
		}},
		{name: "prefix", tool: func(f *fixture) contract.Tool {
			f.file(verifiedRuleFile+".bak", verifiedRuleBody)
			return claudeCat("cat "+verifiedRuleFile+".bak", verifiedRuleBody)
		}},
		{name: "absolute outside", tool: func(f *fixture) contract.Tool {
			return claudeCat("cat "+slash(filepath.Join(filepath.Dir(filepath.FromSlash(f.root)), "outside.go")), verifiedRuleBody)
		}},
		{name: "absolute inside", tool: func(f *fixture) contract.Tool {
			return claudeCat("cat "+slash(filepath.Join(filepath.FromSlash(f.root), filepath.FromSlash(verifiedRuleFile))), verifiedRuleBody)
		}},
		{name: "hidden", tool: func(f *fixture) contract.Tool {
			f.file("src/foo/.node.go", verifiedRuleBody)
			return claudeCat("cat src/foo/.node.go", verifiedRuleBody)
		}},
		{name: "nonzero", tool: func(*fixture) contract.Tool {
			tool := claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
			tool.Output.ExitCode = &fail
			return tool
		}},
		{name: "not ok", tool: func(*fixture) contract.Tool {
			tool := claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
			tool.Output.OK = false
			return tool
		}},
		{name: "interrupted", tool: func(f *fixture) contract.Tool {
			tool := claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)
			tool.Output.Interrupted = true
			return tool
		}},
		{name: "background", tool: func(*fixture) contract.Tool {
			tool := claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
			tool.Output.Background = true
			return tool
		}},
		{name: "head", tool: func(*fixture) contract.Tool {
			return claudeCat("head -n 20 "+verifiedRuleFile, verifiedRuleBody)
		}},
		{name: "sed partial", tool: func(*fixture) contract.Tool {
			line, _, _ := strings.Cut(verifiedRuleBody, "\n")
			return claudeCat("sed -n 1,1p "+verifiedRuleFile, line+"\n")
		}},
		{name: "unproven compound", tool: func(*fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile+" && echo done", verifiedRuleBody+"done\n")
		}},
		{name: "powershell", tool: func(*fixture) contract.Tool {
			tool := claudeCat("Get-Content "+verifiedRuleFile, verifiedRuleBody)
			tool.RawName = "PowerShell"
			return tool
		}},
		{name: "echo", tool: func(*fixture) contract.Tool {
			return claudeCat("echo ok", "ok\n")
		}},
		{name: "outside", tool: func(f *fixture) contract.Tool {
			return claudeRead(slash(filepath.Join(filepath.FromSlash(f.root), "..", "outside.go")), verifiedRuleBody)
		}},
		{name: "child", tool: func(f *fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			f.agentID = "child"
			ev.AgentID = "child"
		}},
		{name: "empty cwd", tool: func(*fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			ev.Cwd = ""
		}},
		{name: "cwd outside", tool: func(f *fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			ev.Cwd = slash(filepath.Dir(filepath.FromSlash(f.root)))
		}},
		{name: "subdir wrong file", tool: func(*fixture) contract.Tool {
			return claudeCat("cat router.go", verifiedAnchorBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		}},
		{name: "nested", tool: func(*fixture) contract.Tool {
			return claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
		}, edit: func(f *fixture, env *Environment, ev *contract.Event, tool *contract.Tool) {
			env.Resolve = func(p string, isFile bool) (string, string) {
				if isFile && strings.HasSuffix(slash(p), verifiedRuleFile) {
					return "inner", slash(filepath.Join(filepath.FromSlash(f.root), "inner"))
				}
				return f.project, f.root
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, env := claudeVerifiedScopeFixture(t)
			promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
			tool := tc.tool(f)
			ev := f.event(contract.PostToolBatch, tool)
			if tc.edit != nil {
				tc.edit(f, &env, &ev, &ev.Batch[0])
			}
			reply, err := Handle(ev, env)
			if err != nil {
				t.Fatal(err)
			}
			assertVerifiedSilent(t, reply.Context)
		})
	}
	t.Run("pasted", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile+"\n"+strings.Repeat("line\n", 20))
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
	})
	t.Run("machine", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "```\nInvestigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeRead(f.file(verifiedRuleFile, verifiedRuleBody), verifiedRuleBody)))
	})
}

func TestClaudeVerifiedScopedReadLeavesTool(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	prior := claudeCat("echo prior", "prior\n")
	ev := f.event(contract.PostToolBatch, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	ev.Tool = &prior
	before := *ev.Tool
	beforeOut := *ev.Tool.Output
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedScope(t, f, reply.Context)
	if ev.Tool == nil || ev.Tool.Input.Command != before.Input.Command || ev.Tool.Output.Text != beforeOut.Text || ev.Tool.Name != before.Name {
		t.Fatalf("prior tool mutated: %+v", ev.Tool)
	}
}

func TestClaudeVerifiedScopedReadChangedSource(t *testing.T) {
	f := rescueFixture(t)
	f.agent = "claude-code"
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
	if got := postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)); !strings.Contains(got, verifiedRuleFull) {
		t.Fatalf("checked read withheld the rule: %q", got)
	}
	changed := "export function node() {\n  return 2;\n}\n"
	f.file(verifiedRuleFile, changed)
	f.session = "verified-changed"
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, changed)))
}

func TestClaudeVerifiedScopedReadKeepsCodex(t *testing.T) {
	f, env := verifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedScope(t, f, postArmed(t, f, env, bareCodex("cat "+verifiedRuleFile, verifiedRuleBody)))
}

func TestClaudeVerifiedScopedReadDuplicate(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	tool := claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)
	if !strings.Contains(postClaudeBatch(t, f, env, tool), verifiedRuleClaim) {
		t.Fatal("first read silent")
	}
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, tool))
	rows := f.rows("entry_id='mx_vscope1'")
	if len(rows) != 2 || !strings.HasPrefix(rows[0], "mx_vscope1:given:anchor-touch:") || !strings.HasPrefix(rows[1], "mx_vscope1:control:anchor-touch:") {
		t.Fatal(rows)
	}
}

func TestClaudeVerifiedScopedReadSameBatchOnce(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	got := postClaudeBatch(t, f, env,
		claudeCat("cat "+verifiedRuleFile, verifiedRuleBody),
		claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedScope(t, f, got)
}

func TestClaudeVerifiedScopedReadSession(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	f.session = "verified-other"
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
}

func TestClaudeVerifiedScopedReadUnrelatedBatch(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("echo ok", "ok\n"), claudeCat("git status --short", " M src/foo/node.go\n")))
}

func TestClaudeVerifiedScopedReadCwdAfterShift(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	ev := f.event(contract.PostToolBatch, claudeCat("cat foo/node.go", verifiedRuleBody))
	ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedSilent(t, reply.Context)
}

func TestClaudeVerifiedScopedReadCwdShiftAmbiguous(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	f.file("src/foo/deep/keep.go", "export const keep = 1;\n")
	f.file("src/node.go", verifiedRuleBody)
	ev := f.event(contract.PostToolBatch, claudeCat("cat node.go", verifiedRuleBody))
	ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo", "deep"))
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedSilent(t, reply.Context)
}

func TestClaudeVerifiedScopedReadCwdShiftCdEvidence(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	f.file("src/foo/deep/keep.go", "export const keep = 1;\n")
	f.file("src/node.go", verifiedRuleBody)
	cd := claudeCat("cd deep", "")
	ev := f.event(contract.PostToolBatch, claudeCat("cat node.go", verifiedRuleBody), claudeCat("cat router.go", verifiedAnchorBody), cd)
	ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo", "deep"))
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	assertVerifiedScope(t, f, reply.Context)
}

func TestClaudeVerifiedScopedReadBatchBound(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	tools := make([]contract.Tool, 0, 65)
	for i := 0; i < 64; i++ {
		tools = append(tools, claudeCat("echo ok", "ok\n"))
	}
	tools = append(tools, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody))
	assertVerifiedSilent(t, postClaudeBatch(t, f, env, tools...))
}

func TestClaudeVerifiedScopedReadRawExact(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	assertVerifiedScope(t, f, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile, verifiedRuleBody)))
}

func claudeC28Tools(storeOut, anchorOut, sedOut string) []contract.Tool {
	return []contract.Tool{
		claudeCat("cat foo/node.go", storeOut),
		claudeCat("cat foo/router.go", anchorOut),
		claudeCat(`cd foo; sed -n 95,200p keep.go; sed -n 1,200p router.go; grep -nE "channel\.(edit|delete)" *.go`, sedOut),
	}
}

func postClaudeC28(t *testing.T, f *fixture, env Environment, storeOut, anchorOut string) string {
	t.Helper()
	f.file("src/foo/keep.go", "export const keep = 1;\n")
	ev := f.event(contract.PostToolBatch, claudeC28Tools(storeOut, anchorOut, "keep\n")...)
	ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
	reply, err := Handle(ev, env)
	if err != nil {
		t.Fatal(err)
	}
	return reply.Context
}

func TestClaudeVerifiedScopedReadC28Replay(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	store := strings.TrimSuffix(verifiedRuleBody, "\n")
	anchor := strings.TrimSuffix(verifiedAnchorBody, "\n")
	assertVerifiedScope(t, f, postClaudeC28(t, f, env, store, anchor))
}

func TestClaudeVerifiedScopedReadC28Guards(t *testing.T) {
	store := strings.TrimSuffix(verifiedRuleBody, "\n")
	anchor := strings.TrimSuffix(verifiedAnchorBody, "\n")
	t.Run("altered second read", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, "export function router() {\n  return 9;\n}"))
	})
	t.Run("name collision", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/bar/node.go", verifiedRuleBody)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat src/bar/node.go", verifiedRuleBody)))
		f.file("src/foo/foo/node.go", verifiedRuleBody)
		f.file("src/foo/foo/router.go", verifiedAnchorBody)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	})
	t.Run("background", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		tools := claudeC28Tools(store, anchor, "keep\n")
		tools[0].Output.Background = true
		ev := f.event(contract.PostToolBatch, tools...)
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("error", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		tools := claudeC28Tools(store, anchor, "keep\n")
		tools[2].Output.OK = false
		ev := f.event(contract.PostToolBatch, tools...)
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("ambiguous cwd", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/deep/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd foo", ""),
			claudeCat("cd deep", ""))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo", "deep"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("partial", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		line, _, _ := strings.Cut(verifiedRuleBody, "\n")
		assertVerifiedSilent(t, postClaudeC28(t, f, env, line+"\n", anchor))
	})
	t.Run("persisted", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, "Output too large. Saved to /tmp/claude-output.txt", anchor))
	})
	t.Run("pre-change cwd", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch, claudeC28Tools(store, anchor, "keep\n")...)
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("unsupported suffix", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd foo && echo done", "done\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("setting off", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		env.Surfaces = `{"prompt-anchor":"off"}`
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	})
	t.Run("stale", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		env.Now = env.Now.Add(focusAge + time.Second)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	})
	t.Run("cross-project", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		env.Resolve = func(p string, isFile bool) (string, string) {
			if isFile && strings.HasSuffix(slash(p), verifiedRuleFile) {
				return "inner", slash(filepath.Join(filepath.FromSlash(f.root), "inner"))
			}
			return f.project, f.root
		}
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	})
	t.Run("symlink", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		link := filepath.Join(filepath.FromSlash(f.root), "src", "foo", "alias.go")
		if err := os.Symlink(filepath.Join(filepath.FromSlash(f.root), filepath.FromSlash(verifiedRuleFile)), link); err != nil {
			t.Skip(err)
		}
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat src/foo/alias.go", verifiedRuleBody)))
	})
}

func TestClaudeVerifiedScopedReadStrictNegatives(t *testing.T) {
	store := strings.TrimSuffix(verifiedRuleBody, "\n")
	anchor := strings.TrimSuffix(verifiedAnchorBody, "\n")
	t.Run("stable sibling", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env,
			claudeCat("cat "+verifiedRuleFile, verifiedRuleBody),
			claudeCat("echo ok", "ok\n")))
	})
	t.Run("repeated shift path", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/node.go", store),
			claudeCat(`cd foo; sed -n 95,200p keep.go; sed -n 1,200p router.go; grep -nE "channel\.(edit|delete)" *.go`, "keep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("one shift cat", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat(`cd foo; sed -n 1,200p router.go`, "keep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("failed change", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		tools := claudeC28Tools(store, anchor, "keep\n")
		tools[2].Output.OK = false
		ev := f.event(contract.PostToolBatch, tools...)
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("pwd and cd", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("pwd && cd foo", "src\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("unsafe sibling", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("ls foo", "node.go\n"),
			claudeCat(`cd foo; sed -n 1,200p keep.go`, "keep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("cd diagnostic", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat(`cd foo; sed -n 1,200p keep.go`, "bash: line 1: cd: foo: No such file or directory\nkeep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("permission denied", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd foo", "cd: foo: Permission denied\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("clipped", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, "export function node() {", anchor))
	})
	t.Run("post-cd conflict", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/foo/node.go", "export function node() {\n  return 8;\n}\n")
		f.file("src/foo/foo/router.go", verifiedAnchorBody)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	})
	t.Run("post-cd identical", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/foo/node.go", verifiedRuleBody)
		f.file("src/foo/foo/router.go", verifiedAnchorBody)
		assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	})
	t.Run("unsupported input", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat src/foo/node.go src/foo/router.go", verifiedRuleBody+verifiedAnchorBody)))
	})
}

func TestClaudeVerifiedScopedReadDroppedOperators(t *testing.T) {
	store := strings.TrimSuffix(verifiedRuleBody, "\n")
	anchor := strings.TrimSuffix(verifiedAnchorBody, "\n")
	for _, op := range []string{"&", "|", "&&", "||", " &", " |", " &&", " ||", "& ", "| "} {
		t.Run("cat "+op, func(t *testing.T) {
			f, env := claudeVerifiedScopeFixture(t)
			promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
			assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat "+verifiedRuleFile+op, verifiedRuleBody)))
		})
		t.Run("c28 cd "+op, func(t *testing.T) {
			f, env := claudeVerifiedScopeFixture(t)
			promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
			f.file("src/foo/keep.go", "export const keep = 1;\n")
			ev := f.event(contract.PostToolBatch,
				claudeCat("cat foo/node.go", store),
				claudeCat("cat foo/router.go", anchor),
				claudeCat(`cd foo; sed -n 95,200p keep.go; sed -n 1,200p router.go; grep -nE "channel\.(edit|delete)" *.go`+op, "keep\n"))
			ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
			reply, err := Handle(ev, env)
			if err != nil {
				t.Fatal(err)
			}
			assertVerifiedSilent(t, reply.Context)
		})
	}
	t.Run("cd suffix background", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd foo; sed -n 1,200p keep.go &", "keep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("cd suffix pipeline", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd foo; cat keep.go |", "keep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("cd suffix and", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd foo && sed -n 1,200p keep.go", "keep\n"))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
	t.Run("leading dash cat", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat -"+verifiedRuleFile, verifiedRuleBody)))
	})
	t.Run("leading dash cat stdin", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		assertVerifiedSilent(t, postClaudeBatch(t, f, env, claudeCat("cat -", verifiedRuleBody)))
	})
	t.Run("leading dash cd", func(t *testing.T) {
		f, env := claudeVerifiedScopeFixture(t)
		promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
		f.file("src/foo/keep.go", "export const keep = 1;\n")
		ev := f.event(contract.PostToolBatch,
			claudeCat("cat foo/node.go", store),
			claudeCat("cat foo/router.go", anchor),
			claudeCat("cd -foo", ""))
		ev.Cwd = slash(filepath.Join(filepath.FromSlash(f.root), "src", "foo"))
		reply, err := Handle(ev, env)
		if err != nil {
			t.Fatal(err)
		}
		assertVerifiedSilent(t, reply.Context)
	})
}

func TestClaudeVerifiedScopedReadC28Duplicate(t *testing.T) {
	f, env := claudeVerifiedScopeFixture(t)
	promptVerified(t, f, env, "Investigate "+verifiedAnchorFile)
	store := strings.TrimSuffix(verifiedRuleBody, "\n")
	anchor := strings.TrimSuffix(verifiedAnchorBody, "\n")
	if !strings.Contains(postClaudeC28(t, f, env, store, anchor), verifiedRuleClaim) {
		t.Fatal("first read silent")
	}
	assertVerifiedSilent(t, postClaudeC28(t, f, env, store, anchor))
	rows := f.rows("entry_id='mx_vscope1'")
	if len(rows) != 2 || !strings.HasPrefix(rows[0], "mx_vscope1:given:anchor-touch:") || !strings.HasPrefix(rows[1], "mx_vscope1:control:anchor-touch:") {
		t.Fatal(rows)
	}
}
