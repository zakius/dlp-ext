package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const updateInterval = 24 * time.Hour

type ToolInfo struct {
	Found   bool   `json:"found"`
	Name    string `json:"name,omitempty"`
	Path    string `json:"path,omitempty"`
	Version string `json:"version,omitempty"`
}

type ToolsStatus struct {
	Ytdlp     ToolInfo `json:"ytdlp"`
	Ffmpeg    ToolInfo `json:"ffmpeg"`
	JSRuntime ToolInfo `json:"jsRuntime"`
}

type UpdateResult struct {
	Status  string `json:"status"` // "up_to_date" | "updated" | "skipped" | "error"
	Code    string `json:"code,omitempty"`
	Message string `json:"message"`
}

// EnrichedPath returns PATH augmented with common user binary directories that
// Firefox often strips when launching native messaging hosts.
func EnrichedPath() string {
	home := getHomeDir()
	current := os.Getenv("PATH")
	sep := string(os.PathListSeparator)

	var extras []string
	managedBin := ManagedBinDir()
	if runtime.GOOS == "windows" {
		localAppData := os.Getenv("LOCALAPPDATA")
		extras = []string{
			managedBin,
			filepath.Join(home, ".deno", "bin"),
			filepath.Join(home, "scoop", "shims"),
			filepath.Join(home, ".local", "bin"),
		}
		if localAppData != "" {
			extras = append(extras,
				filepath.Join(localAppData, "Microsoft", "WinGet", "Links"),
				filepath.Join(localAppData, "Programs", "yt-dlp"),
			)
		}
	} else {
		extras = []string{
			managedBin,
			filepath.Join(home, ".local", "bin"),
			filepath.Join(home, ".deno", "bin"),
			filepath.Join(home, "bin"),
			"/opt/homebrew/bin",
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
		}
	}

	seen := make(map[string]bool)
	var parts []string
	add := func(dir string) {
		if dir == "" {
			return
		}
		clean := filepath.Clean(dir)
		key := clean
		if runtime.GOOS == "windows" {
			key = strings.ToLower(clean)
		}
		if seen[key] {
			return
		}
		seen[key] = true
		parts = append(parts, clean)
	}

	for _, p := range strings.Split(current, sep) {
		add(p)
	}
	for _, p := range extras {
		if info, err := os.Stat(p); err == nil && info.IsDir() {
			add(p)
		}
	}

	return strings.Join(parts, sep)
}

// EnrichedEnv returns os.Environ() with PATH replaced by EnrichedPath()
// and UTF-8 forced for Python/yt-dlp so non-ASCII titles (e.g. Polish) are never mojibake on Windows.
func EnrichedEnv() []string {
	env := os.Environ()
	overrides := map[string]string{
		"PATH":             EnrichedPath(),
		"PYTHONUTF8":       "1",
		"PYTHONIOENCODING": "utf-8",
	}
	seen := make(map[string]bool)
	for i, kv := range env {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		upperKey := strings.ToUpper(kv[:eq])
		if newVal, ok := overrides[upperKey]; ok {
			env[i] = kv[:eq] + "=" + newVal
			seen[upperKey] = true
		}
	}
	for k, v := range overrides {
		if !seen[k] {
			env = append(env, k+"="+v)
		}
	}
	return env
}

