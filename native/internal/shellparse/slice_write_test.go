package shellparse

import (
	"strings"
	"testing"
)

func TestLiteralReadSliceDoesNotDiscoverEdits(t *testing.T) {
	for _, command := range []string{
		"Get-Content -LiteralPath 'my code/lib.ts' | Select-Object -Skip 30 -First 20",
		"get-content ./lib.ts|select-object -first 20 -skip 0",
		"gc -Path \"sub/file.txt\" | Select-Object -First 2",
		"Get-Content ./lib.ts | Select-Object -Last 1",
	} {
		if !ProvenReadOnly(command) {
			t.Errorf("unnecessary edit scan for %q", command)
		}
		if discover, _ := Discover(command, ""); discover {
			t.Errorf("would attribute other edits to %q", command)
		}
	}
}

func TestReadSliceDoesNotHideOtherOperations(t *testing.T) {
	for _, command := range []string{
		"Get-Content src.ts | Select-Object -First 20 > output.txt",
		"Get-Content src.ts | Select-Object -Skip 2 -First 3; Set-Content file new",
		"Get-Content src.ts | Select-Object -First 20 | Set-Content out",
		"Get-Content src.ts | Select-Object -First $(Build-File)",
		"Get-Content \"$(Write-File)\" | Select-Object -Skip 1 -First 2",
		"Get-Content src.ts | Select-Object -First 2 -Property @{Expression={Build-File}}",
		"Get-Content src.ts | Select-Object -Skip 1 -Skip 1",
		"Get-Content src.ts | Select-Object -Skip 1 -First 999999999999",
		"Get-Content src.ts | Select-Object -Skip 1 -First 3\nnode write.js",
		"node write.js | Select-Object -First 20",
		"Get-Content " + strings.Repeat("a", maxCommand) + " | Select-Object -First 20",
	} {
		if ProvenReadOnly(command) {
			t.Errorf("unexpected read-only classification: %.85q", command)
		}
	}
}
