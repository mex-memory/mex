package shellparse

import "testing"

func TestHandsIn(t *testing.T) {
	yes := []string{
		"git commit -m save",
		"git commit --amend",
		"git -C repo commit -m save",
		"git push origin main",
		"git push",
		"npm test && git commit -m save",
		"cd src && git commit -m save",
		"git commit -m save && git push",
		`gh pr create --title "Add the check"`,
		"gh -R acme/app pr create",
		"glab mr create",
		"git.exe commit -m save",
		`bash -lc 'git commit -m save'`,
		`bash -l -c 'git commit -m save'`,
		`bash --login -c 'git push origin main'`,
		`/bin/bash -lc 'git commit -m save'`,
		`bash.exe -lc 'git commit -m save'`,
		`sh -c 'gh pr create --title "Add the check"'`,
		`zsh -lc 'glab mr create'`,
		`dash -c 'git push'`,
		`pwsh -Command 'git commit -m save'`,
		`pwsh -NoProfile -Command "git push origin main"`,
		`powershell.exe -Command "gh pr create --title Add"`,
		`pwsh -Command git commit -m save`,
		`cmd /c "git commit -m save"`,
		`cd src && bash -lc 'git commit -m save'`,
		`FOO=1 bash -lc 'git commit -m save'`,
		`bash -lc 'set -e; git commit -m save'`,
		`bash -lc 'sh -c "git commit -m save"'`,
		`bash -lc 'git commit -m save && git push'`,
	}
	no := []string{
		"",
		"git status",
		"git commit --dry-run",
		"git commit -m save --dry-run",
		"git push --dry-run",
		"git push -n origin",
		"git commit-tree HEAD",
		"git show",
		"echo git commit",
		"npm test",
		"gh pr list",
		"gh pr create --dry-run",
		"glab mr list",
		`bash -lc 'npm test'`,
		`bash -lc 'echo git commit'`,
		`bash -lc 'git commit --dry-run'`,
		`bash -lc 'git push -n origin'`,
		`bash -lc 'git commit-tree HEAD'`,
		`sh -c 'gh pr list'`,
		`sh -c 'gh pr create --dry-run'`,
		"bash script.sh",
		"bash -lc",
		`pwsh -File run.ps1`,
		`pwsh -EncodedCommand QQ==`,
		`echo bash -lc 'git commit'`,
		`cmd /c "npm test"`,
	}
	for _, command := range yes {
		if !HandsIn(command) {
			t.Errorf("expected a hand-in: %s", command)
		}
	}
	for _, command := range no {
		if HandsIn(command) {
			t.Errorf("expected no hand-in: %s", command)
		}
	}
}
