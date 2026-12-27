package check

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

func TestOldEnvTemplate(t *testing.T) {
	const nested = "Copy `docker/.env.example` to `docker/.env`; local runs read 12 variables from it."
	generated := func(ref, line string) Entry {
		return Entry{ID: "mx_fact0123456789", Kind: "recipe", Status: "active", OneLine: line,
			Source: entries.Source{Type: "mined", Ref: ref, Producer: "code-facts"}}
	}
	with := func(change func(*Entry)) Entry {
		e := generated("docker/.env.example", nested)
		change(&e)
		return e
	}
	for _, c := range []struct {
		name  string
		entry Entry
		want  bool
	}{
		{"nested", generated("docker/.env.example", nested), true},
		{"root, one variable", generated(".env.example", "Copy `.env.example` to `.env`; local runs read 1 variable from it."), true},
		{"sample, grouped count", generated("app/.env.sample", "Copy `app/.env.sample` to `app/.env`; local runs read 1,024 variables from it."), true},
		{"shared copy without its producer", with(func(e *Entry) { e.Source.Producer = "" }), true},

		{"current wording", with(func(e *Entry) {
			e.Kind = "fact"
			e.OneLine = "`docker/.env.example` is a template for environment variables PORT; check which env file is loaded before filling in values."
		}), false},
		{"personal note with the same words", with(func(e *Entry) {
			e.ID, e.Source = "mx_note0123456789", entries.Source{Type: "person", Ref: "docker/.env.example"}
		}), false},
		{"another producer", with(func(e *Entry) { e.Source.Producer = "note" }), false},
		{"no producer and no generated id", with(func(e *Entry) { e.ID, e.Source.Producer = "mx_abc0123456789", "" }), false},
		{"corrected destination", generated("docker/.env.example", "Copy `docker/.env.example` to `docker/local/.env`; local runs read 12 variables from it."), false},
		{"added words", generated("docker/.env.example", nested+" Confirmed by the team."), false},
		{"no count", generated("docker/.env.example", "Copy `docker/.env.example` to `docker/.env`; local runs read  variables from it."), false},
		{"words for a count", generated("docker/.env.example", "Copy `docker/.env.example` to `docker/.env`; local runs read some variables from it."), false},
		{"line about another file", generated("web/.env.example", nested), false},
		{"not an env template", generated("docker/app.env.example", "Copy `docker/app.env.example` to `docker/.env`; local runs read 12 variables from it."), false},
		{"empty", Entry{}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := oldEnvTemplate(&c.entry); got != c.want {
				t.Fatalf("oldEnvTemplate(%q) = %v, want %v", c.entry.OneLine, got, c.want)
			}
		})
	}
}

func TestSavedTemplateNeedsExplicitCopyInstructions(t *testing.T) {
	const file = "app/.env.example"
	root := t.TempDir()
	write(t, root, file, "PORT=8080\n")
	e := &Entry{ID: "mx_fact0123456789", Kind: "recipe", Status: "active",
		OneLine: "Copy `app/.env.example` to `app/.env`; local runs read 1 variable from it.",
		Source:  entries.Source{Type: "mined", Ref: file, Producer: "code-facts"},
		Checks:  []Check{record(t, root, "source", Complete, map[string]any{"file": file})}}
	for _, tc := range []struct {
		line string
		keep bool
	}{
		{"cp .env.example .env", true},
		{"cp app/.env.example app/.env   # from root", true},
		{"1. `cp .env.example .env` then choose values", true},
		{"# cp .env.example .env", false},
		{"cp app/.env.example app/.env.local", false},
		{"cp .env.example .env\ncp .env.example local/.env", false},
		{"cp .env.example .env && other", false},
		{"cp .env.example .env.template", false},
		{"", false},
	} {
		write(t, root, "app/README.md", tc.line+"\n")
		guardResult(t, evaluator(t, root), e, !tc.keep)
	}
}
