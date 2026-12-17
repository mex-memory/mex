package rapid

import "github.com/mex-memory/mex/native/internal/startup"

// Enabled applies the per-process output lever override to global controls.
func Enabled(global startup.Controls, get func(string) string) bool {
	enabled := global.Levers == "on"
	switch get("MEX_LEVERS") {
	case "on":
		enabled = true
	case "off":
		enabled = false
	}
	return enabled
}
