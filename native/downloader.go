package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	progressPrefix        = "YTDLP_PROG|"
	filePrefix            = "YTDLP_FILE|"
	titlePrefix           = "YTDLP_TITLE|"
	defaultOutputTemplate = "%(title)s%(uploader_id,channel,uploader& - {}|)s - %(id)s.%(ext)s"
	maxStderrBytes        = 32 << 10 // 32 KiB tail cap
)

// ParseArgs splits a command-line argument string respecting single/double
// quotes, backslash escapes, adjacent quoted segments (--flag="val"), and empty "".
func ParseArgs(input string) ([]string, error) {
	var args []string
	var cur strings.Builder
	inToken := false
	inSingle := false
	inDouble := false

	runes := []rune(input)
	for i := 0; i < len(runes); i++ {
		ch := runes[i]
		switch {
		case inSingle:
			if ch == '\'' {
				inSingle = false
			} else {
				cur.WriteRune(ch)
			}
		case inDouble:
			if ch == '\\' && i+1 < len(runes) {
				next := runes[i+1]
				if next == '"' || next == '\\' {
					cur.WriteRune(next)
					i++
					continue
				}
			}
			if ch == '"' {
				inDouble = false
			} else {
				cur.WriteRune(ch)
			}
		default:
			switch ch {
			case ' ', '\t', '\n', '\r':
				if inToken {
					args = append(args, cur.String())
					cur.Reset()
					inToken = false
				}
			case '\'':
				inSingle = true
				inToken = true
			case '"':
				inDouble = true
				inToken = true
			case '\\':
				if i+1 < len(runes) {
					i++
					cur.WriteRune(runes[i])
					inToken = true
				} else {
					cur.WriteRune(ch)
					inToken = true
				}
			default:
				cur.WriteRune(ch)
				inToken = true
			}
		}
	}

	if inSingle || inDouble {
		return nil, errors.New("unterminated quote in custom arguments")
	}
	if inToken {
		args = append(args, cur.String())
	}
	return args, nil
}

// ProgressUpdate represents a parsed structured progress line from yt-dlp.
type ProgressUpdate struct {
	Percent float64
	Speed   string
	ETA     string
	Title   string
}

// unquoteJSONString decodes a JSON-encoded string (e.g. from yt-dlp's %(title)j)
// into a normal Go UTF-8 string, falling back to trimmed raw text if not JSON.
func unquoteJSONString(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var out string
		if err := json.Unmarshal([]byte(s), &out); err == nil {
			return strings.TrimSpace(out)
		}
	}
	return s
}

// ParseProgressLine parses lines emitted by our --progress-template.
func ParseProgressLine(line string) (ProgressUpdate, bool) {
	if !strings.HasPrefix(line, progressPrefix) {
		return ProgressUpdate{}, false
	}
	rest := line[len(progressPrefix):]
	parts := strings.SplitN(rest, "|", 4)
	if len(parts) < 4 {
		return ProgressUpdate{}, false
	}

	pctStr := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(parts[0]), "%"))
	pct, err := strconv.ParseFloat(pctStr, 64)
	if err != nil {
		pct = 0
	}
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}

	cleanField := func(s string) string {
		s = strings.TrimSpace(s)
		if s == "NA" || s == "N/A" || s == "Unknown" || s == "null" {
			return ""
		}
		return s
	}

	return ProgressUpdate{
		Percent: pct,
		Speed:   cleanField(parts[1]),
		ETA:     cleanField(parts[2]),
		Title:   cleanField(unquoteJSONString(parts[3])),
	}, true
}

// scanLinesCR splits on either \r or \n so progress updates using carriage returns are never dropped.
func scanLinesCR(data []byte, atEOF bool) (advance int, token []byte, err error) {
	if atEOF && len(data) == 0 {
		return 0, nil, nil
	}
	for i, b := range data {
		if b == '\n' || b == '\r' {
			adv := i + 1
			if b == '\r' && i+1 < len(data) && data[i+1] == '\n' {
				adv++
			}
			return adv, data[:i], nil
		}
	}
	if atEOF {
		return len(data), data, nil
	}
	return 0, nil, nil
}

