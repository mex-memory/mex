package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestMatrixReminder(t *testing.T) {
	const task = "Add support for engine 3 in the build profiles, keeping the existing jobs."
	const quote = "Select a single engine per build environment."
	const rule = "Select exactly one runtime profile per environment in `build.ini`."
	const literal = "engine1: engine<2"
	const source = "app-engine1: jobs/runtime-profile-engine1.txt\napp-engine2: jobs/runtime-profile-engine2.txt"
	for _, tc := range []struct {
		name, prompt, code, evidence string
		want                         bool
	}{
		{"change", task, source, quote, true},
		{"one", task, strings.Split(source, "\n")[0], quote, false},
		{"repeat", task, strings.ReplaceAll(source, "engine2", "engine1"), quote, false},
		{"comment", task, strings.ReplaceAll(source, "app-", "# app-"), quote, false},
		{"embedded in key", task, strings.ReplaceAll(source, "app-", "other"), quote, false},
		{"missing review", task, source, "reviewed", false},
		{"other files", task, strings.ReplaceAll(source, "runtime-profile", "server-logs"), quote, false},
		{"other package", "Add support for sandbox in the build environment.", source, quote, false},
		{"inspection", "Explain how to add engine profiles to build environments.", source, quote, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.heldLearned(spec{id: "mx_engine1", kind: "rule", level: "personal", scope: "build.ini", source: "review", sourceQuote: tc.evidence, evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: rule, when: []string{"anti:" + literal}})
			f.start("startup")
			f.task(tc.prompt)
			file := f.file("build.ini", tc.code)
			got := f.send(f.event(postKind(f.agent), read(file, tc.code)))
			if !tc.want {
				mustBeEmpty(t, got)
				return
			}
			mustHave(t, got, rule)
			if r := preEdit(f, edited(f, "build.ini", tc.code, literal)); r.Decision != contract.Deny {
				t.Fatalf("exact trigger lost: %+v", r)
			}
		})
	}
}
