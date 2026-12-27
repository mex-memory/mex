// Package pipe only runs in the Windows executable. It starts the bounded
// stdin read while unrelated hook dependencies initialize. Importing a hook
// library alone must never consume the caller's stdin.
package pipe

import (
	"os"
	"time"

	"github.com/mex-memory/mex/native/internal/hookinput"
)

type Request struct {
	Body []byte
	OK   bool
}

var Began time.Time
var Pending <-chan Request

func eligible(args []string, get func(string) string) bool {
	if len(args) != 2 || args[1] != "PreToolUse" || args[0] != "claude-code" && args[0] != "codex" {
		return false
	}
	return get("MEX_OFF") != "1" && get("MEX_BACKGROUND") != "1"
}

func init() {
	if len(os.Args) == 0 || !eligible(os.Args[1:], os.Getenv) || os.Stdin == nil {
		return
	}
	info, err := os.Stdin.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice != 0 {
		return
	}
	Began = time.Now()
	pending := make(chan Request, 1)
	Pending = pending
	go func() {
		body, ok := hookinput.ReadPayload(os.Stdin, hookinput.ReadTimeout)
		pending <- Request{body, ok}
	}()
}
