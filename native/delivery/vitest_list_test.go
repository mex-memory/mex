package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestVitestListIsDiscovery(t *testing.T) {
	for _, command := range []string{
		"vitest list", "npx vitest list src/router", "pnpm exec vitest list --filesOnly",
		"npm exec -- vitest list", "node node_modules/vitest/vitest.mjs list " + stopTestFile,
	} {
		if testCommand(command) || commandCoversTests(command, nil) {
			t.Errorf("%s counted as a test run", command)
		}
	}
	for _, command := range []string{"vitest run list", "vitest ./list", "vitest list.test.ts", "npx vitest run"} {
		if !testCommand(command) {
			t.Errorf("%s did not count as a test run", command)
		}
	}
}

func TestStopVitestListLeavesDirectTestOutstanding(t *testing.T) {
	for _, runner := range []string{"npx vitest", "node node_modules/vitest/vitest.mjs"} {
		f := stopTestFixture(t, true)
		f.journal(editRow(stopSourceFile), commandRow(runner+" list "+stopTestFile, 0))
		r := stopWithChangedFile(f, stopSourceFile)
		if r.Decision != contract.Deny || !strings.Contains(r.Reason, stopTestFile) {
			t.Errorf("%s list settled a direct test: %+v", runner, r)
		}
	}
}

func TestStopVitestListSatisfiesExplicitListCommand(t *testing.T) {
	const check = "npx vitest list src/router"
	f := newFixture(t)
	bundleObligation(f, "mx_factbundle", "**", check)
	f.start("startup")
	f.journal(editRow("src/router/list.test.ts"), commandRow(check, 0))
	if r := stopNow(f); r.Decision == contract.Deny {
		t.Errorf("CI asked only for a listing: %+v", r)
	}
}

func TestStopVitestListLeavesCIOutstanding(t *testing.T) {
	const file = "src/router/list.test.ts"
	for _, check := range []string{"bun run test", "npx vitest", "vitest run " + file} {
		f := newFixture(t)
		bundleObligation(f, "mx_factbundle", "**", check)
		f.start("startup")
		f.journal(editRow(file), commandRow("npx vitest list src/router", 0))
		r := stopNow(f)
		if r.Decision != contract.Deny || !strings.Contains(r.Reason, check) {
			t.Errorf("listing the folder settled %q: %+v", check, r)
		}
	}
}
