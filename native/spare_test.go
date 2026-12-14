package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// fakeYtdlp acts like yt-dlp for the connector: one progress line and a file line. Started as a
// spare it first does the spare handshake. FAKE_SPARE=noready fails like a yt-dlp without
// --plugin-dirs; FAKE_SPARE=hang never gets ready; FAKE_SPARE=die exits after reading the job.
// Each run appends "spare" or "cold" to FAKE_YTDLP_LOG.
const fakeYtdlp = `#!/bin/sh
if [ "$YTDLP_CONNECTOR_SPARE" = 1 ]; then
	if [ "$FAKE_SPARE" = noready ]; then echo "yt-dlp: error: no such option: --plugin-dirs" >&2; exit 2; fi
	if [ "$FAKE_SPARE" = hang ]; then exec sleep 600; fi
	echo "YTDLP_SPARE|ready"
	IFS= read -r job || exit 0
	if [ "$FAKE_SPARE" = die ]; then exit 3; fi
	echo "YTDLP_SPARE|accept"
	echo spare >> "$FAKE_YTDLP_LOG"
else
	echo cold >> "$FAKE_YTDLP_LOG"
fi
echo 'YTDLP_PROG|100.0%|1.00MiB/s|00:00|"t"'
echo 'YTDLP_FILE|"/tmp/t.mp4"'
`

type testHost struct {
	m    *DownloadManager
	msgs chan map[string]any
	dir  string
}

// newTestHost runs a DownloadManager whose messages arrive on msgs, with the home and config
// dirs in a temp dir so the log and the spare plugin stay out of the real ones.
func newTestHost(t *testing.T) *testHost {
	t.Helper()
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, "config"))
	t.Setenv("USERPROFILE", tmp)
	t.Setenv("APPDATA", filepath.Join(tmp, "config"))
	t.Setenv("LOCALAPPDATA", filepath.Join(tmp, "local"))
	r, w := io.Pipe()
	h := &testHost{m: NewDownloadManager(NewProtocol(nil, w)), msgs: make(chan map[string]any, 100), dir: filepath.Join(tmp, "dl")}
	go func() {
		for {
			var n uint32
			if binary.Read(r, binary.LittleEndian, &n) != nil {
				return
			}
			buf := make([]byte, n)
			if _, err := io.ReadFull(r, buf); err != nil {
				return
			}
			var msg map[string]any
			_ = json.Unmarshal(buf, &msg)
			h.msgs <- msg
		}
	}()
	t.Cleanup(func() {
		h.m.Close()
		_ = w.Close()
	})
	return h
}

