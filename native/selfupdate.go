package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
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
