package main

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// DefaultManagedRuntime controls which JS runtime `setup` installs when none is present.
// Flip this to "quickjs" once yt-dlp moves away from Deno.
const DefaultManagedRuntime = "deno"

// ManagedBinDir is where the connector stores self-managed tools (yt-dlp, deno, quickjs).
func ManagedBinDir() string {
	return filepath.Join(getStateDir(), "bin")
}

// ProgressCallback receives live download/setup progress updates.
type ProgressCallback func(tool, stage string, percent int, message string)

// RuntimeProvider abstracts installing/updating a JS runtime so switching from
// Deno to QuickJS-NG later requires no changes to the caller.
type RuntimeProvider interface {
	Name() string
	BinaryName() string
	Install(ctx context.Context, destDir string, onProgress ProgressCallback) (string, error)
	Update(ctx context.Context, binPath string) UpdateResult
}

func getRuntimeProvider(name string) (RuntimeProvider, error) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "", "deno":
		return denoProvider{}, nil
	case "quickjs", "qjs":
		return quickjsProvider{}, nil
	default:
		return nil, fmt.Errorf("unsupported managed JS runtime %q (use deno or quickjs)", name)
	}
}

// --- Deno provider (current yt-dlp default) ---

type denoProvider struct{}

func (denoProvider) Name() string { return "deno" }
func (denoProvider) BinaryName() string {
	if runtime.GOOS == "windows" {
		return "deno.exe"
	}
	return "deno"
}

func denoAssetName() (string, error) {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "linux/amd64":
		return "deno-x86_64-unknown-linux-gnu.zip", nil
	case "linux/arm64":
		return "deno-aarch64-unknown-linux-gnu.zip", nil
	case "darwin/amd64":
		return "deno-x86_64-apple-darwin.zip", nil
	case "darwin/arm64":
		return "deno-aarch64-apple-darwin.zip", nil
	case "windows/amd64":
		return "deno-x86_64-pc-windows-msvc.zip", nil
	default:
		return "", fmt.Errorf("no official Deno binary for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
}

func (p denoProvider) Install(ctx context.Context, destDir string, onProgress ProgressCallback) (string, error) {
	asset, err := denoAssetName()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return "", err
	}

	url := "https://github.com/denoland/deno/releases/latest/download/" + asset
	LogInfo("Downloading Deno from %s", url)

	zipData, err := httpDownloadBytesWithProgress(ctx, url, 150<<20, "deno", onProgress)
	if err != nil {
		return "", fmt.Errorf("download deno: %w", err)
	}

	if onProgress != nil {
		onProgress("deno", "extracting", 100, "Extracting deno...")
	}
	destPath := filepath.Join(destDir, p.BinaryName())
	if err := extractSingleFileFromZip(zipData, p.BinaryName(), destPath); err != nil {
		return "", fmt.Errorf("extract deno: %w", err)
	}
	return destPath, nil
}

func (p denoProvider) Update(ctx context.Context, binPath string) UpdateResult {
	// Only auto-upgrade Deno when it is managed by us or user's ~/.deno/bin;
	// never touch distro/package-manager binaries like /usr/bin/deno.
	if !isUserManagedPath(binPath) {
		return UpdateResult{
			Status:  "skipped",
			Message: "Deno is managed externally; skipping auto-upgrade.",
		}
	}

	cctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()

	cmd := exec.CommandContext(cctx, binPath, "upgrade")
	cmd.Env = EnrichedEnv()
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	combined := strings.TrimSpace(stdout.String() + "\n" + stderr.String())
	lower := strings.ToLower(combined)

	if err != nil {
		// Fall back to re-downloading latest zip into our managed dir if `deno upgrade` failed.
		if isInsideDir(binPath, ManagedBinDir()) {
			if _, dlErr := p.Install(ctx, ManagedBinDir(), nil); dlErr == nil {
				return UpdateResult{Status: "updated", Message: "Deno updated to latest release."}
			}
		}
		LogWarn("deno upgrade failed: %v | %s", err, combined)
		return UpdateResult{Status: "error", Message: fmt.Sprintf("Deno update failed: %s", strings.TrimSpace(stderr.String()))}
	}

	if strings.Contains(lower, "latest version") || strings.Contains(lower, "already") {
		return UpdateResult{Status: "up_to_date", Message: "Deno is already up to date."}
	}
	return UpdateResult{Status: "updated", Message: "Deno updated successfully."}
}

// --- QuickJS-NG provider (prepared for future transition) ---

type quickjsProvider struct{}

