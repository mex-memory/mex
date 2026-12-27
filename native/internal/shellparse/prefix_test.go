package shellparse

import (
	"strings"
	"testing"
)

func TestReadPrefix(t *testing.T) {
	for _, command := range []string{
		"cat lib/docs.md",
		"cat -- 'lib/my file.md' 2>/dev/null",
		"more lib/docs.md",
		"less lib/docs.md",
		"head lib/docs.md",
		"head -n 3 lib/docs.md",
		"head -3 lib/docs.md",
		"head --lines=3 -- lib/docs.md",
		"sed -n '1,3p' lib/docs.md",
		"cat lib/docs.md | sed -n '1,3p'",
		"Get-Content -LiteralPath 'lib/docs.md' -Raw",
		"Get-Content lib/docs.md -Encoding utf8",
		"Get-Content lib/docs.md 2>$null",
		"Get-Content lib/docs.md | Select-Object -Skip 0 -First 3",
		"gc -Path lib/docs.md | Select-Object -First 3",
		"(Get-Content lib/docs.md)[0..2]",
		"type lib/docs.md -TotalCount 3",
	} {
		for _, precise := range []bool{false, true} {
			rs := Reads(command, root, precise)
			if len(rs) != 1 || !ReadPrefix(command, rs[0]) {
				t.Errorf("missing prefix for %q (%t): %v", command, precise, rs)
			}
		}
	}
}

func TestFilteredReadIsNotPrefix(t *testing.T) {
	for _, command := range []string{
		"cat lib/docs.md | tail -n 3",
		"cat lib/docs.md | sed -n '3,5p'",
		"cat lib/package.json | jq '.example'",
		"head -n 50 lib/docs.md | grep title",
		"more +10 lib/docs.md",
		"less +G lib/docs.md",
		"rg title lib/docs.md",
		"grep title lib/docs.md",
		"git grep title -- lib/docs.md",
		"tail -n 3 lib/docs.md",
		"sed -n '2,4p' lib/docs.md",
		"cat lib/docs.md; echo done",
		"cat lib/docs.md lib/docs.md",
		"cat lib/*.md",
		"cat lib/docs.md < other",
		"cat lib/docs.md" + strings.Repeat(" ", maxCommand) + "| tail -3",
		"Get-Content lib/docs.md | Select -Skip 3 -First 4",
		"Get-Content lib/docs.md | Select-Object -Skip 3 -First 4",
		"Get-Content lib/docs.md | Select-Object -Last 4",
		"(Get-Content lib/docs.md)[1..3]",
		"Get-Content lib/docs.md | Where-Object { $_ }",
		"$x = Get-Content lib/docs.md -Raw",
		"Get-Content lib/docs.md,lib/other.md",
		"Get-Content lib/docs.md -Delimiter x",
	} {
		for _, precise := range []bool{false, true} {
			for _, r := range Reads(command, root, precise) {
				if ReadPrefix(command, r) {
					t.Errorf("false prefix for %q (%t): %v", command, precise, r)
				}
			}
		}
	}
}
