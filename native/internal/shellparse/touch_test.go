package shellparse

import (
	"reflect"
	"testing"
)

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
