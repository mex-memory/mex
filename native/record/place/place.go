package place

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
)

type Location struct {
	Home      string `json:"home"`
	Directory string `json:"directory"`
	Record    string `json:"record"`
	Hooks     string `json:"hooks"`
}

// regexpProjectID compiles on first use: this package is linked into the hook
// shim, which pays for every package-level compile on each start.
var regexpProjectID = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[gf]-[a-f0-9]{24}$`) })

type LocationOptions struct {
	Home      string
	Cache     string
	IsNetwork func(string) (bool, error)
	ReadOnly  bool
}

// HomeDir is MEX's home: MEX_HOME/.mex when MEX_HOME is set, else ~/.mex.
func HomeDir() (string, error) {
	if override := strings.TrimSpace(os.Getenv("MEX_HOME")); override != "" {
		return AbsolutePath(filepath.Join(override, ".mex"))
	}
	user, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return AbsolutePath(filepath.Join(user, ".mex"))
}

func cacheRoot() (string, error) {
	user, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	switch runtime.GOOS {
	case "windows":
		local := os.Getenv("LOCALAPPDATA")
		if local == "" {
			local = filepath.Join(user, "AppData", "Local")
		}
		return filepath.Join(local, "mex"), nil
	case "darwin":
		return filepath.Join(user, "Library", "Caches", "mex"), nil
	default:
		local := os.Getenv("XDG_CACHE_HOME")
		if local == "" {
			local = filepath.Join(user, ".cache")
		}
		return filepath.Join(local, "mex"), nil
	}
}

func readPointer(pointer string) string {
	file, err := os.Open(pointer)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() > 4096 {
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	if err != nil || len(data) > 4096 {
		return ""
	}
	text := strings.TrimSpace(string(data))
	if !filepath.IsAbs(text) || strings.ContainsRune(text, 0) {
		return ""
	}
	candidate, err := AbsolutePath(text)
	if err != nil {
		return ""
	}
	return candidate
}

func pointerDirectory(pointer, home, cache string) string {
	if pointer == "" {
		return ""
	}
	// home has already been resolved through the filesystem. An exact match
	// needs no second realpath and cannot redirect to a different directory.
	if pointer == home {
		return home
	}
	candidate, err := locationPath(pointer)
	if err == nil && (candidate == home || candidate == cache) {
		return candidate
	}
	return ""
}

func locationPath(path string) (string, error) {
	// Published locations already exist. RealPath validates them while opening
	// the Windows handle, so a separate Stat duplicates filesystem work.
	if real, err := RealPath(path); err == nil {
		return real, nil
	}
	existing, err := AbsolutePath(path)
	if err != nil {
		return "", err
	}
	suffix := []string{}
	for {
		if _, err := os.Stat(existing); err == nil {
			break
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			return AbsolutePath(path)
		}
		suffix = append([]string{filepath.Base(existing)}, suffix...)
		existing = parent
	}
	real, err := RealPath(existing)
	if err != nil {
		return "", err
	}
	return filepath.Join(append([]string{real}, suffix...)...), nil
}

// CheckLocalPublication verifies an already-read location pointer naming
// the normalized home. Any alias or resolution failure requires the full
// ResolveLocation policy. The zero location cannot authorize an append.
func CheckLocalPublication(home string) Location {
	real, err := RealPath(home)
	if err != nil || real != home {
		return Location{}
	}
	return localLocation(home)
}

func localLocation(home string) Location {
	return Location{home, home, filepath.Join(home, "record.db"), filepath.Join(home, "hooks.db")}
}

// ResolveLocation never shells out. A cached pointer skips filesystem detection.
func ResolveLocation(options LocationOptions) (Location, error) {
	var home string
	var err error
	if options.Home != "" {
		home, err = AbsolutePath(options.Home)
	} else {
		home, err = HomeDir()
	}
	if err != nil {
		return Location{}, err
	}
	home, err = locationPath(home)
	if err != nil {
		return Location{}, err
	}
	pointer := filepath.Join(home, "location")
	published := readPointer(pointer)
	if published == home {
		// A published local location does not depend on the cache at all.
		// Avoid probing/canonicalizing unused cache ancestors on every hook.
		if !options.ReadOnly {
			if err := os.MkdirAll(home, 0700); err != nil {
				return Location{}, err
			}
		}
		return localLocation(home), nil
	}
	cache := options.Cache
	if cache == "" {
		cache, err = cacheRoot()
		if err != nil {
			return Location{}, err
		}
	}
	cache, err = locationPath(filepath.Join(cache, ShortHash(home)))
	if err != nil {
		return Location{}, err
	}
	directory := pointerDirectory(published, home, cache)
	if directory == "" {
		detector := options.IsNetwork
		if detector == nil {
			detector = isNetworkHome
		}
		network, detectErr := detector(home)
		directory = home
		if detectErr == nil && network {
			directory = cache
		}
		if !options.ReadOnly {
			if err = os.MkdirAll(home, 0700); err != nil {
				return Location{}, err
			}
			file, openErr := os.OpenFile(pointer, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
			if openErr == nil {
				_, writeErr := file.WriteString(directory + "\n")
				closeErr := file.Close()
				if writeErr != nil {
					return Location{}, writeErr
				}
				if closeErr != nil {
					return Location{}, closeErr
				}
			} else if !errors.Is(openErr, os.ErrExist) {
				return Location{}, openErr
			}
			if published := pointerDirectory(readPointer(pointer), home, cache); published != "" {
				directory = published
			}
		}
	}
	if !options.ReadOnly {
		if err = os.MkdirAll(directory, 0700); err != nil {
			return Location{}, err
		}
	}
	return Location{home, directory, filepath.Join(directory, "record.db"), filepath.Join(directory, "hooks.db")}, nil
}

func ProjectDataDirectory(location Location, id string) (string, error) {
	if !regexpProjectID().MatchString(id) {
		return "", errors.New("invalid project id")
	}
	path := filepath.Join(location.Home, "projects", id)
	return path, os.MkdirAll(path, 0700)
}