type tailBuffer struct {
	buf bytes.Buffer
	max int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.buf.Write(p)
	if t.buf.Len() > t.max {
		excess := t.buf.Len() - t.max
		t.buf.Next(excess)
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	return strings.TrimSpace(t.buf.String())
}

type DownloadJob struct {
	ID        string
	URL       string
	Title     string
	mu        sync.Mutex
	cmd       *exec.Cmd
	cancel    context.CancelFunc
	cancelled atomic.Bool
}

// setCmd records the yt-dlp process so Cancel can kill it, and reports whether the job was already cancelled.
func (j *DownloadJob) setCmd(cmd *exec.Cmd) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.cmd = cmd
	return j.cancelled.Load()
}

type DownloadManager struct {
	proto   *Protocol
	mu      sync.Mutex
	jobs    map[string]*DownloadJob
	running sync.WaitGroup // runJob goroutines, so Close can let them remove their files
	spares  *sparePool
}

func NewDownloadManager(proto *Protocol) *DownloadManager {
	return &DownloadManager{
		proto:  proto,
		jobs:   make(map[string]*DownloadJob),
		spares: newSparePool(),
	}
}

// WarmSpare starts a warm yt-dlp for the next download, in the background.
func (m *DownloadManager) WarmSpare(ctx context.Context, tools ToolsStatus) {
	if !tools.Ytdlp.Found {
		return
	}
	key, ok := makeSpareKey(tools.Ytdlp.Path)
	if !ok {
		return
	}
	go m.spares.Warm(ctx, key, spareFfmpegDir(tools))
}

// spareFfmpegDir is the --ffmpeg-location buildYtdlpArgs passes by default.
func spareFfmpegDir(tools ToolsStatus) string {
	if !tools.Ffmpeg.Found {
		return ""
	}
	return filepath.Dir(tools.Ffmpeg.Path)
}

func defaultDownloadDir() string {
	if dir := detectPlatformDownloadDir(); dir != "" {
		return dir
	}
	return filepath.Join(getHomeDir(), "Downloads")
}

func validateURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("unsupported URL scheme %q (only http/https supported)", u.Scheme)
	}
	if u.Host == "" {
		return errors.New("URL is missing a host")
	}
	return nil
}

func hasFlag(args []string, flag string) bool {
	for _, a := range args {
		if a == flag || strings.HasPrefix(a, flag+"=") {
			return true
		}
	}
	return false
}

func hasAnyFlag(args []string, flags ...string) bool {
	for _, f := range flags {
		if hasFlag(args, f) {
			return true
		}
	}
	return false
}

// IsAccessError returns true when yt-dlp stderr indicates an auth, age-gate,
// private/members-only, or bot-check failure that cookies may resolve.
func IsAccessError(stderr string) bool {
	lower := strings.ToLower(stderr)
	needles := []string{
		"sign in to confirm",
		"sign in to view",
		"private video",
		"members-only",
		"join this channel",
		"registered users",
		"requires authentication",
		"login required",
		"must be logged in",
		"use --cookies",
		"http error 401",
		"http error 403",
		"confirm you're not a bot",
		"confirm you’re not a bot",
	}
	for _, n := range needles {
		if strings.Contains(lower, n) {
			return true
		}
	}
	return false
}

// IsLocalError returns true when yt-dlp failed on this machine's side (disk, post-processing,
// no network) rather than on getting to the media, so another way to the media can't help.
func IsLocalError(stderr string) bool {
	lower := strings.ToLower(stderr)
	needles := []string{
		"postprocessing:",
		"no space left",
		"errno 28",
		"permission denied",
		"read-only file system",
		"network is unreachable",
		"temporary failure in name resolution",
	}
	for _, n := range needles {
		if strings.Contains(lower, n) {
			return true
		}
	}
	return false
}

