package check

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
)

func reviewClaim(claim, glob string) *Entry {
	return &Entry{OneLine: claim, Kind: "rule", Status: "active", Source: entries.Source{Type: "review", Producer: "learn-deeper"},
		Checks: []Check{{Kind: "scope", Role: Complete, Target: map[string]any{"glob": glob}}}}
}

// memberIndex records one property per file, from its first decorator on,
// the way the file index does.
func memberIndex(t *testing.T, files map[string]string, name string) *fakeIndex {
	t.Helper()
	ix := &fakeIndex{outlines: map[string][]index.Symbol{}}
	for file, body := range files {
		lines := strings.Split(body, "\n")
		for i, line := range lines {
			if row := strings.TrimSpace(line); !strings.HasPrefix(row, name+":") && !strings.HasPrefix(row, name+"?:") {
				continue
			}
			start := i
			for start > 0 && strings.HasPrefix(strings.TrimSpace(lines[start-1]), "@") {
				start--
			}
			ix.outlines[file] = []index.Symbol{{Name: name, Kind: "property", Start: start + 1, End: i + 1}}
			break
		}
		if len(ix.outlines[file]) == 0 {
			t.Fatalf("no %s property in %s", name, file)
		}
	}
	return ix
}

func TestPropertyExceptionNeedsDeliberateCurrentCode(t *testing.T) {
	const claim = "When a command carries a database `ClientSession` property, mark that property with `@Exclude()`."
	const file = "src/create.command.ts"
	const note = "/**\n * Intentionally undecorated. Passing it through the mapper\n * constructs a second session.\n */\n"
	const member = "session?: ClientSession | null;"
	for _, tt := range []struct {
		name, claim, file, body string
		want                    bool
	}{
		{"documented exception", claim, file, note + member, true},
		{"CRLF", claim, file, strings.ReplaceAll(note+member, "\n", "\r\n"), true},
		{"above another decorator", claim, file, note + "@IsOptional()\n" + member, true},
		{"line comments", claim, file, "// Deliberately left undecorated because the mapper\n// clones its input.\n" + member, true},
		{"names the decorator", claim, file, "// Do not add `@Exclude()` here: the mapper never sees it.\n" + member, true},
		{"must carry", "`ClientSession` fields must always have the `@Exclude()` decorator.", file, note + member, true},

		{"plain violation", claim, file, member, false},
		{"unrelated comment", claim, file, "/** The open transaction. */\n" + member, false},
		{"detached comment", claim, file, note + "\n" + member, false},
		{"comment on another member", claim, file, note + "signal?: AbortSignal;\n" + member, false},
		{"follows the rule", claim, file, note + "@IsOptional()\n@Exclude()\n" + member, false},
		{"past exception", claim, file, "// No longer intentionally undecorated.\n" + member, false},
		{"another decorator", claim, file, "// Intentionally not decorated with @IsString.\n" + member, false},
		{"opposite instruction", claim, file, "// Do not remove `@Exclude()`.\n" + member, false},
		{"another type", claim, file, note + "session?: AbortSignal;", false},
		{"type argument", claim, file, note + "session?: Map<string, ClientSession>;", false},
		{"indexed type", claim, file, note + "session?: ClientSession['id'];", false},
		{"outside the scope", claim, "src/create.dto.ts", note + member, false},
		{"outside the subject", strings.Replace(claim, "a command", "a response", 1), file, note + member, false},
		{"unknown condition", "When returning data, mark `ClientSession` properties with `@Exclude()`.", file, note + member, false},
		{"narrower claim", "Mark `ClientSession` properties with `@Exclude()` in responses.", file, note + member, false},
		{"already has exceptions", "Mark `ClientSession` properties with `@Exclude()` unless the mapper skips them.", file, note + member, false},
		{"prohibition", "Do not mark `ClientSession` properties with `@Exclude()`.", file, note + member, false},
		{"no property rule", "Pass `ClientSession` to each repository call.", file, note + member, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			body := "export class Create {\n" + tt.body + "\n}\n"
			write(t, root, tt.file, body)
			ev := indexed(t, root, memberIndex(t, map[string]string{tt.file: body}, "session"))
			got := ev.exceptionConflict(reviewClaim(tt.claim, "**/*.command.ts"))
			if (got.reason != "") != tt.want {
				t.Fatalf("%+v", got)
			}
			if tt.want && (got.file != file || got.hash != hashBytes([]byte(body))) {
				t.Fatalf("evidence is not the file just read: %+v", got)
			}
		})
	}
}

