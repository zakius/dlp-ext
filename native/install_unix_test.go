//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseXDGDownloadDir(t *testing.T) {
	sample := `# Comment
XDG_DESKTOP_DIR="$HOME/Pulpit"
XDG_DOWNLOAD_DIR="$HOME/Pobrane"
`
	if got := parseXDGDownloadDir(sample, "/home/mama"); got != "/home/mama/Pobrane" {
		t.Fatalf("got %q, want /home/mama/Pobrane", got)
	}
}

func TestChromiumHostDirsFindBrowserForks(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	cfg := filepath.Join(home, ".config")
	for _, dir := range []string{"oganesson/Default", "Vendor/Fork/Default", "SomeElectronApp"} {
		if err := os.MkdirAll(filepath.Join(cfg, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{"oganesson", "Vendor/Fork", "SomeElectronApp"} {
		if err := os.WriteFile(filepath.Join(cfg, dir, "Local State"), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got := strings.Join(getChromiumHostDirs(), "\n")
	for _, want := range []string{"google-chrome", "oganesson", "Vendor/Fork"} {
		if !strings.Contains(got, filepath.Join(cfg, want, "NativeMessagingHosts")) {
			t.Errorf("missing %s in:\n%s", want, got)
		}
	}
	if strings.Contains(got, "SomeElectronApp") {
		t.Errorf("an Electron app is no browser:\n%s", got)
	}
}
