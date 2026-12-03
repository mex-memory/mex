package pattern

import (
	"strings"
	"testing"
)

func TestDirectiveLiteralCounts(t *testing.T) {
	for _, tc := range []struct{ name, yes, no string }{
		{"@ts-expect-error", "// @ts-expect-error reason", "// we used to need @ts-expect-error here"},
		{"ts-expect-error", "// @ts-expect-error", "// ts-expect-error is mentioned in prose"},
		{"@ts-check", "// @ts-check\r\nconst x = 1", "const text = \"// @ts-check\""},
		{"@ts-ignore", "/* @ts-ignore */", "/* how to use @ts-ignore */"},
		{"@ts-nocheck", "//@ts-nocheck", "// @ts-nochecking"},
		{"eslint-disable-next-line", "// eslint-disable-next-line no-console", "// eslint-disable-next-line-extra"},
		{"eslint-disable", "/* eslint-disable no-console */", "// eslint-disable-next-line no-console"},
		{"prettier-ignore", "// prettier-ignore", "// Example: prettier-ignore"},
		{"biome-ignore", "// biome-ignore lint: reason", "// previous biome-ignore lint: reason"},
		{"# noqa", "import legacy # noqa: F401", "value = \"# noqa\""},
		{"noqa", "# noqa", "// noqa"},
		{"# type: ignore", "value = legacy() # type: ignore[arg-type]", "# For this, use # type: ignore"},
		{"# pylint: disable", "# pylint: disable=unused-import", "# pylint: disable-next=unused-import"},
		{"#pragma warning disable", "#pragma warning disable CS0168", "// #pragma warning disable CS0168"},
		{"//nolint", "legacy() //nolint:example", "//nolinter:example"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spans, err := codeMatcher("literal", tc.name)
			if err != nil {
				t.Fatal(err)
			}
			got := spans(NormalizeCode(tc.yes))
			at := strings.Index(tc.yes, tc.name)
			if len(got) != 1 || got[0] != [2]int{at, at + len(tc.name)} {
				t.Fatalf("%q spans = %v", tc.yes, got)
			}
			if n := CodeCount("literal", tc.name, tc.no); n != 0 {
				t.Fatalf("%q counted %d", tc.no, n)
			}
		})
	}
	for _, code := range []string{"// legacy()", "# legacy()", "/* legacy() */"} {
		if n := CodeCount("literal", "legacy()", code); n != 0 {
			t.Fatalf("ordinary commented-out code matched: %q", code)
		}
	}
}

func TestDirectiveContrastCountsAndRejectsCommonHeadUses(t *testing.T) {
	const use = "// @ts-expect-error reason\nIterator.zip(0);"
	const prose = "// we used to need ts-expect-error here\nIterator.zip(0);"
	candidate := Candidate{Type: "anti", Match: "literal", Pattern: "ts-expect-error", Objected: use, Fixed: prose, Anchor: "// @ts-expect-error reason"}
	if v := SelfCheck(candidate, Area{use, prose}); !v.Keep || v.Common || v.Matched != 1 || v.Occurrences != 1 {
		t.Fatalf("rare directive: %+v", v)
	}
	if v := SelfCheck(candidate, Area{use, prose, use}); v.Keep || !v.Common || v.Matched != 2 || v.Occurrences != 2 {
		t.Fatalf("common directive: %+v", v)
	}
}

func TestDirectiveHistoryChecksAddedCode(t *testing.T) {
	log := "\x00commit a\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -0,0 +1,3 @@\n" +
		"+const text = `\n+// @ts-expect-error inside a string\n+`;\n" +
		"\x00commit b\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n" +
		"-// @ts-expect-error removed\n+// we used to need @ts-expect-error here\n" +
		"\x00commit c\ndiff --git a/a.ts b/a.ts\n+++ b/a.ts\n@@ -0,0 +1,2 @@\n" +
		"+// @ts-expect-error reason\n+// @ts-expect-error another reason\n"
	if counts := DirectiveHistory(log, []string{"@ts-expect-error", "@ts-ignore"}); counts[0] != 1 || counts[1] != 0 {
		t.Fatalf("history counts = %v", counts)
	}
}
