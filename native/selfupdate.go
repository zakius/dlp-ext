package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// ConnectorRepo can be overridden at build time via -ldflags="-X main.ConnectorRepo=owner/repo".
var ConnectorRepo = "zakius/dlp-ext"

type ConnectorUpdateInfo struct {
	Available      bool   `json:"available"`
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion,omitempty"`
	ReleaseURL     string `json:"releaseUrl,omitempty"`
	AssetName      string `json:"assetName,omitempty"`
	AssetURL       string `json:"assetUrl,omitempty"`
	ChecksumsURL   string `json:"checksumsUrl,omitempty"`
	ChromiumZipURL string `json:"chromiumZipUrl,omitempty"`
	FirefoxXpiURL  string `json:"firefoxXpiUrl,omitempty"`
	Error          string `json:"error,omitempty"`
}

type githubRelease struct {
	TagName string `json:"tag_name"`
	HTMLURL string `json:"html_url"`
	Assets  []struct {
		Name               string `json:"name"`
		BrowserDownloadURL string `json:"browser_download_url"`
	} `json:"assets"`
}

func platformConnectorAssetName() (string, error) {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "linux/amd64":
		return "ytdlp_connector_linux_amd64", nil
	case "linux/arm64":
		return "ytdlp_connector_linux_arm64", nil
	case "windows/amd64":
		return "ytdlp_connector_windows_amd64.exe", nil
	case "darwin/amd64":
		return "ytdlp_connector_macos_amd64", nil
	case "darwin/arm64":
		return "ytdlp_connector_macos_arm64", nil
	default:
		return "", fmt.Errorf("no prebuilt connector binary for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
}

// compareSemver returns 1 if a > b, -1 if a < b, 0 if equal.
func compareSemver(a, b string) int {
	parse := func(v string) [3]int {
		v = strings.TrimPrefix(strings.TrimSpace(v), "v")
		if idx := strings.IndexAny(v, "-+"); idx != -1 {
			v = v[:idx]
		}
		parts := strings.Split(v, ".")
		var out [3]int
		for i := 0; i < 3 && i < len(parts); i++ {
			n, _ := strconv.Atoi(parts[i])
			out[i] = n
		}
		return out
	}
	pa, pb := parse(a), parse(b)
	for i := 0; i < 3; i++ {
		if pa[i] > pb[i] {
			return 1
		}
		if pa[i] < pb[i] {
			return -1
		}
	}
	return 0
}

// CheckConnectorUpdate queries GitHub Releases for a newer connector binary.
func CheckConnectorUpdate(ctx context.Context) ConnectorUpdateInfo {
	info := ConnectorUpdateInfo{
		CurrentVersion: ConnectorVersion,
	}

	assetName, err := platformConnectorAssetName()
	if err != nil {
		info.Error = err.Error()
		return info
	}
	info.AssetName = assetName

	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", ConnectorRepo)
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, apiURL, nil)
	if err != nil {
		info.Error = err.Error()
		return info
	}
	req.Header.Set("User-Agent", "ytdlp-connector/"+ConnectorVersion)
	req.Header.Set("Accept", "application/vnd.github+json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		info.Error = err.Error()
		return info
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		// No releases published yet — not an error.
		return info
	}
	if resp.StatusCode != http.StatusOK {
		info.Error = fmt.Sprintf("GitHub API returned HTTP %d", resp.StatusCode)
		return info
	}

	var rel githubRelease
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		info.Error = err.Error()
		return info
	}

	latest := strings.TrimPrefix(strings.TrimSpace(rel.TagName), "v")
	info.LatestVersion = latest
	info.ReleaseURL = rel.HTMLURL

	for _, a := range rel.Assets {
		if a.Name == assetName {
			info.AssetURL = a.BrowserDownloadURL
		}
		if a.Name == "SHA256SUMS" || a.Name == "checksums.txt" {
			info.ChecksumsURL = a.BrowserDownloadURL
		}
		if strings.Contains(a.Name, "chromium") && strings.HasSuffix(a.Name, ".zip") {
			info.ChromiumZipURL = a.BrowserDownloadURL
		}
		if strings.HasSuffix(a.Name, ".xpi") {
			info.FirefoxXpiURL = a.BrowserDownloadURL
		}
	}

	if latest != "" && compareSemver(latest, ConnectorVersion) > 0 && info.AssetURL != "" {
		info.Available = true
	}
	return info
}

