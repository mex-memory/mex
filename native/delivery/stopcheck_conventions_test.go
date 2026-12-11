package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record"
)

func TestStopUsesAnExistingConventionalTestWithoutAGraph(t *testing.T) {
	for _, tc := range []struct{ source, test, run string }{
		{"pkg/foo.go", "pkg/foo_test.go", "go test ./..."},
		{"src/main/java/a/B.java", "src/test/java/a/BTest.java", "mvn test"},
		{"other/src/main/java/a/B.java", "other/src/test/java/a/BTest.java", "./gradlew test"},
		{"lib/x.rb", "spec/x_spec.rb", "bundle exec rspec"},
		{"lib/x.rb", "test/x_test.rb", "rake test"},
		{"src/X.php", "tests/XTest.php", "vendor/bin/phpunit"},
		{"x.py", "tests/test_x.py", "pytest"},
		{"src/X.cs", "src/XTests.cs", "dotnet test"},
		{"src/x.rs", "tests/x.rs", "cargo test"},
	} {
		t.Run(tc.run, func(t *testing.T) {
			f := newFixture(t)
			f.start("startup")
			f.file(tc.source, "source\n")
			f.file(tc.test, "test\n")
			f.file("no_counterpart.go", "package example\n")
			f.journal(editRow(tc.source), commandRow(tc.run, 0))
			if r := stopNow(f); r != (contract.Reply{}) {
				t.Fatalf("the suite passed: %+v", r)
			}
			f.journal(editRow(tc.test), editRow("docs/README.md"), editRow("no_counterpart.go"))
			if r := stopNow(f); r != (contract.Reply{}) {
				t.Fatalf("unrelated changes: %+v", r)
			}
			f.journal(editRow(tc.source))
			if r := stopNow(f); r.Decision != contract.Deny || !strings.Contains(r.Reason, tc.test) {
				t.Fatalf("missing matching test %s: %+v", tc.test, r)
			}
		})
	}
}

func TestStopRustInlineTestsRequireProductionChanges(t *testing.T) {
	f := newFixture(t)
	f.start("startup")
	const rel = "src/lib.rs"
	file := f.file(rel, "fn answer() -> i32 { 42 }\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn answer_works() { assert_eq!(super::answer(), 42); }\n}\n")
	f.journal(editRow(rel))
	ev, env := f.event(contract.Stop), f.env()
	env.Changed = ChangedLines{file: {{From: 6, To: 6}}}
	if r := StopChecks(ev, env); r != (contract.Reply{}) {
		t.Fatalf("change only to a test: %+v", r)
	}
	f.journal(editRow(rel))
	env.Changed = ChangedLines{file: {{From: 1, To: 1}}}
	if r := StopChecks(ev, env); r.Decision != contract.Deny || !strings.Contains(r.Reason, rel) {
		t.Fatalf("production edit with an inline test: %+v", r)
	}
}

func TestStopAnUnrelatedRunnerDoesNotSettleTheConvention(t *testing.T) {
	f := newFixture(t)
	f.start("startup")
	f.file("x.go", "package x\n")
	f.file("x_test.go", "package x\n")
	f.journal(editRow("x.go"), record.JournalRow{Kind: "command", Text: "pytest"})
	if r := stopNow(f); r.Decision != contract.Deny || !strings.Contains(r.Reason, "x_test.go") {
		t.Fatalf("unrelated runner: %+v", r)
	}
}