// The browser headers yt-dlp may get: those known to carry no login, since yt-dlp sends them to
// every host and only the cookie setting may give it credentials. The extension's
// fallbacks.js has the same list; the connector makes sure.
var sentHeaders = regexp.MustCompile(`^(accept|accept-language|origin|referer|user-agent|sec-ch-ua[a-z-]*|sec-fetch-[a-z]+)$`)

// originOf returns only the site of a URL: its path and query may be private.
func originOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host + "/"
}

// removeStaleJobFiles removes cookie, page and media files that a connector killed mid-job left
// behind. Only old ones: another browser's connector may be running a job with its own right now.
func removeStaleJobFiles() {
	paths, _ := filepath.Glob(filepath.Join(os.TempDir(), "ytdlp-cookies-*.txt"))
	pairs, _ := filepath.Glob(filepath.Join(os.TempDir(), "ytdlp-media-*.json"))
	for _, pair := range pairs {
		// Only files: RemoveAll below would empty another tool's folder of that name.
		if info, err := os.Lstat(pair); err == nil && info.Mode().IsRegular() && time.Since(info.ModTime()) > 24*time.Hour {
			_ = os.Remove(pair)
		}
	}
	// Only folders laid out by writePagePlugin: another tool's may have the same prefix.
	plugins, _ := filepath.Glob(filepath.Join(os.TempDir(), "ytdlp-page-*", "ytdlp_connector_page"))
	for _, plugin := range plugins {
		paths = append(paths, filepath.Dir(plugin))
	}
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) > 24*time.Hour {
			_ = os.RemoveAll(path)
		}
	}
}

func removeAll(paths []string) {
	for _, path := range paths {
		_ = os.RemoveAll(path)
	}
}

