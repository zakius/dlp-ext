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
	nativeHostName = "ytdlp_connector"
	extensionID    = "ytdlp-downloader@example.com"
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

func getChromiumHostDirs() []string {
	home := getHomeDir()
	switch runtime.GOOS {
	case "linux":
		return []string{
			filepath.Join(home, ".config", "google-chrome", "NativeMessagingHosts"),
			filepath.Join(home, ".config", "chromium", "NativeMessagingHosts"),
			filepath.Join(home, ".config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
			filepath.Join(home, ".config", "microsoft-edge", "NativeMessagingHosts"),
		}
	case "darwin":
		base := filepath.Join(home, "Library", "Application Support")
		return []string{
			filepath.Join(base, "Google", "Chrome", "NativeMessagingHosts"),
			filepath.Join(base, "Chromium", "NativeMessagingHosts"),
			filepath.Join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
			filepath.Join(base, "Microsoft Edge", "NativeMessagingHosts"),
		}
	default:
		return nil
	}
}

func installedBinaryName() string {
	if runtime.GOOS == "windows" {
		return nativeHostName + ".exe"
	}
	return nativeHostName
}

func isRunningFromInstalledDir() bool {
	hostDir, err := getNativeHostDir()
	if err != nil {
		return false
	}
	exePath, err := os.Executable()
	if err != nil {
		return false
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	targetBin := filepath.Join(hostDir, installedBinaryName())
	if s1, err1 := os.Stat(exePath); err1 == nil {
		if s2, err2 := os.Stat(targetBin); err2 == nil {
			return os.SameFile(s1, s2)
		}
	}
	return isInsideDir(exePath, hostDir)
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

func Install(chromeExtensionID string) error {
	hostDir, err := getNativeHostDir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(hostDir, 0o755); err != nil {
		return fmt.Errorf("create host directory %s: %w", hostDir, err)
	}

	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve current executable: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}

	targetBin := filepath.Join(hostDir, installedBinaryName())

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

	// 1. Firefox manifest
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

	// 2. Chromium / Chrome / Brave / Edge manifest (when --chrome-id is provided)
	chromeManifestPath := ""
	chromeID := strings.TrimSpace(chromeExtensionID)
	if chromeID != "" {
		origin := fmt.Sprintf("chrome-extension://%s/", chromeID)
		chManifest := chromiumManifest{
			Name:           nativeHostName,
			Description:    "Native connector for yt-dlp browser extension",
			Path:           targetBin,
			Type:           "stdio",
			AllowedOrigins: []string{origin},
		}
		chData, err := json.MarshalIndent(chManifest, "", "  ")
		if err != nil {
			return err
		}
		if runtime.GOOS == "windows" {
			chromeManifestPath = filepath.Join(hostDir, nativeHostName+"_chromium.json")
			fmt.Printf("Writing Chromium manifest to: %s\n", chromeManifestPath)
			if err := os.WriteFile(chromeManifestPath, append(chData, '\n'), 0o644); err != nil {
				return fmt.Errorf("write Chromium manifest: %w", err)
			}
		} else {
			for _, dir := range getChromiumHostDirs() {
				parent := filepath.Dir(dir)
				// Always write to Chrome/Chromium dirs, or any Chromium-based browser whose config dir exists.
				if _, err := os.Stat(parent); err == nil || strings.Contains(dir, "google-chrome") || strings.Contains(dir, "chromium") || strings.Contains(dir, "Chrome") {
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
	}

	if err := registerPlatformHost(ffManifestPath, chromeManifestPath); err != nil {
		return err
	}

	fmt.Println("Installation completed successfully. Restart your browser if it was already running.")
	return nil
}

func Uninstall() error {
	hostDir, err := getNativeHostDir()
	if err != nil {
		return err
	}

	ffManifestPath := filepath.Join(hostDir, nativeHostName+".json")
	chManifestPath := filepath.Join(hostDir, nativeHostName+"_chromium.json")
	targetBin := filepath.Join(hostDir, installedBinaryName())

	if err := unregisterPlatformHost(); err != nil {
		fmt.Fprintf(os.Stderr, "Warning: %v\n", err)
	}

	for _, p := range []string{ffManifestPath, chManifestPath} {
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

	if err := os.Remove(targetBin); err != nil && !os.IsNotExist(err) {
		fmt.Fprintf(os.Stderr, "Note: could not remove %s (%v) — you can delete it manually.\n", targetBin, err)
	} else {
		fmt.Printf("Removed binary: %s\n", targetBin)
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
	if info, err := os.Stat(p); err == nil && !info.IsDir() {
		p = filepath.Dir(p)
	}
	if _, err := os.Stat(p); err != nil {
		p = defaultDownloadDir()
	}

	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("explorer", p)
	case "darwin":
		cmd = exec.Command("open", p)
	default:
		cmd = exec.Command("xdg-open", p)
	}
	return cmd.Start()
}
