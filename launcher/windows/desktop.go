package main

// Only the non-secret selector is personalized. Its browser cookie never leaves the browser.
var shortcutID = "GPLAN_DESKTOP_ID_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"

func targetURL(id string) string {
	if len(id) != 48 {
		return ""
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return ""
		}
	}
	return "https://ai.miwuj.cn/desktop#desktop=" + id
}
