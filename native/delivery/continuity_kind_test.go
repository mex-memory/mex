package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/capture"
)

func TestContinuityPartsNamesOnlyTheSameKind(t *testing.T) {
	unit := continuityParts("", "npm run unit", 1)
	testCmd := continuityParts("", "npm test", 1)
	run := continuityParts("", "npm run test", 0)
	if len(unit) != 1 || !unit[0].Worth || len(testCmd) != 1 || !testCmd[0].Worth || len(run) != 1 || !run[0].Worth {
		t.Fatalf("package scripts: unit %v test %v run %v", unit, testCmd, run)
	}
	if testCmd[0].Key != run[0].Key {
		t.Fatalf("npm test and npm run test are different kinds: %q %q", testCmd[0].Key, run[0].Key)
	}
	if unit[0].Key == testCmd[0].Key {
		t.Fatalf("npm run unit paired with npm test: %q", unit[0].Key)
	}
	narrow := continuityParts("", "npm test src/a.test.ts", 0)
	if len(narrow) != 1 || !narrow[0].Worth || narrow[0].Key == testCmd[0].Key {
		t.Fatalf("a file-scoped run paired with the suite: %v", narrow)
	}

	status := continuityParts("", "git status --porcelain", 0)
	if len(status) != 1 || status[0].Worth {
		t.Fatalf("git status counted as a test or a script: %v", status)
	}
	if worth(continuityParts("", "cat CONTRIBUTING.md", 1)) || worth(continuityParts("", "ls -a .", 0)) || worth(continuityParts("", "grep -n price src", 1)) {
		t.Fatal("exploration counted as worth repeating")
	}

	if parts := continuityParts("", "git status && cat package.json", 1); len(parts) != 0 {
		t.Fatalf("a failing && chain named a part: %v", parts)
	}
	mixed := "git status --porcelain && cat package.json && ls -a .; cat CONTRIBUTING.md"
	if parts := continuityParts("", mixed, 1); len(parts) != 0 {
		t.Fatalf("a mixed chain named a part: %v", parts)
	}
	if parts := continuityParts("", `d=$(mktemp -d) && npm run check`, 0); len(parts) != 0 {
		t.Fatalf("a substitution named a part: %v", parts)
	}
	both := continuityParts("", "npm test && git status --porcelain", 0)
	if len(both) != 2 || !both[0].Worth || both[0].Key != testCmd[0].Key || both[1].Worth {
		t.Fatalf("an && success did not name both parts: %v", both)
	}
	last := continuityParts("", "npm test; git status --porcelain", 0)
	if len(last) != 1 || last[0].Text != "git status --porcelain" || last[0].Worth {
		t.Fatalf("a ; chain used more than its last part: %v", last)
	}
	redirect := continuityParts("", "npm test 2>&1", 1)
	if len(redirect) != 1 || !redirect[0].Worth || redirect[0].Key != testCmd[0].Key {
		t.Fatalf("a redirect hid npm test: %v", redirect)
	}

	full := continuityParts("", "go test ./...", 1)
	pkg := continuityParts("", "go test ./pkg", 1)
	build := continuityParts("", "go build ./...", 1)
	if len(full) != 1 || !full[0].Worth || len(pkg) != 1 || !pkg[0].Worth || full[0].Key == pkg[0].Key {
		t.Fatalf("go test paths: full %v pkg %v", full, pkg)
	}
	if len(build) != 1 || !build[0].Worth || build[0].Key == full[0].Key {
		t.Fatalf("go build paired with go test: %v", build)
	}
	check := continuityParts("", "make check", 1)
	if len(check) != 1 || !check[0].Worth || worth(continuityParts("", "make lint", 1)) {
		t.Fatalf("make: check %v lint counted", check)
	}
	cargo := continuityParts("", "cargo check", 1)
	if len(cargo) != 1 || !cargo[0].Worth || cargo[0].Key == check[0].Key {
		t.Fatalf("cargo check paired with make check: %v", cargo)
	}
}

func worth(parts []capture.NamedCommand) bool {
	for _, part := range parts {
		if part.Worth {
			return true
		}
	}
	return false
}