func (quickjsProvider) Name() string { return "quickjs" }
func (quickjsProvider) BinaryName() string {
	if runtime.GOOS == "windows" {
		return "qjs.exe"
	}
	return "qjs"
}

func quickjsAssetName() (string, error) {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "linux/amd64":
		return "qjs-linux-x86_64", nil
	case "linux/arm64":
		return "qjs-linux-aarch64", nil
	case "darwin/amd64", "darwin/arm64":
		return "qjs-darwin", nil
	case "windows/amd64":
		return "qjs-windows-x86_64.exe", nil
	default:
		return "", fmt.Errorf("no official quickjs-ng binary for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
}

func (p quickjsProvider) Install(ctx context.Context, destDir string, onProgress ProgressCallback) (string, error) {
	asset, err := quickjsAssetName()
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return "", err
	}

	url := "https://github.com/quickjs-ng/quickjs/releases/latest/download/" + asset
	LogInfo("Downloading quickjs-ng from %s", url)

	data, err := httpDownloadBytesWithProgress(ctx, url, 32<<20, "quickjs", onProgress)
	if err != nil {
		return "", fmt.Errorf("download quickjs-ng: %w", err)
	}

	destPath := filepath.Join(destDir, p.BinaryName())
	if err := writeExecutableAtomically(destPath, data); err != nil {
		return "", err
	}
	return destPath, nil
}

func (p quickjsProvider) Update(ctx context.Context, binPath string) UpdateResult {
	if !isInsideDir(binPath, ManagedBinDir()) {
		return UpdateResult{Status: "skipped", Message: "QuickJS is managed externally."}
	}
	if _, err := p.Install(ctx, ManagedBinDir(), nil); err != nil {
		return UpdateResult{Status: "error", Message: err.Error()}
	}
	return UpdateResult{Status: "updated", Message: "QuickJS updated to latest release."}
}

// --- Managed yt-dlp install helper ---

func ytdlpAssetName() (string, error) {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "linux/amd64":
		return "yt-dlp_linux", nil
	case "linux/arm64":
		return "yt-dlp_linux_aarch64", nil
	case "darwin/amd64", "darwin/arm64":
		return "yt-dlp_macos", nil
	case "windows/amd64":
		return "yt-dlp.exe", nil
	default:
		return "", fmt.Errorf("no standalone yt-dlp binary for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
}

func InstallManagedYtdlp(ctx context.Context, onProgress ProgressCallback) (string, error) {
	asset, err := ytdlpAssetName()
	if err != nil {
		return "", err
	}
	destDir := ManagedBinDir()
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return "", err
	}
	binName := "yt-dlp"
	if runtime.GOOS == "windows" {
		binName = "yt-dlp.exe"
	}
	url := "https://github.com/yt-dlp/yt-dlp/releases/latest/download/" + asset
	LogInfo("Downloading yt-dlp from %s", url)

	data, err := httpDownloadBytesWithProgress(ctx, url, 120<<20, "yt-dlp", onProgress)
	if err != nil {
		return "", fmt.Errorf("download yt-dlp: %w", err)
	}
	destPath := filepath.Join(destDir, binName)
	if err := writeExecutableAtomically(destPath, data); err != nil {
		return "", err
	}
	return destPath, nil
}

// SetupDependencies ensures yt-dlp and the requested JS runtime (default: deno)
// are installed, downloading standalone binaries into ManagedBinDir if missing.
func SetupDependencies(ctx context.Context, ytdlpPath string, runtimeName string, onProgress ProgressCallback) ([]string, error) {
	var actions []string
	tools := DetectTools(ctx, ytdlpPath)

	if !tools.Ytdlp.Found {
		p, err := InstallManagedYtdlp(ctx, onProgress)
		if err != nil {
			return actions, err
		}
		actions = append(actions, "Installed yt-dlp -> "+p)
	} else {
		actions = append(actions, "yt-dlp already present -> "+tools.Ytdlp.Path)
	}

	if runtimeName == "" {
		runtimeName = DefaultManagedRuntime
	}
	provider, err := getRuntimeProvider(runtimeName)
	if err != nil {
		return actions, err
	}

	if !tools.JSRuntime.Found || (runtimeName != "" && tools.JSRuntime.Name != provider.Name()) {
		p, err := provider.Install(ctx, ManagedBinDir(), onProgress)
		if err != nil {
			return actions, err
		}
		actions = append(actions, fmt.Sprintf("Installed %s -> %s", provider.Name(), p))
	} else {
		actions = append(actions, fmt.Sprintf("JS runtime already present (%s) -> %s", tools.JSRuntime.Name, tools.JSRuntime.Path))
	}

	return actions, nil
}