func TestPropertyExceptionFollowsTheCurrentFile(t *testing.T) {
	const claim = "Mark `ClientSession` properties with `@Exclude()`."
	const file = "src/create.command.ts"
	root := t.TempDir()
	check := func(body string) counterEvidence {
		write(t, root, file, body)
		return indexed(t, root, memberIndex(t, map[string]string{file: body}, "session")).exceptionConflict(reviewClaim(claim, "src/**"))
	}
	const exception = "class Create {\n// Intentionally undecorated.\nsession: ClientSession;\n}"
	if check(exception).reason == "" {
		t.Fatal("exception missed")
	}
	if got := check("class Create {\n@Exclude()\nsession: ClientSession;\n}"); got.reason != "" {
		t.Fatalf("the exception is gone: %+v", got)
	}
	if check(exception).reason == "" {
		t.Fatal("restored exception missed")
	}

	// The index is only a pointer. Without it, or with a stale one, the rule stands.
	if got := evaluator(t, root).exceptionConflict(reviewClaim(claim, "src/**")); got.reason != "" {
		t.Fatalf("no index: %+v", got)
	}
	ix := memberIndex(t, map[string]string{file: exception}, "session")
	write(t, root, file, "class Create {}\n")
	if got := indexed(t, root, ix).exceptionConflict(reviewClaim(claim, "src/**")); got.reason != "" {
		t.Fatalf("stale index: %+v", got)
	}
}

func TestPropertyExceptionReadsABoundedNumberOfFiles(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{}
	for i := range exceptionFiles + 8 {
		file := fmt.Sprintf("src/%03d.ts", i)
		files[file] = "class Item {\n@Exclude()\nsession: ClientSession;\n}"
		write(t, root, file, files[file])
	}
	ix := memberIndex(t, files, "session")
	ev := indexed(t, root, ix)
	if got := ev.exceptionConflict(reviewClaim("Mark `ClientSession` properties with `@Exclude()`.", "src/**")); got.reason != "" {
		t.Fatalf("%+v", got)
	}
	if len(ev.files.cache) != exceptionFiles {
		t.Fatalf("read %d files", len(ev.files.cache))
	}
	ev = indexed(t, root, ix)
	ev.exceptionConflict(reviewClaim("Keep `ClientSession` handling in one place.", "src/**"))
	if len(ev.files.cache) != 0 {
		t.Fatal("an unrelated rule opened files")
	}
}

const onceRule = "In `job.handler.ts`, perform the tenant-plan lookup once when creating a missing session, not on calls for an existing session."
const onceCaller = `import { TenantPlanService } from './tenant-plan.service';

export class JobHandler {
  constructor(private readonly plans: TenantPlanService) {}

  async handle(existingSession: Session | null): Promise<Plan | null> {
    const plan = await this.plans.resolve({ existingSession, kind: 'job' });
    return plan;
  }
}
`
const onceCallee = `export class TenantPlanService {
  async resolve(params: { existingSession: Session | null }): Promise<Plan | null> {
    const { existingSession } = params;
    // Fixed plans bind at open; metered plans re-check later calls.
    if (existingSession && !METERED.has(params.kind)) {
      return null;
    }
    return this.repository.findPlan(params);
  }
}
`