func writeTempCookieFile(content string) (string, error) {
	f, err := os.CreateTemp("", "ytdlp-cookies-*.txt")
	if err != nil {
		return "", err
	}
	name := f.Name()
	_ = os.Chmod(name, 0o600)
	if _, err := f.WriteString(content); err != nil {
		f.Close()
		_ = os.Remove(name)
		return "", err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}

func isPostProcessingLine(line string) bool {
	trimmed := strings.TrimSpace(line)
	for _, prefix := range []string{"[Merger]", "[ExtractAudio]", "[Fixup", "[VideoConvertor]", "[Metadata]", "[EmbedThumbnail]"} {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

// ParseAlreadyDownloaded detects yt-dlp's "[download] <path> has already been downloaded"
// (and "... has already been downloaded and merged") lines.
func ParseAlreadyDownloaded(line string) (string, bool) {
	const prefix = "[download] "
	const marker = " has already been downloaded"
	trimmed := strings.TrimSpace(line)
	if idx := strings.Index(trimmed, marker); idx != -1 {
		p := trimmed[:idx]
		p = strings.TrimPrefix(p, prefix)
		return strings.TrimSpace(p), true
	}
	return "", false
}

func (m *DownloadManager) ActiveIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	ids := make([]string, 0, len(m.jobs))
	for id := range m.jobs {
		ids = append(ids, id)
	}
	return ids
}

func (m *DownloadManager) Start(parentCtx context.Context, req *IncomingMessage) {
	id := req.ID
	if id == "" {
		id = fmt.Sprintf("dl-%d", len(m.jobs)+1)
	}

	urls := []string{req.URL}
	if req.AudioURL != "" {
		urls = append(urls, req.AudioURL)
	}
	for _, u := range urls {
		if err := validateURL(u); err != nil {
			_ = m.proto.Send(map[string]any{
				"type":  "download_error",
				"id":    id,
				"code":  "invalid_url",
				"error": err.Error(),
			})
			return
		}
	}

	ytBin := strings.TrimSpace(req.YtdlpPath)
	if ytBin == "" {
		ytBin = "yt-dlp"
	}
	resolvedYtdlp, ok := FindExecutable(ytBin)
	if !ok {
		_ = m.proto.Send(map[string]any{
			"type":  "download_error",
			"id":    id,
			"code":  "ytdlp_not_found",
			"error": fmt.Sprintf("yt-dlp executable not found (%s).", ytBin),
		})
		return
	}

	downloadDir := strings.TrimSpace(req.DownloadDir)
	if downloadDir == "" {
		downloadDir = defaultDownloadDir()
	} else {
		downloadDir = expandTilde(downloadDir)
	}
	if err := os.MkdirAll(downloadDir, 0o755); err != nil {
		_ = m.proto.Send(map[string]any{
			"type":  "download_error",
			"id":    id,
			"code":  "dir_error",
			"error": err.Error(),
		})
		return
	}

	var customArgs []string
	if strings.TrimSpace(req.YtdlpArgs) != "" {
		var err error
		customArgs, err = ParseArgs(req.YtdlpArgs)
		if err != nil {
			_ = m.proto.Send(map[string]any{
				"type":  "download_error",
				"id":    id,
				"code":  "bad_args",
				"error": err.Error(),
			})
			return
		}
	}

	var cookieFile string
	if strings.TrimSpace(req.Cookies) != "" {
		var err error
		cookieFile, err = writeTempCookieFile(req.Cookies)
		if err != nil {
			_ = m.proto.Send(map[string]any{
				"type":  "download_error",
				"id":    id,
				"error": fmt.Sprintf("failed to write temporary cookie file: %v", err),
			})
			return
		}
	}

	// Without the browser's copy of the page yt-dlp just fetches the page itself.
	var pagePluginDir string
	if req.PageHTML != "" {
		var err error
		if pagePluginDir, err = writePagePlugin(req.URL, req.PageURL, req.PageHTML); err != nil {
			LogWarn("Download %s fetches the page itself: cannot write the browser's copy: %v", id, err)
		}
	}
	tools := DetectToolsFast(resolvedYtdlp)
	var mediaPair string
	if req.AudioURL != "" {
		if !tools.Ffmpeg.Found {
			LogWarn("Download %s gets the picture without its sound: merging them needs ffmpeg", id)
		} else {
			var err error
			if mediaPair, err = writeMediaPair(req.URL, req.AudioURL, req.Title); err != nil {
				LogWarn("Download %s gets the picture without its sound: %v", id, err)
			}
		}
	}
	// Files that hold this job's cookies, page or media pair; removed when the job ends.
	var jobFiles []string
	for _, path := range []string{cookieFile, pagePluginDir, mediaPair} {
		if path != "" {
			jobFiles = append(jobFiles, path)
		}
	}

	args := buildYtdlpArgs(ytdlpJob{
		Preset:        req.Preset,
		DownloadDir:   downloadDir,
		CustomArgs:    customArgs,
		Tools:         tools,
		CookieFile:    cookieFile,
		PagePluginDir: pagePluginDir,
		MediaPair:     mediaPair,
		Headers:       req.Headers,
		Title:         req.Title,
		Playlist:      req.Playlist,
		URL:           req.URL,
	})

	ctx, cancel := context.WithCancel(parentCtx)
	job := &DownloadJob{
		ID:     id,
		URL:    req.URL,
		cancel: cancel,
	}

	m.mu.Lock()
	if _, exists := m.jobs[id]; exists {
		m.mu.Unlock()
		cancel()
		removeAll(jobFiles)
		_ = m.proto.Send(map[string]any{
			"type":  "download_error",
			"id":    id,
			"error": "A download with this ID is already running.",
		})
		return
	}
	m.jobs[id] = job
	m.mu.Unlock()

	var sp *spare
	if key, ok := makeSpareKey(resolvedYtdlp); ok {
		sp = m.spares.Take(key)
		go m.spares.Warm(parentCtx, key, spareFfmpegDir(tools))
	}
	m.running.Add(1)
	go m.runJob(ctx, job, resolvedYtdlp, downloadDir, args, jobFiles, sp)
}

// ytdlpJob is what one yt-dlp run gets from the connector, apart from the yt-dlp binary.
type ytdlpJob struct {
	Preset, DownloadDir string
	CustomArgs          []string // the user's own options, from settings
	Tools               ToolsStatus
	CookieFile          string            // cookies exported from the browser, if any
	PagePluginDir       string            // the browser's copy of the page, see page.go
	MediaPair           string            // an info JSON to download instead of URL, see media.go
	Headers             map[string]string // the browser's headers, sent on every request
	Title               string            // for a bare media URL, which has no title of its own
	Playlist            bool
	URL                 string
}

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

func buildYtdlpArgs(j ytdlpJob) []string {
	preset, downloadDir, customArgs, tools := j.Preset, j.DownloadDir, j.CustomArgs, j.Tools
	args := []string{
		"--no-quiet",
		"--no-simulate",
		"--newline",
		"--progress",
		"--no-colors",
		"--progress-template", "download:" + progressPrefix + "%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.title)j",
		"--print", "pre_process:" + titlePrefix + "%(title)j",
		"--print", "after_move:" + filePrefix + "%(filepath)j",
		"-P", downloadDir,
	}

	if !hasAnyFlag(customArgs, "-o", "--output") {
		args = append(args, "-o", defaultOutputTemplate)
	}
	if !hasAnyFlag(customArgs, "--trim-filenames") {
		args = append(args, "--trim-filenames", "180")
	}
	if !hasAnyFlag(customArgs, "--no-playlist", "--yes-playlist") {
		if j.Playlist {
			args = append(args, "--yes-playlist")
		} else {
			args = append(args, "--no-playlist")
		}
	}

	switch preset {
	case "1080p":
		// The last choice is for a picture of unknown height and its sound, such as a captured pair.
		args = append(args, "-f", "bv*[height<=1080]+ba/b[height<=1080]/b/bv*[height<=?1080]+ba")
	case "audio":
		if tools.Ffmpeg.Found {
			args = append(args, "-x", "--audio-format", "mp3")
		} else {
			args = append(args, "-f", "ba/b")
		}
	case "custom":
		// Custom preset relies on user's customArgs below.
	default: // "best" or empty
		// Default yt-dlp best quality selection; no extra -f needed.
	}

	if len(customArgs) > 0 {
		args = append(args, customArgs...)
	}

	if j.CookieFile != "" && !hasAnyFlag(customArgs, "--cookies", "--cookies-from-browser") {
		args = append(args, "--cookies", j.CookieFile)
	}

	// After the user's arguments, so a --no-plugin-dirs there doesn't drop it.
	if j.PagePluginDir != "" {
		args = append(args, "--plugin-dirs", j.PagePluginDir)
	}
	names := make([]string, 0, len(j.Headers))
	for name := range j.Headers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		value := j.Headers[name]
		if strings.EqualFold(name, "referer") {
			value = originOf(value)
		}
		if value != "" && sentHeaders.MatchString(strings.ToLower(name)) {
			args = append(args, "--add-header", name+":"+value)
		}
	}
	if title := truncateRunes(j.Title, 200); title != "" {
		// --parse-metadata FROM:TO reads a bare word as a field name and splits at the first
		// unescaped colon, so the title goes in brackets with its colons escaped, and the TO
		// regex takes it back out.
		literal := strings.NewReplacer("%", "%%", ":", `\:`).Replace(title)
		args = append(args, "--parse-metadata", `pre_process:[`+literal+`]:^\[(?P<title>.+)\]$`)
		// yt-dlp names a bare media URL after all of it past the last slash, query and all, and
		// the id goes into the file name: name it after the file instead.
		if j.MediaPair == "" {
			id := strings.NewReplacer("%", "%%", ":", `\:`).Replace(mediaID(j.URL))
			args = append(args, "--parse-metadata", `pre_process:[`+id+`]:^\[(?P<id>.+)\]$`)
		}
	}

	// Pass detected JS runtime if user didn't explicitly configure --js-runtimes.
	if !hasFlag(customArgs, "--js-runtimes") && tools.JSRuntime.Found {
		args = append(args, "--js-runtimes", fmt.Sprintf("%s:%s", tools.JSRuntime.Name, tools.JSRuntime.Path))
	}

	// Pass ffmpeg location if found outside default PATH.
	if !hasFlag(customArgs, "--ffmpeg-location") && tools.Ffmpeg.Found {
		args = append(args, "--ffmpeg-location", filepath.Dir(tools.Ffmpeg.Path))
	}

	if j.MediaPair != "" {
		return append(args, "--load-info-json", j.MediaPair)
	}
	return append(args, "--", j.URL)
}

// startYtdlp starts a fresh yt-dlp process; the error text is what the user sees.
func startYtdlp(ctx context.Context, ytdlpBin, downloadDir string, args []string) (*exec.Cmd, io.Reader, io.Reader, error) {
	cmd := exec.CommandContext(ctx, ytdlpBin, args...)
	cmd.Dir = downloadDir
	cmd.Env = EnrichedEnv()
	configureChildCmd(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, nil, nil, fmt.Errorf("failed to open stdout pipe: %v", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, nil, nil, fmt.Errorf("failed to open stderr pipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, nil, nil, fmt.Errorf("failed to start yt-dlp: %v", err)
	}
	return cmd, stdout, stderr, nil
}

func (m *DownloadManager) runJob(ctx context.Context, job *DownloadJob, ytdlpBin, downloadDir string, args []string, jobFiles []string, sp *spare) {
	// The outcome goes out only after the job is gone: the extension may start its next attempt,
	// under the same ID, as soon as it reads a failure.
	var outcome map[string]any
	defer func() {
		job.cancel()
		removeAll(jobFiles)
		m.mu.Lock()
		delete(m.jobs, job.ID)
		m.mu.Unlock()
		if outcome != nil {
			_ = m.proto.Send(outcome)
		}
		m.running.Done()
	}()

	LogInfo("Starting download %s: %s (dir=%s)", job.ID, job.URL, downloadDir)
	_ = m.proto.Send(map[string]any{
		"type": "download_started",
		"id":   job.ID,
		"url":  job.URL,
	})

	var (
		cmd    *exec.Cmd
		stdout io.Reader
		stderr io.Reader
	)
	if sp != nil {
		if job.setCmd(sp.cmd) {
			sp.abandon()
		} else if sp.start(downloadDir, args) {
			LogInfo("Download %s runs in the warm yt-dlp", job.ID)
			cmd, stdout, stderr = sp.cmd, sp.stdout, sp.stderr
		} else if !job.cancelled.Load() {
			LogWarn("Warm yt-dlp exited before starting download %s; starting yt-dlp directly", job.ID)
		}
	}
	if cmd == nil && !job.cancelled.Load() {
		var err error
		cmd, stdout, stderr, err = startYtdlp(ctx, ytdlpBin, downloadDir, args)
		if err != nil {
			LogError("Failed to start yt-dlp for %s: %v", job.ID, err)
			outcome = map[string]any{
				"type":  "download_error",
				"id":    job.ID,
				"error": err.Error(),
			}
			return
		}
		if job.setCmd(cmd) {
			killProcessTree(cmd)
		}
	}
	if cmd == nil {
		LogInfo("Download %s cancelled", job.ID)
		outcome = map[string]any{
			"type":      "download_error",
			"id":        job.ID,
			"cancelled": true,
			"error":     "Download cancelled.",
		}
		return
	}

	var (
		wg            sync.WaitGroup
		lastTitle     string
		finalPath     string
		alreadyExists bool
		stderrBuf     = &tailBuffer{max: maxStderrBytes}
	)

	wg.Add(2)

	// Drain stdout line-by-line
	go func() {
		defer wg.Done()
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		scanner.Split(scanLinesCR)

		for scanner.Scan() {
			if job.cancelled.Load() {
				continue
			}
			line := decodeOSBytes(scanner.Bytes())
			if prog, ok := ParseProgressLine(line); ok {
				if prog.Title != "" {
					lastTitle = prog.Title
				}
				_ = m.proto.Send(map[string]any{
					"type":    "download_progress",
					"id":      job.ID,
					"percent": prog.Percent,
					"speed":   prog.Speed,
					"eta":     prog.ETA,
					"title":   lastTitle,
				})
			} else if strings.HasPrefix(line, titlePrefix) {
				if t := unquoteJSONString(line[len(titlePrefix):]); t != "" && t != "NA" && t != "null" {
					lastTitle = t
				}
			} else if strings.HasPrefix(line, filePrefix) {
				finalPath = unquoteJSONString(line[len(filePrefix):])
			} else if existingPath, ok := ParseAlreadyDownloaded(line); ok {
				alreadyExists = true
				if existingPath != "" {
					finalPath = existingPath
				}
			} else if isPostProcessingLine(line) {
				_ = m.proto.Send(map[string]any{
					"type":    "download_progress",
					"id":      job.ID,
					"percent": 100,
					"phase":   "processing",
					"title":   lastTitle,
				})
			}
		}
	}()

	// Drain stderr into bounded tail buffer
	go func() {
		defer wg.Done()
		_, _ = io.Copy(stderrBuf, stderr)
	}()

	// Wait for pipes to drain completely BEFORE cmd.Wait() to prevent truncated stderr.
	wg.Wait()
	waitErr := cmd.Wait()

	if job.cancelled.Load() {
		LogInfo("Download %s cancelled", job.ID)
		outcome = map[string]any{
			"type":      "download_error",
			"id":        job.ID,
			"cancelled": true,
			"error":     "Download cancelled.",
		}
		return
	}

	if waitErr != nil {
		errText := decodeOSBytes(stderrBuf.buf.Bytes())
		errText = strings.TrimSpace(errText)
		if errText == "" {
			errText = waitErr.Error()
		}
		LogError("Download %s failed: %s", job.ID, errText)
		outcome = map[string]any{
			"type":        "download_error",
			"id":          job.ID,
			"error":       errText,
			"accessError": IsAccessError(errText),
			"localError":  IsLocalError(errText),
		}
		return
	}

	LogInfo("Download %s completed (alreadyExists=%v): %s", job.ID, alreadyExists, finalPath)
	outcome = map[string]any{
		"type":          "download_complete",
		"id":            job.ID,
		"title":         lastTitle,
		"filepath":      finalPath,
		"alreadyExists": alreadyExists,
	}
}

func (m *DownloadManager) Cancel(id string) bool {
	m.mu.Lock()
	var targets []*DownloadJob
	if id == "" {
		for _, job := range m.jobs {
			targets = append(targets, job)
		}
	} else if job, ok := m.jobs[id]; ok {
		targets = append(targets, job)
	}
	m.mu.Unlock()

	if len(targets) == 0 {
		return false
	}

	for _, job := range targets {
		job.cancelled.Store(true)
		job.mu.Lock()
		cmd := job.cmd
		job.mu.Unlock()
		killProcessTree(cmd)
		job.cancel()
	}
	return true
}

func (m *DownloadManager) CancelAll() {
	m.Cancel("")
}

// Close cancels all downloads and stops the warm yt-dlp.
func (m *DownloadManager) Close() {
	m.spares.Close()
	m.CancelAll()
	// Cancelled jobs remove their cookie and page files on the way out; give them a moment.
	done := make(chan struct{})
	go func() {
		m.running.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
	}
}