// FindExecutable resolves an explicit path or searches EnrichedPath().
func FindExecutable(name string) (string, bool) {
	if name == "" {
		return "", false
	}
	// If it looks like a path (contains separator), check directly.
	if strings.ContainsAny(name, `/\`) {
		expanded := expandTilde(name)
		if info, err := os.Stat(expanded); err == nil && !info.IsDir() {
			return expanded, true
		}
		return "", false
	}

	sep := string(os.PathListSeparator)
	exts := []string{""}
	if runtime.GOOS == "windows" && filepath.Ext(name) == "" {
		exts = []string{".exe", ".cmd", ".bat", ""}
	}

	for _, dir := range strings.Split(EnrichedPath(), sep) {
		if dir == "" {
			continue
		}
		for _, ext := range exts {
			candidate := filepath.Join(dir, name+ext)
			info, err := os.Stat(candidate)
			if err != nil || info.IsDir() {
				continue
			}
			if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
				continue
			}
			return candidate, true
		}
	}
	return "", false
}

func expandTilde(p string) string {
	if p == "~" {
		return getHomeDir()
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		return filepath.Join(getHomeDir(), p[2:])
	}
	return p
}

func probeVersion(ctx context.Context, bin string, flag string) string {
	cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, bin, flag)
	cmd.Env = EnrichedEnv()
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(string(out))
	if idx := strings.IndexAny(line, "\r\n"); idx != -1 {
		line = line[:idx]
	}
	return strings.TrimSpace(line)
}

// DetectToolsFast checks yt-dlp, ffmpeg, and supported JS runtimes without spawning
// subprocesses for --version, so `hello_ack` responds in <10ms even on Windows.
func DetectToolsFast(ytdlpPath string) ToolsStatus {
	var status ToolsStatus

	ytBin := strings.TrimSpace(ytdlpPath)
	if ytBin == "" {
		ytBin = "yt-dlp"
	}
	if p, ok := FindExecutable(ytBin); ok {
		status.Ytdlp = ToolInfo{Found: true, Name: "yt-dlp", Path: p}
	}
	if p, ok := FindExecutable("ffmpeg"); ok {
		status.Ffmpeg = ToolInfo{Found: true, Name: "ffmpeg", Path: p}
	}

	candidates := []struct {
		runtimeName string
		binaries    []string
	}{
		{"deno", []string{"deno"}},
		{"quickjs", []string{"qjs", "quickjs"}},
		{"node", []string{"node"}},
	}
	for _, c := range candidates {
		for _, bin := range c.binaries {
			if p, ok := FindExecutable(bin); ok {
				status.JSRuntime = ToolInfo{Found: true, Name: c.runtimeName, Path: p}
				return status
			}
		}
	}
	return status
}

// DetectTools checks yt-dlp, ffmpeg, and supported JS runtimes (deno -> quickjs -> node)
// including probing versions (used by `doctor` / diagnostics).
// Bun is intentionally omitted because yt-dlp deprecated Bun support.
func DetectTools(ctx context.Context, ytdlpPath string) ToolsStatus {
	var status ToolsStatus

	ytBin := strings.TrimSpace(ytdlpPath)
	if ytBin == "" {
		ytBin = "yt-dlp"
	}
	if p, ok := FindExecutable(ytBin); ok {
		status.Ytdlp = ToolInfo{
			Found:   true,
			Name:    "yt-dlp",
			Path:    p,
			Version: probeVersion(ctx, p, "--version"),
		}
	}

	if p, ok := FindExecutable("ffmpeg"); ok {
		status.Ffmpeg = ToolInfo{
			Found:   true,
			Name:    "ffmpeg",
			Path:    p,
			Version: probeVersion(ctx, p, "-version"),
		}
	}

	// Priority: deno (yt-dlp default), quickjs / qjs (tiny), node (20+)
	candidates := []struct {
		runtimeName string
		binaries    []string
		verFlag     string
	}{
		{"deno", []string{"deno"}, "--version"},
		{"quickjs", []string{"qjs", "quickjs"}, "--version"},
		{"node", []string{"node"}, "--version"},
	}

	for _, c := range candidates {
		for _, bin := range c.binaries {
			if p, ok := FindExecutable(bin); ok {
				status.JSRuntime = ToolInfo{
					Found:   true,
					Name:    c.runtimeName,
					Path:    p,
					Version: probeVersion(ctx, p, c.verFlag),
				}
				return status
			}
		}
	}

	return status
}

func getStateDir() string {
	if cfg, err := os.UserConfigDir(); err == nil && cfg != "" {
		return filepath.Join(cfg, "ytdlp-connector")
	}
	return filepath.Join(getHomeDir(), ".config", "ytdlp-connector")
}

func getLastUpdateFile() string {
	return filepath.Join(getStateDir(), "last_update")
}

func touchLastUpdate() {
	dir := getStateDir()
	_ = os.MkdirAll(dir, 0o755)
	_ = os.WriteFile(getLastUpdateFile(), []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o644)
}

func checkedUpdateRecently() bool {
	data, err := os.ReadFile(getLastUpdateFile())
	if err != nil {
		return false
	}
	t, err := time.Parse(time.RFC3339, strings.TrimSpace(string(data)))
	if err != nil {
		return false
	}
	return time.Since(t) < updateInterval
}

// UpdateYtdlp runs `yt-dlp --update` respecting configured ytdlpPath and 24h throttling.
// Package-manager-managed installs are treated as "skipped" rather than an error.
func UpdateYtdlp(ctx context.Context, ytdlpPath string, force bool) UpdateResult {
	if !force && checkedUpdateRecently() {
		return UpdateResult{Status: "skipped", Code: "checked_recently", Message: "Checked for updates within the last 24 hours."}
	}

	ytBin := strings.TrimSpace(ytdlpPath)
	if ytBin == "" {
		ytBin = "yt-dlp"
	}
	resolved, ok := FindExecutable(ytBin)
	if !ok {
		return UpdateResult{
			Status:  "error",
			Code:    "ytdlp_not_found",
			Message: fmt.Sprintf("yt-dlp not found (%s). Check Options or install yt-dlp.", ytBin),
		}
	}

	cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	cmd := exec.CommandContext(cctx, resolved, "--update")
	cmd.Env = EnrichedEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	combined := strings.TrimSpace(stdout.String() + "\n" + stderr.String())
	lower := strings.ToLower(combined)

	// Package-manager-managed installations print a message and exit non-zero.
	if strings.Contains(lower, "installed yt-dlp with") ||
		strings.Contains(lower, "package manager") ||
		strings.Contains(lower, "use that to update") ||
		strings.Contains(lower, "using the wheel") {
		touchLastUpdate()
		return UpdateResult{
			Status:  "skipped",
			Code:    "ytdlp_pkg_managed",
			Message: "yt-dlp is managed by your package manager; update it via your package manager.",
		}
	}

	if err != nil {
		LogWarn("yt-dlp --update failed: %v | output: %s", err, combined)
		return UpdateResult{
			Status:  "error",
			Code:    "ytdlp_update_failed",
			Message: fmt.Sprintf("yt-dlp update failed: %s", strings.TrimSpace(stderr.String())),
		}
	}

	touchLastUpdate()
	if strings.Contains(lower, "up to date") || strings.Contains(lower, "up-to-date") {
		return UpdateResult{Status: "up_to_date", Code: "ytdlp_up_to_date", Message: "yt-dlp is already up to date."}
	}
	LogInfo("yt-dlp updated: %s", combined)
	return UpdateResult{Status: "updated", Code: "ytdlp_updated", Message: "yt-dlp updated successfully."}
}

func FormatDoctorReport(ctx context.Context, ytdlpPath string) string {
	tools := DetectTools(ctx, ytdlpPath)
	hostDir, _ := getNativeHostDir()
	manifestPath := ""
	manifestStatus := "missing"
	if hostDir != "" {
		manifestPath = filepath.Join(hostDir, nativeHostName+".json")
		if _, err := os.Stat(manifestPath); err == nil {
			manifestStatus = "ok (" + manifestPath + ")"
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "ytdlp-connector %s (%s/%s)\n", ConnectorVersion, runtime.GOOS, runtime.GOARCH)
	fmt.Fprintf(&b, "Manifest:   %s\n", manifestStatus)
	fmt.Fprintf(&b, "Downloads:  %s\n", defaultDownloadDir())
	fmt.Fprintf(&b, "Log file:   %s\n", getLogFilePath())

	if tools.Ytdlp.Found {
		fmt.Fprintf(&b, "yt-dlp:     OK (%s) -> %s\n", tools.Ytdlp.Version, tools.Ytdlp.Path)
	} else {
		fmt.Fprintf(&b, "yt-dlp:     MISSING (install yt-dlp or set path in extension Options)\n")
	}

	if tools.Ffmpeg.Found {
		fmt.Fprintf(&b, "ffmpeg:     OK -> %s\n", tools.Ffmpeg.Path)
	} else {
		fmt.Fprintf(&b, "ffmpeg:     MISSING (needed for merging high-res video+audio and MP3 extraction)\n")
	}

	if tools.JSRuntime.Found {
		fmt.Fprintf(&b, "JS runtime: OK (%s %s) -> %s\n", tools.JSRuntime.Name, tools.JSRuntime.Version, tools.JSRuntime.Path)
	} else {
		fmt.Fprintf(&b, "JS runtime: MISSING (install deno or quickjs for full YouTube format support)\n")
	}

	return b.String()
}