// waitSpare waits for a spare other than not to finish its handshake (ready or failed).
func (h *testHost) waitSpare(t *testing.T, not *spare) *spare {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		h.m.spares.mu.Lock()
		s := h.m.spares.current
		h.m.spares.mu.Unlock()
		if s != nil && s != not {
			select {
			case <-s.handshake:
				return s
			case <-time.After(30 * time.Second):
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("spare did not start")
	return nil
}

func (h *testHost) download(t *testing.T, ytdlp, url, id string) map[string]any {
	t.Helper()
	return h.run(t, &IncomingMessage{Type: "download", ID: id, URL: url, YtdlpPath: ytdlp})
}

// run starts req, downloading into the host's dir, and waits for its outcome.
func (h *testHost) run(t *testing.T, req *IncomingMessage) map[string]any {
	t.Helper()
	req.DownloadDir = h.dir
	h.m.Start(context.Background(), req)
	for {
		select {
		case msg := <-h.msgs:
			if msg["id"] == req.ID && (msg["type"] == "download_complete" || msg["type"] == "download_error") {
				return msg
			}
		case <-time.After(60 * time.Second):
			t.Fatal("download did not finish")
		}
	}
}

func writeFakeYtdlp(t *testing.T, mode string) (bin, log string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake yt-dlp is a shell script")
	}
	dir := t.TempDir()
	bin = filepath.Join(dir, "yt-dlp")
	log = filepath.Join(dir, "runs.log")
	if err := os.WriteFile(bin, []byte(fakeYtdlp), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_SPARE", mode)
	t.Setenv("FAKE_YTDLP_LOG", log)
	return bin, log
}

func readRuns(t *testing.T, log string) string {
	t.Helper()
	b, _ := os.ReadFile(log)
	return strings.Join(strings.Fields(string(b)), " ")
}

func TestDownloadRunsInWarmSpare(t *testing.T) {
	bin, log := writeFakeYtdlp(t, "")
	h := newTestHost(t)
	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	h.waitSpare(t, nil)

	if msg := h.download(t, bin, "http://127.0.0.1:1/a.mp4", "a"); msg["type"] != "download_complete" || msg["filepath"] != "/tmp/t.mp4" {
		t.Fatalf("got %v", msg)
	}
	if runs := readRuns(t, log); runs != "spare" {
		t.Fatalf("runs = %q, want the download in the spare", runs)
	}
	// Taking the spare starts the next one.
	if s := h.waitSpare(t, nil); !s.ready {
		t.Fatal("replacement spare not ready")
	}
}

func TestSpareDyingBeforeAcceptFallsBackToColdStart(t *testing.T) {
	bin, log := writeFakeYtdlp(t, "die")
	h := newTestHost(t)
	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	h.waitSpare(t, nil)

	if msg := h.download(t, bin, "http://127.0.0.1:1/a.mp4", "a"); msg["type"] != "download_complete" {
		t.Fatalf("got %v", msg)
	}
	if runs := readRuns(t, log); runs != "cold" {
		t.Fatalf("runs = %q, want one cold run", runs)
	}
}

func TestBuildWithoutSpareSupportIsNotRetried(t *testing.T) {
	bin, log := writeFakeYtdlp(t, "noready")
	h := newTestHost(t)
	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		h.m.spares.mu.Lock()
		failed := len(h.m.spares.failed)
		h.m.spares.mu.Unlock()
		if failed == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("failed spare not recorded")
		}
	}
	if msg := h.download(t, bin, "http://127.0.0.1:1/a.mp4", "a"); msg["type"] != "download_complete" {
		t.Fatalf("got %v", msg)
	}
	if runs := readRuns(t, log); runs != "cold" {
		t.Fatalf("runs = %q", runs)
	}
	time.Sleep(100 * time.Millisecond)
	h.m.spares.mu.Lock()
	defer h.m.spares.mu.Unlock()
	if h.m.spares.current != nil {
		t.Fatal("started another spare for a build that can't run one")
	}
}

func TestHungSpareIsKilledAndNotRetried(t *testing.T) {
	bin, log := writeFakeYtdlp(t, "hang")
	h := newTestHost(t)
	h.m.spares.readyTimeout = 200 * time.Millisecond
	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	if s := h.waitSpare(t, nil); s.ready {
		t.Fatal("hung spare reported ready")
	}
	if msg := h.download(t, bin, "http://127.0.0.1:1/a.mp4", "a"); msg["type"] != "download_complete" {
		t.Fatalf("got %v", msg)
	}
	if runs := readRuns(t, log); runs != "cold" {
		t.Fatalf("runs = %q, want one cold run", runs)
	}
	time.Sleep(100 * time.Millisecond)
	h.m.spares.mu.Lock()
	defer h.m.spares.mu.Unlock()
	if h.m.spares.current != nil || len(h.m.spares.failed) != 1 {
		t.Fatalf("current = %v, failed = %v: want the hung build marked failed", h.m.spares.current, h.m.spares.failed)
	}
}

// An idle spare must exit by itself when the connector closes: a PyInstaller build that is
// killed leaves its unpacked files behind.
func TestClosedSpareExitsOnItsOwn(t *testing.T) {
	bin, _ := writeFakeYtdlp(t, "")
	h := newTestHost(t)
	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	s := h.waitSpare(t, nil)
	h.m.Close()
	if st := s.cmd.ProcessState; st == nil || !st.Success() {
		t.Fatalf("spare after Close: %v, want a clean exit", st)
	}
}

