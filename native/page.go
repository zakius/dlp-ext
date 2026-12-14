package main

import (
	_ "embed"
	"encoding/json"
	"os"
	"path/filepath"
)

//go:embed page_plugin.py
var pagePluginSource []byte

// writePagePlugin puts page_plugin.py and the browser's copy of the page (fetched from pageURL,
// ending up at finalURL after redirects) into a new directory of their own, laid out for
// `--plugin-dirs <dir>`. A spare runs one job and a cold start is one process, so each job loads
// its own page. The caller removes the directory when the job ends.
func writePagePlugin(pageURL, finalURL, html string) (string, error) {
	dir, err := os.MkdirTemp("", "ytdlp-page-*")
	if err != nil {
		return "", err
	}
	extractorDir := filepath.Join(dir, "ytdlp_connector_page", "yt_dlp_plugins", "extractor")
	if finalURL == "" {
		finalURL = pageURL
	}
	page, err := json.Marshal(map[string]string{"url": pageURL, "finalUrl": finalURL, "html": html})
	if err == nil {
		err = os.MkdirAll(extractorDir, 0o700)
	}
	if err == nil {
		err = os.WriteFile(filepath.Join(extractorDir, "ytdlp_connector_page.py"), pagePluginSource, 0o600)
	}
	if err == nil {
		err = os.WriteFile(filepath.Join(extractorDir, "page.json"), page, 0o600)
	}
	if err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	return dir, nil
}
