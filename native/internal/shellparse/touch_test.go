package shellparse

import (
	"reflect"
	"strings"
	"testing"
)

func TestCommandsAgentsActuallyRun(t *testing.T) {
	body := "import { m } from '../../app/m'\n"
	cases := []struct {
		cmd  string
		want []Write
	}{
		{"perl -pi -e 's/a/b/' core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"perl -ne 'print' core/a.js", nil},
		{"awk -i inplace '{print}' core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"awk '{print}' core/a.js", nil},
		{"dd if=/dev/zero of=core/a.js bs=1 count=1", []Write{wr("core/a.js", "", false, false)}},
		{"dd if=core/a.js of=/dev/null", nil},
		{"tee core/a.js <<'EOF'\n" + body + "EOF\n", []Write{wr("core/a.js", body, true, false)}},
		{"git checkout -- core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"git checkout HEAD -- core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"git checkout other-branch", nil},
		{"git restore core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"git restore --source=HEAD -- core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"git restore --staged core/a.js", nil},
		{"git apply fix.patch", nil},
		{"patch -p1 < fix.patch", nil},
		{"python - <<'PY'\nopen('core/a.py','w').write('x')\nPY\n", []Write{wr("core/a.py", "x", true, false)}},
		{"python - <<'PY'\nopen(target,'w').write(payload)\nPY\n", nil},
		{"[IO.File]::WriteAllLines('core/a.js', @('a','b'))", []Write{wr("core/a.js", "", false, false)}},
		{"node scripts/fix.js core/a.js", nil},
	}
	for _, c := range cases {
		got := Writes(c.cmd, root)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s\n got %#v\nwant %#v", c.cmd, got, c.want)
		}
	}
}

func TestReadOnlyCommandsNeverNeedGit(t *testing.T) {
	readOnly := []string{
		"cat core/a.js",
		"ls src",
		"rg pattern src",
		"git log -1",
		"git status",
		"git diff HEAD",
		"git stash list",
		"git show HEAD:core/a.js",
		"echo hello",
		"sed -n 10p core/a.js",
		"perl -ne 'print' core/a.js",
		"awk '{print}' core/a.js",
		"git restore --staged core/a.js",
	}
	writes := []string{
		"sed -i 's/a/b/' core/a.js",
		"perl -pi -e 's/a/b/' core/a.js",
		"awk -i inplace '{print}' core/a.js",
		"dd of=core/a.js",
		"git apply fix.patch",
		"git checkout -- core/a.js",
		"git checkout other-branch",
		"node scripts/fix.js",
		"echo hello > core/a.js",
		"ls > out.txt",
		"git stash pop",
	}
	for _, cmd := range readOnly {
		if !ProvenReadOnly(cmd) || TreeMove(cmd) {
			t.Errorf("read-only %q: proven %v tree %v", cmd, ProvenReadOnly(cmd), TreeMove(cmd))
		}
	}
	for _, cmd := range writes {
		if ProvenReadOnly(cmd) {
			t.Errorf("counted as read-only: %q", cmd)
		}
	}
}

func TestTreeMovesAreNotPerFileEdits(t *testing.T) {
	moves := []string{
		"git stash",
		"git stash pop",
		"git stash apply",
		"git checkout other-branch",
		"git switch feature",
		"git reset --hard HEAD",
		"git merge main",
		"git pull",
	}
	edits := []string{
		"git checkout -- core/a.js",
		"git restore core/a.js",
		"git apply fix.patch",
		"cat core/a.js",
		"sed -i 's/a/b/' core/a.js",
	}
	for _, cmd := range moves {
		if !TreeMove(cmd) {
			t.Errorf("not a tree move: %q", cmd)
		}
	}
	for _, cmd := range edits {
		if TreeMove(cmd) {
			t.Errorf("counted as a tree move: %q", cmd)
		}
	}
}

func wr(path, text string, visible, appendR bool) Write {
	return Write{Path: Resolve(root, path), Visible: visible, Text: text, Append: appendR}
}

func TestShellWrites(t *testing.T) {
	body := "import { m } from '../../app/m'\n"
	cases := []struct {
		cmd  string
		want []Write
	}{
		{"cat > core/deep/a.ts <<'EOF'\n" + body + "EOF\n", []Write{wr("core/deep/a.ts", body, true, false)}},
		{"cat >> core/util.js <<'EOF'\n" + "export {}\n" + "EOF\n", []Write{wr("core/util.js", "export {}\n", true, true)}},
		{"echo \"export { getHealth } from './health.js';\" >> api/handlers/index.js", []Write{wr("api/handlers/index.js", "export { getHealth } from './health.js';\n", true, true)}},
		{"echo hello", nil},
		{"echo 'cat > core/a.js'", nil},
		{"cat core/a.js > /dev/null", nil},
		{"echo hello > /dev/null", nil},
		{"sed -n 10,20p src/a.ts", nil},
		{"sed -i 's/a/b/' src/x.ts", []Write{wr("src/x.ts", "", false, false)}},
		{"sed 's/a/b/' area.ts > area.tmp && cat area.tmp > area.ts", []Write{wr("area.ts", "", false, false)}},
		{"echo hello > area.tmp", nil},
		{"cp src/a.ts dest/b.ts", []Write{wr("dest/b.ts", "", false, false)}},
		{"mv src/a.ts dest/b.ts", []Write{wr("dest/b.ts", "", false, false)}},
		{"cp -r src dest", nil},
		{"Set-Content -Path core/a.js -Value \"import { m } from '../api/errors.js'\"", []Write{wr("core/a.js", "import { m } from '../api/errors.js'\n", true, false)}},
		{"sc routes.json -Value 'hello'", []Write{wr("routes.json", "hello\n", true, false)}},
		{"Set-Content routes.json -Value $content -NoNewline", []Write{wr("routes.json", "", false, false)}},
		{"Add-Content core/a.js -Value 'more'", []Write{wr("core/a.js", "more\n", true, true)}},
		{"Out-File -FilePath core/a.js -InputObject 'text'", []Write{wr("core/a.js", "text\n", true, false)}},
		{"Set-Content core/a.js -Value @'\n" + body + "'@", []Write{wr("core/a.js", body, true, false)}},
		{"node -e \"const fs=require('fs');fs.writeFileSync('core/a.js', 'import { m } from \\'../api/errors.js\\';')\"", []Write{wr("core/a.js", "import { m } from '../api/errors.js';", true, false)}},
		{"node -e \"const fs=require('fs');const p='routes.json';fs.writeFileSync(p, JSON.stringify({}))\"", []Write{wr("routes.json", "", false, false)}},
		{"python3 -c \"open('core/a.py','w').write('hello')\"", []Write{wr("core/a.py", "hello", true, false)}},
		{"python3 -c \"from pathlib import Path; Path('core/a.py').write_text('hello')\"", []Write{wr("core/a.py", "hello", true, false)}},
		{"python3 -c \"p.write_text('hello')\"", nil},
		{"[IO.File]::WriteAllText('core/a.js','hello')", []Write{wr("core/a.js", "hello", true, false)}},
		{"echo hello > core/a.js", []Write{wr("core/a.js", "hello\n", true, false)}},
		{"printf hi > core/a.js", []Write{wr("core/a.js", "", false, false)}},
		{"cat > /tmp/edit.mjs <<'EOF'\nconsole.log(1)\nEOF\n", []Write{{Path: "/tmp/edit.mjs", Visible: true, Text: "console.log(1)\n"}}},
	}
	heredoc := "node - <<'EOF'\nconst f='core/inventory.js'\nconst s=\"import { warn } from '../api/logger.js';\"+x\nfs.writeFileSync(f, s)\nEOF\n"
	cases = append(cases, struct {
		cmd  string
		want []Write
	}{heredoc, []Write{wr("core/inventory.js", "", false, false)}})

	for _, c := range cases {
		got := Writes(c.cmd, root)
		if len(got) == 0 && len(c.want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%q:\n got %+v\nwant %+v", c.cmd, got, c.want)
		}
	}
}

func TestPowerShellReplaceWriteNamesTheFileOnly(t *testing.T) {
	cmd := "[IO.File]::WriteAllText('area.ts', [IO.File]::ReadAllText('area.ts').Replace('width: number,', 'width: number, height: number,')); [IO.File]::WriteAllText('caller2.ts', [IO.File]::ReadAllText('caller2.ts').Replace('area(1)', 'area(1, 2)'))"
	got := Writes(cmd, root)
	want := []Write{wr("area.ts", "", false, false), wr("caller2.ts", "", false, false)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
}

func TestShellWriteNegatives(t *testing.T) {
	for _, cmd := range []string{
		"echo hello",
		"echo core/order.js",
		"echo 'foo > core/a.js'",
		"node -e \"console.log('a > b.js')\"",
		"cat core/a.js > /dev/null",
		"grep -r foo .",
		"git show HEAD:file",
		"git status",
		"npm test",
		"sc query",
		"sc qc mex",
	} {
		if got := Writes(cmd, root); len(got) != 0 {
			t.Errorf("%q should not write, got %+v", cmd, got)
		}
		if got := Reads(cmd, root, false); len(got) != 0 {
			t.Errorf("%q should not read, got %+v", cmd, got)
		}
	}
}

// A target that isn't a literal path is never a named write: the
// discovered-write snapshot still finds a real change in the checkout.
func TestExpressionWriteTargetsAreNotNamedFiles(t *testing.T) {
	for _, cmd := range []string{
		// Codex 0.170 on Windows: PowerShell redirects to an expression.
		"$log = 'C:/scratch'; node scripts/run.mjs > (Join-Path $log 'run.log') 2>&1",
		"npx vitest run src/a.test.ts *> (Join-Path $env:TEMP 'vitest.log')",
		"go test ./... >> $(mktemp)",
		"go test ./... > \"${OUT}/go.log\"",
		"Out-File -FilePath (Join-Path $dir 'a.txt') -InputObject 'x'",
		"Set-Content -LiteralPath (Join-Path $dir 'a.txt') -Value 'x'",
		"Set-Content (Join-Path $dir 'a.txt') 'x'",
		"Add-Content -Path $progress -Value 'done'",
		"Out-File -FilePath $logPath",
		"'x' | Tee-Object -FilePath (Join-Path $dir 'tee.log')",
		"Set-Content -Path @($a)[0] -Value 'x'",
		"echo x > {a,b}.txt",
	} {
		for _, w := range Writes(cmd, root) {
			if strings.ContainsAny(w.Path, "($@[{") {
				t.Errorf("%q names %q", cmd, w.Path)
			}
		}
	}
	// A literal target beside them still counts.
	if got := Writes("node a.mjs > (Join-Path $d 'x.log'); echo ok > out/ok.txt", root); len(got) != 1 || got[0].Path != root+"/out/ok.txt" {
		t.Fatalf("literal target: %+v", got)
	}
}

// After a cd MEX can't resolve, a relative write lands in an unknown folder.
func TestWritesAfterAnUnresolvedCdAreUnknown(t *testing.T) {
	for _, cmd := range []string{
		"Q=/elsewhere/quote; cd $Q && python - <<'PYEOF'\nt = open(\"h.mts\").read()\nopen(\"k.mts\", \"w\").write(t)\nPYEOF\n",
		"cd $Q; sed 's/a/b/' h.mts > k.mts",
		"cd \"$TMPDIR\" && echo x > k.mts",
		"cd ~/work && echo x > k.mts",
		"cd - && echo x > k.mts",
		"cd && echo x > k.mts",
		"Set-Location $env:TEMP; Set-Content k.mts 'x'",
		"Set-Location (Join-Path $root 'out'); 'x' > k.mts",
		"cd a b && echo x > k.mts",
	} {
		if got := Writes(cmd, root); len(got) != 0 {
			t.Errorf("%q names %+v", cmd, got)
		}
	}
	// A variable path is unknown, not relative to the cwd.
	if got := Writes("Q=/elsewhere; sed 's/a/b/' $Q/h.mts > $Q/k.mts", root); len(got) != 0 {
		t.Errorf("variable path: %+v", got)
	}
	// An absolute write after the unknown cd is still known, and a literal cd still moves.
	got := Writes("cd $Q && echo x > "+root+"/src/a.ts; cd "+root+"/pkg && echo y > b.ts", root)
	if len(got) != 2 || got[0].Path != root+"/src/a.ts" || got[1].Path != root+"/pkg/b.ts" {
		t.Fatalf("known writes: %+v", got)
	}
	if got := Writes("Set-Location -Path pkg; Set-Content a.ts 'x'", root); len(got) != 1 || got[0].Path != root+"/pkg/a.ts" {
		t.Fatalf("Set-Location -Path: %+v", got)
	}
}