func TestSpareOfReplacedYtdlpIsNotUsed(t *testing.T) {
	bin, log := writeFakeYtdlp(t, "")
	h := newTestHost(t)
	h.m.WarmSpare(context.Background(), DetectToolsFast(bin))
	old := h.waitSpare(t, nil)
	later := time.Now().Add(time.Hour).Truncate(time.Second)
	if err := os.Chtimes(bin, later, later); err != nil { // as `yt-dlp --update` would
		t.Fatal(err)
	}

	if msg := h.download(t, bin, "http://127.0.0.1:1/a.mp4", "a"); msg["type"] != "download_complete" {
		t.Fatalf("got %v", msg)
	}
	if runs := readRuns(t, log); runs != "cold" {
		t.Fatalf("runs = %q, want a cold run", runs)
	}
	if s := h.waitSpare(t, old); !s.key.modTime.Equal(later) {
		t.Fatal("spare was not replaced for the new build")
	}
}

// TestRealYtdlpSpare runs a download through a warm spare of a real yt-dlp (set YTDLP_TEST_BIN,
// or have yt-dlp on PATH). It checks that the job honors the user's config file, plugins (loaded
// once, by the job) and the options of a wrapper script set as the yt-dlp path, as a fresh
// yt-dlp would.
func TestRealYtdlpSpare(t *testing.T) {
	bin := os.Getenv("YTDLP_TEST_BIN")
	if bin == "" {
		var err error
		if bin, err = exec.LookPath("yt-dlp"); err != nil {
			t.Skip("no yt-dlp on PATH and YTDLP_TEST_BIN unset")
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(make([]byte, 64<<10))
	}))
	defer srv.Close()

	h := newTestHost(t)
	cfg := filepath.Join(os.Getenv("XDG_CONFIG_HOME"), "yt-dlp")
	marker := filepath.Join(t.TempDir(), "plugin-loaded")
	plugin := filepath.Join(cfg, "plugins", "markerpkg", "yt_dlp_plugins", "extractor", "marker.py")
	if err := os.MkdirAll(filepath.Dir(plugin), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(plugin, []byte("open("+strconvQuote(marker)+", 'a').write('x')\n"), 0o644)
	_ = os.WriteFile(filepath.Join(cfg, "config"), []byte("--write-info-json\n--no-update\n"), 0o644)

	run := bin
	wrapperMarker := filepath.Join(t.TempDir(), "wrapper-option")
	if runtime.GOOS != "windows" {
		run = filepath.Join(t.TempDir(), "yt-dlp-wrapper")
		script := "#!/bin/sh\nexec " + shellQuote(bin) + " --exec " + shellQuote("touch "+shellQuote(wrapperMarker)) + " \"$@\"\n"
		if err := os.WriteFile(run, []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	h.m.WarmSpare(context.Background(), DetectToolsFast(run))
	if s := h.waitSpare(t, nil); !s.ready {
		t.Fatal("real yt-dlp spare did not get ready")
	}
	msg := h.download(t, run, srv.URL+"/clip.mp4", "real")
	if msg["type"] != "download_complete" {
		t.Fatalf("got %v", msg)
	}
	logText, _ := os.ReadFile(getLogFilePath())
	if !strings.Contains(string(logText), "Download real runs in the warm yt-dlp") {
		t.Fatalf("download did not use the spare; log:\n%s", logText)
	}
	if _, err := os.Stat(msg["filepath"].(string)); err != nil {
		t.Fatalf("downloaded file: %v", err)
	}
	if infos, _ := filepath.Glob(filepath.Join(h.dir, "*.info.json")); len(infos) != 1 {
		t.Fatalf("user config not honored: info.json files %v", infos)
	}
	if loads, _ := os.ReadFile(marker); string(loads) != "x" {
		t.Fatalf("user plugin loaded %d times, want once", len(loads))
	}
	if runtime.GOOS != "windows" {
		if _, err := os.Stat(wrapperMarker); err != nil {
			t.Fatalf("wrapper's --exec option not honored: %v", err)
		}
	}
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func strconvQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
