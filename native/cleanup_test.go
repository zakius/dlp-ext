package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStaleCleanupKeepsForeignAndFreshFolders(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	t.Setenv("TMP", tmp) // Windows
	stale, err := writePagePlugin("https://site.invalid/", "", "<html>")
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := writePagePlugin("https://site.invalid/", "", "<html>")
	if err != nil {
		t.Fatal(err)
	}
	foreign := filepath.Join(tmp, "ytdlp-page-notes")
	if err := os.Mkdir(foreign, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-48 * time.Hour)
	for _, dir := range []string{stale, foreign} {
		if err := os.Chtimes(dir, old, old); err != nil {
			t.Fatal(err)
		}
	}

	removeStaleJobFiles()

	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Errorf("the stale page copy is still there (%v)", err)
	}
	for _, dir := range []string{fresh, foreign} {
		if _, err := os.Stat(dir); err != nil {
			t.Errorf("removed %s", dir)
		}
	}
}