func TestRepeatedLookupNeedsADelegateWithADocumentedException(t *testing.T) {
	const caller, callee = "src/job.handler.ts", "src/tenant-plan.service.ts"
	const call = "const plan = await this.plans.resolve({ existingSession, kind: 'job' });"
	const guard = "if (existingSession && !METERED.has(params.kind)) {"
	const comment = "// Fixed plans bind at open; metered plans re-check later calls."
	for _, tt := range []struct {
		name, file, old, new string
		want                 bool
	}{
		{"documented exception", caller, "", "", true},
		{"null comparison", callee, guard, "if (existingSession !== null && !METERED.has(params.kind)) {", true},
		{"other order", callee, guard, "if (!METERED.has(params.kind) && existingSession) {", true},
		{"block comment", callee, comment, "/* Metered plans are\n * rechecked for every call. */", true},
		{"constructed delegate", caller, "constructor(private readonly plans: TenantPlanService) {}", "plans = new TenantPlanService();", true},

		{"callee skips existing", callee, guard, "if (existingSession) {", false},
		{"either condition skips", callee, guard, "if (existingSession || !METERED.has(params.kind)) {", false},
		{"mixed condition", callee, guard, "if (existingSession && ready || stopped) {", false},
		{"another condition", callee, guard, "if (params.force && !METERED.has(params.kind)) {", false},
		{"earlier exit", callee, comment, "if (existingSession) return null;\n" + comment, false},
		{"undocumented", callee, comment, "", false},
		{"unrelated comment", callee, comment, "// Plans are cached by tenant.", false},
		{"negated comment", callee, comment, "// Do not re-check later calls.", false},
		{"past behavior", callee, comment, "// Previously rechecked for later calls.", false},
		{"another method", callee, "async resolve(", "async resolveOther(", false},
		{"ambiguous method", callee, "export class TenantPlanService {", "class Old {\n  resolve() { return null; }\n}\nexport class TenantPlanService {", false},

		{"caller branches", caller, call, "let plan = null;\n if (!existingSession) {\n" + call + "\n}", false},
		{"caller else", caller, call, "let plan = null;\n if (existingSession) { log(); } else {\n" + call + "\n}", false},
		{"caller exits", caller, call, "if (existingSession) return null;\n" + call, false},
		{"caller ternary", caller, call, "const plan = existingSession ? null : await this.plans.resolve({ existingSession });", false},
		{"caller passes nothing", caller, call, "const plan = await this.plans.resolve({ kind: 'job' });", false},
		{"call in a comment", caller, call, "const plan = null; // " + call, false},
		{"another receiver", caller, call, strings.Replace(call, "this.plans", "this.cache", 1), false},
		{"package import", caller, "'./tenant-plan.service'", "'tenant-plan.service'", false},
		{"unrelated module", caller, "'./tenant-plan.service'", "'./tenant-seat.service'", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			files := map[string]string{caller: onceCaller, callee: onceCallee, "src/tenant-seat.service.ts": onceCallee}
			if !strings.Contains(files[tt.file], tt.old) {
				t.Fatalf("fixture lacks %q", tt.old)
			}
			files[tt.file] = strings.Replace(files[tt.file], tt.old, tt.new, 1)
			for file, body := range files {
				write(t, root, file, body)
			}
			got := evaluator(t, root).exceptionConflict(reviewClaim(onceRule, caller))
			if (got.reason != "") != tt.want {
				t.Fatalf("%+v", got)
			}
			if tt.want && (got.file != callee || got.hash != hashBytes([]byte(files[callee]))) {
				t.Fatalf("evidence is not the delegate just read: %+v", got)
			}
		})
	}
}

func TestRepeatedLookupClaimAndScopeLimits(t *testing.T) {
	root := t.TempDir()
	write(t, root, "src/job.handler.ts", onceCaller)
	write(t, root, "src/tenant-plan.service.ts", onceCallee)
	for _, tt := range []struct{ claim, glob string }{
		{"Perform the tenant-plan lookup once when creating a session.", "src/job.handler.ts"},
		{"Perform the tenant-seat lookup once for a missing session, not on calls for an existing session.", "src/job.handler.ts"},
		{"Perform the tenant-plan lookup once for a missing session, not on calls for an existing account.", "src/job.handler.ts"},
		{strings.TrimSuffix(onceRule, ".") + ", except on metered plans.", "src/job.handler.ts"},
		{onceRule, "src/**"},
		{onceRule, "src/missing.handler.ts"},
	} {
		if got := evaluator(t, root).exceptionConflict(reviewClaim(tt.claim, tt.glob)); got.reason != "" {
			t.Errorf("%s in %s: %+v", tt.claim, tt.glob, got)
		}
	}
	two := reviewClaim(onceRule, "src/job.handler.ts")
	two.Checks = append(two.Checks, two.Checks[0])
	if got := evaluator(t, root).exceptionConflict(two); got.reason != "" {
		t.Errorf("two scopes: %+v", got)
	}
}

func TestRepeatedLookupFollowsTheDelegateAndStaysInside(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "repo")
	const callee = "src/tenant-plan.service.ts"
	write(t, root, "src/job.handler.ts", onceCaller)
	e := reviewClaim(onceRule, "src/job.handler.ts")
	for _, tt := range []struct {
		body string
		want bool
	}{
		{onceCallee, true},
		{strings.Replace(onceCallee, " && !METERED.has(params.kind)", "", 1), false},
		{onceCallee, true},
	} {
		write(t, root, callee, tt.body)
		if got := evaluator(t, root).exceptionConflict(e); (got.reason != "") != tt.want {
			t.Fatalf("want %v: %+v", tt.want, got)
		}
	}

	write(t, parent, "tenant-plan.service.ts", onceCallee)
	write(t, root, "src/job.handler.ts", strings.Replace(onceCaller, "'./tenant", "'../../tenant", 1))
	if got := evaluator(t, root).exceptionConflict(e); got.reason != "" {
		t.Fatalf("read outside the checkout: %+v", got)
	}

	if !exceptionTouched(e, map[string]bool{callee: true}) {
		t.Fatal("delegate edit skipped")
	}
	for _, file := range []string{"src/tenant.service.ts", "docs/tenant-plan.md"} {
		if exceptionTouched(e, map[string]bool{file: true}) {
			t.Fatalf("%s is unrelated", file)
		}
	}
	if exceptionTouched(reviewClaim("Keep the tenant plan in one service.", "src/**"), map[string]bool{callee: true}) {
		t.Fatal("an unrelated rule was touched")
	}
}
