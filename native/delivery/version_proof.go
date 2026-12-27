package delivery

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index/shift"
)

// Guidance for one major version: "in v5", "for v5".
var majorScope = lazy(`\b(?:[Ii]n|[Ff]or) (v[1-9][0-9]{0,3})\b`)
var versionPolicy = lazy(`(?i)\b(?:since|temporarily|backport(?:ed|ing)|released|releasing|maintenance|historical(?:ly)?|legacy|pull[- ]requests?|PRs?)\b`)
var plainVersion = lazy(`^([0-9]{1,4})\.[0-9]+\.[0-9]+(?:\+[0-9A-Za-z.-]+)?$`)

// currentMajorProof reports that code guidance written for a major version
// describes this checkout now. A matching package version is necessary but not
// enough: the entry must also pin an implementation in its own scope, and that
// check must hold here. Guidance with only a scope and a review link has no
// such evidence, so its pin stays in force.
func currentMajorProof(c candidate, env *shapeEnv) bool {
	if env == nil || env.checkout == "" || c.item == nil || !plainDocPath(c.rel) || shift.DocumentationPath(c.rel) || !inScope(c.item, c.rel) {
		return false
	}
	it, e := c.item, c.item.Entry
	if e.Kind != "rule" && e.Kind != "decision" && e.Kind != "pitfall" || e.Source.Type != "review" || e.Status != "active" ||
		(e.Practice != nil || it.HasPractice) && !it.OnlyUncheckedPractice() || len(e.When) != 0 || processRule(e) ||
		releasePolicy().MatchString(e.OneLine) || releasePolicy().MatchString(e.Source.Quote) || versionPolicy().MatchString(e.OneLine) {
		return false
	}
	major := guidanceMajor(e)
	if major == 0 {
		return false
	}
	var code []string
	for _, ch := range e.Checks {
		switch ch.Kind {
		case "until":
			return false
		case "symbol":
			file, _ := ch.Target["file"].(string)
			symbol, _ := ch.Target["symbol"].(string)
			if symbol != "" && plainDocPath(file) && sourcePath().MatchString(file) && !shift.DocumentationPath(file) && inScope(it, file) {
				code = append(code, file)
			}
		}
	}
	if len(code) == 0 {
		return false
	}
	root, err := os.OpenRoot(env.checkout)
	if err != nil {
		return false
	}
	defer root.Close()
	for _, file := range append(code, c.rel) {
		if packageMajor(root, file) != major {
			return false
		}
	}
	// A deliberate crossing keeps a rule held after its code has changed.
	return env.learned(it, c.rel).Verdict == held && !env.keepsCrossed(e.ID)
}

// guidanceMajor is the one major version the line is written for, or 0. The
// review must name it too. The line may contrast it with an older major that
// the review also names; a newer or a partial version makes it ambiguous.
func guidanceMajor(e *entries.Entry) int {
	named := majorScope().FindAllStringSubmatch(e.OneLine, 2)
	if len(named) != 1 {
		return 0
	}
	major, err := strconv.Atoi(named[0][1][1:])
	if err != nil {
		return 0
	}
	quoted := map[string]bool{}
	for _, version := range releaseTag().FindAllString(e.Source.Quote, -1) {
		quoted[version] = true
	}
	for _, version := range releaseTag().FindAllString(e.OneLine, -1) {
		n, err := strconv.Atoi(version[1:])
		if err != nil || n > major || !quoted[version] {
			return 0
		}
	}
	if entries.ReleasePin(releaseTag().ReplaceAllString(e.OneLine, "")) {
		return 0
	}
	return major
}

// packageMajor is the major version of the package holding file, or 0. Every
// versioned manifest from the file up to the checkout must agree, so a nested
// package on its own version line is never read as the product's version.
func packageMajor(root *os.Root, file string) int {
	if !plainDocPath(file) {
		return 0
	}
	major := 0
	for dir := path.Dir(file); ; dir = path.Dir(dir) {
		manifest := path.Join(dir, "package.json")
		if _, err := root.Lstat(manifest); err == nil {
			var pkg struct {
				Name    string  `json:"name"`
				Version *string `json:"version"`
			}
			body := readAnchor(root, manifest)
			if body == nil || json.Unmarshal(body, &pkg) != nil {
				return 0
			}
			if pkg.Version != nil {
				match := plainVersion().FindStringSubmatch(strings.TrimSpace(*pkg.Version))
				if match == nil {
					return 0 // a prerelease does not establish the major
				}
				n, err := strconv.Atoi(match[1])
				if err != nil || n == 0 || major != 0 && n != major {
					return 0
				}
				major = n
			} else if pkg.Name != "" && major == 0 {
				return 0 // a package that does not state its version
			}
		} else if !errors.Is(err, fs.ErrNotExist) {
			return 0
		}
		if dir == "." {
			return major
		}
	}
}
