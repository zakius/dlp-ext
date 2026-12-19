package main

import "testing"

func TestRedactURLs(t *testing.T) {
	for in, want := range map[string]string{
		"got https://cdn.example/v/a.m3u8?sig=key&t=1 (dir=/tmp)": "got https://cdn.example/v/a.m3u8?... (dir=/tmp)",
		`HTTP 403: "https://user:pass@cdn.example/a.mp4"`:         `HTTP 403: "https://cdn.example/a.mp4"`,
		"https://example.com/watch#access=key":                    "https://example.com/watch?...",
		"no address here, only a question?":                       "no address here, only a question?",
	} {
		if got := redactURLs(in); got != want {
			t.Errorf("redactURLs(%q) = %q, want %q", in, got, want)
		}
	}
}
