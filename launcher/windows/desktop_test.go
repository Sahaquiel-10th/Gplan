package main

import (
	"strings"
	"testing"
)

func TestTargetURL(t *testing.T) {
	valid := strings.Repeat("0123456789abcdef", 3)
	if targetURL(valid) != "https://ai.miwuj.cn/desktop#desktop="+valid {
		t.Fatal("valid selector must open the workbench")
	}
	for _, id := range []string{shortcutID, "", valid[:47], valid + "0", strings.ToUpper(valid), valid[:47] + "&", valid[:47] + "\x00"} {
		if targetURL(id) != "" {
			t.Errorf("accepted invalid selector %q", id)
		}
	}
}
