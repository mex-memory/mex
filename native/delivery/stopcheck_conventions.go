package delivery

import (
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// A test runner for another language doesn't settle a filename-based test
// in a checkout with more than one language.
func conventionRunner(command, rel string) bool {
	words := unwrapRunners(commandWords(command))
	if !directTestRunner(words) {
		return true // A wrapper is checked against its local recipe.
	}
	runner := baseName(words[0])
	switch path.Ext(rel) {
	case ".go":
		return runner == "go" || runner == "richgo" || runner == "gotestsum"
	case ".java":
		return runner == "mvn" || runner == "mvnw" || runner == "gradle" || runner == "gradlew"
	case ".rb":
		return runner == "rspec" || runner == "rake"
	case ".php":
		return runner == "php" || strings.HasSuffix(runner, "phpunit")
	case ".py":
		return pythonTool(runner) || runner == "pytest" || runner == "py.test" || runner == "tox" || runner == "nox"
	case ".cs":
		return runner == "dotnet"
	case ".rs":
		return runner == "cargo"
	}
	return false
}

// conventionPaths lists exact counterparts. A suite directory alone does
// not prove that it contains a test for this source file.
func conventionPaths(rel string) []string {
	dir, base := path.Split(rel)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	switch ext {
	case ".go":
		return []string{dir + stem + "_test.go"}
	case ".java":
		prefix, tail, ok := strings.Cut("/"+rel, "/src/main/java/")
		if ok {
			return []string{strings.TrimPrefix(prefix+"/src/test/java/"+strings.TrimSuffix(tail, ext)+"Test.java", "/")}
		}
	case ".rb":
		sub := strings.TrimPrefix(dir, "lib/")
		return []string{"spec/" + sub + stem + "_spec.rb", "test/" + sub + stem + "_test.rb",
			"test/" + sub + "test_" + stem + ".rb", dir + stem + "_spec.rb", dir + stem + "_test.rb"}
	case ".php":
		sub := strings.TrimPrefix(dir, "src/")
		return []string{"tests/" + sub + stem + "Test.php", "tests/" + stem + "Test.php", dir + stem + "Test.php"}
	case ".py":
		sub := strings.TrimPrefix(dir, "src/")
		return []string{dir + "test_" + stem + ".py", dir + stem + "_test.py",
			"tests/" + sub + "test_" + stem + ".py", "tests/" + sub + stem + "_test.py",
			"tests/test_" + stem + ".py"}
	case ".cs":
		sub := strings.TrimPrefix(dir, "src/")
		return []string{dir + stem + "Tests.cs", dir + stem + "Test.cs",
			"tests/" + sub + stem + "Tests.cs", "tests/" + stem + "Tests.cs"}
	case ".rs":
		prefix, tail, ok := strings.Cut("/"+rel, "/src/")
		if ok {
			name := strings.TrimSuffix(tail, ext)
			root := strings.TrimPrefix(prefix+"/tests/", "/")
			return []string{root + name + ".rs", root + name + "_test.rs"}
		}
	}
	return nil
}

func conventionTests(root *os.Root, rel string, spans []LineSpan) []string {
	var found []string
	for _, candidate := range conventionPaths(rel) {
		info, err := root.Stat(filepath.FromSlash(candidate))
		if err == nil && info.Mode().IsRegular() && !contains(found, candidate) {
			found = append(found, candidate)
		}
	}
	if len(found) == 0 && path.Ext(rel) == ".rs" && inlineRustTest(root, rel, spans) {
		return []string{rel}
	}
	return found
}

func inlineRustTest(root *os.Root, rel string, spans []LineSpan) bool {
	f, err := root.Open(filepath.FromSlash(rel))
	if err != nil {
		return false
	}
	defer f.Close()
	info, err := f.Stat()
	const maxSource = 64 << 10
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxSource {
		return false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxSource+1))
	if err != nil || len(data) > maxSource {
		return false
	}
	// Rust's conventional test module is at the end of the file. Require
	// both attributes and a test function, outside comments and strings.
	lines := strings.Split(string(data), "\n")
	for i := 0; i+1 < len(lines); i++ {
		if strings.TrimSpace(lines[i]) != "#[cfg(test)]" || !strings.HasPrefix(strings.TrimSpace(lines[i+1]), "mod tests {") {
			continue
		}
		touchedSource := false
		for _, span := range spans {
			touchedSource = touchedSource || span.From <= i
		}
		if !touchedSource {
			return false
		}
		for j := i + 2; j+1 < len(lines); j++ {
			if strings.TrimSpace(lines[j]) == "#[test]" &&
				strings.HasPrefix(strings.TrimSpace(lines[j+1]), "fn ") {
				return true
			}
		}
	}
	return false
}
