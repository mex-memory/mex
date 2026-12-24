package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/graph"
)

func TestStopGraphEvidenceUsesRustAndCSharpTestAttributes(t *testing.T) {
	for _, tc := range []struct {
		file, name, attribute, header string
	}{
		{"tests/routes.rs", "parse_route_checks_input", "#[test]", "fn parse_route_checks_input() {"},
		{"RouteTests.cs", "ParseRouteChecksInput", "[Fact]", "public void ParseRouteChecksInput() {"},
	} {
		t.Run(tc.file, func(t *testing.T) {
			name := "parse_route"
			if tc.file == "RouteTests.cs" {
				name = "ParseRoute"
			}
			lines := []string{tc.attribute, tc.header, "  " + name + "(input);", "}"}
			view := graph.View{Src: func(string) []string { return lines }}
			link := graph.TestLink{Test: graph.Symbol{Path: tc.file, Name: tc.name, Start: 2, End: 4}, Line: 3}
			if !targetsDefinition(view, link, name) {
				t.Fatal("a named test invokes the changed definition")
			}
			lines[0] = "// " + tc.attribute
			if targetsDefinition(view, link, name) {
				t.Fatal("a helper method is not a test")
			}
		})
	}
}
