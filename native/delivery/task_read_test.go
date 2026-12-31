package delivery

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func (f *fixture) task(text string) {
	f.t.Helper()
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: text}
	f.send(ev)
}

func TestTaskReadUsesTheCurrentQuestion(t *testing.T) {
	const title = "When parsing invoice totals, preserve the currency code."
	const other = "When emailing a receipt, include the delivery address."
	const source = "func invoiceTotals() {}\nfunc emailReceipt() {}"
	for _, agent := range []string{"codex", "claude-code"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			for id, text := range map[string]string{"mx_invoice1": title, "mx_receipt1": other} {
				f.heldLearned(spec{id: id, kind: "rule", level: "personal", scope: "billing/ledger.go", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: text})
			}
			f.start("startup")
			file := f.file("billing/ledger.go", source)
			visit := func() string {
				tool := read(file, source)
				if agent == "codex" {
					tool = shell("cat billing/ledger.go", source, true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			f.task("Improve invoice totals for credit transactions.")
			got := visit()
			mustHave(t, got, title)
			if strings.Contains(got, other) {
				t.Fatal("unrelated reminder", got)
			}
			f.task("Email a receipt to the original buyer.")
			mustHave(t, visit(), other)
			mustBeEmpty(t, visit())
		})
	}
}

func TestTaskReadSubjectAndAction(t *testing.T) {
	for _, tc := range []struct {
		ask, rule string
		want      byte
	}{
		{"Add an explicit return type to EncodePacket.", "When writing transport functions in \x60src/net.ts\x60, prefer omitting explicit return types.", usualRead},
		{"Which worker field should be used after deletion?", "When removing worker entries, use the worker identifier.", usualRead},
		{"Adjust WorkerPool to flush the queue.", "When removing worker entries, use the worker identifier.", laterRead},
		{"Change the pool size for worker clients.", "When creating worker credentials, rotate the signing key.", laterRead},
		{"Build a UI for editing tags.", "When parsing customer addresses in the UI, preserve spacing.", laterRead},
		{"Rename the token in the admin panel.", "When refreshing the token, keep it scoped to its issuer.", usualRead},
		{"Set the expiration time on the signed payload.", "When creating a signed payload, include the origin.", namedRead},
		{"Investigate a timer failure.", "When writing TypeScript, keep imports sorted.", usualRead},
		{"Continue.", "When Creating signed payloads, include the origin.", usualRead},
		{"Update cache refresh for retry responses.", "When releasing the connection, use a fresh handle.", laterRead},
		{"Update \x60readOptions\x60 to accept a filename.", "When calling \x60openFile\x60, pass \x60readOptions\x60 as the second argument.", usualRead},
	} {
		entry := &entries.Entry{Kind: "rule", Status: "active", OneLine: tc.rule, Scope: []string{"src/worker/**"},
			Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 2 PRs"}}
		focus := focusNotes(tc.ask, []entries.Item{{Entry: entry, Level: "personal"}})
		got := usualRead
		if len(focus) > 0 {
			got = focus[0]
		}
		if got != tc.want {
			t.Errorf("%s / %s: got %d, want %d", tc.ask, tc.rule, got, tc.want)
		}
	}
}

func TestTaskReadLinkedFilesNeedVerifiedTargetAndSubject(t *testing.T) {
	const rule = "When parsing invoice totals, retain the currency code."
	const target = "billing/ledger.ts"
	const question = "Change invoice totals in billing/ledger.ts for business customers."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			f.heldLearned(spec{id: "mx_linked1", kind: "rule", level: "personal", scope: target, source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: rule})
			f.file(target, "export const calculate = () => 1")
			f.start("startup")
			visit := func(rel, body string) string {
				file := f.file(rel, body)
				tool := read(file, body)
				if agent == "codex" {
					tool = shell("cat "+rel, body, true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			const importer = "export {calculate} from './ledger'"
			f.task(question)
			mustBeEmpty(t, visit("billing/index.ts", importer))
			plantIndex(t, f, map[string][]plantedSymbol{target: nil, "billing/index.ts": nil})
			f.task("Reorder the imports in billing/ledger.ts.")
			mustBeEmpty(t, visit("billing/index.ts", importer))
			f.task(question)
			mustBeEmpty(t, visit("billing/index.ts", "export {calculate} from 'ledger'"))
			mustBeEmpty(t, visit("billing/index.ts", "export {calculate} from '../other/ledger'"))
			mustBeEmpty(t, visit("billing/guide.md", importer))
			mustBeEmpty(t, visit("other/ledger.test.ts", "test('amount', check)"))
			mustHave(t, visit("billing/index.ts", importer), rule)
			mustBeEmpty(t, visit("billing/ledger.test.ts", "test('amount', check)"))
		})
	}
}

func TestTaskReadDefersProcessAdvice(t *testing.T) {
	const title = "When adjusting invoice totals, target bug-fix PRs to stable."
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_proc12", kind: "rule", level: "personal", scope: "billing/ledger.go", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: title})
	f.start("startup")
	file := f.file("billing/ledger.go", "package billing")
	f.task("Adjust invoice totals for late fees.")
	mustBeEmpty(t, f.send(f.event(contract.PostToolBatch, read(file, "package billing"))))
}

func TestTaskReadTestPairs(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want bool
	}{
		{"app/foo.ts", "app/foo.test.ts", true},
		{"lib/ledger.spec.ts", "lib/ledger.ts", true},
		{"lib/ledger.go", "lib/ledger_test.go", true},
		{"lib/ledger.go", "app/ledger_test.go", false},
		{"lib/ledger.ts", "lib/ledger.test.js", false},
		{"lib/ledger.ts", "lib/ledger-v2.ts", false},
	} {
		if testPair(tc.a, tc.b) != tc.want || testPair(tc.b, tc.a) != tc.want {
			t.Error(tc)
		}
	}
}

func TestTaskReadRequestDoesNotBecomeAStoredPrompt(t *testing.T) {
	f := newFixture(t)
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Text: "Improve invoice totals for private-term-a3294.", Typed: true}
	e := &entries.Entry{Kind: "rule", Status: "active", OneLine: "When parsing invoice totals, use decimal math.",
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. 2 PRs"}}
	snap := &entries.Snapshot{Items: []entries.Item{{Entry: e, Level: "personal", Hash: "bound-revision"}}}
	env := f.env()
	rememberFocus(ev, env, snap)
	if got := loadFocus(ev, env, snap); len(got) != 1 || got[0] != namedRead {
		t.Fatal(got)
	}
	file := focusFile(ev, env)
	b, err := os.ReadFile(file)
	if err != nil || len(b) != 41 || strings.Contains(string(b), "private-term") || strings.Contains(string(b), "invoice") {
		t.Fatal(err, len(b))
	}
	for _, field := range []string{"session", "agent", "child", "checkout", "project", "clock", "expiry", "revision", "tamper"} {
		other, clock, s := ev, env, *snap
		s.Items = append([]entries.Item{}, snap.Items...)
		switch field {
		case "session":
			other.SessionID += "other"
		case "agent":
			other.Agent += "other"
		case "child":
			other.AgentID = "child"
		case "checkout":
			other.Checkout += "other"
		case "project":
			other.ProjectID += "other"
		case "clock":
			clock.Now = clock.Now.Add(-time.Minute)
		case "expiry":
			clock.Now = clock.Now.Add(focusAge + time.Second)
		case "revision":
			s.Items[0].Hash = "changed"
		case "tamper":
			b[8] = guideRead
			if err := os.WriteFile(file, b, 0600); err != nil {
				t.Fatal(err)
			}
		}
		if got := loadFocus(other, clock, &s); len(got) != 0 {
			t.Fatal(field, got)
		}
	}
	for _, next := range []string{"continue", "<system-reminder>invoice totals</system-reminder>", strings.Repeat("invoice totals ", 300)} {
		rememberFocus(ev, env, snap)
		changed := ev
		changed.Prompt = &contract.PromptIn{Typed: true, Text: next}
		rememberFocus(changed, env, snap)
		if _, err := os.Lstat(file); !os.IsNotExist(err) {
			t.Fatal("stale focus", err)
		}
	}
}

func TestTaskReadGuideQuestionAndPlacement(t *testing.T) {
	const driver = "To add a driver, copy \x60drivers/base\x60 into a new subdirectory."
	const guide = "Submit a proposal before starting implementation."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			f.file("drivers/base/driver.go", "package base")
			f.heldLearned(spec{id: "mx_helper1", kind: "rule", level: "personal", scope: "drivers/**", source: "docs", ref: "guide.md", evidence: "docs", producer: "learn-deeper", label: "Learned, trial. Documentation", oneLine: driver})
			f.heldLearned(spec{id: "mx_guide1", kind: "rule", level: "personal", scope: "**", source: "docs", ref: "CONTRIBUTING.md", when: []string{"hand-in:~hand-in"}, evidence: "docs", producer: "learn-deeper", label: "Learned, trial. Documentation", oneLine: guide})
			f.start("startup")
			visit := func(rel string) string {
				file := f.file(rel, "package admin")
				tool := read(file, "package admin")
				if agent == "codex" {
					tool = shell("cat "+rel, "package admin", true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			f.task("Fix a driver that fails to connect.")
			mustBeEmpty(t, visit("registry/driver.go"))
			f.task("Add a new printer driver.")
			mustBeEmpty(t, visit("registry/printer.go"))
			mustBeEmpty(t, visit("docs/driver.md"))
			mustHave(t, visit("registry/driver.go"), driver)
			mustBeEmpty(t, visit("drivers/base/driver.go"))
			f.task("Correct the typos in the guide.")
			mustBeEmpty(t, visit("CONTRIBUTING.md"))
			f.task("How do I submit a proposal?")
			mustBeEmpty(t, visit("docs/CONTRIBUTING.md"))
			mustHave(t, visit("CONTRIBUTING.md"), guide)
			mustBeEmpty(t, visit("CONTRIBUTING.md"))
		})
	}
}

func TestTaskReadRequiresEvidenceAndPreservesEdits(t *testing.T) {
	const claim = "When parsing invoice totals, retain the currency."
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_task1a", kind: "rule", level: "personal", scope: "billing/**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. 2 PRs", oneLine: claim})
	f.start("startup")
	file := f.file("billing/ledger.go", "package ledger")
	f.task("Change the invoice totals for refunds.")
	for _, variant := range []string{"empty", "failed", "background", "interrupted", "outside", "unconfirmed"} {
		tool := read(file, "package ledger")
		switch variant {
		case "empty":
			tool.Output.Text = " "
		case "failed":
			tool.Output.OK = false
		case "background":
			tool.Output.Background = true
		case "interrupted":
			tool.Output.Interrupted = true
		case "outside":
			tool = read(f.file("other/ledger.go", "package ledger"), "package ledger")
		case "unconfirmed":
			tool = shell("cat billing/ledger.go", "package ledger", false)
		}
		mustBeEmpty(t, f.send(f.event(postKind(f.agent), tool)))
	}
	mustHave(t, f.send(f.event(postKind(f.agent), read(file, "package ledger"))), claim)
	f.session = "second"
	f.task("Improve email receipts for late deliveries.")
	mustBeEmpty(t, f.send(f.event(postKind(f.agent), read(file, "invoiceTotals"))))
	mustHave(t, f.send(f.event(postKind(f.agent), edit(file, "package accounts"))), claim)
	f.session = "third"
	f.task("Improve email receipts for late deliveries.")
	f.start("clear")
	mustHave(t, f.send(f.event(postKind(f.agent), read(file, "invoiceTotals"))), claim)
	f.session = "stale"
	f.task("Change invoice totals and refunds.")
	f.file("policy.json", "{\"active\":false}")
	mustBeEmpty(t, f.send(f.event(postKind(f.agent), read(file, "package ledger"))))
}

func TestTaskReadOnlyForAdvisoryReview(t *testing.T) {
	trial := entries.Entry{Kind: "rule", Status: "active", OneLine: "When filtering customer invoices, use the ledger.",
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. 2 PRs"}}
	for _, variant := range []string{"team", "confirmed", "proposed", "trigger", "practice", "human", "docs"} {
		e := trial
		item := entries.Item{Entry: &e, Level: "personal"}
		switch variant {
		case "team":
			item.Level = "team"
		case "confirmed":
			e.Source.Label = "Learned from 2 PRs"
		case "proposed":
			e.Status = "proposed"
		case "trigger":
			e.When = append(e.When, entries.Trigger{Type: "anti", Match: "literal", Pattern: "run()"})
		case "practice":
			item.HasPractice = true
		case "human":
			e.Source.Producer = "manual"
		case "docs":
			e.Source.Type = "docs"
		}
		if f := focusNotes("Change the tax rates for shipments.", []entries.Item{item}); len(f) > 0 {
			t.Fatal(variant, f)
		}
	}
}

func TestTaskReadCreationIntent(t *testing.T) {
	for _, text := range []string{"Add a new decoder for events.", "Implement a decoder.", "Create fast decoders", "Add support for a new text decoder."} {
		if !addingDestination(text, "decoder") {
			t.Error("missed", text)
		}
	}
	for _, text := range []string{"Do not add a new decoder.", "Change the decoder.", "Add metrics to our decoder.", "A new decoder is slow.", "Implement logging in the decoder."} {
		if addingDestination(text, "decoder") {
			t.Error("unrelated", text)
		}
	}
}

func TestTaskReadConditionalEvidence(t *testing.T) {
	const totals = "When parsing invoice totals, retain the currency code."
	const export = "When exporting customer records, include a signed manifest."
	const supplier = "When importing shipment dates from vendor records, use UTC."
	const dashboard = "When saving repair history for vehicle dashboards, retain the original time."
	const account = "When syncing AcmeCloud account balances, use a transaction."
	for _, tc := range []struct {
		name, claim, scope, request string
		want                        byte
	}{
		{"single broad term", totals, "billing/**", "Change the invoice PDF header layout.", laterRead},
		{"brief request", totals, "billing/**", "Review the invoice.", usualRead},
		{"asked about action", totals, "billing/**", "Which currency code goes on the invoice?", usualRead},
		{"disconnected words", supplier, "shipping/**", "Show the vendor dashboard for each shipment.", laterRead},
		{"connected terms", supplier, "shipping/**", "Normalize shipment dates in the importer.", namedRead},
		{"location alone", dashboard, "ui/**", "Align icons in the vehicle dashboard.", laterRead},
		{"operation present", dashboard, "ui/**", "Update repair history on the vehicle dashboard.", namedRead},
		{"compound alone", account, "billing/**", "Change the AcmeCloud subscription settings.", laterRead},
		{"compound names scope", account, "billing/acme-cloud/**", "Change the AcmeCloud subscription settings.", namedRead},
		{"explicit api", "When syncing \x60AcmeCloud\x60 account balances, use a transaction.", "billing/**", "Check AcmeCloud timeout behavior.", namedRead},
		{"excluded operation", export, "billing/**", "Update the customer account label without changing exports.", laterRead},
		{"independent request", export, "billing/**", "Export customer records without changing existing exports.", namedRead},
		{"another sentence", export, "billing/**", "Update the customer label without changing exports. How do we export customer records?", namedRead},
		{"explicit recommendation", export, "billing/**", "Check the signed manifest on a customer account without changing exports.", namedRead},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{tc.scope}, OneLine: tc.claim,
				Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			got := focusNotes(tc.request, []entries.Item{{Entry: entry, Level: "personal"}})
			action := usualRead
			if len(got) != 0 {
				action = got[0]
			}
			if action != tc.want {
				t.Fatalf("action %d, want %d", action, tc.want)
			}
		})
	}
}

func TestTaskReadFileReferenceDoesNotOverrideAnExcludedChange(t *testing.T) {
	const claim = "When exporting customer records, include a signed manifest."
	const rel = "billing/customer.go"
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			f := newFixture(t)
			f.agent = host
			f.heldLearned(spec{id: "mx_customer1", kind: "rule", level: "personal", scope: rel, source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
			f.start("startup")
			content := "func exportCustomerRecords() {}"
			file := f.file(rel, content)
			visit := func() string {
				t.Helper()
				tool := read(file, content)
				if host == "codex" {
					tool = shell("cat "+rel, content, true)
				}
				return f.send(f.event(postKind(host), tool))
			}
			f.task("Fix the customer label in billing/customer.go without changing exports.")
			mustBeEmpty(t, visit())
			f.task("Export customer records in billing/customer.go.")
			mustHave(t, visit(), claim)
			mustBeEmpty(t, visit())
		})
	}
}

func TestTaskReadRecommendationCanCorroborateTheCondition(t *testing.T) {
	const claim = "When optimizing the package formatter for throughput, check the output, including whether a field is omitted or sent with an empty value."
	for _, tc := range []struct {
		name, request string
		want          byte
	}{
		{"separate words in action", "In package serialization, optimize allocations for fields that have empty strings.", namedRead},
		{"one condition term", "Optimize allocations for fields that have empty strings.", usualRead},
		{"other work", "In package serialization, optimize allocations for our monthly report.", laterRead},
		{"same word twice", "Optimize allocations for fields and field separators.", laterRead},
		{"one compound", "Optimize allocations for EmptyField metadata and size estimates.", laterRead},
		{"excluded", "Optimize allocations for the dispatcher without changing empty fields.", laterRead},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{Kind: "rule", Status: "active", OneLine: claim, Scope: []string{"src/encoding/**"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			f := focusNotes(tc.request, []entries.Item{{Level: "personal", Entry: e}})
			got := usualRead
			if len(f) > 0 {
				got = f[0]
			}
			if got != tc.want {
				t.Fatalf("action %d, want %d", got, tc.want)
			}
		})
	}
	for _, line := range []string{
		"When exporting records such as the title, field or empty marker, redact private keys.",
		"When exporting records, redact private keys. Some fields may be empty.",
	} {
		if actionSupport(line, nil, subjectTerms("empty fields"), nil) {
			t.Errorf("counted examples or rationale in %q", line)
		}
	}
}

func TestFocusedReviewQuestion(t *testing.T) {
	const total = "When calculating invoice totals, preserve the currency code."
	const keys = "When rotating invoice keys for the registry, write an audit record."
	for _, tc := range []struct {
		name, claim, prompt string
		want                byte
	}{
		{"different aspect", total, "The invoice totals panel is ready. Which icon should represent payment disputes?", laterRead},
		{"decision about another aspect", total, "The invoice totals panel is ready. Decide which icon best represents payment disputes.", laterRead},
		{"condition", total, "The panel shows invoice totals. How should we recompute totals for refunds?", namedRead},
		{"action", total, "The panel shows invoice totals. Which currency code belongs on refunds?", namedRead},
		{"brief follow-up", total, "The panel shows invoice totals. What else matters?", namedRead},
		{"same work", total, "The panel shows invoice totals after refunds. What happens to refunds when a payment is cancelled?", namedRead},
		{"one sentence", total, "Which value belongs in invoice totals after a partial refund?", namedRead},
		{"short noun", keys, "The staging dashboard needs a help section. Which invoice key identifies an account?", usualRead},
		{"unrelated key", keys, "The staging dashboard lists invoices. Which shipment key identifies an account?", laterRead},
		{"no plural evidence", keys, "The staging dashboard needs a help section. Which invoice type identifies an account?", laterRead},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := &entries.Entry{Kind: "rule", Status: "active", OneLine: tc.claim, Scope: []string{"billing/**"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			f := focusNotes(tc.prompt, []entries.Item{{Entry: entry, Level: "personal"}})
			got := usualRead
			if len(f) > 0 {
				got = f[0]
			}
			if got != tc.want {
				t.Fatalf("got %d, want %d", got, tc.want)
			}
		})
	}
}

func TestFocusedQuestionDefersOnlyUnrelatedRead(t *testing.T) {
	const claim = "When calculating invoice totals, preserve the currency code."
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			f := newFixture(t)
			f.agent = host
			const rel = "billing/summary.go"
			f.heldLearned(spec{id: "mx_summary1", kind: "rule", level: "personal", scope: rel, source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
			f.start("startup")
			content := "func invoiceTotals() {}"
			file := f.file(rel, content)
			visit := func() string {
				t.Helper()
				tool := read(file, content)
				if host == "codex" {
					tool = shell("cat "+rel, content, true)
				}
				return f.send(f.event(postKind(host), tool))
			}
			f.task("The invoice totals panel is ready. Which icon should represent payment disputes?")
			mustBeEmpty(t, visit())
			f.task("The invoice totals panel is ready. Which currency code belongs on refunds?")
			mustHave(t, visit(), claim)
			mustBeEmpty(t, visit())
		})
	}
}

func TestDecisionQuestionDefersOnlyPersonalFileTrials(t *testing.T) {
	const ask = "Refactor the customer billing address lookup."
	const label = "Learned, trial. Recent decision. PR #42"
	for _, tc := range []struct {
		name, line, question string
		deferRead            bool
	}{
		{"different subject", "When parsing invoice totals, preserve currency codes.", ask, true},
		{"specific API", "Keep formatInvoiceTotals output stable.", ask, true},
		{"API requested", "Keep formatInvoiceTotals output stable.", "Change formatInvoiceTotals for custom lines.", false},
		{"related subject", "When parsing invoice totals, preserve currency codes.", "Adjust invoice totals for custom discounts.", false},
		{"recommendation", "When parsing invoice totals, preserve currency codes.", "How are currency codes displayed on receipts?", false},
		{"brief", "When parsing invoice totals, preserve currency codes.", "Fix customer lookup.", false},
		{"no request", "When parsing invoice totals, preserve currency codes.", "", false},
		{"general policy", "Trace changes before modifying behavior.", ask, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := entries.Entry{Kind: "decision", Status: "active", OneLine: tc.line, Scope: []string{"billing/invoice.go"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: label}}
			it := entries.Item{Entry: &entry, Level: "personal"}
			got := focusNotes(tc.question, []entries.Item{it})
			if (len(got) > 0) != tc.deferRead || len(got) > 0 && got[0] != laterRead {
				t.Fatalf("unexpected decision: %v", got)
			}
			for _, change := range []func(*entries.Item){
				func(x *entries.Item) { x.Level = "team" },
				func(x *entries.Item) { x.Entry.Source.Label = "Recent decision. PR #42" },
				func(x *entries.Item) { x.Entry.Source.Type = "docs" },
				func(x *entries.Item) { x.Entry.Scope = []string{"**"} },
				func(x *entries.Item) { x.Entry.Scope = []string{"billing/invoice.go", "billing/**"} },
				func(x *entries.Item) { x.HasPractice = true },
				func(x *entries.Item) { x.Entry.When = []entries.Trigger{{Type: "anti"}} },
			} {
				clone, e := it, entry
				clone.Entry = &e
				change(&clone)
				if got := focusNotes(tc.question, []entries.Item{clone}); len(got) != 0 {
					t.Fatalf("unexpected decision on protected entry: %v", got)
				}
			}
		})
	}
}