func verifySHA256IfAvailable(ctx context.Context, checksumsURL, assetName string, data []byte) error {
	if checksumsURL == "" {
		return nil
	}
	sumData, err := httpDownloadBytes(ctx, checksumsURL, 1<<20)
	if err != nil {
		return fmt.Errorf("download checksums: %w", err)
	}
	expected := ""
	for _, line := range strings.Split(string(sumData), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && strings.TrimPrefix(fields[1], "*") == assetName {
			expected = strings.ToLower(fields[0])
			break
		}
	}
	if expected == "" {
		return nil
	}
	sum := sha256.Sum256(data)
	actual := hex.EncodeToString(sum[:])
	if actual != expected {
		return fmt.Errorf("SHA-256 mismatch for %s: expected %s, got %s", assetName, expected, actual)
	}
	return nil
}

// SelfUpdate downloads the latest connector binary and replaces the running executable
// atomically on Linux/macOS and via rename-while-running on Windows.
func SelfUpdate(ctx context.Context, onProgress ProgressCallback) (ConnectorUpdateInfo, error) {
	info := CheckConnectorUpdate(ctx)
	if info.Error != "" {
		return info, fmt.Errorf("check release: %s", info.Error)
	}
	if !info.Available {
		return info, nil
	}

	LogInfo("Self-updating connector %s -> %s from %s", ConnectorVersion, info.LatestVersion, info.AssetURL)
	data, err := httpDownloadBytesWithProgress(ctx, info.AssetURL, 64<<20, "ytdlp-connector", onProgress)
	if err != nil {
		return info, fmt.Errorf("download connector update: %w", err)
	}
	if len(data) < 64*1024 {
		return info, fmt.Errorf("downloaded binary looks invalid (only %d bytes)", len(data))
	}
	if err := verifySHA256IfAvailable(ctx, info.ChecksumsURL, info.AssetName, data); err != nil {
		return info, err
	}

	exePath, err := os.Executable()
	if err != nil {
		return info, fmt.Errorf("resolve executable path: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}

	if err := writeExecutableAtomically(exePath, data); err != nil {
		return info, fmt.Errorf("replace executable %s: %w", exePath, err)
	}

	LogInfo("Connector updated to %s (%s)", info.LatestVersion, exePath)
	return info, nil
}

// cleanupOldBinary removes any leftover .old executable created during a Windows self-update.
func cleanupOldBinary() {
	exePath, err := os.Executable()
	if err != nil {
		return
	}
	_ = os.Remove(exePath + ".old")
}

// UpdateChromiumExtension downloads the latest Chromium extension zip and extracts it
// into an existing unpacked extension folder (verified to contain our manifest.json).
func UpdateChromiumExtension(ctx context.Context, targetDir string, onProgress ProgressCallback) (string, error) {
	dir := expandTilde(strings.TrimSpace(targetDir))
	if dir == "" {
		return "", fmt.Errorf("unpacked extension folder is not configured")
	}

	// Safety check: refuse to overwrite any directory that does not already hold our manifest.json.
	existingManifestPath := filepath.Join(dir, "manifest.json")
	rawManifest, err := os.ReadFile(existingManifestPath)
	if err != nil {
		return "", fmt.Errorf("selected folder does not contain manifest.json (%s)", dir)
	}
	var m struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(rawManifest, &m); err != nil || !strings.Contains(strings.ToLower(m.Name), "yt-dlp") {
		return "", fmt.Errorf("safety check failed: %s does not look like the yt-dlp Downloader extension folder", dir)
	}

	info := CheckConnectorUpdate(ctx)
	if info.Error != "" {
		return "", fmt.Errorf("check release: %s", info.Error)
	}
	if info.ChromiumZipURL == "" {
		return "", fmt.Errorf("latest release has no Chromium .zip asset")
	}

	zipData, err := httpDownloadBytesWithProgress(ctx, info.ChromiumZipURL, 16<<20, "extension", onProgress)
	if err != nil {
		return "", fmt.Errorf("download extension zip: %w", err)
	}

	if onProgress != nil {
		onProgress("extension", "extracting", 95, "Extracting extension...")
	}

	zr, err := zip.NewReader(bytes.NewReader(zipData), int64(len(zipData)))
	if err != nil {
		return "", fmt.Errorf("invalid extension zip: %w", err)
	}

	absDir, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	prefix := absDir + string(os.PathSeparator)

	for _, f := range zr.File {
		dest := filepath.Join(absDir, f.Name)
		cleanDest := filepath.Clean(dest)
		if !strings.HasPrefix(cleanDest, prefix) {
			return "", fmt.Errorf("zip entry escapes target directory: %s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(cleanDest, 0o755); err != nil {
				return "", err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(cleanDest), 0o755); err != nil {
			return "", err
		}
		rc, err := f.Open()
		if err != nil {
			return "", err
		}
		data, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			return "", err
		}
		if err := os.WriteFile(cleanDest, data, 0o644); err != nil {
			return "", err
		}
	}

	LogInfo("Updated unpacked Chromium extension in %s to v%s", absDir, info.LatestVersion)
	return info.LatestVersion, nil
}