// UpdateAllTools updates yt-dlp and any managed JS runtime (e.g. Deno).
func UpdateAllTools(ctx context.Context, ytdlpPath string, force bool) UpdateResult {
	if !force && checkedUpdateRecently() {
		return UpdateResult{Status: "skipped", Code: "checked_recently", Message: "Checked for updates within the last 24 hours."}
	}

	ytRes := UpdateYtdlp(ctx, ytdlpPath, true)
	tools := DetectTools(ctx, ytdlpPath)

	var notes []string
	notes = append(notes, ytRes.Message)

	if tools.JSRuntime.Found {
		if provider, err := getRuntimeProvider(tools.JSRuntime.Name); err == nil {
			rtRes := provider.Update(ctx, tools.JSRuntime.Path)
			if rtRes.Status == "updated" || rtRes.Status == "error" {
				notes = append(notes, rtRes.Message)
			}
		}
	}

	return UpdateResult{
		Status:  ytRes.Status,
		Code:    ytRes.Code,
		Message: strings.Join(notes, " "),
	}
}

// --- Helpers ---

func isInsideDir(path, dir string) bool {
	absPath, err1 := filepath.Abs(path)
	absDir, err2 := filepath.Abs(dir)
	if err1 != nil || err2 != nil {
		return false
	}
	if runtime.GOOS == "windows" {
		absPath = strings.ToLower(absPath)
		absDir = strings.ToLower(absDir)
	}
	return strings.HasPrefix(absPath, absDir+string(os.PathSeparator))
}

func isUserManagedPath(binPath string) bool {
	if isInsideDir(binPath, ManagedBinDir()) {
		return true
	}
	denoHome := filepath.Join(getHomeDir(), ".deno", "bin")
	return isInsideDir(binPath, denoHome)
}

func httpDownloadBytes(ctx context.Context, url string, maxBytes int64) ([]byte, error) {
	return httpDownloadBytesWithProgress(ctx, url, maxBytes, "", nil)
}

func httpDownloadBytesWithProgress(ctx context.Context, url string, maxBytes int64, tool string, onProgress ProgressCallback) ([]byte, error) {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()

	req, err := http.NewRequestWithContext(cctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ytdlp-connector/"+ConnectorVersion)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d from %s", resp.StatusCode, url)
	}

	total := resp.ContentLength
	var out bytes.Buffer
	if total > 0 && total <= maxBytes {
		out.Grow(int(total))
	}

	buf := make([]byte, 64*1024)
	var downloaded int64
	lastPct := -1
	lastReport := time.Time{}

	if onProgress != nil {
		onProgress(tool, "downloading", 0, fmt.Sprintf("Downloading %s...", tool))
	}

	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			downloaded += int64(n)
			if downloaded > maxBytes {
				return nil, fmt.Errorf("download exceeded size limit (%d bytes)", maxBytes)
			}
			out.Write(buf[:n])

			if onProgress != nil {
				pct := 0
				if total > 0 {
					pct = int((downloaded * 100) / total)
					if pct > 100 {
						pct = 100
					}
				}
				if pct != lastPct && (time.Since(lastReport) >= 150*time.Millisecond || pct == 100) {
					lastPct = pct
					lastReport = time.Now()
					msg := fmt.Sprintf("Downloading %s... %d%% (%.1f / %.1f MB)",
						tool, pct, float64(downloaded)/(1<<20), float64(total)/(1<<20))
					if total <= 0 {
						msg = fmt.Sprintf("Downloading %s... %.1f MB", tool, float64(downloaded)/(1<<20))
					}
					onProgress(tool, "downloading", pct, msg)
				}
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return nil, rerr
		}
	}
	return out.Bytes(), nil
}

func extractSingleFileFromZip(zipData []byte, targetBaseName, destPath string) error {
	zr, err := zip.NewReader(bytes.NewReader(zipData), int64(len(zipData)))
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		if strings.EqualFold(filepath.Base(f.Name), targetBaseName) {
			rc, err := f.Open()
			if err != nil {
				return err
			}
			defer rc.Close()
			data, err := io.ReadAll(rc)
			if err != nil {
				return err
			}
			return writeExecutableAtomically(destPath, data)
		}
	}
	return fmt.Errorf("%s not found in zip archive", targetBaseName)
}

func writeExecutableAtomically(destPath string, data []byte) error {
	tmp := destPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o755); err != nil {
		return err
	}
	if err := ensureExecutable(tmp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := replaceBinaryFile(tmp, destPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
