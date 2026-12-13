package main

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// A fresh yt-dlp spends about 0.5 s importing Python and compiling extractor regexes before a
// download starts. The connector keeps one yt-dlp process that has already done that (a spare,
// see spare_plugin.py) and hands it the next download. Each spare runs one download and exits,
// so downloads never share yt-dlp state; the cost is one idle yt-dlp process (about 70 MB)
// while the browser keeps the connector running.

//go:embed spare_plugin.py
var sparePluginSource []byte

const (
	spareReadyLine  = "YTDLP_SPARE|ready"
	spareAcceptLine = "YTDLP_SPARE|accept"
)

// spareKey identifies the yt-dlp build a spare runs. A changed size or mtime means yt-dlp was
// updated or replaced since the spare started, and the spare must not be used.
type spareKey struct {
	path    string
	size    int64
	modTime time.Time
}

func makeSpareKey(ytdlpPath string) (spareKey, bool) {
	info, err := os.Stat(ytdlpPath)
	if err != nil {
		return spareKey{}, false
	}
	return spareKey{path: ytdlpPath, size: info.Size(), modTime: info.ModTime()}, true
}

type spare struct {
	key       spareKey
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	stdout    *bufio.Reader
	stderr    io.ReadCloser
	handshake chan struct{} // closed once the ready line arrived or the process ended before it
	ready     bool          // written before handshake is closed
	discarded bool          // guarded by sparePool.mu
}

type sparePool struct {
	mu      sync.Mutex
	current *spare
	failed  map[spareKey]bool // builds whose spare never got ready, e.g. yt-dlp too old for --plugin-dirs
	closed  bool
}

func newSparePool() *sparePool {
	return &sparePool{failed: make(map[spareKey]bool)}
}

// Warm starts a spare for key unless one is already running for it or this build can't run one.
func (p *sparePool) Warm(ctx context.Context, key spareKey, ffmpegDir string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.failed[key] || (p.current != nil && p.current.key == key) {
		return
	}
	if p.current != nil {
		p.current.discard()
		p.current = nil
	}
	s, err := startSpare(ctx, key, ffmpegDir)
	if err != nil {
		LogWarn("Could not start a warm yt-dlp: %v", err)
		p.failed[key] = true
		return
	}
	p.current = s
	go p.watchHandshake(s)
}

func (p *sparePool) watchHandshake(s *spare) {
	for {
		line, err := s.stdout.ReadString('\n')
		if strings.TrimRight(line, "\r\n") == spareReadyLine {
			s.ready = true
			close(s.handshake)
			return
		}
		if err != nil {
			break
		}
	}
	close(s.handshake)
	stderr, _ := io.ReadAll(io.LimitReader(s.stderr, maxStderrBytes))
	_ = s.cmd.Wait()

	p.mu.Lock()
	defer p.mu.Unlock()
	if s.discarded {
		return
	}
	LogWarn("Warm yt-dlp exited before getting ready; downloads start yt-dlp directly: %s", strings.TrimSpace(decodeOSBytes(stderr)))
	p.failed[s.key] = true
	if p.current == s {
		p.current = nil
	}
}

// Take hands over the spare if it is ready and runs the build in key. The caller then owns it.
// A spare still warming up stays: starting yt-dlp directly is faster than waiting for it.
func (p *sparePool) Take(key spareKey) *spare {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.current
	if s == nil || s.key != key {
		return nil
	}
	select {
	case <-s.handshake:
	default:
		return nil
	}
	if !s.ready {
		return nil
	}
	p.current = nil
	return s
}

func (p *sparePool) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	if p.current != nil {
		p.current.discard()
		p.current = nil
	}
}

func startSpare(ctx context.Context, key spareKey, ffmpegDir string) (*spare, error) {
	pluginDir, err := writeSparePlugin()
	if err != nil {
		return nil, fmt.Errorf("write plugin: %w", err)
	}
	cmd := exec.CommandContext(ctx, key.path, "--ignore-config", "--plugin-dirs", pluginDir)
	cmd.Env = append(EnrichedEnv(), "YTDLP_CONNECTOR_SPARE=1", "YTDLP_CONNECTOR_FFMPEG_DIR="+ffmpegDir)
	configureChildCmd(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &spare{
		key:       key,
		cmd:       cmd,
		stdin:     stdin,
		stdout:    bufio.NewReader(stdout),
		stderr:    stderr,
		handshake: make(chan struct{}),
	}, nil
}

// writeSparePlugin puts spare_plugin.py where `--plugin-dirs <dir>` finds it:
// <dir>/<package>/yt_dlp_plugins/extractor/<module>.py.
func writeSparePlugin() (string, error) {
	root := filepath.Join(getStateDir(), "spare-plugin")
	path := filepath.Join(root, "ytdlp_connector", "yt_dlp_plugins", "extractor", "ytdlp_connector_spare.py")
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, sparePluginSource) {
		return root, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return "", err
	}
	// Another connector (a second browser profile) may write it at the same time: write a temp file and rename.
	tmp, err := os.CreateTemp(filepath.Dir(path), "spare-*.tmp")
	if err != nil {
		return "", err
	}
	_, werr := tmp.Write(sparePluginSource)
	cerr := tmp.Close()
	if werr == nil {
		werr = cerr
	}
	if werr == nil {
		werr = os.Rename(tmp.Name(), path)
	}
	if werr != nil {
		_ = os.Remove(tmp.Name())
		return "", werr
	}
	return root, nil
}

// start sends one download to the spare. It returns false when the spare died before accepting
// it; the spare is then reaped and the caller starts yt-dlp directly.
func (s *spare) start(cwd string, args []string) bool {
	job, err := json.Marshal(map[string]any{"cwd": cwd, "args": args})
	if err == nil {
		_, err = s.stdin.Write(append(job, '\n'))
	}
	_ = s.stdin.Close()
	if err == nil {
		line, rerr := s.stdout.ReadString('\n')
		if rerr == nil && strings.TrimRight(line, "\r\n") == spareAcceptLine {
			return true
		}
	}
	s.abandon()
	return false
}

// abandon kills a spare its owner won't use and waits for it to exit.
func (s *spare) abandon() {
	_ = s.stdin.Close()
	killProcessTree(s.cmd)
	_ = s.cmd.Wait()
}

// discard is abandon for a spare still in the pool (caller holds sparePool.mu): it doesn't block.
// A spare whose handshake failed is reaped by watchHandshake instead.
func (s *spare) discard() {
	s.discarded = true
	_ = s.stdin.Close()
	killProcessTree(s.cmd)
	go func() {
		<-s.handshake
		if s.ready {
			_ = s.cmd.Wait()
		}
	}()
}
