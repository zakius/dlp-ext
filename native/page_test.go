package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestRealYtdlpUsesBrowserPage downloads from a page the server refuses to yt-dlp, as one behind
// a login would, through a warm spare and through a cold start. The browser's copy of the page,
// sent along with the download, holds a signed media URL, which needs no cookies.
func TestRealYtdlpUsesBrowserPage(t *testing.T) {
	bin := os.Getenv("YTDLP_TEST_BIN")
	if bin == "" {
		var err error
		if bin, err = exec.LookPath("yt-dlp"); err != nil {
			t.Skip("no yt-dlp on PATH and YTDLP_TEST_BIN unset")
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/media/clip.mp4" && r.URL.Query().Get("token") == "signed" {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(make([]byte, 64<<10))
			return
		}
		http.Error(w, "log in first", http.StatusForbidden)
	}))
	defer srv.Close()
	pageHTML := `<html><head><title>Members clip</title></head><body>
<video controls><source src="/media/clip.mp4?token=signed&amp;expires=1" type="video/mp4"></video>
</body></html>`

	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	h := newTestHost(t)

	// Without the page, yt-dlp gets the 403 it would get on a site that wants cookies.
	if msg := h.download(t, bin, srv.URL+"/watch/1", "no-page"); msg["type"] != "download_error" {
		t.Fatalf("without the page: got %v", msg)
	}

	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	if s := h.waitSpare(t, nil); !s.ready {
		t.Fatal("real yt-dlp spare did not get ready")
	}
	for _, id := range []string{"spare", "cold", "redirected"} {
		pageURL := srv.URL + "/watch/" + id + "#t=10"
		finalURL := ""
		if id == "redirected" {
			finalURL = srv.URL + "/watch/" + id + "/"
		}
		msg := h.run(t, &IncomingMessage{Type: "download", ID: id, URL: pageURL, PageURL: finalURL, YtdlpPath: bin, PageHTML: pageHTML})
		if msg["type"] != "download_complete" {
			t.Fatalf("%s: got %v", id, msg)
		}
		if _, err := os.Stat(msg["filepath"].(string)); err != nil {
			t.Fatalf("%s: downloaded file: %v", id, err)
		}
		// Closing the pool leaves no spare for the next download, which then starts cold.
		h.m.spares.Close()
	}
	logText, _ := os.ReadFile(getLogFilePath())
	if !strings.Contains(string(logText), "Download spare runs in the warm yt-dlp") ||
		strings.Contains(string(logText), "Download cold runs in the warm yt-dlp") {
		t.Fatalf("expected one spare and one cold download; log:\n%s", logText)
	}
	// A job removes its files right after reporting its outcome.
	var left []string
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if left, _ = filepath.Glob(filepath.Join(tmp, "ytdlp-page-*")); len(left) == 0 {
			break
		}
	}
	if len(left) != 0 {
		t.Fatalf("page copies left behind: %v", left)
	}
}

// TestRealYtdlpMediaWithBrowserHeaders downloads a bare media URL the way the extension sends
// one its player requested: with the browser's headers that can't carry a login, which the server
// checks, and the page's title, which the URL lacks.
func TestRealYtdlpMediaWithBrowserHeaders(t *testing.T) {
	bin := os.Getenv("YTDLP_TEST_BIN")
	if bin == "" {
		var err error
		if bin, err = exec.LookPath("yt-dlp"); err != nil {
			t.Skip("no yt-dlp on PATH and YTDLP_TEST_BIN unset")
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Referer") != "https://site.invalid/" || r.Header.Get("Accept-Language") != "pl" ||
			r.Header.Get("X-Access") != "" || r.Header.Get("Authorization") != "" {
			http.Error(w, "hotlinking", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(make([]byte, 64<<10))
	}))
	defer srv.Close()

	h := newTestHost(t)
	// yt-dlp reads a bare word as a field name, and a trailing backslash escapes what follows.
	for i, title := range []string{`Odc. 5: 100% "Łódź" [1]`, "Vimeo", `foo\`} {
		msg := h.run(t, &IncomingMessage{
			Type: "download", ID: "media" + strconv.Itoa(i), URL: srv.URL + "/v/stream.mp4?sig=" + strconv.Itoa(i) + "&host=cdn.example.net", YtdlpPath: bin,
			Headers: map[string]string{"Referer": "https://site.invalid/watch/1?key=private", "Accept-Language": "pl",
				"X-Access": "login", "Authorization": "Bearer login"},
			Title: title,
		})
		if msg["type"] != "download_complete" {
			t.Fatalf("%q: got %v", title, msg)
		}
		if got := msg["title"]; got != title {
			t.Fatalf("title %q came back as %q", title, got)
		}
		// Named after the file, not its query.
		if name := filepath.Base(msg["filepath"].(string)); !strings.HasSuffix(name, " - stream.mp4") {
			t.Fatalf("file name %q", name)
		}
	}
}
