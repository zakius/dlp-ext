package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	nativeHostName           = "ytdlp_connector"
	extensionID              = "ytdlp-downloader@example.com"
	defaultChromeExtensionID = "pppkojhiibifapofajmalniikgomljnm"
)

type firefoxManifest struct {
	Name              string   `json:"name"`
	Description       string   `json:"description"`
	Path              string   `json:"path"`
	Type              string   `json:"type"`
	AllowedExtensions []string `json:"allowed_extensions"`
}

type chromiumManifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// getConnectorInstallDir returns a browser-neutral directory for the connector binary.
func getConnectorInstallDir() string {
	return getStateDir()
}

func getNativeHostDir() (string, error) {
	home := getHomeDir()
	switch runtime.GOOS {
	case "windows":
		base := os.Getenv("APPDATA")
		if base == "" {
			base = home
		}
		return filepath.Join(base, "Mozilla", "NativeMessagingHosts"), nil
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "Mozilla", "NativeMessagingHosts"), nil
	case "linux":
		return filepath.Join(home, ".mozilla", "native-messaging-hosts"), nil
	default:
		return "", fmt.Errorf("unsupported operating system: %s", runtime.GOOS)
	}
}

// getChromiumHostDirs lists where Chromium-based browsers look for native hosts: the well-known
// browsers, plus every browser profile found in the config folder, so forks with their own folder
// (oganesson, Helium, Thorium...) find the connector too. A browser keeps "Local State" and a
// "Default" profile in its folder; Electron apps keep "Local State" without one.
func getChromiumHostDirs() []string {
	home := getHomeDir()
	var base string
	var known []string
	switch runtime.GOOS {
	case "linux":
		base = filepath.Join(home, ".config")
		known = []string{"google-chrome", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge", "vivaldi"}
	case "darwin":
		base = filepath.Join(home, "Library", "Application Support")
		known = []string{"Google/Chrome", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge", "Vivaldi"}
	default:
		return nil
	}
	var dirs []string
	seen := map[string]bool{}
	add := func(browserDir string) {
		dir := filepath.Join(browserDir, "NativeMessagingHosts")
		if !seen[dir] {
			seen[dir] = true
			dirs = append(dirs, dir)
		}
	}
	for _, name := range known {
		add(filepath.Join(base, filepath.FromSlash(name)))
	}
	for _, pattern := range []string{"*/Local State", "*/*/Local State"} {
		states, _ := filepath.Glob(filepath.Join(base, pattern))
		for _, state := range states {
			browserDir := filepath.Dir(state)
			if info, err := os.Stat(filepath.Join(browserDir, "Default")); err == nil && info.IsDir() {
				add(browserDir)
			}
		}
	}
	return dirs
}

func installedBinaryName() string {
	if runtime.GOOS == "windows" {
		return nativeHostName + ".exe"
	}
	return nativeHostName
}

func isRunningFromInstalledDir() bool {
	exePath, err := os.Executable()
	if err != nil {
		return false
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	installDir := getConnectorInstallDir()
	if isInsideDir(exePath, installDir) {
		return true
	}
	// Also treat legacy Mozilla dir installs as installed.
	if hostDir, err := getNativeHostDir(); err == nil && isInsideDir(exePath, hostDir) {
		return true
	}
	return false
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	tmp := dst + ".tmp"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := ensureExecutable(tmp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := replaceBinaryFile(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func Install(extraChromeID string) error {
	installDir := getConnectorInstallDir()
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		return fmt.Errorf("create install directory %s: %w", installDir, err)
	}

	hostDir, err := getNativeHostDir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(hostDir, 0o755); err != nil {
		return fmt.Errorf("create Firefox host directory %s: %w", hostDir, err)
	}

	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve current executable: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}

	targetBin := filepath.Join(installDir, installedBinaryName())

	sameFile := false
	if s1, err1 := os.Stat(exePath); err1 == nil {
		if s2, err2 := os.Stat(targetBin); err2 == nil {
			sameFile = os.SameFile(s1, s2)
		}
	}

	if !sameFile {
		fmt.Printf("Installing binary to: %s\n", targetBin)
		if err := copyFile(exePath, targetBin); err != nil {
			return fmt.Errorf("copy binary (close browser if the file is in use): %w", err)
		}
	}

	// 1. Firefox manifest (points to neutral binary path)
	ffManifest := firefoxManifest{
		Name:              nativeHostName,
		Description:       "Native connector for yt-dlp browser extension",
		Path:              targetBin,
		Type:              "stdio",
		AllowedExtensions: []string{extensionID},
	}

	ffManifestPath := filepath.Join(hostDir, nativeHostName+".json")
	ffData, err := json.MarshalIndent(ffManifest, "", "  ")
	if err != nil {
		return err
	}
	fmt.Printf("Writing Firefox manifest to: %s\n", ffManifestPath)
	if err := os.WriteFile(ffManifestPath, append(ffData, '\n'), 0o644); err != nil {
		return fmt.Errorf("write Firefox manifest: %w", err)
	}

	// 2. Chromium / Chrome / Brave / Edge / Vivaldi manifests (always registered automatically!)
	origins := []string{fmt.Sprintf("chrome-extension://%s/", defaultChromeExtensionID)}
	if extra := strings.TrimSpace(extraChromeID); extra != "" && extra != defaultChromeExtensionID {
		origins = append(origins, fmt.Sprintf("chrome-extension://%s/", extra))
	}

	chManifest := chromiumManifest{
		Name:           nativeHostName,
		Description:    "Native connector for yt-dlp browser extension",
		Path:           targetBin,
		Type:           "stdio",
		AllowedOrigins: origins,
	}
	chData, err := json.MarshalIndent(chManifest, "", "  ")
	if err != nil {
		return err
	}

	chromeManifestPath := ""
	if runtime.GOOS == "windows" {
		chromeManifestPath = filepath.Join(installDir, nativeHostName+"_chromium.json")
		fmt.Printf("Writing Chromium manifest to: %s\n", chromeManifestPath)
		if err := os.WriteFile(chromeManifestPath, append(chData, '\n'), 0o644); err != nil {
			return fmt.Errorf("write Chromium manifest: %w", err)
		}
	} else {
		for _, dir := range getChromiumHostDirs() {
			parent := filepath.Dir(dir)
			// Write to Chrome & Chromium always, plus any other Chromium browser whose config dir exists.
			if _, err := os.Stat(parent); err == nil ||
				strings.Contains(dir, "google-chrome") ||
				strings.Contains(dir, "chromium") ||
				strings.Contains(dir, "Chrome") {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					continue
				}
				p := filepath.Join(dir, nativeHostName+".json")
				if err := os.WriteFile(p, append(chData, '\n'), 0o644); err == nil {
					fmt.Printf("Writing Chromium manifest to: %s\n", p)
				}
			}
		}
	}

	if err := registerPlatformHost(ffManifestPath, chromeManifestPath); err != nil {
		return err
	}

	fmt.Println("Registered for Firefox and Chromium-based browsers.")
	return nil
}

func Uninstall() error {
	installDir := getConnectorInstallDir()
	hostDir, err := getNativeHostDir()
	if err != nil {
		return err
	}

	if err := unregisterPlatformHost(); err != nil {
		fmt.Fprintf(os.Stderr, "Warning: %v\n", err)
	}

	manifestFiles := []string{
		filepath.Join(hostDir, nativeHostName+".json"),
		filepath.Join(hostDir, nativeHostName+"_chromium.json"),
		filepath.Join(installDir, nativeHostName+"_chromium.json"),
	}
	for _, p := range manifestFiles {
		if err := os.Remove(p); err == nil {
			fmt.Printf("Removed manifest: %s\n", p)
		}
	}
	for _, dir := range getChromiumHostDirs() {
		p := filepath.Join(dir, nativeHostName+".json")
		if err := os.Remove(p); err == nil {
			fmt.Printf("Removed Chromium manifest: %s\n", p)
		}
	}

	for _, binPath := range []string{
		filepath.Join(installDir, installedBinaryName()),
		filepath.Join(hostDir, installedBinaryName()),
	} {
		if err := os.Remove(binPath); err == nil {
			fmt.Printf("Removed binary: %s\n", binPath)
		}
	}

	fmt.Println("Uninstall complete.")
	return nil
}

func OpenFolder(targetPath string) error {
	p := strings.TrimSpace(targetPath)
	if p == "" {
		p = defaultDownloadDir()
	} else {
		p = expandTilde(p)
	}

	isFile := false
	if info, err := os.Stat(p); err == nil {
		isFile = !info.IsDir()
	} else {
		p = defaultDownloadDir()
	}

	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		if isFile {
			// Highlight the exact downloaded file in Explorer.
			cmd = exec.Command("explorer", "/select,"+filepath.Clean(p))
		} else {
			cmd = exec.Command("explorer", filepath.Clean(p))
		}
	case "darwin":
		if isFile {
			cmd = exec.Command("open", "-R", p)
		} else {
			cmd = exec.Command("open", p)
		}
	default:
		dir := p
		if isFile {
			dir = filepath.Dir(p)
		}
		cmd = exec.Command("xdg-open", dir)
	}
	return cmd.Start()
}
