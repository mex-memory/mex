package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestPackageFamilyTrial(t *testing.T) {
	const note = "Keep the retry schedule deterministic for \x60acme-storage-*\x60 modules."
	const task = "Change the upload indicator to the new circular widget."
	for _, tc := range []struct {
		prompt, rel, body, line string
		edit, want              bool
	}{
		{task, "libs/acme-storage-http/main.go", "package main", note, false, false},
		{task, "libs/main.py", "from acme.storage import client", note, false, false},
		{task, "config/test.ini", "args = -r libs/acme-storage-file/requirements-dev.txt", note, false, false},
		{task, "libs/acme-storage-file/package.json", "{}", note, false, true},
		{task, "libs/acme-storage-file/pyproject.toml", "[project]", note, false, true},
		{task, "libs/acme-storage-file/module.py", "retry_schedule = None", note, false, true},
		{task, "libs/acme-storage-file/module.js", "", note, true, true},
		{task, "libs/acme-storage-upload.js", "const value=42;", note, false, true},
		{task, "libs/main.py", "safeFetch()", "Use \x60safeFetch()\x60 when running \x60acme-storage-*\x60 batch jobs.", false, true},
		{"Update the retry schedule while preserving upload notifications.", "libs/acme-storage-file/module.js", "const value=42;", note, false, true},
		{"Retry", "libs/acme-storage-file/module.js", "const value=42;", note, false, true},
		{task, "libs/acme-storage-file/module.py", "pass", "Keep the authentication token private for \x60acme-storage-*\x60 modules.", false, true},
	} {
		e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"**"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}, OneLine: tc.line, Practice: &entries.Practice{Verdict: "unchecked"}}
		it := entries.Item{Level: "personal", Entry: e}
		f := focusNotes(tc.prompt, []entries.Item{it})
		v := toolView{rel: tc.rel, name: contract.ToolRead, output: &contract.ToolOutput{OK: true, Text: tc.body}}
		if tc.edit {
			v.name = contract.ToolEdit
		}
		normal := trialApplies(e, v, tc.body, &trialContext{})
		if got := f.applies(0, &it, v, normal, nil); got != tc.want {
			t.Errorf("%s (%s) %q got %v, focus=%v", tc.rel, tc.body, tc.line, got, f)
		}
	}
}

func TestPackageFamilyTrialHosts(t *testing.T) {
	const note = "Keep the retry schedule deterministic for \x60acme-storage-*\x60 modules."
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			f := newFixture(t)
			f.agent = host
			f.heldLearned(spec{id: "mx_package1", kind: "rule", level: "personal", scope: "**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: note, practice: "  practice: {verdict: unchecked}"})
			f.start("startup")
			send := func(rel, body string) string {
				p := f.file(rel, body)
				tool := read(p, body)
				if host == "codex" {
					tool = shell("cat "+rel, body, true)
				}
				return f.send(f.event(postKind(host), tool))
			}
			f.task("Change the upload indicator to the new circular widget.")
			mustBeEmpty(t, send("lib/acme-storage-cloud/main.py", "from acme.storage import client"))
			f.task("Update the retry schedule while preserving upload notifications.")
			mustHave(t, send("lib/acme-storage-cloud/main.py", "from acme.storage import client"), note)
			mustBeEmpty(t, send("lib/acme-storage-cloud/main.py", "from acme.storage import client"))
		})
	}
}

func TestPackageFamilyDoesNotRestoreDeferredAdvice(t *testing.T) {
	const line = "Keep the retry schedule deterministic for `acme-storage-*` modules."
	const task = "Change the upload indicator to the new circular widget."
	e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"**"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}, OneLine: line}
	it := entries.Item{Level: "personal", Entry: e}
	f := focusNotes(task, []entries.Item{it})
	if len(f) == 0 || f[0] != laterFolderRead {
		t.Fatalf("changed deferral %v", f)
	}
	if unrelatedFamily(&it, task, subjectTerms(task)) {
		t.Fatal("bypassed existing deferral")
	}
	e.Practice = &entries.Practice{Verdict: "followed"}
	if unrelatedFamily(&it, task, subjectTerms(task)) {
		t.Fatal("checked practice")
	}
	e.Practice = &entries.Practice{Verdict: "unchecked"}
	f = focusNotes(task, []entries.Item{it})
	if len(f) == 0 || f[0] != familyRead {
		t.Fatalf("expected independent evidence check %v", f)
	}
	v := toolView{rel: "libs/acme-storage-file/package.json", name: contract.ToolRead, output: &contract.ToolOutput{OK: true, Text: "{}"}}
	if f.applies(0, &it, v, false, nil) {
		t.Fatal("manifest promoted an ineligible read")
	}
}
