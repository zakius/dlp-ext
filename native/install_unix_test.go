//go:build !windows

package main

import "testing"

func TestParseXDGDownloadDir(t *testing.T) {
	sample := `# Comment
XDG_DESKTOP_DIR="$HOME/Pulpit"
XDG_DOWNLOAD_DIR="$HOME/Pobrane"
`
	if got := parseXDGDownloadDir(sample, "/home/mama"); got != "/home/mama/Pobrane" {
		t.Fatalf("got %q, want /home/mama/Pobrane", got)
	}
}
